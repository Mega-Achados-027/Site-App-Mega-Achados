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
import {
  extractProductIdentity,
  type ProductIdentity,
} from '../src/utils/productMatcher.ts';
import { sanitizeCoherentInstallments } from '../src/utils/affiliate.ts';
import { getMlSessionCookieForMlHost } from './mlLinkBuilder.ts';
import {
  extractMercadoLivrePricingLayered,
  extractMercadoLivreUrlInfo,
  isMercadoLivreShortlinkUrl,
  isMercadoLivreUrl,
  type MlPriceExtractionLayer,
} from './mlPriceExtractor.ts';

export interface ExtractedUrlProductMetadata {
  finalUrl: string;
  sourceDomain: string;
  sourceStoreName: string;
  title: string;
  searchQuery: string;
  imageUrl?: string;
  extractedPrice: number | null;
  referencePrice?: number | null;
  installments?: string;
  couponCode?: string;
  couponLabel?: string;
  brand?: string;
  sku?: string;
  model?: string;
  gtin?: string;
  specs?: string[];
  identity?: ProductIdentity;
  isValidProduct: boolean;
  priceExtractionLayer?: MlPriceExtractionLayer;
  priceExtractionDiagnostics?: string[];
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
const MAX_HTML_BYTES = 3_200_000;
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

function unwrapEmbeddedDestinationUrl(urlObj: URL): string | null {
  const EMBEDDED_PARAMS = [
    'go_url',
    'go',
    'next',
    'url',
    'redirect',
    'redirect_url',
    'redir',
    'original_link',
    'dl_target_url',
    'target',
    'ulp',
    'deep_link_value',
    'af_dp',
    'u',
  ];
  for (const param of EMBEDDED_PARAMS) {
    const val = urlObj.searchParams.get(param);
    if (!val) continue;
    let decoded = val.trim();
    for (let i = 0; i < 3; i++) {
      try {
        const nextDecoded = decodeURIComponent(decoded).trim();
        if (nextDecoded === decoded) break;
        decoded = nextDecoded;
      } catch {
        break;
      }
    }
    if (decoded.startsWith('/') && !decoded.startsWith('//')) {
      try {
        decoded = new URL(decoded, urlObj.origin).toString();
      } catch {
        continue;
      }
    }
    if (/^https?:\/\//i.test(decoded)) {
      return decoded;
    }
  }
  return null;
}

function isLoginOrVerificationWallUrl(urlObj: URL): boolean {
  const pathAndSearch = `${urlObj.pathname}${urlObj.search}`.toLowerCase();
  const pathLower = urlObj.pathname.toLowerCase();
  return (
    pathLower.includes('/captcha/') ||
    pathAndSearch.includes('web-risk-verification') ||
    pathLower.includes('/gz/account-verification') ||
    pathLower.includes('/account-verification') ||
    pathAndSearch.includes('account-verification') ||
    pathAndSearch.includes('security-check') ||
    pathLower.includes('/buyer/login') ||
    pathLower.includes('/verify/captcha') ||
    pathLower.includes('/verify/traffic') ||
    pathLower.includes('/security/check') ||
    pathLower.includes('/ap/signin') ||
    pathLower.includes('/errors/validatecaptcha')
  );
}

async function fetchPublicHtmlWithSafeRedirects(rawUrl: string): Promise<{
  finalUrl: string;
  html: string;
  visitedUrls: string[];
}> {
  let currentUrl = rawUrl;
  const visitedUrls: string[] = [rawUrl];

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS + 2; hop++) {
    const safeUrl = await assertSafePublicUrl(currentUrl);
    if (!visitedUrls.includes(safeUrl.toString())) {
      visitedUrls.push(safeUrl.toString());
    }

    // If the URL itself is a login/verification wall with an embedded target URL (`?go=...` or `?next=...`), unwrap it directly!
    if (isLoginOrVerificationWallUrl(safeUrl)) {
      const embedded = unwrapEmbeddedDestinationUrl(safeUrl);
      if (embedded && !visitedUrls.includes(embedded)) {
        currentUrl = embedded;
        visitedUrls.push(embedded);
        continue;
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const headers: Record<string, string> = {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
      };

      // Attach Mercado Livre session cookie (and matching User-Agent) if available to bypass ML datacenter account-verification walls
      const mlCookie = getMlSessionCookieForMlHost(safeUrl.hostname);
      if (mlCookie?.cookie) {
        headers.Cookie = mlCookie.cookie;
        if (mlCookie.userAgent) {
          headers['User-Agent'] = mlCookie.userAgent;
        }
      }

      const res = await fetch(safeUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers,
      });

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) {
          return {finalUrl: safeUrl.toString(), html: '', visitedUrls};
        }
        const nextUrlObj = new URL(loc, safeUrl);
        if (!visitedUrls.includes(nextUrlObj.toString())) {
          visitedUrls.push(nextUrlObj.toString());
        }
        // If redirecting into a login/verification wall that carries `?go=` or `?next=`, preserve the target URL
        if (isLoginOrVerificationWallUrl(nextUrlObj)) {
          const embedded = unwrapEmbeddedDestinationUrl(nextUrlObj);
          if (embedded) {
            if (!visitedUrls.includes(embedded)) visitedUrls.push(embedded);
            return {finalUrl: embedded, html: '', visitedUrls};
          }
        }
        currentUrl = nextUrlObj.toString();
        continue;
      }

      if (!res.ok) {
        return {finalUrl: safeUrl.toString(), html: '', visitedUrls};
      }

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (contentType && !contentType.includes('text/html') && !contentType.includes('application/xhtml')) {
        return {finalUrl: safeUrl.toString(), html: '', visitedUrls};
      }

      const reader = res.body?.getReader();
      if (!reader) {
        return {finalUrl: safeUrl.toString(), html: (await res.text()).slice(0, MAX_HTML_BYTES), visitedUrls};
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
      return {finalUrl: safeUrl.toString(), html, visitedUrls};
    } finally {
      clearTimeout(timer);
    }
  }
  return {finalUrl: currentUrl, html: '', visitedUrls};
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
  const clean = hostname.toLowerCase().replace(/^(www|m|br|loja|shop|s|a)\./, '');
  if (clean === 'amzn.to' || clean.startsWith('amazon.')) return 'Amazon';
  if (clean === 'meli.la' || clean.includes('mercadolivre') || clean.includes('mercadolibre')) {
    return 'Mercado Livre';
  }
  if (clean.includes('shopee')) return 'Shopee';
  if (clean.includes('magazineluiza') || clean.includes('magalu') || clean.includes('magazinevoce')) {
    return 'Magalu';
  }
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
    .replace(/\s*[\-|–|—|:|·|]\s*(Amazon\.com\.br|Amazon|Mercado\s*Livre|KaBuM!?|Magazine\s*Luiza|Magalu|Shopee(\s*Brasil)?|Casas\s*Bahia|Fast\s*Shop|Pichau|TerabyteShop|AliExpress|Americanas|Submarino|Ponto|Extra|Netshoes|Centauro|Carrefour|Compre\s+Online|Frete\s+Gr[áa]tis|Parcelamento.*).*$/i, '')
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

