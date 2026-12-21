import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

export interface MlSessionRecord {
  cookie: string;
  csrfToken: string;
  userAgent: string;
  tag: string;
  customEndpoint?: string;
  sampleUrl?: string;
  verified: boolean;
  expired?: boolean;
  updatedAt: string;
  lastVerifiedAt: string | null;
  lastGeneratedShortUrl: string | null;
  lastError: string | null;
}

export interface MlSessionPublicStatus {
  connected: boolean;
  verified: boolean;
  tag: string;
  hasCsrfToken: boolean;
  persistedEncrypted: boolean;
  redisPersisted?: boolean;
  updatedAt: string | null;
  lastVerifiedAt: string | null;
  lastGeneratedShortUrl: string | null;
  lastError: string | null;
  cachedLinksCount: number;
}

export interface MlLinkGenerationResult {
  originalUrl: string;
  shortUrl: string | null;
  longUrl: string | null;
  ok: boolean;
  cached?: boolean;
  temporaryError?: boolean;
  authExpired?: boolean;
  error?: string;
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const SESSION_SECRET_FILE = path.join(DATA_DIR, '.session-secret');
const SESSION_ENC_FILE = path.join(DATA_DIR, 'ml-affiliate-session.enc.json');
const SHORTLINK_CACHE_FILE = path.join(DATA_DIR, 'ml-shortlinks-cache.json');
const DEFAULT_ML_TAG = 'mh20241004134402';
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const ML_REDIS_SESSION_KEY = 'ml:affiliate:session';
const ML_REDIS_CACHE_KEY = 'ml:affiliate:cache';
const ML_REDIS_TTL_SEC = 90 * 24 * 60 * 60; // 90 dias
const ML_UPSTASH_TIMEOUT_MS = 6_000;
const ML_KEEPALIVE_INTERVAL_MS = 45 * 60 * 1000; // 45 minutos

const OFFICIAL_ML_SHORT_RE = /^https:\/\/(?:meli\.la\/[A-Za-z0-9_-]+|mercadolivre\.com\/sec\/[A-Za-z0-9_-]+)/i;

const ALLOWED_ML_PRODUCT_HOSTS = new Set([
  'mercadolivre.com.br',
  'www.mercadolivre.com.br',
  'produto.mercadolivre.com.br',
  'lista.mercadolivre.com.br',
  'mercadolibre.com.br',
  'www.mercadolibre.com.br',
  'meli.la',
  'mercadolivre.com',
]);

let inMemorySession: MlSessionRecord | null = null;
const shortlinkCache = new Map<string, string>();
let cacheLoaded = false;
let sessionLoaded = false;
let redisHydrationPromise: Promise<void> | null = null;
let redisHydratedOnce = false;
let keepAliveInterval: ReturnType<typeof setInterval> | null = null;
let isKeepAliveInFlight = false;

export function isOfficialMlShortUrl(url: string | null | undefined): boolean {
  return Boolean(url && OFFICIAL_ML_SHORT_RE.test(url.trim()));
}

let cachedPersistenceSecret: string | null = null;
let cachedPersistenceKey: Buffer | null = null;
let cachedRedisSecret: string | null = null;
let cachedRedisKey: Buffer | null = null;
let shortlinkPersistTimer: ReturnType<typeof setTimeout> | null = null;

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

function getUpstashMlConfig(): {url: string; token: string} | null {
  const url = cleanEnvValue(process.env.UPSTASH_REDIS_REST_URL).replace(/\/+$/, '');
  const token = cleanEnvValue(process.env.UPSTASH_REDIS_REST_TOKEN);
  if (!url || !token || !/^https?:\/\//i.test(url)) return null;
  return {url, token};
}

async function runUpstashMlCmd(
  cmd: Array<string | number>,
): Promise<{ok: boolean; result?: unknown; error?: string}> {
  const cfg = getUpstashMlConfig();
  if (!cfg) return {ok: false, error: 'upstash-unconfigured'};
  try {
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(cmd),
      signal: AbortSignal.timeout(ML_UPSTASH_TIMEOUT_MS),
    });
    if (!res.ok) return {ok: false, error: `HTTP ${res.status}`};
    const json = (await res.json()) as {result?: unknown; error?: string};
    if (json?.error) return {ok: false, error: json.error};
    return {ok: true, result: json?.result};
  } catch (err) {
    return {ok: false, error: err instanceof Error ? err.message : String(err)};
  }
}

function setBoundedShortlinkCache(key: string, value: string) {
  shortlinkCache.delete(key);
  shortlinkCache.set(key, value);
  while (shortlinkCache.size > 1500) {
    const oldest = shortlinkCache.keys().next().value;
    if (oldest === undefined) break;
    shortlinkCache.delete(oldest);
  }
}

function getConfiguredPersistenceKey(): Buffer | null {
  let rawSecret = cleanEnvValue(process.env.ML_SESSION_SECRET || process.env.SESSION_SECRET);
  if (!rawSecret) {
    if (cachedPersistenceSecret && cachedPersistenceKey) {
      return cachedPersistenceKey;
    }
    try {
      if (fs.existsSync(SESSION_SECRET_FILE)) {
        const stored = fs.readFileSync(SESSION_SECRET_FILE, 'utf8').trim();
        if (stored.length >= 32) {
          rawSecret = stored;
        }
      }
      if (!rawSecret) {
        if (!fs.existsSync(DATA_DIR)) {
          fs.mkdirSync(DATA_DIR, {recursive: true});
        }
        rawSecret = crypto.randomBytes(32).toString('hex');
        fs.writeFileSync(SESSION_SECRET_FILE, rawSecret, {encoding: 'utf8', mode: 0o600});
      }
    } catch {
      return null;
    }
  }
  if (!rawSecret) return null;
  if (cachedPersistenceSecret === rawSecret && cachedPersistenceKey) {
    return cachedPersistenceKey;
  }
  cachedPersistenceSecret = rawSecret;
  cachedPersistenceKey = crypto.scryptSync(rawSecret, 'megaachados027-ml-session-v1', 32);
  return cachedPersistenceKey;
}

/**
 * Deterministic AES-256-GCM key for Upstash Redis session persistence so Render restarts/redeploys
 * (which wipe ephemeral local disk files like data/.session-secret) always decrypt cleanly.
 */
function getRedisSessionCipherKey(): Buffer | null {
  const rawSecret =
    cleanEnvValue(process.env.ML_SESSION_SECRET) ||
    cleanEnvValue(process.env.SESSION_SECRET) ||
    cleanEnvValue(process.env.UPSTASH_REDIS_REST_TOKEN);
  if (!rawSecret) return getConfiguredPersistenceKey();
  if (cachedRedisSecret === rawSecret && cachedRedisKey) {
    return cachedRedisKey;
  }
  cachedRedisSecret = rawSecret;
  cachedRedisKey = crypto.scryptSync(rawSecret, 'megaachados027-ml-redis-v1', 32);
  return cachedRedisKey;
}

function encryptSession(record: MlSessionRecord, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = JSON.stringify(record);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64'),
    tag: authTag.toString('base64'),
    data: encrypted.toString('base64'),
  });
}

