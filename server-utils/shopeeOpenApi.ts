import crypto from 'crypto';
import type {AnnouncedDeal, StoreConfig} from '../src/types.ts';
import {
  canonicalizeShopeeProductUrl,
  extractShopeeIdsFromUrl,
  isDirectShopeeProductUrl,
  isShopeeSearchUrl,
  normalizeShopeeImageUrl,
  unwrapPromoShortlinkUrl,
} from './mirrorUrlUtils.ts';
import {buildAffiliateUrl} from './radarStateUtils.ts';
import {extractBrandFromProductTitle, mapRetailerCategory} from './storeCatalogData.ts';
import {
  isExactProductSpecMatch,
  isUnwantedAccessoryTitle,
  normalizeSearchTokens,
  scoreTitleMatch,
  type StoreLivePriceCandidate,
} from './storeScrapers.ts';
import {formatBrasiliaTimestamp} from './whatsappDirect.ts';

/**
 * Shopee Open API (GraphQL) integration adapted from shopee.py.
 * Uses official SHA256 authentication with SHOPEE_APP_ID and SHOPEE_APP_SECRET
 * against https://open-api.affiliate.shopee.com.br/graphql (productOfferV2).
 */

const SHOPEE_GRAPHQL_ENDPOINT = 'https://open-api.affiliate.shopee.com.br/graphql';
const SHOPEE_SORT_TYPE = 2; // Highest commission / best offers (same as shopee.py)
const SHOPEE_PRODUCT_FIELDS =
  'itemId productName priceMin priceMax priceDiscountRate imageUrl offerLink productLink sales ratingStar shopName';

const SHOPEE_RE_ITEM_IDS = /-?i\.(\d+)\.(\d+)|\/product\/(\d+)\/(\d+)/i;

interface ShopeeProductOfferNode {
  itemId?: string | number;
  productName?: string;
  priceMin?: string | number;
  priceMax?: string | number;
  priceDiscountRate?: string | number;
  imageUrl?: string;
  offerLink?: string;
  productLink?: string;
  sales?: string | number;
  ratingStar?: string | number;
  shopName?: string;
}

interface ShopeeGraphqlResponse {
  data?: {
    productOfferV2?: {
      nodes?: ShopeeProductOfferNode[];
    };
    generateShortLink?: {
      shortLink?: string;
    };
  };
  errors?: Array<{message?: string; extensions?: unknown}>;
}

const SHOPEE_CACHE_TTL_MS = 3 * 60 * 1000;
const SHOPEE_AUTH_COOLDOWN_MS = 30 * 60 * 1000;
const SHOPEE_REQUEST_TIMEOUT_MS = 12_000;
const shopeeNodesCache = new Map<string, {nodes: ShopeeProductOfferNode[]; fetchedAtMs: number}>();
let lastMissingCredsLogMs = 0;
let lastInvalidCredWarningFingerprint = '';
let rejectedCredState: {fingerprint: string; rejectedAtMs: number; reason: string} | null = null;