const NON_PRODUCT_SLUG_SEGMENT_RE =
  /^(dp|p|gp|product|produto|produtos|item|items|offer|oferta|ofertas|s|b|c|gz|sec|social|universal-link|opaanlp|account-verification|web-risk-verification|security-check|verification|wall|login|signin|buyer|verify|captcha|traffic|security|check|auth|checkout|cart|carrinho|navigation|splash|redirect|error|errors|validatecaptcha|MLB-?\d+|B0[A-Z0-9]{8}|i\.\d+\.\d+|[a-z0-9]{5,10})$/i;

function extractTitleFromUrlSlug(urlObj: URL): string {
  // Also check if an embedded destination URL inside query params has a richer product slug
  const embeddedRaw = unwrapEmbeddedDestinationUrl(urlObj);
  if (embeddedRaw) {
    try {
      const embeddedSlug = extractTitleFromUrlSlug(new URL(embeddedRaw));
      if (embeddedSlug.length >= 8) return embeddedSlug;
    } catch {
      // ignore
    }
  }

  if (isLoginOrVerificationWallUrl(urlObj)) {
    return '';
  }

  const segments = urlObj.pathname
    .split('/')
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    })
    .filter((seg) => {
      if (seg.length < 6) return false;
      if (NON_PRODUCT_SLUG_SEGMENT_RE.test(seg)) return false;
      // A real product slug almost always contains hyphens/underscores/spaces separating words
      const cleanedSeg = seg
        .replace(/\.(html?|php|aspx)$/i, '')
        .replace(/-i\.\d+\.\d+$/i, '')
        .replace(/-?_JM$/i, '')
        .replace(/^MLB-?\d+-/i, '');
      const wordParts = cleanedSeg.split(/[-_+]+/).filter((w) => w.length >= 2);
      return wordParts.length >= 2;
    })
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

  if (!best || BOT_WALL_TITLE_RE.test(best) || BOT_WALL_PHRASE_RE.test(best)) {
    return '';
  }
  return formatSlugToReadableTitle(best).slice(0, 120);
}

const BOT_WALL_TITLE_RE =
  /^(access denied|just a moment|attention required|robot check|captcha|cloudflare|ddos|403|404|503|error|erro|seguran[çc]a|verifica[çc][ãa]o(\s+de\s+seguran[çc]a)?|account\s+verification|buyer\s+login|universal\s+link|verifique|identifica[çc][ãa]o|login|entrar|fa[çc]a\s+login|acesse\s+sua\s+conta|ol[áa]!|confirme|bloqueado|p[áa]gina\s+n[ãa]o\s+encontrada|amazon(\.com\.br)?|mercado\s*livre(\s+brasil)?|shopee(\s+brasil)?|magalu|magazine\s+luiza|kabum!?|casas\s+bahia|aliexpress|americanas|submarino)$/i;

const BOT_WALL_PHRASE_RE =
  /(verifica[çc][ãa]o\s+de\s+seguran[çc]a|account\s+verification|n[ãa]o\s+sou\s+um\s+rob[ôo]|para\s+continuar,?\s+digite|access\s+denied|just\s+a\s+moment|robot\s+check|attention\s+required|please\s+verify\s+you\s+are\s+a\s+human|fa[çc]a\s+login\s+para\s+continuar)/i;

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
  referencePrice?: number | null;
  brand?: string;
  sku?: string;
  model?: string;
  gtin?: string;
} {
  const scriptRegex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  let foundTitle: string | undefined;
  let foundImage: string | undefined;
  let foundPrice: number | null = null;
  let foundReferencePrice: number | null = null;
  let foundBrand: string | undefined;
  let foundSku: string | undefined;
  let foundModel: string | undefined;
  let foundGtin: string | undefined;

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
      if (!foundBrand && obj.brand) {
        if (typeof obj.brand === 'string' && obj.brand.trim()) {
          foundBrand = obj.brand.trim();
        } else if (typeof obj.brand === 'object' && typeof (obj.brand as {name?: unknown}).name === 'string') {
          foundBrand = String((obj.brand as {name?: unknown}).name).trim();
        }
      }
      if (!foundSku && typeof obj.sku === 'string' && obj.sku.trim()) {
        foundSku = obj.sku.trim();
      }
      if (!foundModel) {
        const m = obj.model || obj.mpn;
        if (typeof m === 'string' && m.trim()) {
          foundModel = m.trim();
        }
      }
      if (!foundGtin) {
        const g = obj.gtin13 || obj.gtin14 || obj.gtin12 || obj.gtin8 || obj.gtin;
        if (typeof g === 'string' && g.trim()) {
          foundGtin = g.trim();
        }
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
            const highCand =
              parseNumericPrice(offObj.highPrice) ??
              parseNumericPrice(offObj.listPrice);
            if (highCand && highCand > candidate * 1.02) {
              foundReferencePrice = highCand;
            }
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

  return {
    title: foundTitle,
    imageUrl: foundImage,
    price: foundPrice,
    referencePrice: foundReferencePrice,
    brand: foundBrand,
    sku: foundSku,
    model: foundModel,
    gtin: foundGtin,
  };
}

export interface AmazonBuyBoxDetails {
  confirmedBuyBox: boolean;
  unavailable: boolean;
  isBotWall: boolean;
  title?: string;
  imageUrl?: string;
  price: number | null;
  referencePrice: number | null;
  installments?: string;
  couponCode?: string;
  couponLabel?: string;
  couponIsPageActivation?: boolean;
  reason?: string;
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extracts a balanced HTML element subtree by exact element `id` attribute
 * so Amazon BuyBox parsing never leaks into Subscribe & Save, related carousels, or other sellers.
 */
function extractElementSubtreeById(
  html: string,
  elementId: string,
  maxChars = 28000,
): string | null {
  const openRe = new RegExp(
    `<(div|section|span|table|form|ul|li)\\b[^>]*\\bid=["']${escapeRegExpLiteral(elementId)}["'][^>]*>`,
    'i',
  );
  const startMatch = openRe.exec(html);
  if (!startMatch || startMatch.index < 0) return null;

  const tagName = startMatch[1].toLowerCase();
  const startIdx = startMatch.index;
  const searchEnd = Math.min(html.length, startIdx + maxChars);
  const tokenRe = new RegExp(`<(\\/)?${tagName}\\b[^>]*>`, 'gi');
  tokenRe.lastIndex = startIdx;

  let depth = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(html)) !== null) {
    if (match.index >= searchEnd) break;
    const isClosing = Boolean(match[1]);
    const isSelfClosing = /\/\s*>$/.test(match[0]);
    if (isClosing) {
      depth -= 1;
      if (depth <= 0) {
        return html.slice(startIdx, match.index + match[0].length);
      }
    } else if (!isSelfClosing) {
      depth += 1;
    }
  }

  return html.slice(startIdx, searchEnd);
}

const AMAZON_NON_ONE_TIME_BUYBOX_IDS = [
  'snsAccordionRowMiddle',
  'snsBasePrice',
  'snsDetailPageWidget',
  'sns-base-price',
  'snsPrice',
  'snsTieredPrice',
  'snsBuyBoxAccordion',
  'subscriptionPrice',
  'rcx-subscribe-submit-button-announce',
  'snsDesktopAccordion',
  'olp_feature_div',
  'usedBuySection',
  'secondaryUsedAndNew_feature_div',
  'all-offers-display',
  'moreBuyingChoices_feature_div',
  'sims-consolidated',
  'sp_detail',
  'desktop-dp-sims',
  'sopp_feature_div',
  'dp-ads-center-promo_feature_div',
  'b2bUpsell_feature_div',
];