function decryptSession(payloadStr: string, key: Buffer): MlSessionRecord | null {
  try {
    const parsed = JSON.parse(payloadStr) as {v?: number; iv?: string; tag?: string; data?: string};
    if (!parsed?.iv || !parsed?.tag || !parsed?.data) return null;
    const iv = Buffer.from(parsed.iv, 'base64');
    const authTag = Buffer.from(parsed.tag, 'base64');
    const data = Buffer.from(parsed.data, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    const record = JSON.parse(decrypted) as MlSessionRecord;
    if (!record || typeof record.cookie !== 'string' || !record.cookie.trim()) return null;
    return record;
  } catch {
    return null;
  }
}

function decryptSessionFromRedisPayload(raw: string): MlSessionRecord | null {
  const keysToTry: Buffer[] = [];
  const redisKey = getRedisSessionCipherKey();
  if (redisKey) keysToTry.push(redisKey);
  const localKey = getConfiguredPersistenceKey();
  if (localKey) keysToTry.push(localKey);
  for (const k of getCandidateMlCloudCipherKeys()) {
    keysToTry.push(k);
  }
  for (const key of keysToTry) {
    const decoded = decryptSession(raw, key);
    if (decoded) return decoded;
  }
  return null;
}

export async function saveMlSessionToRedisNow(
  record: MlSessionRecord | null = inMemorySession,
): Promise<boolean> {
  if (!getUpstashMlConfig()) return false;
  if (!record) {
    const delRes = await runUpstashMlCmd(['DEL', ML_REDIS_SESSION_KEY]);
    return delRes.ok;
  }
  const key = getRedisSessionCipherKey();
  if (!key) return false;
  const encrypted = encryptSession(record, key);
  const res = await runUpstashMlCmd(['SET', ML_REDIS_SESSION_KEY, encrypted, 'EX', ML_REDIS_TTL_SEC]);
  return res.ok;
}

export async function saveMlCacheToRedisNow(): Promise<boolean> {
  if (!getUpstashMlConfig()) return false;
  const entries = Array.from(shortlinkCache.entries()).slice(-1500);
  const obj: Record<string, string> = {};
  for (const [k, v] of entries) {
    obj[k] = v;
  }
  const res = await runUpstashMlCmd([
    'SET',
    ML_REDIS_CACHE_KEY,
    JSON.stringify(obj),
    'EX',
    ML_REDIS_TTL_SEC,
  ]);
  return res.ok;
}

function writeShortlinkCacheToDiskAsync(): void {
  const entries = Array.from(shortlinkCache.entries()).slice(-1500);
  const obj: Record<string, string> = {};
  for (const [k, v] of entries) {
    obj[k] = v;
  }
  const tmpFile = `${SHORTLINK_CACHE_FILE}.${process.pid}.tmp`;
  void fs.promises
    .mkdir(DATA_DIR, {recursive: true})
    .then(() => fs.promises.writeFile(tmpFile, JSON.stringify(obj), 'utf8'))
    .then(() => fs.promises.rename(tmpFile, SHORTLINK_CACHE_FILE))
    .catch(() => {
      // Ignore disk write failure
    });
}

function ensureShortlinkCacheLoaded() {
  if (cacheLoaded) return;
  cacheLoaded = true;
  try {
    if (fs.existsSync(SHORTLINK_CACHE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(SHORTLINK_CACHE_FILE, 'utf8')) as Record<
        string,
        string
      >;
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof k === 'string' && typeof v === 'string' && isOfficialMlShortUrl(v)) {
            shortlinkCache.set(k, v);
          }
        }
      }
    }
  } catch {
    // Ignore corrupt cache file
  }
}

function persistShortlinkCache() {
  if (shortlinkPersistTimer) return;
  shortlinkPersistTimer = setTimeout(() => {
    shortlinkPersistTimer = null;
    writeShortlinkCacheToDiskAsync();
    void saveMlCacheToRedisNow();
  }, 500);
  if (typeof shortlinkPersistTimer.unref === 'function') {
    shortlinkPersistTimer.unref();
  }
}

function ensureSessionLoaded() {
  if (sessionLoaded) return;
  sessionLoaded = true;
  ensureShortlinkCacheLoaded();

  const key = getConfiguredPersistenceKey();
  if (key && fs.existsSync(SESSION_ENC_FILE)) {
    try {
      const raw = fs.readFileSync(SESSION_ENC_FILE, 'utf8');
      const restored = decryptSession(raw, key);
      if (restored) {
        inMemorySession = restored;
      }
    } catch {
      // Ignore decrypt error
    }
  }

  if (!inMemorySession) {
    const envBackup = (process.env.ML_SESSION_BACKUP || '').trim();
    if (envBackup) {
      try {
        importMlSessionBundle(envBackup);
      } catch {
        // Ignore invalid env backup
      }
    }
  }
}

function writeSessionToLocalDisk(): void {
  const key = getConfiguredPersistenceKey();
  if (!key) return;
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, {recursive: true});
    }
    if (!inMemorySession) {
      if (fs.existsSync(SESSION_ENC_FILE)) {
        fs.unlinkSync(SESSION_ENC_FILE);
      }
      return;
    }
    const encrypted = encryptSession(inMemorySession, key);
    fs.writeFileSync(SESSION_ENC_FILE, encrypted, {encoding: 'utf8', mode: 0o600});
  } catch {
    // Keep session active in memory
  }
}

function persistSessionIfKeyAvailable(options?: {skipRedis?: boolean}) {
  writeSessionToLocalDisk();
  if (!options?.skipRedis) {
    void saveMlSessionToRedisNow(inMemorySession);
  }
}