function cleanEnvSecret(raw: unknown, envKeyName: string): string {
  if (typeof raw !== 'string') return '';
  let cleaned = raw
    .replace(/[\r\n\t\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .replace(new RegExp(`^${envKeyName}\\s*=\\s*`, 'i'), '')
    .trim();

  // Strip surrounding straight or curly quotes repeatedly (handles double-quoted Render env values)
  for (let i = 0; i < 3; i++) {
    const next = cleaned.replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '').trim();
    if (next === cleaned) break;
    cleaned = next;
  }

  if (
    !cleaned ||
    /^(undefined|null|false|none|placeholder.*|your[_-].*|seu[_-].*|sua[_-].*|changeme|todo|<.*>)$/i.test(
      cleaned,
    )
  ) {
    return '';
  }
  return cleaned;
}

function isPurelyNumeric(value: string): boolean {
  return /^\d+$/.test(value);
}

function resolveShopeeCredentials(): {
  appId: string;
  appSecret: string;
  fingerprint: string;
} | null {
  const appId = cleanEnvSecret(process.env.SHOPEE_APP_ID, 'SHOPEE_APP_ID');
  const appSecret = cleanEnvSecret(process.env.SHOPEE_APP_SECRET, 'SHOPEE_APP_SECRET');
  if (!appId || !appSecret) return null;

  const fingerprint = crypto
    .createHash('sha256')
    .update(`${appId}:${appSecret}`, 'utf8')
    .digest('hex')
    .slice(0, 16);

  if (!isPurelyNumeric(appId)) {
    const looksInverted = isPurelyNumeric(appSecret);
    const reason = looksInverted
      ? 'SHOPEE_APP_ID não é numérico mas SHOPEE_APP_SECRET contém apenas dígitos — as duas variáveis parecem estar INVERTIDAS no painel do Render! Coloque o ID numérico em SHOPEE_APP_ID e a chave secreta alfanumérica em SHOPEE_APP_SECRET.'
      : 'SHOPEE_APP_ID inválido (deve conter apenas dígitos numéricos). Verifique as variáveis de ambiente no painel do Render.';

    if (lastInvalidCredWarningFingerprint !== fingerprint) {
      lastInvalidCredWarningFingerprint = fingerprint;
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Shopee OpenAPI] ${reason} Shopee desabilitada temporariamente sem afetar Mercado Livre, Amazon, Magalu ou KaBuM.`,
      );
    }

    rejectedCredState = {
      fingerprint,
      rejectedAtMs: Date.now(),
      reason,
    };
    return null;
  }

  return {appId, appSecret, fingerprint};
}

function isShopeeCredentialAuthError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return (
    /10020|10021|Invalid Credential|Invalid Signature|AppId not found/i.test(msg)
  );
}

export function isShopeeUrl(url: string): boolean {
  return /(?:shopee\.com\.br|s\.shopee\.|shp\.ee\/|shope\.ee\/)/i.test(url);
}

export function isOfficialShopeeAffiliateUrl(url: string): boolean {
  return /^https?:\/\/(?:s\.shopee\.com\.br|shp\.ee|shope\.ee)\//i.test(String(url || '').trim());
}

export function isShopeeOpenApiConfigured(): boolean {
  const creds = resolveShopeeCredentials();
  if (!creds) return false;
  if (
    rejectedCredState &&
    rejectedCredState.fingerprint === creds.fingerprint &&
    Date.now() - rejectedCredState.rejectedAtMs < SHOPEE_AUTH_COOLDOWN_MS
  ) {
    return false;
  }
  return true;
}

export function getShopeeCredentialsDiagnostic(): {
  configured: boolean;
  missing: boolean;
  reason: string | null;
} {
  const appId = cleanEnvSecret(process.env.SHOPEE_APP_ID, 'SHOPEE_APP_ID');
  const appSecret = cleanEnvSecret(process.env.SHOPEE_APP_SECRET, 'SHOPEE_APP_SECRET');
  if (!appId || !appSecret) {
    return {
      configured: false,
      missing: true,
      reason: 'Credenciais Shopee ausentes',
    };
  }
  const creds = resolveShopeeCredentials();
  if (!creds) {
    return {
      configured: false,
      missing: false,
      reason: rejectedCredState?.reason || 'Credenciais Shopee inválidas',
    };
  }
  if (
    rejectedCredState &&
    rejectedCredState.fingerprint === creds.fingerprint &&
    Date.now() - rejectedCredState.rejectedAtMs < SHOPEE_AUTH_COOLDOWN_MS
  ) {
    return {
      configured: false,
      missing: false,
      reason: rejectedCredState.reason || 'Credenciais Shopee rejeitadas',
    };
  }
  return {
    configured: true,
    missing: false,
    reason: null,
  };
}

async function callShopeeGraphql(query: string): Promise<ShopeeGraphqlResponse['data']> {
  const creds = resolveShopeeCredentials();
  if (!creds) {
    throw new Error(
      rejectedCredState?.reason ||
        'Configure SHOPEE_APP_ID (numérico) e SHOPEE_APP_SECRET nas variáveis de ambiente (Painel de Afiliados Shopee > Open API)',
    );
  }
  const {appId, appSecret, fingerprint} = creds;

  if (
    rejectedCredState &&
    rejectedCredState.fingerprint === fingerprint &&
    Date.now() - rejectedCredState.rejectedAtMs < SHOPEE_AUTH_COOLDOWN_MS
  ) {
    throw new Error(`Shopee API [cooldown]: ${rejectedCredState.reason}`);
  }

  // Compact JSON without spaces to match Python json.dumps({"query": query}, separators=(",", ":"))
  const payload = JSON.stringify({query});
  const ts = String(Math.floor(Date.now() / 1000));
  const factor = appId + ts + payload + appSecret;
  const signature = crypto.createHash('sha256').update(factor, 'utf8').digest('hex');

  const resp = await fetch(SHOPEE_GRAPHQL_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `SHA256 Credential=${appId}, Timestamp=${ts}, Signature=${signature}`,
    },
    body: payload,
    signal: AbortSignal.timeout(SHOPEE_REQUEST_TIMEOUT_MS),
  });

  const rawText = await resp.text();
  if (!resp.ok) {
    if (resp.status === 401 || resp.status === 403) {
      rejectedCredState = {
        fingerprint,
        rejectedAtMs: Date.now(),
        reason: `HTTP ${resp.status}: ${rawText.slice(0, 180)}`,
      };
    }
    throw new Error(`Shopee API HTTP ${resp.status}: ${rawText.slice(0, 220)}`);
  }

  let parsed: ShopeeGraphqlResponse;
  try {
    parsed = JSON.parse(rawText) as ShopeeGraphqlResponse;
  } catch {
    throw new Error(`Shopee API retornou JSON inválido: ${rawText.slice(0, 180)}`);
  }

  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    const errStr = JSON.stringify(parsed.errors);
    if (/10020|10021|Invalid Credential|Invalid Signature|AppId not found/i.test(errStr)) {
      rejectedCredState = {
        fingerprint,
        rejectedAtMs: Date.now(),
        reason: errStr,
      };
    }
    throw new Error(`Shopee API GraphQL error: ${errStr}`);
  }

  rejectedCredState = null;
  return parsed.data || {};
}

function parseShopeeNumber(val: unknown): number {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  if (typeof val === 'string') {
    const cleaned = val.trim().replace(',', '.');
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function mapShopeeNodeToDeal(
  node: ShopeeProductOfferNode,
  opts: {
    store: StoreConfig;
    fallbackCategory: string;
    nowIso: string;
    expiresIso: string;
  },
): AnnouncedDeal | null {
  const itemId = String(node.itemId ?? '').trim();
  const title = String(node.productName || '').replace(/\s+/g, ' ').trim();
  const rawProductLink = canonicalizeShopeeProductUrl(String(node.productLink || '').trim());
  const offerLink = String(node.offerLink || '').trim();
  const price = parseShopeeNumber(node.priceMin);

  if (
    !itemId ||
    !title ||
    !rawProductLink ||
    isShopeeSearchUrl(rawProductLink) ||
    !isDirectShopeeProductUrl(rawProductLink) ||
    price <= 0
  ) {
    return null;
  }

  const rawDiscount = Math.round(parseShopeeNumber(node.priceDiscountRate));
  const priceMax = parseShopeeNumber(node.priceMax);

  let referencePrice = 0;
  if (rawDiscount > 0 && rawDiscount < 100) {
    referencePrice = Number((price / (1 - rawDiscount / 100)).toFixed(2));
  } else if (priceMax > price * 1.03 && priceMax < price * 4) {
    referencePrice = Number(priceMax.toFixed(2));
  } else {
    referencePrice = Number((price * 1.15).toFixed(2));
  }

  const discountPct =
    rawDiscount > 0 && rawDiscount < 100
      ? rawDiscount
      : referencePrice > price
        ? Number((((referencePrice - price) / referencePrice) * 100).toFixed(1))
        : 0;

  const {store, fallbackCategory, nowIso, expiresIso} = opts;
  const affiliateUrl =
    offerLink && !isShopeeSearchUrl(offerLink)
      ? offerLink
      : buildAffiliateUrl(rawProductLink, store);
  if (!affiliateUrl || isShopeeSearchUrl(affiliateUrl)) {
    return null;
  }
  const category = mapRetailerCategory(title, fallbackCategory);
  const brand = extractBrandFromProductTitle(title, node.shopName || store.name);
  const installments =
    price < 20
      ? 'À vista no Pix ou Cartão'
      : `${store.installmentsInfo} de R$ ${(price / 6).toFixed(2).replace('.', ',')}`;

  return {
    id: `deal-live-shopee-${itemId}`,
    productId: `shopee-${itemId}`,
    productName: title.slice(0, 120),
    category,
    brand,
    imageUrl: normalizeShopeeImageUrl(node.imageUrl),
    storeId: store.id,
    storeName: store.name,
    announcedPrice: Math.round(price * 100) / 100,
    referencePrice: Math.round(referencePrice * 100) / 100,
    announcedDiscountPercent: discountPct,
    installments,
    shipping: store.defaultShipping,
    rawUrl: rawProductLink,
    affiliateUrl,
    verifiedByManualSearch: true,
    isLiveDiscovered: true,
    announcedAt: nowIso,
    expiresAt: expiresIso,
    lastVerifiedAt: nowIso,
  };
}

async function queryShopeeNodesCached(
  cacheKey: string,
  graphqlQuery: string,
): Promise<ShopeeProductOfferNode[]> {
  const cached = shopeeNodesCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAtMs < SHOPEE_CACHE_TTL_MS) {
    return cached.nodes;
  }

  const data = await callShopeeGraphql(graphqlQuery);
  const nodes = Array.isArray(data?.productOfferV2?.nodes) ? data.productOfferV2.nodes : [];
  shopeeNodesCache.set(cacheKey, {nodes, fetchedAtMs: Date.now()});
  if (shopeeNodesCache.size > 60) {
    const oldestKey = shopeeNodesCache.keys().next().value;
    if (oldestKey) shopeeNodesCache.delete(oldestKey);
  }
  return nodes;
}

/**
 * Fetches live deals from Shopee Affiliate Open API (productOfferV2).
 * Supports both keyword search and featured offers (listType: 0), matching shopee.py.
 */
export async function fetchLiveShopeeDeals(opts: {
  query?: string;
  fallbackCategory: string;
  store: StoreConfig;
  limit?: number;
  page?: number;
  sortType?: number;
  listType?: number;
  nowIso: string;
  expiresIso: string;
}): Promise<AnnouncedDeal[]> {
  const {query, fallbackCategory, store, nowIso, expiresIso} = opts;
  const limit = Math.max(5, Math.min(50, opts.limit ?? 24));
  const page = Math.max(1, Math.min(10, Math.floor(opts.page ?? 1)));
  const sortType = [1, 2, 3, 4, 5].includes(Number(opts.sortType))
    ? Number(opts.sortType)
    : SHOPEE_SORT_TYPE;
  const listType = [0, 1, 2].includes(Number(opts.listType)) ? Number(opts.listType) : 0;
  const cleanQuery = String(query || '').trim();

  const creds = resolveShopeeCredentials();
  if (!creds) {
    if (Date.now() - lastMissingCredsLogMs > 10 * 60 * 1000) {
      lastMissingCredsLogMs = Date.now();
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Shopee OpenAPI] Credenciais ausentes: configure SHOPEE_APP_ID e SHOPEE_APP_SECRET nas variáveis de ambiente para buscar ofertas da Shopee.`,
      );
    }
    return [];
  }
  if (!isShopeeOpenApiConfigured()) {
    return [];
  }

  try {
    let nodes: ShopeeProductOfferNode[] = [];
    let modeLabel = `destaque:lt${listType}:p${page}:s${sortType}`;

    if (cleanQuery) {
      modeLabel = `'${cleanQuery}':p${page}:s${sortType}`;
      const keywordLiteral = JSON.stringify(cleanQuery);
      const gql = `{productOfferV2(keyword:${keywordLiteral},sortType:${sortType},page:${page},limit:${limit}){nodes{${SHOPEE_PRODUCT_FIELDS}}}}`;
      nodes = await queryShopeeNodesCached(
        `kw:${cleanQuery.toLowerCase()}:p${page}:s${sortType}:${limit}`,
        gql,
      );
    } else {
      const gql = `{productOfferV2(listType:${listType},sortType:${sortType},page:${page},limit:${limit}){nodes{${SHOPEE_PRODUCT_FIELDS}}}}`;
      nodes = await queryShopeeNodesCached(
        `featured:lt${listType}:p${page}:s${sortType}:${limit}`,
        gql,
      );
    }

    const seenIds = new Set<string>();
    const deals: AnnouncedDeal[] = [];
    for (const node of nodes) {
      const deal = mapShopeeNodeToDeal(node, {store, fallbackCategory, nowIso, expiresIso});
      if (!deal || seenIds.has(deal.productId)) continue;
      seenIds.add(deal.productId);
      deals.push(deal);
    }

    deals.sort((a, b) => b.announcedDiscountPercent - a.announcedDiscountPercent);
    console.log(
      `[${formatBrasiliaTimestamp()}] [Shopee OpenAPI] (${modeLabel}): ${deals.length} oferta(s) retornada(s).`,
    );
    return deals;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (isShopeeCredentialAuthError(err)) {
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Shopee OpenAPI] Credenciais rejeitadas pela Shopee (${errMsg}). Pausando novas tentativas por 30 min — confira SHOPEE_APP_ID (numérico) e SHOPEE_APP_SECRET no Painel de Afiliados Shopee > Open API.`,
      );
    } else {
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Shopee OpenAPI] Falha ao buscar ofertas (${cleanQuery || 'destaque'}): ${errMsg}`,
      );
    }
    return [];
  }
}

