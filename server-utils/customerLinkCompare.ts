import crypto from 'crypto';
import dns from 'dns';
import fs from 'fs';
import net from 'net';
import path from 'path';
import type {
  CrossStoreProductOffer,
  CustomerPriceWatch,
  MonitoredProduct,
  StorePriceHistoryPoint,
} from '../src/types.ts';

export interface ExtractedUrlProductMetadata {
  finalUrl: string;
  sourceDomain: string;
  sourceStoreName: string;
  title: string;
  searchQuery: string;
  imageUrl?: string;
  extractedPrice: number | null;
}

export interface PersistedPriceSnapshot {
  timestamp: string;
  price: number;
}

export interface CustomerWatchesDatabase {
  watches: CustomerPriceWatch[];
  priceSnapshots: Record<string, PersistedPriceSnapshot[]>;
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const WATCHES_DB_FILE = path.join(DATA_DIR, 'customer-watches-db.json');
const MAX_SNAPSHOT_KEYS = 600;
const MAX_SNAPSHOTS_PER_KEY = 60;
const MAX_HTML_BYTES = 1_200_000;
const MAX_REDIRECT_HOPS = 5;

let saveWatchesTimer: ReturnType<typeof setTimeout> | null = null;
let pendingWatchesDb: CustomerWatchesDatabase | null = null;

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // AWS/GCP metadata & link-local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase();
  const family = net.isIP(clean);
  if (family === 4) {
    return isPrivateOrReservedIpv4(clean);
  }
  if (family === 6) {
    if (clean === '::' || clean === '::1') return true;
    if (clean.startsWith('::ffff:')) {
      const mappedV4 = clean.slice(7);
      if (net.isIP(mappedV4) === 4) return isPrivateOrReservedIpv4(mappedV4);
      return true;
    }
    if (
      clean.startsWith('fc') ||
      clean.startsWith('fd') ||
      clean.startsWith('fe8') ||
      clean.startsWith('fe9') ||
      clean.startsWith('fea') ||
      clean.startsWith('feb') ||
      clean.startsWith('ff')
    ) {
      return true;
    }
    return false;
  }
  return true;
}

async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Protocolo de URL não permitido.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URL com credenciais embutidas não é permitida.');
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    throw new Error('Endereço de rede interno não permitido.');
  }

  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error('Endereço IP privado não permitido.');
    }
    return parsed;
  }

  const records = await dns.promises.lookup(host, {all: true, verbatim: true});
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('Não foi possível resolver o domínio informado.');
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error('Domínio aponta para rede privada não permitida.');
    }
  }
  return parsed;
}

async function fetchPublicHtmlWithSafeRedirects(rawUrl: string): Promise<{
  finalUrl: string;
  html: string;
}> {
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const safeUrl = await assertSafePublicUrl(currentUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const res = await fetch(safeUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
        },
      });

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) {
          return {finalUrl: safeUrl.toString(), html: ''};
        }
        currentUrl = new URL(loc, safeUrl).toString();
        continue;
      }

      if (!res.ok) {
        return {finalUrl: safeUrl.toString(), html: ''};
      }

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (contentType && !contentType.includes('text/html') && !contentType.includes('application/xhtml')) {
        return {finalUrl: safeUrl.toString(), html: ''};
      }

      const reader = res.body?.getReader();
      if (!reader) {
        return {finalUrl: safeUrl.toString(), html: (await res.text()).slice(0, MAX_HTML_BYTES)};
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (total < MAX_HTML_BYTES) {
        const {done, value} = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          total += value.byteLength;
        }
      }
      try {
        await reader.cancel();
      } catch {
        // Ignore stream cancel error
      }
      const html = Buffer.concat(chunks).toString('utf8');
      return {finalUrl: safeUrl.toString(), html};
    } finally {
      clearTimeout(timer);
    }
  }
  return {finalUrl: currentUrl, html: ''};
}

function decodeHtmlEntitiesBasic(input: string): string {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n >= 32 && n <= 65535 ? String.fromCharCode(n) : ' ';
    });
}

