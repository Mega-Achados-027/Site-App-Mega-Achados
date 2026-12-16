import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  extractShopeeIdsFromUrl,
  isCaptchaOrSecurityWallUrl,
  recoverCleanUrlFromCaptchaWall,
} from './mirrorUrlUtils.ts';

export interface PostedProductRecord {
  title: string;
  price: number | null;
  postedAt: string;
  store: string;
  canonicalId: string;
  url?: string;
}

export interface CanonicalProductIdentity {
  storeSlug: string;
  canonicalId: string;
  redisKey: string;
  hasStrongId: boolean;
}

export interface DedupCheckResult {
  allowed: boolean;
  reason: 'new' | 'price_drop' | 'forced' | 'already_posted' | 'no_key';
  redisKey: string | null;
  canonicalId: string | null;
  storeSlug: string | null;
  existing?: PostedProductRecord | null;
  previousPrice?: number | null;
  priceDropPercent?: number;
}

interface LocalDedupEntry {
  expiresAtMs: number;
  record: PostedProductRecord;
}

interface LocalDedupFileSchema {
  version: 1;
  updatedAt: string;
  entries: Record<string, LocalDedupEntry>;
}

const DEFAULT_COOLDOWN_DAYS = 7;
const PRICE_DROP_REPOST_THRESHOLD = 0.1; // 10% cheaper allows reposting during cooldown
const UPSTASH_TIMEOUT_MS = 4500;
const LOCAL_MAX_ENTRIES = 5000;

const localFallbackStore = new Map<string, LocalDedupEntry>();
const inFlightKeyLocks = new Map<string, Promise<unknown>>();
let localStoreLoaded = false;
let initLogged = false;
let localPersistTimer: ReturnType<typeof setTimeout> | null = null;

function getLocalDedupFilePath(): string {
  const dataDir = (process.env.DATA_DIR || '').trim() || path.resolve(process.cwd(), 'data');
  return path.resolve(dataDir, 'posted-products-dedup.json');
}

export function getPostCooldownDays(): number {
  const raw = Number((process.env.POST_COOLDOWN_DAYS || '').trim());
  if (Number.isFinite(raw) && raw > 0) {
    return Math.min(365, Math.max(0.05, raw));
  }
  return DEFAULT_COOLDOWN_DAYS;
}

export function getPostCooldownSeconds(): number {
  return Math.max(60, Math.round(getPostCooldownDays() * 24 * 60 * 60));
}