/**
 * Cross-store search helper for Radar price comparison via Shopee Open API.
 */
export async function fetchLiveShopeeSearchOffer(
  query: string,
  store: StoreConfig,
): Promise<StoreLivePriceCandidate | null> {
  const cleanQuery = query.trim();
  if (!cleanQuery || !isShopeeOpenApiConfigured()) return null;

  try {
    const keywordLiteral = JSON.stringify(cleanQuery);
    const gql = `{productOfferV2(keyword:${keywordLiteral},sortType:${SHOPEE_SORT_TYPE},page:1,limit:15){nodes{${SHOPEE_PRODUCT_FIELDS}}}}`;
    const nodes = await queryShopeeNodesCached(`kw:${cleanQuery.toLowerCase()}:15`, gql);

    const qTokens = normalizeSearchTokens(cleanQuery);
    const queryWantsUsed = /\b(usado|seminovo|recondicionado|renewed|vitrine)\b/i.test(cleanQuery);
    let best: {candidate: StoreLivePriceCandidate; relevance: number; isUsed: boolean} | null = null;

    for (const node of nodes) {
      const title = String(node.productName || '').replace(/\s+/g, ' ').trim();
      const price = parseShopeeNumber(node.priceMin);
      const rawUrl = canonicalizeShopeeProductUrl(String(node.productLink || '').trim());
      if (
        !title ||
        price <= 5 ||
        !rawUrl ||
        isShopeeSearchUrl(rawUrl) ||
        !isDirectShopeeProductUrl(rawUrl)
      ) {
        continue;
      }
      if (isUnwantedAccessoryTitle(cleanQuery, title)) continue;

      const relevance = scoreTitleMatch(qTokens, title);
      if (qTokens.length >= 2 && relevance < 0.45) continue;
      if (!isExactProductSpecMatch(cleanQuery, title)) continue;

      const discountRate = Math.round(parseShopeeNumber(node.priceDiscountRate));
      const referencePrice =
        discountRate > 0 && discountRate < 100
          ? Number((price / (1 - discountRate / 100)).toFixed(2))
          : null;

      const offerLink = String(node.offerLink || '').trim();
      const safeTargetUrl = offerLink && !isShopeeSearchUrl(offerLink) ? offerLink : rawUrl;
      const isUsed = /\b(usado|seminovo|recondicionado|renewed|vitrine)\b/i.test(title);
      const candidate: StoreLivePriceCandidate = {
        storeId: store.id,
        productTitle: title.slice(0, 120),
        imageUrl: normalizeShopeeImageUrl(node.imageUrl),
        price: Math.round(price * 100) / 100,
        referencePrice,
        discountPercent: discountRate > 0 && discountRate < 100 ? discountRate : null,
        installments: `${store.installmentsInfo} de R$ ${(price / 6).toFixed(2).replace('.', ',')}`,
        shipping: store.defaultShipping,
        rawUrl: safeTargetUrl,
        sourceLabel: 'Open API Shopee BR',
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

    console.log(
      `[${formatBrasiliaTimestamp()}] [Shopee OpenAPI] Busca comparador '${cleanQuery}': ${best ? 1 : 0} oferta compatível (${nodes.length} analisada(s)).`,
    );
    return best?.candidate || null;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.warn(
      `[${formatBrasiliaTimestamp()}] [Shopee OpenAPI] Falha na busca comparador '${cleanQuery}': ${errMsg}`,
    );
    return null;
  }
}

/**
 * Fetches and normalizes the official Shopee product image via Open API productOfferV2(itemId).
 * Useful as a reliable fallback when Shopee blocks datacenter HTML scraping for og:image.
 */
export async function fetchShopeeProductImageByItemId(
  itemIdOrUrl: string,
): Promise<string | null> {
  if (!isShopeeOpenApiConfigured()) return null;
  const raw = String(itemIdOrUrl || '').trim();
  if (!raw) return null;

  let itemId: string | null = /^\d{4,}$/.test(raw) ? raw : null;
  if (!itemId) {
    const ids = extractShopeeIdsFromUrl(raw);
    itemId = ids?.itemId || null;
  }
  if (!itemId || !/^\d{4,}$/.test(itemId)) return null;

  try {
    const nodes = await queryShopeeNodesCached(
      `item:${itemId}`,
      `{productOfferV2(itemId:${itemId}){nodes{${SHOPEE_PRODUCT_FIELDS}}}}`,
    );
    const img = normalizeShopeeImageUrl(nodes[0]?.imageUrl);
    return img || null;
  } catch {
    return null;
  }
}

/**
 * Converts a Shopee product/short URL into an official affiliate link using productOfferV2 / generateShortLink.
 * STRICT RULE: Always unwraps redirects to a direct product URL and NEVER converts search/non-product pages.
 */
export async function convertShopeeUrlViaOpenApi(
  inputUrl: string,
  store?: StoreConfig,
): Promise<{
  productId: string;
  title: string;
  affiliateUrl: string;
  rawUrl: string;
  price: number | null;
  referencePrice: number | null;
  discountPercent: number | null;
  imageUrl: string;
} | null> {
  if (!isShopeeOpenApiConfigured()) return null;

  let resolvedUrl = canonicalizeShopeeProductUrl(inputUrl.trim());
  if (!isDirectShopeeProductUrl(resolvedUrl)) {
    try {
      const unwrapped = await unwrapPromoShortlinkUrl(resolvedUrl);
      if (unwrapped) {
        resolvedUrl = canonicalizeShopeeProductUrl(unwrapped);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Shopee OpenAPI] Não foi possível expandir link curto (${inputUrl}): ${errMsg}`,
      );
    }
  }

  // Fallback redirect follow if still on a shortener domain
  if (/s\.shopee\.|shp\.ee\/|shope\.ee\//i.test(resolvedUrl)) {
    try {
      const resp = await fetch(resolvedUrl, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Accept-Language': 'pt-BR,pt;q=0.9',
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (resp.url) {
        resolvedUrl = canonicalizeShopeeProductUrl(resp.url);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Shopee OpenAPI] Falha ao seguir redirect final (${resolvedUrl}): ${errMsg}`,
      );
    }
  }

  // STRICT GUARD: Reject search pages, homepages, collections, or unexpanded shortlinks
  const ids = extractShopeeIdsFromUrl(resolvedUrl);
  const match = resolvedUrl.match(SHOPEE_RE_ITEM_IDS);
  const itemId = ids?.itemId || match?.[2] || match?.[4] || null;

  if (
    !resolvedUrl ||
    isShopeeSearchUrl(resolvedUrl) ||
    !isDirectShopeeProductUrl(resolvedUrl) ||
    !itemId ||
    !/^\d+$/.test(itemId)
  ) {
    console.warn(
      `[${formatBrasiliaTimestamp()}] [Shopee Guard] Link descartado na conversão OpenAPI (não resolveu para página direta de produto / possível link de pesquisa): ${inputUrl} -> ${resolvedUrl}`,
    );
    return null;
  }

  const canonicalProductUrl = canonicalizeShopeeProductUrl(resolvedUrl).split('?')[0];

  const generateOfficialShortLink = async (originProductUrl: string): Promise<string | null> => {
    const originUrl = JSON.stringify(originProductUrl);
    const shortData = await callShopeeGraphql(
      `mutation{generateShortLink(input:{originUrl:${originUrl},subIds:["megaachados027"]}){shortLink}}`,
    );
    const shortLink = String(shortData?.generateShortLink?.shortLink || '').trim();
    if (!shortLink || isShopeeSearchUrl(shortLink)) return null;
    return shortLink;
  };

  try {
    const nodes = await queryShopeeNodesCached(
      `item:${itemId}`,
      `{productOfferV2(itemId:${itemId}){nodes{${SHOPEE_PRODUCT_FIELDS}}}}`,
    );
    const node = nodes[0];
    if (node) {
      const price = parseShopeeNumber(node.priceMin) || null;
      const discount = Math.round(parseShopeeNumber(node.priceDiscountRate)) || null;
      const referencePrice =
        price && discount && discount < 100
          ? Number((price / (1 - discount / 100)).toFixed(2))
          : null;
      const nodeDirectRaw = canonicalizeShopeeProductUrl(
        String(node.productLink || canonicalProductUrl).trim(),
      );
      const safeRawUrl =
        isDirectShopeeProductUrl(nodeDirectRaw) && !isShopeeSearchUrl(nodeDirectRaw)
          ? nodeDirectRaw
          : canonicalProductUrl;

      let affiliateUrl = String(node.offerLink || '').trim();
      if (!affiliateUrl || isShopeeSearchUrl(affiliateUrl)) {
        affiliateUrl =
          (await generateOfficialShortLink(safeRawUrl)) ||
          (store?.affiliateTag ? buildAffiliateUrl(safeRawUrl, store) : '');
      }
      if (!affiliateUrl || isShopeeSearchUrl(affiliateUrl)) {
        console.warn(
          `[${formatBrasiliaTimestamp()}] [Shopee Guard] Não foi possível gerar link de afiliado válido para o produto ${itemId}.`,
        );
        return null;
      }

      return {
        productId: String(node.itemId || itemId),
        title: String(node.productName || 'Oferta Shopee').trim(),
        affiliateUrl,
        rawUrl: safeRawUrl,
        price,
        referencePrice,
        discountPercent: discount,
        imageUrl: normalizeShopeeImageUrl(node.imageUrl),
      };
    }

    const shortLink = await generateOfficialShortLink(canonicalProductUrl);
    if (!shortLink) {
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Shopee Guard] generateShortLink não retornou link curto para ${canonicalProductUrl}.`,
      );
      return null;
    }

    return {
      productId: itemId,
      title: 'Oferta Shopee',
      affiliateUrl: shortLink,
      rawUrl: canonicalProductUrl,
      price: null,
      referencePrice: null,
      discountPercent: null,
      imageUrl: '',
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.warn(
      `[${formatBrasiliaTimestamp()}] [Shopee OpenAPI] Falha ao converter URL Shopee: ${errMsg}`,
    );
    return null;
  }
}