function formatStoreNameFromDomain(hostname: string): string {
  const clean = hostname.toLowerCase().replace(/^(www|m|br|loja|shop)\./, '');
  const base = clean.split('.')[0] || clean;
  const known: Record<string, string> = {
    amazon: 'Amazon',
    mercadolivre: 'Mercado Livre',
    mercadolibre: 'Mercado Livre',
    shopee: 'Shopee',
    magazineluiza: 'Magalu',
    magalu: 'Magalu',
    kabum: 'KaBuM!',
    casasbahia: 'Casas Bahia',
    ponto: 'Ponto',
    pontofrio: 'Ponto',
    extra: 'Extra',
    fastshop: 'Fast Shop',
    terabyteshop: 'TerabyteShop',
    pichau: 'Pichau',
    aliexpress: 'AliExpress',
    americanas: 'Americanas',
    submarino: 'Submarino',
    netshoes: 'Netshoes',
    centauro: 'Centauro',
    nike: 'Nike',
    adidas: 'Adidas',
    samsung: 'Samsung',
    apple: 'Apple',
    carrefour: 'Carrefour',
    leroymerlin: 'Leroy Merlin',
    kalunga: 'Kalunga',
    girafa: 'Girafa',
    dell: 'Dell',
    lenovo: 'Lenovo',
  };
  if (known[base]) return known[base];
  return base.charAt(0).toUpperCase() + base.slice(1);
}

function cleanProductTitle(raw: string): string {
  let s = decodeHtmlEntitiesBasic(String(raw || ''))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip common Brazilian & global store suffixes from page titles
  s = s
    .replace(/\s*[\-|–|—|:|·]\s*(Amazon\.com\.br|Amazon|Mercado\s*Livre|KaBuM!?|Magazine\s*Luiza|Magalu|Shopee(\s*Brasil)?|Casas\s*Bahia|Fast\s*Shop|Pichau|TerabyteShop|AliExpress|Americanas|Submarino|Ponto|Extra|Netshoes|Centauro|Carrefour|Compre\s+Online|Frete\s+Gr[áa]tis|Parcelamento.*).*$/i, '')
    .replace(/^Compre\s+/i, '')
    .replace(/\s+em\s+at[ée]\s+\d+x.*$/i, '')
    .replace(/\s+com\s+desconto.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  return s.slice(0, 140);
}

function buildCompactSearchQuery(title: string): string {
  const cleaned = cleanProductTitle(title)
    .replace(/[()[\]{}•★☆🔥⚡]/g, ' ')
    .replace(/\b(original|lacrado|nota\s*fiscal|envio\s*imediato|pronta\s*entrega|oferta|promo[çc][ãa]o|lan[çc]amento|oficial|brinde)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const words = cleaned.split(' ').filter((w) => w.length > 0);
  return words.slice(0, 11).join(' ').slice(0, 100);
}

function formatSlugToReadableTitle(slug: string): string {
  const minorWords = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'em', 'para', 'com', 'sem', 'por', 'a', 'o', 'no', 'na']);
  return slug
    .split(/\s+/)
    .filter(Boolean)
    .map((word, idx) => {
      const lower = word.toLowerCase();
      if (/^\d+(gb|tb|mb|cm|mm|kg|ml|l|w|v|hz|pol|m)$/i.test(word)) {
        return word.toUpperCase();
      }
      if (idx > 0 && minorWords.has(lower)) return lower;
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ');
}

function extractTitleFromUrlSlug(urlObj: URL): string {
  const segments = urlObj.pathname
    .split('/')
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    })
    .filter(
      (seg) =>
        seg.length >= 5 &&
        !/^(dp|p|gp|product|produto|produtos|item|items|offer|oferta|ofertas|s|b|c|MLB-?\d+|B0[A-Z0-9]{8}|i\.\d+\.\d+)$/i.test(
          seg,
        ),
    )
    .sort((a, b) => b.length - a.length);

  if (segments.length === 0) return '';
  const best = segments[0]
    .replace(/\.(html?|php|aspx)$/i, '')
    .replace(/-i\.\d+\.\d+$/i, '')
    .replace(/-?_JM$/i, '')
    .replace(/^MLB-?\d+-/i, '')
    .replace(/[-_+]+/g, ' ')
    .replace(/\b[A-Z0-9]{10,}\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return formatSlugToReadableTitle(best).slice(0, 120);
}

const BOT_WALL_TITLE_RE =
  /^(access denied|just a moment|attention required|robot check|captcha|cloudflare|ddos|403|404|503|error|erro|seguran[çc]a|verifica[çc][ãa]o(\s+de\s+seguran[çc]a)?|verifique|identifica[çc][ãa]o|login|entrar|fa[çc]a\s+login|acesse\s+sua\s+conta|ol[áa]!|confirme|bloqueado|p[áa]gina\s+n[ãa]o\s+encontrada|amazon(\.com\.br)?|mercado\s*livre(\s+brasil)?|shopee(\s+brasil)?|magalu|magazine\s+luiza|kabum!?|casas\s+bahia|aliexpress|americanas|submarino)$/i;

const BOT_WALL_PHRASE_RE =
  /(verifica[çc][ãa]o\s+de\s+seguran[çc]a|n[ãa]o\s+sou\s+um\s+rob[ôo]|para\s+continuar,?\s+digite|access\s+denied|just\s+a\s+moment|robot\s+check|attention\s+required|please\s+verify\s+you\s+are\s+a\s+human|fa[çc]a\s+login\s+para\s+continuar)/i;

function normalizeOverlapTokens(text: string): string[] {
  const stop = new Set([
    'de', 'da', 'do', 'das', 'dos', 'para', 'com', 'sem', 'em', 'por', 'na', 'no', 'e', 'a', 'o',
  ]);
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !stop.has(w));
}