export async function ensureMlHydratedFromRedis(): Promise<void> {
  ensureSessionLoaded();
  ensureShortlinkCacheLoaded();
  if (redisHydratedOnce) return;
  if (redisHydrationPromise) {
    await redisHydrationPromise;
    return;
  }
  if (!getUpstashMlConfig()) {
    redisHydratedOnce = true;
    return;
  }

  redisHydrationPromise = (async () => {
    try {
      const [sessionRes, cacheRes] = await Promise.all([
        runUpstashMlCmd(['GET', ML_REDIS_SESSION_KEY]),
        runUpstashMlCmd(['GET', ML_REDIS_CACHE_KEY]),
      ]);

      let loadedCacheCount = 0;
      if (cacheRes.ok && typeof cacheRes.result === 'string' && cacheRes.result.trim()) {
        try {
          const parsedCache = JSON.parse(cacheRes.result) as Record<string, unknown>;
          if (parsedCache && typeof parsedCache === 'object') {
            for (const [k, v] of Object.entries(parsedCache)) {
              if (typeof k === 'string' && typeof v === 'string' && isOfficialMlShortUrl(v)) {
                setBoundedShortlinkCache(k, v);
                loadedCacheCount += 1;
              }
            }
            if (loadedCacheCount > 0) {
              writeShortlinkCacheToDiskAsync();
            }
          }
        } catch {
          // Ignore malformed Redis cache JSON
        }
      }

      let restoredSessionFromRedis = false;
      if (sessionRes.ok && typeof sessionRes.result === 'string' && sessionRes.result.trim()) {
        const decoded = decryptSessionFromRedisPayload(sessionRes.result);
        if (decoded && decoded.cookie.trim()) {
          const localTs = inMemorySession?.updatedAt
            ? new Date(inMemorySession.updatedAt).getTime()
            : 0;
          const redisTs = decoded.updatedAt ? new Date(decoded.updatedAt).getTime() : 0;
          if (!inMemorySession || redisTs >= localTs) {
            inMemorySession = decoded;
            writeSessionToLocalDisk();
            restoredSessionFromRedis = true;
          }
        }
      } else if (inMemorySession && inMemorySession.cookie.trim()) {
        // Warm Redis with existing disk/env session on first boot after migration
        void saveMlSessionToRedisNow(inMemorySession);
      }

      if (shortlinkCache.size > 0 && loadedCacheCount === 0) {
        void saveMlCacheToRedisNow();
      }

      console.log(
        `[ML:Redis] Boot concluído — sessão=${
          inMemorySession && !inMemorySession.expired
            ? `conectada (${inMemorySession.tag}${restoredSessionFromRedis ? ', restaurada do Redis' : ''})`
            : inMemorySession?.expired
              ? 'expirada (aguardando reconexão)'
              : 'não conectada'
        } · cache meli.la=${shortlinkCache.size} link(s)${
          loadedCacheCount > 0 ? ` (${loadedCacheCount} do Redis)` : ''
        }.`,
      );
    } catch (err) {
      console.warn(
        `[ML:Redis] Aviso ao hidratar sessão/cache do Upstash Redis: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      redisHydratedOnce = true;
      redisHydrationPromise = null;
    }
  })();

  await redisHydrationPromise;
}

export async function initMlLinkBuilderFromRedis(): Promise<void> {
  await ensureMlHydratedFromRedis();
  startMlSessionKeepAliveJob();
}

function parseCookieHeaderToMap(cookieStr: string): Map<string, string> {
  const map = new Map<string, string>();
  const parts = String(cookieStr || '').split(';');
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (!name) continue;
    map.set(name, val);
  }
  return map;
}

function extractSetCookieHeaders(res: Response): string[] {
  const hdrs = res.headers as Headers & {getSetCookie?: () => string[]};
  if (typeof hdrs.getSetCookie === 'function') {
    try {
      const list = hdrs.getSetCookie();
      if (Array.isArray(list) && list.length > 0) {
        return list.filter((s) => typeof s === 'string' && s.trim().length > 0);
      }
    } catch {
      // Fallback below
    }
  }
  const combined = res.headers.get('set-cookie');
  if (!combined) return [];
  // Split comma-joined Set-Cookie headers without splitting inside Expires=Mon, 21 Dec ...
  return combined
    .split(/,(?=\s*[!#$%&'*+\-.^_`|~0-9A-Za-z]+=)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const CORE_ML_AUTH_COOKIES = new Set([
  'ssid',
  '_csrf',
  'orguseridp',
  'orgnickp',
  'nsa_rotok',
  'ftid',
  '_d2id',
  'cp',
  'x-d2id',
]);

function mergeSetCookiesIntoSession(
  session: MlSessionRecord,
  res: Response,
  sourceLabel: string,
): boolean {
  const rawSetCookies = extractSetCookieHeaders(res);
  if (rawSetCookies.length === 0) return false;

  const cookieMap = parseCookieHeaderToMap(session.cookie);
  const updatedNames: string[] = [];

  for (const headerLine of rawSetCookies) {
    const segments = headerLine.split(';').map((s) => s.trim());
    const pair = segments[0];
    if (!pair) continue;
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = pair.slice(0, eqIdx).trim();
    const value = pair.slice(eqIdx + 1).trim();
    if (!name || /[\r\n]/.test(name) || /[\r\n]/.test(value)) continue;

    const lowerAttrs = segments.slice(1).map((a) => a.toLowerCase());
    const isClearingCookie =
      !value ||
      value === '""' ||
      lowerAttrs.some((a) => a === 'max-age=0' || a.startsWith('max-age=-'));

    if (isClearingCookie) {
      // Never wipe core ML auth cookies automatically from a transient/ambiguous Set-Cookie header
      if (CORE_ML_AUTH_COOKIES.has(name.toLowerCase())) continue;
      if (cookieMap.has(name)) {
        cookieMap.delete(name);
        updatedNames.push(name);
      }
      continue;
    }

    if (cookieMap.get(name) !== value) {
      cookieMap.set(name, value);
      updatedNames.push(name);
    }
  }

  if (updatedNames.length === 0) return false;

  const mergedCookie = Array.from(cookieMap.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
  if (mergedCookie.length < 16) return false;

  session.cookie = mergedCookie;
  session.updatedAt = new Date().toISOString();
  persistSessionIfKeyAvailable();
  console.log(
    `[ML:Session] Cookies renovados automaticamente via Set-Cookie (${sourceLabel}): ${updatedNames.join(', ')} — persistido no Redis.`,
  );
  return true;
}

function isLoginRedirectLocation(location: string | null | undefined): boolean {
  if (!location) return false;
  return /\/(?:jms\/[a-z0-9_-]+\/lgz\/login|login|signin|sign-in|auth|sso|account-verification|security-check)|mercadolivre\.com\/jms\/|mercadolibre\.com\/jms\//i.test(
    location,
  );
}

function isTemporaryHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

export async function runMlSessionKeepAlive(): Promise<{
  ok: boolean;
  renewedCookies: boolean;
  status: string;
}> {
  await ensureMlHydratedFromRedis();
  const session = inMemorySession;
  if (!session || !session.cookie.trim() || session.expired) {
    return {ok: false, renewedCookies: false, status: 'inactive'};
  }
  if (isKeepAliveInFlight) {
    return {ok: true, renewedCookies: false, status: 'already-running'};
  }
  isKeepAliveInFlight = true;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch('https://www.mercadolivre.com.br/afiliados/linkbuilder', {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        cookie: session.cookie,
        'user-agent': session.userAgent || DEFAULT_UA,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'pt-BR,pt;q=0.9,en-US;q=0.8',
      },
    });

    const renewedCookies = mergeSetCookiesIntoSession(session, res, 'keep-alive');

    // Temporary errors (429 / 5xx / 408) NEVER disconnect the session
    if (isTemporaryHttpStatus(res.status)) {
      console.warn(
        `[ML:KeepAlive] Erro temporário HTTP ${res.status} — mantendo sessão conectada.`,
      );
      return {ok: false, renewedCookies, status: `temp-http-${res.status}`};
    }

    const location = res.headers.get('location');
    if (
      res.status === 401 ||
      res.status === 403 ||
      (res.status >= 300 && res.status < 400 && isLoginRedirectLocation(location))
    ) {
      session.expired = true;
      session.verified = false;
      session.lastError =
        'Sessão do Mercado Livre expirada (autenticação recusada ou redirecionamento para login). Cole um cURL ou Cookie atualizado no painel.';
      session.updatedAt = new Date().toISOString();
      persistSessionIfKeyAvailable();
      console.warn(
        `[ML:KeepAlive] Sessão realmente expirada (HTTP ${res.status}${location ? ` -> ${location}` : ''}) — marcada como desconectada.`,
      );
      return {ok: false, renewedCookies, status: 'auth-expired'};
    }

    if (res.ok) {
      const html = await res.text();
      const freshCsrf = extractCsrfTokenFromHtml(html);
      let updated = renewedCookies;
      if (freshCsrf && freshCsrf !== session.csrfToken) {
        session.csrfToken = freshCsrf;
        updated = true;
      }
      session.expired = false;
      session.lastVerifiedAt = new Date().toISOString();
      session.lastError = null;
      if (updated || getUpstashMlConfig()) {
        persistSessionIfKeyAvailable();
      }
      console.log(
        `[ML:KeepAlive] Sessão ativa renovada com sucesso (cookiesAtualizados=${renewedCookies}, csrfAtualizado=${Boolean(freshCsrf)}).`,
      );
      return {ok: true, renewedCookies, status: 'ok'};
    }

    // Any other non-auth status (e.g. non-login 3xx) keeps session alive
    return {ok: false, renewedCookies, status: `http-${res.status}`};
  } catch (err) {
    console.warn(
      `[ML:KeepAlive] Erro de rede/timeout (${err instanceof Error ? err.message : String(err)}) — mantendo sessão conectada.`,
    );
    return {ok: false, renewedCookies: false, status: 'network-error'};
  } finally {
    clearTimeout(timeout);
    isKeepAliveInFlight = false;
  }
}

export function startMlSessionKeepAliveJob(): void {
  if (keepAliveInterval) return;
  keepAliveInterval = setInterval(() => {
    if (inMemorySession && inMemorySession.cookie.trim() && !inMemorySession.expired) {
      void runMlSessionKeepAlive();
    }
  }, ML_KEEPALIVE_INTERVAL_MS);
  if (typeof keepAliveInterval.unref === 'function') {
    keepAliveInterval.unref();
  }
}

export function normalizeMlCacheKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    const mlbMatch =
      parsed.pathname.match(/\/p\/(MLB\d{6,})/i) ||
      parsed.pathname.match(/\/(MLB-?\d{6,})/i);
    if (mlbMatch) {
      return mlbMatch[1].toUpperCase().replace(/-/g, '');
    }
    return `${parsed.hostname.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return rawUrl.trim();
  }
}

export function getCachedMlShortUrl(rawUrl: string): string | null {
  ensureShortlinkCacheLoaded();
  if (!rawUrl) return null;
  const key = normalizeMlCacheKey(rawUrl);
  return shortlinkCache.get(key) || null;
}

export function getMlSessionCookieForMlHost(
  hostname: string,
): {cookie: string; userAgent: string} | null {
  ensureSessionLoaded();
  if (!inMemorySession || !inMemorySession.cookie.trim() || inMemorySession.expired) return null;
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (
    host === 'mercadolivre.com.br' ||
    host === 'www.mercadolivre.com.br' ||
    host === 'produto.mercadolivre.com.br' ||
    host === 'mercadolivre.com' ||
    host === 'www.mercadolivre.com' ||
    host === 'meli.la'
  ) {
    return {
      cookie: inMemorySession.cookie,
      userAgent: inMemorySession.userAgent || DEFAULT_UA,
    };
  }
  return null;
}

export function normalizeAndValidateMlProductUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port && parsed.port !== '80' && parsed.port !== '443') return null;
    const host = parsed.hostname.toLowerCase();
    if (!ALLOWED_ML_PRODUCT_HOSTS.has(host)) return null;
    // Never generate a shortlink wrapping another affiliate's /social/<username> page
    if (parsed.pathname.toLowerCase().startsWith('/social/')) return null;
    parsed.protocol = 'https:';
    parsed.hash = '';

    // Keep official shortlinks untouched
    if (isOfficialMlShortUrl(parsed.toString())) {
      return parsed.toString();
    }

    // For direct product pages (/p/MLB12345 or /MLB-12345...), strip query params (?matt_word=..., ?pdp_filters=...)
    // because Mercado Livre's Link Builder createLink API rejects or fails on URLs that already contain matt_word/matt_tool
    const pCatalogMatch = parsed.pathname.match(/^(\/.*?\/p\/MLB\d+|\/p\/MLB\d+)(?:\/.*)?$/i);
    if (pCatalogMatch?.[1]) {
      parsed.pathname = pCatalogMatch[1].replace(/\/p\/(mlb\d+)$/i, (_, code: string) => `/p/${code.toUpperCase()}`);
      parsed.search = '';
      return parsed.toString();
    }

    if (/\/MLB-?\d{6,}/i.test(parsed.pathname)) {
      parsed.search = '';
      return parsed.toString();
    }

    // For other valid ML pages, strip affiliate/tracking parameters before sending to Link Builder
    const keysToRemove: string[] = [];
    parsed.searchParams.forEach((_, key) => {
      if (
        /^(?:matt_|forceinapp$|ref$|reco_|c_id$|c_uid$|polycard_client$|tracking_id$|deal_print_id$|promotion_type$|pdp_filters$|searchvariation$|position$|search_layout$|type$|wid$|sid$|utm_|fbclid$|gclid$)/i.test(
          key,
        )
      ) {
        keysToRemove.push(key);
      }
    });
    for (const k of keysToRemove) {
      parsed.searchParams.delete(k);
    }

    return parsed.toString();
  } catch {
    return null;
  }
}

function validateSafeMlApiEndpoint(rawEndpoint: string | undefined): string | undefined {
  if (!rawEndpoint) return undefined;
  try {
    const parsed = new URL(rawEndpoint.trim());
    if (parsed.protocol !== 'https:') return undefined;
    if (parsed.hostname.toLowerCase() !== 'www.mercadolivre.com.br') return undefined;
    const lowerPath = parsed.pathname.toLowerCase();
    // Only treat as a custom link-builder POST endpoint if it actually points to a link-creation route
    if (
      !lowerPath.startsWith('/affiliate-program/api/') ||
      !/(?:createlink|user\/links|shortlink)/i.test(lowerPath)
    ) {
      return undefined;
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return undefined;
  }
}

function sanitizeHeaderValue(val: string): string {
  return val.replace(/[\r\n]+/g, ' ').trim();
}

function unescapeShellValue(val: string): string {
  return val
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\u003d/gi, '=')
    .replace(/\\u0026/gi, '&')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

function parseCookieEditorJson(rawTrimmed: string): string | null {
  if (!rawTrimmed.startsWith('[') && !rawTrimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(rawTrimmed) as unknown;
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed &&
          typeof parsed === 'object' &&
          Array.isArray((parsed as {cookies?: unknown[]}).cookies)
        ? (parsed as {cookies: unknown[]}).cookies
        : null;
    if (!rawList || rawList.length === 0) return null;

    type CookieEntry = {name: string; value: string; domain: string};
    const entries: CookieEntry[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === 'string' ? rec.name.trim() : '';
      const rawVal =
        typeof rec.value === 'string'
          ? rec.value
          : typeof rec.value === 'number' || typeof rec.value === 'boolean'
            ? String(rec.value)
            : '';
      const value = rawVal.replace(/[\r\n]+/g, '').trim();
      const domain = typeof rec.domain === 'string' ? rec.domain.trim().toLowerCase() : '';
      if (!name || /[\r\n;=]/.test(name) || !value) continue;
      entries.push({name, value, domain});
    }
    if (entries.length === 0) return null;

    // Prefer Mercado Livre domain cookies when mixed domains exist; keep all if none have domain tags
    const mlEntries = entries.filter(
      (e) =>
        !e.domain ||
        e.domain.includes('mercadolivre.') ||
        e.domain.includes('mercadolibre.') ||
        e.domain.includes('meli.la'),
    );
    const selected = mlEntries.length > 0 ? mlEntries : entries;

    const dedupMap = new Map<string, string>();
    for (const entry of selected) {
      dedupMap.set(entry.name, entry.value);
    }
    const header = Array.from(dedupMap.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
    return header.length >= 16 ? header : null;
  } catch {
    return null;
  }
}

/**
 * Parses automatically any of these 4 formats:
 * 1) Full "Copy as cURL" from ANY authenticated request on mercadolivre.com.br (Bash, Bash $'...', Windows CMD, Firefox, Chrome, Edge, Safari) + fetch/PowerShell,
 * 2) Prefixed Cookie header string ("Cookie: chave=valor; chave2=valor2"),
 * 3) Pure Cookie-Editor "Header String" ("chave=valor; chave2=valor2", without "Cookie:" prefix),
 * 4) Cookie-Editor "JSON" export (array of objects with "name" and "value")
 */
export function parseMlSessionInput(
  rawInput: string,
  fallbackTag = DEFAULT_ML_TAG,
): {
  cookie: string;
  csrfToken: string;
  userAgent: string;
  tag: string;
  customEndpoint?: string;
  sampleUrl?: string;
} | null {
  const rawTrimmed = String(rawInput || '').trim();
  if (!rawTrimmed) return null;

  let tag = sanitizeHeaderValue(fallbackTag) || DEFAULT_ML_TAG;

  // Format 4: Cookie-Editor JSON export (array of {name, value} objects or {cookies: [...]})
  const jsonCookieHeader = parseCookieEditorJson(rawTrimmed);
  if (jsonCookieHeader) {
    return {
      cookie: jsonCookieHeader,
      csrfToken: '',
      userAgent: DEFAULT_UA,
      tag,
    };
  }

  // Only apply Windows CMD caret unescaping when input looks like a shell cURL/command snippet
  // so raw Header Strings or Cookie: strings never lose literal characters inside cookie values.
  const isCommandSnippet = /^(?:curl|fetch|Invoke-WebRequest|\$session)\b/i.test(rawTrimmed);
  const cleaned = isCommandSnippet
    ? rawTrimmed
        .replace(/\^\r?\n/g, ' ')
        .replace(/\\\r?\n/g, ' ')
        .replace(/`\r?\n/g, ' ')
        .replace(/\^"/g, '"')
        .replace(/\^%/g, '%')
        .replace(/\^&/g, '&')
        .replace(/\^=/g, '=')
        .replace(/\^;/g, ';')
        .replace(/\^</g, '<')
        .replace(/\^>/g, '>')
        .replace(/\^\^/g, '^')
        .trim()
    : rawTrimmed;

  if (!cleaned) return null;

  let cookie = '';
  let csrfToken = '';
  let userAgent = DEFAULT_UA;
  let customEndpoint: string | undefined;
  let sampleUrl: string | undefined;

  // 0. Only capture customEndpoint if the pasted cURL actually targets a link-creation endpoint
  const endpointMatch = cleaned.match(
    /https:\/\/www\.mercadolivre\.com\.br\/affiliate-program\/api\/[a-zA-Z0-9/_-]+/i,
  );
  if (endpointMatch?.[0]) {
    customEndpoint = validateSafeMlApiEndpoint(endpointMatch[0]);
  }

  // 1. Extract -b / --cookie flag from cURL (supports '...', "...", and Bash ANSI-C $'...')
  const curlCookieFlag =
    cleaned.match(/(?:^|\s)(?:-b|--cookie)\s+\$?'([^']+)'/i) ||
    cleaned.match(/(?:^|\s)(?:-b|--cookie)\s+"((?:\\.|[^"\\])+)"/i);
  if (curlCookieFlag?.[1]) {
    cookie = unescapeShellValue(curlCookieFlag[1]);
  }

  // 2. Extract -H / --header 'cookie: ...', JSON/fetch "cookie": "...", PowerShell cookie, or raw "Cookie: ..." header
  if (!cookie) {
    const headerCookie =
      cleaned.match(/(?:-H|--header)\s+\$?'cookie\s*:\s*([^']+)'/i) ||
      cleaned.match(/(?:-H|--header)\s+"cookie\s*:\s*((?:\\.|[^"\\])+)"/i) ||
      cleaned.match(/"cookie"\s*[:=]\s*"((?:\\.|[^"\\])+)"/i) ||
      cleaned.match(/(?:^|\r?\n)\s*cookie\s*:\s*([^\r\n]+)/i);
    if (headerCookie?.[1]) {
      cookie = isCommandSnippet
        ? unescapeShellValue(headerCookie[1])
        : sanitizeHeaderValue(headerCookie[1]);
    }
  }

  // 2b. Extract cookies from PowerShell WebRequestSession ($session.Cookies.Add((New-Object System.Net.Cookie("name", "val", ...))))
  if (!cookie && /System\.Net\.Cookie/i.test(cleaned)) {
    const psCookies: string[] = [];
    const psRe = /System\.Net\.Cookie\(\s*["']([^"']+)["']\s*,\s*["']([^"']*)["']/gi;
    let m: RegExpExecArray | null;
    while ((m = psRe.exec(cleaned)) !== null) {
      if (m[1] && m[2]) {
        psCookies.push(`${m[1].trim()}=${m[2].trim()}`);
      }
    }
    if (psCookies.length > 0) {
      cookie = sanitizeHeaderValue(psCookies.join('; '));
    }
  }

  // 3. Extract x-csrf-token header (cURL -H/--header/$'...', fetch JSON, PowerShell, or raw headers)
  const csrfMatch =
    cleaned.match(/(?:-H|--header)\s+\$?'x-csrf-token\s*:\s*([^']+)'/i) ||
    cleaned.match(/(?:-H|--header)\s+"x-csrf-token\s*:\s*((?:\\.|[^"\\])+)"/i) ||
    cleaned.match(/"x-csrf-token"\s*[:=]\s*"((?:\\.|[^"\\])+)"/i) ||
    cleaned.match(/(?:^|\r?\n)\s*x-csrf-token\s*:\s*([^\r\n]+)/i);
  if (csrfMatch?.[1]) {
    csrfToken = isCommandSnippet
      ? unescapeShellValue(csrfMatch[1])
      : sanitizeHeaderValue(csrfMatch[1]);
  }

  // 4. Extract User-Agent header (falls back to DEFAULT_UA — Chrome on Windows — when not present)
  const uaMatch =
    cleaned.match(/(?:-H|--header)\s+\$?'user-agent\s*:\s*([^']+)'/i) ||
    cleaned.match(/(?:-H|--header)\s+"user-agent\s*:\s*((?:\\.|[^"\\])+)"/i) ||
    cleaned.match(/(?:^|\s)(?:-A|--user-agent)\s+\$?'([^']+)'/i) ||
    cleaned.match(/(?:^|\s)(?:-A|--user-agent)\s+"((?:\\.|[^"\\])+)"/i) ||
    cleaned.match(/"user-agent"\s*[:=]\s*"((?:\\.|[^"\\])+)"/i) ||
    cleaned.match(/(?:^|\r?\n)\s*user-agent\s*:\s*([^\r\n]+)/i);
  if (uaMatch?.[1]) {
    const parsedUa = isCommandSnippet
      ? unescapeShellValue(uaMatch[1])
      : sanitizeHeaderValue(uaMatch[1]);
    if (parsedUa) {
      userAgent = parsedUa;
    }
  }

  // 5. Only extract tag from JSON body when it clearly belongs to an affiliate createLink payload
  // (avoids overwriting the user's affiliate tag when pasting a cURL from any other mercadolivre.com.br request)
  const looksLikeCreateLinkPayload =
    Boolean(customEndpoint) ||
    (/affiliate-program/i.test(cleaned) && /\\?"urls?\\?"\s*:/i.test(cleaned));
  if (looksLikeCreateLinkPayload) {
    const tagMatch = cleaned.match(/\\?"tag\\?"\s*:\s*\\?"([a-zA-Z0-9._-]{3,64})\\?"/);
    if (tagMatch?.[1]) {
      tag = tagMatch[1];
    }
  }

  const sampleProductMatch = cleaned.match(
    /https:\/\/(?:www\.|produto\.)?mercadolivre\.com\.br\/[^"'\s\\]+(?:\/p\/MLB\d+|\/MLB-?\d{6,})[^"'\s\\]*/i,
  );
  if (sampleProductMatch?.[0]) {
    sampleUrl = normalizeAndValidateMlProductUrl(sampleProductMatch[0]) || undefined;
  }

  // Format 2 & 3: Direct Cookie string with "Cookie:" prefix OR pure Cookie-Editor Header String ("chave=valor; chave2=valor2")
  if (!cookie && !isCommandSnippet && cleaned.includes('=')) {
    cookie = sanitizeHeaderValue(cleaned.replace(/^cookie\s*:\s*/i, ''));
  }

  if (!cookie || !cookie.includes('=') || cookie.length < 16) {
    return null;
  }

  return {
    cookie,
    csrfToken,
    userAgent: userAgent || DEFAULT_UA,
    tag,
    customEndpoint,
    sampleUrl,
  };
}

