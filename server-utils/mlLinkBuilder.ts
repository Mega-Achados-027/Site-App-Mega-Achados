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
  error?: string;
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const SESSION_SECRET_FILE = path.join(DATA_DIR, '.session-secret');
const SESSION_ENC_FILE = path.join(DATA_DIR, 'ml-affiliate-session.enc.json');
const SHORTLINK_CACHE_FILE = path.join(DATA_DIR, 'ml-shortlinks-cache.json');
const DEFAULT_ML_TAG = 'mh20241004134402';
const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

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

export function isOfficialMlShortUrl(url: string | null | undefined): boolean {
  return Boolean(url && OFFICIAL_ML_SHORT_RE.test(url.trim()));
}

let cachedPersistenceSecret: string | null = null;
let cachedPersistenceKey: Buffer | null = null;
let shortlinkPersistTimer: ReturnType<typeof setTimeout> | null = null;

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
  let rawSecret = (process.env.ML_SESSION_SECRET || process.env.SESSION_SECRET || '').trim();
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
  }, 500);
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

function persistSessionIfKeyAvailable() {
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
  if (!inMemorySession || !inMemorySession.cookie.trim()) return null;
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
    if (!parsed.pathname.toLowerCase().startsWith('/affiliate-program/')) return undefined;
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return undefined;
  }
}

function sanitizeHeaderValue(val: string): string {
  return val.replace(/[\r\n]+/g, ' ').trim();
}

/**
 * Parses:
 * 1) Full "Copy as cURL" command from browser DevTools (Bash or Windows CMD),
 * 2) "Copy as fetch" / "Copy as PowerShell" from DevTools,
 * 3) Raw HTTP request headers containing Cookie / x-csrf-token,
 * 4) Plain Cookie string (ssid=...; _csrf=...; ...)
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
  const cleaned = rawInput
    .replace(/\^\r?\n/g, ' ')
    .replace(/\\\r?\n/g, ' ')
    .replace(/\^"/g, '"')
    .replace(/\^%/g, '%')
    .replace(/\^\^/g, '^')
    .trim();

  if (!cleaned) return null;

  let cookie = '';
  let csrfToken = '';
  let userAgent = DEFAULT_UA;
  let tag = sanitizeHeaderValue(fallbackTag) || DEFAULT_ML_TAG;
  let customEndpoint: string | undefined;
  let sampleUrl: string | undefined;

  // 0. Capture safe affiliate-program endpoint URL from cURL or fetch if present
  const endpointMatch = cleaned.match(
    /https:\/\/www\.mercadolivre\.com\.br\/affiliate-program\/[a-zA-Z0-9/_-]+/i,
  );
  if (endpointMatch?.[0]) {
    customEndpoint = validateSafeMlApiEndpoint(endpointMatch[0]);
  }

  // 1. Extract -b / --cookie flag from cURL
  const curlCookieFlag =
    cleaned.match(/(?:^|\s)(?:-b|--cookie)\s+'([^']+)'/i) ||
    cleaned.match(/(?:^|\s)(?:-b|--cookie)\s+"([^"]+)"/i);
  if (curlCookieFlag?.[1]) {
    cookie = sanitizeHeaderValue(curlCookieFlag[1]);
  }

  // 2. Extract -H 'cookie: ...', JSON "cookie": "...", or raw "Cookie: ..." header
  if (!cookie) {
    const headerCookie =
      cleaned.match(/-H\s+'cookie:\s*([^']+)'/i) ||
      cleaned.match(/-H\s+"cookie:\s*([^"]+)"/i) ||
      cleaned.match(/"cookie"\s*:\s*"([^"]+)"/i) ||
      cleaned.match(/(?:^|\n)cookie:\s*([^\r\n]+)/i);
    if (headerCookie?.[1]) {
      cookie = sanitizeHeaderValue(headerCookie[1]);
    }
  }

  // 3. Extract x-csrf-token header (cURL, fetch JSON, PowerShell, or raw headers)
  const csrfMatch =
    cleaned.match(/-H\s+'x-csrf-token:\s*([^']+)'/i) ||
    cleaned.match(/-H\s+"x-csrf-token:\s*([^"]+)"/i) ||
    cleaned.match(/"x-csrf-token"\s*:\s*"([^"]+)"/i) ||
    cleaned.match(/"x-csrf-token"\s*=\s*"([^"]+)"/i) ||
    cleaned.match(/(?:^|\n)x-csrf-token:\s*([^\r\n]+)/i);
  if (csrfMatch?.[1]) {
    csrfToken = sanitizeHeaderValue(csrfMatch[1]);
  }

  // 4. Extract user-agent header
  const uaMatch =
    cleaned.match(/-H\s+'user-agent:\s*([^']+)'/i) ||
    cleaned.match(/-H\s+"user-agent:\s*([^"]+)"/i) ||
    cleaned.match(/"user-agent"\s*:\s*"([^"]+)"/i) ||
    cleaned.match(/(?:^|\n)user-agent:\s*([^\r\n]+)/i);
  if (uaMatch?.[1]) {
    userAgent = sanitizeHeaderValue(uaMatch[1]);
  }

  // 5. Extract tag & sample product URL from cURL/fetch JSON body if present
  const tagMatch = cleaned.match(/\\?"tag\\?"\s*:\s*\\?"([a-zA-Z0-9._-]{3,64})\\?"/);
  if (tagMatch?.[1]) {
    tag = tagMatch[1];
  }
  const sampleProductMatch = cleaned.match(
    /https:\/\/(?:www\.|produto\.)?mercadolivre\.com\.br\/[^"'\s\\]+(?:\/p\/MLB\d+|\/MLB-?\d{6,})[^"'\s\\]*/i,
  );
  if (sampleProductMatch?.[0]) {
    sampleUrl = normalizeAndValidateMlProductUrl(sampleProductMatch[0]) || undefined;
  }

  // 6. If input wasn't cURL/fetch/headers, treat raw input as a direct cookie string
  if (!cookie && !/^(?:curl|fetch)\s*/i.test(cleaned) && cleaned.includes('=')) {
    cookie = sanitizeHeaderValue(cleaned.replace(/^cookie:\s*/i, ''));
  }

  if (!cookie || !cookie.includes('=') || cookie.length < 16) {
    return null;
  }

  return {cookie, csrfToken, userAgent, tag, customEndpoint, sampleUrl};
}