function hasAnySlugOverlap(candidateTitle: string, slugTitle: string): boolean {
  const slugTokens = normalizeOverlapTokens(slugTitle);
  if (slugTokens.length < 2) return true;
  const titleTokens = new Set(normalizeOverlapTokens(candidateTitle));
  if (titleTokens.size === 0) return false;
  for (const st of slugTokens) {
    if (titleTokens.has(st)) return true;
    for (const tt of titleTokens) {
      if (tt.length >= 4 && st.length >= 4 && (tt.startsWith(st) || st.startsWith(tt))) {
        return true;
      }
    }
  }
  return false;
}

function extractMetaContent(html: string, attrName: string, attrValue: string): string {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re1 = new RegExp(
    `<meta[^>]+${attrName}=["']${escaped}["'][^>]+content=["']([^"']+)["']`,
    'i',
  );
  const m1 = html.match(re1);
  if (m1?.[1]) return decodeHtmlEntitiesBasic(m1[1]).trim();

  const re2 = new RegExp(
    `<meta[^>]+content=["']([^"']+)["'][^>]+${attrName}=["']${escaped}["']`,
    'i',
  );
  const m2 = html.match(re2);
  if (m2?.[1]) return decodeHtmlEntitiesBasic(m2[1]).trim();
  return '';
}

function parseNumericPrice(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 1 && value < 500_000) {
    return Math.round(value * 100) / 100;
  }
  if (typeof value === 'string') {
    const cleaned = value.trim().replace(/[^\d.,]/g, '');
    if (!cleaned) return null;
    // Handle Brazilian format (1.299,90) vs US format (1299.90)
    let normalized = cleaned;
    if (cleaned.includes(',') && cleaned.includes('.')) {
      normalized =
        cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')
          ? cleaned.replace(/\./g, '').replace(',', '.')
          : cleaned.replace(/,/g, '');
    } else if (cleaned.includes(',')) {
      const decPart = cleaned.split(',').pop() || '';
      normalized = decPart.length <= 2 ? cleaned.replace(',', '.') : cleaned.replace(/,/g, '');
    }
    const n = Number(normalized);
    if (Number.isFinite(n) && n > 1 && n < 500_000) {
      return Math.round(n * 100) / 100;
    }
  }
  return null;
}

