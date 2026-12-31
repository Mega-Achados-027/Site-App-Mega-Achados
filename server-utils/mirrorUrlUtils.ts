import type {StoreConfig} from '../src/types.ts';
import {
  getMlSessionCookieForMlHost,
  normalizeAndValidateMlProductUrl,
} from './mlLinkBuilder.ts';
import {stripAccentsLower} from './textJsonUtils.ts';

function isPrivateOrLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !lower ||
    lower === 'localhost' ||
    lower === '0.0.0.0' ||
    lower === '::1' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.localhost')
  ) {
    return true;
  }
  const ipv4Match = lower.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [a, b] = ipv4Match.slice(1).map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (
    lower.includes(':') &&
    (lower === '::1' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe80') ||
      lower.startsWith('::ffff:127.') ||
      lower.startsWith('::ffff:10.') ||
      lower.startsWith('::ffff:192.168.') ||
      lower.startsWith('::ffff:169.254.'))
  ) {
    return true;
  }
  return false;
}

export function parseSafePublicHttpUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    if (isPrivateOrLocalHostname(parsed.hostname)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function normalizeMagazineVoceToMagalu(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'magazinevoce.com.br' || host.endsWith('.magazinevoce.com.br')) {
      const segments = parsed.pathname.split('/').filter(Boolean);
      // magazinevoce.com.br/{affiliateStoreSlug}/produto/... -> magazineluiza.com.br/produto/...
      // Do NOT convert bare competitor storefront root (magazinevoce.com.br/{slug}) into homepage!
      if (segments.length >= 2) {
        return `https://www.magazineluiza.com.br/${segments.slice(1).join('/')}`;
      }
    }
    return rawUrl;
  } catch {
    return rawUrl;
  }
}