export function getMlSessionStatus(): MlSessionPublicStatus {
  ensureSessionLoaded();
  ensureShortlinkCacheLoaded();
  const s = inMemorySession;
  return {
    connected: Boolean(s && s.cookie),
    verified: Boolean(s?.verified),
    tag: s?.tag || DEFAULT_ML_TAG,
    hasCsrfToken: Boolean(s?.csrfToken),
    persistedEncrypted: Boolean(getConfiguredPersistenceKey()),
    updatedAt: s?.updatedAt || null,
    lastVerifiedAt: s?.lastVerifiedAt || null,
    lastGeneratedShortUrl: s?.lastGeneratedShortUrl || null,
    lastError: s?.lastError || null,
    cachedLinksCount: shortlinkCache.size,
  };
}

export function isMlSessionConnected(): boolean {
  ensureSessionLoaded();
  return Boolean(inMemorySession?.cookie);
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
    updatedAt: new Date().toISOString(),
    lastVerifiedAt: null,
    lastGeneratedShortUrl: inMemorySession?.lastGeneratedShortUrl || null,
    lastError: null,
  };
  persistSessionIfKeyAvailable();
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

async function tryFetchCsrfTokenFromLinkBuilder(
  session: MlSessionRecord,
  forceRefresh = false,
): Promise<string> {
  if (session.csrfToken && !forceRefresh) return session.csrfToken;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);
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
    if (!res.ok) return session.csrfToken || '';
    const html = await res.text();
    const metaMatch =
      html.match(/<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']csrf-token["']/i) ||
      html.match(/"csrfToken"\s*:\s*"([^"]+)"/i) ||
      html.match(/"csrf"\s*:\s*"([^"]+)"/i);
    if (metaMatch?.[1]) {
      session.csrfToken = sanitizeHeaderValue(metaMatch[1]);
      persistSessionIfKeyAvailable();
      return session.csrfToken;
    }
    return session.csrfToken || '';
  } catch {
    return session.csrfToken || '';
  } finally {
    clearTimeout(timeout);
  }
}

export async function generateMlAffiliateLinkWithSession(
  rawProductUrl: string,
  options?: {bypassCache?: boolean},
): Promise<MlLinkGenerationResult> {
  ensureSessionLoaded();
  ensureShortlinkCacheLoaded();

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
  if (!session || !session.cookie) {
    return {
      originalUrl: validatedUrl,
      shortUrl: null,
      longUrl: null,
      ok: false,
      error: 'Conta do Mercado Livre ainda não conectada no painel admin.',
    };
  }

  let csrfToken = await tryFetchCsrfTokenFromLinkBuilder(session);
  let refreshedCsrfOnce = false;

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

      if (response.status === 403 && !refreshedCsrfOnce) {
        refreshedCsrfOnce = true;
        const freshCsrf = await tryFetchCsrfTokenFromLinkBuilder(session, true);
        if (freshCsrf && freshCsrf !== csrfToken) {
          csrfToken = freshCsrf;
          response = await fetch(attempt.endpoint, {
            method: 'POST',
            redirect: 'manual',
            signal: controller.signal,
            headers: buildHeaders(csrfToken),
            body: JSON.stringify(attempt.body),
          });
        }
      }

      if (response.status === 401 || response.status === 403) {
        lastErr =
          'Falha na conversão de afiliado (sessão expirada ou bloqueio do Mercado Livre). Atualize os cookies na aba Afiliados ou cole o link meli.la manualmente.';
        continue;
      }

      if (response.status >= 300 && response.status < 400) {
        lastErr =
          'Falha na conversão de afiliado (sessão expirada ou bloqueio do Mercado Livre). Atualize os cookies na aba Afiliados ou cole o link meli.la manualmente.';
        continue;
      }

      const contentType = response.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        lastErr =
          'Falha na conversão de afiliado (sessão expirada ou bloqueio do Mercado Livre). Atualize os cookies na aba Afiliados ou cole o link meli.la manualmente.';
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
            ? `Falha na conversão de afiliado (sessão expirada ou bloqueio do Mercado Livre: ${msg}). Atualize os cookies na aba Afiliados ou cole o link meli.la manualmente.`
            : `Falha na conversão de afiliado (${msg}). Atualize os cookies na aba Afiliados ou cole o link meli.la manualmente.`;
        }
      }
    } catch {
      lastErr =
        'Falha na conversão de afiliado (tempo esgotado ou bloqueio do Mercado Livre). Atualize os cookies na aba Afiliados ou cole o link meli.la manualmente.';
    } finally {
      clearTimeout(timeout);
    }
  }

  session.lastError = lastErr;
  persistSessionIfKeyAvailable();
  return {
    originalUrl: validatedUrl,
    shortUrl: null,
    longUrl: null,
    ok: false,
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
          shortlinkCache.set(pair[0], pair[1]);
        }
      }
      persistShortlinkCache();
    }

    sessionLoaded = true;
    persistSessionIfKeyAvailable();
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
  ensureSessionLoaded();
  if (!inMemorySession || !inMemorySession.cookie.trim()) {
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