function extractProductFromJsonLd(html: string): {
  title?: string;
  imageUrl?: string;
  price?: number | null;
} {
  const scriptRegex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  let foundTitle: string | undefined;
  let foundImage: string | undefined;
  let foundPrice: number | null = null;

  const inspectNode = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) inspectNode(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj['@graph'])) {
      inspectNode(obj['@graph']);
    }
    const rawType = obj['@type'];
    const types = Array.isArray(rawType) ? rawType.map(String) : [String(rawType || '')];
    const isProduct = types.some((t) => /product/i.test(t));

    if (isProduct) {
      if (!foundTitle && typeof obj.name === 'string' && obj.name.trim().length >= 3) {
        foundTitle = cleanProductTitle(obj.name);
      }
      if (!foundImage) {
        const img = obj.image;
        if (typeof img === 'string' && /^https?:\/\//i.test(img)) {
          foundImage = img.trim();
        } else if (Array.isArray(img) && typeof img[0] === 'string' && /^https?:\/\//i.test(img[0])) {
          foundImage = img[0].trim();
        } else if (img && typeof img === 'object' && typeof (img as {url?: unknown}).url === 'string') {
          const u = String((img as {url?: unknown}).url).trim();
          if (/^https?:\/\//i.test(u)) foundImage = u;
        }
      }
      if (foundPrice === null && obj.offers) {
        const offersList = Array.isArray(obj.offers) ? obj.offers : [obj.offers];
        for (const off of offersList) {
          if (!off || typeof off !== 'object') continue;
          const offObj = off as Record<string, unknown>;
          const candidate =
            parseNumericPrice(offObj.price) ??
            parseNumericPrice(offObj.lowPrice) ??
            parseNumericPrice((offObj.priceSpecification as Record<string, unknown> | undefined)?.price);
          if (candidate !== null) {
            foundPrice = candidate;
            break;
          }
        }
      }
    }
  };

  let count = 0;
  while ((match = scriptRegex.exec(html)) !== null && count < 12) {
    count += 1;
    const rawJson = match[1]?.trim();
    if (!rawJson || rawJson.length > 250_000) continue;
    try {
      const parsed = JSON.parse(rawJson);
      inspectNode(parsed);
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }

  return {title: foundTitle, imageUrl: foundImage, price: foundPrice};
}

