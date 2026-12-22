import type {AnnouncedDeal, StoreConfig} from '../src/types.ts';
import {buildAffiliateUrl} from './radarStateUtils.ts';
import {extractBrandFromProductTitle, mapRetailerCategory} from './storeCatalogData.ts';
import {
  buildCleanUrlSlug,
  isExactProductSpecMatch,
  isUnwantedAccessoryTitle,
  normalizeSearchTokens,
  scoreTitleMatch,
  type StoreLivePriceCandidate,
} from './storeScrapers.ts';
import {decodeHtmlEntities} from './textJsonUtils.ts';
import {formatBrasiliaTimestamp} from './whatsappDirect.ts';

/**
 * Magazine Luiza stealth scraper using Playwright Chromium, adapted from magalu.py.
 * Launches headless Chromium with --disable-blink-features=AutomationControlled and
 * navigator.webdriver masking, extracts first from __NEXT_DATA__, and falls back to
 * rendered HTML (/p/) anchors when needed.
 */

const MAGALU_SEARCH_URL = 'https://www.magazineluiza.com.br/busca/{term}/';
const MAGALU_DEFAULT_TERMS = ['smartphone', 'notebook', 'tv', 'airfryer'];
const MAGALU_STEALTH_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const MAGALU_CACHE_TTL_MS = 4 * 60 * 1000;

let loggedPlaywrightDisabledOnce = false;

export function isMagaluPlaywrightEnabled(): boolean {
  return String(process.env.ENABLE_MAGALU_PLAYWRIGHT || 'false').trim().toLowerCase() === 'true';
}

function logPlaywrightDisabledOnce(): void {
  if (loggedPlaywrightDisabledOnce) return;
  loggedPlaywrightDisabledOnce = true;
  console.log(
    '[Magalu Scraper] Playwright/Chromium desativado por padrão (ENABLE_MAGALU_PLAYWRIGHT=false) para economizar banda e memória.',
  );
}

interface RawMagaluOffer {
  productId: string;
  title: string;
  price: number;
  referencePrice: number | null;
  imageUrl: string;
  rawUrl: string;
  source: 'next_data' | 'html_fallback';
}

const magaluTermCache = new Map<string, {offers: RawMagaluOffer[]; fetchedAtMs: number}>();
let magaluPlaywrightQueue: Promise<void> = Promise.resolve();

export function isMagaluUrl(url: string): boolean {
  return /(?:magazineluiza\.com\.br|magazinetvoce\.com\.br|magazinevoce\.com\.br|mglu\.ec)/i.test(
    url,
  );
}

function parsePrecoBr(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw * 100) / 100 : null;
  }
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[^\d.,]/g, '').trim();
  if (!cleaned) return null;

  let normalized = cleaned;
  if (cleaned.includes(',') && cleaned.includes('.')) {
    normalized = cleaned.replace(/\./g, '').replace(',', '.');
  } else if (cleaned.includes(',')) {
    normalized = cleaned.replace(',', '.');
  }
  const value = Number(normalized);
  return Number.isFinite(value) && value > 0 ? Math.round(value * 100) / 100 : null;
}

function normalizeMagaluImageUrl(raw: unknown): string {
  let candidate = '';
  if (Array.isArray(raw) && raw.length > 0) {
    candidate = String(raw[0] || '').trim();
  } else if (typeof raw === 'string') {
    candidate = raw.trim();
  }
  if (!candidate) return '';
  if (candidate.startsWith('//')) candidate = `https:${candidate}`;
  // Magalu image templates sometimes contain {w}x{h}
  candidate = candidate.replace(/\{w\}x\{h\}/gi, '618x463');
  return /^https?:\/\//i.test(candidate) ? candidate : '';
}

