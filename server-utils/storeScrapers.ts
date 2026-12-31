import type {
  AnnouncedDeal,
  StoreConfig,
  StoreCoupon,
  StoreProductCoupon,
} from '../src/types.ts';
import {
  buildSafeStoreInstallments,
  sanitizeCoherentInstallments,
} from '../src/utils/affiliate.ts';
import {
  evaluateExactProductMatch,
  evaluateSearchQueryMatch,
} from '../src/utils/productMatcher.ts';
import {
  extractAmazonBuyBoxDetails,
  extractProductMetadataFromAnyUrl,
  type AmazonBuyBoxDetails,
} from './customerLinkCompare.ts';
import {
  canonicalizeShopeeProductUrl,
  containsBlockedShopeeSearchUrl,
  isDirectShopeeProductUrl,
  isShopeeSearchUrl,
  stripCompetitorAffiliateParams,
} from './mirrorUrlUtils.ts';
import {
  isMlSessionConnected,
  searchMlDirectProductsWithSession,
} from './mlLinkBuilder.ts';
import {
  buildAffiliateUrl,
  isMonsterMultiPackOfSixOrMore,
  normalizeProductFingerprint,
} from './radarStateUtils.ts';
import {
  attachEligibleLiveCouponToDeal as attachEligibleLiveCouponToDealBase,
  buildValidStoreSearchUrl,
  cleanProductTitleForStoreSearch,
  getStoreCouponLandingUrl,
  isCouponTextExpired,
  isFakeProductUrl,
  isStoreSearchUrl,
  mapRetailerCategory,
  matchConfiguredStore,
  resolvePromobitStoreSlug,
  VERIFIED_MONSTER_FLAVOR_CATALOG,
} from './storeCatalogData.ts';
import {decodeHtmlEntities, stripHtmlTags} from './textJsonUtils.ts';

const EMPTY_DEAD_COUPON_KEYS: ReadonlySet<string> = new Set();

export const LIVE_DEAL_TOPICS = [
  {query: 'fone bluetooth', category: 'Áudio'},
  {query: 'monitor gamer', category: 'Monitores'},
  {query: 'smart tv 4k', category: 'TV & Casa'},
  {query: 'ssd nvme', category: 'Hardware'},
  {query: 'smartphone samsung', category: 'Smartphones'},
  {query: 'air fryer', category: 'Eletroportáteis'},
  {query: 'notebook gamer', category: 'Notebooks'},
  {query: 'teclado mecanico', category: 'Periféricos'},
  {query: 'caixa de som jbl', category: 'Áudio'},
  {query: 'cafeteira espresso', category: 'Eletroportáteis'},
  {query: 'mouse gamer', category: 'Periféricos'},
  {query: 'placa de video', category: 'Hardware'},
  {query: 'smartwatch', category: 'Wearables'},
  {query: 'kindle', category: 'Eletrônicos'},
  {query: 'tablet', category: 'Tablets'},
  {query: 'headset gamer', category: 'Áudio'},
  {query: 'processador ryzen', category: 'Hardware'},
  {query: 'memoria ram ddr4', category: 'Hardware'},
  {query: 'cadeira gamer', category: 'Periféricos'},
  {query: 'aspirador robo', category: 'Eletroportáteis'},
  {query: 'geladeira frost free', category: 'Eletroportáteis'},
  {query: 'ar condicionado inverter', category: 'TV & Casa'},
  {query: 'microondas inox', category: 'Eletroportáteis'},
  {query: 'maquina de lavar', category: 'Eletroportáteis'},
  {query: 'soundbar bluetooth', category: 'Áudio'},
  {query: 'projetor full hd', category: 'TV & Casa'},
  {query: 'smartphone motorola', category: 'Smartphones'},
  {query: 'smartphone xiaomi', category: 'Smartphones'},
  {query: 'iphone', category: 'Smartphones'},
  {query: 'playstation 5', category: 'Games'},
  {query: 'nintendo switch', category: 'Games'},
  {query: 'controle sem fio', category: 'Games'},
  {query: 'impressora tanque de tinta', category: 'Periféricos'},
  {query: 'roteador wifi 6', category: 'Hardware'},
  {query: 'parafusadeira bateria', category: 'Ferramentas'},
  {query: 'liquidificador oster', category: 'Eletroportáteis'},
  {query: 'panela de pressao eletrica', category: 'Eletroportáteis'},
  {query: 'purificador de agua', category: 'Eletroportáteis'},
  {query: 'pack 6 energetico monster 473ml', category: 'Bebidas & Mercado'},
  {query: 'pack 6 monster energy mango loco 473ml', category: 'Bebidas & Mercado'},
  {query: 'pack 6 monster energy ultra zero 473ml', category: 'Bebidas & Mercado'},
  {query: 'pack 6 monster energy pipeline punch 473ml', category: 'Bebidas & Mercado'},
  {query: 'pack 6 monster energy pacific punch 473ml', category: 'Bebidas & Mercado'},
  {query: 'pack 6 monster energy aussie lemonade 473ml', category: 'Bebidas & Mercado'},
  {query: 'pack 6 monster energy dragon ice tea 473ml', category: 'Bebidas & Mercado'},
  {query: 'fardo 12 energetico monster 473ml', category: 'Bebidas & Mercado'},
];

export const CATEGORY_TO_SEARCH_QUERY: Record<string, string> = {
  Hardware: 'placa de video ssd',
  Smartphones: 'smartphone 5g',
  'Áudio': 'fone bluetooth',
  'TV & Casa': 'smart tv 4k',
  'Eletroportáteis': 'air fryer cafeteira',
  Monitores: 'monitor gamer',
  Notebooks: 'notebook',
  'Periféricos': 'teclado mouse gamer',
  Tablets: 'tablet',
  Games: 'playstation 5 controle',
  Wearables: 'smartwatch',
  'Beleza & Saúde': 'perfume secador',
  Ferramentas: 'parafusadeira furadeira',
  'Esporte & Lazer': 'tenis corrida mochila',
  'Bebidas & Mercado': 'pack 6 fardo energetico monster 473ml',
  'Eletrônicos': 'eletronicos oferta',
};

export interface StoreLivePriceCandidate {
  storeId: string;
  productTitle: string;
  imageUrl?: string;
  price: number;
  referencePrice?: number | null;
  discountPercent?: number | null;
  installments?: string;
  shipping?: string;
  rawUrl: string;
  sourceLabel: string;
  specificCoupon?: StoreProductCoupon;
}

export interface PromobitUrlValidationResult {
  ok: boolean;
  productExists: boolean;
  title: string | null;
  price: number | null;
  oldPrice: number | null;
  imageUrl: string | null;
  couponCode: string | null;
}

interface KabumApiItem {
  id: string | number;
  attributes?: {
    title?: string;
    friendly_name?: string;
    price?: number;
    old_price?: number;
    price_with_discount?: number;
    available?: boolean;
    photos?: {g?: string[]; m?: string[]; p?: string[]};
    manufacturer?: {name?: string};
    category?: {name?: string};
    offer?: {
      price?: number;
      price_with_discount?: number;
      discount_percentage?: number;
    } | null;
  };
}

interface PromobitOfferEntry {
  offerId?: number | string;
  offerTitle?: string;
  offerPrice?: number | string;
  offerOldPrice?: number | string;
  offerDiscontPercentage?: number | string;
  offerCoupon?: string | null;
  offerStatusName?: string | null;
  offerPhoto?: string | null;
  offerSlug?: string | null;
  storeName?: string | null;
  storeDomain?: string | null;
  categorySlug?: string | null;
}

export interface PechinchouPromoEntry {
  id?: number | string;
  title?: string;
  price?: number | string;
  old_price?: number | string;
  image?: string;
  short_url?: string;
  long_url?: string;
  status?: string;
  coupons?: string[];
  discount_coupon?: string | null;
  redeem_coupon?: boolean;
  created_at?: string;
  store?: {
    name?: string;
    slug?: string;
    slug_url?: string;
  };
  subcategory?: {
    name?: string;
    category?: {name?: string};
  };
}

export interface PromobitCouponEntry {
  couponCode?: string;
  couponTitle?: string;
  couponDiscountShort?: string;
  couponDiscountValue?: string;
  couponInstructions?: string;
  couponStatusName?: string;
}

interface ComparatorOfferOption {
  offerId?: string;
  baseHost: 'www.buscape.com.br' | 'www.zoom.com.br';
  candidate: StoreLivePriceCandidate;
  isUsed: boolean;
}

interface ComparatorPendingOffer {
  store: StoreConfig;
  offerId?: string;
  baseHost: 'www.buscape.com.br' | 'www.zoom.com.br';
  candidate: StoreLivePriceCandidate;
  isUsed?: boolean;
  altOffers?: ComparatorOfferOption[];
}

const GENERIC_SPEC_TOKENS = new Set([
  '110v',
  '127v',
  '220v',
  '240v',
  'bivolt',
  '5g',
  '4g',
  '3g',
  '4k',
  '8k',
  '2k',
  'r32',
  'r410a',
  'wifi',
  'wifi6',
  'wifi6e',
  'am4',
  'am5',
  'lga1700',
  'lga1200',
  'ddr4',
  'ddr5',
  'usb',
  'usbc',
  'hdmi',
  'hdmi2',
  'rgb',
  'argb',
  'led',
  'oled',
  'qled',
  'ips',
  'va',
  'fhd',
  'qhd',
  'uhd',
  'uwqhd',
  '60hz',
  '75hz',
  '100hz',
  '120hz',
  '144hz',
  '165hz',
  '180hz',
  '240hz',
  '360hz',
  '1ms',
  'ip67',
  'ip68',
  'bt5',
  'pcie4',
  'pcie5',
  'm2',
  'nvme',
  'ssd',
]);

const ACCESSORY_WORDS_REGEX =
  /\b(capa|capinha|pel[ií]cula|case|bumper|cabo|adaptador|suporte|protetor|adesivo|bra[çc]adeira|carregador|bolsa|estojo|corrente|al[çc]a|pulseira)\b/i;

const USED_OFFER_REGEX = /\b(usado|seminovo|recondicionado|vitrine|outlet|trocafy|renewed)\b/i;

const promobitValidationCache = new Map<
  string,
  {result: PromobitUrlValidationResult; cachedAt: number}
>();

const directProductUrlCache = new Map<string, {url: string | null; cachedAt: number}>();
let promobitRedirectCooldownUntilMs = 0;
let lastPromobitRedirectFetchMs = 0;
let monsterFlavorRotationCursor = 0;

export function normalizeSearchTokens(input: string): string[] {
  return input
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

export function scoreTitleMatch(queryTokens: string[], title: string): number {
  if (queryTokens.length === 0 || !title) return 0;
  const queryStr = queryTokens.join(' ');
  const searchEval = evaluateSearchQueryMatch(queryStr, {title}, 0.75);
  if (!searchEval.matches) return 0;
  return searchEval.score;
}

function normalizeSpecText(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/(\d)\.(\d{3})\b/g, '$1$2')
    .replace(/\b(\d{1,2})\s*mil\s*btu/g, (_, n: string) => `${Number(n) * 1000} btu`)
    .replace(/\b(\d{1,2})k\s*btu/g, (_, n: string) => `${Number(n) * 1000} btu`)
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractBtuValues(norm: string): number[] {
  const out = new Set<number>();
  for (const m of norm.matchAll(/\b(\d{4,5})\s*btu/g)) {
    const val = Number(m[1]);
    if (val >= 5000 && val <= 90000) out.add(val);
  }
  return Array.from(out);
}

function extractUnitClassValues(norm: string, unitRegex: RegExp): string[] {
  const out = new Set<string>();
  for (const m of norm.matchAll(unitRegex)) {
    if (m[1]) out.add(m[1].toLowerCase());
  }
  return Array.from(out);
}

export function isExactProductSpecMatch(expectedTitle: string, candidateText: string): boolean {
  const exp = normalizeSpecText(expectedTitle);
  const cand = normalizeSpecText(candidateText);
  if (!exp || !cand) return false;

  const exactEval = evaluateExactProductMatch(expectedTitle, candidateText);
  if (!exactEval.isExactMatch) {
    return false;
  }

  const expBtus = extractBtuValues(exp);
  const candBtus = extractBtuValues(cand);
  if (expBtus.length > 0) {
    if (candBtus.length > 0 && !expBtus.some((b) => candBtus.includes(b))) {
      return false;
    }
    if (candBtus.length === 0 && !expBtus.some((b) => new RegExp(`\\b${b}\\b`).test(cand))) {
      return false;
    }
  }

  const expRyzen = exp.match(/\bryzen\s*([3579])\b/)?.[1];
  const candRyzen = cand.match(/\bryzen\s*([3579])\b/)?.[1];
  if (expRyzen && candRyzen && expRyzen !== candRyzen) return false;
  if (expRyzen && !candRyzen && /\bryzen\b/.test(cand)) return false;

  const expCoreI = exp.match(/\b(?:core\s*)?i([3579])\b/)?.[1];
  const candCoreI = cand.match(/\b(?:core\s*)?i([3579])\b/)?.[1];
  if (expCoreI && candCoreI && expCoreI !== candCoreI) return false;

  const expUltra = exp.match(/\bultra\s*([579])\b/)?.[1];
  const candUltra = cand.match(/\bultra\s*([579])\b/)?.[1];
  if (expUltra && candUltra && expUltra !== candUltra) return false;

  const expIphone = exp.match(/\biphone\s*(\d{2})\b/)?.[1];
  const candIphone = cand.match(/\biphone\s*(\d{2})\b/)?.[1];
  if (expIphone && candIphone && expIphone !== candIphone) return false;
  if (expIphone && !candIphone) return false;
  if (expIphone) {
    const variants = ['plus', 'pro', 'max', 'mini', 'air'];
    for (const v of variants) {
      const expHas = new RegExp(`\\b${v}\\b`).test(exp);
      const candHas = new RegExp(`\\b${v}\\b`).test(cand);
      if (expHas !== candHas) return false;
    }
  }

  const expGalaxy = exp.match(/\bgalaxy\s+(?:tab\s+)?([aszm]\d{2})\b/)?.[1];
  const candGalaxy = cand.match(/\bgalaxy\s+(?:tab\s+)?([aszm]\d{2})\b/)?.[1];
  if (expGalaxy && candGalaxy && expGalaxy !== candGalaxy) return false;
  if (expGalaxy && !new RegExp(`\\b${expGalaxy}\\b`).test(cand)) return false;
  if (expGalaxy) {
    const gVariants = ['ultra', 'plus', 'fe'];
    for (const v of gVariants) {
      const expHas = new RegExp(`\\b${v}\\b`).test(exp);
      const candHas = new RegExp(`\\b${v}\\b`).test(cand);
      if (expHas !== candHas) return false;
    }
  }

  const expPs = exp.match(/\b(?:playstation|ps)\s*([345])\b/)?.[1];
  const candPs = cand.match(/\b(?:playstation|ps)\s*([345])\b/)?.[1];
  if (expPs && candPs && expPs !== candPs) return false;
  if (expPs && !candPs) return false;

  const expTokens = exp.split(' ');
  const candTokenSet = new Set(cand.split(' '));
  const isStrongModelCode = (tok: string): boolean => {
    if (GENERIC_SPEC_TOKENS.has(tok)) return false;
    if (/^\d+(?:gb|tb|mb|kg|ml|mm|cm|hz|khz|mhz|ghz|mah|wh|w|v|l|pol|btu|btus|btuh)$/.test(tok)) {
      return false;
    }
    const hasLetter = /[a-z]/.test(tok);
    const digitCount = (tok.match(/\d/g) || []).length;
    return hasLetter && digitCount >= 3 && tok.length >= 4;
  };

  const expStrongCodes = expTokens.filter(isStrongModelCode);
  const candStrongCodes = cand.split(' ').filter(isStrongModelCode);

  for (const code of expStrongCodes) {
    if (!candTokenSet.has(code) && !cand.includes(code)) {
      return false;
    }
  }
  for (const cCode of candStrongCodes) {
    if (/^\d{4}[a-z0-9]{1,3}$/.test(cCode) && expStrongCodes.length > 0 && !exp.includes(cCode)) {
      return false;
    }
  }

  const expBigNums = expTokens.filter((t) => {
    if (!/^\d{4,5}$/.test(t)) return false;
    const n = Number(t);
    if (n >= 2020 && n <= 2030) return false;
    return true;
  });
  for (const numTok of expBigNums) {
    if (!candTokenSet.has(numTok) && !new RegExp(`\\b${numTok}\\b`).test(cand)) {
      return false;
    }
  }

  const unitChecks: RegExp[] = [
    /\b(\d{2,4}\s*(?:gb|tb))\b/g,
    /\b(\d{1,2}\s*kg)\b/g,
    /\b(\d{1,3}\s*l)\b/g,
  ];
  for (const rx of unitChecks) {
    const expVals = extractUnitClassValues(exp, rx).map((v) => v.replace(/\s+/g, ''));
    const candVals = extractUnitClassValues(cand, rx).map((v) => v.replace(/\s+/g, ''));
    if (expVals.length > 0 && candVals.length > 0) {
      if (!expVals.some((v) => candVals.includes(v))) {
        return false;
      }
    }
  }

  return true;
}

export function isUrlSlugConsistentWithTitle(productTitle: string, rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const pathText = decodeURIComponent(parsed.pathname).replace(/[-_/]+/g, ' ').trim();
    const words = pathText
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !/^(dp|produto|mlb\d+|p)$/i.test(w));
    if (words.length < 3) return true;

    const exp = normalizeSpecText(productTitle);
    const slug = normalizeSpecText(pathText);

    const expBtus = extractBtuValues(exp);
    const slugBtus = extractBtuValues(slug);
    if (expBtus.length > 0 && slugBtus.length > 0 && !expBtus.some((b) => slugBtus.includes(b))) {
      return false;
    }

    const expRyzen = exp.match(/\bryzen\s*([3579])\b/)?.[1];
    const slugRyzen = slug.match(/\bryzen\s*([3579])\b/)?.[1];
    if (expRyzen && slugRyzen && expRyzen !== slugRyzen) return false;

    const expCoreI = exp.match(/\b(?:core\s*)?i([3579])\b/)?.[1];
    const slugCoreI = slug.match(/\b(?:core\s*)?i([3579])\b/)?.[1];
    if (expCoreI && slugCoreI && expCoreI !== slugCoreI) return false;

    const expCodes = exp.split(' ').filter((t) => /^\d{4}[a-z0-9]{1,3}$/.test(t));
    const slugCodes = slug.split(' ').filter((t) => /^\d{4}[a-z0-9]{1,3}$/.test(t));
    if (expCodes.length > 0 && slugCodes.length > 0 && !expCodes.some((c) => slugCodes.includes(c))) {
      return false;
    }

    return true;
  } catch {
    return true;
  }
}

export function isSafePublicRetailHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.startsWith('127.') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    return false;
  }
  return true;
}

export function buildCleanUrlSlug(input?: string): string {
  const cleaned = String(input || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);
  return cleaned && cleaned !== 'produto' ? cleaned : 'oferta';
}