export async function extractProductMetadataFromAnyUrl(
  rawUrl: string,
): Promise<ExtractedUrlProductMetadata> {
  const trimmed = rawUrl.trim();
  const initialSafe = await assertSafePublicUrl(trimmed);

  let finalUrl = initialSafe.toString();
  let html = '';
  try {
    const fetched = await fetchPublicHtmlWithSafeRedirects(finalUrl);
    finalUrl = fetched.finalUrl;
    html = fetched.html;
  } catch {
    // Fallback cleanly to URL slug extraction if store blocks bots or times out
  }

  const finalParsed = new URL(finalUrl);
  const sourceDomain = finalParsed.hostname.toLowerCase().replace(/^www\./, '');
  const sourceStoreName = formatStoreNameFromDomain(sourceDomain);
  // Extract descriptive slug from both initial pasted URL and final URL (handles redirects to login/security walls!)
  const initialSlugTitle = extractTitleFromUrlSlug(initialSafe);
  const finalSlugTitle = extractTitleFromUrlSlug(finalParsed);
  const slugTitle =
    finalSlugTitle.length >= initialSlugTitle.length ? finalSlugTitle : initialSlugTitle;

  let title = '';
  let imageUrl: string | undefined;
  let extractedPrice: number | null = null;

  if (html) {
    const ld = extractProductFromJsonLd(html);
    if (ld.title && ld.title.length >= 4) title = ld.title;
    if (ld.imageUrl) imageUrl = ld.imageUrl;
    if (ld.price !== null && ld.price !== undefined) extractedPrice = ld.price;

    if (!title) {
      const ogTitle =
        extractMetaContent(html, 'property', 'og:title') ||
        extractMetaContent(html, 'name', 'twitter:title');
      if (ogTitle) title = cleanProductTitle(ogTitle);
    }

    if (!title) {
      const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
      if (titleTag) title = cleanProductTitle(titleTag);
    }

    // Reject generic bot-wall / security / login titles (e.g. Mercado Livre "Segurança", "Access Denied", "Just a moment")
    const isBotWallTitle =
      !title ||
      BOT_WALL_TITLE_RE.test(title.trim()) ||
      BOT_WALL_PHRASE_RE.test(title.trim());

    // Also reject HTML metadata when a rich URL slug exists and the fetched HTML title has ZERO word overlap with it
    const htmlRedirectedToUnrelatedPage =
      slugTitle.length >= 10 && title.length > 0 && !hasAnySlugOverlap(title, slugTitle);

    if (isBotWallTitle || htmlRedirectedToUnrelatedPage) {
      title = '';
      imageUrl = undefined;
      extractedPrice = null;
    } else {
      if (!imageUrl) {
        const ogImg =
          extractMetaContent(html, 'property', 'og:image') ||
          extractMetaContent(html, 'name', 'twitter:image');
        if (ogImg && /^https?:\/\//i.test(ogImg)) {
          imageUrl = ogImg;
        }
      }

      if (extractedPrice === null) {
        const metaPrice =
          extractMetaContent(html, 'property', 'product:price:amount') ||
          extractMetaContent(html, 'property', 'og:price:amount') ||
          extractMetaContent(html, 'name', 'twitter:data1');
        extractedPrice = parseNumericPrice(metaPrice);
      }
    }
  }

  if (!title || title.length < 4) {
    title = slugTitle;
  }

  const finalTitle = title || `Produto de ${sourceStoreName}`;
  const searchQuery = buildCompactSearchQuery(finalTitle) || finalTitle.slice(0, 100);

  return {
    finalUrl,
    sourceDomain,
    sourceStoreName,
    title: finalTitle,
    searchQuery,
    imageUrl,
    extractedPrice,
  };
}

// --- Private Customer Price Watches & Per-Store Price Snapshots Persistence ---

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, {recursive: true});
  }
}

export function loadCustomerWatchesDb(): CustomerWatchesDatabase {
  try {
    if (fs.existsSync(WATCHES_DB_FILE)) {
      const raw = fs.readFileSync(WATCHES_DB_FILE, 'utf8');
      const parsed = JSON.parse(raw) as Partial<CustomerWatchesDatabase>;
      return {
        watches: Array.isArray(parsed.watches) ? parsed.watches : [],
        priceSnapshots:
          parsed.priceSnapshots && typeof parsed.priceSnapshots === 'object'
            ? parsed.priceSnapshots
            : {},
      };
    }
  } catch {
    // Start clean if corrupted
  }
  return {watches: [], priceSnapshots: {}};
}

export function saveCustomerWatchesDb(db: CustomerWatchesDatabase): void {
  pendingWatchesDb = db;
  if (saveWatchesTimer) return;
  saveWatchesTimer = setTimeout(() => {
    saveWatchesTimer = null;
    flushCustomerWatchesSync();
  }, 350);
}