export function getMlSessionStatus(): MlSessionPublicStatus {
  ensureSessionLoaded();
  ensureShortlinkCacheLoaded();
  const s = inMemorySession;
  const connected = Boolean(s && s.cookie && !s.expired);
  return {
    connected,
    verified: connected && Boolean(s?.verified),
    tag: s?.tag || DEFAULT_ML_TAG,
    hasCsrfToken: Boolean(s?.csrfToken),
    persistedEncrypted: Boolean(getRedisSessionCipherKey() || getConfiguredPersistenceKey()),
    redisPersisted: Boolean(getUpstashMlConfig()),
    updatedAt: s?.updatedAt || null,
    lastVerifiedAt: s?.lastVerifiedAt || null,
    lastGeneratedShortUrl: s?.lastGeneratedShortUrl || null,
    lastError: s?.lastError || null,
    cachedLinksCount: shortlinkCache.size,
  };
}

export function isMlSessionConnected(): boolean {
  ensureSessionLoaded();
  return Boolean(inMemorySession?.cookie && !inMemorySession.expired);
}

export function saveMlSession(parsed: {
  cookie: string;
  csrfToken: string;
  userAgent: string;
  tag: string;
  customEndpoint?: string;
  sampleUrl?: string;
}): MlSessionPublicStatus {
  ensureSessionLoaded();
  inMemorySession = {
    cookie: parsed.cookie,
    csrfToken: parsed.csrfToken,
    userAgent: parsed.userAgent || DEFAULT_UA,
    tag: parsed.tag || DEFAULT_ML_TAG,
    customEndpoint: validateSafeMlApiEndpoint(parsed.customEndpoint),
    sampleUrl: parsed.sampleUrl,
    verified: false,
    expired: false,
    updatedAt: new Date().toISOString(),
    lastVerifiedAt: null,
    lastGeneratedShortUrl: inMemorySession?.lastGeneratedShortUrl || null,
    lastError: null,
  };
  persistSessionIfKeyAvailable();
  startMlSessionKeepAliveJob();
  return getMlSessionStatus();
}