function stripAmazonNonBuyBoxNoise(fragment: string): string {
  let cleaned = fragment;
  for (const noisyId of AMAZON_NON_ONE_TIME_BUYBOX_IDS) {
    const sub = extractElementSubtreeById(cleaned, noisyId, 20000);
    if (sub) {
      cleaned = cleaned.replace(sub, ' ');
    }
  }

  // Strip unit-price badges (e.g. "(R$ 8,82 / unidade)", "R$ 8,82/lata", ".pricePerUnit")
  cleaned = cleaned
    .replace(
      /<span[^>]*class=["'][^"']*(?:pricePerUnit|centralizedApexPricePerUnit)[^"']*["'][^>]*>[\s\S]*?<\/span>/gi,
      ' ',
    )
    .replace(
      /\(\s*(?:<[^>]+>\s*)*R\$[\s\u00a0]*[0-9.]+,[0-9]{2}(?:\s*<[^>]+>)*\s*\/\s*(?:unidade|unid\.?|un\.?|lata|ml|l|litro|kg|g|pack|contagem|c[áa]psula)[^)]*\)/gi,
      ' ',
    );

  return cleaned;
}

const AMAZON_SNS_OR_UNIT_CONTEXT_RE =
  /(?:programe\s+e\s+poupe|subscribe\s*&\s*save|entrega\s+recorrente|com\s+recorr[êe]ncia|assinatura|\/\s*(?:unidade|unid\.?|un\.?|lata|ml|kg|g|litro|pack)|por\s+(?:unidade|lata)|pricePerUnit|centralizedApexPricePerUnit|usado|recondicionado|seminovo|outros\s+vendedores|outras\s+op[çc][õo]es)/i;