function buildMagaluProductUrl(productId: string, title: string, pathHint?: string): string {
  const cleanHint = String(pathHint || '').trim();
  if (cleanHint) {
    if (/^https?:\/\/(?:www\.)?magazineluiza\.com\.br\/.*\/p\/[a-z0-9]+/i.test(cleanHint)) {
      return cleanHint.split('?')[0];
    }
    if (/^\/.*\/p\/[a-z0-9]+/i.test(cleanHint)) {
      return `https://www.magazineluiza.com.br${cleanHint.split('?')[0]}`;
    }
  }
  const slug = buildCleanUrlSlug(title);
  return slug
    ? `https://www.magazineluiza.com.br/${slug}/p/${productId}/`
    : `https://www.magazineluiza.com.br/p/${productId}/`;
}

function buildMagaluAffiliateLink(rawUrl: string, productId: string, store?: StoreConfig): string {
  if (store && store.affiliateTag?.trim()) {
    return buildAffiliateUrl(rawUrl, store);
  }
  const fallbackTag = 'magazinemegaachados027';
  return `https://www.magazinevoce.com.br/${fallbackTag}/p/${productId}/`;
}

function extractOffersFromMagaluHtml(html: string): {
  offers: RawMagaluOffer[];
  source: 'next_data' | 'html_fallback' | 'none';
} {
  const offersById = new Map<string, RawMagaluOffer>();

  // 1. Primary extraction: <script id="__NEXT_DATA__"> JSON (same strategy as magalu.py)
  const nextDataMatch = html.match(
    /<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i,
  );
  if (nextDataMatch?.[1]) {
    try {
      const data = JSON.parse(nextDataMatch[1]) as {
        props?: {
          pageProps?: {
            data?: {search?: {products?: Array<Record<string, unknown>>}};
            products?: Array<Record<string, unknown>>;
          };
        };
      };
      const pageProps = data?.props?.pageProps;
      const produtos =
        pageProps?.data?.search?.products ||
        pageProps?.products ||
        [];

      for (const p of produtos) {
        const productId = String(p?.id || p?.code || '').trim();
        const title = decodeHtmlEntities(String(p?.title || p?.name || ''))
          .replace(/\s+/g, ' ')
          .trim();
        if (!productId || !title) continue;

        const priceObj =
          p?.price && typeof p.price === 'object' ? (p.price as Record<string, unknown>) : null;
        const bestPrice =
          parsePrecoBr(priceObj?.bestPrice) ??
          parsePrecoBr(priceObj?.price) ??
          parsePrecoBr(p?.price);

        if (!bestPrice || bestPrice < 10) continue;

        const listPriceCandidate =
          parsePrecoBr(priceObj?.price) ??
          parsePrecoBr(priceObj?.fullPrice) ??
          parsePrecoBr(priceObj?.listPrice);
        const referencePrice =
          listPriceCandidate && listPriceCandidate > bestPrice * 1.03 && listPriceCandidate < bestPrice * 4
            ? listPriceCandidate
            : null;

        const imageUrl = normalizeMagaluImageUrl(p?.image ?? p?.img);
        const pathHint = typeof p?.path === 'string' ? p.path : typeof p?.url === 'string' ? p.url : '';
        const rawUrl = buildMagaluProductUrl(productId, title, pathHint);

        offersById.set(productId, {
          productId,
          title: title.slice(0, 120),
          price: bestPrice,
          referencePrice,
          imageUrl,
          rawUrl,
          source: 'next_data',
        });
      }
    } catch {
      // Fall through to HTML fallback if __NEXT_DATA__ JSON fails to parse
    }
  }

  if (offersById.size > 0) {
    return {offers: Array.from(offersById.values()), source: 'next_data'};
  }

  // 2. Fallback: scan rendered HTML <a href="..."> elements containing /p/ (same as magalu.py)
  const anchorRe = /<a\b[^>]*href=["']([^"']*\/p\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorRe.exec(html)) !== null) {
    const href = match[1];
    const innerHtml = match[2];

    const idMatch = href.match(/\/p\/(?:[^/]+\/)?([a-z0-9]{5,16})/i);
    if (!idMatch?.[1]) continue;
    const productId = idMatch[1];
    if (offersById.has(productId)) continue;

    const rawText = decodeHtmlEntities(innerHtml.replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim();
    if (rawText.length < 5) continue;

    const priceMatches = [...rawText.matchAll(/R\$\s?([\d.,]+)/g)];
    if (priceMatches.length === 0) continue;

    const parsedPrices = priceMatches
      .map((m) => parsePrecoBr(m[1]))
      .filter((v): v is number => v !== null && v >= 10);
    if (parsedPrices.length === 0) continue;

    // When both "De R$ X" and "Por R$ Y" appear in card text, lowest valid price is current price
    const price = parsedPrices[parsedPrices.length - 1];
    const highest = Math.max(...parsedPrices);
    const referencePrice =
      highest > price * 1.03 && highest < price * 4 ? highest : null;

    const cleanTitle = rawText.replace(/\b(?:de\s+)?R\$\s?[\d.,]+.*$/i, '').trim() || rawText;
    if (cleanTitle.length < 5) continue;

    const imgMatch = innerHtml.match(/<img[^>]+src=["']([^"']+)["']/i);
    const imageUrl = normalizeMagaluImageUrl(imgMatch?.[1] || '');
    const rawUrl = buildMagaluProductUrl(productId, cleanTitle, href);

    offersById.set(productId, {
      productId,
      title: cleanTitle.slice(0, 120),
      price,
      referencePrice,
      imageUrl,
      rawUrl,
      source: 'html_fallback',
    });
  }

  const offers = Array.from(offersById.values());
  return {offers, source: offers.length > 0 ? 'html_fallback' : 'none'};
}

function runSerializedPlaywright<T>(task: () => Promise<T>): Promise<T> {
  const next = magaluPlaywrightQueue.then(task, task);
  magaluPlaywrightQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function scrapeMagaluTermsWithPlaywright(
  terms: string[],
): Promise<Map<string, RawMagaluOffer[]>> {
  const results = new Map<string, RawMagaluOffer[]>();
  const termsToScrape: string[] = [];

  for (const term of terms) {
    const key = term.toLowerCase();
    const cached = magaluTermCache.get(key);
    if (cached && Date.now() - cached.fetchedAtMs < MAGALU_CACHE_TTL_MS) {
      results.set(term, cached.offers);
    } else {
      termsToScrape.push(term);
    }
  }

  if (termsToScrape.length === 0) {
    return results;
  }

  if (!isMagaluPlaywrightEnabled()) {
    logPlaywrightDisabledOnce();
    return results;
  }

  return runSerializedPlaywright(async () => {
    const remainingTerms: string[] = [];
    for (const term of termsToScrape) {
      const key = term.toLowerCase();
      const cached = magaluTermCache.get(key);
      if (cached && Date.now() - cached.fetchedAtMs < MAGALU_CACHE_TTL_MS) {
        results.set(term, cached.offers);
      } else {
        remainingTerms.push(term);
      }
    }
    if (remainingTerms.length === 0) return results;

    let browser: Awaited<ReturnType<typeof import('playwright')['chromium']['launch']>> | null =
      null;
    try {
      const {chromium} = await import('playwright');
      browser = await chromium.launch({
        headless: true,
        args: [
          '--disable-blink-features=AutomationControlled',
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
        ],
      });

      const context = await browser.newContext({
        userAgent: MAGALU_STEALTH_UA,
        viewport: {width: 1366, height: 768},
        locale: 'pt-BR',
      });
      const page = await context.newPage();

      // Hide navigator.webdriver flag to bypass Cloudflare/bot detection (same as magalu.py)
      await page.addInitScript(
        "Object.defineProperty(navigator, 'webdriver', {get: () => undefined})",
      );

      for (const term of remainingTerms) {
        const url = MAGALU_SEARCH_URL.replace('{term}', encodeURIComponent(term));
        try {
          await page.goto(url, {waitUntil: 'domcontentloaded', timeout: 30_000});
          await page.waitForTimeout(3000);

          // Trigger lazy-loading on Magalu search results (same as magalu.py)
          await page.evaluate('window.scrollBy(0, 600)');
          await page.waitForTimeout(1500);

          const html = await page.content();
          const extracted = extractOffersFromMagaluHtml(html);

          magaluTermCache.set(term.toLowerCase(), {
            offers: extracted.offers,
            fetchedAtMs: Date.now(),
          });
          if (magaluTermCache.size > 40) {
            const oldestKey = magaluTermCache.keys().next().value;
            if (oldestKey) magaluTermCache.delete(oldestKey);
          }

          results.set(term, extracted.offers);
          const sourceInfo =
            extracted.source === 'next_data'
              ? 'via __NEXT_DATA__'
              : extracted.source === 'html_fallback'
                ? 'via HTML fallback /p/'
                : 'sem resultados';
          console.log(
            `[${formatBrasiliaTimestamp()}] [Magalu Playwright] ('${term}'): ${extracted.offers.length} oferta(s) retornada(s) (${sourceInfo}).`,
          );
        } catch (termErr) {
          const errMsg = termErr instanceof Error ? termErr.message : String(termErr);
          console.warn(
            `[${formatBrasiliaTimestamp()}] [Magalu Playwright] Erro na busca ('${term}'): ${errMsg}`,
          );
          results.set(term, []);
        }
      }
    } catch (generalErr) {
      const errMsg = generalErr instanceof Error ? generalErr.message : String(generalErr);
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Magalu Playwright] Falha ao iniciar Playwright Chromium: ${errMsg}`,
      );
      for (const term of remainingTerms) {
        results.set(term, []);
      }
    } finally {
      if (browser) {
        await browser.close().catch(() => {});
      }
    }

    return results;
  });
}

function mapMagaluOfferToDeal(
  offer: RawMagaluOffer,
  opts: {
    store: StoreConfig;
    fallbackCategory: string;
    nowIso: string;
    expiresIso: string;
  },
): AnnouncedDeal {
  const {store, fallbackCategory, nowIso, expiresIso} = opts;
  const referencePrice =
    offer.referencePrice && offer.referencePrice > offer.price
      ? offer.referencePrice
      : Number((offer.price * 1.15).toFixed(2));
  const discountPct =
    referencePrice > offer.price
      ? Number((((referencePrice - offer.price) / referencePrice) * 100).toFixed(1))
      : 0;

  const affiliateUrl = buildMagaluAffiliateLink(offer.rawUrl, offer.productId, store);
  const category = mapRetailerCategory(offer.title, fallbackCategory);
  const brand = extractBrandFromProductTitle(offer.title, store.name);
  const installments =
    offer.price < 20
      ? 'À vista no Pix ou Cartão'
      : `${store.installmentsInfo} de R$ ${(offer.price / 10).toFixed(2).replace('.', ',')}`;

  return {
    id: `deal-live-magalu-${offer.productId}`,
    productId: `magalu-${offer.productId}`,
    productName: offer.title.slice(0, 120),
    category,
    brand,
    imageUrl: offer.imageUrl,
    storeId: store.id,
    storeName: store.name,
    announcedPrice: Math.round(offer.price * 100) / 100,
    referencePrice: Math.round(referencePrice * 100) / 100,
    announcedDiscountPercent: discountPct,
    installments,
    shipping: store.defaultShipping,
    rawUrl: offer.rawUrl,
    affiliateUrl,
    verifiedByManualSearch: true,
    isLiveDiscovered: true,
    announcedAt: nowIso,
    expiresAt: expiresIso,
    lastVerifiedAt: nowIso,
  };
}

async function fetchMagaluTermsViaHttp(
  terms: string[],
  page = 1,
): Promise<Map<string, RawMagaluOffer[]>> {
  const results = new Map<string, RawMagaluOffer[]>();
  const safePage = Math.max(1, Math.min(6, Math.floor(page)));

  for (const term of terms) {
    const cacheKey = `http:${term.toLowerCase()}:p${safePage}`;
    const cached = magaluTermCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAtMs < MAGALU_CACHE_TTL_MS) {
      results.set(term, cached.offers);
      continue;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7_500);
    try {
      const baseUrl =
        term === '__ofertasdodia__'
          ? `https://www.magazineluiza.com.br/selecao/ofertasdodia/?page=${safePage}`
          : `${MAGALU_SEARCH_URL.replace('{term}', encodeURIComponent(term))}?page=${safePage}`;
      const resp = await fetch(baseUrl, {
        headers: {
          'User-Agent': MAGALU_STEALTH_UA,
          'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          Referer: 'https://www.magazineluiza.com.br/',
        },
        signal: controller.signal,
      });
      if (!resp.ok) {
        results.set(term, []);
        continue;
      }
      const html = await resp.text();
      const extracted = extractOffersFromMagaluHtml(html);
      if (extracted.offers.length > 0) {
        magaluTermCache.set(cacheKey, {
          offers: extracted.offers,
          fetchedAtMs: Date.now(),
        });
        if (magaluTermCache.size > 60) {
          const oldestKey = magaluTermCache.keys().next().value;
          if (oldestKey) magaluTermCache.delete(oldestKey);
        }
      }
      results.set(term, extracted.offers);
    } catch {
      results.set(term, []);
    } finally {
      clearTimeout(timer);
    }
  }

  return results;
}

/**
 * Fetches live Magazine Luiza deals using lightweight HTTP extraction first (supports page rotation)
 * and falls back to Playwright stealth mode when ENABLE_MAGALU_PLAYWRIGHT=true.
 */
export async function fetchLiveMagaluDeals(opts: {
  query?: string;
  terms?: string[];
  page?: number;
  fallbackCategory: string;
  store: StoreConfig;
  nowIso: string;
  expiresIso: string;
}): Promise<AnnouncedDeal[]> {
  const {query, terms, page = 1, fallbackCategory, store, nowIso, expiresIso} = opts;
  const cleanQuery = String(query || '').trim();
  const effectiveTerms = cleanQuery
    ? [cleanQuery]
    : Array.isArray(terms) && terms.length > 0
      ? terms.map((t) => t.trim()).filter(Boolean).slice(0, 2)
      : [
          '__ofertasdodia__',
          MAGALU_DEFAULT_TERMS[Math.floor(Date.now() / (5 * 60 * 1000)) % MAGALU_DEFAULT_TERMS.length],
        ];

  const scrapedByTerm = await fetchMagaluTermsViaHttp(effectiveTerms, page);
  const seenIds = new Set<string>();
  const deals: AnnouncedDeal[] = [];

  for (const list of scrapedByTerm.values()) {
    for (const rawOffer of list) {
      if (seenIds.has(rawOffer.productId)) continue;
      seenIds.add(rawOffer.productId);
      deals.push(mapMagaluOfferToDeal(rawOffer, {store, fallbackCategory, nowIso, expiresIso}));
    }
  }

  if (deals.length === 0 && isMagaluPlaywrightEnabled()) {
    const pwTerms = effectiveTerms.filter((t) => t !== '__ofertasdodia__');
    if (pwTerms.length > 0) {
      const pwScraped = await scrapeMagaluTermsWithPlaywright(pwTerms);
      for (const list of pwScraped.values()) {
        for (const rawOffer of list) {
          if (seenIds.has(rawOffer.productId)) continue;
          seenIds.add(rawOffer.productId);
          deals.push(mapMagaluOfferToDeal(rawOffer, {store, fallbackCategory, nowIso, expiresIso}));
        }
      }
    }
  }

  deals.sort((a, b) => b.announcedDiscountPercent - a.announcedDiscountPercent);
  return deals;
}

/**
 * Cross-store search helper for Radar price comparison via Magazine Luiza Playwright stealth.
 */
export async function fetchLiveMagaluSearchOffer(
  query: string,
  store: StoreConfig,
): Promise<StoreLivePriceCandidate | null> {
  const cleanQuery = query.trim();
  if (!cleanQuery) return null;

  const scrapedByTerm = await scrapeMagaluTermsWithPlaywright([cleanQuery]);
  const list = scrapedByTerm.get(cleanQuery) || [];
  if (list.length === 0) return null;

  const qTokens = normalizeSearchTokens(cleanQuery);
  const queryWantsUsed = /\b(usado|seminovo|recondicionado|renewed|vitrine)\b/i.test(cleanQuery);
  let best: {candidate: StoreLivePriceCandidate; relevance: number; isUsed: boolean} | null = null;

  for (const offer of list) {
    if (isUnwantedAccessoryTitle(cleanQuery, offer.title)) continue;
    const relevance = scoreTitleMatch(qTokens, offer.title);
    if (qTokens.length >= 2 && relevance < 0.45) continue;
    if (!isExactProductSpecMatch(cleanQuery, offer.title)) continue;

    const isUsed = /\b(usado|seminovo|recondicionado|renewed|vitrine)\b/i.test(offer.title);
    const discountPercent =
      offer.referencePrice && offer.referencePrice > offer.price
        ? Number((((offer.referencePrice - offer.price) / offer.referencePrice) * 100).toFixed(1))
        : null;

    const candidate: StoreLivePriceCandidate = {
      storeId: store.id,
      productTitle: offer.title.slice(0, 120),
      imageUrl: offer.imageUrl,
      price: offer.price,
      referencePrice: offer.referencePrice,
      discountPercent,
      installments: `${store.installmentsInfo} de R$ ${(offer.price / 10).toFixed(2).replace('.', ',')}`,
      shipping: store.defaultShipping,
      rawUrl: offer.rawUrl,
      sourceLabel: 'Direto Magalu (Stealth)',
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
}

/**
 * Converts a single Magazine Luiza URL using Playwright stealth mode (adapted from magalu.py converter).
 */
export async function convertMagaluUrlWithPlaywright(
  url: string,
  store?: StoreConfig,
): Promise<{
  productId: string;
  title: string;
  affiliateUrl: string;
  rawUrl: string;
  price: number | null;
  imageUrl: string;
}> {
  const idMatch = url.match(/\/p\/(?:[^/]+\/)?([a-z0-9]+)/i);
  const productId = idMatch?.[1] || `magalu_${Math.floor(Date.now() / 1000)}`;
  const affiliateUrl = buildMagaluAffiliateLink(url, productId, store);

  let title = `Produto Magalu (${productId})`;
  let price: number | null = null;
  let imageUrl = '';

  if (!isMagaluPlaywrightEnabled()) {
    logPlaywrightDisabledOnce();
    return {
      productId,
      title,
      price,
      imageUrl,
      affiliateUrl,
      rawUrl: url,
    };
  }

  await runSerializedPlaywright(async () => {
    let browser: Awaited<ReturnType<typeof import('playwright')['chromium']['launch']>> | null =
      null;
    try {
      const {chromium} = await import('playwright');
      browser = await chromium.launch({
        headless: true,
        args: [
          '--disable-blink-features=AutomationControlled',
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
        ],
      });
      const page = await browser.newPage({userAgent: MAGALU_STEALTH_UA});
      await page.addInitScript(
        "Object.defineProperty(navigator, 'webdriver', {get: () => undefined})",
      );

      await page.goto(url, {waitUntil: 'domcontentloaded', timeout: 25_000});
      await page.waitForTimeout(2000);

      const html = await page.content();
      const titleMatch = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
      if (titleMatch?.[1]) {
        const clean = decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '')).trim();
        if (clean) title = clean.slice(0, 120);
      }

      const priceMatch = html.match(/R\$\s?([\d.,]+)/);
      if (priceMatch?.[1]) {
        price = parsePrecoBr(priceMatch[1]);
      }

      const ogImgMatch = html.match(
        /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
      );
      if (ogImgMatch?.[1]) {
        imageUrl = normalizeMagaluImageUrl(ogImgMatch[1]);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Magalu Playwright] Falha ao converter URL Magalu: ${errMsg}`,
      );
    } finally {
      if (browser) {
        await browser.close().catch(() => {});
      }
    }
  });

  return {
    productId,
    title,
    affiliateUrl,
    rawUrl: url,
    price,
    imageUrl,
  };
}