export function clearMlSession(): MlSessionPublicStatus {
  ensureSessionLoaded();
  inMemorySession = null;
  persistSessionIfKeyAvailable();
  return getMlSessionStatus();
}

function findShortUrlInJson(obj: unknown, depth = 0): {shortUrl: string | null; longUrl: string | null} {
  if (depth > 6 || obj == null) return {shortUrl: null, longUrl: null};

  if (typeof obj === 'string') {
    const trimmed = obj.trim();
    if (isOfficialMlShortUrl(trimmed)) {
      return {shortUrl: trimmed, longUrl: null};
    }
    return {shortUrl: null, longUrl: null};
  }

  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = findShortUrlInJson(item, depth + 1);
      if (found.shortUrl) return found;
    }
    return {shortUrl: null, longUrl: null};
  }

  if (typeof obj === 'object') {
    const rec = obj as Record<string, unknown>;
    const directShort =
      (typeof rec.short_url === 'string' && rec.short_url) ||
      (typeof rec.shortUrl === 'string' && rec.shortUrl) ||
      (typeof rec.short_link === 'string' && rec.short_link) ||
      (typeof rec.shortLink === 'string' && rec.shortLink) ||
      (typeof rec.link === 'string' && isOfficialMlShortUrl(rec.link) ? rec.link : '');
    const directLong =
      (typeof rec.long_url === 'string' && rec.long_url) ||
      (typeof rec.longUrl === 'string' && rec.longUrl) ||
      (typeof rec.origin_url === 'string' && rec.origin_url) ||
      null;

    if (
      directShort &&
      isOfficialMlShortUrl(directShort) &&
      !/(?:\/captcha\/|web-risk-verification|account-verification|security-check)/i.test(directShort)
    ) {
      const safeLong =
        directLong &&
        !/(?:\/captcha\/|web-risk-verification|account-verification|security-check)/i.test(directLong)
          ? directLong.trim()
          : null;
      return {shortUrl: directShort.trim(), longUrl: safeLong};
    }

    for (const val of Object.values(rec)) {
      const found = findShortUrlInJson(val, depth + 1);
      if (found.shortUrl) {
        return {
          shortUrl: found.shortUrl,
          longUrl: found.longUrl || (directLong ? directLong.trim() : null),
        };
      }
    }
  }

  return {shortUrl: null, longUrl: null};
}

function extractCsrfTokenFromHtml(html: string): string {
  const metaMatch =
    html.match(/<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']csrf-token["']/i) ||
    html.match(/"csrfToken"\s*:\s*"([^"]+)"/i) ||
    html.match(/"csrf_token"\s*:\s*"([^"]+)"/i) ||
    html.match(/"csrf"\s*:\s*"([^"]+)"/i);
  return metaMatch?.[1] ? sanitizeHeaderValue(metaMatch[1]) : '';
}

