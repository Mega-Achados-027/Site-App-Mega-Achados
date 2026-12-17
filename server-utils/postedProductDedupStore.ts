import crypto from 'crypto';
import {
  extractShopeeIdsFromUrl,
  isCaptchaOrSecurityWallUrl,
  recoverCleanUrlFromCaptchaWall,
} from './mirrorUrlUtils.ts';

export interface CanonicalProductIdentity {
  storeSlug: string;
  canonicalId: string;
  redisKey: string;
  hasStrongId: boolean;
}

export interface DedupCheckResult {
  allowed: boolean;
  reason: 'new' | 'forced' | 'already_posted' | 'redis_unavailable' | 'no_key';
  redisKey: string | null;
  canonicalId: string | null;
  storeSlug: string | null;
}

const DEFAULT_COOLDOWN_DAYS = 7;
const DEFAULT_TTL_SECONDS = 604_800; // 7 dias exatos (7 * 24 * 60 * 60)
const UPSTASH_TIMEOUT_MS = 5_000;

let initLogged = false;

function cleanEnvValue(raw: string | undefined): string {
  let v = String(raw || '').trim();
  while (
    v.length >= 2 &&
    ((v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'")) ||
      (v.startsWith('`') && v.endsWith('`')))
  ) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

export function getPostCooldownDays(): number {
  const raw = Number(cleanEnvValue(process.env.POST_COOLDOWN_DAYS));
  if (Number.isFinite(raw) && raw > 0) {
    return Math.min(365, Math.max(1, Math.round(raw)));
  }
  return DEFAULT_COOLDOWN_DAYS;
}

export function getPostCooldownSeconds(): number {
  const rawDays = Number(cleanEnvValue(process.env.POST_COOLDOWN_DAYS));
  if (Number.isFinite(rawDays) && rawDays > 0) {
    return Math.max(60, Math.round(rawDays * 24 * 60 * 60));
  }
  return DEFAULT_TTL_SECONDS;
}

function getUpstashConfig(): {url: string; token: string} | null {
  const url = cleanEnvValue(process.env.UPSTASH_REDIS_REST_URL).replace(/\/+$/, '');
  const token = cleanEnvValue(process.env.UPSTASH_REDIS_REST_TOKEN);
  if (!url || !token) return null;
  if (!/^https?:\/\//i.test(url)) return null;
  return {url, token};
}

export function isUpstashDedupConfigured(): boolean {
  return Boolean(getUpstashConfig());
}

export function initPostedProductDedupStore(): void {
  if (initLogged) return;
  initLogged = true;

  const upstash = getUpstashConfig();
  const ttlSeconds = getPostCooldownSeconds();
  if (upstash) {
    let hostLabel = 'upstash.io';
    try {
      hostLabel = new URL(upstash.url).hostname;
    } catch {
      // keep default
    }
    console.log(
      `[DEDUP] Upstash Redis exclusivo ativo (${hostLabel}) — trava atômica SET NX EX ${ttlSeconds} (${Math.round(ttlSeconds / 86400)} dia(s)).`,
    );
  } else {
    console.error(
      `[DEDUP] ERRO: UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN não configuradas! Configure as variáveis do Upstash Redis no Render para habilitar o controle anti-duplicidade atômico (SET NX EX ${ttlSeconds}).`,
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
    combined.includes('shopee') ||
    combined.includes('shp.ee') ||
    combined.includes('shope.ee')
  ) {
    return 'shopee';
  }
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
  if (combined.includes('pontofrio') || combined.includes('ponto.com.br')) {
    return 'ponto';
  }
  if (combined.includes('extra.com.br')) {
    return 'extra';
  }
  if (combined.includes('americanas')) {
    return 'americanas';
  }
  if (combined.includes('carrefour')) {
    return 'carrefour';
  }
  if (combined.includes('terabyteshop') || combined.includes('terabyte')) {
    return 'terabyte';
  }
  if (combined.includes('pichau')) {
    return 'pichau';
  }
  if (combined.includes('netshoes')) {
    return 'netshoes';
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
  // Always strip query string (?utm_*, ?af_siteid=*, etc.) and hash (#...)
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const cleanPath = parsed.pathname.replace(/\/+$/, '').toLowerCase() || '/';
  const cleanUrlWithoutQuery = `${host}${cleanPath}`;
  if (cleanUrlWithoutQuery.length <= 120 && /^[a-z0-9./_-]+$/.test(cleanUrlWithoutQuery)) {
    return cleanUrlWithoutQuery;
  }
  const hash = crypto.createHash('sha256').update(cleanUrlWithoutQuery).digest('hex').slice(0, 16);
  const tail = cleanPath
    .split('/')
    .filter(Boolean)
    .pop()
    ?.replace(/[^a-z0-9]+/gi, '')
    .slice(0, 20);
  return tail ? `${host}_${tail.toLowerCase()}_${hash}` : `${host}_${hash}`;
}

/**
 * Extracts a normalized, tracking-free unique product key for Redis deduplication.
 * Never uses the full URL with query params or volatile slugs when a product ID exists.
 *
 * Examples:
 * - Shopee:        posted:shopee:{shop_id}.{item_id}
 * - Amazon:        posted:amazon:{ASIN}
 * - Mercado Livre: posted:mercadolivre:{MLB...}
 * - Magalu:        posted:magalu:{code}
 * - KaBuM!:        posted:kabum:{id}
 * - Fallback:      posted:{store}:{clean_url_without_query_string}
 */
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

  // 1. Shopee: extract shop_id.item_id (regex -i\.(\d+\.\d+), /product/{shop}/{item}, /opaanlp/{shop}/{item}, etc.)
  if (storeSlug === 'shopee') {
    const directPairMatch =
      pathname.match(/-i\.(\d+\.\d+)/i) || fullHref.match(/-i\.(\d+\.\d+)/i);
    if (directPairMatch?.[1]) {
      const canonicalId = directPairMatch[1];
      return {
        storeSlug,
        canonicalId,
        redisKey: `posted:shopee:${canonicalId}`,
        hasStrongId: true,
      };
    }

    const shopeeIds = extractShopeeIdsFromUrl(fullHref);
    if (shopeeIds?.shopId && shopeeIds?.itemId) {
      const canonicalId = `${shopeeIds.shopId}.${shopeeIds.itemId}`;
      return {
        storeSlug,
        canonicalId,
        redisKey: `posted:shopee:${canonicalId}`,
        hasStrongId: true,
      };
    }

    const shopeeItemOnly = pathname.match(/\/(\d{7,15})(?:\/|$)/);
    if (shopeeItemOnly?.[1]) {
      const canonicalId = shopeeItemOnly[1];
      return {
        storeSlug,
        canonicalId,
        redisKey: `posted:shopee:${canonicalId}`,
        hasStrongId: true,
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
        redisKey: `posted:amazon:${canonicalId}`,
        hasStrongId: true,
      };
    }
  }

  // 3. Mercado Livre: extract MLBxxxxxxxxxx (/p/MLB..., /MLB-..., wid=MLB..., item_id=MLB...)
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
        redisKey: `posted:mercadolivre:${canonicalId}`,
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
        redisKey: `posted:mercadolivre:${canonicalId}`,
        hasStrongId: false,
      };
    }
  }

  // 4. Magalu (magazineluiza.com.br / magazinevoce.com.br): /p/<alphanumeric_id>/
  if (storeSlug === 'magalu') {
    const magaluMatch = pathname.match(/\/p\/([a-z0-9]{5,16})(?:\/|$)/i);
    if (magaluMatch?.[1]) {
      const canonicalId = magaluMatch[1].toLowerCase();
      return {
        storeSlug,
        canonicalId,
        redisKey: `posted:magalu:${canonicalId}`,
        hasStrongId: true,
      };
    }
  }

  // 5. KaBuM!: /produto/<id>
  if (storeSlug === 'kabum') {
    const kabumMatch = pathname.match(/\/produto\/(\d{3,14})\b/i);
    if (kabumMatch?.[1]) {
      const canonicalId = kabumMatch[1];
      return {
        storeSlug,
        canonicalId,
        redisKey: `posted:kabum:${canonicalId}`,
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
        redisKey: `posted:aliexpress:${canonicalId}`,
        hasStrongId: true,
      };
    }
  }

  // 7. Casas Bahia / Ponto / Extra: /p/<numeric_id> or -<numeric_id>/p
  if (storeSlug === 'casasbahia' || storeSlug === 'ponto' || storeSlug === 'extra') {
    const viaMatch =
      pathname.match(/\/p\/(\d{5,15})(?:\/|$)/i) ||
      pathname.match(/-(\d{5,15})\/p(?:\/|$)/i) ||
      pathname.match(/\/(\d{6,15})(?:\/|$)/);
    if (viaMatch?.[1]) {
      const canonicalId = viaMatch[1];
      return {
        storeSlug,
        canonicalId,
        redisKey: `posted:${storeSlug}:${canonicalId}`,
        hasStrongId: true,
      };
    }
  }

  // 8. Americanas / Terabyte / Carrefour / Netshoes
  if (storeSlug === 'americanas' || storeSlug === 'terabyte') {
    const prodMatch = pathname.match(/\/produto\/(\d{3,15})\b/i);
    if (prodMatch?.[1]) {
      const canonicalId = prodMatch[1];
      return {
        storeSlug,
        canonicalId,
        redisKey: `posted:${storeSlug}:${canonicalId}`,
        hasStrongId: true,
      };
    }
  }
  if (storeSlug === 'carrefour') {
    const carfMatch =
      pathname.match(/-(\d{6,15})\/p(?:\/|$)/i) || pathname.match(/\/p\/(\d{6,15})(?:\/|$)/i);
    if (carfMatch?.[1]) {
      const canonicalId = carfMatch[1];
      return {
        storeSlug,
        canonicalId,
        redisKey: `posted:carrefour:${canonicalId}`,
        hasStrongId: true,
      };
    }
  }
  if (storeSlug === 'netshoes') {
    const skuMatch = pathname.match(/\/([a-z0-9]{3}-\d{4}-\d{3})(?:\/|$)/i);
    if (skuMatch?.[1]) {
      const canonicalId = skuMatch[1].toUpperCase();
      return {
        storeSlug,
        canonicalId,
        redisKey: `posted:netshoes:${canonicalId}`,
        hasStrongId: true,
      };
    }
  }

  // 9. Clean fallback: URL without query string (?) and without hash (#)
  const fallbackId = buildCleanUrlFallbackId(parsed);
  return {
    storeSlug,
    canonicalId: fallbackId,
    redisKey: `posted:${storeSlug}:${fallbackId}`,
    hasStrongId: false,
  };
}

export function extractFirstProductUrlFromText(text?: string | null): string | null {
  const raw = String(text || '');
  if (!raw) return null;
  const matches = raw.match(/https?:\/\/[^\s<>"'\])]+/gi) || [];
  for (const m of matches) {
    const cleaned = m.replace(/[.,;!?)]+$/, '').trim();
    if (!cleaned) continue;
    if (/chat\.whatsapp\.com|whatsapp\.com\/channel|t\.me\/|megaachados027/i.test(cleaned)) {
      continue;
    }
    return cleaned;
  }
  return null;
}

export function resolveBestCanonicalProductId(
  primaryUrl?: string | null,
  secondaryUrl?: string | null,
  store?: string,
  extraFallbackText?: string | null,
): CanonicalProductIdentity | null {
  const candidates = [primaryUrl, secondaryUrl, extractFirstProductUrlFromText(extraFallbackText)]
    .map((u) => (u ? getCanonicalProductId(u, store) : null))
    .filter((id): id is CanonicalProductIdentity => Boolean(id));

  const strong = candidates.find((c) => c.hasStrongId);
  if (strong) return strong;
  return candidates[0] || null;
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

/**
 * Non-mutating read check against Upstash Redis (EXISTS key).
 * Useful to filter already-posted products BEFORE downloading images or enqueueing.
 */
export async function isProductPostedInRedis(input: {
  url?: string | null;
  fallbackUrl?: string | null;
  store?: string;
  textFallback?: string | null;
}): Promise<{posted: boolean; redisKey: string | null; canonicalId: string | null}> {
  initPostedProductDedupStore();

  const identity = resolveBestCanonicalProductId(
    input.url,
    input.fallbackUrl,
    input.store,
    input.textFallback,
  );
  if (!identity) {
    return {posted: false, redisKey: null, canonicalId: null};
  }

  const cfg = getUpstashConfig();
  if (!cfg) {
    return {posted: false, redisKey: identity.redisKey, canonicalId: identity.canonicalId};
  }

  try {
    const exists = await runUpstashCommand<number>(['EXISTS', identity.redisKey]);
    return {
      posted: exists === 1,
      redisKey: identity.redisKey,
      canonicalId: identity.canonicalId,
    };
  } catch (err) {
    console.error(
      `[DEDUP] Erro ao consultar EXISTS no Redis para ${identity.redisKey}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return {posted: false, redisKey: identity.redisKey, canonicalId: identity.canonicalId};
  }
}

/**
 * Batch non-mutating check against Upstash Redis using a single MGET call.
 * Returns a Set of redisKeys that already exist in Redis.
 */
export async function getExistingRedisProductKeys(keys: string[]): Promise<Set<string>> {
  initPostedProductDedupStore();
  const uniqueKeys = Array.from(new Set(keys.filter(Boolean)));
  const existing = new Set<string>();
  if (uniqueKeys.length === 0) return existing;

  const cfg = getUpstashConfig();
  if (!cfg) return existing;

  try {
    const values = await runUpstashCommand<Array<string | null>>(['MGET', ...uniqueKeys]);
    if (Array.isArray(values)) {
      for (let i = 0; i < uniqueKeys.length; i++) {
        if (values[i] !== null && values[i] !== undefined) {
          existing.add(uniqueKeys[i]);
        }
      }
    }
  } catch (err) {
    console.error(
      `[DEDUP] Erro ao consultar MGET (${uniqueKeys.length} chaves) no Upstash Redis: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return existing;
}

/**
 * Atomic Redis lock executed BEFORE dispatching an offer to any channel (WhatsApp/Telegram/Webhook).
 * Uses: SET <key> "1" NX EX 604800
 *
 * - If Redis returns "OK": key was created atomically -> LIBERADA (nova no Redis).
 * - If Redis returns null/false: key already exists -> BLOQUEADA (duplicada) -> caller MUST abort immediately.
 */
export async function checkAndReserveProductForPost(input: {
  url?: string | null;
  fallbackUrl?: string | null;
  store?: string;
  title: string;
  price?: number | null;
  textFallback?: string | null;
  forceAllow?: boolean;
}): Promise<DedupCheckResult> {
  initPostedProductDedupStore();

  const identity = resolveBestCanonicalProductId(
    input.url,
    input.fallbackUrl,
    input.store,
    input.textFallback,
  );
  if (!identity) {
    console.warn(
      `[DEDUP] Nenhuma URL válida encontrada para gerar chave ("${String(input.title || '').slice(0, 60)}") — seguindo sem chave.`,
    );
    return {
      allowed: true,
      reason: 'no_key',
      redisKey: null,
      canonicalId: null,
      storeSlug: null,
    };
  }

  const ttlSeconds = getPostCooldownSeconds();
  const cfg = getUpstashConfig();

  if (!cfg) {
    console.error(
      `[DEDUP] Chave=${identity.redisKey} | BLOQUEADA (Upstash Redis não configurado — defina UPSTASH_REDIS_REST_URL e UPSTASH_REDIS_REST_TOKEN no Render).`,
    );
    return {
      allowed: false,
      reason: 'redis_unavailable',
      redisKey: identity.redisKey,
      canonicalId: identity.canonicalId,
      storeSlug: identity.storeSlug,
    };
  }

  try {
    if (input.forceAllow) {
      await runUpstashCommand<string | null>(['SET', identity.redisKey, '1', 'EX', ttlSeconds]);
      console.log(
        `[DEDUP] Chave=${identity.redisKey} | LIBERADA (reenvio forçado no Redis, TTL=${ttlSeconds}s) | Oferta="${String(input.title || '').slice(0, 60)}"`,
      );
      return {
        allowed: true,
        reason: 'forced',
        redisKey: identity.redisKey,
        canonicalId: identity.canonicalId,
        storeSlug: identity.storeSlug,
      };
    }

    // Atomic check-and-set: SET key "1" NX EX 604800
    const setResult = await runUpstashCommand<string | null>([
      'SET',
      identity.redisKey,
      '1',
      'NX',
      'EX',
      ttlSeconds,
    ]);

    if (setResult === 'OK') {
      console.log(
        `[DEDUP] Chave=${identity.redisKey} | LIBERADA (nova no Redis, TTL=${ttlSeconds}s) | Oferta="${String(input.title || '').slice(0, 60)}"`,
      );
      return {
        allowed: true,
        reason: 'new',
        redisKey: identity.redisKey,
        canonicalId: identity.canonicalId,
        storeSlug: identity.storeSlug,
      };
    }

    console.log(
      `[DEDUP] Chave=${identity.redisKey} | BLOQUEADA (duplicada) | Oferta="${String(input.title || '').slice(0, 60)}"`,
    );
    return {
      allowed: false,
      reason: 'already_posted',
      redisKey: identity.redisKey,
      canonicalId: identity.canonicalId,
      storeSlug: identity.storeSlug,
    };
  } catch (err) {
    console.error(
      `[DEDUP] Chave=${identity.redisKey} | BLOQUEADA (erro de conexão no Upstash Redis: ${err instanceof Error ? err.message : String(err)}) — abortando envio para evitar duplicidade.`,
    );
    return {
      allowed: false,
      reason: 'redis_unavailable',
      redisKey: identity.redisKey,
      canonicalId: identity.canonicalId,
      storeSlug: identity.storeSlug,
    };
  }
}

export async function recordProductPosted(input: {
  url?: string | null;
  fallbackUrl?: string | null;
  store?: string;
  title: string;
  price?: number | null;
  textFallback?: string | null;
}): Promise<CanonicalProductIdentity | null> {
  initPostedProductDedupStore();

  const identity = resolveBestCanonicalProductId(
    input.url,
    input.fallbackUrl,
    input.store,
    input.textFallback,
  );
  if (!identity) return null;

  const cfg = getUpstashConfig();
  if (!cfg) return identity;

  const ttlSeconds = getPostCooldownSeconds();
  try {
    await runUpstashCommand<string | null>(['SET', identity.redisKey, '1', 'EX', ttlSeconds]);
    console.log(
      `[DEDUP] Chave=${identity.redisKey} | REGISTRADA no Redis (TTL=${ttlSeconds}s) | Oferta="${String(input.title || '').slice(0, 60)}"`,
    );
  } catch (err) {
    console.error(
      `[DEDUP] Erro ao registrar chave no Upstash Redis (${identity.redisKey}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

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