function extractPrimaryPriceFromAmazonBuyBoxFragment(fragment: string): number | null {
  const cleaned = stripAmazonNonBuyBoxNoise(fragment);

  // Strategy 1: Explicit .priceToPay / .apexPriceToPay inside the One-Time BuyBox
  const priceToPayRe =
    /<span[^>]*class=["'][^"']*(?:priceToPay|apexPriceToPay)[^"']*["'][^>]*>([\s\S]{0,600}?)<\/span>\s*(?:<\/span>)?/gi;
  let m: RegExpExecArray | null;
  while ((m = priceToPayRe.exec(cleaned)) !== null) {
    const block = m[0];
    const surroundingBefore = cleaned.slice(Math.max(0, m.index - 140), m.index);
    const surroundingAfter = cleaned.slice(m.index + block.length, m.index + block.length + 140);
    if (
      AMAZON_SNS_OR_UNIT_CONTEXT_RE.test(block) ||
      /\/\s*(?:unidade|unid\.?|un\.?|lata|ml|kg|g|litro)|por\s+(?:unidade|lata)|programe\s+e\s+poupe/i.test(
        surroundingAfter,
      ) ||
      /programe\s+e\s+poupe|assinatura|usado/i.test(surroundingBefore)
    ) {
      continue;
    }

    const offscreen = block.match(/a-offscreen["'][^>]*>\s*R\$[\s\u00a0]*([0-9.]+,[0-9]{2})</i);
    const parsedOffscreen = parseNumericPrice(offscreen?.[1]);
    if (parsedOffscreen && parsedOffscreen > 0) {
      return parsedOffscreen;
    }

    const wholeFrac = block.match(
      /a-price-whole["'][^>]*>\s*([0-9.]+)(?:<[^>]*>[^<]*<\/[^>]*>)*\s*<\/span>[\s\S]{0,120}?a-price-fraction["'][^>]*>\s*([0-9]{2})\s*<\/span>/i,
    );
    if (wholeFrac?.[1] && wholeFrac?.[2]) {
      const parsedWf = parseNumericPrice(`${wholeFrac[1]},${wholeFrac[2]}`);
      if (parsedWf && parsedWf > 0) return parsedWf;
    }
  }

  // Strategy 2: Legacy BuyBox IDs (#priceblock_ourprice / #priceblock_dealprice / #price_inside_buybox)
  const legacyMatch = cleaned.match(
    /id=["'](?:priceblock_ourprice|priceblock_dealprice|price_inside_buybox)["'][^>]*>\s*R\$[\s\u00a0]*([0-9.]+,[0-9]{2})/i,
  );
  const parsedLegacy = parseNumericPrice(legacyMatch?.[1]);
  if (parsedLegacy && parsedLegacy > 0) {
    return parsedLegacy;
  }

  // Strategy 3: Non-strike, non-unit `.a-price` inside the isolated BuyBox container
  const aPriceRe = /<span[^>]*class=["']([^"']*\ba-price\b[^"']*)["'][^>]*>([\s\S]{0,550}?)<\/span>/gi;
  while ((m = aPriceRe.exec(cleaned)) !== null) {
    const classList = m[1] || '';
    const inner = m[2] || '';
    if (
      /\ba-text-price\b|pricePerUnit|centralizedApexPricePerUnit|basisPrice/i.test(classList) ||
      /data-a-strike=["']true["']/i.test(m[0])
    ) {
      continue;
    }
    const surroundingAfter = cleaned.slice(m.index + m[0].length, m.index + m[0].length + 110);
    if (
      AMAZON_SNS_OR_UNIT_CONTEXT_RE.test(inner) ||
      /\/\s*(?:unidade|unid\.?|un\.?|lata|ml|kg|g|litro)|por\s+(?:unidade|lata)|programe\s+e\s+poupe/i.test(
        surroundingAfter,
      )
    ) {
      continue;
    }
    const offscreen = inner.match(/a-offscreen["'][^>]*>\s*R\$[\s\u00a0]*([0-9.]+,[0-9]{2})</i);
    const parsedOff = parseNumericPrice(offscreen?.[1]);
    if (parsedOff && parsedOff > 0) return parsedOff;

    const wholeFrac = inner.match(
      /a-price-whole["'][^>]*>\s*([0-9.]+)(?:<[^>]*>[^<]*<\/[^>]*>)*\s*<\/span>[\s\S]{0,120}?a-price-fraction["'][^>]*>\s*([0-9]{2})\s*<\/span>/i,
    );
    if (wholeFrac?.[1] && wholeFrac?.[2]) {
      const parsedWf = parseNumericPrice(`${wholeFrac[1]},${wholeFrac[2]}`);
      if (parsedWf && parsedWf > 0) return parsedWf;
    }
  }

  return null;
}

function extractBasisReferencePriceFromAmazonBuyBox(
  fragment: string,
  buyBoxPrice: number,
): number | null {
  const cleaned = stripAmazonNonBuyBoxNoise(fragment);
  const strikeMatches = [
    ...cleaned.matchAll(
      /(?:basisPrice|data-a-strike=["']true["']|a-text-price)[\s\S]{0,450}?a-offscreen["'][^>]*>\s*(?:De:\s*)?R\$[\s\u00a0]*([0-9.]+,[0-9]{2})</gi,
    ),
  ];
  for (const sm of strikeMatches) {
    const cand = parseNumericPrice(sm[1]);
    if (cand && cand > buyBoxPrice * 1.02 && cand < buyBoxPrice * 4) {
      return Math.round(cand * 100) / 100;
    }
  }

  const deMatch = cleaned.match(/De:\s*(?:<[^>]+>\s*)*R\$[\s\u00a0]*([0-9.]+,[0-9]{2})/i);
  const candDe = parseNumericPrice(deMatch?.[1]);
  if (candDe && candDe > buyBoxPrice * 1.02 && candDe < buyBoxPrice * 4) {
    return Math.round(candDe * 100) / 100;
  }

  return null;
}

function extractInstallmentsFromAmazonBuyBox(
  html: string,
  buyBoxFragment: string,
  buyBoxPrice: number,
): string | undefined {
  const scopes = [
    extractElementSubtreeById(html, 'installmentCalculator_feature_div', 8000),
    buyBoxFragment,
    extractElementSubtreeById(html, 'apex_desktop', 16000),
    extractElementSubtreeById(html, 'desktop_buybox', 16000),
  ].filter((s): s is string => Boolean(s));

  for (const rawScope of scopes) {
    const scope = stripAmazonNonBuyBoxNoise(rawScope);
    const plain = scope
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/\s+/g, ' ');

    const candidates = [
      ...plain.matchAll(
        /(?:em\s+at[ée]\s+)?(\d{1,2}x\s+(?:sem\s+juros\s+)?(?:de\s+)?R\$[\s\u00a0]*[0-9.]+,[0-9]{2}(?:\s+sem\s+juros)?)/gi,
      ),
    ];
    for (const cm of candidates) {
      const candidateText = cm[1].replace(/\s+/g, ' ').trim();
      const coherent = sanitizeCoherentInstallments(candidateText, buyBoxPrice);
      if (coherent) {
        return coherent;
      }
    }
  }

  return undefined;
}

/**
 * Strictly extracts Amazon BR One-Time Purchase ("Compra única") BuyBox price, reference price,
 * coherent installments, and explicit on-page coupons — rejecting Subscribe & Save ("Programe e Poupe"),
 * price-per-unit, used items, other sellers, and related product carousels.
 */
export function extractAmazonBuyBoxDetails(html: string): AmazonBuyBoxDetails {
  if (!html || html.length < 400) {
    return {
      confirmedBuyBox: false,
      unavailable: false,
      isBotWall: false,
      price: null,
      referencePrice: null,
      reason: 'HTML da Amazon vazio ou incompleto',
    };
  }

  const isBotWall =
    /validateCaptcha|opscaptcha|Robot Check|Digite os caracteres que voc[êe] v[êe]/i.test(html);
  if (isBotWall) {
    return {
      confirmedBuyBox: false,
      unavailable: false,
      isBotWall: true,
      price: null,
      referencePrice: null,
      reason: 'Página da Amazon retornou verificação anti-robô (CAPTCHA)',
    };
  }

  let title: string | undefined;
  const amzTitleMatch =
    html.match(/<span[^>]+id=["']productTitle["'][^>]*>([\s\S]*?)<\/span>/i) ||
    html.match(/<h1[^>]+id=["']title["'][^>]*>([\s\S]*?)<\/h1>/i);
  if (amzTitleMatch?.[1]) {
    const cleaned = cleanProductTitle(amzTitleMatch[1]);
    if (cleaned.length >= 4 && !BOT_WALL_TITLE_RE.test(cleaned)) {
      title = cleaned;
    }
  }

  let imageUrl: string | undefined;
  const amzImgMatch =
    html.match(/data-old-hires=["'](https:\/\/m\.media-amazon\.com\/images\/I\/[^"']+)["']/i) ||
    html.match(/"hiRes"\s*:\s*"(https:\/\/m\.media-amazon\.com\/images\/I\/[^"]+)"/i) ||
    html.match(/id=["']landingImage["'][^>]+src=["'](https:\/\/m\.media-amazon\.com\/images\/I\/[^"']+)["']/i) ||
    html.match(/(https:\/\/m\.media-amazon\.com\/images\/I\/[A-Za-z0-9._+-]+\.jpg)/i);
  if (amzImgMatch?.[1]) {
    imageUrl = amzImgMatch[1];
  }

  // Check explicit out-of-stock / no-featured-offer status inside BuyBox availability block
  const availabilitySubtree =
    extractElementSubtreeById(html, 'availability', 3500) ||
    extractElementSubtreeById(html, 'outOfStock', 3500) ||
    '';
  const outOfStockPresent =
    Boolean(extractElementSubtreeById(html, 'outOfStock', 2500)) ||
    /N[ãa]o\s+dispon[íi]vel|Temporariamente\s+fora\s+de\s+estoque|Sem\s+estoque|Currently\s+unavailable|Nenhuma\s+oferta\s+em\s+destaque\s+dispon[íi]vel|No\s+featured\s+offers\s+available/i.test(
      availabilitySubtree,
    );

  if (outOfStockPresent && !/id=["'](?:add-to-cart-button|buy-now-button)["']/i.test(html)) {
    return {
      confirmedBuyBox: false,
      unavailable: true,
      isBotWall: false,
      title,
      imageUrl,
      price: null,
      referencePrice: null,
      reason: 'Produto indisponível ou sem BuyBox ativa na Amazon',
    };
  }

  // Build prioritized One-Time Purchase ("Compra única") BuyBox containers
  const buyBoxCandidates: Array<{name: string; fragment: string}> = [];

  const accordionRow0 = extractElementSubtreeById(html, 'newAccordionRow_0', 18000);
  if (
    accordionRow0 &&
    /Compra\s+[úu]nica|One-time\s+purchase/i.test(accordionRow0) &&
    !/id=["']snsAccordionRowMiddle["']/i.test(accordionRow0)
  ) {
    buyBoxCandidates.push({name: 'newAccordionRow_0', fragment: accordionRow0});
  }

  const oneTimeBuyBox = extractElementSubtreeById(html, 'oneTimeBuyBox', 18000);
  if (oneTimeBuyBox) {
    buyBoxCandidates.push({name: 'oneTimeBuyBox', fragment: oneTimeBuyBox});
  }

  const corePriceDesktop = extractElementSubtreeById(
    html,
    'corePriceDisplay_desktop_feature_div',
    18000,
  );
  if (corePriceDesktop) {
    buyBoxCandidates.push({
      name: 'corePriceDisplay_desktop_feature_div',
      fragment: corePriceDesktop,
    });
  }

  const corePriceMain = extractElementSubtreeById(html, 'corePrice_feature_div', 18000);
  if (corePriceMain) {
    buyBoxCandidates.push({name: 'corePrice_feature_div', fragment: corePriceMain});
  }

  const apexDesktop = extractElementSubtreeById(html, 'apex_desktop', 22000);
  if (apexDesktop) {
    buyBoxCandidates.push({name: 'apex_desktop', fragment: apexDesktop});
  }

  const desktopBuyBox = extractElementSubtreeById(html, 'desktop_buybox', 24000);
  if (desktopBuyBox) {
    buyBoxCandidates.push({name: 'desktop_buybox', fragment: desktopBuyBox});
  }

  let price: number | null = null;
  let matchedFragment = '';

  for (const candidate of buyBoxCandidates) {
    const headerSnippet = candidate.fragment.slice(0, 700);
    // Never accept a container that is explicitly a Subscribe & Save or Used-only box
    if (
      /Programe\s+e\s+Poupe|Subscribe\s*&\s*Save/i.test(headerSnippet) &&
      !/Compra\s+[úu]nica|One-time\s+purchase/i.test(headerSnippet)
    ) {
      continue;
    }
    if (
      /\b(?:Usado|Seminovo|Recondicionado)\b/i.test(headerSnippet) &&
      !/\bNovo\b|Compra\s+[úu]nica/i.test(headerSnippet)
    ) {
      continue;
    }

    const extracted = extractPrimaryPriceFromAmazonBuyBoxFragment(candidate.fragment);
    if (extracted !== null && extracted > 0) {
      price = Math.round(extracted * 100) / 100;
      matchedFragment = candidate.fragment;
      break;
    }
  }

  // Strictly guarded fallback to twister-plus-price-data-price ONLY when BuyBox has active add-to-cart
  // and is NOT Subscribe & Save only
  if (price === null) {
    const hasOneTimeAction =
      /id=["'](?:add-to-cart-button|buy-now-button)["']/i.test(html) ||
      /Compra\s+[úu]nica|One-time\s+purchase/i.test(html);
    const twisterMatch = html.match(
      /id=["']twister-plus-price-data-price["'][^>]+value=["']([0-9.,]+)["']/i,
    );
    const parsedTwister = parseNumericPrice(twisterMatch?.[1]);
    if (hasOneTimeAction && parsedTwister && parsedTwister > 0) {
      price = Math.round(parsedTwister * 100) / 100;
      matchedFragment = corePriceDesktop || corePriceMain || apexDesktop || desktopBuyBox || '';
    }
  }

  if (price === null) {
    return {
      confirmedBuyBox: false,
      unavailable: outOfStockPresent,
      isBotWall: false,
      title,
      imageUrl,
      price: null,
      referencePrice: null,
      reason: 'Preço de Compra única não encontrado na BuyBox principal da Amazon',
    };
  }

  const referencePrice =
    matchedFragment
      ? extractBasisReferencePriceFromAmazonBuyBox(matchedFragment, price) ??
        (corePriceDesktop && corePriceDesktop !== matchedFragment
          ? extractBasisReferencePriceFromAmazonBuyBox(corePriceDesktop, price)
          : null) ??
        (corePriceMain && corePriceMain !== matchedFragment
          ? extractBasisReferencePriceFromAmazonBuyBox(corePriceMain, price)
          : null)
      : null;

  const installments = extractInstallmentsFromAmazonBuyBox(html, matchedFragment, price);

  // Extract explicit Amazon on-page coupon (strictly excluding Subscribe & Save discounts)
  const promoBlock =
    extractElementSubtreeById(html, 'promoPriceBlockMessage_feature_div', 8000) ||
    extractElementSubtreeById(html, 'couponBadge', 4000) ||
    matchedFragment;
  const cleanedPromoBlock = stripAmazonNonBuyBoxNoise(promoBlock || '');

  let couponCode: string | undefined;
  let couponLabel: string | undefined;
  let couponIsPageActivation = false;

  const amzCodeMatch = cleanedPromoBlock.match(
    /(?:use\s+o\s+cupom|c[óo]digo\s+promocional|insira\s+o\s+c[óo]digo)\s*[:\-]?\s*([A-Z0-9]{4,20})\b/i,
  );
  const amzBadgeMatch = cleanedPromoBlock.match(
    /(?:Aplicar\s+cupom\s+de|Economize)\s+(R\$[\s\u00a0]*[0-9.]+(?:,[0-9]{2})?|\d+%)(?:\s+com\s+cupom)?/i,
  );
  if (amzCodeMatch?.[1]) {
    couponCode = amzCodeMatch[1].toUpperCase();
    couponLabel = 'Cupom detectado na página da Amazon';
  } else if (
    amzBadgeMatch?.[1] &&
    /cupom|voucher/i.test(cleanedPromoBlock) &&
    !/Programe\s+e\s+Poupe/i.test(amzBadgeMatch[0])
  ) {
    const cleanVal = amzBadgeMatch[1].replace(/\s+/g, ' ').trim();
    couponCode = `ATIVAR NA PÁGINA (${cleanVal} OFF)`;
    couponLabel = `Cupom de ${cleanVal} para ativar na página da Amazon`;
    couponIsPageActivation = true;
  }

  return {
    confirmedBuyBox: true,
    unavailable: false,
    isBotWall: false,
    title,
    imageUrl,
    price,
    referencePrice,
    installments,
    couponCode,
    couponLabel,
    couponIsPageActivation,
  };
}

function extractStoreSpecificDomDetails(
  html: string,
  sourceDomain: string,
): {
  title?: string;
  imageUrl?: string;
  price?: number | null;
  referencePrice?: number | null;
  installments?: string;
  couponCode?: string;
  couponLabel?: string;
} {
  let title: string | undefined;
  let imageUrl: string | undefined;
  let price: number | null = null;
  let referencePrice: number | null = null;
  let installments: string | undefined;
  let couponCode: string | undefined;
  let couponLabel: string | undefined;

  const isAmazon = sourceDomain.includes('amazon.') || sourceDomain === 'amzn.to';
  const isMl =
    sourceDomain.includes('mercadolivre.') ||
    sourceDomain.includes('mercadolibre.') ||
    sourceDomain === 'meli.la';

  // 1. Amazon BR / Global DOM patterns (strictly One-Time Purchase BuyBox)
  if (isAmazon) {
    const amz = extractAmazonBuyBoxDetails(html);
    title = amz.title;
    imageUrl = amz.imageUrl;
    price = amz.price;
    referencePrice = amz.referencePrice;
    installments = amz.installments;
    couponCode = amz.couponCode;
    couponLabel = amz.couponLabel;
  }

  // 2. Mercado Livre DOM & __PRELOADED_STATE__ patterns
  if (isMl) {
    const mlTitleMatch = html.match(/<h1[^>]+class=["'][^"']*ui-pdp-title[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i);
    if (mlTitleMatch?.[1]) {
      const cleaned = cleanProductTitle(mlTitleMatch[1]);
      if (cleaned.length >= 4 && !BOT_WALL_TITLE_RE.test(cleaned)) {
        title = cleaned;
      }
    }

    // Main price via itemprop="price" or ui-pdp-price__second-line or JSON state
    const itempropPrices = [...html.matchAll(/<meta[^>]+itemprop=["']price["'][^>]+content=["']([0-9.,]+)["']/gi)]
      .map((m) => parseNumericPrice(m[1]))
      .filter((n): n is number => n !== null && n > 1);
    if (itempropPrices.length > 0) {
      price = itempropPrices[0];
    }

    if (price === null) {
      const secondLineMatch = html.match(
        /ui-pdp-price__second-line[\s\S]{0,650}?andes-money-amount__fraction[^>]*>([0-9.]+)<\/span>(?:[\s\S]{0,220}?andes-money-amount__cents[^>]*>([0-9]{2})<\/span>)?/i,
      );
      if (secondLineMatch?.[1]) {
        price = parseNumericPrice(`${secondLineMatch[1]},${secondLineMatch[2] || '00'}`);
      }
    }

    if (price === null) {
      const jsonPriceMatch =
        html.match(/"price"\s*:\s*([0-9]{1,6}(?:\.[0-9]{1,2})?)\s*,\s*"currency_id"\s*:\s*"BRL"/i) ||
        html.match(/"price"\s*:\s*{"amount"\s*:\s*([0-9]{1,6}(?:\.[0-9]{1,2})?)/i);
      if (jsonPriceMatch?.[1]) {
        price = parseNumericPrice(jsonPriceMatch[1]);
      }
    }

    // Old / previous price on Mercado Livre
    const prevAmountMatch = html.match(
      /andes-money-amount--previous[\s\S]{0,550}?andes-money-amount__fraction[^>]*>([0-9.]+)<\/span>(?:[\s\S]{0,220}?andes-money-amount__cents[^>]*>([0-9]{2})<\/span>)?/i,
    );
    if (prevAmountMatch?.[1]) {
      const candPrev = parseNumericPrice(`${prevAmountMatch[1]},${prevAmountMatch[2] || '00'}`);
      if (candPrev && (!price || candPrev > price * 1.02)) {
        referencePrice = candPrev;
      }
    }
    if (referencePrice === null) {
      const origJsonMatch =
        html.match(/"original_price"\s*:\s*([0-9]{1,6}(?:\.[0-9]{1,2})?)/i) ||
        html.match(/"originalPrice"\s*:\s*([0-9]{1,6}(?:\.[0-9]{1,2})?)/i);
      const candOrig = parseNumericPrice(origJsonMatch?.[1]);
      if (candOrig && (!price || candOrig > price * 1.02)) {
        referencePrice = candOrig;
      }
    }

    // Installments on Mercado Livre
    const mlInstMatch =
      html.match(/(\d{1,2}x\s+(?:de\s+)?R\$[\s\u00a0]*[0-9.]+(?:,[0-9]{2})?\s+sem\s+juros)/i) ||
      html.match(/em\s+(\d{1,2}x\s+R\$[\s\u00a0]*[0-9.]+(?:\s*,\s*[0-9]{2})?(?:\s+sem\s+juros)?)/i);
    if (mlInstMatch?.[1]) {
      installments = mlInstMatch[1].replace(/\s+/g, ' ').trim();
    }

    // On-page coupon on Mercado Livre
    const mlCouponBadge = html.match(
      /(?:Aplicar\s+cupom\s+de|Cupom\s+de)\s+(R\$[\s\u00a0]*[0-9.]+(?:,[0-9]{2})?|\d+%)\s*(?:OFF|de\s+desconto)?/i,
    );
    if (mlCouponBadge?.[1]) {
      const cleanVal = mlCouponBadge[1].replace(/\s+/g, ' ').trim();
      couponCode = `ATIVAR NA PÁGINA (${cleanVal} OFF)`;
      couponLabel = `Cupom de ${cleanVal} disponível na página do Mercado Livre`;
    }
  }

  // 3. Universal Next.js / Inline JSON / Brazilian e-commerce fallbacks (Magalu, Casas Bahia, KaBuM, Shopee, etc.)
  if (price === null) {
    const itempropAny = html.match(/itemprop=["']price["'][^>]+content=["']([0-9.,]+)["']/i);
    const jsonBestPrice =
      html.match(/"(?:bestPrice|priceWithDiscount|discountPrice|pixPrice|salePrice|lowPrice|spotPrice)"\s*:\s*"?([0-9]{1,6}(?:\.[0-9]{1,2})?)"?/i) ||
      html.match(/"price"\s*:\s*"?([0-9]{2,6}\.[0-9]{2})"?/i);
    const brlPorMatch = html.match(/(?:por|à\s+vista|no\s+pix)\s*:?\s*R\$[\s\u00a0]*([0-9.]+,[0-9]{2})/i);
    price =
      parseNumericPrice(itempropAny?.[1]) ??
      parseNumericPrice(jsonBestPrice?.[1]) ??
      parseNumericPrice(brlPorMatch?.[1]);
  }

  if (referencePrice === null) {
    const jsonOldPrice = html.match(
      /"(?:listPrice|oldPrice|originalPrice|old_price|original_price|regularPrice|highPrice)"\s*:\s*"?([0-9]{1,6}(?:\.[0-9]{1,2})?)"?/i,
    );
    const brlDeMatch = html.match(/\bDe\s*:?\s*R\$[\s\u00a0]*([0-9.]+,[0-9]{2})/i);
    const candOld = parseNumericPrice(jsonOldPrice?.[1]) ?? parseNumericPrice(brlDeMatch?.[1]);
    if (candOld && (!price || candOld > price * 1.02)) {
      referencePrice = candOld;
    }
  }

  if (!installments) {
    const genericInstMatch = html.match(
      /(\d{1,2}x\s+(?:sem\s+juros\s+de\s+|de\s+)R\$[\s\u00a0]*[0-9.]+,[0-9]{2}(?:\s+sem\s+juros)?)/i,
    );
    if (genericInstMatch?.[1]) {
      installments = genericInstMatch[1].replace(/\s+/g, ' ').trim();
    }
  }

  if (!couponCode) {
    const genericCouponMatch = html.match(
      /(?:use\s+o\s+cupom|cupom\s+de\s+desconto|c[óo]digo\s+do\s+cupom)\s*[:\-]?\s*([A-Z0-9]{4,20})\b/i,
    );
    if (
      genericCouponMatch?.[1] &&
      !/^(HTML|HTTP|HTTPS|JSON|UTF8|TRUE|FALSE|NULL|BRASIL|OFERTA|PROMO)$/i.test(genericCouponMatch[1])
    ) {
      couponCode = genericCouponMatch[1].toUpperCase();
      couponLabel = 'Cupom detectado na página do produto';
    }
  }

  return {
    title,
    imageUrl,
    price,
    referencePrice,
    installments,
    couponCode,
    couponLabel,
  };
}

async function fetchKabumProductDetailsById(productId: string): Promise<{
  title?: string;
  price?: number | null;
  referencePrice?: number | null;
  imageUrl?: string;
  brand?: string;
  couponCode?: string;
} | null> {
  try {
    const headers = {
      Accept: 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36',
    };
    const apiUrl = `https://servicespub.prod.api.aws.grupokabum.com.br/catalog/v2/products/${encodeURIComponent(productId)}`;
    const res = await fetch(apiUrl, {
      headers,
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const data = (await res.json()) as Record<string, any>;
      const title = cleanProductTitle(String(data?.name || data?.attributes?.title || ''));
      const price =
        parseNumericPrice(data?.price?.priceWithDiscount) ??
        parseNumericPrice(data?.price?.discountPrice) ??
        parseNumericPrice(data?.attributes?.offer?.price_with_discount) ??
        parseNumericPrice(data?.attributes?.price_with_discount) ??
        parseNumericPrice(data?.price?.oldPrice) ??
        parseNumericPrice(data?.attributes?.price);
      const rawOld =
        parseNumericPrice(data?.price?.oldPrice) ??
        parseNumericPrice(data?.attributes?.old_price) ??
        parseNumericPrice(data?.attributes?.price);
      const referencePrice = rawOld && price && rawOld > price * 1.02 ? rawOld : null;
      const photos = data?.photos?.g || data?.photos?.m || data?.attributes?.photos?.g || [];
      const imageUrl = Array.isArray(photos) && typeof photos[0] === 'string' ? photos[0] : undefined;
      const brand =
        typeof data?.manufacturer?.name === 'string'
          ? data.manufacturer.name
          : typeof data?.attributes?.manufacturer?.name === 'string'
          ? data.attributes.manufacturer.name
          : undefined;
      if (title && title.length >= 4) {
        return { title, price, referencePrice, imageUrl, brand };
      }
    }

    // Fallback to KaBuM catalog search endpoint by product ID
    const searchUrl = `https://servicespub.prod.api.aws.grupokabum.com.br/catalog/v2/products?query=${encodeURIComponent(productId)}&page_number=1&page_size=4`;
    const searchRes = await fetch(searchUrl, {
      headers,
      signal: AbortSignal.timeout(5000),
    });
    if (searchRes.ok) {
      const payload = (await searchRes.json()) as {data?: Array<Record<string, any>>};
      const item = (payload.data || []).find((it) => String(it?.id) === String(productId)) || payload.data?.[0];
      const attrs = item?.attributes;
      if (attrs) {
        const title = cleanProductTitle(String(attrs.title || ''));
        const price =
          parseNumericPrice(attrs.offer?.price_with_discount) ??
          parseNumericPrice(attrs.price_with_discount) ??
          parseNumericPrice(attrs.price);
        const rawOld = parseNumericPrice(attrs.old_price) ?? parseNumericPrice(attrs.price);
        const referencePrice = rawOld && price && rawOld > price * 1.02 ? rawOld : null;
        const imageUrl = attrs.photos?.g?.[0] || attrs.photos?.m?.[0] || undefined;
        const brand = typeof attrs.manufacturer?.name === 'string' ? attrs.manufacturer.name : undefined;
        if (title && title.length >= 4) {
          return { title, price, referencePrice, imageUrl, brand };
        }
      }
    }
  } catch {
    // Ignore API fallback error
  }
  return null;
}

export async function extractProductMetadataFromAnyUrl(
  rawUrl: string,
): Promise<ExtractedUrlProductMetadata> {
  const trimmed = rawUrl.trim();
  const initialSafe = await assertSafePublicUrl(trimmed);

  // For direct Mercado Livre product URLs, always scrape the clean tracking-free URL (never meli.la with extra redirects)
  let fetchTargetUrl = initialSafe.toString();
  if (isMercadoLivreUrl(fetchTargetUrl) && !isMercadoLivreShortlinkUrl(fetchTargetUrl)) {
    const mlCleanInfo = extractMercadoLivreUrlInfo(fetchTargetUrl);
    if (mlCleanInfo.cleanUrl && !mlCleanInfo.isShortlink) {
      fetchTargetUrl = mlCleanInfo.cleanUrl;
    }
  }

  let finalUrl = fetchTargetUrl;
  let html = '';
  let visitedUrls: string[] = [finalUrl];
  try {
    const fetched = await fetchPublicHtmlWithSafeRedirects(finalUrl);
    finalUrl = fetched.finalUrl;
    html = fetched.html;
    visitedUrls = fetched.visitedUrls;
  } catch {
    // Fallback cleanly to URL slug extraction if store blocks bots or times out
  }

  // Pick the best non-wall URL from visitedUrls for domain & slug analysis
  let bestProductUrlObj = initialSafe;
  try {
    const candidateFinal = new URL(finalUrl);
    if (!isLoginOrVerificationWallUrl(candidateFinal)) {
      bestProductUrlObj = candidateFinal;
    }
  } catch {
    // keep initialSafe
  }
  for (let i = visitedUrls.length - 1; i >= 0; i--) {
    try {
      const candidateObj = new URL(visitedUrls[i]);
      const unwrapped = unwrapEmbeddedDestinationUrl(candidateObj);
      if (unwrapped) {
        const unwrappedObj = new URL(unwrapped);
        if (!isLoginOrVerificationWallUrl(unwrappedObj)) {
          bestProductUrlObj = unwrappedObj;
          finalUrl = bestProductUrlObj.toString();
          break;
        }
      }
      if (!isLoginOrVerificationWallUrl(candidateObj)) {
        bestProductUrlObj = candidateObj;
        break;
      }
    } catch {
      // ignore invalid url
    }
  }
  if (isLoginOrVerificationWallUrl(bestProductUrlObj)) {
    const unwrappedInitial = unwrapEmbeddedDestinationUrl(bestProductUrlObj);
    if (unwrappedInitial) {
      try {
        const recoveredObj = new URL(unwrappedInitial);
        if (!isLoginOrVerificationWallUrl(recoveredObj)) {
          bestProductUrlObj = recoveredObj;
        }
      } catch {
        // ignore
      }
    }
  }
  if (isLoginOrVerificationWallUrl(bestProductUrlObj) && !isLoginOrVerificationWallUrl(initialSafe)) {
    bestProductUrlObj = initialSafe;
  }

  const sourceDomain = bestProductUrlObj.hostname.toLowerCase().replace(/^www\./, '');
  const sourceStoreName = formatStoreNameFromDomain(sourceDomain);

  // Extract descriptive slug across all visited URLs (handles redirects to login/security walls!)
  let slugTitle = '';
  for (const vUrl of [bestProductUrlObj.toString(), ...visitedUrls]) {
    try {
      const candidateSlug = extractTitleFromUrlSlug(new URL(vUrl));
      if (candidateSlug.length > slugTitle.length) {
        slugTitle = candidateSlug;
      }
    } catch {
      // ignore
    }
  }

  let title = '';
  let imageUrl: string | undefined;
  let extractedPrice: number | null = null;
  let referencePrice: number | null = null;
  let installments: string | undefined;
  let couponCode: string | undefined;
  let couponLabel: string | undefined;
  let brand: string | undefined;
  let sku: string | undefined;
  let model: string | undefined;
  let gtin: string | undefined;

  if (html) {
    const isAmazonDomain = sourceDomain.includes('amazon.') || sourceDomain === 'amzn.to';
    const ld = extractProductFromJsonLd(html);
    if (ld.title && ld.title.length >= 4) title = ld.title;
    if (ld.imageUrl) imageUrl = ld.imageUrl;
    if (!isAmazonDomain) {
      if (ld.price !== null && ld.price !== undefined) extractedPrice = ld.price;
      if (ld.referencePrice !== null && ld.referencePrice !== undefined) referencePrice = ld.referencePrice;
    }
    if (ld.brand) brand = ld.brand;
    if (ld.sku) sku = ld.sku;
    if (ld.model) model = ld.model;
    if (ld.gtin) gtin = ld.gtin;

    const domDetails = extractStoreSpecificDomDetails(html, sourceDomain);
    if (!title && domDetails.title) title = domDetails.title;
    if (!imageUrl && domDetails.imageUrl) imageUrl = domDetails.imageUrl;
    if (isAmazonDomain) {
      // Strictly prefer verified One-Time Purchase BuyBox price on Amazon (never fall back to third-party/SNS JSON-LD)
      extractedPrice = domDetails.price ?? null;
      referencePrice = domDetails.referencePrice ?? null;
    } else {
      if (extractedPrice === null && domDetails.price !== null && domDetails.price !== undefined) {
        extractedPrice = domDetails.price;
      }
      if (referencePrice === null && domDetails.referencePrice !== null && domDetails.referencePrice !== undefined) {
        referencePrice = domDetails.referencePrice;
      }
    }
    if (domDetails.installments) {
      const coherent =
        extractedPrice !== null
          ? sanitizeCoherentInstallments(domDetails.installments, extractedPrice)
          : '';
      installments = coherent || undefined;
    }
    if (domDetails.couponCode) {
      couponCode = domDetails.couponCode;
      couponLabel = domDetails.couponLabel;
    }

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

    if (!brand) {
      const metaBrand =
        extractMetaContent(html, 'property', 'product:brand') ||
        extractMetaContent(html, 'property', 'og:brand') ||
        extractMetaContent(html, 'name', 'brand');
      if (metaBrand) brand = metaBrand;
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
      referencePrice = null;
      installments = undefined;
      couponCode = undefined;
      couponLabel = undefined;
    } else {
      if (!imageUrl) {
        const ogImg =
          extractMetaContent(html, 'property', 'og:image') ||
          extractMetaContent(html, 'name', 'twitter:image');
        if (ogImg && /^https?:\/\//i.test(ogImg)) {
          imageUrl = ogImg;
        }
      }

      if (extractedPrice === null && !isAmazonDomain) {
        const metaPrice =
          extractMetaContent(html, 'property', 'product:price:amount') ||
          extractMetaContent(html, 'property', 'og:price:amount') ||
          extractMetaContent(html, 'name', 'twitter:data1');
        extractedPrice = parseNumericPrice(metaPrice);
      }
    }
  }

  // KaBuM! catalog API fallback when Cloudflare blocks HTML or price is missing
  if ((!title || extractedPrice === null) && sourceDomain.includes('kabum.com.br')) {
    const kabumIdMatch = bestProductUrlObj.pathname.match(/\/produto\/(\d+)/i);
    if (kabumIdMatch?.[1]) {
      if (!sku) sku = kabumIdMatch[1];
      const kbData = await fetchKabumProductDetailsById(kabumIdMatch[1]);
      if (kbData) {
        if (!title && kbData.title) title = kbData.title;
        if (extractedPrice === null && kbData.price) extractedPrice = kbData.price;
        if (referencePrice === null && kbData.referencePrice) referencePrice = kbData.referencePrice;
        if (!imageUrl && kbData.imageUrl) imageUrl = kbData.imageUrl;
        if (!brand && kbData.brand) brand = kbData.brand;
      }
    }
  }

  // Amazon ASIN extraction from URL
  if (!sku && sourceDomain.includes('amazon.')) {
    const asinMatch = bestProductUrlObj.pathname.match(/(?:\/dp\/|\/gp\/product\/)(B0[A-Z0-9]{8})/i);
    if (asinMatch?.[1]) {
      sku = asinMatch[1].toUpperCase();
    }
  }

  let priceExtractionLayer: MlPriceExtractionLayer | undefined;
  let priceExtractionDiagnostics: string[] | undefined;

  // Mercado Livre 4-layer extraction on clean product URL (__PRELOADED_STATE__ -> JSON-LD/Meta -> CSS -> ML API)
  const isMercadoLivreDomain =
    sourceDomain.includes('mercadolivre.') ||
    sourceDomain.includes('mercadolibre.') ||
    sourceDomain === 'meli.la';
  if (isMercadoLivreDomain) {
    const mlCleanCandidate = bestProductUrlObj.toString();
    const mlData = await extractMercadoLivrePricingLayered({
      cleanProductUrl: mlCleanCandidate,
      rawOriginalUrl: trimmed,
      prefetchedHtml: html && !isMercadoLivreShortlinkUrl(fetchTargetUrl) ? html : undefined,
    });
    priceExtractionLayer = mlData.priceLayer;
    priceExtractionDiagnostics = mlData.layerDiagnostics;
    if (mlData.price !== null) {
      extractedPrice = mlData.price;
    }
    if (
      mlData.originalPrice !== null &&
      (!extractedPrice || mlData.originalPrice > extractedPrice * 1.01)
    ) {
      referencePrice = mlData.originalPrice;
    }
    if (mlData.installments) {
      installments = mlData.installments;
    }
    if (!title && mlData.title) {
      title = cleanProductTitle(mlData.title);
    }
    if (!imageUrl && mlData.imageUrl) {
      imageUrl = mlData.imageUrl;
    }
    if (!couponCode && mlData.couponCode) {
      couponCode = mlData.couponCode;
      couponLabel = mlData.couponLabel || undefined;
    }
    if (!sku && (mlData.catalogProductId || mlData.itemId)) {
      sku = mlData.catalogProductId || mlData.itemId || undefined;
    }
  }

  // Mercado Livre MLB ID extraction from URL
  if (!sku && (sourceDomain.includes('mercadolivre.') || sourceDomain.includes('mercadolibre.'))) {
    const mlbMatch = bestProductUrlObj.href.match(/\b(MLB-?\d{6,14})\b/i);
    if (mlbMatch?.[1]) {
      sku = mlbMatch[1].toUpperCase().replace('-', '');
    }
  }

  if (!title || title.length < 4) {
    title = slugTitle;
  }

  // Validate that we extracted a real product identity and not a generic store placeholder or bot wall
  const cleanTitle = (title || '').trim();
  const isInvalidPlaceholder =
    !cleanTitle ||
    cleanTitle.length < 5 ||
    BOT_WALL_TITLE_RE.test(cleanTitle) ||
    BOT_WALL_PHRASE_RE.test(cleanTitle) ||
    /^produto\s+de\s+/i.test(cleanTitle);

  const identity = extractProductIdentity(isInvalidPlaceholder ? '' : cleanTitle, {
    brand,
    sku,
    model,
  });

  // Require at least 2 distinctive tokens (or a recognized brand + model code / primary noun)
  const isValidProduct =
    !isInvalidPlaceholder &&
    (identity.distinctiveTokens.length >= 2 ||
      Boolean(identity.brand && (identity.modelCodes.length > 0 || identity.primaryNoun)));

  const finalTitle = isValidProduct ? cleanTitle : '';
  const searchQuery = isValidProduct
    ? buildCompactSearchQuery(finalTitle) || finalTitle.slice(0, 100)
    : '';

  return {
    finalUrl: bestProductUrlObj.toString(),
    sourceDomain,
    sourceStoreName,
    title: finalTitle,
    searchQuery,
    imageUrl,
    extractedPrice,
    referencePrice,
    installments,
    couponCode,
    couponLabel,
    brand: identity.brand || brand,
    sku,
    model: model || identity.modelCodes[0],
    gtin,
    specs: identity.allSpecTokens,
    identity,
    isValidProduct,
    priceExtractionLayer,
    priceExtractionDiagnostics,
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