function getUpstashConfig(): {url: string; token: string} | null {
  const url = (process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
  const token = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
  if (!url || !token) return null;
  if (!/^https?:\/\//i.test(url)) return null;
  return {url, token};
}

export function isUpstashDedupConfigured(): boolean {
  return Boolean(getUpstashConfig());
}

function loadLocalFallbackStoreOnce(): void {
  if (localStoreLoaded) return;
  localStoreLoaded = true;
  const filePath = getLocalDedupFilePath();
  try {
    if (!fs.existsSync(filePath)) return;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LocalDedupFileSchema>;
    if (!parsed || typeof parsed.entries !== 'object' || !parsed.entries) return;
    const now = Date.now();
    for (const [key, entry] of Object.entries(parsed.entries)) {
      if (!entry || typeof entry.expiresAtMs !== 'number' || entry.expiresAtMs <= now) continue;
      if (!entry.record || typeof entry.record !== 'object') continue;
      localFallbackStore.set(key, entry);
    }
  } catch (err) {
    console.warn(
      `[DEDUP] Falha ao carregar histórico local (${filePath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function schedulePersistLocalFallbackStore(): void {
  if (localPersistTimer) return;
  localPersistTimer = setTimeout(() => {
    localPersistTimer = null;
    persistLocalFallbackStoreSync();
  }, 500);
  if (typeof localPersistTimer.unref === 'function') {
    localPersistTimer.unref();
  }
}

function persistLocalFallbackStoreSync(): void {
  const filePath = getLocalDedupFilePath();
  try {
    const now = Date.now();
    for (const [key, entry] of localFallbackStore.entries()) {
      if (entry.expiresAtMs <= now) {
        localFallbackStore.delete(key);
      }
    }
    while (localFallbackStore.size > LOCAL_MAX_ENTRIES) {
      const oldestKey = localFallbackStore.keys().next().value;
      if (oldestKey === undefined) break;
      localFallbackStore.delete(oldestKey);
    }

    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, {recursive: true});
    }
    const payload: LocalDedupFileSchema = {
      version: 1,
      updatedAt: new Date().toISOString(),
      entries: Object.fromEntries(localFallbackStore.entries()),
    };
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    console.warn(
      `[DEDUP] Falha ao salvar histórico local (${filePath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function initPostedProductDedupStore(): void {
  loadLocalFallbackStoreOnce();
  if (initLogged) return;
  initLogged = true;

  const upstash = getUpstashConfig();
  const cooldownDays = getPostCooldownDays();
  if (upstash) {
    let hostLabel = 'upstash.io';
    try {
      hostLabel = new URL(upstash.url).hostname;
    } catch {
      // keep default
    }
    console.log(
      `[DEDUP] Persistência externa Upstash Redis ativa (${hostLabel}) — cooldown=${cooldownDays} dia(s), repost automático em queda >= ${Math.round(PRICE_DROP_REPOST_THRESHOLD * 100)}%.`,
    );
  } else {
    console.warn(
      `[DEDUP] AVISO: UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN não configuradas — usando fallback local (${getLocalDedupFilePath()}, ${localFallbackStore.size} registro(s) carregados, cooldown=${cooldownDays} dia(s)). Configure o Upstash Redis no Render para manter a trava anti-repostagem entre deploys e restarts.`,
    );
  }
}

export function normalizeDedupStoreSlug(store?: string, url?: string): string {
  const rawStore = String(store || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
  const rawUrl = String(url || '').toLowerCase();
  const combined = `${rawStore} ${rawUrl}`;

  if (
    combined.includes('mercadolivre') ||
    combined.includes('mercadolibre') ||
    combined.includes('mercado livre') ||
    combined.includes('meli.la')
  ) {
    return 'mercadolivre';
  }
  if (combined.includes('amazon') || combined.includes('amzn.to') || combined.includes('a.co/')) {
    return 'amazon';
  }
  if (
    combined.includes('shopee') ||
    combined.includes('shp.ee') ||
    combined.includes('shope.ee')
  ) {
    return 'shopee';
  }
  if (
    combined.includes('magalu') ||
    combined.includes('magazineluiza') ||
    combined.includes('magazinevoce')
  ) {
    return 'magalu';
  }
  if (combined.includes('kabum')) {
    return 'kabum';
  }
  if (combined.includes('aliexpress') || combined.includes('s.click.aliexpress')) {
    return 'aliexpress';
  }
  if (combined.includes('casasbahia')) {
    return 'casasbahia';
  }
  if (combined.includes('americanas')) {
    return 'americanas';
  }

  if (rawStore) {
    const cleaned = rawStore.replace(/[^a-z0-9]+/g, '').slice(0, 24);
    if (cleaned) return cleaned;
  }

  try {
    if (url) {
      const host = new URL(url).hostname
        .toLowerCase()
        .replace(/^www\./, '')
        .split('.')[0]
        .replace(/[^a-z0-9]+/g, '');
      if (host) return host.slice(0, 24);
    }
  } catch {
    // fallback below
  }

  return 'loja';
}

function buildCleanUrlFallbackId(parsed: URL): string {
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const cleanPath = parsed.pathname.replace(/\/+$/, '').toLowerCase() || '/';
  const normalized = `${host}${cleanPath}`;
  if (normalized.length <= 96 && /^[a-z0-9./_-]+$/.test(normalized)) {
    return normalized.replace(/[^a-z0-9._-]+/g, '_');
  }
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  const tail = cleanPath
    .split('/')
    .filter(Boolean)
    .pop()
    ?.replace(/[^a-z0-9]+/gi, '')
    .slice(0, 18);
  return tail ? `url_${tail.toLowerCase()}_${hash}` : `url_${hash}`;
}

export function getCanonicalProductId(
  url: string,
  store?: string,
): CanonicalProductIdentity | null {
  const raw = String(url || '').trim();
  if (!raw) return null;

  const cleanUrl = recoverCleanUrlFromCaptchaWall(raw);
  if (!cleanUrl || isCaptchaOrSecurityWallUrl(cleanUrl)) return null;

  let parsed: URL;
  try {
    parsed = new URL(/^https?:\/\//i.test(cleanUrl) ? cleanUrl : `https://${cleanUrl}`);
  } catch {
    return null;
  }

  const storeSlug = normalizeDedupStoreSlug(store, parsed.toString());
  const fullHref = parsed.toString();
  const pathname = parsed.pathname;

  // 1. Mercado Livre: extract MLBxxxxxxxxxx (catalog /p/MLB... or listing /MLB-... or wid=MLB...)
  if (storeSlug === 'mercadolivre') {
    const mlMatch =
      pathname.match(/\/p\/(MLB-?\d{6,14})\b/i) ||
      pathname.match(/\/(MLB-?\d{6,14})\b/i) ||
      fullHref.match(/[?&#](?:wid|item_id|product_id)=(MLB-?\d{6,14})\b/i) ||
      fullHref.match(/\b(MLB-?\d{6,14})\b/i);
    if (mlMatch?.[1]) {
      const canonicalId = mlMatch[1].toUpperCase().replace(/-/g, '');
      return {
        storeSlug,
        canonicalId,
        redisKey: `posted:${storeSlug}:${canonicalId}`,
        hasStrongId: true,
      };
    }
    const shortMatch =
      parsed.hostname.toLowerCase() === 'meli.la'
        ? pathname.match(/^\/([A-Za-z0-9_-]{4,24})/)
        : pathname.match(/^\/sec\/([A-Za-z0-9_-]{4,24})/i);
    if (shortMatch?.[1]) {
      const canonicalId = `SHORT_${shortMatch[1]}`;
      return {
        storeSlug,
        canonicalId,
        redisKey: `posted:${storeSlug}:${canonicalId}`,
        hasStrongId: false,
      };
    }
  }

  // 2. Amazon: extract 10-character ASIN (e.g. B0XXXXXXXX)
  if (storeSlug === 'amazon') {
    const asinMatch =
      pathname.match(
        /\/(?:dp|gp\/product|gp\/aw\/d|exec\/obidos\/ASIN|product)\/([A-Z0-9]{10})(?:[/?#]|$)/i,
      ) ||
      fullHref.match(/[?&]asin=([A-Z0-9]{10})\b/i) ||
      pathname.match(/\b(B0[A-Z0-9]{8})\b/i);
    if (asinMatch?.[1]) {
      const canonicalId = asinMatch[1].toUpperCase();
      return {
        storeSlug,
        canonicalId,
        redisKey: `posted:${storeSlug}:${canonicalId}`,
        hasStrongId: true,
      };
    }
  }

  // 3. Shopee: extract shopId + itemId (or numeric product ID)
  if (storeSlug === 'shopee') {
    const shopeeIds = extractShopeeIdsFromUrl(fullHref);
    if (shopeeIds?.shopId && shopeeIds?.itemId) {
      const canonicalId = `${shopeeIds.shopId}_${shopeeIds.itemId}`;
      return {
        storeSlug,
        canonicalId,
        redisKey: `posted:${storeSlug}:${canonicalId}`,
        hasStrongId: true,
      };
    }
    const shopeeItemOnly = pathname.match(/\/(\d{7,15})(?:\/|$)/);
    if (shopeeItemOnly?.[1]) {
      const canonicalId = shopeeItemOnly[1];
      return {
        storeSlug,
        canonicalId,
        redisKey: `posted:${storeSlug}:${canonicalId}`,
        hasStrongId: true,
      };
    }
  }

  // 4. KaBuM: /produto/<id>
  if (storeSlug === 'kabum') {
    const kabumMatch = pathname.match(/\/produto\/(\d{3,14})\b/i);
    if (kabumMatch?.[1]) {
      const canonicalId = kabumMatch[1];
      return {
        storeSlug,
        canonicalId,
        redisKey: `posted:${storeSlug}:${canonicalId}`,
        hasStrongId: true,
      };
    }
  }

  // 5. Magalu: /p/<alphanumeric_id>/
  if (storeSlug === 'magalu') {
    const magaluMatch = pathname.match(/\/p\/([a-z0-9]{5,16})(?:\/|$)/i);
    if (magaluMatch?.[1]) {
      const canonicalId = magaluMatch[1].toLowerCase();
      return {
        storeSlug,
        canonicalId,
        redisKey: `posted:${storeSlug}:${canonicalId}`,
        hasStrongId: true,
      };
    }
  }

  // 6. AliExpress: /item/<numeric_id>.html
  if (storeSlug === 'aliexpress') {
    const aliMatch = pathname.match(/\/item\/(\d{6,20})(?:\.html|\/|$)/i);
    if (aliMatch?.[1]) {
      const canonicalId = aliMatch[1];
      return {
        storeSlug,
        canonicalId,
        redisKey: `posted:${storeSlug}:${canonicalId}`,
        hasStrongId: true,
      };
    }
  }

  // 7. Generic fallback: clean URL without query string (?) and without hash (#)
  const fallbackId = buildCleanUrlFallbackId(parsed);
  return {
    storeSlug,
    canonicalId: fallbackId,
    redisKey: `posted:${storeSlug}:${fallbackId}`,
    hasStrongId: false,
  };
}

export function resolveBestCanonicalProductId(
  primaryUrl?: string | null,
  secondaryUrl?: string | null,
  store?: string,
): CanonicalProductIdentity | null {
  const first = primaryUrl ? getCanonicalProductId(primaryUrl, store) : null;
  if (first?.hasStrongId) return first;
  const second = secondaryUrl ? getCanonicalProductId(secondaryUrl, store) : null;
  if (second?.hasStrongId) return second;
  return first || second;
}

async function runUpstashCommand<T = unknown>(command: Array<string | number>): Promise<T | null> {
  const cfg = getUpstashConfig();
  if (!cfg) return null;

  const resp = await fetch(cfg.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(UPSTASH_TIMEOUT_MS),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Upstash HTTP ${resp.status}: ${errText.slice(0, 160)}`);
  }

  const data = (await resp.json()) as {result?: T; error?: string};
  if (data.error) {
    throw new Error(`Upstash Redis error: ${data.error}`);
  }
  return (data.result ?? null) as T | null;
}

async function readPostedRecord(redisKey: string): Promise<PostedProductRecord | null> {
  loadLocalFallbackStoreOnce();

  const upstash = getUpstashConfig();
  if (upstash) {
    try {
      const rawVal = await runUpstashCommand<string | null>(['GET', redisKey]);
      if (rawVal === null || rawVal === undefined) {
        return null;
      }
      if (typeof rawVal === 'string') {
        try {
          const parsed = JSON.parse(rawVal) as Partial<PostedProductRecord>;
          if (parsed && typeof parsed === 'object') {
            return {
              title: String(parsed.title || ''),
              price:
                typeof parsed.price === 'number' && Number.isFinite(parsed.price) && parsed.price > 0
                  ? parsed.price
                  : null,
              postedAt: String(parsed.postedAt || new Date().toISOString()),
              store: String(parsed.store || ''),
              canonicalId: String(parsed.canonicalId || ''),
              url: typeof parsed.url === 'string' ? parsed.url : undefined,
            };
          }
        } catch {
          return {
            title: '',
            price: null,
            postedAt: new Date().toISOString(),
            store: '',
            canonicalId: redisKey,
          };
        }
      }
      return null;
    } catch (err) {
      console.error(
        `[DEDUP] Erro de rede ao consultar Upstash Redis (${redisKey}): ${err instanceof Error ? err.message : String(err)} — consultando cache local em memória.`,
      );
    }
  }

  const localEntry = localFallbackStore.get(redisKey);
  if (!localEntry) return null;
  if (localEntry.expiresAtMs <= Date.now()) {
    localFallbackStore.delete(redisKey);
    return null;
  }
  return localEntry.record;
}

async function writePostedRecord(
  redisKey: string,
  record: PostedProductRecord,
  ttlSeconds: number,
): Promise<void> {
  loadLocalFallbackStoreOnce();

  // Always update local in-memory/file mirror too so transient Redis errors don't allow instant duplicates
  localFallbackStore.set(redisKey, {
    expiresAtMs: Date.now() + ttlSeconds * 1000,
    record,
  });

  const upstash = getUpstashConfig();
  if (upstash) {
    try {
      await runUpstashCommand(['SET', redisKey, JSON.stringify(record), 'EX', ttlSeconds]);
      return;
    } catch (err) {
      console.error(
        `[DEDUP] Erro de rede ao gravar chave no Upstash Redis (${redisKey}): ${err instanceof Error ? err.message : String(err)} — mantido no fallback local.`,
      );
    }
  }

  schedulePersistLocalFallbackStore();
}

async function withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = inFlightKeyLocks.get(key) || Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  inFlightKeyLocks.set(key, chained);

  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (inFlightKeyLocks.get(key) === chained) {
      inFlightKeyLocks.delete(key);
    }
  }
}

export async function checkAndReserveProductForPost(input: {
  url?: string | null;
  fallbackUrl?: string | null;
  store?: string;
  title: string;
  price?: number | null;
  forceAllow?: boolean;
}): Promise<DedupCheckResult> {
  initPostedProductDedupStore();

  const identity = resolveBestCanonicalProductId(input.url, input.fallbackUrl, input.store);
  if (!identity) {
    return {
      allowed: true,
      reason: 'no_key',
      redisKey: null,
      canonicalId: null,
      storeSlug: null,
    };
  }

  return await withKeyLock(identity.redisKey, async () => {
    const existing = await readPostedRecord(identity.redisKey);
    const incomingPrice =
      typeof input.price === 'number' && Number.isFinite(input.price) && input.price > 0
        ? Math.round(input.price * 100) / 100
        : null;
    const ttlSeconds = getPostCooldownSeconds();

    if (existing && !input.forceAllow) {
      const prevPrice =
        typeof existing.price === 'number' && Number.isFinite(existing.price) && existing.price > 0
          ? existing.price
          : null;

      if (prevPrice && incomingPrice && incomingPrice < prevPrice) {
        const dropRatio = (prevPrice - incomingPrice) / prevPrice;
        if (dropRatio >= PRICE_DROP_REPOST_THRESHOLD) {
          const dropPct = Math.round(dropRatio * 100);
          const updatedRecord: PostedProductRecord = {
            title: String(input.title || existing.title || '').slice(0, 180),
            price: incomingPrice,
            postedAt: new Date().toISOString(),
            store: identity.storeSlug,
            canonicalId: identity.canonicalId,
            url: input.url || input.fallbackUrl || existing.url,
          };
          await writePostedRecord(identity.redisKey, updatedRecord, ttlSeconds);
          console.log(
            `[DEDUP] Queda real de preço (-${dropPct}%: R$ ${prevPrice.toFixed(2)} -> R$ ${incomingPrice.toFixed(2)}) para ${identity.canonicalId} — permitindo repostagem e atualizando TTL (${getPostCooldownDays()}d).`,
          );
          return {
            allowed: true,
            reason: 'price_drop',
            redisKey: identity.redisKey,
            canonicalId: identity.canonicalId,
            storeSlug: identity.storeSlug,
            existing,
            previousPrice: prevPrice,
            priceDropPercent: dropPct,
          };
        }
      }

      console.log(
        `[DEDUP] Produto já postado recentemente, ignorando: ${identity.canonicalId} (chave=${identity.redisKey})`,
      );
      return {
        allowed: false,
        reason: 'already_posted',
        redisKey: identity.redisKey,
        canonicalId: identity.canonicalId,
        storeSlug: identity.storeSlug,
        existing,
        previousPrice: prevPrice,
      };
    }

    const newRecord: PostedProductRecord = {
      title: String(input.title || '').slice(0, 180),
      price: incomingPrice,
      postedAt: new Date().toISOString(),
      store: identity.storeSlug,
      canonicalId: identity.canonicalId,
      url: input.url || input.fallbackUrl || undefined,
    };
    await writePostedRecord(identity.redisKey, newRecord, ttlSeconds);

    return {
      allowed: true,
      reason: existing ? 'forced' : 'new',
      redisKey: identity.redisKey,
      canonicalId: identity.canonicalId,
      storeSlug: identity.storeSlug,
      existing,
    };
  });
}

export async function recordProductPosted(input: {
  url?: string | null;
  fallbackUrl?: string | null;
  store?: string;
  title: string;
  price?: number | null;
}): Promise<CanonicalProductIdentity | null> {
  initPostedProductDedupStore();

  const identity = resolveBestCanonicalProductId(input.url, input.fallbackUrl, input.store);
  if (!identity) return null;

  await withKeyLock(identity.redisKey, async () => {
    const incomingPrice =
      typeof input.price === 'number' && Number.isFinite(input.price) && input.price > 0
        ? Math.round(input.price * 100) / 100
        : null;
    const record: PostedProductRecord = {
      title: String(input.title || '').slice(0, 180),
      price: incomingPrice,
      postedAt: new Date().toISOString(),
      store: identity.storeSlug,
      canonicalId: identity.canonicalId,
      url: input.url || input.fallbackUrl || undefined,
    };
    await writePostedRecord(identity.redisKey, record, getPostCooldownSeconds());
  });

  return identity;
}

export function extractLowestBrlPriceFromPromoText(text: string): number | null {
  if (!text) return null;
  const porMatch = text.match(
    /(?:por|apenas|valor|pre[cç]o|sai\s+por)\s*:?\s*\*?R\$\s*([0-9]{1,3}(?:\.[0-9]{3})*,[0-9]{2}|[0-9]+,[0-9]{2})/i,
  );
  const parsePtBr = (raw: string): number | null => {
    const val = Number(raw.replace(/\./g, '').replace(',', '.').trim());
    return Number.isFinite(val) && val > 0 ? Math.round(val * 100) / 100 : null;
  };
  if (porMatch?.[1]) {
    const p = parsePtBr(porMatch[1]);
    if (p) return p;
  }
  const all = [
    ...text.matchAll(/R\$\s*([0-9]{1,3}(?:\.[0-9]{3})*,[0-9]{2}|[0-9]+,[0-9]{2})/gi),
  ]
    .map((m) => parsePtBr(m[1]))
    .filter((v): v is number => v !== null && v > 0);
  return all.length > 0 ? Math.min(...all) : null;
}
