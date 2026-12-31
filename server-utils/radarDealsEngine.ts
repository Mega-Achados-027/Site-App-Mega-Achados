import type {
  AlertNotification,
  AnnouncedDeal,
  AppStateSnapshot,
  CouponSyncMeta,
  CrossStoreProductOffer,
  DealScanCycleReport,
  GroupForwardEntry,
  LiveProductStoreSearchResult,
  MonitoredProduct,
  PricePoint,
  StoreConfig,
  StoreCoupon,
  StoreOffer,
  StoreProductCoupon,
  StoreScanDiagnostic,
} from '../src/types.ts';
import {
  buildSafeStoreInstallments,
  DEFAULT_WHATSAPP_TEMPLATE,
  formatWhatsAppPromoMessage,
  isAmazonShortUrl,
} from '../src/utils/affiliate.ts';
import {
  evaluateExactProductMatch,
  evaluateSearchQueryMatch,
  extractProductIdentity,
} from '../src/utils/productMatcher.ts';
import {extractProductMetadataFromAnyUrl} from './customerLinkCompare.ts';
import {
  buildNormalizedCacheKey,
  getGeminiClient,
  isGeminiAuthKeyError,
  markGeminiKeyRejected,
  runGroundedJsonSearch,
} from './geminiClient.ts';
import {unwrapPromoShortlinkUrl} from './mirrorUrlUtils.ts';
import {
  generateMlAffiliateLinkWithSession,
  getCachedMlShortUrl,
  isMlSessionConnected,
  isOfficialMlShortUrl,
} from './mlLinkBuilder.ts';
import {
  getExistingRedisProductKeys,
  resolveBestCanonicalProductId,
} from './postedProductDedupStore.ts';
import {
  COUPON_REFRESH_INTERVAL_MS,
  DEAL_TTL_MS,
  buildAffiliateUrl,
  buildCouponMeta,
  buildDealFeedMeta,
  buildGroupDealMessage,
  evaluateProductForAnnouncement,
  isMonsterMultiPackOfSixOrMore,
  recomputeProductMetrics,
  syncDealsIntoRadarProducts,
} from './radarStateUtils.ts';
import {
  PROMOBIT_COUPON_ROUTES,
  attachEligibleLiveCouponToDeal as attachEligibleLiveCouponToDealBase,
  buildValidStoreSearchUrl,
  cleanProductTitleForStoreSearch,
  evaluateCouponCompatibilityForProduct as evaluateCouponCompatibilityForProductBase,
  getStoreCouponLandingUrl,
  isCouponTextExpired,
  isFakeProductUrl,
  isStoreSearchUrl,
  matchConfiguredStore,
  normalizeDealCategory,
  parseMaxPurchaseValue,
  parseMinPurchaseValue,
} from './storeCatalogData.ts';
import {
  CATEGORY_TO_SEARCH_QUERY,
  LIVE_DEAL_TOPICS,
  canonicalizeDirectStoreProductUrl,
  fetchBuscapeCrossStoreOffers,
  fetchLiveAmazonDeals,
  fetchLiveAmazonSearchOffer,
  fetchLiveKabumDeals,
  fetchLiveKabumSearchOffer,
  fetchLiveMercadoLivreDirectDeals,
  fetchLiveMercadoLivreSearchOffer,
  fetchLiveMonsterEnergyDealsForAmazonAndShopee,
  fetchLivePechinchouMercadoLivreDeals,
  fetchLivePechinchouStoreDeals,
  fetchLivePromobitCouponsForStore,
  fetchPromobitPageCouponOffers,
  fetchPromobitStoreOffers,
  fetchPromobitUrlValidation,
  getAmazonCircuitBreakerStatus,
  isExactProductSpecMatch,
  isUnwantedAccessoryTitle,
  isUrlSlugConsistentWithTitle,
  normalizeSearchTokens,
  resolveDirectProductUrlForDeal,
  scoreTitleMatch,
  verifyDealProductExistsOnStore,
  type PechinchouPromoEntry,
  type StoreLivePriceCandidate,
} from './storeScrapers.ts';
import {
  loadRadarRotationStateFromRedis,
  saveRadarRotationStateToRedis,
  type StoreRotationPointer,
} from './redisConfigStore.ts';
import {
  containsBlockedShopeeSearchUrl,
  isDirectShopeeProductUrl,
  isShopeeSearchUrl,
  normalizeShopeeImageUrl,
} from './mirrorUrlUtils.ts';
import {fetchLiveMagaluDeals, fetchLiveMagaluSearchOffer} from './magaluPlaywrightScraper.ts';
import {
  convertShopeeUrlViaOpenApi,
  fetchLiveShopeeDeals,
  fetchLiveShopeeSearchOffer,
  fetchShopeeProductImageByItemId,
  getShopeeCredentialsDiagnostic,
  isOfficialShopeeAffiliateUrl,
  isShopeeOpenApiConfigured,
} from './shopeeOpenApi.ts';
import {stripHtmlTags} from './textJsonUtils.ts';
import {fetchSafeWhatsappImage} from './whatsappDirect.ts';

export interface RadarDealsEngineDeps {
  getState: () => AppStateSnapshot;
  saveState: (nextState: AppStateSnapshot) => void;
  broadcast: (type: string, payload: unknown) => void;
  forwardDealsToWhatsappGroup: (
    deals: AnnouncedDeal[],
    options?: {force?: boolean},
  ) => Promise<GroupForwardEntry[]>;
  dispatchOptionalWebhook: (webhookUrl: string, alert: AlertNotification) => Promise<boolean>;
  dispatchTargetPriceEmailAlert: (alert: AlertNotification) => Promise<{ok: boolean; detail: string}>;
}

const GEMINI_COUPON_CACHE_TTL_MS = 90 * 60_000; // 90 min TTL to minimize repeated Gemini calls