async function tryFetchCsrfTokenFromLinkBuilder(
  session: MlSessionRecord,
  forceRefresh = false,
): Promise<{token: string; authExpired: boolean; temporaryError: boolean}> {
  if (session.csrfToken && !forceRefresh) {
    return {token: session.csrfToken, authExpired: false, temporaryError: false};
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch('https://www.mercadolivre.com.br/afiliados/linkbuilder', {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        cookie: session.cookie,
        'user-agent': session.userAgent || DEFAULT_UA,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'pt-BR,pt;q=0.9,en-US;q=0.8',
      },
    });
    mergeSetCookiesIntoSession(session, res, 'linkbuilder-csrf');

    if (isTemporaryHttpStatus(res.status)) {
      return {token: session.csrfToken || '', authExpired: false, temporaryError: true};
    }
    const location = res.headers.get('location');
    if (
      res.status === 401 ||
      res.status === 403 ||
      (res.status >= 300 && res.status < 400 && isLoginRedirectLocation(location))
    ) {
      return {token: '', authExpired: true, temporaryError: false};
    }
    if (!res.ok) {
      return {token: session.csrfToken || '', authExpired: false, temporaryError: false};
    }
    const html = await res.text();
    const extracted = extractCsrfTokenFromHtml(html);
    if (extracted) {
      session.csrfToken = extracted;
      persistSessionIfKeyAvailable();
      return {token: session.csrfToken, authExpired: false, temporaryError: false};
    }
    return {token: session.csrfToken || '', authExpired: false, temporaryError: false};
  } catch {
    return {token: session.csrfToken || '', authExpired: false, temporaryError: true};
  } finally {
    clearTimeout(timeout);
  }
}

export async function generateMlAffiliateLinkWithSession(
  rawProductUrl: string,
  options?: {bypassCache?: boolean},
): Promise<MlLinkGenerationResult> {
  await ensureMlHydratedFromRedis();

  const validatedUrl = normalizeAndValidateMlProductUrl(rawProductUrl);
  if (!validatedUrl) {
    return {
      originalUrl: rawProductUrl,
      shortUrl: null,
      longUrl: null,
      ok: false,
      error: 'URL inválida. Informe uma URL de produto do Mercado Livre (mercadolivre.com.br).',
    };
  }

  // Already an official meli.la or mercadolivre.com/sec link
  if (isOfficialMlShortUrl(validatedUrl)) {
    return {
      originalUrl: validatedUrl,
      shortUrl: validatedUrl,
      longUrl: null,
      ok: true,
      cached: true,
    };
  }

  const cacheKey = normalizeMlCacheKey(validatedUrl);
  if (!options?.bypassCache) {
    const cached = shortlinkCache.get(cacheKey);
    if (cached) {
      return {
        originalUrl: validatedUrl,
        shortUrl: cached,
        longUrl: null,
        ok: true,
        cached: true,
      };
    }
  }

  const session = inMemorySession;
  if (!session || !session.cookie || session.expired) {
    return {
      originalUrl: validatedUrl,
      shortUrl: null,
      longUrl: null,
      ok: false,
      authExpired: Boolean(session?.expired),
      error: session?.expired
        ? 'Sessão do Mercado Livre expirada. Reconecte na aba Afiliados.'
        : 'Conta do Mercado Livre ainda não conectada no painel admin.',
    };
  }

  const csrfInit = await tryFetchCsrfTokenFromLinkBuilder(session);
  let csrfToken = csrfInit.token;
  let refreshedCsrfOnce = false;

  if (csrfInit.authExpired) {
    session.expired = true;
    session.verified = false;
    session.lastError =
      'Sessão expirada no Mercado Livre (redirecionamento para login ou HTTP 401/403). Atualize o cURL ou Cookie na aba Afiliados.';
    session.updatedAt = new Date().toISOString();
    persistSessionIfKeyAvailable();
    return {
      originalUrl: validatedUrl,
      shortUrl: null,
      longUrl: null,
      ok: false,
      authExpired: true,
      error: session.lastError,
    };
  }

  const buildHeaders = (token: string): Record<string, string> => {
    const hdrs: Record<string, string> = {
      accept: 'application/json, text/plain, */*',
      'accept-language': 'pt-BR,pt;q=0.9,en-US;q=0.8',
      'content-type': 'application/json',
      'x-requested-with': 'XMLHttpRequest',
      origin: 'https://www.mercadolivre.com.br',
      referer: 'https://www.mercadolivre.com.br/afiliados/linkbuilder',
      cookie: session.cookie,
      'user-agent': session.userAgent || DEFAULT_UA,
    };
    if (token) {
      hdrs['x-csrf-token'] = token;
    }
    return hdrs;
  };

  const attempts: Array<{endpoint: string; body: Record<string, unknown>}> = [];
  const safeCustom = validateSafeMlApiEndpoint(session.customEndpoint);
  if (safeCustom) {
    attempts.push({endpoint: safeCustom, body: {urls: [validatedUrl], tag: session.tag}});
    attempts.push({endpoint: safeCustom, body: {url: validatedUrl, tag: session.tag}});
  }

  const defaultAttempts: Array<{endpoint: string; body: Record<string, unknown>}> = [
    {
      endpoint: 'https://www.mercadolivre.com.br/affiliate-program/api/v2/affiliates/createLink',
      body: {urls: [validatedUrl], tag: session.tag},
    },
    {
      endpoint: 'https://www.mercadolivre.com.br/affiliate-program/api/v2/affiliates/createLink',
      body: {url: validatedUrl, tag: session.tag},
    },
    {
      endpoint: 'https://www.mercadolivre.com.br/affiliate-program/api/v2/stripe/user/links',
      body: {url: validatedUrl, tag: session.tag},
    },
    {
      endpoint: 'https://www.mercadolivre.com.br/affiliate-program/api/v2/stripe/user/links',
      body: {urls: [validatedUrl], tag: session.tag},
    },
  ];
  for (const d of defaultAttempts) {
    if (!attempts.some((a) => a.endpoint === d.endpoint && JSON.stringify(a.body) === JSON.stringify(d.body))) {
      attempts.push(d);
    }
  }

  let lastErr = 'O Mercado Livre não retornou um link encurtado meli.la.';
  let sawRealAuthExpiration = false;
  let sawTemporaryError = csrfInit.temporaryError;

  for (const attempt of attempts) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 9000);
    try {
      let response = await fetch(attempt.endpoint, {
        method: 'POST',
        redirect: 'manual',
        signal: controller.signal,
        headers: buildHeaders(csrfToken),
        body: JSON.stringify(attempt.body),
      });
      mergeSetCookiesIntoSession(session, response, 'createLink');

      if (response.status === 403 && !refreshedCsrfOnce) {
        refreshedCsrfOnce = true;
        const freshCsrfResult = await tryFetchCsrfTokenFromLinkBuilder(session, true);
        if (freshCsrfResult.authExpired) {
          sawRealAuthExpiration = true;
          lastErr =
            'Sessão do Mercado Livre expirada (HTTP 401/403 ou redirecionamento para login). Atualize os cookies na aba Afiliados.';
          break;
        }
        if (freshCsrfResult.temporaryError) {
          sawTemporaryError = true;
          lastErr =
            'Erro temporário ao renovar token do Mercado Livre (usando fallback matt_word/matt_tool para esta oferta).';
          break;
        }
        if (freshCsrfResult.token && freshCsrfResult.token !== csrfToken) {
          csrfToken = freshCsrfResult.token;
          response = await fetch(attempt.endpoint, {
            method: 'POST',
            redirect: 'manual',
            signal: controller.signal,
            headers: buildHeaders(csrfToken),
            body: JSON.stringify(attempt.body),
          });
          mergeSetCookiesIntoSession(session, response, 'createLink-retry');
        }
      }

      // Temporary rate-limit or server error (429 / 5xx / 408): NEVER mark session disconnected!
      if (isTemporaryHttpStatus(response.status)) {
        sawTemporaryError = true;
        lastErr = `Erro temporário do Mercado Livre (HTTP ${response.status}) — sessão mantida conectada; usando fallback matt_word/matt_tool para esta oferta.`;
        console.warn(`[ML:createLink] ${lastErr}`);
        break;
      }

      if (response.status === 401 || response.status === 403) {
        sawRealAuthExpiration = true;
        lastErr =
          'Sessão do Mercado Livre expirada ou autenticação recusada (HTTP 401/403). Atualize os cookies na aba Afiliados ou cole o link meli.la manualmente.';
        continue;
      }

      if (response.status >= 300 && response.status < 400) {
        const loc = response.headers.get('location');
        if (isLoginRedirectLocation(loc)) {
          sawRealAuthExpiration = true;
          lastErr =
            'Sessão do Mercado Livre expirada (redirecionamento para login). Atualize os cookies na aba Afiliados ou cole o link meli.la manualmente.';
        } else {
          sawTemporaryError = true;
          lastErr =
            'Redirecionamento temporário do Mercado Livre — sessão mantida conectada; usando fallback matt_word/matt_tool para esta oferta.';
        }
        continue;
      }

      const contentType = response.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        const bodyPreview = await response.text().catch(() => '');
        if (/lgz\/login|iniciar sess|entrar na sua conta/i.test(bodyPreview)) {
          sawRealAuthExpiration = true;
          lastErr =
            'Sessão do Mercado Livre expirada (página de login retornada). Atualize os cookies na aba Afiliados.';
        } else {
          sawTemporaryError = true;
          lastErr =
            'Resposta não-JSON temporária do Mercado Livre — sessão mantida conectada; usando fallback matt_word/matt_tool para esta oferta.';
        }
        continue;
      }

      const json = (await response.json()) as unknown;
      const found = findShortUrlInJson(json);
      if (
        found.shortUrl &&
        isOfficialMlShortUrl(found.shortUrl) &&
        !/(?:\/captcha\/|web-risk-verification|account-verification|security-check)/i.test(
          found.shortUrl,
        )
      ) {
        setBoundedShortlinkCache(cacheKey, found.shortUrl);
        persistShortlinkCache();
        session.expired = false;
        session.verified = true;
        session.lastVerifiedAt = new Date().toISOString();
        session.lastGeneratedShortUrl = found.shortUrl;
        session.lastError = null;
        persistSessionIfKeyAvailable();
        return {
          originalUrl: validatedUrl,
          shortUrl: found.shortUrl,
          longUrl: found.longUrl,
          ok: true,
        };
      }

      if (json && typeof json === 'object') {
        const errObj = json as Record<string, unknown>;
        const msg =
          (typeof errObj.message === 'string' && errObj.message) ||
          (typeof errObj.error === 'string' && errObj.error) ||
          '';
        if (msg) {
          lastErr = /service validation failed|unauthorized|forbidden|captcha|verification|cookie|session|token/i.test(
            msg,
          )
            ? `Falha na conversão de afiliado (${msg}). Atualize os cookies na aba Afiliados ou cole o link meli.la manualmente.`
            : `Falha na conversão de afiliado (${msg}).`;
        }
      }
    } catch {
      sawTemporaryError = true;
      lastErr =
        'Erro temporário de rede/timeout ao contatar o Mercado Livre — sessão mantida conectada; usando fallback matt_word/matt_tool para esta oferta.';
      console.warn(`[ML:createLink] ${lastErr}`);
      break;
    } finally {
      clearTimeout(timeout);
    }
  }

  // ONLY mark session disconnected/expired on confirmed auth failure (HTTP 401/403 or login redirect),
  // NEVER on temporary errors (network, timeout, 429, 5xx)!
  if (sawRealAuthExpiration && !sawTemporaryError) {
    session.expired = true;
    session.verified = false;
    session.lastError = lastErr;
    session.updatedAt = new Date().toISOString();
    persistSessionIfKeyAvailable();
    console.warn(`[ML:createLink] Sessão marcada como desconectada por erro real de autenticação: ${lastErr}`);
    return {
      originalUrl: validatedUrl,
      shortUrl: null,
      longUrl: null,
      ok: false,
      authExpired: true,
      error: lastErr,
    };
  }

  // Keep session connected & verified on temporary errors; return ok=false so caller falls back to matt_word+matt_tool for this offer only
  return {
    originalUrl: validatedUrl,
    shortUrl: null,
    longUrl: null,
    ok: false,
    temporaryError: true,
    error: lastErr,
  };
}