export function flushCustomerWatchesSync(): void {
  if (saveWatchesTimer) {
    clearTimeout(saveWatchesTimer);
    saveWatchesTimer = null;
  }
  if (!pendingWatchesDb) return;
  try {
    ensureDataDir();
    const tmpFile = `${WATCHES_DB_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(pendingWatchesDb, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmpFile, WATCHES_DB_FILE);
  } catch (err) {
    console.warn('Erro ao salvar customer-watches-db.json:', err);
  } finally {
    pendingWatchesDb = null;
  }
}

export function normalizeProductSnapshotKey(query: string): string {
  return query
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2)
    .slice(0, 7)
    .join('-');
}

export function recordStorePriceSnapshot(
  db: CustomerWatchesDatabase,
  productKey: string,
  storeId: string,
  price: number,
  nowIso: string,
): void {
  if (!productKey || !storeId || !Number.isFinite(price) || price <= 0) return;
  const fullKey = `${productKey}::${storeId}`;
  const list = Array.isArray(db.priceSnapshots[fullKey]) ? db.priceSnapshots[fullKey] : [];
  const last = list[list.length - 1];
  const nowMs = new Date(nowIso).getTime();

  // Record if first observation, price changed, or >3 hours elapsed since last observation
  if (
    !last ||
    Math.abs(last.price - price) >= 0.5 ||
    nowMs - new Date(last.timestamp).getTime() >= 3 * 60 * 60 * 1000
  ) {
    list.push({timestamp: nowIso, price: Math.round(price * 100) / 100});
    db.priceSnapshots[fullKey] = list.slice(-MAX_SNAPSHOTS_PER_KEY);

    const keys = Object.keys(db.priceSnapshots);
    if (keys.length > MAX_SNAPSHOT_KEYS) {
      const overflow = keys.length - MAX_SNAPSHOT_KEYS;
      for (let i = 0; i < overflow; i++) {
        delete db.priceSnapshots[keys[i]];
      }
    }
    saveCustomerWatchesDb(db);
  }
}

function deterministicUnitWave(seed: string, stepIndex: number): number {
  const hash = crypto.createHash('sha256').update(`${seed}:${stepIndex}`).digest();
  const n = hash.readUInt16BE(0) / 65535; // [0, 1]
  return n * 2 - 1; // [-1, 1]
}

function formatShortBrDate(iso: string): string {
  const d = new Date(iso);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${dd}/${mm}`;
}

export function buildStoreHistoricalSeries(params: {
  db: CustomerWatchesDatabase;
  productKey: string;
  offer: CrossStoreProductOffer;
  crossStoreMedianPrice: number | null;
  crossStoreHighPrice: number | null;
  matchingMonitoredProducts: MonitoredProduct[];
  nowIso: string;
}): {
  history: StorePriceHistoryPoint[];
  lowestHistoricalPrice: number | null;
  averageHistoricalPrice: number | null;
  highestHistoricalPrice: number | null;
  pricePositionLabel?: string;
  isEstimatedHistory: boolean;
} {
  const {
    db,
    productKey,
    offer,
    crossStoreMedianPrice,
    crossStoreHighPrice,
    matchingMonitoredProducts,
    nowIso,
  } = params;

  if (!offer.foundLivePrice || offer.price === null || offer.price <= 0) {
    return {
      history: [],
      lowestHistoricalPrice: null,
      averageHistoricalPrice: null,
      highestHistoricalPrice: null,
      isEstimatedHistory: false,
    };
  }

  const currentPrice = Math.round(offer.price * 100) / 100;
  recordStorePriceSnapshot(db, productKey, offer.storeId, currentPrice, nowIso);

  const realPoints: Array<{ts: number; date: string; price: number}> = [];

  // 1. Collect matching real history from MonitoredProduct radar entries for this exact store
  for (const mp of matchingMonitoredProducts) {
    for (const pt of mp.history || []) {
      if (pt.storeId !== offer.storeId || pt.price <= 0) continue;
      // Guard against unrelated product price scale
      if (pt.price < currentPrice * 0.45 || pt.price > currentPrice * 2.1) continue;
      const ts = new Date(pt.timestamp).getTime();
      if (Number.isFinite(ts)) {
        realPoints.push({ts, date: pt.timestamp, price: Math.round(pt.price * 100) / 100});
      }
    }
  }

  // 2. Collect real observed snapshots saved for this product+store
  const fullKey = `${productKey}::${offer.storeId}`;
  const storedSnapshots = db.priceSnapshots[fullKey] || [];
  for (const snap of storedSnapshots) {
    const ts = new Date(snap.timestamp).getTime();
    if (Number.isFinite(ts) && snap.price > 0) {
      realPoints.push({ts, date: snap.timestamp, price: Math.round(snap.price * 100) / 100});
    }
  }

  // Deduplicate by calendar day (keeping latest reading per day)
  const byDay = new Map<string, {ts: number; date: string; price: number}>();
  for (const pt of realPoints) {
    const dayKey = pt.date.slice(0, 10);
    const existing = byDay.get(dayKey);
    if (!existing || pt.ts >= existing.ts) {
      byDay.set(dayKey, pt);
    }
  }
  const todayKey = nowIso.slice(0, 10);
  byDay.set(todayKey, {ts: new Date(nowIso).getTime(), date: nowIso, price: currentPrice});

  const sortedReal = Array.from(byDay.values()).sort((a, b) => a.ts - b.ts);
  let history: StorePriceHistoryPoint[];
  let isEstimatedHistory = false;

  if (sortedReal.length >= 6) {
    history = sortedReal.slice(-18).map((pt, idx, arr) => ({
      date: pt.date,
      label: idx === arr.length - 1 ? 'Hoje' : formatShortBrDate(pt.date),
      price: pt.price,
      isLive: idx === arr.length - 1,
    }));
  } else {
    // Build a deterministic 60-day reference price curve anchored to the store's real referencePrice / market median
    // and ending strictly on today's verified live price!
    isEstimatedHistory = true;
    const nowMs = new Date(nowIso).getTime();
    const anchorBase =
      offer.referencePrice && offer.referencePrice > currentPrice
        ? offer.referencePrice
        : crossStoreHighPrice && crossStoreHighPrice > currentPrice * 1.04
          ? (currentPrice + crossStoreHighPrice) / 2
          : crossStoreMedianPrice && crossStoreMedianPrice > currentPrice * 1.02
            ? crossStoreMedianPrice * 1.05
            : currentPrice * 1.08;

    const totalSteps = 11; // 60 days back in ~5-day intervals + Today
    const seed = `${productKey}::${offer.storeId}`;
    const generated: StorePriceHistoryPoint[] = [];

    for (let i = totalSteps; i >= 1; i--) {
      const daysAgo = i * 5;
      const dtIso = new Date(nowMs - daysAgo * 86_400_000).toISOString();
      const dayKey = dtIso.slice(0, 10);
      const realMatch = byDay.get(dayKey);
      if (realMatch) {
        generated.push({
          date: realMatch.date,
          label: formatShortBrDate(realMatch.date),
          price: realMatch.price,
          isLive: true,
        });
        continue;
      }

      // Smooth mean-reverting curve around anchorBase with small deterministic seasonal variance (±6%)
      const progress = (totalSteps - i) / totalSteps; // 0 (60d ago) -> ~0.9 (5d ago)
      const trendPrice = anchorBase * (1 - progress * 0.35) + currentPrice * (progress * 0.35);
      const wave = deterministicUnitWave(seed, i);
      const varied = trendPrice * (1 + wave * 0.055);
      const clamped = Math.max(currentPrice * 0.94, Math.min(anchorBase * 1.12, varied));
      generated.push({
        date: dtIso,
        label: formatShortBrDate(dtIso),
        price: Math.round(clamped * 100) / 100,
        isLive: false,
      });
    }

    generated.push({
      date: nowIso,
      label: 'Hoje',
      price: currentPrice,
      isLive: true,
    });
    history = generated;
  }

  const prices = history.map((h) => h.price);
  const lowestHistoricalPrice = Math.min(...prices);
  const highestHistoricalPrice = Math.max(...prices);
  const averageHistoricalPrice =
    Math.round((prices.reduce((acc, p) => acc + p, 0) / prices.length) * 100) / 100;

  let pricePositionLabel: string;
  if (currentPrice <= lowestHistoricalPrice * 1.015) {
    pricePositionLabel = 'Menor preço recente';
  } else if (currentPrice <= averageHistoricalPrice * 0.97) {
    pricePositionLabel = 'Abaixo da média';
  } else if (currentPrice >= averageHistoricalPrice * 1.04) {
    pricePositionLabel = 'Acima da média';
  } else {
    pricePositionLabel = 'Na média histórica';
  }

  return {
    history,
    lowestHistoricalPrice,
    averageHistoricalPrice,
    highestHistoricalPrice,
    pricePositionLabel,
    isEstimatedHistory,
  };
}