export function extractShopeeIdsFromUrl(rawUrl: string): {shopId?: string; itemId: string} | null {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;

  // Support shopee:// deep links (e.g., from af_dp)
  const deepMatch = trimmed.match(/shopee:\/\/(?:product|item)\/(\d+)\/(\d+)/i);
  if (deepMatch) {
    return {shopId: deepMatch[1], itemId: deepMatch[2]};
  }

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (!host.includes('shopee.')) return null;

    const pathLower = parsed.pathname.toLowerCase();
    if (pathLower === '/search' || pathLower.startsWith('/search/') || parsed.searchParams.has('keyword')) {
      return null;
    }

    const opaanlpMatch = parsed.pathname.match(/^\/opaanlp\/(\d+)\/(\d+)(?:\/|$)/i);
    if (opaanlpMatch) {
      return {shopId: opaanlpMatch[1], itemId: opaanlpMatch[2]};
    }

    const productMatch = parsed.pathname.match(
      /^\/(?:universal-link\/)?product\/(\d+)\/(\d+)(?:\/|$)/i,
    );
    if (productMatch) {
      return {shopId: productMatch[1], itemId: productMatch[2]};
    }

    const slugItemMatch = parsed.pathname.match(/-i\.(\d+)\.(\d+)(?:[/?#]|$)/i);
    if (slugItemMatch) {
      return {shopId: slugItemMatch[1], itemId: slugItemMatch[2]};
    }

    const bareItemPathMatch = parsed.pathname.match(/(?:^|\/)i\.(\d+)\.(\d+)(?:[/?#]|$)/i);
    if (bareItemPathMatch) {
      return {shopId: bareItemPathMatch[1], itemId: bareItemPathMatch[2]};
    }

    const qShopId = (parsed.searchParams.get('shopid') || parsed.searchParams.get('shop_id') || '').trim();
    const qItemId = (parsed.searchParams.get('itemid') || parsed.searchParams.get('item_id') || '').trim();
    if (/^\d{4,}$/.test(qShopId) && /^\d{4,}$/.test(qItemId)) {
      return {shopId: qShopId, itemId: qItemId};
    }

    // Fallback: raw regex match anywhere in the full URL (handles encoded/nested redirect paths)
    const rawPairMatch = trimmed.match(/-i\.(\d+)\.(\d+)/i);
    if (rawPairMatch) {
      return {shopId: rawPairMatch[1], itemId: rawPairMatch[2]};
    }

    return null;
  } catch {
    const rawPairMatch = trimmed.match(/-i\.(\d+)\.(\d+)/i);
    if (rawPairMatch) {
      return {shopId: rawPairMatch[1], itemId: rawPairMatch[2]};
    }
    return null;
  }
}

export function canonicalizeShopeeProductUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (
      host === 's.shopee.com.br' ||
      host === 'shp.ee' ||
      host === 'shope.ee' ||
      !host.includes('shopee.')
    ) {
      return rawUrl;
    }
    const cleanHost = host.endsWith('shopee.com.br') ? 'shopee.com.br' : host;
    const opaanlpMatch = parsed.pathname.match(/^\/opaanlp\/(\d+)\/(\d+)(?:\/|$)/i);
    if (opaanlpMatch) {
      return `https://${cleanHost}/product/${opaanlpMatch[1]}/${opaanlpMatch[2]}`;
    }
    const productMatch = parsed.pathname.match(
      /^\/(?:universal-link\/)?product\/(\d+)\/(\d+)(?:\/|$)/i,
    );
    if (productMatch) {
      return `https://${cleanHost}/product/${productMatch[1]}/${productMatch[2]}`;
    }
    const slugItemMatch = parsed.pathname.match(
      /^\/(?:universal-link\/)?([^/]+-i\.\d+\.\d+)(?:\/|$)/i,
    );
    if (slugItemMatch) {
      return `https://${cleanHost}/${slugItemMatch[1]}`;
    }
    const ids = extractShopeeIdsFromUrl(rawUrl);
    if (ids?.shopId && ids.itemId) {
      return `https://${cleanHost}/product/${ids.shopId}/${ids.itemId}`;
    }
    return rawUrl;
  } catch {
    return rawUrl;
  }
}

export function isDirectShopeeProductUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (
      !host.includes('shopee.') ||
      host === 's.shopee.com.br' ||
      host === 'shp.ee' ||
      host === 'shope.ee'
    ) {
      return false;
    }
    const pathLower = parsed.pathname.toLowerCase();
    if (
      pathLower === '/search' ||
      pathLower.startsWith('/search/') ||
      pathLower.startsWith('/coll/') ||
      pathLower.startsWith('/buyer/login') ||
      pathLower.startsWith('/verify/') ||
      pathLower.startsWith('/universal-link') ||
      parsed.searchParams.has('keyword')
    ) {
      return false;
    }
    return (
      /-i\.\d+\.\d+/i.test(parsed.pathname) ||
      /\/product\/\d+\/\d+/i.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

export function isShopeeSearchUrl(rawUrl: string): boolean {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (host.includes('shopee.')) {
      const pathLower = parsed.pathname.toLowerCase();
      if (
        pathLower === '/search' ||
        pathLower.startsWith('/search/') ||
        parsed.searchParams.has('keyword')
      ) {
        return true;
      }
    }
  } catch {
    // Fallback to regex check below
  }
  const lower = trimmed.toLowerCase();
  if (/shopee\.[a-z.]+\/search(?:[/?#]|$)/i.test(lower)) return true;
  if (/shopee\.[a-z.]+%2fsearch(?:%3f|%2f|$)/i.test(lower)) return true;
  return false;
}

export function containsBlockedShopeeSearchUrl(textOrUrl: string | null | undefined): boolean {
  const raw = String(textOrUrl || '').trim();
  if (!raw) return false;
  if (isShopeeSearchUrl(raw)) return true;
  if (/shopee\.[a-z.]+\/search\b/i.test(raw)) return true;
  if (/shopee\.[a-z.]+%2fsearch\b/i.test(raw)) return true;
  if (/shopee\.[a-z.]+\/?\?[^\s]*\bkeyword=/i.test(raw)) return true;
  const urls = raw.match(/https?:\/\/[^\s<>"'\])]+/gi) || [];
  for (const u of urls) {
    if (isShopeeSearchUrl(u.replace(/[.,;!?)]+$/, ''))) return true;
  }
  return false;
}

/**
 * Normalizes Shopee image values returned by Open API or scrapers.
 * Shopee sometimes returns bare image hashes (e.g. "br-11134207-7r98o-...") or
 * protocol-relative URLs ("//cf.shopee.com.br/file/...").
 */
export function normalizeShopeeImageUrl(raw: unknown): string {
  const val = String(raw || '').trim();
  if (!val) return '';
  if (/^https?:\/\//i.test(val)) return val;
  if (val.startsWith('//')) return `https:${val}`;
  // Bare Shopee image hash (no spaces, no protocol, typical prefixes like br-/sg-/cn-/my-/id- or hex hash)
  if (
    !/\s/.test(val) &&
    !val.includes('/') &&
    (/^(?:br|sg|cn|my|id|th|vn|ph|tw)-\d{5,}-[a-z0-9_-]{8,}$/i.test(val) ||
      /^[a-f0-9]{20,40}(?:_tn)?(?:\.[a-z0-9]+)?$/i.test(val) ||
      /^[a-z0-9]{20,48}$/i.test(val))
  ) {
    const cleanHash = val.replace(/_tn$/i, '');
    return `https://down-br.img.susercontent.com/file/${cleanHash}`;
  }
  return '';
}

/**
 * Builds an ordered list of Shopee CDN fallback URLs for resilient image downloads.
 * Handles bare hashes, down-br.img.susercontent.com <-> cf.shopee.com.br fallback,
 * and strips thumbnail/resize suffixes that often cause 403/404.
 */
export function buildShopeeImageFallbackUrls(raw: string): string[] {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return [];
  const normalized = normalizeShopeeImageUrl(trimmed) || trimmed;

  const isShopeeCdn =
    /susercontent\.com|cf\.shopee\.|shopee\.com\.br\/file\//i.test(normalized);
  if (!isShopeeCdn) {
    return [normalized];
  }

  const candidates: string[] = [];
  const add = (u: string) => {
    const clean = u.trim();
    if (clean && !candidates.includes(clean)) candidates.push(clean);
  };

  try {
    const parsed = new URL(normalized);
    const fileMatch = parsed.pathname.match(/\/file\/([^/?#]+)/i);
    if (fileMatch?.[1]) {
      const rawFileId = fileMatch[1];
      const baseFileId = rawFileId
        .replace(/@resize_w\d+[^/?#]*/i, '')
        .replace(/_tn(?=\.[a-z0-9]+$|$)/i, '');

      // Prefer primary full-res BR CDN, then classic cf.shopee.com.br, then ws-br CDN
      add(`https://down-br.img.susercontent.com/file/${baseFileId}`);
      add(`https://cf.shopee.com.br/file/${baseFileId}`);
      add(`https://down-ws-br.img.susercontent.com/file/${baseFileId}`);
      if (baseFileId !== rawFileId) {
        add(`https://down-br.img.susercontent.com/file/${rawFileId}`);
        add(`https://cf.shopee.com.br/file/${rawFileId}`);
      }
      // If fileId ends with .webp or .jpeg, also try without extension (Shopee serves JPEG by hash)
      const noExt = baseFileId.replace(/\.(?:webp|jpe?g|png)$/i, '');
      if (noExt && noExt !== baseFileId) {
        add(`https://down-br.img.susercontent.com/file/${noExt}`);
        add(`https://cf.shopee.com.br/file/${noExt}`);
      }
    }
  } catch {
    // Keep normalized fallback below
  }

  add(normalized);
  return candidates;
}

export function normalizeKnownAffiliatePath(rawUrl: string): string {
  return canonicalizeShopeeProductUrl(normalizeMagazineVoceToMagalu(rawUrl));
}

const BLOCKED_COMPETITOR_OR_SHORTENER_HOSTS = new Set([
  'meli.la', 'amzn.to', 'a.co', 'amzn.eu', 'amzn.asia',
  's.shopee.com.br', 'shp.ee', 'shope.ee', 'mycollection.shop', 'collshp.com',
  'divulgador.magalu.com', 'magalu.lu', 'magazinevoce.com.br',
  'awin1.com', 'tidd.ly', 'lomadee.com', 'redir.lomadee.com',
  'linksynergy.com', 'click.linksynergy.com', 'rakuten.com', 'admitad.com',
  'bit.ly', 'tinyurl.com', 'cutt.ly', 'abre.ai', 'encurtador.com.br',
  'is.gd', 'rb.gy', 'shre.ink', 'rebrand.ly', 'shorturl.at',
  'oferta.vc', 'pelando.com.br', 'promobit.com.br', 'gatry.com',
  'l.wl.co', 'lnkd.in', 't.co', 'ow.ly', 'goo.gl',
]);

export function isBlockedOrUnwrappedCompetitorUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const pathLower = parsed.pathname.toLowerCase();

    if (
      BLOCKED_COMPETITOR_OR_SHORTENER_HOSTS.has(host) ||
      host.endsWith('.magazinevoce.com.br') ||
      host.endsWith('.mycollection.shop') ||
      host.endsWith('.collshp.com')
    ) {
      return true;
    }

    if (host.includes('mercadolivre.') || host.includes('mercadolibre.')) {
      if (
        pathLower.startsWith('/social/') ||
        pathLower === '/social' ||
        pathLower.startsWith('/sec/') ||
        pathLower.startsWith('/gz/account-verification') ||
        pathLower.startsWith('/jms/') ||
        pathLower.startsWith('/login')
      ) {
        return true;
      }
    }

    if (host.includes('amazon.')) {
      if (
        pathLower.startsWith('/shop/') ||
        pathLower === '/shop' ||
        pathLower.startsWith('/live/') ||
        pathLower.startsWith('/hz/wishlist') ||
        pathLower.startsWith('/gp/slredirect') ||
        pathLower.startsWith('/sspa/click') ||
        pathLower.startsWith('/ap/signin') ||
        pathLower.startsWith('/errors/validatecaptcha')
      ) {
        return true;
      }
    }

    if (host.includes('shopee.')) {
      if (
        pathLower === '/search' ||
        pathLower.startsWith('/search/') ||
        parsed.searchParams.has('keyword') ||
        pathLower.startsWith('/coll/') ||
        pathLower.startsWith('/buyer/login') ||
        pathLower.startsWith('/verify/') ||
        pathLower.startsWith('/universal-link') ||
        pathLower.startsWith('/flash_sale') ||
        pathLower.startsWith('/m/') ||
        !isDirectShopeeProductUrl(urlStr)
      ) {
        return true;
      }
    }

    return false;
  } catch {
    return true;
  }
}

function tryExtractMlProductFromRefParam(parsed: URL): string | null {
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (!host.includes('mercadolivre.') && !host.includes('mercadolibre.') && host !== 'meli.la') {
    return null;
  }

  const catalogId = (
    parsed.searchParams.get('catalog_product_id') ||
    parsed.searchParams.get('product_id') ||
    ''
  ).trim();
  if (/^MLB\d{6,14}$/i.test(catalogId)) {
    return `https://www.mercadolivre.com.br/p/${catalogId.toUpperCase()}`;
  }

  const itemId = (parsed.searchParams.get('wid') || parsed.searchParams.get('item_id') || '').trim();
  const itemDigits = itemId.match(/^MLB-?(\d{7,14})$/i)?.[1];
  if (itemDigits) {
    return `https://produto.mercadolivre.com.br/MLB-${itemDigits}`;
  }

  const pdpFilters = parsed.searchParams.get('pdp_filters') || '';
  const pdpItemDigits = pdpFilters.match(/item_id:MLB-?(\d{7,14})/i)?.[1];
  if (pdpItemDigits) {
    return `https://produto.mercadolivre.com.br/MLB-${pdpItemDigits}`;
  }

  const rawRef = (parsed.searchParams.get('ref') || '').trim();
  if (rawRef && rawRef.length >= 6 && rawRef.length <= 2048) {
    const decodedCandidates: string[] = [];
    try {
      decodedCandidates.push(decodeURIComponent(rawRef));
    } catch {
      decodedCandidates.push(rawRef);
    }
    for (const cand of [...decodedCandidates]) {
      try {
        const b64 = cand.replace(/-/g, '+').replace(/_/g, '/');
        const pad = b64.length % 4 === 0 ? b64 : b64 + '='.repeat(4 - (b64.length % 4));
        const buf = Buffer.from(pad, 'base64').toString('utf8');
        if (buf && /[\x20-\x7E]{6,}/.test(buf)) decodedCandidates.push(buf);
      } catch {
        // Not base64
      }
    }

    for (const text of decodedCandidates) {
      const unescaped = text
        .replace(/\\u002[fF]/g, '/')
        .replace(/\\\//g, '/')
        .replace(/\\u0026/g, '&');
      const directUrlMatch = unescaped.match(
        /https?:\/\/(?:www\.|produto\.)?mercadolivre\.com\.br\/[^"'\s<>\\]*(?:\/p\/MLB\d+|\/MLB-?\d+)[^"'\s<>\\]*/i,
      );
      if (directUrlMatch?.[0]) {
        const clean = normalizeAndValidateMlProductUrl(directUrlMatch[0]);
        if (clean) return clean;
      }
      const jsonCatalog = unescaped.match(/"(?:catalog_product_id|product_id)"\s*:\s*"(MLB\d{6,14})"/i);
      if (jsonCatalog?.[1]) {
        return `https://www.mercadolivre.com.br/p/${jsonCatalog[1].toUpperCase()}`;
      }
      const jsonItem = unescaped.match(/"(?:item_id|wid|id)"\s*:\s*"(MLB-?\d{7,14})"/i);
      if (jsonItem?.[1]) {
        return `https://produto.mercadolivre.com.br/MLB-${jsonItem[1].replace(/^MLB-?/i, '')}`;
      }
    }
  }

  return null;
}

const CAPTCHA_OR_SECURITY_WALL_RE =
  /(?:\/captcha\/|web-risk-verification|account-verification|security-check|\/verify\/captcha|\/security\/check|\/errors\/validatecaptcha)/i;

export function isCaptchaOrSecurityWallUrl(rawUrl: string | null | undefined): boolean {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return false;
  if (CAPTCHA_OR_SECURITY_WALL_RE.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    const combined = `${parsed.pathname}${parsed.search}`.toLowerCase();
    return CAPTCHA_OR_SECURITY_WALL_RE.test(combined);
  } catch {
    return false;
  }
}

export function recoverCleanUrlFromCaptchaWall(
  rawUrl: string,
  fallbackOriginalUrl?: string,
): string {
  const trimmed = String(rawUrl || '').trim();
  const fallbackTrimmed = String(fallbackOriginalUrl || '').trim();
  const safeFallback =
    fallbackTrimmed && !isCaptchaOrSecurityWallUrl(fallbackTrimmed) ? fallbackTrimmed : '';

  if (!trimmed) return safeFallback;
  if (!isCaptchaOrSecurityWallUrl(trimmed)) return trimmed;

  try {
    const parsed = new URL(trimmed);
    const recoveryParams = ['go_url', 'go', 'next', 'url', 'redirect', 'redirect_url', 'redir', 'target'];
    for (const key of recoveryParams) {
      const val = parsed.searchParams.get(key);
      if (!val) continue;
      let decoded = val.trim();
      for (let i = 0; i < 3; i++) {
        try {
          const next = decodeURIComponent(decoded).trim();
          if (next === decoded) break;
          decoded = next;
        } catch {
          break;
        }
      }
      if (!decoded) continue;
      let candidate: string | null = null;
      if (/^https?:\/\//i.test(decoded)) {
        candidate = decoded;
      } else if (decoded.startsWith('/') && !decoded.startsWith('//')) {
        try {
          candidate = new URL(decoded, parsed.origin).toString();
        } catch {
          candidate = null;
        }
      }
      if (
        candidate &&
        !isCaptchaOrSecurityWallUrl(candidate) &&
        parseSafePublicHttpUrl(candidate)
      ) {
        return normalizeKnownAffiliatePath(candidate);
      }
    }
  } catch {
    // Fall through to safeFallback
  }

  return safeFallback ? normalizeKnownAffiliatePath(safeFallback) : trimmed;
}

const SLUG_TITLE_LOWERCASE_PT_WORDS = new Set([
  'de', 'da', 'do', 'das', 'dos', 'e', 'em', 'no', 'na', 'nos', 'nas',
  'com', 'sem', 'para', 'por', 'ou', 'a', 'o', 'as', 'os',
]);

const SLUG_NON_PRODUCT_SEGMENTS_RE =
  /^(p|dp|gp|product|produto|produtos|item|items|offer|oferta|ofertas|s|b|c|gz|sec|social|captcha|wall|web-risk-verification|account-verification|security-check|verify|verification|login|signin|buyer|redirect|error|errors|MLB-?\d+|B0[A-Z0-9]{8}|i\.\d+\.\d+)$/i;

export function extractFallbackTitleFromUrlSlug(rawUrl: string): string {
  const cleanUrl = recoverCleanUrlFromCaptchaWall(rawUrl);
  if (!cleanUrl || isCaptchaOrSecurityWallUrl(cleanUrl)) return '';

  let parsed: URL;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    return '';
  }

  const segments = parsed.pathname
    .split('/')
    .map((seg) => {
      try {
        return decodeURIComponent(seg).trim();
      } catch {
        return seg.trim();
      }
    })
    .filter((seg) => {
      if (seg.length < 6) return false;
      if (SLUG_NON_PRODUCT_SEGMENTS_RE.test(seg)) return false;
      const cleaned = seg
        .replace(/\.(html?|php|aspx)$/i, '')
        .replace(/-i\.\d+\.\d+$/i, '')
        .replace(/-?_JM$/i, '')
        .replace(/^MLB-?\d+-/i, '');
      const parts = cleaned.split(/[-_+]+/).filter((w) => w.length >= 2);
      return parts.length >= 2;
    })
    .sort((a, b) => b.length - a.length);

  if (segments.length === 0) return '';

  const rawSlug = segments[0]
    .replace(/\.(html?|php|aspx)$/i, '')
    .replace(/-i\.\d+\.\d+$/i, '')
    .replace(/-?_JM$/i, '')
    .replace(/^MLB-?\d+-/i, '')
    .replace(/\bwi[-_]fi\b/gi, 'Wi-Fi')
    .replace(/\busb[-_]c\b/gi, 'USB-C');

  const words = rawSlug
    .split(/[-_+]+/)
    .map((w) => w.trim())
    .filter((w) => w.length > 0 && !/^(?:MLB\d+|JM)$/i.test(w));

  if (words.length < 2) return '';

  const formatted = words
    .map((word, idx) => {
      if (word === 'Wi-Fi' || word === 'USB-C') return word;
      const lower = word.toLowerCase();
      if (idx > 0 && SLUG_TITLE_LOWERCASE_PT_WORDS.has(lower)) {
        return lower;
      }
      if (/^(?:tv|hd|fhd|uhd|4k|8k|5g|4g|3g|led|oled|qled|rgb|ssd|hdd|ddr\d|usb|hdmi|nfc|gps|pix|bt|pro|max|plus|air|mini)$/i.test(lower)) {
        return lower.length <= 4 ? lower.toUpperCase() : lower[0].toUpperCase() + lower.slice(1);
      }
      if (/^\d+(?:pa|mah|gb|tb|mb|hz|w|v|l|ml|kg|g|cm|mm|pol)$/i.test(lower)) {
        return lower.replace(/^(\d+)(.+)$/, (_, num: string, unit: string) => {
          const u = unit.toLowerCase();
          if (u === 'mah') return `${num}mAh`;
          if (u === 'pa') return `${num}Pa`;
          if (u === 'gb' || u === 'tb' || u === 'mb' || u === 'w' || u === 'v' || u === 'l') {
            return `${num}${u.toUpperCase()}`;
          }
          if (u === 'hz') return `${num}Hz`;
          return `${num}${u}`;
        });
      }
      if (/^[a-z]\d+[a-z0-9]*$/i.test(lower) && lower.length <= 6) {
        return lower.toUpperCase();
      }
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ')
    .replace(/\bWi Fi\b/g, 'Wi-Fi')
    .replace(/\bUsb C\b/g, 'USB-C')
    .replace(/\s+/g, ' ')
    .trim();

  return formatted.slice(0, 140);
}

const REDIRECT_QUERY_PARAMS = [
  'go_url', 'ued', 'url', 'u', 'redirect', 'redirect_url', 'target', 'dest', 'destination',
  'link', 'to', 'next', 'redir', 'murl', 'ulp', 'go', 'origin_link', 'original_link',
  'dl_target_url', 'deep_link_value', 'af_dp', 'af_web_dp', 'share_url', 'fallback_url',
];

function extractEmbeddedRedirectTarget(parsed: URL): string | null {
  const mlFromRef = tryExtractMlProductFromRefParam(parsed);
  if (mlFromRef && mlFromRef !== parsed.toString()) return mlFromRef;

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (host.includes('shopee.')) {
    const directIds = extractShopeeIdsFromUrl(parsed.toString());
    if (directIds?.shopId && directIds.itemId && !isDirectShopeeProductUrl(parsed.toString())) {
      const cleanHost = host.endsWith('shopee.com.br') ? 'shopee.com.br' : 'shopee.com.br';
      return `https://${cleanHost}/product/${directIds.shopId}/${directIds.itemId}`;
    }
  }

  for (const key of REDIRECT_QUERY_PARAMS) {
    const val = parsed.searchParams.get(key);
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
    if (!decoded) continue;

    // Handle shopee:// deep link params (af_dp / deep_link_value)
    if (/^shopee:\/\//i.test(decoded)) {
      const deepIds = extractShopeeIdsFromUrl(decoded);
      if (deepIds?.shopId && deepIds.itemId) {
        return `https://shopee.com.br/product/${deepIds.shopId}/${deepIds.itemId}`;
      }
      const deepShop = decoded.match(/[?&]shopid=(\d+)/i)?.[1];
      const deepItem = decoded.match(/[?&]itemid=(\d+)/i)?.[1];
      if (deepShop && deepItem) {
        return `https://shopee.com.br/product/${deepShop}/${deepItem}`;
      }
    }

    let candidate: string | null = null;
    if (/^https?:\/\//i.test(decoded)) {
      candidate = decoded;
    } else if (decoded.startsWith('/') && !decoded.startsWith('//')) {
      try {
        candidate = new URL(decoded, parsed.origin).toString();
      } catch {
        candidate = null;
      }
    }

    if (candidate && candidate !== parsed.toString() && parseSafePublicHttpUrl(candidate)) {
      const normalized = normalizeKnownAffiliatePath(candidate);
      if (normalized !== parsed.toString()) return normalized;
    }
  }
  return null;
}

const HINT_TITLE_STOPWORDS = new Set([
  'para', 'com', 'sem', 'por', 'que', 'dos', 'das', 'nos', 'nas', 'uma', 'uns', 'umas',
  'mais', 'menos', 'novo', 'nova', 'original', 'oficial', 'oferta', 'promo', 'promocao',
  'desconto', 'cupom', 'frete', 'gratis', 'link', 'produto', 'mercado', 'livre', 'amazon',
  'shopee', 'magalu', 'esperando', 'chegar', 'aproveite', 'corre',
]);

function tokenizeHintTitle(text?: string): string[] {
  if (!text) return [];
  const norm = stripAccentsLower(text).replace(/[^a-z0-9\s]/g, ' ');
  return Array.from(
    new Set(norm.split(/\s+/).filter((t) => t.length >= 2 && !HINT_TITLE_STOPWORDS.has(t))),
  );
}

function extractDirectMlProductFromSocialHtmlForMirror(
  html: string,
  sourceUrl: string,
  hintTitle?: string,
): string | null {
  const unescaped = html
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\\//g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/&amp;/g, '&');

  type MlHtmlCandidate = {url: string; id: string; context: string; firstIndex: number};
  const candidatesById = new Map<string, MlHtmlCandidate>();

  const registerCandidate = (rawUrl: string, matchIndex: number) => {
    const cleaned = normalizeAndValidateMlProductUrl(rawUrl);
    if (!cleaned) return;
    try {
      const u = new URL(cleaned);
      u.search = '';
      u.hash = '';
      const canonical = u.toString();
      const idMatch = canonical.match(/(?:\/p\/|\/)(MLB-?\d{6,14})/i);
      if (!idMatch?.[1]) return;
      const id = idMatch[1].replace(/-/g, '').toUpperCase();
      if (candidatesById.has(id)) return;
      candidatesById.set(id, {
        url: canonical,
        id,
        context: unescaped.slice(Math.max(0, matchIndex - 380), Math.min(unescaped.length, matchIndex + rawUrl.length + 380)),
        firstIndex: matchIndex,
      });
    } catch {
      // Ignore malformed candidate
    }
  };

  const urlRegex =
    /https?:\/\/(?:www\.|produto\.)?mercadolivre\.com\.br\/[^"'\s<>\\]*(?:\/p\/MLB\d{6,14}|\/MLB-?\d{7,14})[^"'\s<>\\]*/gi;
  let m: RegExpExecArray | null;
  while ((m = urlRegex.exec(unescaped)) !== null) {
    registerCandidate(m[0], m.index);
    if (candidatesById.size >= 40) break;
  }

  if (candidatesById.size < 20) {
    const catRegex = /"catalog_product_id"\s*:\s*"(MLB\d{6,14})"/gi;
    while ((m = catRegex.exec(unescaped)) !== null) {
      registerCandidate(`https://www.mercadolivre.com.br/p/${m[1].toUpperCase()}`, m.index);
      if (candidatesById.size >= 40) break;
    }
  }

  const candidates = Array.from(candidatesById.values());
  if (candidates.length === 0) return null;

  let isSecOrRefUrl = false;
  try {
    const parsedSource = new URL(sourceUrl);
    const pLower = parsedSource.pathname.toLowerCase();
    isSecOrRefUrl =
      parsedSource.hostname.toLowerCase() === 'meli.la' ||
      pLower.startsWith('/sec/') ||
      parsedSource.searchParams.has('ref');
  } catch {
    isSecOrRefUrl = false;
  }

  const hintTokens = tokenizeHintTitle(hintTitle);
  const scoreCandidate = (cand: MlHtmlCandidate): {hits: number; ratio: number} => {
    if (hintTokens.length === 0) return {hits: 0, ratio: 0};
    const haystack = stripAccentsLower(`${cand.url} ${cand.context}`).replace(/[^a-z0-9]+/g, ' ');
    let hits = 0;
    for (const tok of hintTokens) {
      if (haystack.includes(tok)) hits++;
    }
    return {hits, ratio: hits / hintTokens.length};
  };

  if (candidates.length === 1) {
    if (isSecOrRefUrl) return candidates[0].url;
    if (hintTokens.length > 0 && scoreCandidate(candidates[0]).hits >= 1) return candidates[0].url;
    return null;
  }

  // Multiple product cards on a /social/<user> page: require strong hintTitle match
  if (hintTokens.length === 0) return null;

  const scored = candidates
    .map((cand) => ({cand, ...scoreCandidate(cand)}))
    .sort((a, b) => b.hits - a.hits || b.ratio - a.ratio || a.cand.firstIndex - b.cand.firstIndex);

  const [best, second] = scored;
  const minHitsRequired = Math.min(2, hintTokens.length);
  if (
    best &&
    best.hits >= minHitsRequired &&
    best.ratio >= 0.4 &&
    (!second || best.hits > second.hits || best.ratio >= 0.65)
  ) {
    return best.cand.url;
  }

  return null;
}

const COMPETITOR_PARAMS_TO_STRIP = [
  'tag', 'ascsubtag', 'asc_contentid', 'asc_campaign', 'asc_refurl', 'linkCode', 'linkId',
  'camp', 'creative', 'creativeASIN', 'ref', 'ref_', 'qid', 'sr', 'sprefix', 'crid', 'spLa',
  'dib', 'dib_tag', 'social_share', 'starsLeft', 'skipTwisterOG', 'forceInApp', 'c_id', 'c_uid',
  'polycard_client', 'tracking_id', 'deal_print_id', 'promotion_type', 'is_advertising',
  'ad_domain', 'ad_position', 'ad_click_id', 'af_siteid', 'af_sub_siteid', 'af_click_lookback',
  'gads_t_sig', 'uls_trackid', 'sp_atk', 'xptdk', 'mmp_pid', 'aff_short_key', 'smtt', 'evcode',
  'publish_id', 'deep_and_web', 'exp_group', 'origin_link', 'is_from_login', 'redir',
  '__mobile__', 'sub_id', 'sub_id1', 'sub_id2', 'sub_id3', 'partner_id', 'seller_id',
  'awc', 'awinmid', 'awinaffid', 'gclid', 'fbclid', 'smid',
];

const TRACKING_PARAM_PREFIXES = ['matt_', 'pf_rd_', 'pd_rd_', 'utm_', 'asc_', 'reco_'];

export function stripCompetitorAffiliateParams(rawUrl: string, store: StoreConfig): string {
  const normalized = normalizeKnownAffiliatePath(rawUrl);
  try {
    const parsed = new URL(normalized);
    const host = parsed.hostname.toLowerCase();

    if (host.includes('amazon.')) {
      const asinMatch = parsed.pathname.match(
        /\/(?:dp|gp\/product|gp\/aw\/d|product|exec\/obidos\/ASIN)\/([A-Z0-9]{10})(?:[/?#]|$)/i,
      );
      if (asinMatch?.[1]) {
        const canonicalHost = host.includes('amazon.com.br') ? 'www.amazon.com.br' : parsed.hostname;
        return `https://${canonicalHost}/dp/${asinMatch[1].toUpperCase()}`;
      }
      parsed.pathname = parsed.pathname.replace(/\/ref=[^/]+/gi, '') || '/';
    }

    if (host.includes('shopee.')) {
      const shopeeCanonical = canonicalizeShopeeProductUrl(parsed.toString());
      if (shopeeCanonical !== parsed.toString()) return shopeeCanonical;
      if (/-i\.\d+\.\d+/i.test(parsed.pathname) || /\/product\/\d+\/\d+/i.test(parsed.pathname)) {
        parsed.search = '';
        parsed.hash = '';
        return parsed.toString();
      }
    }

    if (host.includes('mercadolivre.') || host.includes('mercadolibre.')) {
      if (/\/p\/MLB\d+/i.test(parsed.pathname) || /\/MLB-?\d+/i.test(parsed.pathname)) {
        parsed.search = '';
        parsed.hash = '';
        return parsed.toString();
      }
    }

    for (const p of COMPETITOR_PARAMS_TO_STRIP) {
      parsed.searchParams.delete(p);
    }
    for (const key of Array.from(parsed.searchParams.keys())) {
      const k = key.toLowerCase();
      if (TRACKING_PARAM_PREFIXES.some((prefix) => k.startsWith(prefix))) {
        parsed.searchParams.delete(key);
      }
    }
    if (store.affiliateParam) {
      parsed.searchParams.delete(store.affiliateParam);
    }
    if (host.includes('mercadolivre.') || host.includes('mercadolibre.')) {
      parsed.hash = '';
    }
    return parsed.toString();
  } catch {
    return normalized;
  }
}

export async function unwrapPromoShortlinkUrl(rawUrl: string, hintTitle?: string): Promise<string> {
  const initialRecovered = recoverCleanUrlFromCaptchaWall(rawUrl);
  const initialParsed = parseSafePublicHttpUrl(initialRecovered);
  if (!initialParsed) return initialRecovered;

  const embedded = extractEmbeddedRedirectTarget(initialParsed);
  let currentUrl = normalizeKnownAffiliatePath(embedded || initialParsed.toString());
  let lastCleanUrl = !isCaptchaOrSecurityWallUrl(currentUrl)
    ? currentUrl
    : initialParsed.toString();
  const signal = AbortSignal.timeout(12_000);

  try {
    for (let hop = 0; hop < 12; hop++) {
      if (isCaptchaOrSecurityWallUrl(currentUrl)) {
        const recovered = recoverCleanUrlFromCaptchaWall(currentUrl, lastCleanUrl);
        if (isCaptchaOrSecurityWallUrl(recovered) || recovered === lastCleanUrl) {
          return normalizeKnownAffiliatePath(lastCleanUrl);
        }
        currentUrl = normalizeKnownAffiliatePath(recovered);
      }

      const parsed = parseSafePublicHttpUrl(currentUrl);
      if (!parsed) break;
      lastCleanUrl = currentUrl;

      const innerEmbedded = extractEmbeddedRedirectTarget(parsed);
      if (innerEmbedded && innerEmbedded !== currentUrl && !isCaptchaOrSecurityWallUrl(innerEmbedded)) {
        currentUrl = normalizeKnownAffiliatePath(innerEmbedded);
        lastCleanUrl = currentUrl;
        continue;
      }

      const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
      const pathLower = parsed.pathname.toLowerCase();
      const isDirectAmazon =
        host.includes('amazon.') &&
        /\/(?:dp|gp\/product|gp\/aw\/d|exec\/obidos\/ASIN)\/[A-Z0-9]{10}/i.test(parsed.pathname);
      const isDirectMl =
        (host === 'mercadolivre.com.br' || host === 'produto.mercadolivre.com.br') &&
        !pathLower.startsWith('/social/') &&
        (/\/p\/MLB\d+/i.test(parsed.pathname) || /\/MLB-?\d+/i.test(parsed.pathname));
      const isDirectKabum = host.includes('kabum.com.br') && /\/produto\/\d+/i.test(parsed.pathname);
      const isDirectMagalu =
        host.includes('magazineluiza.com.br') && /\/p\/[a-z0-9]+/i.test(parsed.pathname);
      const isDirectShopee = isDirectShopeeProductUrl(currentUrl);
      if (isDirectAmazon || isDirectMl || isDirectKabum || isDirectMagalu || isDirectShopee) {
        return normalizeKnownAffiliatePath(currentUrl);
      }

      const headers: Record<string, string> = {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'pt-BR,pt;q=0.9',
      };

      const mlAuth = getMlSessionCookieForMlHost(parsed.hostname);
      if (mlAuth) {
        headers.Cookie = mlAuth.cookie;
        headers['User-Agent'] = mlAuth.userAgent;
      }

      const resp = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers,
      });

      const location = resp.headers.get('location');
      if (location && resp.status >= 300 && resp.status < 400) {
        const nextUrl = location.startsWith('http')
          ? location
          : new URL(location, currentUrl).toString();
        if (!parseSafePublicHttpUrl(nextUrl)) break;
        if (isCaptchaOrSecurityWallUrl(nextUrl)) {
          const recovered = recoverCleanUrlFromCaptchaWall(nextUrl, lastCleanUrl);
          if (!isCaptchaOrSecurityWallUrl(recovered) && recovered !== currentUrl) {
            currentUrl = normalizeKnownAffiliatePath(recovered);
            lastCleanUrl = currentUrl;
            continue;
          }
          return normalizeKnownAffiliatePath(lastCleanUrl);
        }
        currentUrl = normalizeKnownAffiliatePath(nextUrl);
        lastCleanUrl = currentUrl;
        continue;
      }

      const contentType = (resp.headers.get('content-type') || '').toLowerCase();
      if (resp.ok && contentType.includes('text/html')) {
        const isMlSocialOrSec =
          (host.includes('mercadolivre.') || host === 'meli.la') &&
          (pathLower.startsWith('/social/') || pathLower.startsWith('/sec/') || host === 'meli.la');
        const html = (await resp.text()).slice(0, isMlSocialOrSec ? 500_000 : 160_000);

        const metaRefresh = html.match(
          /<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["'][^"']*url=([^"'\s>]+)/i,
        );
        const jsRedirect = html.match(
          /(?:window\.location(?:\.href|\.replace)?|location\.replace)\s*(?:=|\()\s*["'](https?:\/\/[^"']+)["']/i,
        );
        const mlEmbeddedProduct =
          host.includes('mercadolivre.') || host === 'meli.la'
            ? extractDirectMlProductFromSocialHtmlForMirror(html, currentUrl, hintTitle)
            : null;

        let shopeeEmbeddedProduct: string | null = null;
        let shopeeChainedShortlink: string | null = null;
        if (
          !mlEmbeddedProduct &&
          (host.includes('shopee.') ||
            host === 'shp.ee' ||
            host === 'shope.ee' ||
            host.includes('mycollection.shop') ||
            host.includes('collshp.com') ||
            BLOCKED_COMPETITOR_OR_SHORTENER_HOSTS.has(host))
        ) {
          const unescapedHtml = html
            .replace(/\\u002[fF]/g, '/')
            .replace(/\\\//g, '/')
            .replace(/\\u0026/g, '&')
            .replace(/&amp;/g, '&');
          const shopeeMatch = unescapedHtml.match(
            /https?:\/\/(?:www\.)?shopee\.com\.br\/(?:(?:universal-link\/)?(?:product\/\d+\/\d+|[^"'\s<>\\]+-i\.\d+\.\d+)|opaanlp\/\d+\/\d+)/i,
          );
          if (shopeeMatch?.[0]) {
            shopeeEmbeddedProduct = canonicalizeShopeeProductUrl(shopeeMatch[0]);
          } else {
            // Try extracting shopid + itemid pair from Shopee JSON/inline state
            const pairA = unescapedHtml.match(
              /"(?:shopid|shop_id)"\s*:\s*"?(\d{4,})"?[^}]{0,220}"(?:itemid|item_id)"\s*:\s*"?(\d{4,})"?/i,
            );
            const pairB = pairA
              ? null
              : unescapedHtml.match(
                  /"(?:itemid|item_id)"\s*:\s*"?(\d{4,})"?[^}]{0,220}"(?:shopid|shop_id)"\s*:\s*"?(\d{4,})"?/i,
                );
            if (pairA?.[1] && pairA?.[2]) {
              shopeeEmbeddedProduct = `https://shopee.com.br/product/${pairA[1]}/${pairA[2]}`;
            } else if (pairB?.[1] && pairB?.[2]) {
              shopeeEmbeddedProduct = `https://shopee.com.br/product/${pairB[2]}/${pairB[1]}`;
            } else if (!host.includes('shopee.')) {
              const nestedShort = unescapedHtml.match(
                /https?:\/\/(?:s\.shopee\.com\.br|shp\.ee|shope\.ee)\/[A-Za-z0-9_-]+/i,
              );
              if (nestedShort?.[0] && nestedShort[0] !== currentUrl) {
                shopeeChainedShortlink = nestedShort[0];
              }
            }
          }
        }

        let amazonEmbeddedProduct: string | null = null;
        if (!mlEmbeddedProduct && (host.includes('amazon.') || host === 'amzn.to' || host === 'a.co')) {
          const amzMatch = html.match(
            /https?:\/\/(?:www\.|m\.)?amazon\.com(?:\.br)?\/(?:[^"'\s<>\\]*\/)?(?:dp|gp\/product)\/[A-Z0-9]{10}/i,
          );
          if (amzMatch?.[0]) amazonEmbeddedProduct = amzMatch[0];
        }

        const canonicalTag =
          html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["'](https?:\/\/[^"']+)["']/i) ||
          html.match(/<meta[^>]+property=["']og:url["'][^>]+content=["'](https?:\/\/[^"']+)["']/i);
        const rawCanonical = canonicalTag?.[1]?.replace(/&amp;/g, '&').trim() || '';
        const safeCanonical =
          rawCanonical && !isBlockedOrUnwrappedCompetitorUrl(rawCanonical) ? rawCanonical : '';

        const nextCandidate = (
          metaRefresh?.[1] ||
          jsRedirect?.[1] ||
          mlEmbeddedProduct ||
          shopeeEmbeddedProduct ||
          amazonEmbeddedProduct ||
          safeCanonical ||
          shopeeChainedShortlink ||
          ''
        )
          .replace(/&amp;/g, '&')
          .trim();

        if (
          nextCandidate &&
          nextCandidate !== currentUrl &&
          !isCaptchaOrSecurityWallUrl(nextCandidate) &&
          parseSafePublicHttpUrl(nextCandidate)
        ) {
          currentUrl = normalizeKnownAffiliatePath(nextCandidate);
          lastCleanUrl = currentUrl;
          if (
            mlEmbeddedProduct ||
            shopeeEmbeddedProduct ||
            amazonEmbeddedProduct ||
            nextCandidate === safeCanonical
          ) {
            return currentUrl;
          }
          continue;
        }
      }

      break;
    }
  } catch {
    // Return best URL resolved so far
  }

  return normalizeKnownAffiliatePath(
    recoverCleanUrlFromCaptchaWall(currentUrl, lastCleanUrl),
  );
}

const COMPETITOR_SOCIAL_HOSTS = new Set([
  'chat.whatsapp.com', 't.me', 'telegram.me', 'instagram.com', 'tiktok.com',
  'linktr.ee', 'bio.link', 'beacons.ai', 'youtube.com', 'youtu.be', 'x.com', 'twitter.com',
]);

export function isCompetitorInviteOrChannelUrl(urlStr: string, ownWhatsappPhone?: string): boolean {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (COMPETITOR_SOCIAL_HOSTS.has(host)) return true;
    if (host === 'whatsapp.com' && parsed.pathname.toLowerCase().startsWith('/channel/')) return true;
    if (host === 'wa.me') {
      const ownDigits = String(ownWhatsappPhone || '').replace(/\D/g, '');
      const linkDigits = parsed.pathname.replace(/\D/g, '');
      if (!ownDigits || !linkDigits || !linkDigits.endsWith(ownDigits.slice(-8))) return true;
    }
    return false;
  } catch {
    return false;
  }
}

const GENERIC_SOURCE_NAME_WORDS = new Set([
  'grupo', 'canal', 'ofertas', 'oferta', 'promocoes', 'promocao', 'promos', 'promo',
  'descontos', 'desconto', 'achados', 'achadinhos', 'cupons', 'cupom', 'brasil',
  'oficial', 'vip', 'gratis', 'melhores', 'diarias', 'loja', 'lojas', 'mega',
  'tech', 'gamer', 'para', 'com',
]);

export function stripCompetitorBrandingLines(text: string, sourceName?: string): string {
  const sourceKeywords = sourceName
    ? stripAccentsLower(sourceName)
        .replace(/[^a-z0-9\s]+/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 4 && !GENERIC_SOURCE_NAME_WORDS.has(w))
    : [];

  const isProtectedOfferLine = (line: string): boolean => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    if (/https?:\/\//i.test(trimmed)) return true;
    return /\b(?:r\$|de:\s*~?\d|por:\s*\*?\d|cupom|c[óo]digo)\b/i.test(trimmed);
  };

  const isCompetitorPropagandaLine = (line: string): boolean => {
    const trimmed = line.trim();
    if (!trimmed || isProtectedOfferLine(trimmed)) return false;

    const norm = stripAccentsLower(trimmed);

    if (sourceKeywords.length > 0 && !norm.includes('mega achados') && !norm.includes('027')) {
      for (const kw of sourceKeywords) {
        if (new RegExp(`\\b${kw}\\b`, 'i').test(norm)) return true;
      }
    }

    if (/(?:^|\s)@[a-z0-9._]{3,30}\b/i.test(trimmed)) return true;

    if (
      /\b(so\s+traz\s+promo|trazendo\s+promo|traz\s+as\s+melhores|so\s+aqui\s+no|siga\s+(?:o|a|nosso|nossa|a\s+gente)|segue\s+(?:o|a|la|nosso)|entre\s+(?:no|na|em)\s+(?:nosso|nossa|grupo|canal)|acesse\s+(?:nosso|o)\s+(?:grupo|canal|site)|participe\s+(?:do|da)\s+(?:grupo|canal)|link\s+na\s+bio|mais\s+(?:ofertas|promos|promocoes)\s+(?:no|na|em)|compartilhe\s+(?:nosso|o)\s+(?:grupo|canal)|convide\s+seus\s+amigos|creditos?:|postado\s+por|enviado\s+por|achados\s+do\s+|promos?\s+do\s+|ofertas\s+do\s+|canal\s+do\s+|grupo\s+do\s+|garimpo\s+do\s+|o\s+branquinho)\b/i.test(
        norm,
      )
    ) {
      return true;
    }

    if (
      /^(?:👉|👇|📲|🔥|🚨|💬|📢|⚡|✅)?\s*(?:entre|acesse|participe|link|nosso\s+grupo|nosso\s+canal|grupo\s+vip|canal\s+vip|grupo\s+de\s+promos?|canal\s+de\s+promos?|instagram|telegram|tiktok|youtube)\b[^a-z0-9]*$/i.test(
        norm,
      ) ||
      /^(?:👉|👇|📲|🔥|🚨|⚡)?\s*(?:entre|acesse|participe|link)\s+(?:no|do|nosso)\s+(?:grupo|canal)\b/i.test(
        norm,
      )
    ) {
      return true;
    }

    return false;
  };

  const lines = text.split('\n').filter((line) => !isCompetitorPropagandaLine(line));

  const firstNonEmptyIdx = lines.findIndex((l) => l.trim().length > 0);
  if (firstNonEmptyIdx !== -1) {
    const firstLine = lines[firstNonEmptyIdx].trim();
    const remainingNonEmpty = lines.slice(firstNonEmptyIdx + 1).filter((l) => l.trim().length > 0);
    if (remainingNonEmpty.length >= 2 && !isProtectedOfferLine(firstLine)) {
      const normFirst = stripAccentsLower(firstLine);
      const lettersOnly = firstLine.replace(/[^a-zA-ZÀ-ÿ]/g, '');
      const upperRatio =
        lettersOnly.length >= 8
          ? firstLine.replace(/[^A-ZÀ-Ý]/g, '').length / lettersOnly.length
          : 0;
      const looksLikeCompetitorHypeIntro =
        /\b(promo\s+boa|so\s+traz|corre|olha\s+isso|olha\s+o\s+que|chegou\s+promo|bom\s+dia|boa\s+tarde|boa\s+noite|galera|pessoal|meu\s+povo|familia|aproveita\s+que|correee|bugou\s+tudo)\b/i.test(
          normFirst,
        ) &&
        !/\b(gb|tb|ram|ssd|hz|w|v|pol|cm|mm|kg|ml|ddr\d|am\d|rtx|gtx|ryzen|intel|core|iphone|samsung|xiaomi|lg|sony|jbl|philips|mondial|arno|electrolux|brastemp|consul|placa|monitor|notebook|celular|tv|fone|teclado|mouse|cadeira|mesa|tenis|air\s*fryer)\b/i.test(
          normFirst,
        );
      if (
        looksLikeCompetitorHypeIntro ||
        (upperRatio >= 0.85 &&
          firstLine.length <= 65 &&
          /\b(promo|oferta|corre|chama|avisa|traz)\b/i.test(normFirst))
      ) {
        lines.splice(firstNonEmptyIdx, 1);
      }
    }
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function extractHintTitleFromPromoMessage(rawText: string): string {
  const candidateLines = rawText
    .split('\n')
    .map((line) => line.replace(/https?:\/\/\S+/gi, '').replace(/[*_~`]/g, '').trim())
    .filter((line) => {
      if (line.length < 4) return false;
      if (/^(?:de|por)\s*:?\s*r\$/i.test(line)) return false;
      if (/^r\$\s*\d/i.test(line)) return false;
      if (
        /\b(?:cupom|c[óo]digo|link\s+do\s+produto|no\s+mercado\s+livre|na\s+amazon|na\s+shopee|clique\s+aqui|compre\s+aqui)\b/i.test(
          line,
        )
      ) {
        return false;
      }
      return /[a-zA-ZÀ-ÿ]{3,}/.test(line);
    });
  return candidateLines.slice(0, 2).join(' ').slice(0, 180);
}

const OFFER_URL_RE = /https?:\/\/[^\s<>"'\])]+/gi;
const OFFER_PRICE_LINE_RE =
  /(?:^|\s)(?:valor\s*:|por\s*:|de\s*r\$|apenas\s*r\$|💵|💰|🏷️)\s*r?\$?\s*\d|r\$\s*\d+[.,]\d{2}/i;
const OFFER_FOOTER_SEPARATOR_RE =
  /^(?:⚡|🔥|🚨|📢|👉|👇|📲|✅)?\s*(?:grupo\s+de\s+promos?|canal\s+de\s+promos?|mega\s*achados\s*027|━{4,}|─{4,}|-{5,})/i;
const OFFER_START_MARKER_RE = /^(?:💥|🔥|🚨|⚡|🛒|🎁|🏷️|✅)\s*[A-Za-zÀ-ÿ0-9]/;

function extractDistinctStoreProductUrls(text: string): string[] {
  const matches = text.match(OFFER_URL_RE) || [];
  const seen = new Set<string>();
  const productUrls: string[] = [];
  for (const m of matches) {
    const clean = m.replace(/[.,;!?)]+$/, '');
    if (!clean || seen.has(clean)) continue;
    // Ignore own site footer and generic invite links when counting distinct product offers
    if (
      /megaachados027\.onrender\.com|chat\.whatsapp\.com|whatsapp\.com\/channel|t\.me\/|instagram\.com/i.test(
        clean,
      )
    ) {
      continue;
    }
    seen.add(clean);
    productUrls.push(clean);
  }
  return productUrls;
}

/**
 * Splits a multi-offer digest/concatenated message (e.g. 2-3 offers separated by repeated footers
 * like "⚡ GRUPO de PROMOS!" or repeated "💥 Product ... URL" blocks) into strictly isolated
 * single-offer text blocks so each offer is processed, validated, and dispatched individually.
 */
export function splitMultiOfferPromoMessage(rawText: string): {
  blocks: string[];
  wasSplit: boolean;
} {
  const normalized = String(rawText || '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return {blocks: [], wasSplit: false};

  const productUrls = extractDistinctStoreProductUrls(normalized);
  if (productUrls.length <= 1) {
    return {blocks: [normalized], wasSplit: false};
  }

  const lines = normalized.split('\n');
  const blocks: string[] = [];
  let currentLines: string[] = [];
  let currentHasUrl = false;
  let currentHasPrice = false;

  const flushCurrent = () => {
    const joined = currentLines.join('\n').trim();
    if (joined) blocks.push(joined);
    currentLines = [];
    currentHasUrl = false;
    currentHasPrice = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const lineUrls = extractDistinctStoreProductUrls(trimmed);
    const lineHasPrice = OFFER_PRICE_LINE_RE.test(trimmed);

    // Explicit repeated footer separator right after a completed offer block
    if (currentHasUrl && OFFER_FOOTER_SEPARATOR_RE.test(trimmed)) {
      flushCurrent();
      continue;
    }

    // New offer title marker (e.g. "💥PHILIPS..." / "💥 Machenike...") after an offer already had a URL
    if (
      currentHasUrl &&
      trimmed.length >= 8 &&
      lineUrls.length === 0 &&
      (OFFER_START_MARKER_RE.test(trimmed) || (currentHasPrice && !trimmed.startsWith('http')))
    ) {
      // Only start a new block if remaining text contains another product URL
      const remainingText = lines.slice(i).join('\n');
      if (extractDistinctStoreProductUrls(remainingText).length >= 1) {
        flushCurrent();
      }
    }

    // If a second distinct product URL appears after the first offer already had price + URL
    if (currentHasUrl && currentHasPrice && lineUrls.length > 0 && currentLines.length >= 2) {
      flushCurrent();
    }

    currentLines.push(line);
    if (lineUrls.length > 0) currentHasUrl = true;
    if (lineHasPrice) currentHasPrice = true;
  }

  flushCurrent();

  const validBlocks = blocks.filter((b) => extractDistinctStoreProductUrls(b).length > 0);
  if (validBlocks.length >= 2) {
    return {blocks: validBlocks, wasSplit: true};
  }

  return {blocks: [normalized], wasSplit: false};
}

/**
 * Pre-send safety check verifying that a mirrored message contains at most 1 product offer
 * and no duplicated footers or stacked promo blocks.
 */
export function validateSingleOfferMirroredMessage(message: string): {
  valid: boolean;
  reason?: string;
} {
  const clean = String(message || '').trim();
  if (!clean) {
    return {valid: false, reason: 'Mensagem espelhada vazia.'};
  }

  if (containsBlockedShopeeSearchUrl(clean)) {
    return {
      valid: false,
      reason:
        'Bloqueado pelo guard Shopee: mensagem contém link de pesquisa (/search?keyword=...) em vez de link direto do produto.',
    };
  }

  const footerMatches = clean.match(/megaachados027\.onrender\.com/gi) || [];
  if (footerMatches.length > 1) {
    return {
      valid: false,
      reason: `Rodapé duplicado detectado (${footerMatches.length} ocorrências) — bloqueado para evitar encavalamento.`,
    };
  }

  const grupoPromosMatches = clean.match(/grupo\s+de\s+promos/gi) || [];
  if (grupoPromosMatches.length >= 2) {
    return {
      valid: false,
      reason: 'Múltiplos blocos de promoção concatenados detectados antes do envio.',
    };
  }

  const distinctProductUrls = extractDistinctStoreProductUrls(clean);
  if (distinctProductUrls.length > 2) {
    return {
      valid: false,
      reason: `Mais de 1 oferta detectada na mesma legenda (${distinctProductUrls.length} links de produto distintos).`,
    };
  }

  if (distinctProductUrls.length === 2) {
    // Allow 2 URLs only if they belong to the same offer (no multiple price blocks / repeated offer headers)
    const priceBlockLines = clean
      .split('\n')
      .filter((line) => /(?:valor\s*:|por\s*:|💵|💰)/i.test(line.trim()));
    if (priceBlockLines.length >= 2) {
      return {
        valid: false,
        reason: 'Duas ofertas distintas detectadas na mesma legenda (2 preços + 2 links).',
      };
    }
  }

  return {valid: true};
}