function getCandidateMlCloudCipherKeys(): Buffer[] {
  let localSecret = '';
  try {
    if (fs.existsSync(SESSION_SECRET_FILE)) {
      localSecret = fs.readFileSync(SESSION_SECRET_FILE, 'utf8').trim();
    }
  } catch {
    // ignore
  }
  const rawCandidates = [
    process.env.ML_SESSION_SECRET || '',
    process.env.WHATSAPP_SESSION_SECRET || '',
    process.env.SESSION_SECRET || '',
    localSecret,
  ];

  const seenSecrets = new Set<string>();
  const keys: Buffer[] = [];
  for (const raw of rawCandidates) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) continue;
    const stripped = trimmed
      .replace(/^(?:ML_SESSION_SECRET|WHATSAPP_SESSION_SECRET|SESSION_SECRET)\s*=\s*/i, '')
      .trim()
      .replace(/^["'`]+|["'`]+$/g, '')
      .trim();
    for (const candidate of [trimmed, stripped]) {
      if (!candidate || seenSecrets.has(candidate)) continue;
      seenSecrets.add(candidate);
      keys.push(crypto.scryptSync(candidate, 'megaachados027-ml-vault-v1', 32));
    }
  }
  return keys;
}

export function exportMlSessionBundle(): {
  ok: boolean;
  bundle: string | null;
  tag: string;
  verified: boolean;
  error?: string;
} {
  ensureSessionLoaded();
  if (!inMemorySession || !inMemorySession.cookie.trim()) {
    return {
      ok: false,
      bundle: null,
      tag: DEFAULT_ML_TAG,
      verified: false,
      error: 'Nenhuma sessão do Mercado Livre conectada para salvar backup.',
    };
  }

  try {
    const shortlinks = Array.from(shortlinkCache.entries()).slice(-400);
    const compressed = zlib.gzipSync(
      Buffer.from(
        JSON.stringify({
          v: 1,
          session: inMemorySession,
          shortlinks,
        }),
        'utf8',
      ),
      {level: 9},
    );
    // Export portable MLZ1 format so cloud backups in Firestore work across AI Studio and Render
    const bundle = `MLZ1:${compressed.toString('base64')}`;

    return {
      ok: true,
      bundle,
      tag: inMemorySession.tag || DEFAULT_ML_TAG,
      verified: Boolean(inMemorySession.verified),
    };
  } catch (err) {
    return {
      ok: false,
      bundle: null,
      tag: inMemorySession.tag || DEFAULT_ML_TAG,
      verified: false,
      error:
        err instanceof Error
          ? `Falha ao exportar sessão do Mercado Livre: ${err.message}`
          : 'Falha ao exportar sessão do Mercado Livre.',
    };
  }
}