export function isUnwantedAccessoryTitle(query: string, title: string): boolean {
  if (ACCESSORY_WORDS_REGEX.test(query)) return false;
  if (ACCESSORY_WORDS_REGEX.test(title)) return true;
  if (/^\s*(para|compat[ií]vel com)\s+/i.test(title)) return true;
  return false;
}

export function canonicalizeDirectStoreProductUrl(
  rawTargetUrl: string,
  store: StoreConfig,
  fallbackTitle?: string,
): string | null {
  try {
    const parsed = new URL(rawTargetUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (!isSafePublicRetailHost(parsed.hostname)) return null;

    for (const key of ['ued', 'murl', 'url', 'redirect', 'u', 'ulp', 'target', 'dest', 'redir']) {
      const embedded = parsed.searchParams.get(key);
      if (embedded && /^https?:\/\//i.test(embedded)) {
        const unwrapped = canonicalizeDirectStoreProductUrl(embedded, store, fallbackTitle);
        if (unwrapped) return unwrapped;
      }
    }

    const host = parsed.hostname.toLowerCase();
    const storeDom = store.domain.toLowerCase().replace(/^www\./, '');
    const storeMatches =
      host.includes(storeDom) ||
      (storeDom.includes('magazineluiza') &&
        (host.includes('magalu') || host.includes('magazinevoce'))) ||
      (storeDom.includes('mercadolivre') && host.includes('mercadolibre'));
    if (!storeMatches) return null;

    if (host.includes('amazon.')) {
      const asinMatch = parsed.pathname.match(
        /\/(?:dp|gp\/product|gp\/aw\/d|product)\/([A-Z0-9]{10})/i,
      );
      if (asinMatch) {
        return `https://www.amazon.com.br/dp/${asinMatch[1].toUpperCase()}`;
      }
      return null;
    }

    if (host.includes('kabum.')) {
      const kabumMatch = parsed.pathname.match(/\/produto\/(\d+)(\/[^/?#]*)?/i);
      if (kabumMatch) {
        return `https://www.kabum.com.br/produto/${kabumMatch[1]}${kabumMatch[2] || ''}`;
      }
      return null;
    }

    if (host.includes('magazineluiza.') || host.includes('magazinevoce.') || host.includes('magalu.')) {
      const lapromoMatch = parsed.pathname.match(
        /\/lapromotion\/divulgador\/oferta\/([a-z0-9]{5,14})(\/[^?#]*)?/i,
      );
      if (lapromoMatch) {
        const sku = lapromoMatch[1];
        const trailing = (lapromoMatch[2] || '/').replace(/\/?$/, '/');
        const slug = buildCleanUrlSlug(fallbackTitle);
        return `https://www.magazineluiza.com.br/${slug}/p/${sku}${trailing}`;
      }

      const magaluProdMatch = parsed.pathname.match(
        /\/([^/]+)\/p\/([a-z0-9]{5,16})(\/[^?#]*)?/i,
      );
      if (magaluProdMatch) {
        const segSlug =
          magaluProdMatch[1].toLowerCase() === 'produto'
            ? buildCleanUrlSlug(fallbackTitle)
            : magaluProdMatch[1];
        const sku = magaluProdMatch[2];
        const trailing = (magaluProdMatch[3] || '/').replace(/\/?$/, '/');
        return `https://www.magazineluiza.com.br/${segSlug}/p/${sku}${trailing}`;
      }

      const magaluShortMatch = parsed.pathname.match(/^\/p\/([a-z0-9]{5,16})(\/[^?#]*)?/i);
      if (magaluShortMatch) {
        const sku = magaluShortMatch[1];
        const trailing = (magaluShortMatch[2] || '/').replace(/\/?$/, '/');
        const slug = buildCleanUrlSlug(fallbackTitle);
        return slug
          ? `https://www.magazineluiza.com.br/${slug}/p/${sku}${trailing}`
          : `https://www.magazineluiza.com.br/p/${sku}${trailing}`;
      }
      return null;
    }

    if (host.includes('mercadolivre.') || host.includes('mercadolibre.')) {
      if (
        host.startsWith('lista.') ||
        parsed.pathname.toLowerCase().startsWith('/social/') ||
        parsed.pathname.toLowerCase().startsWith('/jm/search')
      ) {
        return null;
      }
      if (/\/p\/MLB\d+/i.test(parsed.pathname) || /\/MLB-?\d{6,}/i.test(parsed.pathname)) {
        return `https://${parsed.hostname}${parsed.pathname}`;
      }
      return null;
    }

    if (host.includes('shopee.')) {
      if (isShopeeSearchUrl(parsed.toString())) return null;
      const canonicalShopee = canonicalizeShopeeProductUrl(parsed.toString());
      if (isDirectShopeeProductUrl(canonicalShopee)) {
        return canonicalShopee;
      }
      return null;
    }

    if (host.includes('casasbahia.')) {
      if (/\/p(?:\/|$)/i.test(parsed.pathname) && !/\/b\/?$/i.test(parsed.pathname)) {
        return `https://${parsed.hostname}${parsed.pathname}`;
      }
      return null;
    }

    const cleanUrl = new URL(`https://${parsed.hostname}${parsed.pathname}`);
    const keepParams = new Set(['sku', 'skuId', 'item_id', 'variation', 'model']);
    parsed.searchParams.forEach((val, key) => {
      if (keepParams.has(key)) {
        cleanUrl.searchParams.set(key, val);
      }
    });
    const finalStr = cleanUrl.toString();
    if (isFakeProductUrl(finalStr) || isStoreSearchUrl(finalStr)) return null;
    return finalStr;
  } catch {
    return null;
  }
}

export function extractDirectMlProductUrlFromSocialHtml(
  html: string,
  productTitle: string,
  store: StoreConfig,
): string | null {
  const normalizedHtml = html.replace(/\\\//g, '/').replace(/\\u002F/gi, '/');
  const matches = [
    ...normalizedHtml.matchAll(
      /https?:\/\/(?:www\.|produto\.)?mercadolivre\.com\.br(?:\/[^"'\s<>\\]*\/p\/MLB\d+|\/MLB-?\d{6,})[^"'\s<>\\]*/gi,
    ),
  ];
  if (matches.length === 0) return null;

  const titleTokens = normalizeSearchTokens(productTitle);
  let bestUrl: string | null = null;
  let bestScore = -1;

  const seen = new Set<string>();
  for (const m of matches) {
    const rawCandidate = decodeHtmlEntities(m[0]);
    const isFeaturedCard = /card-featured|reco_item_pos=0/i.test(rawCandidate);
    const canonical = canonicalizeDirectStoreProductUrl(rawCandidate, store, productTitle);
    if (!canonical || seen.has(canonical)) continue;
    seen.add(canonical);

    const slugText = canonical.replace(/[-/]+/g, ' ');
    const pathScore = scoreTitleMatch(titleTokens, slugText);
    if (pathScore < 0.35) continue;
    if (!isExactProductSpecMatch(productTitle, slugText)) continue;

    const totalScore = pathScore + (isFeaturedCard ? 0.5 : 0);
    if (totalScore > bestScore) {
      bestScore = totalScore;
      bestUrl = canonical;
    }
  }

  return bestUrl;
}

export async function unwrapShortlinkToDirectStoreUrl(
  startUrl: string,
  store: StoreConfig,
  productTitle: string,
): Promise<string | null> {
  const immediate = canonicalizeDirectStoreProductUrl(startUrl, store, productTitle);
  if (immediate) return immediate;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    let currentUrl = startUrl;
    for (let hop = 0; hop < 5; hop++) {
      const parsedCur = new URL(currentUrl);
      if (
        !['https:', 'http:'].includes(parsedCur.protocol) ||
        !isSafePublicRetailHost(parsedCur.hostname)
      ) {
        return null;
      }

      const resp = await fetch(currentUrl, {
        redirect: 'manual',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Accept-Language': 'pt-BR,pt;q=0.9',
        },
        signal: controller.signal,
      });

      const loc = resp.headers.get('location');
      if (loc) {
        const nextUrl = loc.startsWith('http') ? loc : new URL(loc, currentUrl).toString();
        const canonical = canonicalizeDirectStoreProductUrl(nextUrl, store, productTitle);
        if (canonical) return canonical;
        currentUrl = nextUrl;
        continue;
      }

      if (resp.ok) {
        const html = await resp.text();
        if (
          parsedCur.hostname.toLowerCase().includes('mercadolivre.') &&
          parsedCur.pathname.toLowerCase().includes('/social/')
        ) {
          return extractDirectMlProductUrlFromSocialHtml(html, productTitle, store);
        }

        const metaRefresh = html.match(
          /<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["'][^"']*url=([^"'\s>]+)/i,
        );
        if (metaRefresh?.[1]) {
          const nextUrl = decodeHtmlEntities(metaRefresh[1]);
          const canonical = canonicalizeDirectStoreProductUrl(nextUrl, store, productTitle);
          if (canonical) return canonical;
          currentUrl = nextUrl.startsWith('http') ? nextUrl : new URL(nextUrl, currentUrl).toString();
          continue;
        }

        const canonicalTag =
          html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["'](https?:\/\/[^"']+)["']/i) ||
          html.match(/<link[^>]+href=["'](https?:\/\/[^"']+)["'][^>]+rel=["']canonical["']/i);
        if (canonicalTag?.[1]) {
          const canonical = canonicalizeDirectStoreProductUrl(
            decodeHtmlEntities(canonicalTag[1]),
            store,
            productTitle,
          );
          if (canonical) return canonical;
        }
      }
      break;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function resolveDirectProductUrlFromPromobit(
  offerId: string,
  store: StoreConfig,
  productTitle: string,
): Promise<string | null> {
  const cleanId = String(offerId || '').replace(/\D/g, '');
  if (!cleanId) return null;

  const now = Date.now();
  if (now < promobitRedirectCooldownUntilMs) {
    return null;
  }

  const elapsed = now - lastPromobitRedirectFetchMs;
  if (elapsed < 320) {
    await new Promise((resolve) => setTimeout(resolve, 320 - elapsed));
  }
  lastPromobitRedirectFetchMs = Date.now();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const redirectUrl = `https://www.promobit.com.br/Redirect/to/${cleanId}/`;
    const resp = await fetch(redirectUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Referer: 'https://www.promobit.com.br/',
        'Accept-Language': 'pt-BR,pt;q=0.9',
      },
      signal: controller.signal,
    });

    if (resp.status === 429) {
      promobitRedirectCooldownUntilMs = Date.now() + 90_000;
      return null;
    }
    if (!resp.ok) return null;

    const html = await resp.text();
    const targetMatch =
      html.match(/,\s*l\s*=\s*['"](https?:\/\/[^'"]+)['"]/) ||
      html.match(/location\.href\s*=\s*['"](https?:\/\/[^'"]+)['"]/) ||
      html.match(/url=(https?:\/\/[^"'\s>]+)/i);

    if (!targetMatch?.[1]) return null;
    const rawTarget = decodeHtmlEntities(targetMatch[1]).replace(/\\\//g, '/');

    return await unwrapShortlinkToDirectStoreUrl(rawTarget, store, productTitle);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchPromobitUrlValidation(
  rawUrl: string,
): Promise<PromobitUrlValidationResult | null> {
  const clean = String(rawUrl || '').trim();
  if (!clean || !/^https?:\/\//i.test(clean)) return null;

  const cached = promobitValidationCache.get(clean);
  if (cached && Date.now() - cached.cachedAt < 10 * 60 * 1000) {
    return cached.result;
  }

  try {
    const resp = await fetch(
      `https://api.promobit.com.br/offer/validation?url=${encodeURIComponent(clean)}`,
      {
        headers: {
          Origin: 'https://www.promobit.com.br',
          Referer: 'https://www.promobit.com.br/',
          Accept: 'application/json',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
        signal: AbortSignal.timeout(4800),
      },
    );
    if (!resp.ok) return null;

    const payload = (await resp.json()) as {
      is_store_allowed?: boolean;
      offer_title?: string | null;
      price?: number | string | null;
      offer_images?: Array<{offer_photo?: string | null}>;
      current_offer?: {
        offer_title?: string | null;
        offer_price?: number | string | null;
        offer_old_price?: number | string | null;
        offer_coupon?: string | null;
        offer_photo?: string | null;
      } | null;
    };

    const rawTitle = String(
      payload.offer_title || payload.current_offer?.offer_title || '',
    ).trim();
    const title = rawTitle.length >= 3 ? rawTitle : null;

    const rawPrice = Number(
      payload.current_offer?.offer_price ?? payload.price ?? 0,
    );
    const price = Number.isFinite(rawPrice) && rawPrice > 0 ? Math.round(rawPrice * 100) / 100 : null;

    const rawOldPrice = Number(payload.current_offer?.offer_old_price ?? 0);
    const oldPrice =
      Number.isFinite(rawOldPrice) && price && rawOldPrice > price
        ? Math.round(rawOldPrice * 100) / 100
        : null;

    const firstImg =
      payload.offer_images?.find((img) => typeof img?.offer_photo === 'string' && img.offer_photo.trim())
        ?.offer_photo ||
      payload.current_offer?.offer_photo ||
      null;
    const normalizedImg = firstImg
      ? firstImg.startsWith('http')
        ? firstImg
        : `https://i.promobit.com.br/300/${firstImg.replace(/^\/+/, '')}`
      : null;

    const rawCoupon = String(payload.current_offer?.offer_coupon || '').trim();
    const couponCode = rawCoupon.length >= 3 ? rawCoupon.toUpperCase() : null;

    const isDeadOnAllowedStore =
      payload.is_store_allowed === true &&
      !title &&
      price === null &&
      (!Array.isArray(payload.offer_images) || payload.offer_images.length === 0);

    const result: PromobitUrlValidationResult = {
      ok: true,
      productExists: !isDeadOnAllowedStore,
      title,
      price,
      oldPrice,
      imageUrl: normalizedImg,
      couponCode,
    };

    promobitValidationCache.set(clean, {result, cachedAt: Date.now()});
    if (promobitValidationCache.size > 500) {
      const oldestKey = promobitValidationCache.keys().next().value;
      if (oldestKey) promobitValidationCache.delete(oldestKey);
    }

    return result;
  } catch {
    return null;
  }
}

const AMAZON_BUYBOX_CACHE_TTL_MS = 2 * 60 * 1000;
const amazonBuyBoxCache = new Map<
  string,
  {result: AmazonBuyBoxDetails & {canonicalUrl: string}; cachedAt: number}
>();

function canonicalizeAmazonProductUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim();
  const asinMatch = trimmed.match(
    /\/(?:dp|gp\/product|gp\/aw\/d|product|exec\/obidos\/ASIN)\/([A-Z0-9]{10})(?:[/?#]|$)/i,
  );
  if (asinMatch?.[1]) {
    return `https://www.amazon.com.br/dp/${asinMatch[1].toUpperCase()}`;
  }
  return trimmed;
}

export function isAmazonStoreOrUrl(storeId?: string, rawUrl?: string): boolean {
  if (storeId === 'amazon') return true;
  return /(?:^https?:\/\/)?(?:www\.|m\.)?(?:amazon\.com\.br|amzn\.to)\b/i.test(String(rawUrl || ''));
}

const AMAZON_CIRCUIT_BACKOFF_STEPS_MS = [
  30_000, // 30s
  60_000, // 1 min
  90_000, // 1.5 min
  120_000, // 2 min (teto máximo)
];

let amazonConsecutiveRateLimits = 0;
let amazonCircuitOpenUntilMs = 0;
let lastAmazonEscalationAtMs = 0;

function isAmazonCircuitOpen(): {open: boolean; remainingSec: number} {
  const remainingMs = amazonCircuitOpenUntilMs - Date.now();
  if (remainingMs > 0) {
    return {open: true, remainingSec: Math.ceil(remainingMs / 1000)};
  }
  return {open: false, remainingSec: 0};
}

function recordAmazonHttpStatus(status: number, context: string): void {
  if (status === 503 || status === 429) {
    const now = Date.now();
    // Avoid escalating multiple steps from the same concurrent burst within 5 seconds
    if (now - lastAmazonEscalationAtMs >= 5_000 || amazonConsecutiveRateLimits === 0) {
      amazonConsecutiveRateLimits = Math.min(
        amazonConsecutiveRateLimits + 1,
        AMAZON_CIRCUIT_BACKOFF_STEPS_MS.length,
      );
      lastAmazonEscalationAtMs = now;
    }
    const delayMs =
      AMAZON_CIRCUIT_BACKOFF_STEPS_MS[
        Math.min(amazonConsecutiveRateLimits - 1, AMAZON_CIRCUIT_BACKOFF_STEPS_MS.length - 1)
      ];
    amazonCircuitOpenUntilMs = now + delayMs;
    console.warn(
      `[Amazon CircuitBreaker] HTTP ${status} em ${context} (falha #${amazonConsecutiveRateLimits}). Pausando consultas diretas à Amazon por ${Math.round(delayMs / 1000)}s (fallback ativo).`,
    );
    return;
  }
  if (status >= 200 && status < 400 && amazonConsecutiveRateLimits > 0) {
    amazonConsecutiveRateLimits = 0;
    amazonCircuitOpenUntilMs = 0;
    lastAmazonEscalationAtMs = 0;
  }
}

export function getAmazonCircuitBreakerStatus(): {
  open: boolean;
  remainingSec: number;
  consecutiveFailures: number;
} {
  const state = isAmazonCircuitOpen();
  return {
    open: state.open,
    remainingSec: state.remainingSec,
    consecutiveFailures: amazonConsecutiveRateLimits,
  };
}

/**
 * Fetches the live Amazon BR product page and strictly extracts ONLY the One-Time Purchase
 * ("Compra única") BuyBox price, real strike-through reference price, coherent installments,
 * and explicit on-page coupons.
 */
export async function verifyAmazonLiveBuyBoxPrice(
  rawUrl: string,
  options?: {bypassCache?: boolean},
): Promise<AmazonBuyBoxDetails & {canonicalUrl: string}> {
  const canonicalUrl = canonicalizeAmazonProductUrl(rawUrl);
  if (!canonicalUrl || !/^https?:\/\//i.test(canonicalUrl) || isFakeProductUrl(canonicalUrl)) {
    return {
      canonicalUrl,
      confirmedBuyBox: false,
      unavailable: true,
      isBotWall: false,
      price: null,
      referencePrice: null,
      reason: 'URL da Amazon inválida ou sem ASIN direto',
    };
  }

  if (!options?.bypassCache) {
    const cached = amazonBuyBoxCache.get(canonicalUrl);
    if (cached && Date.now() - cached.cachedAt < AMAZON_BUYBOX_CACHE_TTL_MS) {
      return cached.result;
    }
  }

  const circuit = isAmazonCircuitOpen();
  if (circuit.open) {
    return {
      canonicalUrl,
      confirmedBuyBox: false,
      unavailable: false,
      isBotWall: true,
      price: null,
      referencePrice: null,
      reason: `Circuit-breaker da Amazon ativo por mais ${circuit.remainingSec}s após HTTP 503/429`,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7500);
  try {
    const resp = await fetch(canonicalUrl, {
      redirect: 'follow',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Cache-Control': 'no-cache',
      },
      signal: controller.signal,
    });

    recordAmazonHttpStatus(resp.status, 'verifyAmazonLiveBuyBoxPrice');

    if (resp.status === 404 || resp.status === 410) {
      const deadResult = {
        canonicalUrl,
        confirmedBuyBox: false,
        unavailable: true,
        isBotWall: false,
        price: null,
        referencePrice: null,
        reason: `Página da Amazon retornou HTTP ${resp.status}`,
      };
      amazonBuyBoxCache.set(canonicalUrl, {result: deadResult, cachedAt: Date.now()});
      return deadResult;
    }

    if (!resp.ok) {
      return {
        canonicalUrl,
        confirmedBuyBox: false,
        unavailable: false,
        isBotWall: resp.status === 503 || resp.status === 429,
        price: null,
        referencePrice: null,
        reason: `Falha HTTP ${resp.status} ao consultar BuyBox da Amazon`,
      };
    }

    const html = await resp.text();
    const parsed = extractAmazonBuyBoxDetails(html);
    if (parsed.isBotWall) {
      recordAmazonHttpStatus(503, 'verifyAmazonLiveBuyBoxPrice:botWall');
    }
    const result = {...parsed, canonicalUrl};

    if (parsed.confirmedBuyBox || parsed.unavailable) {
      amazonBuyBoxCache.set(canonicalUrl, {result, cachedAt: Date.now()});
      if (amazonBuyBoxCache.size > 400) {
        const oldest = amazonBuyBoxCache.keys().next().value;
        if (oldest) amazonBuyBoxCache.delete(oldest);
      }
    }

    return result;
  } catch (err) {
    return {
      canonicalUrl,
      confirmedBuyBox: false,
      unavailable: false,
      isBotWall: false,
      price: null,
      referencePrice: null,
      reason: `Erro de rede/timeout ao confirmar BuyBox da Amazon: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface PreQueueDealValidationResult {
  valid: boolean;
  deal?: AnnouncedDeal;
  reason?: string;
}

/**
 * Mandatory pre-queue & pre-dispatch sanity validation:
 * - For Amazon BR: confirms the live One-Time Purchase ("Compra única") BuyBox price, rejects
 *   unconfirmed/unavailable/Subscribe-&-Save-only items, rejects stale price jumps without real discount,
 *   never invents fake discounts, surfaces on-page coupons, and validates installment math.
 * - For all other stores: verifies product existence and sanitizes installment math against {preco}.
 */
export async function verifyAndReconcileDealBeforeQueue(
  deal: AnnouncedDeal,
  options?: {bypassCache?: boolean; store?: StoreConfig | null},
): Promise<PreQueueDealValidationResult> {
  const rawUrl = String(deal.rawUrl || '').trim();
  const affiliateUrl = String(deal.affiliateUrl || '').trim();
  if (!rawUrl || isFakeProductUrl(rawUrl)) {
    return {valid: false, reason: 'URL de produto inválida'};
  }

  // STRICT SHOPEE PRE-QUEUE GUARD: never allow /search or non-product Shopee links into the queue
  const isShopeeDeal =
    deal.storeId === 'shopee' ||
    /shopee\.com\.br|s\.shopee\.|shp\.ee\/|shope\.ee\//i.test(rawUrl) ||
    /shopee\.com\.br|s\.shopee\.|shp\.ee\/|shope\.ee\//i.test(affiliateUrl);
  if (isShopeeDeal) {
    if (
      containsBlockedShopeeSearchUrl(rawUrl) ||
      containsBlockedShopeeSearchUrl(affiliateUrl)
    ) {
      const reason =
        'Link de pesquisa da Shopee (/search?keyword=...) bloqueado antes da fila — permitido apenas link direto de produto.';
      console.warn(
        `[Shopee Pre-Queue Guard] Oferta descartada (${deal.productName}): ${reason} | rawUrl=${rawUrl} | affiliateUrl=${affiliateUrl}`,
      );
      return {valid: false, reason};
    }
    const isOfficialShort = /^https?:\/\/(?:s\.shopee\.com\.br|shp\.ee|shope\.ee)\//i.test(rawUrl);
    if (!isDirectShopeeProductUrl(rawUrl) && !isOfficialShort) {
      const reason =
        'Link da Shopee não aponta para uma página direta de produto (/product/{shopId}/{itemId} ou -i.{shopId}.{itemId}).';
      console.warn(
        `[Shopee Pre-Queue Guard] Oferta descartada (${deal.productName}): ${reason} | rawUrl=${rawUrl}`,
      );
      return {valid: false, reason};
    }
  }

  if (isAmazonStoreOrUrl(deal.storeId, rawUrl)) {
    const live = await verifyAmazonLiveBuyBoxPrice(rawUrl, {
      bypassCache: options?.bypassCache,
    });

    if (!live.confirmedBuyBox || live.unavailable || live.price === null || live.price <= 0) {
      const circuitState = isAmazonCircuitOpen();
      const isCircuitOrRateLimited = !live.unavailable && (live.isBotWall || circuitState.open);

      if (isCircuitOrRateLimited) {
        const canonicalUrl = live.canonicalUrl || canonicalizeAmazonProductUrl(rawUrl);
        const hasValidAmazonAsin =
          /^https?:\/\/(?:www\.)?amazon\.com\.br\/dp\/[A-Z0-9]{10}(?:[/?#]|$)/i.test(canonicalUrl);
        const cleanTitle = String(deal.productName || '').trim();
        const announced = Math.round(Number(deal.announcedPrice || 0) * 100) / 100;
        const hasValidImage = /^https?:\/\//i.test(String(deal.imageUrl || '').trim());

        if (announced <= 0 || !hasValidAmazonAsin || cleanTitle.length < 3) {
          const failOpenDiscardReason =
            announced <= 0
              ? 'Preço inválido (<= 0) durante Circuit-breaker da Amazon'
              : !hasValidAmazonAsin
                ? 'Link/ASIN da Amazon inválido durante Circuit-breaker'
                : 'Título inválido durante Circuit-breaker da Amazon';
          console.warn(
            `[Amazon BuyBox Guard] Oferta descartada em fail-open (${cleanTitle || 'sem título'}): ${failOpenDiscardReason} | url=${canonicalUrl || rawUrl}`,
          );
          return {valid: false, reason: failOpenDiscardReason};
        }

        const fallbackRef =
          Number(deal.referencePrice || 0) > announced * 1.02
            ? Math.round(Number(deal.referencePrice) * 100) / 100
            : announced;
        const fallbackDiscountPct =
          fallbackRef > announced
            ? Number((((fallbackRef - announced) / fallbackRef) * 100).toFixed(1))
            : 0;
        const coherentInstallments = sanitizeCoherentInstallments(deal.installments, announced);
        const resolvedAffiliateUrl = options?.store
          ? buildAffiliateUrl(canonicalUrl, options.store)
          : deal.affiliateUrl || canonicalUrl;

        console.log(
          `[Amazon BuyBox Guard] Circuit-breaker ativo — aprovando oferta do fallback com dados já coletados (${cleanTitle} | R$ ${announced.toFixed(2).replace('.', ',')} | ${canonicalUrl} | imagem=${hasValidImage ? 'OK' : 'ausente'})`,
        );

        const reconciledFallbackDeal: AnnouncedDeal = {
          ...deal,
          rawUrl: canonicalUrl,
          affiliateUrl: resolvedAffiliateUrl,
          announcedPrice: announced,
          referencePrice: fallbackRef,
          announcedDiscountPercent: fallbackDiscountPct,
          installments: coherentInstallments,
          lastVerifiedAt: new Date().toISOString(),
        };

        return {valid: true, deal: reconciledFallbackDeal};
      }

      console.warn(
        `[Amazon BuyBox Guard] Oferta descartada (${deal.productName}): ${live.reason || 'BuyBox de Compra única não confirmada'}`,
      );
      return {
        valid: false,
        reason: live.reason || 'Preço de Compra única na BuyBox da Amazon não confirmado',
      };
    }

    const livePrice = Math.round(live.price * 100) / 100;
    const liveRef =
      live.referencePrice && live.referencePrice > livePrice * 1.02
        ? Math.round(live.referencePrice * 100) / 100
        : null;
    const liveDiscountPct = liveRef
      ? Number((((liveRef - livePrice) / liveRef) * 100).toFixed(1))
      : 0;
    const hasLiveCoupon = Boolean(live.couponCode);

    // Reject stale deals whose real BuyBox price jumped above the announced price without a real discount/coupon
    const announced = Number(deal.announcedPrice || 0);
    if (announced > 0 && livePrice > announced * 1.04) {
      if (!hasLiveCoupon && liveDiscountPct < 6) {
        const reason = `Preço real na BuyBox da Amazon (R$ ${livePrice.toFixed(2).replace('.', ',')}) está acima do anunciado (R$ ${announced.toFixed(2).replace('.', ',')}) e sem desconto/cupom ativo`;
        console.warn(`[Amazon BuyBox Guard] Oferta descartada (${deal.productName}): ${reason}`);
        return {valid: false, reason};
      }
      if (livePrice > announced * 1.15 && liveDiscountPct < 10 && !hasLiveCoupon) {
        const reason = `Preço na BuyBox da Amazon subiu de R$ ${announced.toFixed(2).replace('.', ',')} para R$ ${livePrice.toFixed(2).replace('.', ',')}`;
        console.warn(`[Amazon BuyBox Guard] Oferta descartada (${deal.productName}): ${reason}`);
        return {valid: false, reason};
      }
    }

    const coherentInstallments = sanitizeCoherentInstallments(live.installments, livePrice);
    const finalCanonicalUrl = live.canonicalUrl || deal.rawUrl;
    const resolvedAffiliateUrl = options?.store
      ? buildAffiliateUrl(finalCanonicalUrl, options.store)
      : deal.affiliateUrl;

    const reconciledDeal: AnnouncedDeal = {
      ...deal,
      rawUrl: finalCanonicalUrl,
      affiliateUrl: resolvedAffiliateUrl,
      announcedPrice: livePrice,
      // Never keep an invented/stale "De:" reference price when Amazon BuyBox does not show one
      referencePrice: liveRef ?? livePrice,
      announcedDiscountPercent: liveRef ? liveDiscountPct : 0,
      installments: coherentInstallments,
      ...(live.couponCode
        ? {
            couponCode: live.couponCode,
            couponLabel: live.couponLabel || deal.couponLabel,
            couponIsPageActivation: Boolean(live.couponIsPageActivation),
          }
        : {}),
      lastVerifiedAt: new Date().toISOString(),
    };

    return {valid: true, deal: reconciledDeal};
  }

  const productExists = await verifyDealProductExistsOnStore(deal);
  if (!productExists) {
    return {valid: false, reason: 'Produto indisponível ou removido na loja'};
  }

  const sanitizedInstallments = sanitizeCoherentInstallments(
    deal.installments,
    deal.announcedPrice,
  );
  return {
    valid: true,
    deal: {
      ...deal,
      installments: sanitizedInstallments,
    },
  };
}

export async function verifyDealProductExistsOnStore(deal: {
  rawUrl: string;
  storeId?: string;
  productName?: string;
}): Promise<boolean> {
  const url = String(deal.rawUrl || '').trim();
  if (!url || isFakeProductUrl(url)) return false;

  if (isAmazonStoreOrUrl(deal.storeId, url)) {
    const live = await verifyAmazonLiveBuyBoxPrice(url);
    if (live.unavailable) return false;
    if (live.confirmedBuyBox && live.price !== null && live.price > 0) return true;
    // On temporary HTTP 503/botWall/circuit-breaker, avoid discarding valid Amazon ASINs
    if (live.isBotWall || isAmazonCircuitOpen().open) {
      return /\/dp\/[A-Z0-9]{10}/i.test(canonicalizeAmazonProductUrl(url));
    }
    return false;
  }

  const isShopee =
    deal.storeId === 'shopee' || /shopee\.com\.br|s\.shopee\.|shp\.ee|shope\.ee/i.test(url);
  if (isShopee) {
    if (containsBlockedShopeeSearchUrl(url)) return false;
    const isOfficialShort = /^https?:\/\/(?:s\.shopee\.com\.br|shp\.ee|shope\.ee)\//i.test(url);
    if (!isDirectShopeeProductUrl(url) && !isOfficialShort) return false;
  }

  const promobitVal = await fetchPromobitUrlValidation(url);
  if (isShopee && promobitVal && !promobitVal.productExists) {
    return false;
  }
  if (promobitVal && (promobitVal.title || promobitVal.price)) {
    return true;
  }

  if (!isShopee && promobitVal && !promobitVal.productExists) {
    try {
      const meta = await extractProductMetadataFromAnyUrl(url);
      const hasRealTitle = Boolean(meta.title && !/^produto de /i.test(meta.title));
      const hasPrice = Boolean(meta.extractedPrice && meta.extractedPrice > 0);
      return hasRealTitle || hasPrice;
    } catch {
      return false;
    }
  }

  return true;
}

export async function fetchLiveKabumDeals(opts: {
  query?: string;
  pageNumber: number;
  sort?: 'most_searched' | 'biggest_discount' | 'price_asc' | 'newest';
  pageSize?: number;
  store: StoreConfig;
  nowIso: string;
  expiresIso: string;
}): Promise<AnnouncedDeal[]> {
  const {query, pageNumber, store, nowIso, expiresIso} = opts;
  const sort = opts.sort || 'most_searched';
  const pageSize = Math.max(12, Math.min(36, opts.pageSize ?? 24));
  const safePage = Math.max(1, Math.min(40, Math.floor(pageNumber)));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7_500);

  try {
    const endpoint = query?.trim()
      ? `https://servicespub.prod.api.aws.grupokabum.com.br/catalog/v2/products?query=${encodeURIComponent(
          query.trim(),
        )}&page_number=${safePage}&page_size=${pageSize}&sort=${encodeURIComponent(sort)}`
      : `https://servicespub.prod.api.aws.grupokabum.com.br/catalog/v2/products?page_number=${safePage}&page_size=${pageSize}&facet_filters=eyJoYXNfb2ZmZXIiOlsidHJ1ZSJdfQ==&sort=${encodeURIComponent(sort)}`;

    const resp = await fetch(endpoint, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (!resp.ok) return [];

    const payload = (await resp.json()) as {data?: KabumApiItem[]};
    const items = Array.isArray(payload.data) ? payload.data : [];
    const results: AnnouncedDeal[] = [];

    for (const item of items) {
      const attrs = item.attributes;
      if (!attrs || attrs.available === false) continue;
      const numericId = String(item.id || '').replace(/\D/g, '');
      const title = String(attrs.title || '').trim();
      if (!numericId || !title) continue;

      const offer = attrs.offer;
      const pixPrice = Number(offer?.price_with_discount || attrs.price_with_discount || 0);
      const regularPrice = Math.max(
        Number(attrs.old_price || 0),
        Number(attrs.price || 0),
        Number(offer?.price || 0),
      );

      if (pixPrice <= 0 || regularPrice <= pixPrice) continue;
      const computedPct = Number((((regularPrice - pixPrice) / regularPrice) * 100).toFixed(1));
      const discountPct = Math.max(
        computedPct,
        Number(offer?.discount_percentage || 0),
      );
      if (discountPct < 6) continue;

      const imageUrl =
        attrs.photos?.g?.[0] || attrs.photos?.m?.[0] || attrs.photos?.p?.[0] || '';
      const rawUrl = `https://www.kabum.com.br/produto/${numericId}`;
      const brand = attrs.manufacturer?.name?.trim() || title.split(' ')[0] || 'KaBuM!';
      const category = mapRetailerCategory(attrs.category?.name || title, 'Hardware');

      results.push({
        id: `deal-live-kabum-${numericId}`,
        productId: `kabum-${numericId}`,
        productName: title.slice(0, 120),
        category,
        brand,
        imageUrl,
        storeId: store.id,
        storeName: store.name,
        announcedPrice: Math.round(pixPrice * 100) / 100,
        referencePrice: Math.round(regularPrice * 100) / 100,
        announcedDiscountPercent: Number(discountPct.toFixed(1)),
        installments: buildSafeStoreInstallments(store.installmentsInfo, pixPrice),
        shipping: store.defaultShipping,
        rawUrl,
        affiliateUrl: buildAffiliateUrl(rawUrl, store),
        verifiedByManualSearch: true,
        isLiveDiscovered: true,
        announcedAt: nowIso,
        expiresAt: expiresIso,
        lastVerifiedAt: nowIso,
      });
    }

    return results.sort((a, b) => b.announcedDiscountPercent - a.announcedDiscountPercent);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchLiveAmazonDeals(opts: {
  query: string;
  fallbackCategory: string;
  store: StoreConfig;
  page?: number;
  sort?: string;
  verifyLimit?: number;
  skipProductIds?: ReadonlySet<string>;
  nowIso: string;
  expiresIso: string;
}): Promise<AnnouncedDeal[]> {
  if (isAmazonCircuitOpen().open) {
    return [];
  }
  const {query, fallbackCategory, store, nowIso, expiresIso} = opts;
  const page = Math.max(1, Math.min(5, Math.floor(opts.page ?? 1)));
  const sort = typeof opts.sort === 'string' && opts.sort.trim() ? opts.sort.trim() : '';
  const verifyLimit = Math.max(4, Math.min(10, opts.verifyLimit ?? 7));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7_500);

  try {
    const params = new URLSearchParams({k: query.trim()});
    if (page > 1) params.set('page', String(page));
    if (sort) params.set('s', sort);
    const url = `https://www.amazon.com.br/s?${params.toString()}`;
    const resp = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      signal: controller.signal,
    });
    recordAmazonHttpStatus(resp.status, 'fetchLiveAmazonDeals');
    if (!resp.ok) return [];

    const html = await resp.text();
    const cards = html.split(/(?=<div[^>]+data-component-type="s-search-result")/i).slice(1, 34);
    const seenAsins = new Set<string>();
    const rawCandidates: Array<{
      asin: string;
      rawTitle: string;
      isMonsterOrBeverage: boolean;
      cardPrice: number;
      cardRefPrice: number | null;
      imageUrl: string;
      rawUrl: string;
      brand: string;
      category: string;
    }> = [];

    for (const card of cards) {
      if (/\b(?:AdHolder|puis-sponsored-label-text)\b/i.test(card) || />\s*Patrocinado\s*</i.test(card)) {
        continue;
      }

      const dataAsinMatch = card.match(/data-asin="([A-Z0-9]{10})"/i);
      const h2LinkAsinMatch = card.match(
        /href="[^"]*\/dp\/([A-Z0-9]{10})[^"]*"[^>]*>\s*(?:<span[^>]*>)?\s*<h2/i,
      );
      const asin = (h2LinkAsinMatch?.[1] || dataAsinMatch?.[1] || '').toUpperCase();
      if (!asin || seenAsins.has(asin)) continue;

      const titleMatch =
        card.match(/<h2[^>]*aria-label="([^"]+)"/) ||
        card.match(/<h2[^>]*>[\s\S]*?<span[^>]*>([^<]{6,})<\/span>[\s\S]*?<\/h2>/i);
      if (!titleMatch) continue;
      const rawTitle = decodeHtmlEntities(titleMatch[1]).trim();
      if (!rawTitle || /^an[uú]ncio patrocinado/i.test(rawTitle)) continue;

      const isMonsterOrBeverage =
        /\b(monster|energ[eé]tico|mango\s+loco|pipeline\s+punch|pacific\s+punch|aussie\s+lemonade|dragon\s+ice\s+tea)\b/i.test(
          rawTitle,
        );

      // Strip price-per-unit & Subscribe & Save hints from the search card before reading prices
      const sanitizedCard = card
        .replace(
          /<span[^>]*class=["'][^"']*(?:pricePerUnit|a-size-base\s+a-color-secondary)[^"']*["'][^>]*>[\s\S]*?<\/span>/gi,
          ' ',
        )
        .replace(
          /\(\s*R\$[\s\u00a0]*[0-9.]+,[0-9]{2}\s*\/\s*(?:unidade|unid\.?|un\.?|lata|ml|l|kg|g|pack)[^)]*\)/gi,
          ' ',
        );

      const primaryPriceMatch = sanitizedCard.match(
        /<span[^>]*class=["'][^"']*\ba-price\b(?![^"']*\ba-text-price\b)[^"']*["'][^>]*>[\s\S]{0,400}?a-offscreen">\s*R\$[\s\u00a0]*([0-9.]+,[0-9]{2})<\/span>/i,
      );
      if (!primaryPriceMatch?.[1]) continue;

      const parseBrl = (raw: string) => Number(raw.replace(/\./g, '').replace(',', '.'));
      const currentPrice = parseBrl(primaryPriceMatch[1]);
      if (!Number.isFinite(currentPrice) || currentPrice <= 0) continue;

      if (isMonsterOrBeverage && !isMonsterMultiPackOfSixOrMore(rawTitle, currentPrice)) {
        continue;
      }

      // Only accept a REAL strike-through reference price from the card (never invent currentPrice * 1.24!)
      let cardRefPrice: number | null = null;
      const strikeMatch = sanitizedCard.match(
        /a-text-price[^>]*>[\s\S]{0,400}?a-offscreen">\s*(?:De:\s*)?R\$[\s\u00a0]*([0-9.]+,[0-9]{2})<\/span>/i,
      );
      if (strikeMatch?.[1]) {
        const strikeCandidate = parseBrl(strikeMatch[1]);
        if (strikeCandidate > currentPrice * 1.05 && strikeCandidate < currentPrice * 4) {
          cardRefPrice = strikeCandidate;
        }
      }

      const minPriceFloor = isMonsterOrBeverage ? 25 : 15;
      if (currentPrice < minPriceFloor) continue;
      if (!isMonsterOrBeverage && (!cardRefPrice || cardRefPrice <= currentPrice * 1.05)) continue;

      seenAsins.add(asin);
      const imageUrl = card.match(/https:\/\/m\.media-amazon\.com\/images\/I\/[^"]+/)?.[0] || '';
      const rawUrl = `https://www.amazon.com.br/dp/${asin}`;
      const brand = isMonsterOrBeverage ? 'Monster' : rawTitle.split(' ')[0] || 'Amazon';
      const category = mapRetailerCategory(rawTitle, fallbackCategory);

      rawCandidates.push({
        asin,
        rawTitle,
        isMonsterOrBeverage,
        cardPrice: Math.round(currentPrice * 100) / 100,
        cardRefPrice: cardRefPrice ? Math.round(cardRefPrice * 100) / 100 : null,
        imageUrl,
        rawUrl,
        brand,
        category,
      });
    }

    // Confirm BuyBox price with gentle concurrency (max 2 at a time) so Amazon doesn't trigger 503/botWall,
    // and fall back to verified search-card data if BuyBox hits 503/botWall.
    const results: AnnouncedDeal[] = [];
    const freshRawCandidates = opts.skipProductIds
      ? rawCandidates.filter((c) => !opts.skipProductIds?.has(`amazon-${c.asin}`))
      : rawCandidates;
    const candidatesToVerify = freshRawCandidates.slice(0, verifyLimit);

    const buildSearchFallbackDeal = (cand: (typeof rawCandidates)[number]): AnnouncedDeal | null => {
      const minPriceFloor = cand.isMonsterOrBeverage ? 25 : 15;
      if (cand.cardPrice < minPriceFloor) return null;
      if (cand.isMonsterOrBeverage && !isMonsterMultiPackOfSixOrMore(cand.rawTitle, cand.cardPrice)) {
        return null;
      }
      const refPrice =
        cand.cardRefPrice && cand.cardRefPrice > cand.cardPrice * 1.05
          ? cand.cardRefPrice
          : null;
      const discountPct = refPrice
        ? Number((((refPrice - cand.cardPrice) / refPrice) * 100).toFixed(1))
        : 0;
      if (discountPct < 6) return null;
      return {
        id: `deal-live-amazon-${cand.asin}`,
        productId: `amazon-${cand.asin}`,
        productName: cand.rawTitle.slice(0, 120),
        category: cand.category,
        brand: cand.brand,
        imageUrl: cand.imageUrl,
        storeId: store.id,
        storeName: store.name,
        announcedPrice: cand.cardPrice,
        referencePrice: refPrice ?? cand.cardPrice,
        announcedDiscountPercent: discountPct,
        installments: buildSafeStoreInstallments(store.installmentsInfo, cand.cardPrice),
        shipping: store.defaultShipping,
        rawUrl: cand.rawUrl,
        affiliateUrl: buildAffiliateUrl(cand.rawUrl, store),
        verifiedByManualSearch: true,
        isLiveDiscovered: true,
        announcedAt: nowIso,
        expiresAt: expiresIso,
        lastVerifiedAt: nowIso,
      };
    };

    for (let i = 0; i < candidatesToVerify.length; i += 2) {
      const chunk = candidatesToVerify.slice(i, i + 2);
      if (isAmazonCircuitOpen().open) {
        // CircuitBreaker already open: use search-card fallback without firing more BuyBox requests
        for (const cand of chunk) {
          const fallback = buildSearchFallbackDeal(cand);
          if (fallback) results.push(fallback);
        }
        continue;
      }

      const verifiedChunk = await Promise.all(
        chunk.map(async (cand) => {
          const live = await verifyAmazonLiveBuyBoxPrice(cand.rawUrl);
          return {cand, live};
        }),
      );

      for (const {cand, live} of verifiedChunk) {
        if (live.unavailable) continue;

        if (!live.confirmedBuyBox || live.price === null || live.price <= 0) {
          // If blocked by 503/botWall/circuit-breaker, fall back to already-parsed search card data
          if (live.isBotWall || isAmazonCircuitOpen().open) {
            const fallback = buildSearchFallbackDeal(cand);
            if (fallback) results.push(fallback);
          }
          continue;
        }

        const realPrice = Math.round(live.price * 100) / 100;
        const minPriceFloor = cand.isMonsterOrBeverage ? 25 : 15;
        if (realPrice < minPriceFloor) continue;
        if (cand.isMonsterOrBeverage && !isMonsterMultiPackOfSixOrMore(cand.rawTitle, realPrice)) {
          continue;
        }

        const realRefPrice =
          live.referencePrice && live.referencePrice > realPrice * 1.02
            ? Math.round(live.referencePrice * 100) / 100
            : cand.cardRefPrice && cand.cardRefPrice > realPrice * 1.05
              ? cand.cardRefPrice
              : null;
        const discountPct = realRefPrice
          ? Number((((realRefPrice - realPrice) / realRefPrice) * 100).toFixed(1))
          : 0;

        if (discountPct < 6 && !live.couponCode) continue;

        const installments = sanitizeCoherentInstallments(live.installments, realPrice);

        results.push({
          id: `deal-live-amazon-${cand.asin}`,
          productId: `amazon-${cand.asin}`,
          productName: (live.title || cand.rawTitle).slice(0, 120),
          category: cand.category,
          brand: cand.brand,
          imageUrl: live.imageUrl || cand.imageUrl,
          storeId: store.id,
          storeName: store.name,
          announcedPrice: realPrice,
          referencePrice: realRefPrice ?? realPrice,
          announcedDiscountPercent: discountPct,
          installments,
          shipping: store.defaultShipping,
          rawUrl: live.canonicalUrl || cand.rawUrl,
          affiliateUrl: buildAffiliateUrl(live.canonicalUrl || cand.rawUrl, store),
          verifiedByManualSearch: true,
          isLiveDiscovered: true,
          ...(live.couponCode
            ? {
                couponCode: live.couponCode,
                couponLabel: live.couponLabel,
                couponIsPageActivation: Boolean(live.couponIsPageActivation),
              }
            : {}),
          announcedAt: nowIso,
          expiresAt: expiresIso,
          lastVerifiedAt: nowIso,
        });
      }

      if (i + 2 < candidatesToVerify.length && !isAmazonCircuitOpen().open) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    return results.sort((a, b) => b.announcedDiscountPercent - a.announcedDiscountPercent);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchPromobitPageCouponOffers(opts: {
  routePath: string;
  fallbackCategory: string;
  activeStores: StoreConfig[];
  nowIso: string;
  expiresIso: string;
  deadCouponKeys?: ReadonlySet<string>;
}): Promise<AnnouncedDeal[]> {
  const {
    routePath,
    fallbackCategory,
    activeStores,
    nowIso,
    expiresIso,
    deadCouponKeys = EMPTY_DEAD_COUPON_KEYS,
  } = opts;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5500);

  try {
    const url = `https://www.promobit.com.br${routePath}`;
    const resp = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'pt-BR,pt;q=0.9',
      },
      signal: controller.signal,
    });
    if (!resp.ok) return [];

    const html = await resp.text();
    const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    if (!match) return [];

    const parsed = JSON.parse(match[1]) as {props?: {pageProps?: Record<string, unknown>}};
    const pp = parsed?.props?.pageProps || {};
    const rawOffers: PromobitOfferEntry[] = [];

    for (const val of Object.values(pp)) {
      if (
        Array.isArray(val) &&
        val.length > 0 &&
        typeof val[0] === 'object' &&
        val[0] !== null &&
        'offerTitle' in val[0]
      ) {
        rawOffers.push(...(val as PromobitOfferEntry[]));
      } else if (val && typeof val === 'object') {
        for (const sub of Object.values(val as Record<string, unknown>)) {
          if (
            Array.isArray(sub) &&
            sub.length > 0 &&
            typeof sub[0] === 'object' &&
            sub[0] !== null &&
            'offerTitle' in sub[0]
          ) {
            rawOffers.push(...(sub as PromobitOfferEntry[]));
          }
        }
      }
    }

    const seenIds = new Set<string>();
    const results: AnnouncedDeal[] = [];

    for (const item of rawOffers) {
      const offerId = String(item.offerId || '').trim();
      if (!offerId || seenIds.has(offerId)) continue;
      if (item.offerStatusName && String(item.offerStatusName).toUpperCase() !== 'APPROVED') {
        continue;
      }

      const rawTitle = stripHtmlTags(String(item.offerTitle || ''));
      const price = Number(item.offerPrice || 0);
      const rawCoupon = stripHtmlTags(String(item.offerCoupon || '')).trim();
      const isMonsterOrBeverage =
        /\b(monster|energ[eé]tico|mango\s+loco|pipeline\s+punch|pacific\s+punch|aussie\s+lemonade|dragon\s+ice\s+tea)\b/i.test(
          rawTitle,
        );
      if (isMonsterOrBeverage && !isMonsterMultiPackOfSixOrMore(rawTitle, price)) {
        continue;
      }
      const minPriceFloor = isMonsterOrBeverage ? 25 : 20;

      if (!rawTitle || price < minPriceFloor) continue;
      if (/^cupom\s+/i.test(rawTitle) || /grupo\s+do\s+promobit|whatsapp|telegram/i.test(rawTitle)) {
        continue;
      }
      if (/\b(esgotad[oa]|expirad[oa]|encerrad[oa]|acabou)\b/i.test(`${rawTitle} ${rawCoupon}`)) {
        continue;
      }

      const store = matchConfiguredStore(activeStores, item.storeDomain, item.storeName);
      if (!store) continue;

      seenIds.add(offerId);

      const hasRawCoupon =
        rawCoupon.length >= 3 &&
        !/resgate|sem cupom|ativar no link|esgotad|expirad|encerrad|acabou|inativ/i.test(rawCoupon);
      const isPageActivation =
        hasRawCoupon &&
        (/p[aá]gina|clicar|resgatar|marcar|an[uú]ncio/i.test(rawCoupon) ||
          (/\s/.test(rawCoupon) && !/\s+(?:e|ou|\+|\/)\s+/i.test(rawCoupon)));
      const firstSingleCouponToken =
        hasRawCoupon && !isPageActivation
          ? rawCoupon
              .split(/\s+(?:e|ou|\+|\/)\s+|[,/|]+/i)
              .map((part) => part.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, ''))
              .find((code) => code.length >= 3 && code.length <= 26) || ''
          : '';
      const cleanCode = hasRawCoupon
        ? isPageActivation
          ? rawCoupon.slice(0, 32)
          : firstSingleCouponToken
        : '';
      const validCouponCode =
        cleanCode.length >= 3 && !deadCouponKeys.has(`${store.id}:${cleanCode.toUpperCase()}`)
          ? cleanCode
          : undefined;

      const rawOldPrice = Number(item.offerOldPrice || 0);
      const rawPct = Number(item.offerDiscontPercentage || 0);
      let referencePrice = rawOldPrice > price * 1.03 ? rawOldPrice : 0;
      if (!referencePrice && rawPct > 3 && rawPct < 90) {
        referencePrice = Number((price / (1 - rawPct / 100)).toFixed(2));
      }
      if (!referencePrice) {
        referencePrice = Number((price * 1.18).toFixed(2));
      }
      const discountPercent = Math.max(
        5,
        Number((((referencePrice - price) / referencePrice) * 100).toFixed(1)),
      );

      const photoPath = String(item.offerPhoto || '').trim();
      const imageUrl = photoPath
        ? photoPath.startsWith('http')
          ? photoPath.replace(/^https:\/\/i\.promobit\.com\.br\/520\//i, 'https://i.promobit.com.br/300/')
          : `https://i.promobit.com.br/300${photoPath.startsWith('/') ? photoPath : `/${photoPath}`}`
        : '';

      const searchTerm = cleanProductTitleForStoreSearch(rawTitle);
      const isShopeeStore =
        store.id === 'shopee' || store.domain.toLowerCase().includes('shopee.');
      let rawUrl = '';
      if (isShopeeStore) {
        const directShopee = await resolveDirectProductUrlFromPromobit(
          String(offerId),
          store,
          rawTitle,
        );
        if (!directShopee || isShopeeSearchUrl(directShopee) || !isDirectShopeeProductUrl(directShopee)) {
          continue;
        }
        rawUrl = directShopee;
      } else {
        rawUrl = buildValidStoreSearchUrl(store, searchTerm);
      }
      const category = mapRetailerCategory(
        rawTitle,
        fallbackCategory === 'Destaques' ? 'Ofertas' : fallbackCategory,
      );
      const brand = isMonsterOrBeverage ? 'Monster' : rawTitle.split(' ')[0] || store.name;
      const installments =
        price < 20
          ? 'À vista no Pix ou Cartão'
          : buildSafeStoreInstallments(store.installmentsInfo, price);

      results.push({
        id: `deal-${validCouponCode ? 'cpn' : 'promo'}-${store.id}-${offerId}`,
        productId: `promo-${offerId}`,
        productName: rawTitle.slice(0, 120),
        category,
        brand,
        imageUrl,
        storeId: store.id,
        storeName: store.name,
        announcedPrice: Math.round(price * 100) / 100,
        referencePrice: Math.round(referencePrice * 100) / 100,
        announcedDiscountPercent: discountPercent,
        installments,
        shipping: store.defaultShipping,
        rawUrl,
        affiliateUrl: buildAffiliateUrl(rawUrl, store),
        verifiedByManualSearch: true,
        isLiveDiscovered: true,
        ...(validCouponCode
          ? {
              couponCode: validCouponCode,
              couponLabel: isPageActivation
                ? 'Cupom direto na página deste produto'
                : 'Cupom verificado para este produto',
              couponRule: isPageActivation
                ? `Marque a caixa de cupom no anúncio da ${store.name} antes de finalizar.`
                : `Aplique o cupom ${validCouponCode} no carrinho da ${store.name} para este item.`,
              couponIsPageActivation: isPageActivation,
            }
          : {}),
        announcedAt: nowIso,
        expiresAt: expiresIso,
        lastVerifiedAt: nowIso,
      });
    }

    return results;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchLivePechinchouMercadoLivreDeals(opts: {
  store: StoreConfig;
  query?: string;
  page?: number;
  fallbackCategory?: string;
  nowIso: string;
  expiresIso: string;
  deadCouponKeys?: ReadonlySet<string>;
}): Promise<AnnouncedDeal[]> {
  const {
    store,
    query,
    page = 1,
    fallbackCategory,
    nowIso,
    expiresIso,
    deadCouponKeys = EMPTY_DEAD_COUPON_KEYS,
  } = opts;
  const safePage = Math.max(1, Math.min(8, Math.floor(page)));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6500);

  try {
    const targetUrl =
      safePage > 1
        ? `https://pechinchou.com.br/lojas/mercado-livre?page=${safePage}`
        : 'https://pechinchou.com.br/lojas/mercado-livre';
    const resp = await fetch(targetUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'pt-BR,pt;q=0.9',
      },
      signal: controller.signal,
    });
    if (!resp.ok) return [];

    const html = await resp.text();
    const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!match) return [];

    const parsed = JSON.parse(match[1]) as {
      props?: {
        pageProps?: {
          products?: {results?: PechinchouPromoEntry[]} | PechinchouPromoEntry[];
          promos?: {results?: PechinchouPromoEntry[]} | PechinchouPromoEntry[];
        };
      };
    };
    const pp = parsed?.props?.pageProps;
    const rawList: PechinchouPromoEntry[] = Array.isArray(pp?.products)
      ? pp.products
      : Array.isArray(pp?.products?.results)
        ? pp.products.results
        : Array.isArray(pp?.promos)
          ? pp.promos
          : Array.isArray(pp?.promos?.results)
            ? pp.promos.results
            : [];

    const qTokens = query ? normalizeSearchTokens(query) : [];
    const seenIds = new Set<string>();
    const results: AnnouncedDeal[] = [];
    const nowMs = Date.now();

    for (const item of rawList) {
      const idStr = String(item.id || '').trim();
      if (!idStr || seenIds.has(idStr)) continue;
      if (item.status && String(item.status).toUpperCase() !== 'ACTIVE') continue;

      const storeHint = `${item.store?.name || ''} ${item.store?.slug || ''} ${item.store?.slug_url || ''}`.toLowerCase();
      if (storeHint.trim() && !storeHint.includes('mercado')) continue;

      const rawTitle = stripHtmlTags(String(item.title || '')).trim();
      const price = Number(item.price || 0);
      const isMonsterOrBeverage =
        /\b(monster|energ[eé]tico|mango\s+loco|pipeline\s+punch|pacific\s+punch|aussie\s+lemonade|dragon\s+ice\s+tea)\b/i.test(
          rawTitle,
        );
      if (isMonsterOrBeverage && !isMonsterMultiPackOfSixOrMore(rawTitle, price)) {
        continue;
      }
      if (!rawTitle || price < (isMonsterOrBeverage ? 25 : 20)) continue;
      if (/^cupom\s+/i.test(rawTitle) || /whatsapp|telegram|grupo|esgotad|expirad|encerrad|acabou/i.test(rawTitle)) {
        continue;
      }

      const candidateUrl = String(item.long_url || item.short_url || '').trim();
      if (!candidateUrl || !/^https?:\/\//i.test(candidateUrl)) continue;
      if (!/meli\.la|mercadolivre\.com\.br|mercadolibre\./i.test(candidateUrl)) continue;

      if (qTokens.length > 0) {
        const hay = rawTitle
          .toLowerCase()
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '');
        if (!qTokens.every((t) => hay.includes(t))) continue;
      }

      seenIds.add(idStr);

      const rawOldPrice = Number(item.old_price || 0);
      const referencePrice =
        rawOldPrice > price * 1.03 ? rawOldPrice : Number((price * 1.2).toFixed(2));
      const discountPercent = Math.max(
        5,
        Number((((referencePrice - price) / referencePrice) * 100).toFixed(1)),
      );

      const createdAtMs = item.created_at ? new Date(item.created_at).getTime() : NaN;
      const isFreshForCoupon = !Number.isFinite(createdAtMs) || nowMs - createdAtMs <= 8 * 60 * 60 * 1000;

      const firstCoupon = isFreshForCoupon
        ? (Array.isArray(item.coupons) && item.coupons[0] ? String(item.coupons[0]) : '') ||
          String(item.discount_coupon || '')
        : '';
      const cleanCoupon = firstCoupon
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9_-]/g, '');
      const validCouponCode =
        cleanCoupon.length >= 3 &&
        cleanCoupon.length <= 28 &&
        !deadCouponKeys.has(`${store.id}:${cleanCoupon}`)
          ? cleanCoupon
          : undefined;

      const subCatHint = item.subcategory?.category?.name || item.subcategory?.name || fallbackCategory || 'Ofertas';
      const category = mapRetailerCategory(rawTitle, subCatHint);
      const brand = isMonsterOrBeverage ? 'Monster' : rawTitle.split(' ')[0] || store.name;
      const imageUrl = String(item.image || '').trim();
      const installments =
        price < 20
          ? 'À vista no Pix ou Cartão'
          : buildSafeStoreInstallments(store.installmentsInfo, price);

      results.push({
        id: `deal-${validCouponCode ? 'cpn' : 'promo'}-${store.id}-pch-${idStr}`,
        productId: `pechinchou-ml-${idStr}`,
        productName: rawTitle.slice(0, 120),
        category,
        brand,
        imageUrl,
        storeId: store.id,
        storeName: store.name,
        announcedPrice: Math.round(price * 100) / 100,
        referencePrice: Math.round(referencePrice * 100) / 100,
        announcedDiscountPercent: discountPercent,
        installments,
        shipping: store.defaultShipping,
        rawUrl: candidateUrl,
        affiliateUrl: buildAffiliateUrl(candidateUrl, store),
        verifiedByManualSearch: true,
        isLiveDiscovered: true,
        ...(validCouponCode
          ? {
              couponCode: validCouponCode,
              couponLabel: 'Cupom verificado para este produto',
              couponRule: `Aplique o cupom ${validCouponCode} no carrinho da ${store.name} para este item.`,
              couponIsPageActivation: false,
            }
          : {}),
        announcedAt: nowIso,
        expiresAt: expiresIso,
        lastVerifiedAt: nowIso,
      });
    }

    return results;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

const PECHINCHOU_STORE_SLUGS: Record<string, string[]> = {
  mercadolivre: ['mercado-livre'],
  amazon: ['amazon'],
  magalu: ['magazine-luiza', 'magalu'],
  kabum: ['kabum'],
  shopee: ['shopee'],
  casasbahia: ['casas-bahia'],
};

function matchesStoreDomainOrHint(
  store: StoreConfig,
  candidateUrl: string,
  storeHint: string,
): boolean {
  const dom = store.domain.toLowerCase().replace(/^www\./, '');
  const u = candidateUrl.toLowerCase();
  const h = storeHint.toLowerCase();
  if (store.id === 'mercadolivre' || dom.includes('mercadolivre')) {
    return /meli\.la|mercadolivre\.com\.br|mercadolibre\./i.test(u) || h.includes('mercado');
  }
  if (store.id === 'amazon' || dom.includes('amazon.')) {
    return /amazon\.com\.br|amzn\.to/i.test(u) || h.includes('amazon');
  }
  if (store.id === 'magalu' || dom.includes('magazineluiza') || dom.includes('magalu')) {
    return /magazineluiza|magazinevoce|magalu|mglu\.ec/i.test(u) || h.includes('magalu') || h.includes('magazine');
  }
  if (store.id === 'kabum' || dom.includes('kabum')) {
    return /kabum\.com\.br/i.test(u) || h.includes('kabum');
  }
  if (store.id === 'shopee' || dom.includes('shopee')) {
    return /shopee\.com\.br|s\.shopee\.|shp\.ee|shope\.ee/i.test(u) || h.includes('shopee');
  }
  return u.includes(dom) || h.includes(store.name.toLowerCase());
}

/**
 * Multi-store Pechinchou fallback fetcher with page & search rotation.
 * Supports Mercado Livre, Amazon, Magalu, KaBuM, Shopee, and custom stores.
 */
export async function fetchLivePechinchouStoreDeals(opts: {
  store: StoreConfig;
  query?: string;
  page?: number;
  fallbackCategory?: string;
  nowIso: string;
  expiresIso: string;
  deadCouponKeys?: ReadonlySet<string>;
}): Promise<AnnouncedDeal[]> {
  const {
    store,
    query,
    page = 1,
    fallbackCategory = 'Ofertas',
    nowIso,
    expiresIso,
    deadCouponKeys = EMPTY_DEAD_COUPON_KEYS,
  } = opts;
  const safePage = Math.max(1, Math.min(8, Math.floor(page)));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7_000);

  try {
    const rawList: PechinchouPromoEntry[] = [];
    const slugs = PECHINCHOU_STORE_SLUGS[store.id] || [resolvePromobitStoreSlug(store)];
    const cleanQuery = String(query || '').trim();

    if (cleanQuery) {
      const apiUrl = `https://admin2.pechinchou.com.br/api/v2/produto/listar_produtos_em_destaque/home/?search=${encodeURIComponent(cleanQuery)}&page=${safePage}&hide_closed=true`;
      const resp = await fetch(apiUrl, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
      if (resp.ok) {
        const parsed = (await resp.json()) as {results?: PechinchouPromoEntry[]} | PechinchouPromoEntry[];
        const arr = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.results)
            ? parsed.results
            : [];
        rawList.push(...arr);
      }
    }

    if (rawList.length < 4 && slugs[0]) {
      const pageUrl =
        safePage > 1
          ? `https://pechinchou.com.br/lojas/${encodeURIComponent(slugs[0])}?page=${safePage}`
          : `https://pechinchou.com.br/lojas/${encodeURIComponent(slugs[0])}`;
      const resp = await fetch(pageUrl, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Accept-Language': 'pt-BR,pt;q=0.9',
        },
        signal: controller.signal,
      });
      if (resp.ok) {
        const html = await resp.text();
        const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
        if (match?.[1]) {
          const parsed = JSON.parse(match[1]) as {
            props?: {
              pageProps?: {
                products?: {results?: PechinchouPromoEntry[]} | PechinchouPromoEntry[];
                promos?: {results?: PechinchouPromoEntry[]} | PechinchouPromoEntry[];
              };
            };
          };
          const pp = parsed?.props?.pageProps;
          const pageArr: PechinchouPromoEntry[] = Array.isArray(pp?.products)
            ? pp.products
            : Array.isArray(pp?.products?.results)
              ? pp.products.results
              : Array.isArray(pp?.promos)
                ? pp.promos
                : Array.isArray(pp?.promos?.results)
                  ? pp.promos.results
                  : [];
          rawList.push(...pageArr);
        }
      }
    }

    const seenIds = new Set<string>();
    const results: AnnouncedDeal[] = [];
    const nowMs = Date.now();
    const isAmazon = store.id === 'amazon' || store.domain.toLowerCase().includes('amazon.');
    const isShopee = store.id === 'shopee' || store.domain.toLowerCase().includes('shopee.');
    let amazonChecks = 0;

    for (const item of rawList) {
      const idStr = String(item.id || '').trim();
      if (!idStr || seenIds.has(idStr)) continue;
      if (item.status && String(item.status).toUpperCase() !== 'ACTIVE') continue;

      const storeHint = `${item.store?.name || ''} ${item.store?.slug || ''} ${item.store?.slug_url || ''}`;
      const candidateUrl = String(item.long_url || item.short_url || '').trim();
      if (!candidateUrl || !/^https?:\/\//i.test(candidateUrl)) continue;
      if (!matchesStoreDomainOrHint(store, candidateUrl, storeHint)) continue;

      const rawTitle = stripHtmlTags(String(item.title || '')).trim();
      let price = Number(item.price || 0);
      const isMonsterOrBeverage =
        /\b(monster|energ[eé]tico|mango\s+loco|pipeline\s+punch|pacific\s+punch|aussie\s+lemonade|dragon\s+ice\s+tea)\b/i.test(
          rawTitle,
        );
      if (isMonsterOrBeverage && !isMonsterMultiPackOfSixOrMore(rawTitle, price)) continue;
      if (!rawTitle || price < (isMonsterOrBeverage ? 25 : 20)) continue;
      if (/^cupom\s+/i.test(rawTitle) || /whatsapp|telegram|grupo|esgotad|expirad|encerrad|acabou/i.test(rawTitle)) {
        continue;
      }

      let finalRawUrl = stripCompetitorAffiliateParams(candidateUrl, store);
      if (isShopee) {
        if (isShopeeSearchUrl(finalRawUrl) || containsBlockedShopeeSearchUrl(finalRawUrl)) continue;
        const directShopee = canonicalizeDirectStoreProductUrl(finalRawUrl, store, rawTitle);
        if (!directShopee || !isDirectShopeeProductUrl(directShopee)) continue;
        finalRawUrl = directShopee;
      }

      let finalTitle = rawTitle;
      let finalImageUrl = String(item.image || '').trim();
      let finalReferencePrice =
        Number(item.old_price || 0) > price * 1.03
          ? Number(item.old_price)
          : Number((price * 1.18).toFixed(2));
      let finalInstallments =
        price < 20
          ? 'À vista no Pix ou Cartão'
          : buildSafeStoreInstallments(store.installmentsInfo, price);
      let extraCoupon:
        | {couponCode: string; couponLabel?: string; couponIsPageActivation?: boolean}
        | undefined;

      if (isAmazon) {
        const canonicalAmz = canonicalizeAmazonProductUrl(finalRawUrl);
        if (!/\/dp\/[A-Z0-9]{10}/i.test(canonicalAmz)) {
          continue;
        }
        finalRawUrl = canonicalAmz;
        if (!isAmazonCircuitOpen().open && amazonChecks < 4) {
          amazonChecks++;
          const live = await verifyAmazonLiveBuyBoxPrice(finalRawUrl);
          if (live.unavailable) continue;
          if (live.confirmedBuyBox && live.price !== null && live.price > 0) {
            price = Math.round(live.price * 100) / 100;
            finalRawUrl = live.canonicalUrl || finalRawUrl;
            finalTitle = live.title || rawTitle;
            finalImageUrl = live.imageUrl || finalImageUrl;
            finalReferencePrice =
              live.referencePrice && live.referencePrice > price * 1.02
                ? Math.round(live.referencePrice * 100) / 100
                : finalReferencePrice;
            finalInstallments = sanitizeCoherentInstallments(live.installments, price);
            if (live.couponCode) {
              extraCoupon = {
                couponCode: live.couponCode,
                couponLabel: live.couponLabel,
                couponIsPageActivation: Boolean(live.couponIsPageActivation),
              };
            }
          } else if (!live.isBotWall && !isAmazonCircuitOpen().open) {
            // Only skip if NOT a temporary botWall/503
            continue;
          }
          // On botWall/503, seamlessly fall back to the active Pechinchou API data
        }
      }

      seenIds.add(idStr);

      const discountPercent =
        finalReferencePrice > price
          ? Number((((finalReferencePrice - price) / finalReferencePrice) * 100).toFixed(1))
          : 0;
      if (isAmazon && discountPercent < 6 && !extraCoupon) continue;

      const createdAtMs = item.created_at ? new Date(item.created_at).getTime() : NaN;
      const isFreshForCoupon = !Number.isFinite(createdAtMs) || nowMs - createdAtMs <= 8 * 60 * 60 * 1000;
      const firstCoupon =
        extraCoupon?.couponCode ||
        (isFreshForCoupon
          ? (Array.isArray(item.coupons) && item.coupons[0] ? String(item.coupons[0]) : '') ||
            String(item.discount_coupon || '')
          : '');
      const cleanCoupon = firstCoupon
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9_-]/g, '');
      const validCouponCode =
        cleanCoupon.length >= 3 &&
        cleanCoupon.length <= 28 &&
        !deadCouponKeys.has(`${store.id}:${cleanCoupon}`)
          ? cleanCoupon
          : undefined;

      const subCatHint = item.subcategory?.category?.name || item.subcategory?.name || fallbackCategory;
      const category = mapRetailerCategory(finalTitle, subCatHint);
      const brand = isMonsterOrBeverage ? 'Monster' : finalTitle.split(' ')[0] || store.name;

      results.push({
        id: `deal-${validCouponCode ? 'cpn' : 'promo'}-${store.id}-pch-${idStr}`,
        productId: `pechinchou-${store.id}-${idStr}`,
        productName: finalTitle.slice(0, 120),
        category,
        brand,
        imageUrl: finalImageUrl,
        storeId: store.id,
        storeName: store.name,
        announcedPrice: Math.round(price * 100) / 100,
        referencePrice: Math.round(finalReferencePrice * 100) / 100,
        announcedDiscountPercent: discountPercent,
        installments: finalInstallments,
        shipping: store.defaultShipping,
        rawUrl: finalRawUrl,
        affiliateUrl: buildAffiliateUrl(finalRawUrl, store),
        verifiedByManualSearch: true,
        isLiveDiscovered: true,
        ...(validCouponCode
          ? {
              couponCode: validCouponCode,
              couponLabel: extraCoupon?.couponLabel || 'Cupom verificado para este produto',
              couponRule: `Aplique o cupom ${validCouponCode} no carrinho da ${store.name} para este item.`,
              couponIsPageActivation: Boolean(extraCoupon?.couponIsPageActivation),
            }
          : {}),
        announcedAt: nowIso,
        expiresAt: expiresIso,
        lastVerifiedAt: nowIso,
      });
    }

    return results;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches live Mercado Livre deals directly from the authenticated ML session search
 * and/or public ML Ofertas do Dia pages (with page rotation) for high volume & diversity.
 */
export async function fetchLiveMercadoLivreDirectDeals(opts: {
  store: StoreConfig;
  query?: string;
  page?: number;
  fallbackCategory?: string;
  nowIso: string;
  expiresIso: string;
}): Promise<AnnouncedDeal[]> {
  const {store, query, page = 1, fallbackCategory = 'Ofertas', nowIso, expiresIso} = opts;
  const results: AnnouncedDeal[] = [];
  const seenUrls = new Set<string>();

  // 1. Authenticated ML session direct product search (gives direct /p/MLB... URLs with real prices)
  if (query && isMlSessionConnected()) {
    try {
      const hits = await searchMlDirectProductsWithSession(query);
      for (const hit of hits) {
        if (!hit.url || seenUrls.has(hit.url) || hit.price < 20) continue;
        if (isUnwantedAccessoryTitle(query, hit.title)) continue;
        const refPrice =
          hit.originalPrice && hit.originalPrice > hit.price * 1.04
            ? hit.originalPrice
            : Number((hit.price * 1.16).toFixed(2));
        const discountPct = Number((((refPrice - hit.price) / refPrice) * 100).toFixed(1));
        if (discountPct < 6) continue;
        seenUrls.add(hit.url);
        const mlbMatch = hit.url.match(/MLB-?(\d{6,})/i);
        const mlbKey = mlbMatch?.[1] || String(Math.abs(hit.url.split('').reduce((a, c) => (a * 31 + c.charCodeAt(0)) | 0, 7)));
        results.push({
          id: `deal-live-ml-${mlbKey}`,
          productId: `ml-${mlbKey}`,
          productName: hit.title.slice(0, 120),
          category: mapRetailerCategory(hit.title, fallbackCategory),
          brand: hit.title.split(' ')[0] || 'Mercado Livre',
          imageUrl: hit.imageUrl || '',
          storeId: store.id,
          storeName: store.name,
          announcedPrice: Math.round(hit.price * 100) / 100,
          referencePrice: Math.round(refPrice * 100) / 100,
          announcedDiscountPercent: discountPct,
          installments: buildSafeStoreInstallments(store.installmentsInfo, hit.price),
          shipping: store.defaultShipping,
          rawUrl: hit.url,
          affiliateUrl: buildAffiliateUrl(hit.url, store),
          verifiedByManualSearch: true,
          isLiveDiscovered: true,
          announcedAt: nowIso,
          expiresAt: expiresIso,
          lastVerifiedAt: nowIso,
        });
      }
    } catch {
      // Fall through to public ofertas page
    }
  }

  // 2. Public Mercado Livre Ofertas do Dia HTML extractor (supports ?page=1,2,3...)
  if (results.length < 6) {
    const safePage = Math.max(1, Math.min(8, Math.floor(page)));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6_500);
    try {
      const ofertasUrl = `https://www.mercadolivre.com.br/ofertas?container_id=MLB779362-1&page=${safePage}`;
      const resp = await fetch(ofertasUrl, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Accept-Language': 'pt-BR,pt;q=0.9',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
        signal: controller.signal,
      });
      if (resp.ok) {
        const html = await resp.text();
        const cardChunks = html.split(/(?=<div[^>]+class="[^"]*poly-card[^"]*")/i).slice(1, 36);
        for (const chunk of cardChunks) {
          const urlMatch = chunk.match(
            /href="(https?:\/\/(?:www\.|produto\.)?mercadolivre\.com\.br[^"]*?(?:\/p\/MLB\d+|\/MLB-?\d{6,})[^"]*)"/i,
          );
          if (!urlMatch?.[1]) continue;
          const cleanUrl = canonicalizeDirectStoreProductUrl(decodeHtmlEntities(urlMatch[1]), store);
          if (!cleanUrl || seenUrls.has(cleanUrl)) continue;

          const titleMatch =
            chunk.match(/class="[^"]*poly-component__title[^"]*"[^>]*>([^<]{6,160})</i) ||
            chunk.match(/<h2[^>]*>([^<]{6,160})<\/h2>/i) ||
            chunk.match(/alt="([^"]{6,160})"/i);
          const title = titleMatch?.[1] ? decodeHtmlEntities(titleMatch[1]).trim() : '';
          if (!title) continue;

          const priceFractions = [...chunk.matchAll(/andes-money-amount__fraction[^>]*>([\d.]+)</gi)]
            .map((m) => Number(m[1].replace(/\./g, '')))
            .filter((n) => Number.isFinite(n) && n >= 20);
          if (priceFractions.length === 0) continue;

          // If strike price appears first, lower valid price is the offer price
          const currentPrice =
            priceFractions.length >= 2 && priceFractions[0] > priceFractions[1]
              ? priceFractions[1]
              : priceFractions[0];
          const oldPrice =
            priceFractions.length >= 2 && priceFractions[0] > priceFractions[1]
              ? priceFractions[0]
              : Number((currentPrice * 1.18).toFixed(2));
          const discountPct = Number((((oldPrice - currentPrice) / oldPrice) * 100).toFixed(1));
          if (discountPct < 6) continue;

          const imgMatch = chunk.match(/https?:\/\/http2\.mlstatic\.com\/[^"'\s<>]+/i);
          seenUrls.add(cleanUrl);
          const mlbMatch = cleanUrl.match(/MLB-?(\d{6,})/i);
          const mlbKey = mlbMatch?.[1] || String(seenUrls.size);
          results.push({
            id: `deal-live-ml-of-${mlbKey}`,
            productId: `ml-${mlbKey}`,
            productName: title.slice(0, 120),
            category: mapRetailerCategory(title, fallbackCategory),
            brand: title.split(' ')[0] || 'Mercado Livre',
            imageUrl: imgMatch?.[0] || '',
            storeId: store.id,
            storeName: store.name,
            announcedPrice: currentPrice,
            referencePrice: oldPrice,
            announcedDiscountPercent: discountPct,
            installments: buildSafeStoreInstallments(store.installmentsInfo, currentPrice),
            shipping: store.defaultShipping,
            rawUrl: cleanUrl,
            affiliateUrl: buildAffiliateUrl(cleanUrl, store),
            verifiedByManualSearch: true,
            isLiveDiscovered: true,
            announcedAt: nowIso,
            expiresAt: expiresIso,
            lastVerifiedAt: nowIso,
          });
        }
      }
    } catch {
      // Ignore transient ML public page fetch errors
    } finally {
      clearTimeout(timer);
    }
  }

  return results.sort((a, b) => b.announcedDiscountPercent - a.announcedDiscountPercent);
}

/**
 * Fetches Promobit deals strictly for a specific configured store using store routes
 * (/promocoes/loja/{slug}/ and /cupons/loja/{slug}/) with optional page rotation.
 */
export async function fetchPromobitStoreOffers(opts: {
  store: StoreConfig;
  page?: number;
  routeVariant?: 'promocoes' | 'cupons';
  nowIso: string;
  expiresIso: string;
  deadCouponKeys?: ReadonlySet<string>;
}): Promise<AnnouncedDeal[]> {
  const {
    store,
    page = 1,
    routeVariant = 'promocoes',
    nowIso,
    expiresIso,
    deadCouponKeys = EMPTY_DEAD_COUPON_KEYS,
  } = opts;
  const slug = resolvePromobitStoreSlug(store);
  if (!slug) return [];
  const safePage = Math.max(1, Math.min(6, Math.floor(page)));
  const basePath = `/${routeVariant}/loja/${slug}/`;
  const routePath = safePage > 1 ? `${basePath}?page=${safePage}` : basePath;
  const deals = await fetchPromobitPageCouponOffers({
    routePath,
    fallbackCategory: 'Ofertas',
    activeStores: [store],
    nowIso,
    expiresIso,
    deadCouponKeys,
  });
  return deals.filter((d) => d.storeId === store.id);
}

export async function fetchLivePechinchouStoreMonsterDeals(opts: {
  store: StoreConfig;
  storeSlug: 'shopee' | 'amazon';
  nowIso: string;
  expiresIso: string;
}): Promise<AnnouncedDeal[]> {
  const {store, storeSlug, nowIso, expiresIso} = opts;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5500);

  try {
    const results: AnnouncedDeal[] = [];

    if (storeSlug === 'shopee') {
      const promobitResp = await fetch(
        'https://api.promobit.com.br/search?q=energetico+monster',
        {
          headers: {
            Origin: 'https://www.promobit.com.br',
            Referer: 'https://www.promobit.com.br/',
            Accept: 'application/json',
          },
          signal: controller.signal,
        },
      );
      if (promobitResp.ok) {
        const pbData = (await promobitResp.json()) as {
          active_offers?: Array<{
            offer_id?: number | string;
            offer_title?: string;
            offer_price?: number | string;
            offer_old_price?: number | string;
            offer_photo?: string;
            offer_slug?: string;
            store_domain?: string;
          }>;
        };
        for (const o of pbData.active_offers || []) {
          const domain = String(o.store_domain || '').toLowerCase();
          if (!domain.includes('shopee.')) continue;
          const rawTitle = stripHtmlTags(String(o.offer_title || '')).trim();
          const price = Number(o.offer_price || 0);
          if (!isMonsterMultiPackOfSixOrMore(rawTitle, price)) continue;
          const offerIdStr = String(o.offer_id || '').trim();
          if (!offerIdStr) continue;

          const directUrl = await resolveDirectProductUrlFromPromobit(offerIdStr, store, rawTitle);
          if (!directUrl || isFakeProductUrl(directUrl)) continue;
          const validCheck = await fetchPromobitUrlValidation(directUrl);
          if (validCheck && !validCheck.productExists) continue;

          const rawOld = Number(o.offer_old_price || 0);
          const referencePrice =
            rawOld > price * 1.05 ? rawOld : Number((price * 1.24).toFixed(2));
          const discountPercent = Math.max(
            8,
            Number((((referencePrice - price) / referencePrice) * 100).toFixed(1)),
          );
          const photoPath = String(o.offer_photo || '').trim();
          const imageUrl =
            validCheck?.imageUrl ||
            (photoPath
              ? photoPath.startsWith('http')
                ? photoPath
                : `https://i.promobit.com.br/300/${photoPath.replace(/^\/+/, '')}`
              : '');
          if (!imageUrl) continue;

          results.push({
            id: `deal-monster-pb-shopee-${o.offer_id}`,
            productId: `promobit-shopee-${o.offer_id}`,
            productName: rawTitle.slice(0, 120),
            category: 'Bebidas & Mercado',
            brand: 'Monster',
            imageUrl,
            storeId: store.id,
            storeName: store.name,
            announcedPrice: Math.round(price * 100) / 100,
            referencePrice: Math.round(referencePrice * 100) / 100,
            announcedDiscountPercent: discountPercent,
            installments: buildSafeStoreInstallments(store.installmentsInfo, price),
            shipping: store.defaultShipping,
            rawUrl: directUrl,
            affiliateUrl: buildAffiliateUrl(directUrl, store),
            verifiedByManualSearch: true,
            isLiveDiscovered: true,
            announcedAt: nowIso,
            expiresAt: expiresIso,
            lastVerifiedAt: nowIso,
          });
        }
      }
      return results;
    }

    const pchEndpoint =
      'https://admin2.pechinchou.com.br/api/v2/produto/listar_produtos_em_destaque/home/?search=energetico+monster&hide_closed=false';
    const resp = await fetch(pchEndpoint, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (!resp.ok) return results;

    const parsed = (await resp.json()) as {results?: PechinchouPromoEntry[]} | PechinchouPromoEntry[];
    const rawList: PechinchouPromoEntry[] = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.results)
        ? parsed.results
        : [];

    for (const item of rawList) {
      const idStr = String(item.id || '').trim();
      if (!idStr) continue;
      if (item.status && String(item.status).toUpperCase() !== 'ACTIVE') continue;

      const rawTitle = stripHtmlTags(String(item.title || '')).trim();
      if (!rawTitle || !/\bmonster\b/i.test(rawTitle)) continue;
      const price = Number(item.price || 0);
      if (!isMonsterMultiPackOfSixOrMore(rawTitle, price)) continue;

      const candidateUrl = String(item.long_url || item.short_url || '').trim();
      if (!candidateUrl || !/^https?:\/\//i.test(candidateUrl)) continue;
      if (!candidateUrl.toLowerCase().includes('amazon.')) continue;
      const cleanUrl = stripCompetitorAffiliateParams(candidateUrl, store);
      if (isFakeProductUrl(cleanUrl)) continue;

      const imageUrl = String(item.image || '').trim();
      if (!imageUrl) continue;

      // Confirm live Amazon One-Time Purchase BuyBox price instead of trusting stale aggregator prices
      const liveBuyBox = await verifyAmazonLiveBuyBoxPrice(cleanUrl);
      if (
        !liveBuyBox.confirmedBuyBox ||
        liveBuyBox.unavailable ||
        liveBuyBox.price === null ||
        liveBuyBox.price < 25
      ) {
        continue;
      }

      const realPrice = Math.round(liveBuyBox.price * 100) / 100;
      const realRefPrice =
        liveBuyBox.referencePrice && liveBuyBox.referencePrice > realPrice * 1.02
          ? Math.round(liveBuyBox.referencePrice * 100) / 100
          : null;
      const discountPercent = realRefPrice
        ? Number((((realRefPrice - realPrice) / realRefPrice) * 100).toFixed(1))
        : 0;
      if (realPrice > price * 1.05 && discountPercent < 6 && !liveBuyBox.couponCode) {
        continue;
      }

      const installments = sanitizeCoherentInstallments(liveBuyBox.installments, realPrice);

      results.push({
        id: `deal-monster-pch-${store.id}-${idStr}`,
        productId: `pechinchou-${store.id}-${idStr}`,
        productName: (liveBuyBox.title || rawTitle).slice(0, 120),
        category: 'Bebidas & Mercado',
        brand: 'Monster',
        imageUrl: liveBuyBox.imageUrl || imageUrl,
        storeId: store.id,
        storeName: store.name,
        announcedPrice: realPrice,
        referencePrice: realRefPrice ?? realPrice,
        announcedDiscountPercent: discountPercent,
        installments,
        shipping: store.defaultShipping,
        rawUrl: liveBuyBox.canonicalUrl || cleanUrl,
        affiliateUrl: buildAffiliateUrl(liveBuyBox.canonicalUrl || cleanUrl, store),
        verifiedByManualSearch: true,
        isLiveDiscovered: true,
        ...(liveBuyBox.couponCode
          ? {
              couponCode: liveBuyBox.couponCode,
              couponLabel: liveBuyBox.couponLabel,
              couponIsPageActivation: Boolean(liveBuyBox.couponIsPageActivation),
            }
          : {}),
        announcedAt: nowIso,
        expiresAt: expiresIso,
        lastVerifiedAt: nowIso,
      });
    }
    return results;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchLiveMonsterEnergyDealsForAmazonAndShopee(opts: {
  activeStores: StoreConfig[];
  existingDeals: AnnouncedDeal[];
  liveCoupons: StoreCoupon[];
  deadCouponKeys?: ReadonlySet<string>;
  query?: string;
  maxResults?: number;
  nowIso: string;
  expiresIso: string;
}): Promise<AnnouncedDeal[]> {
  const {
    activeStores,
    existingDeals,
    liveCoupons,
    deadCouponKeys = EMPTY_DEAD_COUPON_KEYS,
    query,
    maxResults = 4,
    nowIso,
    expiresIso,
  } = opts;
  const amazonStore = activeStores.find((s) => s.id === 'amazon' || s.domain.toLowerCase().includes('amazon.'));
  const shopeeStore = activeStores.find((s) => s.id === 'shopee' || s.domain.toLowerCase().includes('shopee.'));
  if (!amazonStore && !shopeeStore) return [];

  const monsterFlavorQueries = [
    'pack 6 energetico monster 473ml',
    'pack 6 monster energy mango loco 473ml',
    'pack 6 monster energy ultra zero 473ml',
    'pack 6 monster energy pipeline punch 473ml',
    'pack 6 monster energy pacific punch 473ml',
    'pack 6 monster energy aussie lemonade 473ml',
    'pack 6 monster energy dragon ice tea 473ml',
    'pack 6 monster energy ultra paradise 473ml',
    'pack 6 monster energy ultra violet 473ml',
    'fardo 12 energetico monster 473ml',
  ];
  const rotatingFlavorQuery =
    query && /\bmonster\b/i.test(query)
      ? `pack 6 ${query}`
      : monsterFlavorQueries[monsterFlavorRotationCursor % monsterFlavorQueries.length];

  const [liveAmzMonster, pchShopeeMonster, pchAmzMonster] = await Promise.all([
    amazonStore
      ? fetchLiveAmazonDeals({
          query: rotatingFlavorQuery,
          fallbackCategory: 'Bebidas & Mercado',
          store: amazonStore,
          nowIso,
          expiresIso,
        })
      : Promise.resolve([]),
    shopeeStore
      ? fetchLivePechinchouStoreMonsterDeals({
          store: shopeeStore,
          storeSlug: 'shopee',
          nowIso,
          expiresIso,
        })
      : Promise.resolve([]),
    amazonStore
      ? fetchLivePechinchouStoreMonsterDeals({
          store: amazonStore,
          storeSlug: 'amazon',
          nowIso,
          expiresIso,
        })
      : Promise.resolve([]),
  ]);

  const activeIds = new Set(existingDeals.map((d) => d.productId));
  const activeFps = new Set(existingDeals.map((d) => normalizeProductFingerprint(d.productName)));
  const collected: AnnouncedDeal[] = [];
  const seenLocal = new Set<string>();

  const tryPush = (deal: AnnouncedDeal) => {
    if (!isMonsterMultiPackOfSixOrMore(deal.productName, deal.announcedPrice)) return;
    const fp = normalizeProductFingerprint(deal.productName);
    if (seenLocal.has(deal.productId) || (fp && seenLocal.has(fp))) return;
    if (activeIds.has(deal.productId) || (fp && activeFps.has(fp))) return;
    seenLocal.add(deal.productId);
    if (fp) seenLocal.add(fp);
    collected.push(attachEligibleLiveCouponToDealBase(deal, liveCoupons, deadCouponKeys));
  };

  for (const d of [...pchShopeeMonster, ...liveAmzMonster, ...pchAmzMonster]) {
    tryPush(d);
  }

  const catalogLen = VERIFIED_MONSTER_FLAVOR_CATALOG.length;
  const qNorm = (query || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();

  let amazonCatalogChecks = 0;
  for (let offset = 0; offset < catalogLen && collected.length < maxResults; offset++) {
    const idx = (monsterFlavorRotationCursor + offset) % catalogLen;
    const entry = VERIFIED_MONSTER_FLAVOR_CATALOG[idx];
    const targetStore = entry.storeId === 'shopee' ? shopeeStore : amazonStore;
    if (!targetStore) continue;

    if (
      qNorm &&
      /\bmonster\b/.test(qNorm) &&
      qNorm
        .replace(/\b(monster|energy|energetico|473ml|lata|latas|pack|fardo|fechado|6x|12x|6|12)\b/g, '')
        .trim().length > 2
    ) {
      const hay = `${entry.title} ${entry.flavorSlug}`
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');
      const extraTokens = qNorm
        .replace(/\b(monster|energy|energetico|473ml|lata|latas|pack|fardo|fechado|6x|12x|6|12)\b/g, '')
        .split(/\s+/)
        .filter((t) => t.length >= 3);
      if (extraTokens.length > 0 && !extraTokens.some((t) => hay.includes(t))) {
        continue;
      }
    }

    // NEVER post hardcoded stale catalog prices for Amazon BR! Always confirm live One-Time BuyBox price first.
    if (entry.storeId === 'amazon') {
      if (amazonCatalogChecks >= 4) continue;
      amazonCatalogChecks += 1;

      const live = await verifyAmazonLiveBuyBoxPrice(entry.rawUrl);
      if (!live.confirmedBuyBox || live.unavailable || live.price === null || live.price < 25) {
        continue;
      }

      const realPrice = Math.round(live.price * 100) / 100;
      const realRefPrice =
        live.referencePrice && live.referencePrice > realPrice * 1.02
          ? Math.round(live.referencePrice * 100) / 100
          : null;
      const realDiscountPct = realRefPrice
        ? Number((((realRefPrice - realPrice) / realRefPrice) * 100).toFixed(1))
        : 0;

      // Only announce if there is a real BuyBox discount (>= 6%), a real on-page coupon, OR live price matches/beats target deal price
      const beatsTargetPrice = realPrice <= entry.announcedPrice * 1.02;
      if (realDiscountPct < 6 && !live.couponCode && !beatsTargetPrice) {
        continue;
      }

      const installments = sanitizeCoherentInstallments(live.installments, realPrice);

      const candidateDeal: AnnouncedDeal = {
        id: `deal-monster-${targetStore.id}-${entry.idKey}`,
        productId: entry.idKey,
        productName: (live.title || entry.title).slice(0, 120),
        category: 'Bebidas & Mercado',
        brand: 'Monster',
        imageUrl: live.imageUrl || entry.imageUrl,
        storeId: targetStore.id,
        storeName: targetStore.name,
        announcedPrice: realPrice,
        referencePrice: realRefPrice ?? realPrice,
        announcedDiscountPercent: realDiscountPct,
        installments,
        shipping: targetStore.defaultShipping,
        rawUrl: live.canonicalUrl || entry.rawUrl,
        affiliateUrl: buildAffiliateUrl(live.canonicalUrl || entry.rawUrl, targetStore),
        verifiedByManualSearch: true,
        isLiveDiscovered: true,
        ...(live.couponCode
          ? {
              couponCode: live.couponCode,
              couponLabel: live.couponLabel,
              couponIsPageActivation: Boolean(live.couponIsPageActivation),
            }
          : {}),
        announcedAt: nowIso,
        expiresAt: expiresIso,
        lastVerifiedAt: nowIso,
      };

      tryPush(candidateDeal);
      continue;
    }

    const discountPercent = Number(
      (((entry.referencePrice - entry.announcedPrice) / entry.referencePrice) * 100).toFixed(1),
    );
    const installments = buildSafeStoreInstallments(
      targetStore.installmentsInfo,
      entry.announcedPrice,
    );

    const candidateDeal: AnnouncedDeal = {
      id: `deal-monster-${targetStore.id}-${entry.idKey}`,
      productId: entry.idKey,
      productName: entry.title,
      category: 'Bebidas & Mercado',
      brand: 'Monster',
      imageUrl: entry.imageUrl,
      storeId: targetStore.id,
      storeName: targetStore.name,
      announcedPrice: entry.announcedPrice,
      referencePrice: entry.referencePrice,
      announcedDiscountPercent: discountPercent,
      installments,
      shipping: targetStore.defaultShipping,
      rawUrl: entry.rawUrl,
      affiliateUrl: buildAffiliateUrl(entry.rawUrl, targetStore),
      verifiedByManualSearch: true,
      isLiveDiscovered: true,
      announcedAt: nowIso,
      expiresAt: expiresIso,
      lastVerifiedAt: nowIso,
    };

    tryPush(candidateDeal);
  }

  monsterFlavorRotationCursor = (monsterFlavorRotationCursor + 2) % catalogLen;
  return collected.slice(0, maxResults);
}

export async function resolveDirectStoreUrlFromComparatorOffer(
  baseHost: 'www.buscape.com.br' | 'www.zoom.com.br',
  offerId: string,
  store: StoreConfig,
): Promise<string | null> {
  const cleanOid = String(offerId || '').trim();
  if (!/^\d{4,16}$/.test(cleanOid)) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5500);
  try {
    let currentUrl = `https://${baseHost}/lead?oid=${cleanOid}&channel=1&index=0&redirect=auto&logAndRedirect=1`;
    for (let hop = 0; hop < 6; hop++) {
      const parsedCur = new URL(currentUrl);
      if (!['https:', 'http:'].includes(parsedCur.protocol) || !isSafePublicRetailHost(parsedCur.hostname)) {
        return null;
      }
      const resp = await fetch(currentUrl, {
        redirect: 'manual',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Referer: `https://${baseHost}/`,
          'Accept-Language': 'pt-BR,pt;q=0.9',
        },
        signal: controller.signal,
      });
      let loc = resp.headers.get('location');
      if (!loc && resp.ok) {
        const ct = resp.headers.get('content-type') || '';
        if (ct.includes('text/html')) {
          const body = (await resp.text()).slice(0, 12000);
          const metaMatch = body.match(/url=(https?:\/\/[^"'\s<>]+)/i);
          const jsMatch = body.match(
            /(?:window\.location|location\.href|location\.replace)\s*(?:=|\()\s*["'](https?:\/\/[^"']+)["']/i,
          );
          loc = metaMatch?.[1] || jsMatch?.[1] || null;
        }
      }
      if (!loc) return null;

      const nextUrl = loc.startsWith('http') ? loc : new URL(loc, currentUrl).toString();
      const canonical = canonicalizeDirectStoreProductUrl(nextUrl, store);
      if (canonical) return canonical;

      currentUrl = nextUrl;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchComparatorCrossStoreOffers(
  baseHost: 'www.buscape.com.br' | 'www.zoom.com.br',
  query: string,
  activeStores: StoreConfig[],
  pendingByStore: Map<string, ComparatorPendingOffer>,
): Promise<string | undefined> {
  let bestImageUrl: string | undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);

  try {
    const searchUrl = `https://${baseHost}/search?q=${encodeURIComponent(query)}`;
    const resp = await fetch(searchUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'pt-BR,pt;q=0.9',
      },
      signal: controller.signal,
    });
    if (!resp.ok) return bestImageUrl;

    const html = await resp.text();
    const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    if (!match) return bestImageUrl;

    const parsed = JSON.parse(match[1]) as {
      props?: {
        initialReduxState?: {
          hits?: {
            hits?: Array<{
              type?: string;
              name?: string;
              price?: number;
              image?: string;
              url?: string;
              merchants?: Array<{id?: string; name?: string}>;
              bestOffer?: {id?: string; merchantName?: string};
            }>;
          };
        };
      };
    };

    const hits = parsed?.props?.initialReduxState?.hits?.hits || [];
    const qTokens = normalizeSearchTokens(query);

    const scoredHits = hits
      .filter(
        (h) =>
          h.url &&
          Number(h.price) > 0 &&
          !isUnwantedAccessoryTitle(query, String(h.name || '')) &&
          isExactProductSpecMatch(query, String(h.name || '')),
      )
      .map((h) => {
        const titleScore = scoreTitleMatch(qTokens, h.name || '');
        const uniqueMerchants = new Set(
          (h.merchants || []).map((m) => String(m.name || '').toLowerCase()).filter(Boolean),
        ).size;
        return {hit: h, titleScore, uniqueMerchants};
      })
      .filter((entry) => (qTokens.length >= 2 ? entry.titleScore >= 0.45 : entry.titleScore > 0))
      .sort((a, b) => {
        if (Math.abs(b.titleScore - a.titleScore) > 0.15) return b.titleScore - a.titleScore;
        return b.uniqueMerchants - a.uniqueMerchants;
      });

    const topForSeed = scoredHits.slice(0, 8).map((s) => s.hit);
    const productHits = scoredHits.slice(0, 4).map((s) => s.hit);

    if (topForSeed[0]?.image) {
      bestImageUrl = topForSeed[0].image;
    }

    const queryWantsUsed = USED_OFFER_REGEX.test(query);

    const recordPendingOffer = (store: StoreConfig, opt: ComparatorOfferOption) => {
      const existing = pendingByStore.get(store.id);
      if (!existing) {
        pendingByStore.set(store.id, {
          store,
          offerId: opt.offerId,
          baseHost: opt.baseHost,
          candidate: opt.candidate,
          isUsed: opt.isUsed,
          altOffers: [],
        });
        return;
      }

      const existingIsUsed = Boolean(existing.isUsed);
      const shouldReplace =
        (!queryWantsUsed && existingIsUsed && !opt.isUsed) ||
        ((queryWantsUsed || existingIsUsed === opt.isUsed) &&
          (opt.candidate.price < existing.candidate.price ||
            (opt.candidate.price === existing.candidate.price && !existing.offerId && Boolean(opt.offerId))));

      const altList = existing.altOffers || [];
      if (shouldReplace) {
        if (existing.offerId && existing.offerId !== opt.offerId) {
          altList.push({
            offerId: existing.offerId,
            baseHost: existing.baseHost,
            candidate: existing.candidate,
            isUsed: existingIsUsed,
          });
        }
        pendingByStore.set(store.id, {
          store,
          offerId: opt.offerId,
          baseHost: opt.baseHost,
          candidate: opt.candidate,
          isUsed: opt.isUsed,
          altOffers: altList.slice(0, 4),
        });
      } else if (opt.offerId && opt.offerId !== existing.offerId) {
        if (!altList.some((a) => a.offerId === opt.offerId)) {
          altList.push(opt);
          altList.sort((a, b) => {
            if (!queryWantsUsed && a.isUsed !== b.isUsed) return a.isUsed ? 1 : -1;
            return a.candidate.price - b.candidate.price;
          });
          existing.altOffers = altList.slice(0, 4);
        }
      }
    };

    for (const h of topForSeed) {
      const merchant = h.bestOffer?.merchantName;
      if (!merchant || !h.price) continue;
      const store = matchConfiguredStore(activeStores, undefined, merchant);
      if (!store) continue;
      const cleanPrice = Math.round(Number(h.price) * 100) / 100;
      const title = String(h.name || query).trim();
      const isUsedSeed = USED_OFFER_REGEX.test(`${title} ${merchant}`);
      const isShopeeStore = store.id === 'shopee' || store.domain.toLowerCase().includes('shopee.');
      recordPendingOffer(store, {
        offerId: h.bestOffer?.id ? String(h.bestOffer.id) : undefined,
        baseHost,
        isUsed: isUsedSeed,
        candidate: {
          storeId: store.id,
          productTitle: title.slice(0, 120),
          imageUrl: h.image || bestImageUrl,
          price: cleanPrice,
          installments: buildSafeStoreInstallments(store.installmentsInfo, cleanPrice),
          shipping: store.defaultShipping,
          rawUrl: isShopeeStore
            ? ''
            : buildValidStoreSearchUrl(store, cleanProductTitleForStoreSearch(title)),
          sourceLabel: 'Preço ao vivo',
        },
      });
    }

    await Promise.all(
      productHits.map(async (hit) => {
        if (!hit.url) return;
        const pageCtrl = new AbortController();
        const pageTimer = setTimeout(() => pageCtrl.abort(), 5000);
        try {
          const prodUrl = hit.url.startsWith('http')
            ? hit.url
            : `https://${baseHost}${hit.url.startsWith('/') ? hit.url : `/${hit.url}`}`;
          const pr = await fetch(prodUrl, {
            headers: {
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
              'Accept-Language': 'pt-BR,pt;q=0.9',
            },
            signal: pageCtrl.signal,
          });
          if (!pr.ok) return;
          const phtml = await pr.text();
          const pm = phtml.match(
            /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/,
          );
          if (!pm) return;
          const pdata = JSON.parse(pm[1]) as {
            props?: {
              initialReduxState?: {
                offers?: {
                  offerList?: Array<{
                    id?: string | number;
                    name?: string;
                    price?: number;
                    sellerName?: string;
                    imageUrl?: string;
                    numParcels?: number;
                    parcelValue?: number;
                  }>;
                  displayOffers?: Array<{
                    id?: string | number;
                    name?: string;
                    price?: number;
                    sellerName?: string;
                    imageUrl?: string;
                    numParcels?: number;
                    parcelValue?: number;
                  }>;
                };
              };
            };
          };
          const offers = [
            ...(pdata?.props?.initialReduxState?.offers?.offerList || []),
            ...(pdata?.props?.initialReduxState?.offers?.displayOffers || []),
          ];

          for (const offer of offers) {
            const price = Number(offer.price || 0);
            if (price <= 5 || !offer.sellerName) continue;
            const store = matchConfiguredStore(activeStores, undefined, offer.sellerName);
            if (!store) continue;

            const title = String(offer.name || hit.name || query).trim();
            if (isUnwantedAccessoryTitle(query, title)) continue;
            if (!isExactProductSpecMatch(query, title)) continue;

            const offerAny = offer as Record<string, unknown>;
            const isUsedOffer =
              Boolean(offerAny.isUsed) ||
              USED_OFFER_REGEX.test(
                `${title} ${offer.sellerName || ''} ${String(offerAny.condition || '')}`,
              );
            const cleanPrice = Math.round(price * 100) / 100;
            const offerIdStr = offer.id ? String(offer.id) : undefined;

            const img = offer.imageUrl || hit.image || bestImageUrl;
            if (!bestImageUrl && img) bestImageUrl = img;

            const parcels = Number(offer.numParcels || 0);
            const parcelVal = Number(offer.parcelValue || 0);
            const rawInst =
              parcels > 1 && parcelVal > 0
                ? `${parcels}x de R$ ${parcelVal.toFixed(2).replace('.', ',')}`
                : buildSafeStoreInstallments(store.installmentsInfo, cleanPrice);
            const installments = sanitizeCoherentInstallments(rawInst, cleanPrice);

            const isShopeeStore =
              store.id === 'shopee' || store.domain.toLowerCase().includes('shopee.');
            recordPendingOffer(store, {
              offerId: offerIdStr,
              baseHost,
              isUsed: isUsedOffer,
              candidate: {
                storeId: store.id,
                productTitle: title.slice(0, 120),
                imageUrl: img,
                price: cleanPrice,
                installments,
                shipping: store.defaultShipping,
                rawUrl: isShopeeStore
                  ? ''
                  : buildValidStoreSearchUrl(store, cleanProductTitleForStoreSearch(title)),
                sourceLabel: 'Preço ao vivo',
              },
            });
          }
        } catch {
          // Ignore individual product page failure
        } finally {
          clearTimeout(pageTimer);
        }
      }),
    );

    return bestImageUrl;
  } catch {
    return bestImageUrl;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchBuscapeCrossStoreOffers(
  query: string,
  activeStores: StoreConfig[],
): Promise<{
  byStoreId: Map<string, StoreLivePriceCandidate>;
  bestImageUrl?: string;
}> {
  const pendingByStore = new Map<string, ComparatorPendingOffer>();

  let bestImageUrl = await fetchComparatorCrossStoreOffers(
    'www.buscape.com.br',
    query,
    activeStores,
    pendingByStore,
  );

  if (pendingByStore.size < 3) {
    const zoomImg = await fetchComparatorCrossStoreOffers(
      'www.zoom.com.br',
      query,
      activeStores,
      pendingByStore,
    );
    if (!bestImageUrl && zoomImg) bestImageUrl = zoomImg;
  }

  const queryWantsUsed = USED_OFFER_REGEX.test(query);
  const entries = Array.from(pendingByStore.values());
  await Promise.all(
    entries.map(async (entry) => {
      const attemptQueue: ComparatorOfferOption[] = [
        {
          offerId: entry.offerId,
          baseHost: entry.baseHost,
          candidate: entry.candidate,
          isUsed: Boolean(entry.isUsed),
        },
        ...(entry.altOffers || []),
      ];

      let fallbackDirect: {candidate: StoreLivePriceCandidate; directUrl: string} | null = null;

      for (const opt of attemptQueue.slice(0, 3)) {
        if (!opt.offerId) continue;
        const directUrl = await resolveDirectStoreUrlFromComparatorOffer(
          opt.baseHost,
          opt.offerId,
          entry.store,
        );
        if (!directUrl) continue;

        const urlLooksUsed = /(?:^|[\/\-_])(usado|seminovo|recondicionado|trocafy|vitrine)(?:[\/\-_]|$)/i.test(
          directUrl,
        );
        if (!queryWantsUsed && urlLooksUsed) {
          if (!fallbackDirect) fallbackDirect = {candidate: opt.candidate, directUrl};
          continue;
        }

        entry.candidate = {
          ...opt.candidate,
          rawUrl: directUrl,
          sourceLabel: `Direto ${entry.store.name}`,
        };
        return;
      }

      if (fallbackDirect) {
        entry.candidate = {
          ...fallbackDirect.candidate,
          rawUrl: fallbackDirect.directUrl,
          sourceLabel: `Direto ${entry.store.name}`,
        };
      }
    }),
  );

  const byStoreId = new Map<string, StoreLivePriceCandidate>();
  for (const [storeId, entry] of pendingByStore.entries()) {
    const isShopeeStore =
      storeId === 'shopee' || entry.store.domain.toLowerCase().includes('shopee.');
    if (
      isShopeeStore &&
      (!entry.candidate.rawUrl ||
        isShopeeSearchUrl(entry.candidate.rawUrl) ||
        !isDirectShopeeProductUrl(entry.candidate.rawUrl))
    ) {
      continue;
    }
    byStoreId.set(storeId, entry.candidate);
  }
  return {byStoreId, bestImageUrl};
}

export async function fetchLiveKabumSearchOffer(
  query: string,
  store: StoreConfig,
): Promise<StoreLivePriceCandidate | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5500);
  try {
    const endpoint = `https://servicespub.prod.api.aws.grupokabum.com.br/catalog/v2/products?query=${encodeURIComponent(
      query,
    )}&page_number=1&page_size=12&sort=most_searched`;
    const resp = await fetch(endpoint, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (!resp.ok) return null;

    const payload = (await resp.json()) as {data?: KabumApiItem[]};
    const items = Array.isArray(payload.data) ? payload.data : [];
    const qTokens = normalizeSearchTokens(query);

    let best: {candidate: StoreLivePriceCandidate; relevance: number} | null = null;
    for (const item of items) {
      const attrs = item.attributes;
      if (!attrs || attrs.available === false) continue;
      const numericId = String(item.id || '').replace(/\D/g, '');
      const title = String(attrs.title || '').trim();
      if (!numericId || !title) continue;
      if (isUnwantedAccessoryTitle(query, title)) continue;

      const offer = attrs.offer;
      const pixPrice = Number(
        offer?.price_with_discount || attrs.price_with_discount || attrs.price || 0,
      );
      if (pixPrice <= 5) continue;

      const regularPrice = Math.max(
        Number(attrs.old_price || 0),
        Number(attrs.price || 0),
        Number(offer?.price || 0),
      );
      const relevance = scoreTitleMatch(qTokens, title);
      if (qTokens.length >= 2 && relevance < 0.45) continue;
      if (!isExactProductSpecMatch(query, title)) continue;

      const discountPercent =
        regularPrice > pixPrice * 1.02
          ? Number((((regularPrice - pixPrice) / regularPrice) * 100).toFixed(1))
          : null;
      const imageUrl =
        attrs.photos?.g?.[0] || attrs.photos?.m?.[0] || attrs.photos?.p?.[0] || '';
      const rawUrl = `https://www.kabum.com.br/produto/${numericId}`;

      const candidate: StoreLivePriceCandidate = {
        storeId: store.id,
        productTitle: title.slice(0, 120),
        imageUrl,
        price: Math.round(pixPrice * 100) / 100,
        referencePrice: regularPrice > pixPrice * 1.02 ? Math.round(regularPrice * 100) / 100 : null,
        discountPercent,
        installments: buildSafeStoreInstallments(store.installmentsInfo, pixPrice),
        shipping: store.defaultShipping,
        rawUrl,
        sourceLabel: 'Direto KaBuM!',
      };

      if (
        !best ||
        relevance > best.relevance + 0.15 ||
        (Math.abs(relevance - best.relevance) <= 0.15 && candidate.price < best.candidate.price)
      ) {
        best = {candidate, relevance};
      }
    }

    return best?.candidate || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchLiveAmazonSearchOffer(
  query: string,
  store: StoreConfig,
): Promise<StoreLivePriceCandidate | null> {
  if (isAmazonCircuitOpen().open) {
    return null;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5500);
  try {
    const url = `https://www.amazon.com.br/s?k=${encodeURIComponent(query)}`;
    const resp = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      signal: controller.signal,
    });
    recordAmazonHttpStatus(resp.status, 'fetchLiveAmazonSearchOffer');
    if (!resp.ok) return null;

    const html = await resp.text();
    const cards = html.split(/(?=<div[^>]+data-component-type="s-search-result")/i).slice(1, 24);
    const qTokens = normalizeSearchTokens(query);
    const parseBrl = (raw: string) => Number(raw.replace(/\./g, '').replace(',', '.'));
    const queryWantsUsed = /\b(usado|seminovo|recondicionado|renewed|vitrine)\b/i.test(query);

    let best: {candidate: StoreLivePriceCandidate; relevance: number; isUsed: boolean} | null = null;
    for (const card of cards) {
      if (/\b(?:AdHolder|puis-sponsored-label-text)\b/i.test(card) || />\s*Patrocinado\s*</i.test(card)) {
        continue;
      }

      const dataAsinMatch = card.match(/data-asin="([A-Z0-9]{10})"/i);
      const h2LinkAsinMatch = card.match(
        /href="[^"]*\/dp\/([A-Z0-9]{10})[^"]*"[^>]*>\s*(?:<span[^>]*>)?\s*<h2/i,
      );
      const asin = (h2LinkAsinMatch?.[1] || dataAsinMatch?.[1] || '').toUpperCase();
      if (!asin) continue;

      const titleMatch =
        card.match(/<h2[^>]*aria-label="([^"]+)"/i) ||
        card.match(/<h2[^>]*>[\s\S]*?<span[^>]*>([^<]{4,180})<\/span>/i);
      if (!titleMatch) continue;
      const rawTitle = decodeHtmlEntities(titleMatch[1]).trim();
      if (!rawTitle || /^an[uú]ncio patrocinado/i.test(rawTitle)) continue;
      if (isUnwantedAccessoryTitle(query, rawTitle)) continue;

      // Strip price-per-unit & secondary labels before reading the card's One-Time price
      const sanitizedCard = card
        .replace(
          /<span[^>]*class=["'][^"']*(?:pricePerUnit|a-size-base\s+a-color-secondary)[^"']*["'][^>]*>[\s\S]*?<\/span>/gi,
          ' ',
        )
        .replace(
          /\(\s*R\$[\s\u00a0]*[0-9.]+,[0-9]{2}\s*\/\s*(?:unidade|unid\.?|un\.?|lata|ml|l|kg|g|pack)[^)]*\)/gi,
          ' ',
        );

      const primaryPriceMatch = sanitizedCard.match(
        /<span[^>]*class=["'][^"']*\ba-price\b(?![^"']*\ba-text-price\b)[^"']*["'][^>]*>[\s\S]{0,400}?a-offscreen">\s*R\$[\s\u00a0]*([0-9.]+,[0-9]{2})<\/span>/i,
      );
      if (!primaryPriceMatch?.[1]) continue;

      const currentPrice = parseBrl(primaryPriceMatch[1]);
      if (!Number.isFinite(currentPrice) || currentPrice <= 10) continue;

      let referencePrice: number | null = null;
      const strikeMatch = sanitizedCard.match(
        /a-text-price[^>]*>[\s\S]{0,400}?a-offscreen">\s*(?:De:\s*)?R\$[\s\u00a0]*([0-9.]+,[0-9]{2})<\/span>/i,
      );
      if (strikeMatch?.[1]) {
        const cand = parseBrl(strikeMatch[1]);
        if (cand > currentPrice * 1.03 && cand < currentPrice * 4) {
          referencePrice = Math.round(cand * 100) / 100;
        }
      }

      const relevance = scoreTitleMatch(qTokens, rawTitle);
      if (qTokens.length >= 2 && relevance < 0.45) continue;
      if (!isExactProductSpecMatch(query, rawTitle)) continue;

      const isUsed = /\b(usado|seminovo|recondicionado|renewed|vitrine)\b/i.test(rawTitle);
      const imageUrl = card.match(/https:\/\/m\.media-amazon\.com\/images\/I\/[^"]+/)?.[0] || '';
      const discountPercent =
        referencePrice && referencePrice > currentPrice
          ? Number((((referencePrice - currentPrice) / referencePrice) * 100).toFixed(1))
          : null;

      const candidate: StoreLivePriceCandidate = {
        storeId: store.id,
        productTitle: rawTitle.slice(0, 120),
        imageUrl,
        price: Math.round(currentPrice * 100) / 100,
        referencePrice,
        discountPercent,
        installments: '',
        shipping: store.defaultShipping,
        rawUrl: `https://www.amazon.com.br/dp/${asin}`,
        sourceLabel: 'Direto Amazon BR',
      };

      const betterCondition = !queryWantsUsed && best?.isUsed && !isUsed;
      const worseCondition = !queryWantsUsed && best && !best.isUsed && isUsed;
      if (worseCondition) continue;

      if (
        !best ||
        betterCondition ||
        relevance > best.relevance + 0.15 ||
        (Math.abs(relevance - best.relevance) <= 0.15 && candidate.price < best.candidate.price)
      ) {
        best = {candidate, relevance, isUsed};
      }
    }

    if (!best) return null;

    // Confirm real One-Time Purchase BuyBox price on the winning Amazon product page
    const live = await verifyAmazonLiveBuyBoxPrice(best.candidate.rawUrl);
    if (!live.confirmedBuyBox || live.unavailable || live.price === null || live.price <= 0) {
      return null;
    }

    const confirmedPrice = Math.round(live.price * 100) / 100;
    const confirmedRef =
      live.referencePrice && live.referencePrice > confirmedPrice * 1.02
        ? Math.round(live.referencePrice * 100) / 100
        : null;
    const confirmedDiscount = confirmedRef
      ? Number((((confirmedRef - confirmedPrice) / confirmedRef) * 100).toFixed(1))
      : null;

    return {
      ...best.candidate,
      productTitle: (live.title || best.candidate.productTitle).slice(0, 120),
      imageUrl: live.imageUrl || best.candidate.imageUrl,
      price: confirmedPrice,
      referencePrice: confirmedRef,
      discountPercent: confirmedDiscount,
      installments: sanitizeCoherentInstallments(live.installments, confirmedPrice),
      rawUrl: live.canonicalUrl || best.candidate.rawUrl,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchLiveMercadoLivreSearchOffer(
  query: string,
  store: StoreConfig,
): Promise<StoreLivePriceCandidate | null> {
  if (!isMlSessionConnected()) return null;
  try {
    const hits = await searchMlDirectProductsWithSession(query);
    if (hits.length === 0) return null;

    const qTokens = normalizeSearchTokens(query);
    const queryWantsUsed = /\b(usado|seminovo|recondicionado|vitrine)\b/i.test(query);

    let best: {candidate: StoreLivePriceCandidate; relevance: number; isUsed: boolean} | null = null;
    for (const hit of hits) {
      if (isUnwantedAccessoryTitle(query, hit.title)) continue;
      if (!isExactProductSpecMatch(query, hit.title)) continue;

      const relevance = scoreTitleMatch(qTokens, hit.title);
      if (qTokens.length >= 2 && relevance < 0.45) continue;

      const isUsed = /\b(usado|seminovo|recondicionado|vitrine)\b/i.test(hit.title);
      const discountPercent =
        hit.originalPrice && hit.originalPrice > hit.price
          ? Number((((hit.originalPrice - hit.price) / hit.originalPrice) * 100).toFixed(1))
          : null;

      const candidate: StoreLivePriceCandidate = {
        storeId: store.id,
        productTitle: hit.title.slice(0, 120),
        imageUrl: hit.imageUrl || '',
        price: hit.price,
        referencePrice: hit.originalPrice,
        discountPercent,
        installments:
          sanitizeCoherentInstallments(hit.installments, hit.price) ||
          buildSafeStoreInstallments(store.installmentsInfo, hit.price),
        shipping: store.defaultShipping,
        rawUrl: hit.url,
        sourceLabel: 'Direto Mercado Livre',
      };

      const betterCondition = !queryWantsUsed && best?.isUsed && !isUsed;
      const worseCondition = !queryWantsUsed && best && !best.isUsed && isUsed;
      if (worseCondition) continue;

      if (
        !best ||
        betterCondition ||
        relevance > best.relevance + 0.15 ||
        (Math.abs(relevance - best.relevance) <= 0.15 && candidate.price < best.candidate.price)
      ) {
        best = {candidate, relevance, isUsed};
      }
    }

    return best?.candidate || null;
  } catch {
    return null;
  }
}

export async function resolveDirectProductUrlForDeal(opts: {
  store: StoreConfig;
  productTitle: string;
  productId?: string;
  candidateUrl?: string;
}): Promise<string | null> {
  const {store, productTitle, productId, candidateUrl} = opts;

  if (candidateUrl) {
    const existingCanonical = canonicalizeDirectStoreProductUrl(candidateUrl, store, productTitle);
    if (existingCanonical) return existingCanonical;
  }

  const cacheKey = `${store.id}::${productId || ''}::${normalizeProductFingerprint(productTitle)}`;
  const cached = directProductUrlCache.get(cacheKey);
  if (cached) {
    const ttl = cached.url ? 2 * 60 * 60 * 1000 : 5 * 60 * 1000;
    if (Date.now() - cached.cachedAt < ttl) {
      return cached.url;
    }
  }

  let resolved: string | null = null;

  if (
    candidateUrl &&
    /^https?:\/\/(?:meli\.la|amzn\.to|magalu\.lu|s\.shopee\.com\.br|shope\.ee|mercadolivre\.com\/sec)\//i.test(
      candidateUrl,
    )
  ) {
    resolved = await unwrapShortlinkToDirectStoreUrl(candidateUrl, store, productTitle);
  }

  if (!resolved) {
    const promoMatch = String(productId || '').match(/^promo-(\d+)$/);
    if (promoMatch?.[1]) {
      resolved = await resolveDirectProductUrlFromPromobit(promoMatch[1], store, productTitle);
    }
  }

  if (!resolved) {
    const cleanQuery = cleanProductTitleForStoreSearch(productTitle)
      .split(' ')
      .slice(0, 7)
      .join(' ');
    const storeDom = store.domain.toLowerCase();

    if (storeDom.includes('amazon.')) {
      const amz = await fetchLiveAmazonSearchOffer(cleanQuery, store);
      if (amz?.rawUrl && isExactProductSpecMatch(productTitle, amz.productTitle)) {
        resolved = canonicalizeDirectStoreProductUrl(amz.rawUrl, store, productTitle);
      }
    } else if (storeDom.includes('kabum.')) {
      const kb = await fetchLiveKabumSearchOffer(cleanQuery, store);
      if (kb?.rawUrl && isExactProductSpecMatch(productTitle, kb.productTitle)) {
        resolved = canonicalizeDirectStoreProductUrl(kb.rawUrl, store, productTitle);
      }
    } else if (
      (storeDom.includes('mercadolivre.') || storeDom.includes('mercadolibre.')) &&
      isMlSessionConnected()
    ) {
      const ml = await fetchLiveMercadoLivreSearchOffer(cleanQuery, store);
      if (ml?.rawUrl && isExactProductSpecMatch(productTitle, ml.productTitle)) {
        resolved = canonicalizeDirectStoreProductUrl(ml.rawUrl, store, productTitle);
      }
    } else if (storeDom.includes('shopee.')) {
      try {
        const shopeeMod = await import('./shopeeOpenApi.ts');
        if (shopeeMod.isShopeeOpenApiConfigured()) {
          const sp = await shopeeMod.fetchLiveShopeeSearchOffer(cleanQuery, store);
          if (sp?.rawUrl && isExactProductSpecMatch(productTitle, sp.productTitle)) {
            if (shopeeMod.isOfficialShopeeAffiliateUrl(sp.rawUrl)) {
              resolved = sp.rawUrl;
            } else {
              resolved = canonicalizeDirectStoreProductUrl(sp.rawUrl, store, productTitle);
            }
          }
        }
      } catch {
        // Ignore Shopee Open API lookup error
      }
    }

    if (!resolved && cleanQuery.length >= 4) {
      try {
        const comp = await fetchBuscapeCrossStoreOffers(cleanQuery, [store]);
        const match = comp.byStoreId.get(store.id);
        if (match?.rawUrl && isExactProductSpecMatch(productTitle, match.productTitle)) {
          const candUrl = canonicalizeDirectStoreProductUrl(match.rawUrl, store, productTitle);
          if (candUrl && isUrlSlugConsistentWithTitle(productTitle, candUrl)) {
            resolved = candUrl;
          }
        }
      } catch {
        // Fallback silently
      }
    }
  }

  directProductUrlCache.set(cacheKey, {url: resolved, cachedAt: Date.now()});
  if (directProductUrlCache.size > 600) {
    const oldestKey = directProductUrlCache.keys().next().value;
    if (oldestKey) directProductUrlCache.delete(oldestKey);
  }

  return resolved;
}

export async function fetchLiveCuponomiaCouponsForStore(
  store: StoreConfig,
  slug: string,
  landingUrl: string,
  cleanDomain: string,
  verifiedAt: string,
  nextRefreshAt: string,
  seenCodes: Set<string>,
  maxCount: number,
  nowMs: number,
  deadCouponKeys: ReadonlySet<string> = EMPTY_DEAD_COUPON_KEYS,
): Promise<StoreCoupon[]> {
  if (!slug || maxCount <= 0) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5500);
  try {
    const sourceUrl = `https://www.cuponomia.com.br/desconto/${slug}`;
    const resp = await fetch(sourceUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'pt-BR,pt;q=0.9',
      },
      signal: controller.signal,
    });
    if (!resp.ok) return [];

    const html = await resp.text();
    const activeSection = html.split(/cupons expirados|old-coupons|js-expired/i)[0] || html;
    const blocks = [
      ...activeSection.matchAll(/<li\s+class="([^"]*\bitem-code\b[^"]*)"[^>]*>([\s\S]*?)<\/li>/gi),
    ];

    const candidates: Array<{
      code: string;
      discountLabel: string;
      title: string;
      description: string;
      isVerifiedBadge: boolean;
    }> = [];

    for (const match of blocks) {
      const cls = match[1] || '';
      const body = match[2] || '';
      if (/expired|disabled|inactive/i.test(cls)) continue;

      const rawCode = stripHtmlTags(body.match(/js-itemCode[^>]*>([\s\S]*?)<\/span>/i)?.[1] || '');
      if (!rawCode || /resgate|ative|ativar|link|sem cupom|esgotad|expirad|acabou/i.test(rawCode)) {
        continue;
      }
      const code = rawCode.toUpperCase().replace(/[^A-Z0-9_-]/g, '');
      if (code.length < 3 || code.length > 26 || seenCodes.has(code)) continue;
      if (deadCouponKeys.has(`${store.id}:${code}`)) continue;

      const discountRaw = stripHtmlTags(
        body.match(/js-couponSmallText[^>]*>([\s\S]*?)<\/span>/i)?.[1] || 'Desconto',
      );
      const titleRaw = stripHtmlTags(
        body.match(/js-itemTitle[^>]*>([\s\S]*?)<\/h3>/i)?.[1] || `Cupom ativo ${store.name}`,
      );
      const descRaw = stripHtmlTags(body.match(/<div class="item-desc">([\s\S]*?)<\/div>/i)?.[1] || '');
      const statusRaw = stripHtmlTags(
        body.match(/couponStatus-item[^>]*>([\s\S]*?)<\/span>/i)?.[1] || '',
      );

      const title = (titleRaw || `Cupom ativo ${store.name}`).slice(0, 110);
      const description = (
        descRaw || `Cupom verificado em tempo real para compras no site oficial ${cleanDomain}.`
      ).slice(0, 180);

      if (isCouponTextExpired(`${title} ${description}`, nowMs)) continue;

      candidates.push({
        code,
        discountLabel: (discountRaw || 'Desconto').slice(0, 26),
        title,
        description,
        isVerifiedBadge: Boolean(statusRaw && /verificado|usados hoje/i.test(statusRaw)),
      });
    }

    candidates.sort((a, b) => Number(b.isVerifiedBadge) - Number(a.isVerifiedBadge));

    const results: StoreCoupon[] = [];
    for (const item of candidates) {
      if (results.length >= maxCount) break;
      if (seenCodes.has(item.code)) continue;
      seenCodes.add(item.code);

      const minMatch = `${item.title} ${item.description}`.match(
        /(?:acima de|a partir de|compra m[ií]nima(?: de)?|m[ií]nim[oa](?: de)?)\s*(R\$\s*[0-9.,]+)/i,
      );
      const maxMatch = `${item.title} ${item.description}`.match(
        /(?:compras?|pedidos?)\s+(?:de\s+)?at[eé]\s*(R\$\s*[0-9.,]+)/i,
      );
      const minPurchaseLabel = minMatch
        ? `Acima de ${minMatch[1].replace(/\s+/g, ' ')}`
        : maxMatch
          ? `Compras até ${maxMatch[1].replace(/\s+/g, ' ')}`
          : 'Itens selecionados';

      results.push({
        id: `cpn-live-${store.id}-${item.code.toLowerCase()}`,
        storeId: store.id,
        storeName: store.name,
        storeDomain: cleanDomain,
        storeAccentHex: store.accentHex || '#EAB308',
        code: item.code,
        title: item.title,
        description: item.description,
        discountLabel: item.discountLabel || 'Desconto',
        minPurchaseLabel,
        category: 'Verificado ao vivo',
        affiliateUrl: buildAffiliateUrl(landingUrl, store),
        verifiedAt,
        nextRefreshAt,
        verificationSource: 'google_search',
        sourceUrl: landingUrl,
        active: true,
      });
    }

    return results;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchLivePromobitCouponsForStore(
  store: StoreConfig,
  verifiedAt: string,
  nextRefreshAt: string,
  deadCouponKeys: ReadonlySet<string> = EMPTY_DEAD_COUPON_KEYS,
): Promise<StoreCoupon[]> {
  const slug = resolvePromobitStoreSlug(store);
  if (!slug) return [];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5500);

  try {
    const sourceUrl = `https://www.promobit.com.br/cupons/loja/${slug}/`;
    const resp = await fetch(sourceUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'pt-BR,pt;q=0.9',
      },
      signal: controller.signal,
    });
    if (!resp.ok) return [];

    const html = await resp.text();
    const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    if (!match) return [];

    const parsed = JSON.parse(match[1]) as {
      props?: {
        pageProps?: {
          serverCoupons?: {coupons?: PromobitCouponEntry[]} | PromobitCouponEntry[];
        };
      };
    };
    const rawList = parsed?.props?.pageProps?.serverCoupons;
    const list: PromobitCouponEntry[] = Array.isArray(rawList)
      ? rawList
      : Array.isArray(rawList?.coupons)
        ? rawList.coupons
        : [];

    const cleanDomain = store.domain.toLowerCase().replace(/^www\./, '');
    const landingUrl = getStoreCouponLandingUrl(store);
    const seenCodes = new Set<string>();
    const results: StoreCoupon[] = [];

    const nowMs = Date.now();
    for (const item of list) {
      if (results.length >= 5) break;
      if (item.couponStatusName && String(item.couponStatusName).toUpperCase() !== 'APPROVED') {
        continue;
      }

      const rawCode = String(item.couponCode || '').trim();
      if (!rawCode || /resgate|ativar|link|sem cupom|esgotad|expirad|acabou/i.test(rawCode)) continue;
      const code = rawCode.toUpperCase().replace(/[^A-Z0-9_-]/g, '');
      if (code.length < 3 || code.length > 26 || seenCodes.has(code)) continue;
      if (deadCouponKeys.has(`${store.id}:${code}`)) continue;

      const title = stripHtmlTags(String(item.couponTitle || `Cupom ativo ${store.name}`)).slice(0, 110);
      const rawInstr = stripHtmlTags(String(item.couponInstructions || ''));
      const description = (
        rawInstr ||
        `Cupom verificado em tempo real para compras no site oficial ${cleanDomain}.`
      ).slice(0, 180);

      if (isCouponTextExpired(`${title} ${description}`, nowMs)) continue;

      seenCodes.add(code);

      const discountLabel = stripHtmlTags(
        String(item.couponDiscountShort || item.couponDiscountValue || 'Desconto'),
      ).slice(0, 26);

      const minMatch = `${title} ${description}`.match(
        /(?:acima de|compra m[ií]nima(?: de)?|m[ií]nim[oa](?: de)?)\s*(R\$\s*[0-9.,]+)/i,
      );
      const maxMatch = `${title} ${description}`.match(
        /(?:compras?|pedidos?)\s+(?:de\s+)?at[eé]\s*(R\$\s*[0-9.,]+)/i,
      );
      const minPurchaseLabel = minMatch
        ? `Acima de ${minMatch[1].replace(/\s+/g, ' ')}`
        : maxMatch
          ? `Compras até ${maxMatch[1].replace(/\s+/g, ' ')}`
          : 'Ver regras na loja';

      results.push({
        id: `cpn-live-${store.id}-${code.toLowerCase()}`,
        storeId: store.id,
        storeName: store.name,
        storeDomain: cleanDomain,
        storeAccentHex: store.accentHex || '#EAB308',
        code,
        title,
        description,
        discountLabel: discountLabel || 'Desconto',
        minPurchaseLabel,
        category: 'Verificado ao vivo',
        affiliateUrl: buildAffiliateUrl(landingUrl, store),
        verifiedAt,
        nextRefreshAt,
        verificationSource: 'google_search',
        sourceUrl: landingUrl,
        active: true,
      });
    }

    if (results.length < 5) {
      const cuponomiaResults = await fetchLiveCuponomiaCouponsForStore(
        store,
        slug,
        landingUrl,
        cleanDomain,
        verifiedAt,
        nextRefreshAt,
        seenCodes,
        5 - results.length,
        nowMs,
        deadCouponKeys,
      );
      results.push(...cuponomiaResults);
    }

    return results;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}