export function createRadarDealsEngine(deps: RadarDealsEngineDeps) {
  const {
    getState,
    saveState,
    broadcast,
    forwardDealsToWhatsappGroup,
    dispatchOptionalWebhook,
    dispatchTargetPriceEmailAlert,
  } = deps;

  // Tracks coupons that failed live re-verification or were confirmed exhausted
  const deadCouponKeys = new Set<string>();

  const RADAR_CYCLE_TIMEOUT_MS = 165_000;
  const RADAR_LOCK_STUCK_MS = 3 * 60 * 1000; // 3 minutos — libera lock automaticamente se travar
  const PER_STORE_TIMEOUT_MS = 48_000; // 48 segundos máximo por loja (sempre salva parciais)
  const TARGET_NEW_DEALS_PER_STORE = 5; // Meta mínima de 4-6 ofertas novas por loja em cada ciclo
  const MAX_NEW_DEALS_PER_STORE = 6;
  const MAX_ANNOUNCED_DEALS_KEEP = 80;

  let isVerifyingActiveDeals = false;
  let isVerifyingActiveDealsStartedAtMs = 0;
  let isRepairingSearchUrlDeals = false;
  let hasCompletedInitialDealUrlRepair = false;
  let manualSearchCursor = 0;
  let isPublishingScheduledDeals = false;
  let isPublishingScheduledDealsStartedAtMs = 0;
  let isRefreshingCoupons = false;
  let isRefreshingCouponsStartedAtMs = 0;
  let isReverifyingDealCoupons = false;
  let isReverifyingDealCouponsStartedAtMs = 0;
  let isScanningPrice = false;
  let isScanningPriceStartedAtMs = 0;

  let rotationHydratedFromRedis = false;
  const storeRotationPointers: Record<string, StoreRotationPointer> = {};

  async function ensureRotationPointersHydrated(): Promise<void> {
    if (rotationHydratedFromRedis) return;
    rotationHydratedFromRedis = true;
    try {
      const persisted = await loadRadarRotationStateFromRedis();
      if (persisted?.stores) {
        for (const [storeId, ptr] of Object.entries(persisted.stores)) {
          storeRotationPointers[storeId] = ptr;
        }
      }
    } catch {
      // Fall back to in-memory pointers seamlessly
    }
  }

  function getOrInitStorePointer(storeId: string, storeIndex: number): StoreRotationPointer {
    if (!storeRotationPointers[storeId]) {
      storeRotationPointers[storeId] = {
        termIndex: (storeIndex * 5) % LIVE_DEAL_TOPICS.length,
        page: 1,
        sortIndex: storeIndex % 4,
        routeIndex: (storeIndex * 3) % Math.max(1, PROMOBIT_COUPON_ROUTES.length),
        updatedAt: new Date().toISOString(),
      };
    }
    return storeRotationPointers[storeId];
  }

  async function runRadarCycleWithTimeout<T>(
    label: string,
    task: () => Promise<T>,
    timeoutMs = RADAR_CYCLE_TIMEOUT_MS,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        task(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`[Radar Timeout] ${label} excedeu ${Math.round(timeoutMs / 1000)}s`));
          }, timeoutMs);
          if (typeof (timer as {unref?: () => void}).unref === 'function') {
            (timer as {unref: () => void}).unref();
          }
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const evaluateCouponCompatibilityForProduct = (
    cpn: StoreCoupon,
    opts: {
      productTitle: string;
      brand?: string;
      category?: string;
      price: number | null;
      nowMs?: number;
    },
  ) => evaluateCouponCompatibilityForProductBase(cpn, {...opts, deadCouponKeys});

  const attachEligibleLiveCouponToDeal = (deal: AnnouncedDeal, liveCoupons: StoreCoupon[]) =>
    attachEligibleLiveCouponToDealBase(deal, liveCoupons, deadCouponKeys);

  async function resolveVerifiedImageForDeal(deal: {
    productName: string;
    rawUrl: string;
    imageUrl?: string;
  }): Promise<{imageUrl: string; buffer: Buffer; mimetype: string} | null> {
    const currentImg =
      normalizeShopeeImageUrl(deal.imageUrl) || String(deal.imageUrl || '').trim();
    const isKnownDeadAmazonImage = /61wP6R8e5UL|61\+1wW4yB4L|61I0sB7vHFL/i.test(currentImg);

    if (currentImg && !isKnownDeadAmazonImage) {
      const directFetched = await fetchSafeWhatsappImage(currentImg);
      if (directFetched) {
        return {
          imageUrl: currentImg,
          buffer: directFetched.buffer,
          mimetype: directFetched.mimetype,
        };
      }
    }

    // 0. For Shopee links, recover official product image via Shopee Open API (bypasses HTML bot wall)
    if (deal.rawUrl && /shopee\.com\.br|s\.shopee\.|shp\.ee|shope\.ee/i.test(deal.rawUrl)) {
      try {
        const shopeeApiImg = await fetchShopeeProductImageByItemId(deal.rawUrl);
        if (shopeeApiImg) {
          const fetched = await fetchSafeWhatsappImage(shopeeApiImg);
          if (fetched) {
            return {
              imageUrl: shopeeApiImg,
              buffer: fetched.buffer,
              mimetype: fetched.mimetype,
            };
          }
        }
      } catch {
        // Fall through to Promobit / metadata lookup
      }
    }

    // 1. Recover product image via Promobit URL validator
    if (deal.rawUrl) {
      const promobitVal = await fetchPromobitUrlValidation(deal.rawUrl);
      if (promobitVal?.imageUrl) {
        const normalizedPbImg = normalizeShopeeImageUrl(promobitVal.imageUrl) || promobitVal.imageUrl;
        const fetched = await fetchSafeWhatsappImage(normalizedPbImg);
        if (fetched) {
          return {
            imageUrl: normalizedPbImg,
            buffer: fetched.buffer,
            mimetype: fetched.mimetype,
          };
        }
      }

      // 2. Recover product image via direct store page metadata
      try {
        const meta = await extractProductMetadataFromAnyUrl(deal.rawUrl);
        if (meta.imageUrl) {
          const fetched = await fetchSafeWhatsappImage(meta.imageUrl);
          if (fetched) {
            return {
              imageUrl: meta.imageUrl,
              buffer: fetched.buffer,
              mimetype: fetched.mimetype,
            };
          }
        }
      } catch {
        // Fall through to cross-store image lookup
      }
    }

    // 3. Recover product image via cross-store search by product name
    if (deal.productName && deal.productName.trim().length >= 4) {
      try {
        const searchRes = await searchProductAcrossConfiguredStores(deal.productName);
        const candidateUrls: string[] = [];
        if (searchRes.productImageUrl) candidateUrls.push(searchRes.productImageUrl);
        for (const offer of searchRes.results) {
          if (offer.imageUrl && !candidateUrls.includes(offer.imageUrl)) {
            candidateUrls.push(offer.imageUrl);
          }
        }
        for (const candidateUrl of candidateUrls.slice(0, 4)) {
          const fetched = await fetchSafeWhatsappImage(candidateUrl);
          if (fetched) {
            return {
              imageUrl: candidateUrl,
              buffer: fetched.buffer,
              mimetype: fetched.mimetype,
            };
          }
        }
      } catch {
        // Ignore search fallback errors
      }
    }

    return null;
  }

  async function verifyAndHealActiveDealsAndImages(): Promise<void> {
    if (isVerifyingActiveDeals) {
      if (
        isVerifyingActiveDealsStartedAtMs > 0 &&
        Date.now() - isVerifyingActiveDealsStartedAtMs > RADAR_LOCK_STUCK_MS
      ) {
        console.warn('[Radar Verify] Lock antigo detectado (>2min); liberando novo ciclo.');
        isVerifyingActiveDeals = false;
        isVerifyingActiveDealsStartedAtMs = 0;
      } else {
        return;
      }
    }
    const startedAt = Date.now();
    isVerifyingActiveDeals = true;
    isVerifyingActiveDealsStartedAtMs = startedAt;
    try {
      await runRadarCycleWithTimeout('verifyAndHealActiveDealsAndImages', async () => {
        const state = getState();
        const currentDeals = [...state.announcedDeals];
        const verifiedDeals: AnnouncedDeal[] = [];
        let modified = false;

        let amazonVerifiedCount = 0;

        for (const deal of currentDeals) {
          if (Date.now() - startedAt > RADAR_CYCLE_TIMEOUT_MS - 10_000) {
            console.warn('[Radar Verify] Tempo limite próximo; encerrando verificação parcial.');
            verifiedDeals.push(deal);
            continue;
          }

          const isAmazonDeal =
            deal.storeId === 'amazon' || /amazon\./i.test(String(deal.rawUrl || ''));
          if (isAmazonDeal) {
            if (getAmazonCircuitBreakerStatus().open) {
              // Preserve active Amazon deals when CircuitBreaker is open instead of hammering BuyBox
              verifiedDeals.push(deal);
              continue;
            }
            if (amazonVerifiedCount > 0) {
              await new Promise((r) => setTimeout(r, 450));
            }
            amazonVerifiedCount++;
          }

          const exists = await verifyDealProductExistsOnStore(deal);
          if (!exists) {
            modified = true;
            continue;
          }

          const verifiedImg = await resolveVerifiedImageForDeal(deal);
          if (verifiedImg && verifiedImg.imageUrl !== deal.imageUrl) {
            verifiedDeals.push({
              ...deal,
              imageUrl: verifiedImg.imageUrl,
            });
            modified = true;
          } else {
            verifiedDeals.push(deal);
          }
        }

        if (modified) {
          const latest = getState();
          latest.announcedDeals = verifiedDeals;
          const synced = syncDealsIntoRadarProducts(
            latest.products,
            latest.announcedDeals,
            latest.stores,
          );
          latest.products = synced.products;
          saveState(latest);
          broadcast('announcedDeals:synced', latest.announcedDeals);
          broadcast('products:synced', latest.products);
        }
      });
    } catch (err) {
      console.warn('Error verifying active deals and images:', err);
    } finally {
      if (isVerifyingActiveDealsStartedAtMs === startedAt) {
        isVerifyingActiveDeals = false;
        isVerifyingActiveDealsStartedAtMs = 0;
      }
    }
  }

  function dedupeAnnouncedDealsById(deals: AnnouncedDeal[]): AnnouncedDeal[] {
    const seenIds = new Set<string>();
    const result: AnnouncedDeal[] = [];
    for (const deal of deals) {
      if (!deal?.id || seenIds.has(deal.id)) continue;
      seenIds.add(deal.id);
      result.push(deal);
    }
    return result;
  }

  function pruneExpiredAndInvalidDeals(shouldBroadcast = false): boolean {
    const state = getState();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const activeStoreMap = new Map(state.stores.filter((s) => s.active).map((s) => [s.id, s]));
    const productMap = new Map(state.products.map((p) => [p.id, p]));

    const prevCount = state.announcedDeals.length;
    let changed = false;
    const validDeals: AnnouncedDeal[] = [];
    const seenDealIds = new Set<string>();

    for (const deal of state.announcedDeals) {
      if (!deal?.id || seenDealIds.has(deal.id)) {
        changed = true;
        continue;
      }
      seenDealIds.add(deal.id);

      if (!deal.verifiedByManualSearch) {
        changed = true;
        continue;
      }

      const expiresMs = new Date(deal.expiresAt).getTime();
      if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
        changed = true;
        continue;
      }

      if (isFakeProductUrl(deal.rawUrl)) {
        changed = true;
        continue;
      }

      if (
        /\bmonster\b/i.test(deal.productName) &&
        !isMonsterMultiPackOfSixOrMore(deal.productName, deal.announcedPrice)
      ) {
        changed = true;
        continue;
      }

      const store = activeStoreMap.get(deal.storeId);
      if (!store) {
        changed = true;
        continue;
      }

      if (deal.isLiveDiscovered) {
        if (deal.announcedDiscountPercent < 3 || deal.announcedPrice <= 0) {
          changed = true;
          continue;
        }
        if (
          hasCompletedInitialDealUrlRepair &&
          !isRepairingSearchUrlDeals &&
          isStoreSearchUrl(deal.rawUrl)
        ) {
          changed = true;
          continue;
        }
        if (!isUrlSlugConsistentWithTitle(deal.productName, deal.rawUrl)) {
          changed = true;
          continue;
        }
        const freshAffiliateUrl = buildAffiliateUrl(deal.rawUrl, store);
        const fixedCategory = normalizeDealCategory(deal.category, deal.productName);
        const fixedImageUrl = (deal.imageUrl || '').replace(
          /^https:\/\/i\.promobit\.com\.br\/520\//i,
          'https://i.promobit.com.br/300/',
        );
        if (
          freshAffiliateUrl !== deal.affiliateUrl ||
          fixedImageUrl !== deal.imageUrl ||
          fixedCategory !== deal.category
        ) {
          changed = true;
        }
        let sanitizedDeal: AnnouncedDeal = {
          ...deal,
          category: fixedCategory,
          imageUrl: fixedImageUrl,
          storeName: store.name,
          affiliateUrl: freshAffiliateUrl,
          lastVerifiedAt: nowIso,
        };
        if (sanitizedDeal.couponCode) {
          const isAttachedFromStoreCoupons =
            Boolean(sanitizedDeal.couponLabel) &&
            /compat[ií]vel com este produto|v[aá]lido nesta loja/i.test(
              sanitizedDeal.couponLabel || '',
            );
          const ruleExpired = isCouponTextExpired(
            `${sanitizedDeal.couponCode} ${sanitizedDeal.couponLabel || ''} ${sanitizedDeal.couponRule || ''}`,
            nowMs,
          );
          const minRuleVal = parseMinPurchaseValue(sanitizedDeal.couponRule || '');
          const maxRuleVal = parseMaxPurchaseValue(sanitizedDeal.couponRule || '');
          const violatesDealPrice =
            (minRuleVal > 0 && sanitizedDeal.announcedPrice < minRuleVal) ||
            (maxRuleVal > 0 && sanitizedDeal.announcedPrice > maxRuleVal);
          const isBlacklistedDeadCoupon = deadCouponKeys.has(
            `${sanitizedDeal.storeId}:${sanitizedDeal.couponCode.trim().toUpperCase()}`,
          );

          let failsStoreCouponCheck = false;
          if (isAttachedFromStoreCoupons) {
            const matchedLiveCpn = state.coupons.find(
              (c) =>
                c.storeId === sanitizedDeal.storeId &&
                c.code.trim().toUpperCase() === sanitizedDeal.couponCode!.trim().toUpperCase(),
            );
            if (!matchedLiveCpn) {
              failsStoreCouponCheck = true;
            } else {
              const compat = evaluateCouponCompatibilityForProduct(matchedLiveCpn, {
                productTitle: sanitizedDeal.productName,
                brand: sanitizedDeal.brand,
                category: sanitizedDeal.category,
                price: sanitizedDeal.announcedPrice,
                nowMs,
              });
              failsStoreCouponCheck = !compat.eligible;
            }
          }

          if (
            ruleExpired ||
            violatesDealPrice ||
            isBlacklistedDeadCoupon ||
            failsStoreCouponCheck
          ) {
            sanitizedDeal = {
              ...sanitizedDeal,
              couponCode: undefined,
              couponLabel: undefined,
              couponRule: undefined,
              couponIsPageActivation: undefined,
            };
            changed = true;
          }
        }
        validDeals.push(sanitizedDeal);
        continue;
      }

      const prod = productMap.get(deal.productId);
      if (!prod || !prod.active) {
        changed = true;
        continue;
      }

      const liveOffer = prod.offers.find((o) => o.storeId === deal.storeId && o.inStock);
      if (!liveOffer) {
        changed = true;
        continue;
      }

      const liveRef = Math.max(prod.avgPrice, liveOffer.price);
      const liveDiscount =
        liveRef > liveOffer.pixPrice
          ? Number((((liveRef - liveOffer.pixPrice) / liveRef) * 100).toFixed(1))
          : 0;

      if (
        liveOffer.pixPrice > deal.announcedPrice ||
        liveDiscount < Math.max(3, deal.announcedDiscountPercent - 0.5)
      ) {
        changed = true;
        continue;
      }

      const freshAffiliateUrl = buildAffiliateUrl(liveOffer.rawUrl, store);
      if (freshAffiliateUrl !== deal.affiliateUrl) {
        changed = true;
      }

      validDeals.push({
        ...deal,
        announcedPrice: liveOffer.pixPrice,
        referencePrice: liveRef,
        announcedDiscountPercent: Math.max(deal.announcedDiscountPercent, liveDiscount),
        installments: liveOffer.installments,
        shipping: liveOffer.shipping,
        rawUrl: liveOffer.rawUrl,
        affiliateUrl: freshAffiliateUrl,
        lastVerifiedAt: nowIso,
      });
    }

    if (changed || validDeals.length !== prevCount) {
      state.announcedDeals = validDeals;
      saveState(state);
      if (shouldBroadcast) {
        broadcast('announcedDeals:synced', state.announcedDeals);
      }
      return true;
    }

    return false;
  }

  function getDealCanonicalRedisKey(deal: {
    rawUrl?: string;
    affiliateUrl?: string;
    storeId?: string;
    storeName?: string;
  }): string | null {
    return (
      resolveBestCanonicalProductId(
        deal.rawUrl,
        deal.affiliateUrl,
        deal.storeId || deal.storeName,
      )?.redisKey || null
    );
  }

  async function filterDealsNotPostedInRedis(deals: AnnouncedDeal[]): Promise<AnnouncedDeal[]> {
    if (deals.length === 0) return [];
    const keyed = deals.map((deal) => ({
      deal,
      redisKey: getDealCanonicalRedisKey(deal),
    }));
    const existingKeys = await getExistingRedisProductKeys(
      keyed.map((item) => item.redisKey).filter((k): k is string => Boolean(k)),
    );
    const seenBatchKeys = new Set<string>();
    const kept: AnnouncedDeal[] = [];
    for (const {deal, redisKey} of keyed) {
      if (redisKey && existingKeys.has(redisKey)) {
        console.log(
          `[DEDUP] Chave=${redisKey} | BLOQUEADA (duplicada no Radar) | Oferta="${deal.productName.slice(0, 60)}"`,
        );
        continue;
      }
      if (redisKey && seenBatchKeys.has(redisKey)) {
        continue;
      }
      if (redisKey) seenBatchKeys.add(redisKey);
      kept.push(deal);
    }
    return kept;
  }

  function isTrustedFastCdnImage(url?: string): boolean {
    const clean = String(url || '').trim();
    if (!/^https:\/\//i.test(clean)) return false;
    if (/61wP6R8e5UL|61\+1wW4yB4L|61I0sB7vHFL/i.test(clean)) return false;
    return /^https:\/\/(?:http2\.mlstatic\.com|m\.media-amazon\.com|images-na\.ssl-images-amazon\.com|a-static\.mlcdn\.com\.br|images\.kabum\.com\.br|i\.promobit\.com\.br|cf\.shopee\.com\.br|down-[a-z0-9-]+\.img\.susercontent\.com)\//i.test(
      clean,
    );
  }

  async function withShortTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    fallbackValue: T,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((resolve) => {
          timer = setTimeout(() => resolve(fallbackValue), timeoutMs);
          if (typeof (timer as {unref?: () => void}).unref === 'function') {
            (timer as {unref: () => void}).unref();
          }
        }),
      ]);
    } catch {
      return fallbackValue;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function ensureDirectProductUrlsForDeals(
    candidates: AnnouncedDeal[],
    activeStores: StoreConfig[],
    maxWanted: number,
    options?: {
      concurrency?: number;
      deadlineMs?: number;
      onVerified?: (deal: AnnouncedDeal) => void;
    },
  ): Promise<AnnouncedDeal[]> {
    if (candidates.length === 0 || maxWanted <= 0) return [];
    const storeMap = new Map(activeStores.map((s) => [s.id, s]));
    const verified: AnnouncedDeal[] = [];
    let resolveAttempts = 0;
    const maxAttempts = Math.max(maxWanted * 2 + 4, 12);
    const deadlineMs = options?.deadlineMs;
    const concurrency = Math.max(1, Math.min(options?.concurrency ?? 5, candidates.length));

    const processSingleCandidate = async (deal: AnnouncedDeal): Promise<AnnouncedDeal | null> => {
      if (verified.length >= maxWanted) return null;
      if (deadlineMs && Date.now() >= deadlineMs) return null;
      const store = storeMap.get(deal.storeId);
      if (!store) return null;

      const isDirectLiveShopeeOrMagalu =
        deal.id.startsWith('deal-live-shopee-') || deal.id.startsWith('deal-live-magalu-');
      const immediate = canonicalizeDirectStoreProductUrl(deal.rawUrl, store, deal.productName);
      let resolvedDirectUrl: string | null = null;
      let skipExistenceCheck = false;

      if (immediate && !isFakeProductUrl(immediate)) {
        resolvedDirectUrl = immediate;
        skipExistenceCheck = isDirectLiveShopeeOrMagalu;
      } else {
        if (resolveAttempts >= maxAttempts) return null;
        resolveAttempts++;
        const directUrl = await withShortTimeout(
          resolveDirectProductUrlForDeal({
            store,
            productTitle: deal.productName,
            productId: deal.productId,
            candidateUrl: deal.rawUrl,
          }),
          10_000,
          null,
        );
        if (!directUrl || isStoreSearchUrl(directUrl) || isFakeProductUrl(directUrl)) {
          return null;
        }
        resolvedDirectUrl = directUrl;
      }

      if (!resolvedDirectUrl) return null;
      if (store.id === 'amazon' && isAmazonShortUrl(resolvedDirectUrl)) {
        const unwrappedAmazon = await withShortTimeout(
          unwrapPromoShortlinkUrl(resolvedDirectUrl, deal.productName),
          7_000,
          resolvedDirectUrl,
        );
        if (unwrappedAmazon && !isAmazonShortUrl(unwrappedAmazon)) {
          resolvedDirectUrl = unwrappedAmazon;
        }
      }
      if (store.id === 'shopee' && containsBlockedShopeeSearchUrl(resolvedDirectUrl)) {
        return null;
      }

      if (!skipExistenceCheck) {
        if (deadlineMs && Date.now() >= deadlineMs) return null;
        const exists = await withShortTimeout(
          verifyDealProductExistsOnStore({
            rawUrl: resolvedDirectUrl,
            storeId: store.id,
            productName: deal.productName,
          }),
          10_000,
          // On temporary verification timeout for already-canonical direct URL, avoid discarding valid deal
          true,
        );
        if (!exists) return null;
      }

      if (verified.length >= maxWanted) return null;

      let effectiveImage = normalizeShopeeImageUrl(deal.imageUrl) || deal.imageUrl;
      let affUrl =
        store.id === 'shopee' && isOfficialShopeeAffiliateUrl(deal.affiliateUrl)
          ? deal.affiliateUrl
          : store.id === 'shopee' && isOfficialShopeeAffiliateUrl(resolvedDirectUrl)
            ? resolvedDirectUrl
            : buildAffiliateUrl(resolvedDirectUrl, store);

      if (store.id === 'shopee') {
        if (
          containsBlockedShopeeSearchUrl(resolvedDirectUrl) ||
          !isDirectShopeeProductUrl(resolvedDirectUrl)
        ) {
          return null;
        }
        if (!isOfficialShopeeAffiliateUrl(affUrl) && isShopeeOpenApiConfigured()) {
          const converted = await withShortTimeout(
            convertShopeeUrlViaOpenApi(resolvedDirectUrl, store),
            8_000,
            null,
          );
          if (converted?.affiliateUrl && !containsBlockedShopeeSearchUrl(converted.affiliateUrl)) {
            affUrl = converted.affiliateUrl;
            if (!effectiveImage && converted.imageUrl) {
              effectiveImage = converted.imageUrl;
            }
          }
        }
        if (containsBlockedShopeeSearchUrl(affUrl)) return null;
      }

      if (!isTrustedFastCdnImage(effectiveImage)) {
        if (!effectiveImage || /61wP6R8e5UL|61\+1wW4yB4L|61I0sB7vHFL/i.test(effectiveImage)) {
          const resolvedImg = await withShortTimeout(
            resolveVerifiedImageForDeal({
              productName: deal.productName,
              rawUrl: resolvedDirectUrl,
              imageUrl: effectiveImage,
            }),
            6_000,
            null,
          );
          if (resolvedImg) effectiveImage = resolvedImg.imageUrl;
        }
      }

      if (
        store.id === 'mercadolivre' &&
        isMlSessionConnected() &&
        !isOfficialMlShortUrl(affUrl) &&
        (!deadlineMs || Date.now() < deadlineMs - 1_500)
      ) {
        const mlGen = await withShortTimeout<
          Awaited<ReturnType<typeof generateMlAffiliateLinkWithSession>> | null
        >(generateMlAffiliateLinkWithSession(resolvedDirectUrl), 8_000, null);
        if (mlGen?.ok && mlGen.shortUrl) affUrl = mlGen.shortUrl;
      }

      return {
        ...deal,
        imageUrl: effectiveImage,
        rawUrl: resolvedDirectUrl,
        affiliateUrl: affUrl,
      };
    };

    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (true) {
        if (verified.length >= maxWanted) break;
        if (deadlineMs && Date.now() >= deadlineMs) break;
        const idx = nextIndex++;
        if (idx >= candidates.length) break;

        const deal = candidates[idx];
        const result = await processSingleCandidate(deal);
        if (result && verified.length < maxWanted) {
          verified.push(result);
          try {
            options?.onVerified?.(result);
          } catch {
            // Ignore streaming callback errors
          }
        }
      }
    };

    await Promise.all(Array.from({length: concurrency}, () => worker()));
    return verified;
  }

  async function repairSearchUrlAnnouncedDeals(): Promise<void> {
    if (isRepairingSearchUrlDeals) return;
    const state = getState();
    const needsRepair = state.announcedDeals.some(
      (d) =>
        isStoreSearchUrl(d.rawUrl) ||
        containsBlockedShopeeSearchUrl(d.rawUrl) ||
        containsBlockedShopeeSearchUrl(d.affiliateUrl),
    );
    if (!needsRepair) return;

    isRepairingSearchUrlDeals = true;
    try {
      const storeMap = new Map(state.stores.filter((s) => s.active).map((s) => [s.id, s]));
      const upgraded: AnnouncedDeal[] = [];
      let repairedCount = 0;
      let droppedCount = 0;

      for (const deal of state.announcedDeals) {
        const store = storeMap.get(deal.storeId);
        if (!store) {
          droppedCount++;
          continue;
        }

        const existingDirect = canonicalizeDirectStoreProductUrl(
          deal.rawUrl,
          store,
          deal.productName,
        );
        if (existingDirect && !(store.id === 'shopee' && containsBlockedShopeeSearchUrl(existingDirect))) {
          let nextAffiliate =
            store.id === 'shopee' &&
            isOfficialShopeeAffiliateUrl(deal.affiliateUrl) &&
            !containsBlockedShopeeSearchUrl(deal.affiliateUrl)
              ? deal.affiliateUrl
              : buildAffiliateUrl(existingDirect, store);
          if (
            store.id === 'shopee' &&
            !isOfficialShopeeAffiliateUrl(nextAffiliate) &&
            isShopeeOpenApiConfigured()
          ) {
            const converted = await convertShopeeUrlViaOpenApi(existingDirect, store);
            if (converted?.affiliateUrl && !containsBlockedShopeeSearchUrl(converted.affiliateUrl)) {
              nextAffiliate = converted.affiliateUrl;
            }
          }
          if (store.id === 'shopee' && containsBlockedShopeeSearchUrl(nextAffiliate)) {
            droppedCount++;
            continue;
          }
          upgraded.push({
            ...deal,
            imageUrl: normalizeShopeeImageUrl(deal.imageUrl) || deal.imageUrl,
            rawUrl: existingDirect,
            affiliateUrl: nextAffiliate,
          });
          continue;
        }

        const resolvedDirect = await resolveDirectProductUrlForDeal({
          store,
          productTitle: deal.productName,
          productId: deal.productId,
          candidateUrl: deal.rawUrl,
        });

        if (
          resolvedDirect &&
          !isStoreSearchUrl(resolvedDirect) &&
          !(store.id === 'shopee' && containsBlockedShopeeSearchUrl(resolvedDirect))
        ) {
          let nextAffiliate =
            store.id === 'shopee' && isOfficialShopeeAffiliateUrl(resolvedDirect)
              ? resolvedDirect
              : buildAffiliateUrl(resolvedDirect, store);
          if (
            store.id === 'shopee' &&
            !isOfficialShopeeAffiliateUrl(nextAffiliate) &&
            isShopeeOpenApiConfigured()
          ) {
            const converted = await convertShopeeUrlViaOpenApi(resolvedDirect, store);
            if (converted?.affiliateUrl && !containsBlockedShopeeSearchUrl(converted.affiliateUrl)) {
              nextAffiliate = converted.affiliateUrl;
            }
          }
          if (store.id === 'shopee' && containsBlockedShopeeSearchUrl(nextAffiliate)) {
            droppedCount++;
            continue;
          }
          repairedCount++;
          upgraded.push({
            ...deal,
            imageUrl: normalizeShopeeImageUrl(deal.imageUrl) || deal.imageUrl,
            rawUrl: resolvedDirect,
            affiliateUrl: nextAffiliate,
            lastVerifiedAt: new Date().toISOString(),
          });
        } else {
          droppedCount++;
        }
      }

      const latest = getState();
      latest.announcedDeals = upgraded;
      saveState(latest);
      broadcast('announcedDeals:synced', latest.announcedDeals);
      console.log(
        `Direct product URL repair finished: ${repairedCount} upgraded, ${droppedCount} unresolved search-URL deals removed (${upgraded.length} active).`,
      );

      if (latest.announcedDeals.length < 6) {
        void publishScheduledDealBatch();
      }
    } catch (err) {
      console.warn('Error repairing search-URL announced deals:', err);
    } finally {
      isRepairingSearchUrlDeals = false;
      hasCompletedInitialDealUrlRepair = true;
    }
  }

  async function manualSearchAndAnnounceDeals(opts?: {
    query?: string;
    category?: string;
    productId?: string;
  }): Promise<{
    deals: AnnouncedDeal[];
    announcedNow: number;
    checkedCount: number;
  }> {
    const state = getState();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + DEAL_TTL_MS).toISOString();
    const activeStores = state.stores.filter((s) => s.active);
    const activeStoreMap = new Map(activeStores.map((s) => [s.id, s]));

    const qRaw = (opts?.query || '').trim();
    const qNorm = qRaw
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    const qTokens = qNorm.split(/\s+/).filter(Boolean);
    const cat = (opts?.category || 'all').trim();

    pruneExpiredAndInvalidDeals(false);

    if (opts?.productId) {
      const prod = state.products.find((p) => p.id === opts.productId && p.active);
      const byProductId = new Map<string, AnnouncedDeal>();
      for (const existing of state.announcedDeals) {
        byProductId.set(existing.productId, existing);
      }
      let announcedNow = 0;
      if (prod) {
        const evaluation = evaluateProductForAnnouncement(prod, activeStoreMap);
        if (!evaluation) {
          byProductId.delete(prod.id);
        } else {
          const {offer, store, referencePrice, discountPercent} = evaluation;
          const baseDeal: AnnouncedDeal = {
            id: `deal-${prod.id}-${store.id}`,
            productId: prod.id,
            productName: prod.name,
            category: prod.category,
            brand: prod.brand,
            imageUrl: prod.imageUrl,
            storeId: store.id,
            storeName: store.name,
            announcedPrice: offer.pixPrice,
            referencePrice,
            announcedDiscountPercent: discountPercent,
            installments: offer.installments,
            shipping: offer.shipping,
            rawUrl: offer.rawUrl,
            affiliateUrl: buildAffiliateUrl(offer.rawUrl, store),
            verifiedByManualSearch: true,
            isLiveDiscovered: false,
            announcedAt: nowIso,
            expiresAt: expiresIso,
            lastVerifiedAt: nowIso,
          };
          const enrichedSingle = attachEligibleLiveCouponToDeal(baseDeal, state.coupons);
          byProductId.set(prod.id, enrichedSingle);
          announcedNow = 1;
          void forwardDealsToWhatsappGroup([enrichedSingle]);
        }
      }
      state.announcedDeals = Array.from(byProductId.values()).sort(
        (a, b) => new Date(b.announcedAt).getTime() - new Date(a.announcedAt).getTime(),
      );
      saveState(state);
      broadcast('announcedDeals:synced', state.announcedDeals);
      return {deals: state.announcedDeals, announcedNow, checkedCount: prod ? 1 : 0};
    }

    // For general manual discovery (no specific query or category), run the full parallel multi-store engine
    if (!qRaw && (!cat || cat === 'all')) {
      const cycleResult = await publishScheduledDealBatch({trigger: 'manual', force: true});
      const latestState = getState();
      return {
        deals: latestState.announcedDeals,
        announcedNow: cycleResult.announcedNow,
        checkedCount: cycleResult.report?.totalRaw ?? cycleResult.announcedNow,
      };
    }

    const isGeneralDiscoveryCycle = !qRaw;
    const amazonStore = activeStores.find((s) => s.domain.toLowerCase().includes('amazon.'));
    const kabumStore = activeStores.find((s) => s.domain.toLowerCase().includes('kabum.'));
    const shopeeStore = activeStores.find(
      (s) => s.id === 'shopee' || s.domain.toLowerCase().includes('shopee.'),
    );
    const magaluStore = activeStores.find(
      (s) =>
        s.id === 'magalu' ||
        s.domain.toLowerCase().includes('magazineluiza.') ||
        s.domain.toLowerCase().includes('magalu.'),
    );

    const seenFinal = new Set<string>();
    const seenBatchRedisKeys = new Set<string>();
    const combinedFresh: AnnouncedDeal[] = [];
    let checkedCount = 0;

    const isDuplicateForCycle = (item: AnnouncedDeal): boolean => {
      if (seenFinal.has(item.productId)) return true;
      const redisKey = getDealCanonicalRedisKey(item);
      if (redisKey && seenBatchRedisKeys.has(redisKey)) return true;
      return false;
    };

    const pushUnique = (list: AnnouncedDeal[], limit: number) => {
      for (const item of list) {
        if (combinedFresh.length >= limit) break;
        if (isDuplicateForCycle(item)) continue;
        seenFinal.add(item.productId);
        const redisKey = getDealCanonicalRedisKey(item);
        if (redisKey) seenBatchRedisKeys.add(redisKey);
        combinedFresh.push(item);
      }
    };

    const runDiscoveryPass = async (passIndex: number) => {
      manualSearchCursor = (manualSearchCursor + 1) % LIVE_DEAL_TOPICS.length;
      const rotatingTopic = LIVE_DEAL_TOPICS[manualSearchCursor];
      const rotatingKabumPage = ((manualSearchCursor + passIndex * 7) % 36) + 1;

      let selectedRoutes = PROMOBIT_COUPON_ROUTES.filter((r) => {
        if (cat && cat !== 'all' && r.category === cat) return true;
        if (
          qTokens.length > 0 &&
          r.keywords.some((kw) => qTokens.some((t) => kw.includes(t) || t.includes(kw)))
        ) {
          return true;
        }
        return false;
      });

      if (selectedRoutes.length === 0 || passIndex > 0) {
        const offset = (manualSearchCursor * 4 + passIndex * 4) % PROMOBIT_COUPON_ROUTES.length;
        selectedRoutes = [];
        for (let i = 0; i < 4; i++) {
          selectedRoutes.push(
            PROMOBIT_COUPON_ROUTES[(offset + i) % PROMOBIT_COUPON_ROUTES.length],
          );
        }
      } else {
        selectedRoutes = selectedRoutes.slice(0, 4);
        if (!selectedRoutes.some((r) => r.path === '/')) {
          selectedRoutes.push(PROMOBIT_COUPON_ROUTES[0]);
        }
      }

      const mlStore = activeStores.find((s) => s.id === 'mercadolivre');
      const mlRoute = PROMOBIT_COUPON_ROUTES.find((r) => r.path === '/cupons/loja/mercado-livre/');
      if (mlRoute && mlStore && !selectedRoutes.some((r) => r.path === mlRoute.path)) {
        selectedRoutes.push(mlRoute);
      }

      const effectiveSearchTerm =
        qRaw ||
        (cat && cat !== 'all' ? CATEGORY_TO_SEARCH_QUERY[cat] || cat : rotatingTopic.query);
      const effectiveFallbackCategory =
        cat && cat !== 'all' ? cat : rotatingTopic.category;
      const isExplicitMonsterQuery =
        cat === 'Bebidas & Mercado' ||
        /\b(monster|energ[eé]tico|mango\s+loco|pipeline\s+punch|pacific\s+punch|aussie\s+lemonade|dragon\s+ice\s+tea|khaotic)\b/i.test(
          `${qRaw} ${effectiveSearchTerm}`,
        );
      const shouldIncludeMonsterDeals =
        isExplicitMonsterQuery || (passIndex === 0 && !qRaw && (!cat || cat === 'all'));

      const [
        promobitBatches,
        liveMlRaw,
        liveAmazonRaw,
        liveKabumRaw,
        liveShopeeRaw,
        liveMagaluRaw,
        liveMonsterDeals,
      ] = await Promise.all([
        Promise.all(
          selectedRoutes.map((route) =>
            fetchPromobitPageCouponOffers({
              routePath: route.path,
              fallbackCategory: route.category,
              activeStores,
              nowIso,
              expiresIso,
            }),
          ),
        ),
        mlStore && passIndex === 0
          ? fetchLivePechinchouMercadoLivreDeals({
              store: mlStore,
              query: qRaw || undefined,
              fallbackCategory: effectiveFallbackCategory,
              nowIso,
              expiresIso,
            })
          : Promise.resolve([]),
        amazonStore
          ? fetchLiveAmazonDeals({
              query: effectiveSearchTerm,
              fallbackCategory: effectiveFallbackCategory,
              store: amazonStore,
              nowIso,
              expiresIso,
            })
          : Promise.resolve([]),
        kabumStore
          ? fetchLiveKabumDeals({
              query: qRaw || (cat && cat !== 'all' ? effectiveSearchTerm : rotatingTopic.query),
              pageNumber: qRaw ? 1 : rotatingKabumPage,
              store: kabumStore,
              nowIso,
              expiresIso,
            })
          : Promise.resolve([]),
        shopeeStore
          ? fetchLiveShopeeDeals({
              query: qRaw || (passIndex === 0 && (!cat || cat === 'all') ? undefined : effectiveSearchTerm),
              fallbackCategory: effectiveFallbackCategory,
              store: shopeeStore,
              limit: 20,
              nowIso,
              expiresIso,
            })
          : Promise.resolve([]),
        magaluStore && passIndex === 0
          ? fetchLiveMagaluDeals({
              query: effectiveSearchTerm,
              fallbackCategory: effectiveFallbackCategory,
              store: magaluStore,
              nowIso,
              expiresIso,
            })
          : Promise.resolve([]),
        shouldIncludeMonsterDeals
          ? fetchLiveMonsterEnergyDealsForAmazonAndShopee({
              activeStores,
              existingDeals: state.announcedDeals,
              liveCoupons: state.coupons,
              deadCouponKeys,
              query: qRaw || undefined,
              maxResults: isExplicitMonsterQuery ? 8 : 2,
              nowIso,
              expiresIso,
            })
          : Promise.resolve([]),
      ]);

      checkedCount +=
        promobitBatches.reduce((sum, b) => sum + b.length, 0) +
        liveMlRaw.length +
        liveAmazonRaw.length +
        liveKabumRaw.length +
        liveShopeeRaw.length +
        liveMagaluRaw.length +
        liveMonsterDeals.length;

      const seenPromoIds = new Set<string>();
      const promobitDeals: AnnouncedDeal[] = [];
      for (const batch of [liveMlRaw, ...promobitBatches]) {
        for (const deal of batch) {
          if (seenPromoIds.has(deal.productId)) continue;
          if (qTokens.length > 0) {
            const matchEval = evaluateSearchQueryMatch(
              qRaw,
              {
                title: deal.productName,
                brand: deal.brand,
                category: deal.category,
                sku: deal.couponCode,
              },
              0.75,
            );
            if (!matchEval.matches) continue;
          }
          seenPromoIds.add(deal.productId);
          promobitDeals.push(
            cat && cat !== 'all' && deal.category !== cat ? {...deal, category: cat} : deal,
          );
        }
      }

      promobitDeals.sort((a, b) => {
        const aDirectMl =
          a.storeId === 'mercadolivre' && /meli\.la/i.test(a.rawUrl)
            ? 2
            : a.storeId === 'mercadolivre'
              ? 1
              : 0;
        const bDirectMl =
          b.storeId === 'mercadolivre' && /meli\.la/i.test(b.rawUrl)
            ? 2
            : b.storeId === 'mercadolivre'
              ? 1
              : 0;
        if (aDirectMl !== bDirectMl) return bDirectMl - aDirectMl;
        return b.announcedDiscountPercent - a.announcedDiscountPercent;
      });

      const filteredAmazonRaw =
        qTokens.length > 0
          ? liveAmazonRaw.filter(
              (d) =>
                evaluateSearchQueryMatch(
                  qRaw,
                  {title: d.productName, brand: d.brand, category: d.category},
                  0.75,
                ).matches,
            )
          : liveAmazonRaw;
      const filteredKabumRaw =
        qTokens.length > 0
          ? liveKabumRaw.filter(
              (d) =>
                evaluateSearchQueryMatch(
                  qRaw,
                  {title: d.productName, brand: d.brand, category: d.category},
                  0.75,
                ).matches,
            )
          : liveKabumRaw;

      const filteredShopeeRaw =
        qTokens.length > 0
          ? liveShopeeRaw.filter(
              (d) =>
                evaluateSearchQueryMatch(
                  qRaw,
                  {title: d.productName, brand: d.brand, category: d.category},
                  0.65,
                ).matches,
            )
          : liveShopeeRaw;
      const filteredMagaluRaw =
        qTokens.length > 0
          ? liveMagaluRaw.filter(
              (d) =>
                evaluateSearchQueryMatch(
                  qRaw,
                  {title: d.productName, brand: d.brand, category: d.category},
                  0.65,
                ).matches,
            )
          : liveMagaluRaw;

      const liveAmazon = filteredAmazonRaw.map((d) =>
        attachEligibleLiveCouponToDeal(d, state.coupons),
      );
      const liveKabum = filteredKabumRaw.map((d) =>
        attachEligibleLiveCouponToDeal(d, state.coupons),
      );
      const liveShopee = filteredShopeeRaw.map((d) =>
        attachEligibleLiveCouponToDeal(d, state.coupons),
      );
      const liveMagalu = filteredMagaluRaw.map((d) =>
        attachEligibleLiveCouponToDeal(d, state.coupons),
      );

      const retailBestDeals: AnnouncedDeal[] = [];
      const maxRetail = Math.max(
        liveAmazon.length,
        liveKabum.length,
        liveShopee.length,
        liveMagalu.length,
      );
      for (let i = 0; i < maxRetail; i++) {
        for (const candidate of [liveShopee[i], liveMagalu[i], liveAmazon[i], liveKabum[i]]) {
          if (!candidate) continue;
          const adjusted =
            cat && cat !== 'all' && candidate.category !== cat
              ? {...candidate, category: cat}
              : candidate;
          retailBestDeals.push(adjusted);
        }
      }

      if (isExplicitMonsterQuery && liveMonsterDeals.length > 0) {
        pushUnique(liveMonsterDeals, 10);
      }

      const promobitCandidates = promobitDeals.filter((item) => !isDuplicateForCycle(item));
      const resolvedPromobit = await ensureDirectProductUrlsForDeals(
        promobitCandidates,
        activeStores,
        Math.max(1, 10 - combinedFresh.length),
      );

      if (!isExplicitMonsterQuery && liveMonsterDeals.length > 0) {
        pushUnique(liveMonsterDeals.slice(0, 2), 10);
      }
      const discoveryInterleaved: AnnouncedDeal[] = [];
      const maxMix = Math.max(retailBestDeals.length, resolvedPromobit.length);
      for (let i = 0; i < maxMix; i++) {
        if (retailBestDeals[i]) discoveryInterleaved.push(retailBestDeals[i]);
        if (resolvedPromobit[i]) discoveryInterleaved.push(resolvedPromobit[i]);
      }
      pushUnique(discoveryInterleaved, 12);
    };

    await runDiscoveryPass(0);
    if (isGeneralDiscoveryCycle && combinedFresh.length < 4) {
      await runDiscoveryPass(1);
    }
    if (isGeneralDiscoveryCycle && combinedFresh.length < 3) {
      await runDiscoveryPass(2);
    }

    const filteredCombinedFresh = isGeneralDiscoveryCycle
      ? await filterDealsNotPostedInRedis(combinedFresh)
      : combinedFresh;

    const keptExisting = state.announcedDeals.filter((d) => !seenFinal.has(d.productId));
    state.announcedDeals =
      filteredCombinedFresh.length > 0
        ? dedupeAnnouncedDealsById([...filteredCombinedFresh, ...keptExisting]).slice(
            0,
            MAX_ANNOUNCED_DEALS_KEEP,
          )
        : dedupeAnnouncedDealsById(state.announcedDeals);
    if (state.announcedDeals.length > 0) {
      const syncedRadar = syncDealsIntoRadarProducts(
        state.products,
        state.announcedDeals,
        state.stores,
      );
      state.products = syncedRadar.products;
    }
    state.dealFeedMeta = buildDealFeedMeta(Date.now(), false, state.dealFeedMeta);
    saveState(state);
    broadcast('announcedDeals:synced', state.announcedDeals);
    broadcast('products:synced', state.products);
    broadcast('dealFeedMeta:synced', state.dealFeedMeta);

    if (filteredCombinedFresh.length > 0) {
      void forwardDealsToWhatsappGroup(filteredCombinedFresh);
    }

    return {
      deals: state.announcedDeals,
      announcedNow: filteredCombinedFresh.length,
      checkedCount,
    };
  }

  const KABUM_SORT_ROTATION: Array<'biggest_discount' | 'most_searched' | 'newest' | 'price_asc'> = [
    'biggest_discount',
    'most_searched',
    'newest',
    'price_asc',
  ];
  const AMAZON_SORT_ROTATION = [
    'popularity-rank',
    'review-rank',
    'date-desc-rank',
    'price-asc-rank',
  ];
  const SHOPEE_SORT_ROTATION = [2, 5, 1, 4]; // 2=mais vendidos, 5=maior comissão, 1=relevância, 4=menor preço
  const SHOPEE_LIST_TYPE_ROTATION = [0, 1, 2];

  function classifyStoreKind(
    store: StoreConfig,
  ): 'mercadolivre' | 'amazon' | 'shopee' | 'kabum' | 'magalu' | 'custom' {
    const id = store.id.toLowerCase();
    const dom = store.domain.toLowerCase();
    if (id === 'mercadolivre' || dom.includes('mercadolivre') || dom.includes('mercadolibre')) {
      return 'mercadolivre';
    }
    if (id === 'amazon' || dom.includes('amazon.')) return 'amazon';
    if (id === 'shopee' || dom.includes('shopee.')) return 'shopee';
    if (id === 'kabum' || dom.includes('kabum.')) return 'kabum';
    if (id === 'magalu' || dom.includes('magazineluiza') || dom.includes('magalu.')) {
      return 'magalu';
    }
    return 'custom';
  }

  async function discoverDealsForSingleStore(opts: {
    store: StoreConfig;
    storeIndex: number;
    existingDeals: AnnouncedDeal[];
    liveCoupons: StoreCoupon[];
    nowIso: string;
    expiresIso: string;
    hardTimeoutMs: number;
  }): Promise<{savedDeals: AnnouncedDeal[]; diagnostic: StoreScanDiagnostic}> {
    const {
      store,
      storeIndex,
      existingDeals,
      liveCoupons,
      nowIso,
      expiresIso,
      hardTimeoutMs,
    } = opts;
    const storeStartMs = Date.now();
    const softDeadlineMs = storeStartMs + Math.max(12_000, hardTimeoutMs - 2_500);
    const kind = classifyStoreKind(store);
    const ptr = getOrInitStorePointer(store.id, storeIndex);
    const shopeeDiag = kind === 'shopee' ? getShopeeCredentialsDiagnostic() : null;
    const amazonCbBefore = kind === 'amazon' ? getAmazonCircuitBreakerStatus() : null;

    const savedDeals: AnnouncedDeal[] = [];
    const savedProductIds = new Set<string>();
    const seenProductIds = new Set<string>();
    const seenRedisKeys = new Set<string>();
    const existingStoreProductIds = new Set(
      existingDeals.filter((d) => d.storeId === store.id).map((d) => d.productId),
    );
    const sourcesUsed = new Set<string>();
    const errorsEncountered: string[] = [];

    let encontradasBrutas = 0;
    let descartadasPorDuplicidade = 0;
    let descartadasPorFiltro = 0;
    let pagesTried = 0;

    const processRawCandidates = async (rawList: AnnouncedDeal[]): Promise<number> => {
      encontradasBrutas += rawList.length;
      if (rawList.length === 0) return 0;

      const sanityValid: AnnouncedDeal[] = [];
      for (const item of rawList) {
        if (
          !item ||
          !item.productName?.trim() ||
          !Number.isFinite(item.announcedPrice) ||
          item.announcedPrice <= 0 ||
          !item.rawUrl ||
          isFakeProductUrl(item.rawUrl)
        ) {
          descartadasPorFiltro++;
          continue;
        }
        if (
          kind === 'shopee' &&
          (containsBlockedShopeeSearchUrl(item.rawUrl) ||
            containsBlockedShopeeSearchUrl(item.affiliateUrl))
        ) {
          descartadasPorFiltro++;
          continue;
        }
        const redisKey = getDealCanonicalRedisKey(item);
        if (seenProductIds.has(item.productId) || (redisKey && seenRedisKeys.has(redisKey))) {
          descartadasPorDuplicidade++;
          continue;
        }
        seenProductIds.add(item.productId);
        if (redisKey) seenRedisKeys.add(redisKey);
        sanityValid.push(item);
      }

      if (sanityValid.length === 0) return 0;

      // Deduplicate against Upstash Redis BEFORE opening product pages or converting affiliate links
      const unposted = await filterDealsNotPostedInRedis(sanityValid);
      const redisDupCount = sanityValid.length - unposted.length;
      if (redisDupCount > 0) {
        descartadasPorDuplicidade += redisDupCount;
      }
      if (unposted.length === 0) return 0;

      const needed = Math.max(0, MAX_NEW_DEALS_PER_STORE - savedDeals.length);
      if (needed === 0) return 0;

      const verifyPool = unposted.slice(0, needed + 4);
      let addedNow = 0;

      // Parallel controlled-concurrency post-processing + streaming save so partial results are NEVER lost on timeout
      const verified = await ensureDirectProductUrlsForDeals(verifyPool, [store], needed, {
        concurrency: kind === 'amazon' ? 2 : 5,
        deadlineMs: softDeadlineMs,
        onVerified: (v) => {
          if (savedDeals.length >= MAX_NEW_DEALS_PER_STORE) return;
          if (savedProductIds.has(v.productId)) return;
          savedProductIds.add(v.productId);
          const enriched = attachEligibleLiveCouponToDeal(v, liveCoupons);
          savedDeals.push(enriched);
          addedNow++;
        },
      });

      const failedVerifyCount = Math.max(0, Math.min(verifyPool.length, needed) - verified.length);
      if (verified.length === 0 && verifyPool.length > 0) {
        descartadasPorFiltro += verifyPool.length;
      } else if (failedVerifyCount > 0 && verified.length < verifyPool.length) {
        descartadasPorFiltro += Math.min(verifyPool.length - verified.length, failedVerifyCount);
      }

      return addedNow;
    };

    const runStoreWorker = async (): Promise<void> => {
      const maxAttempts = 4;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (savedDeals.length >= TARGET_NEW_DEALS_PER_STORE) break;
        if (Date.now() >= softDeadlineMs) break;

        pagesTried++;
        const topic = LIVE_DEAL_TOPICS[ptr.termIndex % LIVE_DEAL_TOPICS.length];
        const currentPage = ((ptr.page - 1) % 3) + 1;
        let attemptRaw: AnnouncedDeal[] = [];

        try {
          if (kind === 'kabum') {
            const sort = KABUM_SORT_ROTATION[ptr.sortIndex % KABUM_SORT_ROTATION.length];
            const useQuery = attempt % 2 === 1;
            const kabumPage = ((ptr.termIndex * 2 + currentPage + attempt) % 24) + 1;
            sourcesUsed.add(useQuery ? `KaBuM Busca (${sort})` : `KaBuM Ofertas (${sort})`);
            const primary = await fetchLiveKabumDeals({
              query: useQuery ? topic.query : undefined,
              pageNumber: kabumPage,
              sort,
              pageSize: 28,
              store,
              nowIso,
              expiresIso,
            });
            attemptRaw.push(...primary);

            if (attemptRaw.length < 4 && Date.now() < softDeadlineMs) {
              sourcesUsed.add('Promobit KaBuM');
              const [pbFallback, pchFallback] = await Promise.allSettled([
                fetchPromobitStoreOffers({
                  store,
                  page: currentPage,
                  routeVariant: attempt % 2 === 0 ? 'promocoes' : 'cupons',
                  nowIso,
                  expiresIso,
                  deadCouponKeys,
                }),
                fetchLivePechinchouStoreDeals({
                  store,
                  query: attempt > 0 ? topic.query : undefined,
                  page: currentPage,
                  fallbackCategory: topic.category,
                  nowIso,
                  expiresIso,
                  deadCouponKeys,
                }),
              ]);
              if (pbFallback.status === 'fulfilled') attemptRaw.push(...pbFallback.value);
              if (pchFallback.status === 'fulfilled') attemptRaw.push(...pchFallback.value);
            }
          } else if (kind === 'amazon') {
            const sort = AMAZON_SORT_ROTATION[ptr.sortIndex % AMAZON_SORT_ROTATION.length];
            sourcesUsed.add(`Amazon Busca (${topic.query}, p${currentPage})`);
            const skipIds = new Set<string>([...existingStoreProductIds, ...seenProductIds]);
            const primary = await fetchLiveAmazonDeals({
              query: topic.query,
              fallbackCategory: topic.category,
              store,
              page: currentPage,
              sort,
              verifyLimit: 8,
              skipProductIds: skipIds,
              nowIso,
              expiresIso,
            });
            attemptRaw.push(...primary);

            if (attemptRaw.length < 3 && Date.now() < softDeadlineMs) {
              sourcesUsed.add('Pechinchou/Promobit Amazon');
              const [pchRes, pbRes] = await Promise.allSettled([
                fetchLivePechinchouStoreDeals({
                  store,
                  query: attempt % 2 === 1 ? topic.query : undefined,
                  page: currentPage,
                  fallbackCategory: topic.category,
                  nowIso,
                  expiresIso,
                  deadCouponKeys,
                }),
                fetchPromobitStoreOffers({
                  store,
                  page: currentPage,
                  routeVariant: attempt % 2 === 0 ? 'promocoes' : 'cupons',
                  nowIso,
                  expiresIso,
                  deadCouponKeys,
                }),
              ]);
              if (pchRes.status === 'fulfilled') attemptRaw.push(...pchRes.value);
              if (pbRes.status === 'fulfilled') attemptRaw.push(...pbRes.value);
            }
          } else if (kind === 'shopee') {
            const sortType = SHOPEE_SORT_ROTATION[ptr.sortIndex % SHOPEE_SORT_ROTATION.length];
            const listType =
              SHOPEE_LIST_TYPE_ROTATION[(ptr.routeIndex + attempt) % SHOPEE_LIST_TYPE_ROTATION.length];
            const useKeyword = attempt % 2 === 1;
            sourcesUsed.add(
              useKeyword
                ? `Shopee OpenAPI (${topic.query}, p${currentPage})`
                : `Shopee OpenAPI (Lista ${listType}, p${currentPage})`,
            );
            const primary = await fetchLiveShopeeDeals({
              query: useKeyword ? topic.query : undefined,
              fallbackCategory: topic.category,
              store,
              limit: 28,
              page: currentPage,
              sortType,
              listType,
              nowIso,
              expiresIso,
            });
            attemptRaw.push(...primary);

            if (attemptRaw.length < 4 && Date.now() < softDeadlineMs) {
              sourcesUsed.add('Promobit/Pechinchou Shopee');
              const [pbRes, pchRes] = await Promise.allSettled([
                fetchPromobitStoreOffers({
                  store,
                  page: currentPage,
                  routeVariant: attempt % 2 === 0 ? 'promocoes' : 'cupons',
                  nowIso,
                  expiresIso,
                  deadCouponKeys,
                }),
                fetchLivePechinchouStoreDeals({
                  store,
                  query: attempt > 0 ? topic.query : undefined,
                  page: currentPage,
                  fallbackCategory: topic.category,
                  nowIso,
                  expiresIso,
                  deadCouponKeys,
                }),
              ]);
              if (pbRes.status === 'fulfilled') attemptRaw.push(...pbRes.value);
              if (pchRes.status === 'fulfilled') attemptRaw.push(...pchRes.value);
            }
          } else if (kind === 'mercadolivre') {
            if (attempt === 0) {
              sourcesUsed.add(`ML Ofertas/Pechinchou (p${currentPage})`);
              const [pchRes, directRes] = await Promise.allSettled([
                fetchLivePechinchouMercadoLivreDeals({
                  store,
                  page: currentPage,
                  fallbackCategory: topic.category,
                  nowIso,
                  expiresIso,
                  deadCouponKeys,
                }),
                fetchLiveMercadoLivreDirectDeals({
                  store,
                  query: topic.query,
                  page: currentPage,
                  fallbackCategory: topic.category,
                  nowIso,
                  expiresIso,
                }),
              ]);
              if (pchRes.status === 'fulfilled') attemptRaw.push(...pchRes.value);
              if (directRes.status === 'fulfilled') attemptRaw.push(...directRes.value);
            } else if (attempt === 1) {
              sourcesUsed.add(`Promobit ML (p${currentPage})`);
              const [pbPromo, pbCpn] = await Promise.allSettled([
                fetchPromobitStoreOffers({
                  store,
                  page: currentPage,
                  routeVariant: 'promocoes',
                  nowIso,
                  expiresIso,
                  deadCouponKeys,
                }),
                fetchPromobitStoreOffers({
                  store,
                  page: currentPage,
                  routeVariant: 'cupons',
                  nowIso,
                  expiresIso,
                  deadCouponKeys,
                }),
              ]);
              if (pbPromo.status === 'fulfilled') attemptRaw.push(...pbPromo.value);
              if (pbCpn.status === 'fulfilled') attemptRaw.push(...pbCpn.value);
            } else {
              sourcesUsed.add(`ML Busca Rotativa (${topic.query}, p${currentPage})`);
              const [directRes, pchQueryRes] = await Promise.allSettled([
                fetchLiveMercadoLivreDirectDeals({
                  store,
                  query: topic.query,
                  page: currentPage + 1,
                  fallbackCategory: topic.category,
                  nowIso,
                  expiresIso,
                }),
                fetchLivePechinchouStoreDeals({
                  store,
                  query: topic.query,
                  page: currentPage,
                  fallbackCategory: topic.category,
                  nowIso,
                  expiresIso,
                  deadCouponKeys,
                }),
              ]);
              if (directRes.status === 'fulfilled') attemptRaw.push(...directRes.value);
              if (pchQueryRes.status === 'fulfilled') attemptRaw.push(...pchQueryRes.value);
            }
          } else if (kind === 'magalu') {
            sourcesUsed.add(
              attempt === 0
                ? `Magalu Ofertas/HTTP (p${currentPage})`
                : `Magalu Busca + Promobit/Pechinchou (p${currentPage})`,
            );
            const magaluTasks: Array<Promise<AnnouncedDeal[]>> = [
              fetchLiveMagaluDeals({
                terms: attempt === 0 ? ['__ofertasdodia__', topic.query] : [topic.query],
                page: currentPage,
                fallbackCategory: topic.category,
                store,
                nowIso,
                expiresIso,
              }),
              fetchPromobitStoreOffers({
                store,
                page: currentPage,
                routeVariant: attempt % 2 === 0 ? 'promocoes' : 'cupons',
                nowIso,
                expiresIso,
                deadCouponKeys,
              }),
              fetchLivePechinchouStoreDeals({
                store,
                query: attempt > 0 ? topic.query : undefined,
                page: currentPage,
                fallbackCategory: topic.category,
                nowIso,
                expiresIso,
                deadCouponKeys,
              }),
            ];
            const settled = await Promise.allSettled(magaluTasks);
            for (const s of settled) {
              if (s.status === 'fulfilled') attemptRaw.push(...s.value);
            }
          } else {
            sourcesUsed.add(`Promobit/Pechinchou ${store.name} (p${currentPage})`);
            const [pbRes, pchRes] = await Promise.allSettled([
              fetchPromobitStoreOffers({
                store,
                page: currentPage,
                routeVariant: attempt % 2 === 0 ? 'promocoes' : 'cupons',
                nowIso,
                expiresIso,
                deadCouponKeys,
              }),
              fetchLivePechinchouStoreDeals({
                store,
                query: attempt > 0 ? topic.query : undefined,
                page: currentPage,
                fallbackCategory: topic.category,
                nowIso,
                expiresIso,
                deadCouponKeys,
              }),
            ]);
            if (pbRes.status === 'fulfilled') attemptRaw.push(...pbRes.value);
            if (pchRes.status === 'fulfilled') attemptRaw.push(...pchRes.value);
          }

          // Extra category route fallback on Promobit if store yielded very few raw deals
          if (attemptRaw.length < 3 && Date.now() < softDeadlineMs) {
            const route =
              PROMOBIT_COUPON_ROUTES[(ptr.routeIndex + attempt) % PROMOBIT_COUPON_ROUTES.length];
            if (route) {
              sourcesUsed.add(`Promobit Categoria (${route.category})`);
              const catDeals = await fetchPromobitPageCouponOffers({
                routePath: route.path,
                fallbackCategory: route.category,
                activeStores: [store],
                nowIso,
                expiresIso,
                deadCouponKeys,
              });
              attemptRaw.push(...catDeals.filter((d) => d.storeId === store.id));
            }
          }
        } catch (err) {
          errorsEncountered.push(err instanceof Error ? err.message : String(err));
        }

        const addedThisAttempt = await processRawCandidates(attemptRaw);

        // Smart rotation advancement: move page 1 -> 2 -> 3 and advance term/sort/route when duplicates dominate
        const nextPage = (ptr.page % 3) + 1;
        ptr.page = nextPage;
        if (nextPage === 1 || addedThisAttempt < 2) {
          ptr.termIndex = (ptr.termIndex + 1) % LIVE_DEAL_TOPICS.length;
          ptr.sortIndex = (ptr.sortIndex + 1) % 4;
          ptr.routeIndex = (ptr.routeIndex + 1) % Math.max(1, PROMOBIT_COUPON_ROUTES.length);
        }
        ptr.updatedAt = new Date().toISOString();
      }
    };

    let timedOut = false;
    let storeTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        runStoreWorker(),
        new Promise<void>((resolve) => {
          storeTimer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, hardTimeoutMs);
          if (typeof (storeTimer as {unref?: () => void}).unref === 'function') {
            (storeTimer as {unref: () => void}).unref();
          }
        }),
      ]);
    } catch (err) {
      errorsEncountered.push(err instanceof Error ? err.message : String(err));
    } finally {
      if (storeTimer) clearTimeout(storeTimer);
    }

    const amazonCbAfter = kind === 'amazon' ? getAmazonCircuitBreakerStatus() : null;
    const amazonCircuitActive =
      kind === 'amazon' && Boolean(amazonCbBefore?.open || amazonCbAfter?.open);

    let erro: string | null = null;
    if (kind === 'shopee' && shopeeDiag && shopeeDiag.missing) {
      erro =
        savedDeals.length > 0
          ? 'Credenciais Shopee ausentes (fallback aplicado)'
          : 'Credenciais Shopee ausentes';
    } else if (kind === 'shopee' && shopeeDiag && !shopeeDiag.configured && savedDeals.length === 0) {
      erro = (shopeeDiag.reason || 'Credenciais Shopee inválidas').slice(0, 140);
    } else if (amazonCircuitActive) {
      erro =
        savedDeals.length > 0
          ? 'CircuitBreaker ativo (HTTP 503/botWall) · fallback aplicado'
          : 'CircuitBreaker ativo (HTTP 503/botWall)';
    } else if (timedOut) {
      erro =
        savedDeals.length > 0
          ? `Timeout de ${Math.round(hardTimeoutMs / 1000)}s (${savedDeals.length} parcial(is) salva(s))`
          : `Timeout de ${Math.round(hardTimeoutMs / 1000)}s atingido`;
    } else if (errorsEncountered.length > 0 && savedDeals.length === 0) {
      erro = errorsEncountered[0].slice(0, 140);
    }

    return {
      savedDeals,
      diagnostic: {
        storeId: store.id,
        storeName: store.name,
        encontradas_brutas: encontradasBrutas,
        descartadas_por_duplicidade: descartadasPorDuplicidade,
        descartadas_por_filtro: descartadasPorFiltro,
        novas_salvas: savedDeals.length,
        erro,
        durationMs: Date.now() - storeStartMs,
        pagesTried,
        sourceLabel: Array.from(sourcesUsed).slice(0, 3).join(' · ') || store.name,
        timedOut,
      },
    };
  }

  async function publishScheduledDealBatch(options?: {
    trigger?: 'scheduler' | 'cron' | 'manual';
    force?: boolean;
  }): Promise<{
    ok: boolean;
    skipped?: boolean;
    reason?: string;
    announcedNow: number;
    report?: DealScanCycleReport;
  }> {
    const trigger = options?.trigger || 'scheduler';
    if (isPublishingScheduledDeals) {
      const lockAgeMs =
        isPublishingScheduledDealsStartedAtMs > 0
          ? Date.now() - isPublishingScheduledDealsStartedAtMs
          : 0;
      if (isPublishingScheduledDealsStartedAtMs > 0 && lockAgeMs > RADAR_LOCK_STUCK_MS) {
        console.warn(
          `[Deal Publisher] Lock antigo detectado (${Math.round(lockAgeMs / 1000)}s > 180s); expirando lock automaticamente para liberar novo ciclo (${trigger}).`,
        );
        isPublishingScheduledDeals = false;
        isPublishingScheduledDealsStartedAtMs = 0;
      } else {
        return {
          ok: true,
          skipped: true,
          reason: `Ciclo já em andamento há ${Math.round(lockAgeMs / 1000)}s`,
          announcedNow: 0,
        };
      }
    }

    const startMs = Date.now();
    const startedAtIso = new Date(startMs).toISOString();
    isPublishingScheduledDeals = true;
    isPublishingScheduledDealsStartedAtMs = startMs;

    const state = getState();
    const prevMeta = state.dealFeedMeta || buildDealFeedMeta(startMs);
    state.dealFeedMeta = {
      ...prevMeta,
      isPublishing: true,
      scanStartedAt: startedAtIso,
      publishIntervalMinutes: 5,
    };
    broadcast('dealFeedMeta:synced', state.dealFeedMeta);

    let cycleReport: DealScanCycleReport | undefined;
    let announcedNow = 0;

    try {
      await runRadarCycleWithTimeout(`publishScheduledDealBatch:${trigger}`, async () => {
        await ensureRotationPointersHydrated();
        pruneExpiredAndInvalidDeals(false);
        const activeStores = state.stores.filter((s) => s.active);
        if (activeStores.length === 0) {
          cycleReport = {
            cycleId: `cycle-${startMs}`,
            trigger,
            startedAt: startedAtIso,
            finishedAt: new Date().toISOString(),
            durationMs: Date.now() - startMs,
            activeStoresCount: 0,
            totalRaw: 0,
            totalDuplicate: 0,
            totalFiltered: 0,
            totalSaved: 0,
            perStore: [],
          };
          return;
        }

        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const expiresIso = new Date(nowMs + DEAL_TTL_MS).toISOString();

        // Execute ALL active stores in parallel with individual 48s timeout via Promise.allSettled
        const storeSettled = await Promise.allSettled(
          activeStores.map((store, idx) =>
            discoverDealsForSingleStore({
              store,
              storeIndex: idx,
              existingDeals: state.announcedDeals,
              liveCoupons: state.coupons,
              nowIso,
              expiresIso,
              hardTimeoutMs: PER_STORE_TIMEOUT_MS,
            }),
          ),
        );

        const perStoreDiagnostics: StoreScanDiagnostic[] = [];
        const dealsByStore: AnnouncedDeal[][] = [];

        for (let i = 0; i < activeStores.length; i++) {
          const store = activeStores[i];
          const res = storeSettled[i];
          if (res.status === 'fulfilled') {
            perStoreDiagnostics.push(res.value.diagnostic);
            dealsByStore.push(res.value.savedDeals);
          } else {
            const errMsg =
              res.reason instanceof Error ? res.reason.message : String(res.reason || 'erro');
            perStoreDiagnostics.push({
              storeId: store.id,
              storeName: store.name,
              encontradas_brutas: 0,
              descartadas_por_duplicidade: 0,
              descartadas_por_filtro: 0,
              novas_salvas: 0,
              erro: errMsg.slice(0, 140),
              durationMs: Date.now() - nowMs,
              pagesTried: 0,
              sourceLabel: store.name,
            });
            dealsByStore.push([]);
          }
        }

        // Persist updated per-store rotation pointers to Upstash Redis
        void saveRadarRotationStateToRedis(storeRotationPointers).catch(() => {});

        // Round-robin interleave deals across all active stores so feed shows balanced coverage
        const interleavedFresh: AnnouncedDeal[] = [];
        const maxPerStoreLen = Math.max(0, ...dealsByStore.map((list) => list.length));
        for (let idx = 0; idx < maxPerStoreLen; idx++) {
          for (const storeList of dealsByStore) {
            if (storeList[idx]) {
              interleavedFresh.push(storeList[idx]);
            }
          }
        }

        // Final Redis dedup safety pass (preserves existing Redis cooldown contract)
        const finalUnpostedBatch = await filterDealsNotPostedInRedis(interleavedFresh);
        announcedNow = finalUnpostedBatch.length;

        if (finalUnpostedBatch.length > 0) {
          state.announcedDeals = dedupeAnnouncedDealsById([
            ...finalUnpostedBatch,
            ...state.announcedDeals,
          ]).slice(0, MAX_ANNOUNCED_DEALS_KEEP);
          const syncedRadar = syncDealsIntoRadarProducts(
            state.products,
            state.announcedDeals,
            state.stores,
          );
          state.products = syncedRadar.products;
        }

        const finishedMs = Date.now();
        const finishedIso = new Date(finishedMs).toISOString();
        const totalRaw = perStoreDiagnostics.reduce((acc, s) => acc + s.encontradas_brutas, 0);
        const totalDuplicate = perStoreDiagnostics.reduce(
          (acc, s) => acc + s.descartadas_por_duplicidade,
          0,
        );
        const totalFiltered = perStoreDiagnostics.reduce(
          (acc, s) => acc + s.descartadas_por_filtro,
          0,
        );

        cycleReport = {
          cycleId: `cycle-${startMs}`,
          trigger,
          startedAt: startedAtIso,
          finishedAt: finishedIso,
          durationMs: finishedMs - startMs,
          activeStoresCount: activeStores.length,
          totalRaw,
          totalDuplicate,
          totalFiltered,
          totalSaved: finalUnpostedBatch.length,
          perStore: perStoreDiagnostics,
        };

        // Structured per-store diagnostic logging
        console.log(
          `[Radar Cycle][${trigger}] Concluído em ${(cycleReport.durationMs / 1000).toFixed(1)}s | Lojas ativas: ${activeStores.length} | Brutas=${totalRaw} | Duplicadas(Redis)=${totalDuplicate} | Filtradas=${totalFiltered} | Novas salvas=${finalUnpostedBatch.length}`,
        );
        for (const diag of perStoreDiagnostics) {
          console.log(
            `  • ${diag.storeName}: encontradas_brutas=${diag.encontradas_brutas} | descartadas_por_duplicidade=${diag.descartadas_por_duplicidade} | descartadas_por_filtro=${diag.descartadas_por_filtro} | novas_salvas=${diag.novas_salvas} | paginas=${diag.pagesTried} | tempo=${(diag.durationMs / 1000).toFixed(1)}s | erro=${diag.erro || 'nenhum'}`,
          );
        }

        const prevRecent = Array.isArray(state.dealFeedMeta?.recentCycleReports)
          ? state.dealFeedMeta.recentCycleReports
          : [];
        const recentCycleReports = [cycleReport, ...prevRecent].slice(0, 8);

        state.dealFeedMeta = {
          ...buildDealFeedMeta(finishedMs, false),
          scanStartedAt: null,
          lastScanCompletedAt: finishedIso,
          lastScanTrigger: trigger,
          lastCycleReport: cycleReport,
          recentCycleReports,
        };
        saveState(state);
        broadcast('announcedDeals:synced', state.announcedDeals);
        broadcast('products:synced', state.products);
        broadcast('dealFeedMeta:synced', state.dealFeedMeta);

        if (finalUnpostedBatch.length > 0) {
          void forwardDealsToWhatsappGroup(finalUnpostedBatch);
        }
      });

      return {ok: true, announcedNow, report: cycleReport};
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn(`[Radar Cycle][${trigger}] Erro/timeout na busca automática:`, errMsg);
      const finishedMs = Date.now();
      state.dealFeedMeta = {
        ...buildDealFeedMeta(finishedMs, false, state.dealFeedMeta),
        scanStartedAt: null,
        lastScanCompletedAt: new Date(finishedMs).toISOString(),
        lastScanTrigger: trigger,
      };
      saveState(state);
      broadcast('dealFeedMeta:synced', state.dealFeedMeta);
      return {ok: false, reason: errMsg, announcedNow};
    } finally {
      if (isPublishingScheduledDealsStartedAtMs === startMs) {
        isPublishingScheduledDeals = false;
        isPublishingScheduledDealsStartedAtMs = 0;
      }
    }
  }

  function collectCouponsForStoreProduct(opts: {
    store: StoreConfig;
    productTitle: string;
    price: number | null;
    specificCoupon?: StoreProductCoupon;
    announcedMatches: AnnouncedDeal[];
    liveCoupons: StoreCoupon[];
  }): StoreProductCoupon[] {
    const {store, productTitle, price, specificCoupon, announcedMatches, liveCoupons} = opts;
    const result: StoreProductCoupon[] = [];
    const seenCodes = new Set<string>();

    const pushCoupon = (cpn: StoreProductCoupon) => {
      const key = cpn.code.trim().toUpperCase();
      if (!key || seenCodes.has(key)) return;
      seenCodes.add(key);
      result.push(cpn);
    };

    if (specificCoupon) {
      pushCoupon(specificCoupon);
    }

    for (const deal of announcedMatches) {
      if (deal.storeId === store.id && deal.couponCode) {
        pushCoupon({
          code: deal.couponCode,
          title: deal.couponLabel || `Cupom verificado para este produto na ${store.name}`,
          discountLabel:
            deal.announcedDiscountPercent >= 3
              ? `-${Math.round(deal.announcedDiscountPercent)}% OFF`
              : 'Cupom ativo',
          rule: deal.couponRule,
          isProductSpecific: true,
          isPageActivation: deal.couponIsPageActivation,
          verifiedAt: deal.lastVerifiedAt,
        });
      }
    }

    const storeCoupons = liveCoupons.filter((c) => c.active && c.storeId === store.id);
    const nowMs = Date.now();
    const scored: Array<{coupon: StoreProductCoupon; score: number}> = [];

    for (const cpn of storeCoupons) {
      const compat = evaluateCouponCompatibilityForProduct(cpn, {
        productTitle,
        price,
        nowMs,
      });
      if (!compat.eligible) continue;

      scored.push({
        score: compat.score,
        coupon: {
          code: cpn.code,
          title: cpn.title,
          discountLabel: cpn.discountLabel,
          minPurchaseLabel: cpn.minPurchaseLabel,
          rule: cpn.description,
          isProductSpecific: compat.isSpecific,
          verifiedAt: cpn.verifiedAt,
        },
      });
    }

    scored.sort((a, b) => b.score - a.score);
    for (const item of scored) {
      if (result.length >= 3) break;
      pushCoupon(item.coupon);
    }

    return result;
  }

  async function searchProductAcrossConfiguredStores(
    rawQuery: string,
    options?: {
      strictExactProductOnly?: boolean;
      referenceTitle?: string;
      referenceBrand?: string;
      referencePrice?: number | null;
    },
  ): Promise<LiveProductStoreSearchResult> {
    const state = getState();
    const trimmedInput = rawQuery.trim();
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + DEAL_TTL_MS).toISOString();
    const activeStores = state.stores.filter((s) => s.active);
    const strictExactOnly = Boolean(options?.strictExactProductOnly);

    let pastedStoreMatch: {store: StoreConfig; directUrl: string} | null = null;
    let query = trimmedInput.slice(0, 120);
    if (/^https?:\/\//i.test(trimmedInput)) {
      try {
        const parsedInputUrl = new URL(trimmedInput);
        const matched = matchConfiguredStore(
          activeStores,
          parsedInputUrl.hostname,
          parsedInputUrl.hostname,
        );
        if (matched) {
          const canonical = canonicalizeDirectStoreProductUrl(trimmedInput, matched);
          if (canonical) {
            pastedStoreMatch = {store: matched, directUrl: canonical};
            const slugCandidate = parsedInputUrl.pathname
              .split('/')
              .filter((seg) => seg.length >= 4 && !/^(dp|p|produto|gp|product|MLB\d+)$/i.test(seg))
              .sort((a, b) => b.length - a.length)[0];
            if (slugCandidate) {
              query = decodeURIComponent(slugCandidate)
                .replace(/[-_]+/g, ' ')
                .trim()
                .slice(0, 100);
            }
          }
        }
      } catch {
        // Treat as regular search query
      }
    }

    const referenceTitle = (options?.referenceTitle || query).trim();
    const referenceIdentity = extractProductIdentity(referenceTitle, {
      brand: options?.referenceBrand,
    });

    const initialQueryEval = evaluateSearchQueryMatch(
      referenceTitle,
      {title: referenceTitle, brand: options?.referenceBrand},
      0.75,
    );
    if (
      !referenceTitle ||
      !initialQueryEval.matches ||
      referenceIdentity.distinctiveTokens.length === 0
    ) {
      return {
        query,
        searchedAt: nowIso,
        lowestPrice: null,
        storesWithPriceCount: 0,
        storesWithCouponCount: 0,
        totalConfiguredStores: activeStores.length,
        productNotFound: true,
        results: [],
      };
    }

    const qTokens = normalizeSearchTokens(query);

    const amazonStore = activeStores.find((s) => s.domain.toLowerCase().includes('amazon.'));
    const kabumStore = activeStores.find((s) => s.domain.toLowerCase().includes('kabum.'));
    const mlStore = activeStores.find(
      (s) => s.id === 'mercadolivre' || s.domain.toLowerCase().includes('mercadolivre.'),
    );
    const shopeeStore = activeStores.find(
      (s) => s.id === 'shopee' || s.domain.toLowerCase().includes('shopee.'),
    );
    const magaluStore = activeStores.find(
      (s) =>
        s.id === 'magalu' ||
        s.domain.toLowerCase().includes('magazineluiza.') ||
        s.domain.toLowerCase().includes('magalu.'),
    );

    const dynamicSlug = qTokens[0] || '';
    const matchedRoutes = PROMOBIT_COUPON_ROUTES.filter((r) =>
      r.keywords.some((kw) => qTokens.some((t) => kw.includes(t) || t.includes(kw))),
    ).slice(0, 2);
    const promobitRoutePaths = new Set<string>(matchedRoutes.map((r) => r.path));
    if (dynamicSlug.length >= 3) {
      promobitRoutePaths.add(`/promocoes/${dynamicSlug}/s/`);
    }
    promobitRoutePaths.add('/');

    const [
      buscapeRes,
      kabumOffer,
      amazonOffer,
      mlOffer,
      shopeeOffer,
      magaluOffer,
      promobitBatches,
    ] = await Promise.all([
      fetchBuscapeCrossStoreOffers(query, activeStores),
      kabumStore ? fetchLiveKabumSearchOffer(query, kabumStore) : Promise.resolve(null),
      amazonStore ? fetchLiveAmazonSearchOffer(query, amazonStore) : Promise.resolve(null),
      mlStore ? fetchLiveMercadoLivreSearchOffer(query, mlStore) : Promise.resolve(null),
      shopeeStore ? fetchLiveShopeeSearchOffer(query, shopeeStore) : Promise.resolve(null),
      magaluStore ? fetchLiveMagaluSearchOffer(query, magaluStore) : Promise.resolve(null),
      Promise.all(
        Array.from(promobitRoutePaths)
          .slice(0, 3)
          .map((routePath) =>
            fetchPromobitPageCouponOffers({
              routePath,
              fallbackCategory: 'Ofertas',
              activeStores,
              nowIso,
              expiresIso,
            }),
          ),
      ),
    ]);

    const candidatesByStore = new Map<string, StoreLivePriceCandidate>(buscapeRes.byStoreId);
    let sharedImageUrl = buscapeRes.bestImageUrl;

    const buscapePrices = Array.from(buscapeRes.byStoreId.values())
      .map((c) => c.price)
      .filter((p) => p > 0)
      .sort((a, b) => a - b);
    const buscapeMedianPrice =
      buscapePrices.length > 0 ? buscapePrices[Math.floor(buscapePrices.length / 2)] : 0;

    if (kabumOffer && (buscapeMedianPrice === 0 || kabumOffer.price >= buscapeMedianPrice * 0.35)) {
      candidatesByStore.set(kabumOffer.storeId, kabumOffer);
      if (!sharedImageUrl && kabumOffer.imageUrl) sharedImageUrl = kabumOffer.imageUrl;
    }

    if (
      amazonOffer &&
      (buscapeMedianPrice === 0 || amazonOffer.price >= buscapeMedianPrice * 0.35)
    ) {
      const existingAmazon = candidatesByStore.get(amazonOffer.storeId);
      if (
        !existingAmazon ||
        amazonOffer.price <= existingAmazon.price * 1.15 ||
        isStoreSearchUrl(existingAmazon.rawUrl)
      ) {
        candidatesByStore.set(amazonOffer.storeId, amazonOffer);
      } else if (existingAmazon) {
        existingAmazon.rawUrl = amazonOffer.rawUrl;
        existingAmazon.sourceLabel = 'Direto Amazon BR';
        if (amazonOffer.imageUrl) existingAmazon.imageUrl = amazonOffer.imageUrl;
      }
      if (!sharedImageUrl && amazonOffer.imageUrl) sharedImageUrl = amazonOffer.imageUrl;
    }

    if (mlOffer && (buscapeMedianPrice === 0 || mlOffer.price >= buscapeMedianPrice * 0.35)) {
      const existingMl = candidatesByStore.get(mlOffer.storeId);
      if (
        !existingMl ||
        mlOffer.price <= existingMl.price * 1.15 ||
        isStoreSearchUrl(existingMl.rawUrl)
      ) {
        candidatesByStore.set(mlOffer.storeId, mlOffer);
      } else if (existingMl) {
        existingMl.rawUrl = mlOffer.rawUrl;
        existingMl.sourceLabel = 'Direto Mercado Livre';
        if (mlOffer.imageUrl) existingMl.imageUrl = mlOffer.imageUrl;
      }
      if (!sharedImageUrl && mlOffer.imageUrl) sharedImageUrl = mlOffer.imageUrl;
    }

    if (
      shopeeOffer &&
      (buscapeMedianPrice === 0 || shopeeOffer.price >= buscapeMedianPrice * 0.35)
    ) {
      const existingShopee = candidatesByStore.get(shopeeOffer.storeId);
      if (
        !existingShopee ||
        shopeeOffer.price <= existingShopee.price * 1.15 ||
        isStoreSearchUrl(existingShopee.rawUrl)
      ) {
        candidatesByStore.set(shopeeOffer.storeId, shopeeOffer);
      }
      if (!sharedImageUrl && shopeeOffer.imageUrl) sharedImageUrl = shopeeOffer.imageUrl;
    }

    if (
      magaluOffer &&
      (buscapeMedianPrice === 0 || magaluOffer.price >= buscapeMedianPrice * 0.35)
    ) {
      const existingMagalu = candidatesByStore.get(magaluOffer.storeId);
      if (
        !existingMagalu ||
        magaluOffer.price <= existingMagalu.price * 1.15 ||
        isStoreSearchUrl(existingMagalu.rawUrl)
      ) {
        candidatesByStore.set(magaluOffer.storeId, magaluOffer);
      } else if (existingMagalu) {
        existingMagalu.rawUrl = magaluOffer.rawUrl;
        existingMagalu.sourceLabel = 'Direto Magalu (Stealth)';
        if (magaluOffer.imageUrl) existingMagalu.imageUrl = magaluOffer.imageUrl;
      }
      if (!sharedImageUrl && magaluOffer.imageUrl) sharedImageUrl = magaluOffer.imageUrl;
    }

    const promobitToResolve: Array<{deal: AnnouncedDeal; store: StoreConfig}> = [];
    for (const deal of promobitBatches.flat()) {
      if (isUnwantedAccessoryTitle(query, deal.productName)) continue;
      if (!isExactProductSpecMatch(query, deal.productName)) continue;
      const matchScore = scoreTitleMatch(qTokens, deal.productName);
      if (matchScore < (qTokens.length >= 2 ? 0.6 : 1)) continue;

      const existing = candidatesByStore.get(deal.storeId);
      const specificCoupon: StoreProductCoupon | undefined = deal.couponCode
        ? {
            code: deal.couponCode,
            title: deal.couponLabel || 'Cupom específico para este produto',
            discountLabel: `-${Math.round(deal.announcedDiscountPercent)}% OFF`,
            rule: deal.couponRule,
            isProductSpecific: true,
            isPageActivation: deal.couponIsPageActivation,
            verifiedAt: nowIso,
          }
        : undefined;

      if (!existing || deal.announcedPrice < existing.price) {
        const existingDirect =
          existing?.rawUrl && !isStoreSearchUrl(existing.rawUrl) ? existing.rawUrl : '';
        candidatesByStore.set(deal.storeId, {
          storeId: deal.storeId,
          productTitle: deal.productName,
          imageUrl: deal.imageUrl || existing?.imageUrl || sharedImageUrl,
          price: deal.announcedPrice,
          referencePrice: deal.referencePrice > deal.announcedPrice ? deal.referencePrice : null,
          discountPercent: deal.announcedDiscountPercent,
          installments: deal.installments,
          shipping: deal.shipping,
          rawUrl: existingDirect || deal.rawUrl,
          sourceLabel: existingDirect ? `Direto ${deal.storeName}` : 'Oferta + cupom ao vivo',
          specificCoupon,
        });
        if (!existingDirect) {
          const matchedStore = activeStores.find((s) => s.id === deal.storeId);
          if (matchedStore) promobitToResolve.push({deal, store: matchedStore});
        }
        if (!sharedImageUrl && deal.imageUrl) sharedImageUrl = deal.imageUrl;
      } else if (specificCoupon && !existing.specificCoupon) {
        existing.specificCoupon = specificCoupon;
      }
    }

    await Promise.all(
      promobitToResolve.slice(0, 6).map(async ({deal, store}) => {
        const current = candidatesByStore.get(store.id);
        if (!current || !isStoreSearchUrl(current.rawUrl)) return;
        const directUrl = await resolveDirectProductUrlForDeal({
          store,
          productTitle: deal.productName,
          productId: deal.productId,
          candidateUrl: deal.rawUrl,
        });
        if (directUrl && !isStoreSearchUrl(directUrl)) {
          current.rawUrl = directUrl;
          current.sourceLabel = `Direto ${store.name}`;
        }
      }),
    );

    const missingStores = activeStores.filter((s) => !candidatesByStore.has(s.id));
    if (getGeminiClient() && missingStores.length > 0 && query.trim().length >= 3) {
      try {
        const storeDomains = missingStores.map((s) => s.domain.replace(/^www\./, '')).join(',');
        const prompt =
          `Preços reais BRL para "${query.slice(0, 90)}" em: ${storeDomains}. Max 1 oferta/domínio, só dados reais.\n` +
          `JSON:{"offers":[{"d":"dominio","t":"titulo","p":1299.9,"c":"CUPOM","cd":"10% OFF","u":"https://..."}]}`;

        const geminiRes = await runGroundedJsonSearch<{
          offers?: Array<{d?: string; t?: string; p?: number; c?: string; cd?: string; u?: string}>;
        }>({
          cacheKey: buildNormalizedCacheKey(
            'prod',
            query,
            missingStores.map((s) => s.id).sort().join(','),
          ),
          prompt,
          ttlMs: 10 * 60_000,
          maxOutputTokens: 1200,
        });
        const parsed = geminiRes?.parsed || null;
        if (parsed) {
          for (const item of parsed.offers || []) {
            const price = Number(item.p || 0);
            if (!Number.isFinite(price) || price <= 5) continue;
            const store = matchConfiguredStore(missingStores, item.d, item.d);
            if (!store || candidatesByStore.has(store.id)) continue;

            const cleanTitle = stripHtmlTags(String(item.t || query)).slice(0, 120);
            if (isUnwantedAccessoryTitle(query, cleanTitle)) continue;
            if (!isExactProductSpecMatch(query, cleanTitle)) continue;

            const cleanCode = String(item.c || '')
              .trim()
              .toUpperCase()
              .replace(/[^A-Z0-9_-]/g, '');
            const canonicalGeminiUrl =
              typeof item.u === 'string'
                ? canonicalizeDirectStoreProductUrl(item.u, store, cleanTitle || query)
                : null;
            const isShopeeStore =
              store.id === 'shopee' || store.domain.toLowerCase().includes('shopee.');
            if (isShopeeStore && (!canonicalGeminiUrl || isShopeeSearchUrl(canonicalGeminiUrl))) {
              continue;
            }
            const cleanUrl =
              canonicalGeminiUrl ||
              buildValidStoreSearchUrl(store, cleanProductTitleForStoreSearch(cleanTitle || query));

            candidatesByStore.set(store.id, {
              storeId: store.id,
              productTitle: cleanTitle || query,
              imageUrl: sharedImageUrl,
              price: Math.round(price * 100) / 100,
              installments: buildSafeStoreInstallments(store.installmentsInfo, price),
              shipping: store.defaultShipping,
              rawUrl: cleanUrl,
              sourceLabel: canonicalGeminiUrl ? `Direto ${store.name}` : 'Busca ao vivo',
              specificCoupon:
                cleanCode.length >= 3 && cleanCode.length <= 24
                  ? {
                      code: cleanCode,
                      title: `Cupom ativo na ${store.name}`,
                      discountLabel: String(item.cd || 'Cupom ativo').slice(0, 24),
                      isProductSpecific: true,
                      verifiedAt: nowIso,
                    }
                  : undefined,
            });
          }
        }

        const groundingChunks = geminiRes?.groundingChunks;
        if (Array.isArray(groundingChunks)) {
          for (const chunk of groundingChunks) {
            const uri = String(chunk?.web?.uri || '').trim();
            const chunkTitle = stripHtmlTags(String(chunk?.web?.title || '')).trim();
            if (!uri || !/^https?:\/\//i.test(uri)) continue;
            const store = matchConfiguredStore(activeStores, uri, chunkTitle);
            if (!store) continue;
            const existing = candidatesByStore.get(store.id);
            if (existing && !isStoreSearchUrl(existing.rawUrl)) continue;
            if (
              chunkTitle &&
              (isUnwantedAccessoryTitle(query, chunkTitle) ||
                !isExactProductSpecMatch(query, chunkTitle))
            ) {
              continue;
            }
            const canonical = canonicalizeDirectStoreProductUrl(uri, store, chunkTitle || query);
            if (!canonical) continue;
            if (existing) {
              existing.rawUrl = canonical;
              existing.sourceLabel = `Direto ${store.name}`;
            } else {
              candidatesByStore.set(store.id, {
                storeId: store.id,
                productTitle: chunkTitle || query,
                imageUrl: sharedImageUrl,
                price: 0,
                installments: store.installmentsInfo,
                shipping: store.defaultShipping,
                rawUrl: canonical,
                sourceLabel: `Direto ${store.name}`,
              });
            }
          }
        }
      } catch {
        // Optional live grounding fallback — silently continue with direct results
      }
    }

    const announcedMatches = state.announcedDeals.filter((d) => {
      if (isUnwantedAccessoryTitle(query, d.productName)) return false;
      if (!isExactProductSpecMatch(query, d.productName)) return false;
      const score = scoreTitleMatch(qTokens, `${d.productName} ${d.brand} ${d.category}`);
      return score >= (qTokens.length >= 2 ? 0.65 : 1);
    });
    for (const deal of announcedMatches) {
      if (!activeStores.some((s) => s.id === deal.storeId)) continue;
      const existing = candidatesByStore.get(deal.storeId);
      const dealHasDirectUrl = Boolean(deal.rawUrl && !isStoreSearchUrl(deal.rawUrl));
      if (!existing) {
        candidatesByStore.set(deal.storeId, {
          storeId: deal.storeId,
          productTitle: deal.productName,
          imageUrl: deal.imageUrl || sharedImageUrl,
          price: deal.announcedPrice,
          referencePrice: deal.referencePrice > deal.announcedPrice ? deal.referencePrice : null,
          discountPercent: deal.announcedDiscountPercent,
          installments: deal.installments,
          shipping: deal.shipping,
          rawUrl: deal.rawUrl,
          sourceLabel: dealHasDirectUrl ? `Direto ${deal.storeName}` : 'Oferta ativa no app',
        });
        if (!sharedImageUrl && deal.imageUrl) sharedImageUrl = deal.imageUrl;
      } else if (isStoreSearchUrl(existing.rawUrl) && dealHasDirectUrl) {
        existing.rawUrl = deal.rawUrl;
        existing.sourceLabel = `Direto ${deal.storeName}`;
      }
    }

    if (pastedStoreMatch) {
      const {store: pastedStore, directUrl} = pastedStoreMatch;
      const existing = candidatesByStore.get(pastedStore.id);
      if (existing) {
        existing.rawUrl = directUrl;
        existing.sourceLabel = `Direto ${pastedStore.name}`;
      } else {
        candidatesByStore.set(pastedStore.id, {
          storeId: pastedStore.id,
          productTitle: query,
          imageUrl: sharedImageUrl,
          price: 0,
          installments: pastedStore.installmentsInfo,
          shipping: pastedStore.defaultShipping,
          rawUrl: directUrl,
          sourceLabel: `Direto ${pastedStore.name}`,
        });
      }
    }

    const refPrice =
      options?.referencePrice && options.referencePrice > 15
        ? options.referencePrice
        : buscapeMedianPrice > 15
          ? buscapeMedianPrice
          : null;

    const candidateSimilarities = new Map<string, number>();
    for (const [storeId, cand] of Array.from(candidatesByStore.entries())) {
      const candTitle = (cand.productTitle || '').trim();
      if (!candTitle) {
        candidatesByStore.delete(storeId);
        continue;
      }

      const exactCheck = evaluateExactProductMatch(referenceIdentity, candTitle);
      const searchCheck = evaluateSearchQueryMatch(referenceTitle, {title: candTitle}, 0.75);

      if (strictExactOnly) {
        if (!exactCheck.isExactMatch) {
          candidatesByStore.delete(storeId);
          continue;
        }
        candidateSimilarities.set(storeId, exactCheck.similarity);
      } else {
        if (!exactCheck.isExactMatch && !searchCheck.matches) {
          candidatesByStore.delete(storeId);
          continue;
        }
        candidateSimilarities.set(storeId, Math.max(exactCheck.similarity, searchCheck.score));
      }

      if (refPrice && cand.price > 0) {
        if (cand.price < refPrice * 0.28 || cand.price > refPrice * 2.8) {
          candidatesByStore.delete(storeId);
          candidateSimilarities.delete(storeId);
          continue;
        }
      }
    }

    await Promise.all(
      activeStores.map(async (store) => {
        const cand = candidatesByStore.get(store.id);
        if (!cand || !isStoreSearchUrl(cand.rawUrl)) return;
        const directUrl = await resolveDirectProductUrlForDeal({
          store,
          productTitle: cand.productTitle || query,
          candidateUrl: cand.rawUrl,
        });
        if (directUrl && !isStoreSearchUrl(directUrl)) {
          cand.rawUrl = directUrl;
          cand.sourceLabel = `Direto ${store.name}`;
        }
      }),
    );

    const storesToBuild = (
      strictExactOnly
        ? activeStores.filter((store) => {
            const cand = candidatesByStore.get(store.id);
            return Boolean(cand && cand.price > 0);
          })
        : activeStores
    ).filter((store) => {
      const isShopeeStore =
        store.id === 'shopee' || store.domain.toLowerCase().includes('shopee.');
      if (!isShopeeStore) return true;
      const cand = candidatesByStore.get(store.id);
      if (!cand || !cand.rawUrl) return false;
      if (isShopeeSearchUrl(cand.rawUrl)) return false;
      return isDirectShopeeProductUrl(cand.rawUrl) || isOfficialShopeeAffiliateUrl(cand.rawUrl);
    });

    const results: CrossStoreProductOffer[] = await Promise.all(
      storesToBuild.map(async (store) => {
        const cleanDomain = store.domain.toLowerCase().replace(/^www\./, '');
        const candidate = candidatesByStore.get(store.id);
        const productTitle = candidate?.productTitle || query;
        const rawUrl = candidate?.rawUrl || buildValidStoreSearchUrl(store, query);
        let affiliateUrl = buildAffiliateUrl(rawUrl, store);

        const isShopeeStore = store.id === 'shopee' || cleanDomain.includes('shopee.');
        if (
          isShopeeStore &&
          !isOfficialShopeeAffiliateUrl(affiliateUrl) &&
          isShopeeOpenApiConfigured()
        ) {
          const converted = await convertShopeeUrlViaOpenApi(rawUrl, store);
          if (converted?.affiliateUrl && !containsBlockedShopeeSearchUrl(converted.affiliateUrl)) {
            affiliateUrl = converted.affiliateUrl;
          }
        }

        const isMlStore =
          store.id === 'mercadolivre' ||
          cleanDomain.includes('mercadolivre.') ||
          cleanDomain.includes('mercadolibre.');

        if (isMlStore && !isOfficialMlShortUrl(affiliateUrl) && isMlSessionConnected()) {
          const cachedShort = getCachedMlShortUrl(rawUrl);
          if (cachedShort) {
            affiliateUrl = cachedShort;
          } else {
            try {
              const gen = await generateMlAffiliateLinkWithSession(rawUrl);
              if (gen.ok && gen.shortUrl) {
                affiliateUrl = gen.shortUrl;
              }
            } catch {
              // Fall back to standard ML affiliate query link if API fails transiently
            }
          }
        }

        const hasValidLivePrice = Boolean(candidate && candidate.price > 0);
        const coupons = collectCouponsForStoreProduct({
          store,
          productTitle: `${productTitle} ${query}`,
          price: hasValidLivePrice && candidate ? candidate.price : null,
          specificCoupon: candidate?.specificCoupon,
          announcedMatches,
          liveCoupons: state.coupons,
        });

        return {
          storeId: store.id,
          storeName: store.name,
          storeDomain: cleanDomain,
          storeAccentHex: store.accentHex || '#EAB308',
          foundLivePrice: hasValidLivePrice,
          productTitle,
          imageUrl: candidate?.imageUrl || sharedImageUrl,
          price: hasValidLivePrice && candidate ? candidate.price : null,
          referencePrice: candidate?.referencePrice ?? null,
          discountPercent: candidate?.discountPercent ?? null,
          installments: candidate?.installments || store.installmentsInfo,
          shipping: candidate?.shipping || store.defaultShipping,
          rawUrl,
          affiliateUrl,
          sourceLabel: candidate
            ? isStoreSearchUrl(rawUrl)
              ? 'Busca na loja'
              : candidate.sourceLabel
            : 'Consultar direto na loja',
          coupons,
          matchSimilarity: candidateSimilarities.get(store.id),
        };
      }),
    );

    results.sort((a, b) => {
      if (a.foundLivePrice && !b.foundLivePrice) return -1;
      if (!a.foundLivePrice && b.foundLivePrice) return 1;
      if (a.foundLivePrice && b.foundLivePrice) {
        return (a.price ?? Infinity) - (b.price ?? Infinity);
      }
      return b.coupons.length - a.coupons.length;
    });

    const priced = results.filter((r) => r.foundLivePrice && r.price !== null && r.price > 0);
    const best = priced[0];

    return {
      query,
      searchedAt: nowIso,
      bestStoreName: best?.storeName,
      lowestPrice: best?.price ?? null,
      storesWithPriceCount: priced.length,
      storesWithCouponCount: results.filter((r) => r.coupons.length > 0).length,
      totalConfiguredStores: activeStores.length,
      productImageUrl: sharedImageUrl || best?.imageUrl,
      productNotFound: priced.length === 0,
      results: strictExactOnly ? priced : results,
    };
  }

  async function refreshStoreCoupons(): Promise<{
    coupons: StoreCoupon[];
    couponMeta: CouponSyncMeta;
    removedExpired: Array<{id: string; code: string; storeName: string}>;
    affectedDealsCount: number;
  }> {
    const state = getState();
    if (isRefreshingCoupons) {
      if (
        isRefreshingCouponsStartedAtMs > 0 &&
        Date.now() - isRefreshingCouponsStartedAtMs > RADAR_LOCK_STUCK_MS
      ) {
        console.warn('[Radar Coupons] Lock antigo detectado (>2min); liberando novo ciclo.');
        isRefreshingCoupons = false;
        isRefreshingCouponsStartedAtMs = 0;
      } else {
        return {
          coupons: state.coupons,
          couponMeta: state.couponMeta,
          removedExpired: [],
          affectedDealsCount: 0,
        };
      }
    }
    const refreshStartedAt = Date.now();
    isRefreshingCoupons = true;
    isRefreshingCouponsStartedAtMs = refreshStartedAt;

    const activeStores = state.stores.filter((s) => s.active);
    state.couponMeta = {
      ...state.couponMeta,
      isRefreshing: true,
      verifiedStoresCount: activeStores.length,
    };
    broadcast('coupons:synced', {coupons: state.coupons, couponMeta: state.couponMeta});

    try {
      return await runRadarCycleWithTimeout('refreshStoreCoupons', async () => {
        const nowMs = Date.now();
        const verifiedAt = new Date(nowMs).toISOString();
        const nextRefreshAt = new Date(nowMs + COUPON_REFRESH_INTERVAL_MS).toISOString();

      const finalCoupons: StoreCoupon[] = [];

      const livePerStore = await Promise.all(
        activeStores.map((store) =>
          fetchLivePromobitCouponsForStore(store, verifiedAt, nextRefreshAt),
        ),
      );
      for (const storeCoupons of livePerStore) {
        finalCoupons.push(...storeCoupons);
      }

      // Optional Gemini Search enrichment (ThinkingLevel.LOW + minimal keys + deterministic copy + 90-min TTL)
      const coveredAfterLive = new Set(finalCoupons.map((c) => c.storeId));
      const missingStores = activeStores.filter((s) => !coveredAfterLive.has(s.id));
      if (getGeminiClient() && missingStores.length > 0) {
        try {
          const storeDomains = missingStores.map((s) => s.domain.replace(/^www\./, '')).join(',');
          const prompt =
            `Cupons públicos ATIVOS hoje BR em: ${storeDomains}. Max 2/domínio, só reais.\n` +
            `JSON:{"coupons":[{"d":"dominio","c":"CODIGO","dl":"10% OFF","m":"Acima R$150","cat":"Categoria","u":"https://..."}]}`;

          const geminiRes = await runGroundedJsonSearch<{
            coupons?: Array<{
              d?: string;
              c?: string;
              dl?: string;
              m?: string;
              cat?: string;
              u?: string;
            }>;
          }>({
            cacheKey: buildNormalizedCacheKey(
              'coupons',
              missingStores.map((s) => s.id).sort().join(','),
            ),
            prompt,
            ttlMs: GEMINI_COUPON_CACHE_TTL_MS,
            maxOutputTokens: 1200,
          });
          const parsed = geminiRes?.parsed || null;
          if (parsed) {
            const seenKeys = new Set<string>(finalCoupons.map((c) => `${c.storeId}:${c.code}`));
            for (const item of parsed.coupons || []) {
              const code = String(item.c || '')
                .trim()
                .toUpperCase()
                .replace(/[^A-Z0-9_-]/g, '');
              const dom = String(item.d || '')
                .trim()
                .toLowerCase()
                .replace(/^www\./, '');
              if (!code || code.length < 3 || code.length > 24 || !dom) continue;

              const matchedStore = missingStores.find((s) => {
                const sDom = s.domain.toLowerCase().replace(/^www\./, '');
                return sDom === dom || sDom.includes(dom) || dom.includes(sDom);
              });
              if (!matchedStore) continue;

              const dedupKey = `${matchedStore.id}:${code}`;
              if (seenKeys.has(dedupKey) || deadCouponKeys.has(dedupKey)) continue;
              seenKeys.add(dedupKey);

              const discountLabel = String(item.dl || 'Desconto').slice(0, 24);
              const minPurchaseLabel = String(item.m || 'Consulte regras').slice(0, 40);
              if (isCouponTextExpired(`${code} ${discountLabel} ${minPurchaseLabel}`, nowMs)) {
                continue;
              }

              const cleanDomain = matchedStore.domain.toLowerCase().replace(/^www\./, '');
              const targetUrl =
                typeof item.u === 'string' && item.u.startsWith('https://')
                  ? item.u
                  : getStoreCouponLandingUrl(matchedStore);

              finalCoupons.push({
                id: `cpn-live-${matchedStore.id}-${code.toLowerCase()}`,
                storeId: matchedStore.id,
                storeName: matchedStore.name,
                storeDomain: cleanDomain,
                storeAccentHex: matchedStore.accentHex || '#EAB308',
                code,
                title: `Cupom ${discountLabel} ${matchedStore.name}`.slice(0, 100),
                description: `Cupom verificado para ${cleanDomain}${
                  minPurchaseLabel && minPurchaseLabel !== 'Consulte regras'
                    ? ` · ${minPurchaseLabel}`
                    : ''
                }.`.slice(0, 180),
                discountLabel,
                minPurchaseLabel,
                category: String(item.cat || 'Ofertas').slice(0, 32),
                affiliateUrl: buildAffiliateUrl(targetUrl, matchedStore),
                verifiedAt,
                nextRefreshAt,
                verificationSource: 'google_search',
                sourceUrl: targetUrl,
                active: true,
              });
            }
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          if (isGeminiAuthKeyError(err)) {
            markGeminiKeyRejected();
            console.warn(
              '[Gemini] Chave GEMINI_API_KEY inválida (API_KEY_INVALID). Usando apenas cupons verificados diretamente nas lojas até que uma chave válida seja configurada.',
            );
          } else {
            console.warn('Gemini coupon search fell back to verified store campaigns:', errMsg);
          }
        }
      }

      const previousCoupons = state.coupons;
      const nextCoupons = finalCoupons.filter(
        (c) => c.active && !deadCouponKeys.has(`${c.storeId}:${c.code.trim().toUpperCase()}`),
      );
      const nextCouponKeySet = new Set(
        nextCoupons.map((c) => `${c.storeId}:${c.code.trim().toUpperCase()}`),
      );

      const removedExpiredCoupons = previousCoupons
        .filter((prev) => {
          const key = `${prev.storeId}:${prev.code.trim().toUpperCase()}`;
          return prev.active && !nextCouponKeySet.has(key);
        })
        .map((c) => ({id: c.id, code: c.code, storeName: c.storeName, storeId: c.storeId}));

      state.coupons = nextCoupons;
      state.couponMeta = buildCouponMeta(state.stores, nowMs, false);

      let strippedFromDealsCount = 0;
      if (removedExpiredCoupons.length > 0) {
        const removedKeySet = new Set(
          removedExpiredCoupons.map((c) => `${c.storeId}:${c.code.trim().toUpperCase()}`),
        );
        const nowIso = new Date(nowMs).toISOString();
        state.announcedDeals = state.announcedDeals.map((deal) => {
          if (!deal.couponCode || deal.couponIsPageActivation) return deal;
          const dealKey = `${deal.storeId}:${deal.couponCode.trim().toUpperCase()}`;
          if (!removedKeySet.has(dealKey)) return deal;
          strippedFromDealsCount += 1;
          return {
            ...deal,
            couponCode: undefined,
            couponLabel: undefined,
            couponRule: undefined,
            couponIsPageActivation: undefined,
            lastVerifiedAt: nowIso,
          };
        });
      }

      pruneExpiredAndInvalidDeals(true);
      saveState(state);
      broadcast('coupons:synced', {coupons: state.coupons, couponMeta: state.couponMeta});
      if (strippedFromDealsCount > 0) {
        broadcast('announcedDeals:synced', state.announcedDeals);
      }
        return {
          coupons: state.coupons,
          couponMeta: state.couponMeta,
          removedExpired: removedExpiredCoupons.map(({id, code, storeName}) => ({
            id,
            code,
            storeName,
          })),
          affectedDealsCount: strippedFromDealsCount,
        };
      });
    } catch (err) {
      console.warn('[Radar Coupons] Erro/timeout ao atualizar cupons das lojas:', err);
      state.couponMeta = buildCouponMeta(state.stores, Date.now(), false);
      broadcast('coupons:synced', {coupons: state.coupons, couponMeta: state.couponMeta});
      return {
        coupons: state.coupons,
        couponMeta: state.couponMeta,
        removedExpired: [],
        affectedDealsCount: 0,
      };
    } finally {
      if (isRefreshingCouponsStartedAtMs === refreshStartedAt) {
        isRefreshingCoupons = false;
        isRefreshingCouponsStartedAtMs = 0;
      }
    }
  }

  function stripExpiredCouponFromActiveDeals(storeId: string, normalizedCode: string): number {
    const state = getState();
    let affected = 0;
    const nowIso = new Date().toISOString();
    state.announcedDeals = state.announcedDeals.map((deal) => {
      if (!deal.couponCode || deal.couponIsPageActivation) return deal;
      if (
        deal.storeId === storeId &&
        deal.couponCode.trim().toUpperCase() === normalizedCode
      ) {
        affected += 1;
        return {
          ...deal,
          couponCode: undefined,
          couponLabel: undefined,
          couponRule: undefined,
          couponIsPageActivation: undefined,
          lastVerifiedAt: nowIso,
        };
      }
      return deal;
    });
    return affected;
  }

  async function verifyOrInvalidateStoreCoupon(
    couponId: string,
    reportInvalid = false,
  ): Promise<{
    ok: boolean;
    valid: boolean;
    status: 'valid' | 'expired';
    couponId: string;
    code?: string;
    storeName?: string;
    affectedDealsCount: number;
    detail: string;
    coupons: StoreCoupon[];
    couponMeta: CouponSyncMeta;
  }> {
    const state = getState();
    const cleanId = String(couponId || '').trim().slice(0, 160);
    const idx = state.coupons.findIndex((c) => c.id === cleanId);
    if (idx === -1) {
      return {
        ok: true,
        valid: false,
        status: 'expired',
        couponId: cleanId,
        affectedDealsCount: 0,
        detail: 'Este cupom já expirou e foi removido da lista de ofertas ativas.',
        coupons: state.coupons,
        couponMeta: state.couponMeta,
      };
    }

    const coupon = state.coupons[idx];
    const normalizedCode = coupon.code.trim().toUpperCase();
    const deadKey = `${coupon.storeId}:${normalizedCode}`;
    let stillValid = !reportInvalid && !deadCouponKeys.has(deadKey);
    let reason = `Cupom ${coupon.code} (${coupon.storeName}) verificado ao vivo e continua ativo.`;

    if (stillValid) {
      if (
        isCouponTextExpired(`${coupon.title} ${coupon.description} ${coupon.minPurchaseLabel}`)
      ) {
        stillValid = false;
        reason = `Cupom ${coupon.code} (${coupon.storeName}) está com validade encerrada.`;
      }
    }

    if (stillValid) {
      const store = state.stores.find((s) => s.id === coupon.storeId && s.active);
      if (!store) {
        stillValid = false;
        reason = `A loja ${coupon.storeName} não está mais ativa; cupom ${coupon.code} removido.`;
      } else {
        try {
          const nowMs = Date.now();
          const liveCoupons = await fetchLivePromobitCouponsForStore(
            store,
            new Date(nowMs).toISOString(),
            new Date(nowMs + COUPON_REFRESH_INTERVAL_MS).toISOString(),
          );
          if (liveCoupons.length > 0) {
            const foundLive = liveCoupons.some(
              (lc) => lc.code.trim().toUpperCase() === normalizedCode,
            );
            if (!foundLive) {
              stillValid = false;
              reason = `Cupom ${coupon.code} (${coupon.storeName}) não consta mais como ativo na loja e foi marcado como expirado.`;
            }
          }
        } catch {
          // Keep current status on transient network failure unless user reported it invalid
        }
      }
    }

    if (!stillValid || reportInvalid) {
      deadCouponKeys.add(deadKey);
      while (deadCouponKeys.size > 500) {
        const oldest = deadCouponKeys.values().next().value;
        if (oldest === undefined) break;
        deadCouponKeys.delete(oldest);
      }

      state.coupons = state.coupons.filter(
        (c) =>
          !(
            c.id === coupon.id ||
            (c.storeId === coupon.storeId && c.code.trim().toUpperCase() === normalizedCode)
          ),
      );
      const affectedDealsCount = stripExpiredCouponFromActiveDeals(coupon.storeId, normalizedCode);

      saveState(state);
      broadcast('coupons:synced', {coupons: state.coupons, couponMeta: state.couponMeta});
      if (affectedDealsCount > 0) {
        broadcast('announcedDeals:synced', state.announcedDeals);
      }

      const baseMsg = reportInvalid
        ? `Cupom ${coupon.code} (${coupon.storeName}) marcado como expirado/inválido e removido da lista ativa`
        : reason.replace(/\.$/, '');
      const fullDetail =
        affectedDealsCount > 0
          ? `${baseMsg} e de ${affectedDealsCount} ${affectedDealsCount === 1 ? 'oferta ativa' : 'ofertas ativas'}.`
          : `${baseMsg}.`;

      return {
        ok: true,
        valid: false,
        status: 'expired',
        couponId: coupon.id,
        code: coupon.code,
        storeName: coupon.storeName,
        affectedDealsCount,
        detail: fullDetail,
        coupons: state.coupons,
        couponMeta: state.couponMeta,
      };
    }

    const verifiedAt = new Date().toISOString();
    state.coupons[idx] = {
      ...coupon,
      verifiedAt,
    };
    saveState(state);
    broadcast('coupons:synced', {coupons: state.coupons, couponMeta: state.couponMeta});

    return {
      ok: true,
      valid: true,
      status: 'valid',
      couponId: coupon.id,
      code: coupon.code,
      storeName: coupon.storeName,
      affectedDealsCount: 0,
      detail: reason,
      coupons: state.coupons,
      couponMeta: state.couponMeta,
    };
  }

  async function verifyOrCleanDealCoupon(
    dealId: string,
    reportInvalid = false,
  ): Promise<{
    ok: boolean;
    valid: boolean;
    removedCoupon?: string;
    detail: string;
    deals: AnnouncedDeal[];
  }> {
    const state = getState();
    const idx = state.announcedDeals.findIndex((d) => d.id === dealId);
    if (idx === -1) {
      return {
        ok: false,
        valid: false,
        detail: 'Oferta não encontrada ou já expirada.',
        deals: state.announcedDeals,
      };
    }

    const deal = state.announcedDeals[idx];
    const oldCode = deal.couponCode;
    if (!oldCode) {
      return {
        ok: true,
        valid: false,
        detail: 'Esta oferta já está sem cupom.',
        deals: state.announcedDeals,
      };
    }

    const normalizedOldCode = oldCode.trim().toUpperCase();
    let stillValid = true;
    let reason = 'Cupom ainda consta como ativo na origem.';

    const stripCouponFromDeal = (msg: string) => {
      const latest = getState();
      const currentIdx = latest.announcedDeals.findIndex((d) => d.id === dealId);
      if (currentIdx !== -1) {
        latest.announcedDeals[currentIdx] = {
          ...latest.announcedDeals[currentIdx],
          couponCode: undefined,
          couponLabel: undefined,
          couponRule: undefined,
          couponIsPageActivation: undefined,
          lastVerifiedAt: new Date().toISOString(),
        };
      }
      if (!deal.couponIsPageActivation && normalizedOldCode.length >= 3) {
        const wasAttachedStoreCoupon =
          Boolean(deal.couponLabel) &&
          /compat[ií]vel com este produto|v[aá]lido nesta loja/i.test(deal.couponLabel || '');
        if (wasAttachedStoreCoupon && reportInvalid) {
          deadCouponKeys.add(`${deal.storeId}:${normalizedOldCode}`);
          while (deadCouponKeys.size > 500) {
            const oldest = deadCouponKeys.values().next().value;
            if (oldest === undefined) break;
            deadCouponKeys.delete(oldest);
          }
          latest.coupons = latest.coupons.filter(
            (c) =>
              !(c.storeId === deal.storeId && c.code.trim().toUpperCase() === normalizedOldCode),
          );
          broadcast('coupons:synced', {coupons: latest.coupons, couponMeta: latest.couponMeta});
        }
      }
      saveState(latest);
      broadcast('announcedDeals:synced', latest.announcedDeals);
      return {
        ok: true,
        valid: false,
        removedCoupon: oldCode,
        detail: msg,
        deals: latest.announcedDeals,
      };
    };

    if (deal.productId.startsWith('pechinchou-ml-')) {
      const pchId = deal.productId.replace('pechinchou-ml-', '');
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        const resp = await fetch('https://pechinchou.com.br/lojas/mercado-livre', {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          },
          signal: controller.signal,
        }).finally(() => clearTimeout(timer));

        if (resp.ok) {
          const html = await resp.text();
          const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
          if (match) {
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
            const found = rawList.find((x) => String(x.id || '') === pchId);
            if (!found || String(found.status || '').toUpperCase() !== 'ACTIVE') {
              stillValid = false;
              reason = `Cupom ${oldCode} encerrado na origem e removido desta oferta.`;
            } else {
              const liveCoupons = [
                ...(Array.isArray(found.coupons) ? found.coupons : []),
                ...(found.discount_coupon ? [found.discount_coupon] : []),
              ].map((c) =>
                String(c || '')
                  .trim()
                  .toUpperCase()
                  .replace(/[^A-Z0-9_-]/g, ''),
              );
              if (!liveCoupons.includes(normalizedOldCode)) {
                stillValid = false;
                reason = `Cupom ${oldCode} não está mais ativo para este item e foi removido.`;
              }
            }
          }
        }
      } catch {
        // Fall through to reportInvalid handling
      }
    } else if (deal.productId.startsWith('promo-')) {
      const promoId = deal.productId.replace('promo-', '');
      if (/^\d+$/.test(promoId)) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 5000);
          const resp = await fetch(`https://www.promobit.com.br/oferta/${promoId}/`, {
            headers: {
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
            },
            signal: controller.signal,
          }).finally(() => clearTimeout(timer));
          if (resp.ok) {
            const html = await resp.text();
            const match = html.match(
              /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/,
            );
            if (match) {
              const parsed = JSON.parse(match[1]) as {
                props?: {
                  pageProps?: {
                    serverOffer?: {
                      offerStatusName?: string;
                      offerCoupon?: string;
                    };
                  };
                };
              };
              const so = parsed?.props?.pageProps?.serverOffer;
              if (so && String(so.offerStatusName || 'APPROVED').toUpperCase() !== 'APPROVED') {
                stillValid = false;
                reason = `Oferta/cupom ${oldCode} encerrado na loja e removido.`;
              }
            }
          }
        } catch {
          // Fall through to reportInvalid handling
        }
      }
    } else {
      const matchedLive = state.coupons.find(
        (c) => c.storeId === deal.storeId && c.code.trim().toUpperCase() === normalizedOldCode,
      );
      if (
        !matchedLive ||
        !evaluateCouponCompatibilityForProduct(matchedLive, {
          productTitle: deal.productName,
          brand: deal.brand,
          category: deal.category,
          price: deal.announcedPrice,
        }).eligible
      ) {
        stillValid = false;
        reason = `Cupom ${oldCode} não é compatível ou expirou e foi removido desta oferta.`;
      }
    }

    if (!stillValid || reportInvalid) {
      return stripCouponFromDeal(
        stillValid
          ? `Cupom ${oldCode} marcado como esgotado/incompatível e removido desta oferta.`
          : reason,
      );
    }

    return {
      ok: true,
      valid: true,
      detail: reason,
      deals: getState().announcedDeals,
    };
  }

  async function reverifyActiveCouponDeals(): Promise<void> {
    if (isReverifyingDealCoupons) {
      if (
        isReverifyingDealCouponsStartedAtMs > 0 &&
        Date.now() - isReverifyingDealCouponsStartedAtMs > RADAR_LOCK_STUCK_MS
      ) {
        console.warn('[Radar Coupon Verify] Lock antigo detectado (>2min); liberando novo ciclo.');
        isReverifyingDealCoupons = false;
        isReverifyingDealCouponsStartedAtMs = 0;
      } else {
        return;
      }
    }
    const couponDeals = getState().announcedDeals.filter((d) => Boolean(d.couponCode));
    if (couponDeals.length === 0) return;

    const reverifyStartedAt = Date.now();
    isReverifyingDealCoupons = true;
    isReverifyingDealCouponsStartedAtMs = reverifyStartedAt;
    try {
      await runRadarCycleWithTimeout('reverifyActiveCouponDeals', async () => {
        for (const deal of couponDeals.slice(0, 6)) {
          await verifyOrCleanDealCoupon(deal.id, false);
        }
      });
    } catch (err) {
      console.warn('[Radar Coupon Verify] Erro/timeout ao revalidar cupons ativos:', err);
    } finally {
      if (isReverifyingDealCouponsStartedAtMs === reverifyStartedAt) {
        isReverifyingDealCoupons = false;
        isReverifyingDealCouponsStartedAtMs = 0;
      }
    }
  }

  async function runPriceScan(forceDropForProductId?: string): Promise<{
    updatedProducts: MonitoredProduct[];
    newAlerts: AlertNotification[];
  }> {
    if (!forceDropForProductId && isScanningPrice) {
      if (
        isScanningPriceStartedAtMs > 0 &&
        Date.now() - isScanningPriceStartedAtMs > RADAR_LOCK_STUCK_MS
      ) {
        console.warn('[Radar PriceScan] Lock antigo detectado (>2min); liberando novo ciclo.');
        isScanningPrice = false;
        isScanningPriceStartedAtMs = 0;
      } else {
        return {updatedProducts: [], newAlerts: []};
      }
    }

    const scanStartedAt = Date.now();
    if (!forceDropForProductId) {
      isScanningPrice = true;
      isScanningPriceStartedAtMs = scanStartedAt;
    }

    try {
      return await runRadarCycleWithTimeout('runPriceScan', async () => {
        const state = getState();
        const nowIso = new Date().toISOString();
        const activeStoreIds = new Set(state.stores.filter((s) => s.active).map((s) => s.id));
        const updatedProducts: MonitoredProduct[] = [];
        const newAlerts: AlertNotification[] = [];

        const candidateProducts = state.products.filter((p) => p.active);
        if (candidateProducts.length === 0) {
          state.botConfig.lastScanAt = nowIso;
          saveState(state);
          return {updatedProducts, newAlerts};
        }

    const targetIds = new Set<string>();
    if (forceDropForProductId) {
      targetIds.add(forceDropForProductId);
    } else {
      const firstIdx = Math.floor(Math.random() * candidateProducts.length);
      targetIds.add(candidateProducts[firstIdx].id);
      if (candidateProducts.length > 2) {
        const secondIdx = (firstIdx + 2) % candidateProducts.length;
        targetIds.add(candidateProducts[secondIdx].id);
      }
    }

    for (let pIdx = 0; pIdx < state.products.length; pIdx++) {
      const prod = state.products[pIdx];
      if (!prod.active) continue;

      const relevantOffers = prod.offers.filter((o) => activeStoreIds.has(o.storeId));
      if (relevantOffers.length === 0) continue;

      if (!targetIds.has(prod.id)) {
        state.products[pIdx] = {...prod, lastCheckedAt: nowIso};
        continue;
      }

      const offerIdx = Math.floor(Math.random() * prod.offers.length);
      const chosenOffer = prod.offers[offerIdx];
      if (!chosenOffer || !activeStoreIds.has(chosenOffer.storeId)) continue;

      const oldPix = chosenOffer.pixPrice;
      const pctMove = forceDropForProductId
        ? -(0.06 + Math.random() * 0.08)
        : (Math.random() - 0.58) * 0.11;

      const newPix = Math.max(
        Math.round(prod.targetMinPrice * 0.85),
        Math.round(oldPix * (1 + pctMove)),
      );
      const newPrice = Math.round(newPix / 0.95);
      const deltaValue = newPix - oldPix;
      const deltaPercent = oldPix > 0 ? Number(((deltaValue / oldPix) * 100).toFixed(1)) : 0;

      if (deltaValue === 0) {
        state.products[pIdx] = {...prod, lastCheckedAt: nowIso};
        continue;
      }

      const updatedOffer: StoreOffer = {
        ...chosenOffer,
        price: newPrice,
        pixPrice: newPix,
        installments: `${chosenOffer.installments.split(' de ')[0]} de R$ ${(newPrice / 10).toFixed(2).replace('.', ',')}`,
        updatedAt: nowIso,
      };

      const newOffers = [...prod.offers];
      newOffers[offerIdx] = updatedOffer;

      const historyEntry: PricePoint = {
        id: `${prod.id}-pt-${Date.now()}-${Math.floor(Math.random() * 999)}`,
        timestamp: nowIso,
        storeId: updatedOffer.storeId,
        storeName: updatedOffer.storeName,
        price: newPix,
        previousPrice: oldPix,
        deltaValue,
        deltaPercent,
        rawUrl: updatedOffer.rawUrl,
      };

      const nextProd = recomputeProductMetrics({
        ...prod,
        offers: newOffers,
        history: [...prod.history.slice(-45), historyEntry],
        lastCheckedAt: nowIso,
      });

      state.products[pIdx] = nextProd;
      updatedProducts.push(nextProd);

      const discountVsAvg =
        prod.avgPrice > 0
          ? Number((((prod.avgPrice - newPix) / prod.avgPrice) * 100).toFixed(1))
          : 0;
      const inTargetRange = newPix >= prod.targetMinPrice && newPix <= prod.targetMaxPrice;
      const droppedBelowMax = newPix <= prod.targetMaxPrice && deltaValue < 0;
      const meetsDiscount =
        discountVsAvg >= prod.minDiscountPercent || Math.abs(deltaPercent) >= prod.minDiscountPercent;

      if ((inTargetRange || droppedBelowMax) && (meetsDiscount || Boolean(forceDropForProductId))) {
        const store = state.stores.find((s) => s.id === updatedOffer.storeId);
        const affiliateUrl = buildAffiliateUrl(updatedOffer.rawUrl, store);
        const referenceOld = Math.max(oldPix, prod.avgPrice);
        const effectiveDiscount = Math.max(
          1,
          Number((((referenceOld - newPix) / referenceOld) * 100).toFixed(1)),
        );

        const whatsappMessage = formatWhatsAppPromoMessage({
          template: state.botConfig.whatsappTemplate || DEFAULT_WHATSAPP_TEMPLATE,
          productName: prod.name,
          storeName: updatedOffer.storeName,
          oldPrice: referenceOld,
          newPrice: newPix,
          discountPercent: effectiveDiscount,
          affiliateUrl,
          payment: updatedOffer.installments || '',
          groupName: state.botConfig.whatsappGroupName,
        });

        const channels: AlertNotification['channels'] = ['dashboard'];
        if (prod.notifyWhatsApp) channels.push('whatsapp');
        if (prod.notifyPush && state.botConfig.pushEnabled) channels.push('push');

        const alert: AlertNotification = {
          id: `alert-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
          productId: prod.id,
          productName: prod.name,
          storeId: updatedOffer.storeId,
          storeName: updatedOffer.storeName,
          oldPrice: referenceOld,
          newPrice: newPix,
          discountPercent: effectiveDiscount,
          targetMaxPrice: prod.targetMaxPrice,
          rawUrl: updatedOffer.rawUrl,
          affiliateUrl,
          channels,
          whatsappStatus: state.botConfig.autoDispatchWhatsApp ? 'dispatched' : 'manual_ready',
          whatsappMessage,
          createdAt: nowIso,
          read: false,
          purchased: false,
          savedAmount: 0,
        };

        const shouldSendEmail =
          Boolean(state.botConfig.emailAlertsEnabled) &&
          Boolean(state.botConfig.emailRecipient?.trim()) &&
          (state.botConfig.emailOnlyTargetPrice === false || newPix <= prod.targetMaxPrice);

        if (shouldSendEmail) {
          channels.push('email');
        }

        if (prod.notifyWhatsApp && state.botConfig.whatsappWebhookUrl.trim()) {
          const sent = await dispatchOptionalWebhook(state.botConfig.whatsappWebhookUrl, alert);
          if (sent) {
            alert.whatsappStatus = 'webhook_sent';
          }
        }

        if (shouldSendEmail) {
          const emailResult = await dispatchTargetPriceEmailAlert(alert);
          alert.emailStatus = emailResult.ok ? 'sent' : 'queued';
        }

        state.alerts = [alert, ...state.alerts].slice(0, 60);
        const currentMonth = state.monthlySavings[state.monthlySavings.length - 1];
        if (currentMonth) {
          currentMonth.alertsTriggered += 1;
        }
        newAlerts.push(alert);
      }
    }

    state.botConfig.lastScanAt = nowIso;
    pruneExpiredAndInvalidDeals(false);
    saveState(state);

    if (updatedProducts.length === 1) {
      broadcast('price:updated', updatedProducts[0]);
    } else if (updatedProducts.length > 1) {
      broadcast('products:synced', state.products);
    }
    for (const alert of newAlerts) {
      broadcast('alert:triggered', alert);
    }
    broadcast('announcedDeals:synced', state.announcedDeals);
    broadcast('bot:updated', state.botConfig);

        return {updatedProducts, newAlerts};
      });
    } catch (err) {
      console.warn('[Radar PriceScan] Erro/timeout na varredura de preços:', err);
      return {updatedProducts: [], newAlerts: []};
    } finally {
      if (!forceDropForProductId && isScanningPriceStartedAtMs === scanStartedAt) {
        isScanningPrice = false;
        isScanningPriceStartedAtMs = 0;
      }
    }
  }

  function refreshAffiliateLinksForStore(store: StoreConfig) {
    const state = getState();
    state.alerts = state.alerts.map((alert) => {
      if (alert.storeId !== store.id) return alert;
      const affiliateUrl = buildAffiliateUrl(alert.rawUrl, store);
      const whatsappMessage = formatWhatsAppPromoMessage({
        template: state.botConfig.whatsappTemplate || DEFAULT_WHATSAPP_TEMPLATE,
        productName: alert.productName,
        storeName: store.name,
        oldPrice: alert.oldPrice,
        newPrice: alert.newPrice,
        discountPercent: alert.discountPercent,
        affiliateUrl,
        payment: store.installmentsInfo || '',
        groupName: state.botConfig.whatsappGroupName,
      });
      return {
        ...alert,
        storeName: store.name,
        affiliateUrl,
        whatsappMessage,
      };
    });

    state.announcedDeals = state.announcedDeals.map((deal) => {
      if (deal.storeId !== store.id) return deal;
      return {
        ...deal,
        storeName: store.name,
        affiliateUrl: buildAffiliateUrl(deal.rawUrl, store),
      };
    });

    if (Array.isArray(state.groupForwardLog) && state.groupForwardLog.length > 0) {
      const dealById = new Map(state.announcedDeals.map((d) => [d.id, d]));
      const groupName = (state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027').trim();
      state.groupForwardLog = state.groupForwardLog.map((entry) => {
        const matchedDeal = dealById.get(entry.dealId);
        if (!matchedDeal || matchedDeal.storeId !== store.id) return entry;
        return {
          ...entry,
          affiliateUrl: matchedDeal.affiliateUrl,
          message: buildGroupDealMessage(matchedDeal, groupName, state.botConfig),
        };
      });
    }
  }

  return {
    resolveVerifiedImageForDeal,
    verifyAndHealActiveDealsAndImages,
    pruneExpiredAndInvalidDeals,
    ensureDirectProductUrlsForDeals,
    repairSearchUrlAnnouncedDeals,
    manualSearchAndAnnounceDeals,
    publishScheduledDealBatch,
    collectCouponsForStoreProduct,
    searchProductAcrossConfiguredStores,
    refreshStoreCoupons,
    verifyOrInvalidateStoreCoupon,
    verifyOrCleanDealCoupon,
    reverifyActiveCouponDeals,
    runPriceScan,
    refreshAffiliateLinksForStore,
    markInitialDealUrlRepairComplete: () => {
      hasCompletedInitialDealUrlRepair = true;
    },
    getSchedulerStatus: () => ({
      isPublishingScheduledDeals,
      isPublishingScheduledDealsStartedAtMs,
      isRefreshingCoupons,
      isRefreshingCouponsStartedAtMs,
      isReverifyingDealCoupons,
      isReverifyingDealCouponsStartedAtMs,
      isVerifyingActiveDeals,
      isVerifyingActiveDealsStartedAtMs,
      isScanningPrice,
      isScanningPriceStartedAtMs,
    }),
  };
}

export type RadarDealsEngine = ReturnType<typeof createRadarDealsEngine>;