export function importMlSessionBundle(bundle: string): {
  ok: boolean;
  status: MlSessionPublicStatus;
  incompatibleBundle?: boolean;
  error?: string;
} {
  const trimmed = String(bundle || '').trim();
  if (!trimmed || trimmed.length < 20 || trimmed.length > 700_000) {
    return {
      ok: false,
      status: getMlSessionStatus(),
      error: 'Backup da sessão do Mercado Livre inválido.',
    };
  }

  try {
    let gzBuffer: Buffer;
    if (trimmed.startsWith('MLE1:')) {
      const candidateKeys = getCandidateMlCloudCipherKeys();
      const raw = Buffer.from(trimmed.slice(5), 'base64');
      if (raw.length < 29) {
        throw new Error('Pacote criptografado incompleto.');
      }
      const iv = raw.subarray(0, 12);
      const authTag = raw.subarray(12, 28);
      const ciphertext = raw.subarray(28);
      let decrypted: Buffer | null = null;
      for (const key of candidateKeys) {
        try {
          const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
          decipher.setAuthTag(authTag);
          decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
          break;
        } catch {
          // Try next candidate key
        }
      }
      if (!decrypted) {
        return {
          ok: false,
          incompatibleBundle: true,
          status: getMlSessionStatus(),
          error:
            'O backup anterior na nuvem foi criptografado com uma chave incompatível e foi descartado.',
        };
      }
      gzBuffer = decrypted;
    } else if (trimmed.startsWith('MLZ1:')) {
      gzBuffer = Buffer.from(trimmed.slice(5), 'base64');
    } else {
      return {
        ok: false,
        status: getMlSessionStatus(),
        error: 'Formato de backup da sessão do Mercado Livre não reconhecido.',
      };
    }

    const decompressed = zlib.gunzipSync(gzBuffer, {maxOutputLength: 4 * 1024 * 1024});
    const parsed = JSON.parse(decompressed.toString('utf8')) as {
      v?: number;
      session?: MlSessionRecord;
      shortlinks?: Array<[string, string]>;
    };
    const rec = parsed?.session;
    if (!rec || typeof rec.cookie !== 'string' || !rec.cookie.trim()) {
      throw new Error('Cookie do Mercado Livre ausente no backup.');
    }

    inMemorySession = {
      cookie: rec.cookie,
      csrfToken: typeof rec.csrfToken === 'string' ? rec.csrfToken : '',
      userAgent: typeof rec.userAgent === 'string' && rec.userAgent ? rec.userAgent : DEFAULT_UA,
      tag: typeof rec.tag === 'string' && rec.tag ? rec.tag : DEFAULT_ML_TAG,
      customEndpoint: validateSafeMlApiEndpoint(rec.customEndpoint),
      sampleUrl: typeof rec.sampleUrl === 'string' ? rec.sampleUrl : undefined,
      verified: Boolean(rec.verified),
      expired: false,
      updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : new Date().toISOString(),
      lastVerifiedAt: typeof rec.lastVerifiedAt === 'string' ? rec.lastVerifiedAt : null,
      lastGeneratedShortUrl:
        typeof rec.lastGeneratedShortUrl === 'string' ? rec.lastGeneratedShortUrl : null,
      lastError: null,
    };

    if (Array.isArray(parsed.shortlinks)) {
      for (const pair of parsed.shortlinks) {
        if (
          Array.isArray(pair) &&
          typeof pair[0] === 'string' &&
          typeof pair[1] === 'string' &&
          isOfficialMlShortUrl(pair[1])
        ) {
          setBoundedShortlinkCache(pair[0], pair[1]);
        }
      }
      persistShortlinkCache();
    }

    sessionLoaded = true;
    persistSessionIfKeyAvailable();
    startMlSessionKeepAliveJob();
    return {
      ok: true,
      status: getMlSessionStatus(),
    };
  } catch (err) {
    return {
      ok: false,
      status: getMlSessionStatus(),
      error:
        err instanceof Error
          ? `Não foi possível restaurar sessão do Mercado Livre: ${err.message}`
          : 'Não foi possível restaurar sessão do Mercado Livre.',
    };
  }
}

export interface MlLiveSearchHit {
  title: string;
  price: number;
  originalPrice: number | null;
  url: string;
  imageUrl: string;
  installments?: string;
}

function cleanMlDirectUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    const host = parsed.hostname.toLowerCase();
    if (!host.includes('mercadolivre.') && !host.includes('mercadolibre.')) return null;
    if (host.startsWith('lista.') || parsed.pathname.toLowerCase().startsWith('/social/')) {
      return null;
    }
    if (/\/p\/MLB\d+/i.test(parsed.pathname) || /\/MLB-?\d{6,}/i.test(parsed.pathname)) {
      return `https://${parsed.hostname}${parsed.pathname}`;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Searches Mercado Livre directly using the admin's authenticated session cookies so product search
 * returns exact direct product URLs (/p/MLB... or /MLB-...) instead of falling back to search pages.
 */
export async function searchMlDirectProductsWithSession(
  query: string,
): Promise<MlLiveSearchHit[]> {
  await ensureMlHydratedFromRedis();
  if (!inMemorySession || !inMemorySession.cookie.trim() || inMemorySession.expired) {
    return [];
  }

  const cleanQuery = query.trim().slice(0, 120);
  if (cleanQuery.length < 2) return [];

  const slug = cleanQuery
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) return [];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5500);

  try {
    const resp = await fetch(`https://lista.mercadolivre.com.br/${encodeURIComponent(slug)}`, {
      headers: {
        'User-Agent': inMemorySession.userAgent || DEFAULT_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8',
        Cookie: inMemorySession.cookie,
        Referer: 'https://www.mercadolivre.com.br/',
      },
      signal: controller.signal,
    });
    mergeSetCookiesIntoSession(inMemorySession, resp, 'search-direct');
    if (!resp.ok) return [];

    const html = await resp.text();
    if (!html || html.includes('suspicious-traffic-frontend')) {
      return [];
    }

    const hits: MlLiveSearchHit[] = [];
    const seenUrls = new Set<string>();

    const pushHit = (hit: MlLiveSearchHit) => {
      const cleanUrl = cleanMlDirectUrl(hit.url);
      if (!cleanUrl || seenUrls.has(cleanUrl)) return;
      if (!hit.title.trim() || !Number.isFinite(hit.price) || hit.price <= 5) return;
      seenUrls.add(cleanUrl);
      hits.push({
        ...hit,
        url: cleanUrl,
        title: hit.title.trim().slice(0, 140),
        price: Math.round(hit.price * 100) / 100,
        originalPrice:
          hit.originalPrice && hit.originalPrice > hit.price * 1.02
            ? Math.round(hit.originalPrice * 100) / 100
            : null,
      });
    };

    // 1. Try JSON-LD structured product blocks first (cleanest title, price, URL, image)
    const ldBlocks = html.match(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi) || [];
    for (const block of ldBlocks) {
      const inner = block.replace(/^<script[^>]*>/i, '').replace(/<\/script>$/i, '').trim();
      try {
        const parsed = JSON.parse(inner) as Record<string, unknown>;
        const graph = Array.isArray(parsed['@graph']) ? parsed['@graph'] : [parsed];
        for (const node of graph) {
          if (!node || typeof node !== 'object') continue;
          const rec = node as Record<string, unknown>;
          if (rec['@type'] === 'Product') {
            const offers = (rec.offers || {}) as Record<string, unknown>;
            const price = Number(offers.price || offers.lowPrice || 0);
            const url = String(offers.url || rec.url || '');
            const title = String(rec.name || '');
            const img = Array.isArray(rec.image)
              ? String(rec.image[0] || '')
              : String(rec.image || '');
            pushHit({title, price, originalPrice: null, url, imageUrl: img});
          } else if (rec['@type'] === 'ItemList' && Array.isArray(rec.itemListElement)) {
            for (const entry of rec.itemListElement) {
              const item = ((entry as Record<string, unknown>)?.item || entry) as Record<string, unknown>;
              if (!item || typeof item !== 'object') continue;
              const offers = (item.offers || {}) as Record<string, unknown>;
              const price = Number(offers.price || offers.lowPrice || 0);
              const url = String(offers.url || item.url || '');
              const title = String(item.name || '');
              const img = Array.isArray(item.image)
                ? String(item.image[0] || '')
                : String(item.image || '');
              pushHit({title, price, originalPrice: null, url, imageUrl: img});
            }
          }
        }
      } catch {
        // Skip malformed LD block
      }
    }

    // 2. Fallback: parse Poly / UI search result cards directly from HTML
    if (hits.length < 3) {
      const cardSplits = html.split(/(?=<li[^>]+class="[^"]*ui-search-layout__item)/i).slice(1, 20);
      for (const card of cardSplits) {
        const linkMatch = card.match(
          /href="(https:\/\/(?:www|produto)\.mercadolivre\.com\.br\/[^"]*(?:\/p\/MLB\d+|MLB-\d+)[^"]*)"/i,
        );
        if (!linkMatch?.[1]) continue;
        const titleMatch =
          card.match(/class="[^"]*poly-component__title[^"]*"[^>]*>([^<]{4,160})</i) ||
          card.match(/class="[^"]*ui-search-item__title[^"]*"[^>]*>([^<]{4,160})</i) ||
          card.match(/title="([^"]{4,160})"/i);
        if (!titleMatch?.[1]) continue;

        const priceFracMatches = [
          ...card.matchAll(/class="[^"]*andes-money-amount__fraction[^"]*"[^>]*>([0-9.]+)</gi),
        ];
        if (priceFracMatches.length === 0) continue;

        // First fraction can be original crossed-out price if preceded by andes-money-amount--previous
        const hasPrev = /andes-money-amount--previous/i.test(card);
        const parseNum = (s: string) => Number(s.replace(/\./g, ''));
        let originalPrice: number | null = null;
        let price = parseNum(priceFracMatches[0][1]);
        if (hasPrev && priceFracMatches.length >= 2) {
          originalPrice = parseNum(priceFracMatches[0][1]);
          price = parseNum(priceFracMatches[1][1]);
        }

        const imgMatch =
          card.match(/data-src="(https:\/\/http2\.mlstatic\.com\/[^"]+)"/i) ||
          card.match(/src="(https:\/\/http2\.mlstatic\.com\/[^"]+)"/i);

        pushHit({
          title: titleMatch[1],
          price,
          originalPrice,
          url: linkMatch[1],
          imageUrl: imgMatch?.[1] || '',
        });
      }
    }

    return hits.slice(0, 12);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}
