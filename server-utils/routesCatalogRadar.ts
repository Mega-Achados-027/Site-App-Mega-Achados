import crypto from 'crypto';
import type express from 'express';
import type {
  AlertNotification,
  AppStateSnapshot,
  CustomerLinkCompareResult,
  CustomerPriceWatch,
  LinkCompareStoreOffer,
  StoreConfig,
  StoreOffer,
} from '../src/types.ts';
import {
  formatWhatsAppPromoMessage,
  resolveSafeWhatsAppTemplate,
} from '../src/utils/affiliate.ts';
import {normalizePhoneE164} from '../src/utils/phone.ts';
import {
  evaluateExactProductMatch,
  evaluateSearchQueryMatch,
  extractProductIdentity,
} from '../src/utils/productMatcher.ts';
import {
  buildStoreHistoricalSeries,
  extractProductMetadataFromAnyUrl,
  normalizeProductSnapshotKey,
  saveCustomerWatchesDb,
  type CustomerWatchesDatabase,
} from './customerLinkCompare.ts';
import {parseSafePublicWebhookUrl} from './emailWebhookAlerts.ts';
import {
  clearMlSession,
  ensureMlHydratedFromRedis,
  exportMlSessionBundle,
  generateMlAffiliateLinkWithSession,
  getMlSessionStatus,
  importMlSessionBundle,
  isMlSessionConnected,
  isOfficialMlShortUrl,
  parseMlSessionInput,
  saveMlCacheToRedisNow,
  saveMlSession,
  saveMlSessionToRedisNow,
} from './mlLinkBuilder.ts';
import type {RadarDealsEngine} from './radarDealsEngine.ts';
import {
  buildAffiliateUrl,
  buildCouponMeta,
  generateProductHistory,
  recomputeProductMetrics,
  syncDealsIntoRadarProducts,
} from './radarStateUtils.ts';
import {buildValidStoreSearchUrl, matchConfiguredStore} from './storeCatalogData.ts';
import {
  getJsonCacheFromRedis,
  saveStoresConfigToRedis,
  setJsonCacheInRedis,
} from './redisConfigStore.ts';
import {canonicalizeDirectStoreProductUrl} from './storeScrapers.ts';
import {
  canAutoHealWhatsappDirect,
  ensureWhatsappDirectConnected,
  isWhatsappDirectConnected,
  sendWhatsappDirectToGroup,
  sendWhatsappDirectToPhone,
} from './whatsappDirect.ts';
import type {WhatsappDispatchEngine} from './whatsappDispatchEngine.ts';

export interface CatalogRadarRoutesContext {
  getState: () => AppStateSnapshot;
  saveState: (nextState: AppStateSnapshot) => void;
  broadcast: (type: string, payload: unknown) => void;
  getPublicStatePayload: (options?: {dealsLimit?: number; dealsPage?: number}) => AppStateSnapshot;
  customerWatchesDb: CustomerWatchesDatabase;
  radarEngine: RadarDealsEngine;
  whatsappEngine: WhatsappDispatchEngine;
  verifyAdminRequest: (req: express.Request) => Promise<boolean>;
  verifyAuthenticatedCustomer: (
    req: express.Request,
  ) => Promise<{uid: string; displayName: string; email?: string; isAdmin: boolean} | null>;
  dispatchOptionalWebhook: (webhookUrl: string, alert: AlertNotification) => Promise<boolean>;
  dispatchTargetPriceEmailAlert: (
    alert: AlertNotification,
    opts?: {recipientOverride?: string; webhookOverride?: string},
  ) => Promise<{ok: boolean; detail: string}>;
}

const AFFILIATE_EXPAND_ALLOWED_HOSTS = new Set([
  'meli.la',
  'mercadolivre.com',
  'www.mercadolivre.com',
  'mercadolivre.com.br',
  'www.mercadolivre.com.br',
  'produto.mercadolivre.com.br',
  'mercadolibre.com.br',
  'www.mercadolibre.com.br',
  'amzn.to',
  'www.amzn.to',
  'a.co',
  'www.a.co',
  'amzn.eu',
  'amzn.asia',
  'amazon.com.br',
  'www.amazon.com.br',
  'm.amazon.com.br',
  'smile.amazon.com.br',
  'amazon.com',
  'www.amazon.com',
  'shp.ee',
  's.shopee.com.br',
  'shopee.com.br',
  'www.shopee.com.br',
  'divulgador.magalu.com',
  'magalu.lu',
  'magazineluiza.com.br',
  'www.magazineluiza.com.br',
  'magazinevoce.com.br',
  'www.magazinevoce.com.br',
  'awin1.com',
  'www.awin1.com',
]);

function buildWeakEtag(payloadJson: string): string {
  const hash = crypto.createHash('sha1').update(payloadJson).digest('hex').slice(0, 16);
  return `W/"${hash}"`;
}

export function registerCatalogRadarRoutes(app: express.Express, ctx: CatalogRadarRoutesContext) {
  const {
    getState,
    saveState,
    broadcast,
    getPublicStatePayload,
    customerWatchesDb,
    radarEngine,
    whatsappEngine,
    verifyAdminRequest,
    verifyAuthenticatedCustomer,
    dispatchOptionalWebhook,
    dispatchTargetPriceEmailAlert,
  } = ctx;

  // --- Image Proxy Disabled (all images load directly from store CDNs, 0 bytes proxied by Render) ---

  app.get('/api/image-proxy', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.status(410).type('text/plain').send('Image proxy disabled; load store image URL directly.');
  });

  // --- State, Paginated Deals & Meta (with in-memory + Upstash Redis TTL cache & ETag/304) ---

  const STATE_CACHE_TTL_MS = 30_000;
  const stateResponseCache = new Map<
    string,
    {fingerprint: string; expiresAt: number; json: string; etag: string}
  >();

  const DEALS_CACHE_TTL_MS = 30_000;
  const DEALS_REDIS_TTL_SEC = 60;
  const dealsPageMemoryCache = new Map<
    string,
    {fingerprint: string; expiresAt: number; json: string; etag: string}
  >();

  function getDealsStateFingerprint(): string {
    const st = getState();
    const firstDealId = st.announcedDeals[0]?.id || '';
    return [
      st.announcedDeals.length,
      firstDealId,
      st.products.length,
      st.coupons.length,
      st.dealFeedMeta?.lastPublishedAt || '',
      st.dealFeedMeta?.lastScanCompletedAt || '',
      st.botConfig.enabled ? '1' : '0',
    ].join('|');
  }

  app.get('/api/state', (req, res) => {
    radarEngine.pruneExpiredAndInvalidDeals(false);
    const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
    const rawPage = typeof req.query.page === 'string' ? Number(req.query.page) : undefined;
    const limit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(50, Math.round(rawLimit)))
        : 30;
    const page =
      typeof rawPage === 'number' && Number.isFinite(rawPage)
        ? Math.max(1, Math.round(rawPage))
        : 1;

    const cacheKey = `${page}:${limit}`;
    const fingerprint = getDealsStateFingerprint();
    const now = Date.now();
    let cached = stateResponseCache.get(cacheKey);
    if (!cached || cached.fingerprint !== fingerprint || cached.expiresAt <= now) {
      const payload = getPublicStatePayload({dealsLimit: limit, dealsPage: page});
      const json = JSON.stringify(payload);
      const etag = buildWeakEtag(json);
      cached = {fingerprint, expiresAt: now + STATE_CACHE_TTL_MS, json, etag};
      if (stateResponseCache.size > 24) stateResponseCache.clear();
      stateResponseCache.set(cacheKey, cached);
    }

    res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=120');
    res.setHeader('ETag', cached.etag);
    if (req.headers['if-none-match'] === cached.etag) {
      res.status(304).end();
      return;
    }
    res.type('application/json').send(cached.json);
  });

  app.get('/api/deals', async (req, res) => {
    radarEngine.pruneExpiredAndInvalidDeals(false);
    const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 30;
    const rawPage = typeof req.query.page === 'string' ? Number(req.query.page) : 1;
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.round(rawLimit))) : 30;
    const page = Number.isFinite(rawPage) ? Math.max(1, Math.round(rawPage)) : 1;
    const storeFilter =
      typeof req.query.store === 'string' ? req.query.store.trim().toLowerCase().slice(0, 60) : '';
    const categoryFilter =
      typeof req.query.category === 'string'
        ? req.query.category.trim().toLowerCase().slice(0, 60)
        : '';

    const cacheKey = `p=${page}|l=${limit}|s=${storeFilter}|c=${categoryFilter}`;
    const fingerprint = getDealsStateFingerprint();
    const now = Date.now();

    let cached = dealsPageMemoryCache.get(cacheKey);
    if (!cached || cached.fingerprint !== fingerprint || cached.expiresAt <= now) {
      const redisCacheKey = `api:deals:v1:${crypto.createHash('sha1').update(`${cacheKey}|${fingerprint}`).digest('hex').slice(0, 16)}`;
      const fromRedis = await getJsonCacheFromRedis<{json: string; etag: string}>(redisCacheKey);
      if (fromRedis?.json && fromRedis?.etag) {
        cached = {
          fingerprint,
          expiresAt: now + DEALS_CACHE_TTL_MS,
          json: fromRedis.json,
          etag: fromRedis.etag,
        };
      } else {
        const state = getState();
        let filtered = state.announcedDeals;
        if (storeFilter) {
          filtered = filtered.filter(
            (d) =>
              d.storeId.toLowerCase() === storeFilter ||
              d.storeName.toLowerCase().includes(storeFilter),
          );
        }
        if (categoryFilter) {
          filtered = filtered.filter((d) => d.category.toLowerCase().includes(categoryFilter));
        }
        const total = filtered.length;
        const offset = (page - 1) * limit;
        const items = filtered.slice(offset, offset + limit).map((d) => ({
          ...d,
          imageUrl:
            typeof d.imageUrl === 'string' && /^https?:\/\//i.test(d.imageUrl) ? d.imageUrl : '',
        }));
        const totalPages = Math.max(1, Math.ceil(total / limit));
        const json = JSON.stringify({
          ok: true,
          page,
          limit,
          total,
          totalPages,
          hasMore: offset + items.length < total,
          deals: items,
        });
        const etag = buildWeakEtag(json);
        cached = {fingerprint, expiresAt: now + DEALS_CACHE_TTL_MS, json, etag};
        void setJsonCacheInRedis(redisCacheKey, {json, etag}, DEALS_REDIS_TTL_SEC);
      }
      if (dealsPageMemoryCache.size > 48) dealsPageMemoryCache.clear();
      dealsPageMemoryCache.set(cacheKey, cached);
    }

    res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=120');
    res.setHeader('ETag', cached.etag);
    if (req.headers['if-none-match'] === cached.etag) {
      res.status(304).end();
      return;
    }
    res.type('application/json').send(cached.json);
  });

  app.post('/api/scan', async (req, res) => {
    const productId = typeof req.body?.productId === 'string' ? req.body.productId : undefined;
    const isManual = req.body?.manual !== false;
    let announcedCount = 0;
    if (isManual) {
      const manualResult = await radarEngine.manualSearchAndAnnounceDeals({productId});
      announcedCount = manualResult.announcedNow;
    }
    const result = await radarEngine.runPriceScan(productId);
    const state = getState();
    res.json({
      ok: true,
      updatedCount: result.updatedProducts.length,
      newAlertsCount: result.newAlerts.length,
      newAlerts: result.newAlerts,
      announcedCount,
      announcedDeals: state.announcedDeals,
      products: state.products,
      lastScanAt: state.botConfig.lastScanAt,
    });
  });

  app.post('/api/radar/refresh', async (req, res) => {
    const body = req.body || {};
    const query = typeof body.query === 'string' ? body.query.trim().slice(0, 120) : undefined;
    const category =
      typeof body.category === 'string' && body.category.trim() !== 'all'
        ? body.category.trim().slice(0, 60)
        : undefined;

    try {
      const state = getState();
      const beforeIds = new Set(state.products.map((p) => p.id));
      const manualResult = await radarEngine.manualSearchAndAnnounceDeals({query, category});
      const synced = syncDealsIntoRadarProducts(state.products, state.announcedDeals, state.stores);
      state.products = synced.products;
      state.botConfig.lastScanAt = new Date().toISOString();
      saveState(state);
      broadcast('products:synced', state.products);
      broadcast('bot:updated', state.botConfig);

      const addedCount = state.products.filter((p) => !beforeIds.has(p.id)).length;
      res.json({
        ok: true,
        addedCount,
        announcedNow: manualResult.announcedNow,
        totalCount: state.products.length,
        products: state.products,
        lastScanAt: state.botConfig.lastScanAt,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error:
          err instanceof Error
            ? `Não foi possível atualizar os itens do Radar agora: ${err.message}`
            : 'Não foi possível atualizar os itens do Radar agora.',
      });
    }
  });

  const verifyCronSecretToken = (req: express.Request): {ok: boolean; status: number; error?: string} => {
    const expectedRaw = String(process.env.CRON_SECRET || '').trim();
    if (!expectedRaw) {
      return {
        ok: false,
        status: 503,
        error: 'CRON_SECRET não configurado nas variáveis de ambiente do servidor.',
      };
    }
    const querySecret = typeof req.query?.secret === 'string' ? req.query.secret.trim() : '';
    const headerSecret =
      typeof req.headers['x-cron-secret'] === 'string'
        ? req.headers['x-cron-secret'].trim()
        : '';
    const authHeader =
      typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    const bearerSecret = /^Bearer\s+(.+)$/i.test(authHeader)
      ? authHeader.replace(/^Bearer\s+/i, '').trim()
      : '';
    const provided = querySecret || headerSecret || bearerSecret;
    if (!provided) {
      return {ok: false, status: 401, error: 'Token de cron ausente ou inválido.'};
    }
    const expectedHash = crypto.createHash('sha256').update(expectedRaw, 'utf8').digest();
    const providedHash = crypto.createHash('sha256').update(provided, 'utf8').digest();
    if (!crypto.timingSafeEqual(expectedHash, providedHash)) {
      return {ok: false, status: 401, error: 'Token de cron inválido.'};
    }
    return {ok: true, status: 200};
  };

  const handleCronScanRequest = async (req: express.Request, res: express.Response) => {
    const auth = verifyCronSecretToken(req);
    if (!auth.ok) {
      res.status(auth.status).json({ok: false, error: auth.error});
      return;
    }
    try {
      const result = await radarEngine.publishScheduledDealBatch({trigger: 'cron', force: true});
      const latestState = getState();
      res.json({
        ok: result.ok,
        skipped: Boolean(result.skipped),
        reason: result.reason || null,
        announcedNow: result.announcedNow,
        dealsCount: latestState.announcedDeals.length,
        lastPublishedAt: latestState.dealFeedMeta?.lastPublishedAt || null,
        lastScanCompletedAt: latestState.dealFeedMeta?.lastScanCompletedAt || null,
        cycleReport: result.report || latestState.dealFeedMeta?.lastCycleReport || null,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Erro interno ao executar ciclo de busca.',
      });
    }
  };

  app.get('/api/cron/scan', (req, res) => {
    void handleCronScanRequest(req, res);
  });

  app.post('/api/cron/scan', (req, res) => {
    void handleCronScanRequest(req, res);
  });

  app.get('/api/deals/meta', (req, res) => {
    const state = getState();
    const meta = state.dealFeedMeta;
    const json = JSON.stringify({
      ok: true,
      dealsCount: state.announcedDeals.length,
      lastPublishedAt: meta?.lastPublishedAt || null,
      lastScanCompletedAt: meta?.lastScanCompletedAt || null,
      nextPublishAt: meta?.nextPublishAt || null,
      isPublishing: Boolean(meta?.isPublishing),
      scanStartedAt: meta?.scanStartedAt || null,
      lastScanTrigger: meta?.lastScanTrigger || null,
      lastCycleReport: meta?.lastCycleReport || null,
      recentCycleReports: Array.isArray(meta?.recentCycleReports)
        ? meta.recentCycleReports.slice(0, 3)
        : [],
    });
    const etag = buildWeakEtag(json);
    res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=60');
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match'] === etag) {
      res.status(304).end();
      return;
    }
    res.type('application/json').send(json);
  });

  app.post('/api/deals/manual-search', async (req, res) => {
    const body = req.body || {};
    const query = typeof body.query === 'string' ? body.query : undefined;
    const category = typeof body.category === 'string' ? body.category : undefined;
    const productId = typeof body.productId === 'string' ? body.productId : undefined;

    if (productId) {
      await radarEngine.runPriceScan(productId);
    }

    const result = await radarEngine.manualSearchAndAnnounceDeals({query, category, productId});
    res.json({
      ok: true,
      announcedNow: result.announcedNow,
      checkedCount: result.checkedCount,
      deals: result.deals,
      ttlHours: 3,
    });
  });

  app.post('/api/products/live-search', async (req, res) => {
    const rawQuery = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
    if (rawQuery.length < 2) {
      res.status(400).json({error: 'Digite pelo menos 2 caracteres para pesquisar o produto.'});
      return;
    }
    try {
      const result = await radarEngine.searchProductAcrossConfiguredStores(rawQuery);
      res.json(result);
    } catch (err) {
      console.warn('Live cross-store product search error:', err);
      res.status(502).json({
        error: 'Não foi possível consultar os preços nas lojas agora. Tente novamente.',
      });
    }
  });

  app.delete('/api/deals/:id', (req, res) => {
    const state = getState();
    const before = state.announcedDeals.length;
    state.announcedDeals = state.announcedDeals.filter((d) => d.id !== req.params.id);
    if (state.announcedDeals.length === before) {
      res.status(404).json({error: 'Oferta anunciada não encontrada.'});
      return;
    }
    saveState(state);
    broadcast('announcedDeals:synced', state.announcedDeals);
    res.json({ok: true, id: req.params.id});
  });

  app.post('/api/deals/:id/verify-coupon', async (req, res) => {
    const reportInvalid = req.body?.reportInvalid === true;
    const result = await radarEngine.verifyOrCleanDealCoupon(req.params.id, reportInvalid);
    if (!result.ok) {
      res.status(404).json({ok: false, error: result.detail});
      return;
    }
    res.json(result);
  });

  app.post('/api/coupons/refresh', async (_req, res) => {
    const result = await radarEngine.refreshStoreCoupons();
    res.json({
      ok: true,
      coupons: result.coupons,
      couponMeta: result.couponMeta,
      removedExpired: result.removedExpired,
      affectedDealsCount: result.affectedDealsCount,
    });
  });

  app.post('/api/coupons/:id/verify', async (req, res) => {
    const couponId = String(req.params.id || '').trim();
    if (!couponId || couponId.length > 160) {
      res.status(400).json({ok: false, error: 'Identificador de cupom inválido.'});
      return;
    }
    const reportInvalid = req.body?.reportInvalid === true;
    const result = await radarEngine.verifyOrInvalidateStoreCoupon(couponId, reportInvalid);
    res.json(result);
  });

  // --- Monitored Products CRUD ---

  app.post('/api/products', (req, res) => {
    const state = getState();
    const body = req.body || {};
    const name = String(body.name || '').trim();
    if (!name) {
      res.status(400).json({error: 'Informe o nome do produto.'});
      return;
    }

    const targetMaxPrice = Math.max(10, Number(body.targetMaxPrice) || 1500);
    const targetMinPrice = Math.max(
      1,
      Math.min(
        targetMaxPrice - 1,
        Number(body.targetMinPrice) || Math.round(targetMaxPrice * 0.72),
      ),
    );
    const basePrice = Math.max(
      targetMaxPrice,
      Number(body.basePrice) || Math.round(targetMaxPrice * 1.12),
    );
    const minDiscountPercent = Math.max(1, Number(body.minDiscountPercent) || 10);
    const category = String(body.category || 'Eletrônicos').trim();
    const brand = String(body.brand || name.split(' ')[0] || 'Geral').trim();

    const activeStoreIds = state.stores.filter((s) => s.active).map((s) => s.id);
    const trackedStoreIds =
      Array.isArray(body.trackedStoreIds) && body.trackedStoreIds.length > 0
        ? body.trackedStoreIds.map(String)
        : activeStoreIds;

    const id = `prod-${Date.now()}-${Math.floor(Math.random() * 999)}`;
    const slug = name
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');

    const {history, offers} = generateProductHistory(
      id,
      basePrice,
      state.stores,
      trackedStoreIds,
      slug || id,
    );
    const created = recomputeProductMetrics({
      id,
      name,
      category,
      brand,
      sku: `SKU-${Math.floor(10000 + Math.random() * 89999)}`,
      imageUrl: typeof body.imageUrl === 'string' ? body.imageUrl : '',
      targetMinPrice,
      targetMaxPrice,
      minDiscountPercent,
      notifyWhatsApp: body.notifyWhatsApp !== false,
      notifyPush: body.notifyPush !== false,
      active: true,
      trackedStoreIds,
      offers,
      history,
      lastCheckedAt: new Date().toISOString(),
      bestPrice: basePrice,
      bestStoreId: trackedStoreIds[0] || 'amazon',
      avgPrice: basePrice,
      allTimeLow: basePrice,
      allTimeHigh: basePrice,
    });

    state.products = [created, ...state.products];
    saveState(state);
    broadcast('product:created', created);
    res.status(201).json(created);
  });

  app.patch('/api/products/:id', (req, res) => {
    const state = getState();
    const idx = state.products.findIndex((p) => p.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({error: 'Produto não encontrado.'});
      return;
    }

    const current = state.products[idx];
    const body = req.body || {};

    const updatedTrackedIds: string[] = Array.isArray(body.trackedStoreIds)
      ? body.trackedStoreIds.map(String)
      : current.trackedStoreIds;

    const updatedOffers = [...current.offers];
    for (const storeId of updatedTrackedIds) {
      if (!updatedOffers.some((o) => o.storeId === storeId)) {
        const store = state.stores.find((s) => s.id === storeId);
        if (store) {
          const price = Math.round(current.avgPrice * (0.97 + Math.random() * 0.08));
          const pixPrice = Math.round(price * 0.95);
          updatedOffers.push({
            storeId: store.id,
            storeName: store.name,
            price,
            pixPrice,
            installments: `${store.installmentsInfo} de R$ ${(price / 10).toFixed(2).replace('.', ',')}`,
            shipping: store.defaultShipping,
            shippingCost: store.defaultShipping.toLowerCase().includes('grátis') ? 0 : 19.9,
            inStock: true,
            rawUrl: buildValidStoreSearchUrl(store, current.name),
            updatedAt: new Date().toISOString(),
          });
        }
      }
    }

    const updated = recomputeProductMetrics({
      ...current,
      name: typeof body.name === 'string' ? body.name.trim() || current.name : current.name,
      targetMinPrice:
        body.targetMinPrice !== undefined
          ? Math.max(1, Number(body.targetMinPrice))
          : current.targetMinPrice,
      targetMaxPrice:
        body.targetMaxPrice !== undefined
          ? Math.max(10, Number(body.targetMaxPrice))
          : current.targetMaxPrice,
      minDiscountPercent:
        body.minDiscountPercent !== undefined
          ? Math.max(1, Number(body.minDiscountPercent))
          : current.minDiscountPercent,
      notifyWhatsApp:
        typeof body.notifyWhatsApp === 'boolean' ? body.notifyWhatsApp : current.notifyWhatsApp,
      notifyPush: typeof body.notifyPush === 'boolean' ? body.notifyPush : current.notifyPush,
      active: typeof body.active === 'boolean' ? body.active : current.active,
      trackedStoreIds: updatedTrackedIds,
      offers: updatedOffers.filter((o) => updatedTrackedIds.includes(o.storeId)),
    });

    state.products[idx] = updated;
    radarEngine.pruneExpiredAndInvalidDeals(true);
    saveState(state);
    broadcast('product:updated', updated);
    res.json(updated);
  });

  app.delete('/api/products/:id', (req, res) => {
    const state = getState();
    const exists = state.products.some((p) => p.id === req.params.id);
    if (!exists) {
      res.status(404).json({error: 'Produto não encontrado.'});
      return;
    }
    state.products = state.products.filter((p) => p.id !== req.params.id);
    radarEngine.pruneExpiredAndInvalidDeals(true);
    saveState(state);
    broadcast('product:deleted', {id: req.params.id});
    res.json({ok: true, id: req.params.id});
  });

  // --- Configurable & Expandable Stores + Affiliate Links ---

  app.post('/api/stores', async (req, res) => {
    const state = getState();
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const domain = String(body.domain || '')
      .trim()
      .replace(/^https?:\/\//i, '')
      .replace(/^www\./i, '')
      .split('/')[0];

    if (!name || !domain) {
      res.status(400).json({error: 'Informe o nome e o domínio da loja.'});
      return;
    }

    const baseId = name
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '');
    const id = `${baseId || 'loja'}-${Date.now().toString().slice(-4)}`;

    const newStore: StoreConfig = {
      id,
      name,
      domain,
      active: true,
      accentHex: typeof body.accentHex === 'string' && body.accentHex ? body.accentHex : '#059669',
      affiliateMode:
        body.affiliateMode === 'path_prefix' || body.affiliateMode === 'template'
          ? body.affiliateMode
          : 'query',
      affiliateParam: String(body.affiliateParam || 'ref').trim() || 'ref',
      affiliateTag: String(body.affiliateTag || '').trim(),
      affiliateTemplate: String(body.affiliateTemplate || '{raw_url}?ref={id}').trim(),
      defaultShipping: String(body.defaultShipping || 'Frete padrão R$ 19,90').trim(),
      installmentsInfo: String(body.installmentsInfo || '10x sem juros').trim(),
      isFavorite: Boolean(body.isFavorite),
      isCustom: true,
    };

    state.stores = [...state.stores, newStore];

    const nowIso = new Date().toISOString();
    state.products = state.products.map((prod) => {
      const price = Math.round(prod.avgPrice * (0.95 + Math.random() * 0.1));
      const pixPrice = Math.round(price * 0.95);
      const newOffer: StoreOffer = {
        storeId: newStore.id,
        storeName: newStore.name,
        price,
        pixPrice,
        installments: `${newStore.installmentsInfo} de R$ ${(price / 10).toFixed(2).replace('.', ',')}`,
        shipping: newStore.defaultShipping,
        shippingCost: newStore.defaultShipping.toLowerCase().includes('grátis') ? 0 : 19.9,
        inStock: true,
        rawUrl: buildValidStoreSearchUrl(newStore, prod.name),
        updatedAt: nowIso,
      };
      return recomputeProductMetrics({
        ...prod,
        trackedStoreIds: [...prod.trackedStoreIds, newStore.id],
        offers: [...prod.offers, newOffer],
      });
    });

    const activeStoreIds = new Set(state.stores.filter((s) => s.active).map((s) => s.id));
    state.coupons = state.coupons.filter((c) => activeStoreIds.has(c.storeId));
    state.couponMeta = buildCouponMeta(state.stores, Date.now());
    saveState(state);
    await saveStoresConfigToRedis(state.stores).catch(() => false);
    broadcast('store:created', newStore);
    broadcast('coupons:synced', {coupons: state.coupons, couponMeta: state.couponMeta});
    broadcast('state:synced', getPublicStatePayload());
    void radarEngine.refreshStoreCoupons();
    res.status(201).json(newStore);
  });

  app.patch('/api/stores/:id', async (req, res) => {
    const state = getState();
    const idx = state.stores.findIndex((s) => s.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({error: 'Loja não encontrada.'});
      return;
    }

    const current = state.stores[idx];
    const body = req.body || {};

    let normalizedTag =
      typeof body.affiliateTag === 'string' ? body.affiliateTag.trim() : current.affiliateTag;
    if (current.id === 'amazon' || current.domain.toLowerCase().includes('amazon.')) {
      if (/^https?:\/\//i.test(normalizedTag)) {
        try {
          const parsedTagUrl = new URL(normalizedTag);
          normalizedTag =
            parsedTagUrl.searchParams.get('tag') ||
            parsedTagUrl.searchParams.get('ascsubtag') ||
            normalizedTag;
        } catch {
          // Keep original
        }
      } else if (normalizedTag.includes('=')) {
        const sp = new URLSearchParams(normalizedTag.replace(/^\?/, ''));
        normalizedTag = sp.get('tag') || normalizedTag;
      }
      normalizedTag = normalizedTag.trim();
    }

    const updated: StoreConfig = {
      ...current,
      name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : current.name,
      domain:
        typeof body.domain === 'string' && body.domain.trim()
          ? body.domain.trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').split('/')[0]
          : current.domain,
      active: typeof body.active === 'boolean' ? body.active : current.active,
      affiliateMode:
        body.affiliateMode === 'query' ||
        body.affiliateMode === 'path_prefix' ||
        body.affiliateMode === 'template'
          ? body.affiliateMode
          : current.affiliateMode,
      affiliateParam:
        typeof body.affiliateParam === 'string'
          ? body.affiliateParam.trim()
          : current.affiliateParam,
      affiliateTag: normalizedTag,
      affiliateTemplate:
        typeof body.affiliateTemplate === 'string'
          ? body.affiliateTemplate.trim()
          : current.affiliateTemplate,
      defaultShipping:
        typeof body.defaultShipping === 'string'
          ? body.defaultShipping.trim()
          : current.defaultShipping,
      installmentsInfo:
        typeof body.installmentsInfo === 'string'
          ? body.installmentsInfo.trim()
          : current.installmentsInfo,
      isFavorite:
        typeof body.isFavorite === 'boolean' ? body.isFavorite : Boolean(current.isFavorite),
    };

    state.stores[idx] = updated;
    radarEngine.refreshAffiliateLinksForStore(updated);
    radarEngine.pruneExpiredAndInvalidDeals(true);
    const activeStoreIds = new Set(state.stores.filter((s) => s.active).map((s) => s.id));
    state.coupons = state.coupons.filter((c) => activeStoreIds.has(c.storeId));
    state.couponMeta = buildCouponMeta(state.stores, Date.now());
    saveState(state);
    await saveStoresConfigToRedis(state.stores).catch(() => false);
    broadcast('store:updated', updated);
    broadcast('alerts:synced', state.alerts);
    broadcast('coupons:synced', {coupons: state.coupons, couponMeta: state.couponMeta});
    broadcast('state:synced', getPublicStatePayload());
    void radarEngine.refreshStoreCoupons();
    res.json(updated);
  });

  app.post('/api/affiliate/expand-url', async (req, res) => {
    const raw = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    if (!raw || raw.length > 2048) {
      res.status(400).json({error: 'URL inválida.'});
      return;
    }

    const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    let currentUrl: URL;
    try {
      currentUrl = new URL(normalized);
    } catch {
      res.status(400).json({error: 'Formato de URL inválido.'});
      return;
    }

    const isAllowedExpandUrl = (u: URL): boolean => {
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
      if (u.username || u.password) return false;
      if (u.port && u.port !== '80' && u.port !== '443') return false;
      const host = u.hostname.toLowerCase();
      return AFFILIATE_EXPAND_ALLOWED_HOSTS.has(host);
    };

    if (!isAllowedExpandUrl(currentUrl)) {
      res.status(400).json({error: 'Domínio não suportado para expansão automática.'});
      return;
    }

    try {
      let resolved = currentUrl.toString();
      const amazonShortHosts = new Set(['amzn.to', 'a.co', 'amzn.eu', 'amzn.asia']);
      for (let hop = 0; hop < 8; hop++) {
        const parsedHop = new URL(resolved);
        if (!isAllowedExpandUrl(parsedHop)) break;

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 6000);
        try {
          const response = await fetch(resolved, {
            method: 'GET',
            redirect: 'manual',
            signal: controller.signal,
            headers: {
              'user-agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
              accept: 'text/html,application/xhtml+xml',
            },
          });
          const location = response.headers.get('location');
          if (!location || response.status < 300 || response.status >= 400) {
            // If an Amazon shortlink returned a 200 HTML page, extract meta-refresh / canonical / embedded URL
            const bareHopHost = parsedHop.hostname.toLowerCase().replace(/^www\./, '');
            if (amazonShortHosts.has(bareHopHost) && response.ok) {
              const html = (await response.text().catch(() => '')).slice(0, 64_000);
              const metaRefresh = html.match(
                /<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^"']*url=([^"'\s>]+)/i,
              );
              const canonical = html.match(
                /<link[^>]+rel=["']canonical["'][^>]+href=["'](https?:\/\/[^"']+)["']/i,
              );
              const embeddedAmazon = html.match(
                /https?:\/\/(?:www\.|m\.)?amazon\.com(?:\.br)?\/(?:[^"'\s<>\\]*\/)?(?:dp|gp\/product)\/[A-Z0-9]{10}/i,
              );
              const fallbackTarget = (
                metaRefresh?.[1] ||
                canonical?.[1] ||
                embeddedAmazon?.[0] ||
                ''
              )
                .replace(/&amp;/g, '&')
                .trim();
              if (fallbackTarget) {
                try {
                  const candidate = new URL(fallbackTarget, resolved);
                  if (isAllowedExpandUrl(candidate)) {
                    resolved = candidate.toString();
                  }
                } catch {
                  // Ignore invalid fallback URL
                }
              }
            }
            break;
          }
          const nextUrl = new URL(location, resolved);
          if (!isAllowedExpandUrl(nextUrl)) {
            break;
          }
          resolved = nextUrl.toString();
          const nextBareHost = nextUrl.hostname.toLowerCase().replace(/^www\./, '');
          const isStillAmazonShort = amazonShortHosts.has(nextBareHost);
          if (
            !isStillAmazonShort &&
            (nextUrl.searchParams.has('matt_tool') ||
              nextUrl.searchParams.has('matt_word') ||
              nextUrl.searchParams.has('awinaffid') ||
              nextUrl.searchParams.has('af_siteid') ||
              (nextBareHost.includes('amazon.') &&
                /\/(?:dp|gp\/product)\/[A-Z0-9]{10}/i.test(nextUrl.pathname)))
          ) {
            break;
          }
        } finally {
          clearTimeout(timeout);
        }
      }

      res.json({expandedUrl: resolved});
    } catch {
      res.status(502).json({error: 'Não foi possível expandir o link encurtado no momento.'});
    }
  });

  // --- Customer Universal Link Compare & Price Watches ---

  async function runCustomerLinkComparison(rawInput: string): Promise<CustomerLinkCompareResult> {
    const state = getState();
    const trimmed = rawInput.trim().slice(0, 1200);
    const isUrlInput = /^https?:\/\//i.test(trimmed);
    const activeStores = state.stores.filter((s) => s.active);
    const nowFallbackIso = new Date().toISOString();

    let sourceDomain: string | undefined;
    let sourceStoreName: string | undefined;
    let resolvedTitle = trimmed.slice(0, 140);
    let resolvedQuery = trimmed.slice(0, 100);
    let resolvedImageUrl: string | undefined;
    let sourceExtractedPrice: number | null = null;
    let finalResolvedUrl = isUrlInput ? trimmed : undefined;
    let extractedBrand: string | undefined;
    let extractedModel: string | undefined;
    let extractedSku: string | undefined;
    let extractedSpecs: string[] | undefined;
    let extractedPrimaryNoun: string | undefined;

    if (isUrlInput) {
      const meta = await extractProductMetadataFromAnyUrl(trimmed);
      finalResolvedUrl = meta.finalUrl;
      sourceDomain = meta.sourceDomain;
      sourceStoreName = meta.sourceStoreName;
      resolvedTitle = meta.title;
      resolvedQuery = meta.searchQuery;
      resolvedImageUrl = meta.imageUrl;
      sourceExtractedPrice = meta.extractedPrice;
      extractedBrand = meta.brand;
      extractedModel = meta.model;
      extractedSku = meta.sku;
      extractedSpecs = meta.specs;
      extractedPrimaryNoun = meta.identity?.primaryNoun || undefined;

      if (!meta.isValidProduct || !resolvedTitle) {
        return {
          inputRaw: trimmed,
          isUrlInput,
          sourceDomain,
          sourceStoreName,
          resolvedTitle: 'Produto não encontrado',
          resolvedQuery: '',
          resolvedImageUrl,
          sourceExtractedPrice: null,
          searchedAt: nowFallbackIso,
          lowestPrice: null,
          highestPrice: null,
          potentialSavings: null,
          storesWithPriceCount: 0,
          totalConfiguredStores: activeStores.length,
          productNotFound: true,
          results: [],
        };
      }
    } else {
      const textIdentity = extractProductIdentity(trimmed);
      const queryCheck = evaluateSearchQueryMatch(trimmed, {title: trimmed}, 0.75);
      if (!queryCheck.matches || textIdentity.distinctiveTokens.length === 0) {
        return {
          inputRaw: trimmed,
          isUrlInput: false,
          resolvedTitle: 'Produto não encontrado',
          resolvedQuery: trimmed,
          searchedAt: nowFallbackIso,
          lowestPrice: null,
          highestPrice: null,
          potentialSavings: null,
          storesWithPriceCount: 0,
          totalConfiguredStores: activeStores.length,
          productNotFound: true,
          results: [],
        };
      }
      extractedBrand = textIdentity.brand || undefined;
      extractedModel = textIdentity.modelCodes[0] || textIdentity.modelNumbers[0] || undefined;
      extractedSpecs = textIdentity.allSpecTokens;
      extractedPrimaryNoun = textIdentity.primaryNoun || undefined;
    }

    const searchRes = await radarEngine.searchProductAcrossConfiguredStores(resolvedQuery, {
      strictExactProductOnly: true,
      referenceTitle: resolvedTitle,
      referenceBrand: extractedBrand,
      referencePrice: sourceExtractedPrice,
    });
    const nowIso = searchRes.searchedAt || nowFallbackIso;

    if (isUrlInput && finalResolvedUrl && sourceDomain) {
      const matchedStore = matchConfiguredStore(
        activeStores,
        sourceDomain,
        sourceStoreName || sourceDomain,
      );
      if (matchedStore) {
        const canonical =
          canonicalizeDirectStoreProductUrl(finalResolvedUrl, matchedStore, resolvedTitle) ||
          finalResolvedUrl;
        const existingOffer = searchRes.results.find((r) => r.storeId === matchedStore.id);
        if (existingOffer) {
          if (canonical) {
            existingOffer.rawUrl = canonical;
            existingOffer.affiliateUrl = buildAffiliateUrl(canonical, matchedStore);
          }
          if (
            (!existingOffer.foundLivePrice || !existingOffer.price) &&
            sourceExtractedPrice &&
            sourceExtractedPrice > 1
          ) {
            existingOffer.foundLivePrice = true;
            existingOffer.price = sourceExtractedPrice;
            existingOffer.productTitle = resolvedTitle;
            existingOffer.sourceLabel = `Link analisado (${matchedStore.name})`;
          }
          if (!existingOffer.imageUrl && resolvedImageUrl) {
            existingOffer.imageUrl = resolvedImageUrl;
          }
        } else if (sourceExtractedPrice && sourceExtractedPrice > 1) {
          const cleanDomain = matchedStore.domain.toLowerCase().replace(/^www\./, '');
          searchRes.results.push({
            storeId: matchedStore.id,
            storeName: matchedStore.name,
            storeDomain: cleanDomain,
            storeAccentHex: matchedStore.accentHex || '#EAB308',
            foundLivePrice: true,
            productTitle: resolvedTitle,
            imageUrl: resolvedImageUrl || searchRes.productImageUrl,
            price: sourceExtractedPrice,
            referencePrice: null,
            discountPercent: null,
            installments: `${matchedStore.installmentsInfo} de R$ ${(sourceExtractedPrice / 10).toFixed(2).replace('.', ',')}`,
            shipping: matchedStore.defaultShipping,
            rawUrl: canonical,
            affiliateUrl: buildAffiliateUrl(canonical, matchedStore),
            sourceLabel: `Link analisado (${matchedStore.name})`,
            coupons: [],
            matchSimilarity: 1.0,
          });
        }
      }
    }

    const exactPricedOffers = searchRes.results.filter((r) => {
      if (!r.foundLivePrice || r.price === null || r.price <= 0) return false;
      const exactCheck = evaluateExactProductMatch(resolvedTitle, r.productTitle, {
        brand: extractedBrand,
        sku: extractedSku,
        model: extractedModel,
      });
      return exactCheck.isExactMatch;
    });

    exactPricedOffers.sort((a, b) => (a.price ?? Infinity) - (b.price ?? Infinity));

    const livePrices = exactPricedOffers.map((r) => r.price as number).sort((a, b) => a - b);

    const lowestPrice = livePrices.length > 0 ? livePrices[0] : null;
    const highestPrice = livePrices.length > 0 ? livePrices[livePrices.length - 1] : null;
    const medianPrice =
      livePrices.length > 0 ? livePrices[Math.floor(livePrices.length / 2)] : null;
    const potentialSavings =
      lowestPrice !== null && highestPrice !== null && highestPrice > lowestPrice
        ? Math.round((highestPrice - lowestPrice) * 100) / 100
        : null;

    const productKey = normalizeProductSnapshotKey(resolvedQuery || resolvedTitle);
    const matchingMonitoredProducts = state.products.filter((mp) => {
      if (!mp.history || mp.history.length === 0) return false;
      return evaluateExactProductMatch(resolvedTitle, `${mp.name} ${mp.brand}`, {
        brand: extractedBrand,
      }).isExactMatch;
    });

    const enrichedResults: LinkCompareStoreOffer[] = exactPricedOffers.map((offer) => {
      const hist = buildStoreHistoricalSeries({
        db: customerWatchesDb,
        productKey,
        offer,
        crossStoreMedianPrice: medianPrice,
        crossStoreHighPrice: highestPrice,
        matchingMonitoredProducts,
        nowIso,
      });
      return {
        ...offer,
        imageUrl: offer.imageUrl || resolvedImageUrl || searchRes.productImageUrl,
        ...hist,
      };
    });

    const bestOffer = enrichedResults[0];
    const finalImage =
      resolvedImageUrl || searchRes.productImageUrl || bestOffer?.imageUrl || undefined;
    const productNotFound = enrichedResults.length === 0;

    return {
      inputRaw: trimmed,
      isUrlInput,
      sourceDomain,
      sourceStoreName,
      resolvedTitle: productNotFound
        ? resolvedTitle || 'Produto não encontrado'
        : resolvedTitle && resolvedTitle.length >= 4
          ? resolvedTitle
          : bestOffer?.productTitle || resolvedQuery,
      resolvedQuery,
      resolvedImageUrl: finalImage,
      sourceExtractedPrice,
      searchedAt: nowIso,
      bestStoreName: bestOffer?.storeName,
      lowestPrice,
      highestPrice,
      potentialSavings,
      storesWithPriceCount: livePrices.length,
      totalConfiguredStores: activeStores.length,
      productNotFound,
      extractedIdentity: {
        brand: extractedBrand,
        model: extractedModel,
        sku: extractedSku,
        specs: extractedSpecs && extractedSpecs.length > 0 ? extractedSpecs : undefined,
        primaryNoun: extractedPrimaryNoun,
      },
      results: enrichedResults,
    };
  }

  async function dispatchPrivatePriceWatchWhatsapp(
    watch: CustomerPriceWatch,
    hit: {
      price: number;
      storeName: string;
      affiliateUrl: string;
      imageUrl?: string;
      couponCode?: string;
    },
  ): Promise<{ok: boolean; detail: string}> {
    const formatPriceBr = (v: number) =>
      `R$ ${v.toLocaleString('pt-BR', {minimumFractionDigits: 2, maximumFractionDigits: 2})}`;
    const diffBelowTarget = Math.max(0, Math.round((watch.targetMaxPrice - hit.price) * 100) / 100);
    const lines = [
      `🎯 *ALERTA DE PREÇO ATINGIDO · Mega Achados 027*`,
      ``,
      `📦 *${watch.productName}*`,
      `🏪 Loja: *${hit.storeName}*`,
      `💰 Preço agora: *${formatPriceBr(hit.price)}*`,
      `🎯 Seu valor máximo: *${formatPriceBr(watch.targetMaxPrice)}*${
        diffBelowTarget >= 1 ? ` (${formatPriceBr(diffBelowTarget)} abaixo do seu alvo!)` : ''
      }`,
      ...(hit.couponCode ? [`🎟️ Cupom disponível: *${hit.couponCode}*`] : []),
      ``,
      `🛒 Aproveite antes que acabe:`,
      hit.affiliateUrl,
    ];
    const message = lines.join('\n');

    if (isWhatsappDirectConnected()) {
      const sendRes = await sendWhatsappDirectToPhone(watch.phoneNumber, message, {
        imageUrl: hit.imageUrl || watch.imageUrl,
      });
      if (sendRes.ok) {
        return {ok: true, detail: sendRes.detail || 'Notificação enviada no WhatsApp privado.'};
      }
      return {ok: false, detail: sendRes.detail || 'Falha ao enviar no WhatsApp privado.'};
    }

    const parsedWebhook = parseSafePublicWebhookUrl(getState().botConfig.whatsappWebhookUrl || '');
    if (parsedWebhook) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const resp = await fetch(parsedWebhook.toString(), {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          signal: controller.signal,
          body: JSON.stringify({
            event: 'customer_price_watch_hit',
            phone: watch.phoneNumber,
            to: watch.phoneNumber,
            message,
            text: message,
            watchId: watch.id,
            productName: watch.productName,
            storeName: hit.storeName,
            price: hit.price,
            targetMaxPrice: watch.targetMaxPrice,
            affiliateUrl: hit.affiliateUrl,
            imageUrl: hit.imageUrl || watch.imageUrl,
          }),
        });
        return {
          ok: resp.ok,
          detail: resp.ok
            ? 'Notificação enviada via Webhook no WhatsApp privado.'
            : `Webhook retornou HTTP ${resp.status}.`,
        };
      } catch {
        return {
          ok: false,
          detail: 'Falha ao enviar via Webhook de WhatsApp.',
        };
      } finally {
        clearTimeout(timer);
      }
    }

    return {
      ok: false,
      detail:
        'WhatsApp do servidor desconectado no momento — o alerta ficou salvo e tentará novamente.',
    };
  }

  async function checkSingleCustomerPriceWatch(
    watch: CustomerPriceWatch,
    forceNotifyIfHit = false,
  ): Promise<{
    triggered: boolean;
    notified: boolean;
    detail: string;
    bestPrice: number | null;
    bestStoreName?: string;
  }> {
    const nowIso = new Date().toISOString();
    const compared = await runCustomerLinkComparison(watch.searchQuery || watch.productName);
    const best = compared.results.find((r) => r.foundLivePrice && r.price !== null && r.price > 0);

    watch.lastCheckedAt = nowIso;
    watch.updatedAt = nowIso;

    if (!best || best.price === null) {
      saveCustomerWatchesDb(customerWatchesDb);
      return {
        triggered: false,
        notified: false,
        detail: 'Nenhum preço ativo encontrado nesta verificação.',
        bestPrice: watch.currentBestPrice,
        bestStoreName: watch.currentBestStoreName,
      };
    }

    watch.currentBestPrice = best.price;
    watch.currentBestStoreId = best.storeId;
    watch.currentBestStoreName = best.storeName;
    watch.currentBestAffiliateUrl = best.affiliateUrl;
    if (!watch.imageUrl && (best.imageUrl || compared.resolvedImageUrl)) {
      watch.imageUrl = best.imageUrl || compared.resolvedImageUrl;
    }

    if (best.price <= watch.targetMaxPrice) {
      const lastNotifiedMs = watch.lastNotifiedAt ? new Date(watch.lastNotifiedAt).getTime() : 0;
      const withinCooldown =
        !forceNotifyIfHit &&
        lastNotifiedMs > 0 &&
        Date.now() - lastNotifiedMs < 12 * 60 * 60 * 1000 &&
        watch.lastNotifiedPrice !== undefined &&
        best.price >= watch.lastNotifiedPrice * 0.98;

      if (withinCooldown) {
        saveCustomerWatchesDb(customerWatchesDb);
        return {
          triggered: true,
          notified: false,
          detail: `Já atingiu seu alvo (${best.storeName}) e você foi avisado recentemente no WhatsApp.`,
          bestPrice: best.price,
          bestStoreName: best.storeName,
        };
      }

      const sendRes = await dispatchPrivatePriceWatchWhatsapp(watch, {
        price: best.price,
        storeName: best.storeName,
        affiliateUrl: best.affiliateUrl,
        imageUrl: best.imageUrl || compared.resolvedImageUrl,
        couponCode: best.coupons?.[0]?.code,
      });

      if (sendRes.ok) {
        watch.status = 'notified';
        watch.lastNotifiedAt = nowIso;
        watch.lastNotifiedPrice = best.price;
        watch.lastNotifyDetail = sendRes.detail;
      } else {
        watch.lastNotifyDetail = sendRes.detail;
      }
      saveCustomerWatchesDb(customerWatchesDb);
      return {
        triggered: true,
        notified: sendRes.ok,
        detail: sendRes.detail,
        bestPrice: best.price,
        bestStoreName: best.storeName,
      };
    }

    saveCustomerWatchesDb(customerWatchesDb);
    return {
      triggered: false,
      notified: false,
      detail: `Menor preço atual: R$ ${best.price.toFixed(2).replace('.', ',')} na ${best.storeName} (acima do seu alvo).`,
      bestPrice: best.price,
      bestStoreName: best.storeName,
    };
  }

  let isScanningCustomerWatches = false;

  async function scanActiveCustomerPriceWatches(): Promise<void> {
    if (isScanningCustomerWatches) return;
    const activeWatches = customerWatchesDb.watches
      .filter((w) => w.status === 'watching')
      .sort(
        (a, b) =>
          (a.lastCheckedAt ? new Date(a.lastCheckedAt).getTime() : 0) -
          (b.lastCheckedAt ? new Date(b.lastCheckedAt).getTime() : 0),
      )
      .slice(0, 4);

    if (activeWatches.length === 0) return;
    isScanningCustomerWatches = true;
    try {
      for (const watch of activeWatches) {
        try {
          await checkSingleCustomerPriceWatch(watch, false);
        } catch {
          // Continue checking remaining customer watches
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
    } finally {
      isScanningCustomerWatches = false;
    }
  }

  app.post('/api/customer/compare-link', async (req, res) => {
    const rawInput = typeof req.body?.input === 'string' ? req.body.input.trim() : '';
    if (rawInput.length < 3 || rawInput.length > 1200) {
      res.status(400).json({
        error:
          'Cole o link completo de um produto (ou digite o nome do produto com pelo menos 3 caracteres).',
      });
      return;
    }
    try {
      const result = await runCustomerLinkComparison(rawInput);
      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (/não permitido|não é permitida|domínio|protocolo|privado|inválid/i.test(msg)) {
        res.status(400).json({error: msg});
        return;
      }
      console.warn('Customer link compare error:', err);
      res.status(502).json({
        error: 'Não foi possível analisar este link nas lojas agora. Tente novamente em instantes.',
      });
    }
  });

  app.get('/api/customer/price-watches', async (req, res) => {
    const caller = await verifyAuthenticatedCustomer(req);
    if (!caller) {
      res
        .status(401)
        .json({error: 'Entre na sua conta para ver seus alertas de preço no WhatsApp.'});
      return;
    }
    const ownWatches = customerWatchesDb.watches
      .filter((w) => w.ownerUid === caller.uid)
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    res.json({watches: ownWatches});
  });

  app.post('/api/customer/price-watches', async (req, res) => {
    const caller = await verifyAuthenticatedCustomer(req);
    if (!caller) {
      res
        .status(401)
        .json({error: 'Entre na sua conta para criar um alerta de preço no WhatsApp.'});
      return;
    }
    const body = req.body || {};
    const productName = String(body.productName || '').trim().slice(0, 160);
    const searchQuery = String(body.searchQuery || productName).trim().slice(0, 120);
    const targetMaxPrice = Math.round(Number(body.targetMaxPrice) * 100) / 100;
    const normalizedPhone = normalizePhoneE164(String(body.phoneNumber || ''));

    if (productName.length < 2 || searchQuery.length < 2) {
      res.status(400).json({error: 'Nome do produto inválido para monitoramento.'});
      return;
    }
    if (!Number.isFinite(targetMaxPrice) || targetMaxPrice < 1 || targetMaxPrice > 500_000) {
      res.status(400).json({error: 'Informe um valor máximo válido (entre R$ 1 e R$ 500.000).'});
      return;
    }
    if (!normalizedPhone) {
      res.status(400).json({
        error: 'Informe um número de WhatsApp válido com DDD (ex: (27) 99999-9999).',
      });
      return;
    }

    const existingOwnerWatches = customerWatchesDb.watches.filter((w) => w.ownerUid === caller.uid);
    if (existingOwnerWatches.length >= 30) {
      res.status(400).json({
        error:
          'Limite de 30 alertas de preço simultâneos atingido. Remova um alerta antigo para adicionar outro.',
      });
      return;
    }

    const rawSourceUrl = String(body.sourceUrl || '').trim().slice(0, 1200);
    const safeSourceUrl = /^https?:\/\//i.test(rawSourceUrl) ? rawSourceUrl : undefined;
    const rawImageUrl = String(body.imageUrl || '').trim().slice(0, 1200);
    const safeImageUrl =
      /^https?:\/\//i.test(rawImageUrl) || rawImageUrl.startsWith('/') ? rawImageUrl : undefined;
    const rawBestPrice = Number(body.currentBestPrice);
    const currentBestPrice =
      Number.isFinite(rawBestPrice) && rawBestPrice > 0
        ? Math.round(rawBestPrice * 100) / 100
        : null;
    const currentBestStoreId = String(body.currentBestStoreId || '').trim().slice(0, 60) || undefined;
    const currentBestStoreName =
      String(body.currentBestStoreName || '').trim().slice(0, 80) || undefined;
    const rawBestAffiliateUrl = String(body.currentBestAffiliateUrl || '').trim().slice(0, 1200);
    const currentBestAffiliateUrl = /^https?:\/\//i.test(rawBestAffiliateUrl)
      ? rawBestAffiliateUrl
      : undefined;
    const couponCode = String(body.couponCode || '').trim().slice(0, 32) || undefined;

    const nowIso = new Date().toISOString();
    const watch: CustomerPriceWatch = {
      id: `watch-${crypto.randomUUID().slice(0, 12)}`,
      ownerUid: caller.uid,
      ownerName: caller.displayName,
      phoneNumber: normalizedPhone,
      productName,
      searchQuery,
      sourceUrl: safeSourceUrl,
      imageUrl: safeImageUrl,
      targetMaxPrice,
      currentBestPrice,
      currentBestStoreId,
      currentBestStoreName,
      currentBestAffiliateUrl,
      status: 'watching',
      createdAt: nowIso,
      updatedAt: nowIso,
      lastCheckedAt: currentBestPrice !== null ? nowIso : undefined,
    };

    let instantNotified = false;
    let instantDetail =
      'Alerta ativado! Assim que chegar no seu valor ou menor, avisaremos no seu WhatsApp privado.';

    if (
      currentBestPrice !== null &&
      currentBestPrice <= targetMaxPrice &&
      currentBestStoreName &&
      currentBestAffiliateUrl
    ) {
      const sendRes = await dispatchPrivatePriceWatchWhatsapp(watch, {
        price: currentBestPrice,
        storeName: currentBestStoreName,
        affiliateUrl: currentBestAffiliateUrl,
        imageUrl: safeImageUrl,
        couponCode,
      });
      if (sendRes.ok) {
        instantNotified = true;
        watch.status = 'notified';
        watch.lastNotifiedAt = nowIso;
        watch.lastNotifiedPrice = currentBestPrice;
        watch.lastNotifyDetail = sendRes.detail;
        instantDetail =
          'O produto já está no seu valor máximo! Enviamos agora mesmo o alerta com o link no seu WhatsApp privado.';
      } else {
        watch.lastNotifyDetail = sendRes.detail;
        instantDetail = `Alerta salvo! O produto já está abaixo do seu alvo, mas ${sendRes.detail}`;
      }
    }

    customerWatchesDb.watches.unshift(watch);
    saveCustomerWatchesDb(customerWatchesDb);

    res.status(201).json({
      ok: true,
      watch,
      instantNotified,
      detail: instantDetail,
    });
  });

  app.patch('/api/customer/price-watches/:id', async (req, res) => {
    const caller = await verifyAuthenticatedCustomer(req);
    if (!caller) {
      res.status(401).json({error: 'Entre na sua conta para atualizar seus alertas.'});
      return;
    }
    const watchId = String(req.params.id || '').trim();
    const watch = customerWatchesDb.watches.find(
      (w) => w.id === watchId && w.ownerUid === caller.uid,
    );
    if (!watch) {
      res.status(404).json({error: 'Alerta de preço não encontrado.'});
      return;
    }

    const body = req.body || {};
    if (body.targetMaxPrice !== undefined) {
      const nextTarget = Math.round(Number(body.targetMaxPrice) * 100) / 100;
      if (!Number.isFinite(nextTarget) || nextTarget < 1 || nextTarget > 500_000) {
        res.status(400).json({error: 'Valor máximo alvo inválido.'});
        return;
      }
      watch.targetMaxPrice = nextTarget;
      if (watch.status === 'notified') {
        watch.status = 'watching';
      }
    }
    if (body.phoneNumber !== undefined) {
      const normalizedPhone = normalizePhoneE164(String(body.phoneNumber || ''));
      if (!normalizedPhone) {
        res.status(400).json({error: 'Número de WhatsApp inválido.'});
        return;
      }
      watch.phoneNumber = normalizedPhone;
    }
    if (body.status === 'watching' || body.status === 'paused') {
      watch.status = body.status;
    }

    watch.updatedAt = new Date().toISOString();
    saveCustomerWatchesDb(customerWatchesDb);
    res.json({ok: true, watch});
  });

  app.delete('/api/customer/price-watches/:id', async (req, res) => {
    const caller = await verifyAuthenticatedCustomer(req);
    if (!caller) {
      res.status(401).json({error: 'Entre na sua conta para remover alertas.'});
      return;
    }
    const watchId = String(req.params.id || '').trim();
    const idx = customerWatchesDb.watches.findIndex(
      (w) => w.id === watchId && w.ownerUid === caller.uid,
    );
    if (idx < 0) {
      res.status(404).json({error: 'Alerta de preço não encontrado.'});
      return;
    }
    customerWatchesDb.watches.splice(idx, 1);
    saveCustomerWatchesDb(customerWatchesDb);
    res.json({ok: true, id: watchId});
  });

  app.post('/api/customer/price-watches/:id/check-now', async (req, res) => {
    const caller = await verifyAuthenticatedCustomer(req);
    if (!caller) {
      res.status(401).json({error: 'Entre na sua conta para verificar seus alertas.'});
      return;
    }
    const watchId = String(req.params.id || '').trim();
    const watch = customerWatchesDb.watches.find(
      (w) => w.id === watchId && w.ownerUid === caller.uid,
    );
    if (!watch) {
      res.status(404).json({error: 'Alerta de preço não encontrado.'});
      return;
    }
    try {
      const checkRes = await checkSingleCustomerPriceWatch(watch, true);
      res.json({ok: true, watch, ...checkRes});
    } catch {
      res.status(502).json({
        ok: false,
        error: 'Não foi possível verificar o preço agora. Tente novamente em alguns instantes.',
      });
    }
  });

  // --- Admin-only Mercado Livre Link Builder Session & meli.la Generator ---

  async function upgradeActiveMlDealsToOfficialShortLinks(): Promise<{
    convertedCount: number;
    totalChecked: number;
  }> {
    if (!isMlSessionConnected()) {
      return {convertedCount: 0, totalChecked: 0};
    }
    const state = getState();
    const mlStore = state.stores.find((s) => s.id === 'mercadolivre');
    if (!mlStore) {
      return {convertedCount: 0, totalChecked: 0};
    }

    const pendingMlDeals = state.announcedDeals.filter(
      (d) => d.storeId === 'mercadolivre' && !isOfficialMlShortUrl(d.affiliateUrl),
    );
    const totalChecked = Math.min(pendingMlDeals.length, 25);
    let convertedCount = 0;

    for (let i = 0; i < totalChecked; i++) {
      const deal = pendingMlDeals[i];
      const gen = await generateMlAffiliateLinkWithSession(deal.rawUrl);
      if (gen.ok && gen.shortUrl) {
        convertedCount++;
      }
      if (i < totalChecked - 1 && !gen.cached) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    if (convertedCount > 0) {
      radarEngine.refreshAffiliateLinksForStore(mlStore);
      saveState(state);
      broadcast('state:synced', getPublicStatePayload());

      const dealById = new Map(state.announcedDeals.map((d) => [d.id, d]));
      for (const entry of state.groupForwardLog || []) {
        if (entry.status !== 'ready_for_group') continue;
        const deal = dealById.get(entry.dealId);
        if (
          deal &&
          deal.storeId === 'mercadolivre' &&
          isOfficialMlShortUrl(deal.affiliateUrl)
        ) {
          whatsappEngine.enqueueDealIfAbsent(deal, entry.id);
        }
      }
    }

    return {convertedCount, totalChecked};
  }

  async function connectAndVerifyMlSession(params: {
    rawInput: string;
    tag: string;
    userAgentOverride?: string;
    verifyNow: boolean;
  }): Promise<
    | {ok: false; httpStatus: number; error: string}
    | {
        ok: true;
        verified: boolean;
        status: ReturnType<typeof getMlSessionStatus>;
        testShortUrl: string | null;
        convertedDealsCount: number;
        totalMlDealsChecked: number;
        message: string;
        error?: string;
      }
  > {
    await ensureMlHydratedFromRedis();
    const rawInput = params.rawInput;
    const tag = params.tag.trim() || 'mh20241004134402';

    if (!rawInput.trim() || rawInput.length > 131072) {
      return {
        ok: false,
        httpStatus: 400,
        error: 'Cole o comando cURL, o cabeçalho Cookie, Header String ou JSON do Cookie-Editor.',
      };
    }

    const parsed = parseMlSessionInput(rawInput, tag);
    if (!parsed) {
      return {
        ok: false,
        httpStatus: 400,
        error:
          'Não encontramos cookies válidos no texto colado. Aceitamos: "Copiar como cURL" de qualquer requisição em mercadolivre.com.br, "Cookie: ...", Header String puro ou JSON exportado pelo Cookie-Editor.',
      };
    }

    if (params.userAgentOverride) {
      const cleanUa = params.userAgentOverride.replace(/[\r\n]+/g, ' ').trim().slice(0, 512);
      if (cleanUa) {
        parsed.userAgent = cleanUa;
      }
    }

    saveMlSession(parsed);
    await saveMlSessionToRedisNow();

    if (!params.verifyNow) {
      return {
        ok: true,
        verified: false,
        status: getMlSessionStatus(),
        testShortUrl: null,
        convertedDealsCount: 0,
        totalMlDealsChecked: 0,
        message: 'Sessão salva sem validação imediata.',
      };
    }

    const liveMlDealUrl = getState().announcedDeals.find(
      (d) =>
        d.storeId === 'mercadolivre' &&
        /^https?:\/\/(?:www\.|produto\.)?mercadolivre\.com\.br\//i.test(d.rawUrl),
    )?.rawUrl;
    const testTargetUrl =
      parsed.sampleUrl || liveMlDealUrl || 'https://www.mercadolivre.com.br/p/MLB18917848';

    const testResult = await generateMlAffiliateLinkWithSession(testTargetUrl, {bypassCache: true});

    let syncSummary = {convertedCount: 0, totalChecked: 0};
    if (testResult.ok) {
      syncSummary = await upgradeActiveMlDealsToOfficialShortLinks();
      await Promise.all([saveMlSessionToRedisNow(), saveMlCacheToRedisNow()]);
    } else {
      await saveMlSessionToRedisNow();
    }

    const message = testResult.ok
      ? syncSummary.convertedCount > 0
        ? `Conta conectada e validada (${testResult.shortUrl})! ${syncSummary.convertedCount} oferta(s) do Mercado Livre no site já foram atualizadas para links oficiais meli.la.`
        : `Conta conectada e validada (${testResult.shortUrl})! Todas as ofertas do Mercado Livre já estão usando links oficiais meli.la.`
      : testResult.error || 'Sessão salva, mas o teste de geração falhou.';

    return {
      ok: true,
      verified: testResult.ok,
      status: getMlSessionStatus(),
      testShortUrl: testResult.shortUrl,
      convertedDealsCount: syncSummary.convertedCount,
      totalMlDealsChecked: syncSummary.totalChecked,
      message,
      error: testResult.ok ? undefined : message,
    };
  }

  function applyChromeExtensionSyncCors(req: express.Request, res: express.Response): void {
    const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (rawOrigin && /^chrome-extension:\/\/[a-zA-Z0-9._-]+$/.test(rawOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', rawOrigin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-sync-token');
    res.setHeader('Access-Control-Max-Age', '600');
  }

  function verifyMlExtensionSyncToken(req: express.Request): boolean {
    let expected = String(process.env.ML_SYNC_TOKEN || '').trim();
    while (
      expected.length >= 2 &&
      ((expected.startsWith('"') && expected.endsWith('"')) ||
        (expected.startsWith("'") && expected.endsWith("'")) ||
        (expected.startsWith('`') && expected.endsWith('`')))
    ) {
      expected = expected.slice(1, -1).trim();
    }
    if (!expected) return false;

    const rawHeader = req.headers['x-sync-token'];
    const provided = (Array.isArray(rawHeader) ? rawHeader[0] : rawHeader || '').trim();
    if (!provided) return false;

    const expectedDigest = crypto.createHash('sha256').update(expected, 'utf8').digest();
    const providedDigest = crypto.createHash('sha256').update(provided, 'utf8').digest();
    return crypto.timingSafeEqual(expectedDigest, providedDigest);
  }

  app.options('/api/ml/sync-extension', (req, res) => {
    applyChromeExtensionSyncCors(req, res);
    res.status(204).end();
  });

  app.post('/api/ml/sync-extension', async (req, res) => {
    applyChromeExtensionSyncCors(req, res);

    if (!verifyMlExtensionSyncToken(req)) {
      res.status(401).json({ok: false, error: 'Token inválido'});
      return;
    }

    try {
      const cookieHeader =
        typeof req.body?.cookieHeader === 'string' ? req.body.cookieHeader : '';
      const userAgent =
        typeof req.body?.userAgent === 'string' ? req.body.userAgent : undefined;

      if (!cookieHeader.trim()) {
        res.status(400).json({ok: false, error: 'Campo cookieHeader não informado.'});
        return;
      }

      await ensureMlHydratedFromRedis();
      const existingTag = getMlSessionStatus().tag || 'mh20241004134402';

      const result = await connectAndVerifyMlSession({
        rawInput: cookieHeader,
        tag: existingTag,
        userAgentOverride: userAgent,
        verifyNow: true,
      });

      if (!result.ok) {
        res.status(result.httpStatus).json({ok: false, error: result.error});
        return;
      }

      if (!result.verified) {
        res.status(422).json({
          ok: false,
          error: result.error || 'Sessão salva, mas o Mercado Livre recusou o teste automático.',
        });
        return;
      }

      res.json({
        ok: true,
        message: 'Sessão sincronizada e conectada!',
        testShortUrl: result.testShortUrl,
        convertedDealsCount: result.convertedDealsCount,
        status: result.status,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error:
          err instanceof Error
            ? `Erro interno ao sincronizar sessão: ${err.message}`
            : 'Erro interno ao sincronizar sessão do Mercado Livre.',
      });
    }
  });

  app.get('/api/admin/mercadolivre-session', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    await ensureMlHydratedFromRedis();
    res.json(getMlSessionStatus());
  });

  app.post('/api/admin/mercadolivre-session', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const rawInput = typeof req.body?.rawInput === 'string' ? req.body.rawInput : '';
    const tag = typeof req.body?.tag === 'string' ? req.body.tag.trim() : 'mh20241004134402';
    const verifyNow = req.body?.verifyNow !== false;

    const result = await connectAndVerifyMlSession({rawInput, tag, verifyNow});
    if (!result.ok) {
      res.status(result.httpStatus).json({error: result.error});
      return;
    }

    res.json({
      status: result.status,
      verified: result.verified,
      testShortUrl: result.testShortUrl,
      convertedDealsCount: result.convertedDealsCount,
      totalMlDealsChecked: result.totalMlDealsChecked,
      message: result.message,
    });
  });

  app.delete('/api/admin/mercadolivre-session', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    await ensureMlHydratedFromRedis();
    const status = clearMlSession();
    await saveMlSessionToRedisNow(null);
    res.json({ok: true, status});
  });

  app.post('/api/admin/mercadolivre-session/generate', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    await ensureMlHydratedFromRedis();
    if (!isMlSessionConnected()) {
      res.status(400).json({error: 'Conecte sua conta do Mercado Livre primeiro.'});
      return;
    }

    const rawUrls = Array.isArray(req.body?.urls) ? req.body.urls : [];
    const urls = rawUrls
      .filter((u: unknown): u is string => typeof u === 'string' && u.trim().length > 0)
      .slice(0, 20);

    if (urls.length === 0) {
      res.status(400).json({error: 'Informe pelo menos 1 URL de produto do Mercado Livre.'});
      return;
    }

    const results = [];
    for (let i = 0; i < urls.length; i++) {
      const gen = await generateMlAffiliateLinkWithSession(urls[i]);
      results.push(gen);
      if (i < urls.length - 1 && !gen.cached) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    const state = getState();
    const mlStore = state.stores.find((s) => s.id === 'mercadolivre');
    if (mlStore) {
      radarEngine.refreshAffiliateLinksForStore(mlStore);
      saveState(state);
      broadcast('state:synced', getPublicStatePayload());
    }

    await saveMlCacheToRedisNow();
    res.json({results, status: getMlSessionStatus()});
  });

  app.post('/api/admin/mercadolivre-session/sync-deals', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    await ensureMlHydratedFromRedis();
    if (!isMlSessionConnected()) {
      res.status(400).json({error: 'Conecte sua conta do Mercado Livre primeiro.'});
      return;
    }

    const mlStore = getState().stores.find((s) => s.id === 'mercadolivre');
    if (!mlStore) {
      res.status(404).json({error: 'Loja Mercado Livre não configurada.'});
      return;
    }

    const {convertedCount, totalChecked} = await upgradeActiveMlDealsToOfficialShortLinks();
    await saveMlCacheToRedisNow();

    res.json({
      convertedCount,
      totalChecked,
      status: getMlSessionStatus(),
    });
  });

  app.get('/api/admin/mercadolivre-session/backup', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    await ensureMlHydratedFromRedis();
    const exported = exportMlSessionBundle();
    if (!exported.ok || !exported.bundle) {
      res
        .status(400)
        .json({ok: false, error: exported.error || 'Sessão do Mercado Livre não conectada.'});
      return;
    }
    res.json({
      ok: true,
      bundle: exported.bundle,
      tag: exported.tag,
      verified: exported.verified,
    });
  });

  app.post('/api/admin/mercadolivre-session/restore', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    await ensureMlHydratedFromRedis();
    const bundle = typeof req.body?.bundle === 'string' ? req.body.bundle.trim() : '';
    if (!bundle) {
      res.status(400).json({ok: false, error: 'Backup da sessão do Mercado Livre não informado.'});
      return;
    }
    const restored = importMlSessionBundle(bundle);
    if (!restored.ok) {
      res.status(400).json({
        ok: false,
        error: restored.error || 'Falha ao restaurar sessão do Mercado Livre.',
      });
      return;
    }
    await Promise.all([saveMlSessionToRedisNow(), saveMlCacheToRedisNow()]);
    void upgradeActiveMlDealsToOfficialShortLinks().catch(() => {});
    res.json({ok: true, status: restored.status});
  });

  app.delete('/api/stores/:id', async (req, res) => {
    const state = getState();
    const store = state.stores.find((s) => s.id === req.params.id);
    if (!store) {
      res.status(404).json({error: 'Loja não encontrada.'});
      return;
    }
    state.stores = state.stores.filter((s) => s.id !== req.params.id);
    state.products = state.products.map((prod) =>
      recomputeProductMetrics({
        ...prod,
        trackedStoreIds: prod.trackedStoreIds.filter((sid) => sid !== req.params.id),
        offers: prod.offers.filter((o) => o.storeId !== req.params.id),
      }),
    );
    radarEngine.pruneExpiredAndInvalidDeals(true);
    const activeStoreIds = new Set(state.stores.filter((s) => s.active).map((s) => s.id));
    state.coupons = state.coupons.filter((c) => activeStoreIds.has(c.storeId));
    state.couponMeta = buildCouponMeta(state.stores, Date.now());
    saveState(state);
    await saveStoresConfigToRedis(state.stores).catch(() => false);
    broadcast('store:deleted', {id: req.params.id});
    broadcast('coupons:synced', {coupons: state.coupons, couponMeta: state.couponMeta});
    broadcast('state:synced', getPublicStatePayload());
    void radarEngine.refreshStoreCoupons();
    res.json({ok: true, id: req.params.id});
  });

  // --- Alerts & Savings ---

  app.post('/api/alerts/:id/read', (req, res) => {
    const state = getState();
    const idx = state.alerts.findIndex((a) => a.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({error: 'Alerta não encontrado.'});
      return;
    }
    state.alerts[idx] = {...state.alerts[idx], read: true};
    saveState(state);
    broadcast('alert:updated', state.alerts[idx]);
    res.json(state.alerts[idx]);
  });

  app.post('/api/alerts/read-all', (_req, res) => {
    const state = getState();
    state.alerts = state.alerts.map((a) => ({...a, read: true}));
    saveState(state);
    broadcast('alerts:synced', state.alerts);
    res.json({ok: true});
  });

  app.post('/api/alerts/:id/purchase', (req, res) => {
    const state = getState();
    const idx = state.alerts.findIndex((a) => a.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({error: 'Alerta não encontrado.'});
      return;
    }
    const alert = state.alerts[idx];
    if (alert.purchased) {
      res.json(alert);
      return;
    }
    const saved = Math.max(0, Math.round(alert.oldPrice - alert.newPrice));
    state.alerts[idx] = {
      ...alert,
      read: true,
      purchased: true,
      savedAmount: saved,
    };

    const currentMonth = state.monthlySavings[state.monthlySavings.length - 1];
    if (currentMonth) {
      currentMonth.savedTotal += saved;
      currentMonth.dealsPurchased += 1;
      currentMonth.topStore = alert.storeName;
    }

    saveState(state);
    broadcast('alert:updated', state.alerts[idx]);
    broadcast('savings:updated', state.monthlySavings);
    res.json(state.alerts[idx]);
  });

  app.post('/api/alerts/test-whatsapp', async (req, res) => {
    const state = getState();
    const product =
      state.products.find((p) => p.id === req.body?.productId) || state.products[0];
    const sampleDeal =
      (product && state.announcedDeals.find((d) => d.productId === product.id)) ||
      state.announcedDeals[0];

    let productId = 'test-product';
    let productName = 'Produto de Teste · Mega Achados 027';
    let storeId = 'amazon';
    let storeName = 'Amazon BR';
    let rawUrl = 'https://www.amazon.com.br/';
    let affiliateUrl = 'https://www.amazon.com.br/';
    let oldPrice = 299.9;
    let newPrice = 199.9;
    let discountPercent = 33.3;
    let targetMaxPrice = 220;
    let payment = 'em até 10x sem juros';
    let coupon = '';
    let sampleImageUrl = '';

    if (sampleDeal) {
      productId = sampleDeal.productId;
      productName = sampleDeal.productName;
      storeId = sampleDeal.storeId;
      storeName = sampleDeal.storeName;
      rawUrl = sampleDeal.rawUrl;
      affiliateUrl = sampleDeal.affiliateUrl;
      oldPrice =
        sampleDeal.referencePrice > sampleDeal.announcedPrice
          ? sampleDeal.referencePrice
          : Math.round(sampleDeal.announcedPrice * 1.15);
      newPrice = sampleDeal.announcedPrice;
      discountPercent =
        sampleDeal.announcedDiscountPercent > 0
          ? sampleDeal.announcedDiscountPercent
          : Number((((oldPrice - newPrice) / oldPrice) * 100).toFixed(1));
      targetMaxPrice = newPrice;
      payment = sampleDeal.installments || '';
      coupon =
        sampleDeal.couponCode && !sampleDeal.couponIsPageActivation
          ? sampleDeal.couponCode.trim()
          : '';
      sampleImageUrl = sampleDeal.imageUrl || '';
    } else if (product) {
      const bestOffer = [...product.offers].sort((a, b) => a.pixPrice - b.pixPrice)[0];
      const store = state.stores.find((s) => s.id === bestOffer.storeId);
      productId = product.id;
      productName = product.name;
      storeId = bestOffer.storeId;
      storeName = bestOffer.storeName;
      rawUrl = bestOffer.rawUrl;
      affiliateUrl = buildAffiliateUrl(bestOffer.rawUrl, store);
      oldPrice = Math.max(product.avgPrice, Math.round(bestOffer.pixPrice * 1.15));
      newPrice = bestOffer.pixPrice;
      discountPercent = Number((((oldPrice - newPrice) / oldPrice) * 100).toFixed(1));
      targetMaxPrice = product.targetMaxPrice;
      payment = bestOffer.installments || '';
      sampleImageUrl = product.imageUrl || '';
    }

    const activeTemplate = resolveSafeWhatsAppTemplate(
      state.botConfig.whatsappTemplate,
      'alerts/test-whatsapp',
    );
    const whatsappMessage = formatWhatsAppPromoMessage({
      template: activeTemplate,
      productName,
      storeName,
      oldPrice,
      newPrice,
      discountPercent,
      affiliateUrl,
      payment,
      coupon,
      groupName: state.botConfig.whatsappGroupName,
    });

    const alert: AlertNotification = {
      id: `alert-test-${Date.now()}`,
      productId,
      productName,
      storeId,
      storeName,
      oldPrice,
      newPrice,
      discountPercent,
      targetMaxPrice,
      rawUrl,
      affiliateUrl,
      channels: ['whatsapp', 'push', 'dashboard'],
      whatsappStatus: 'dispatched',
      whatsappMessage,
      createdAt: new Date().toISOString(),
      read: false,
      purchased: false,
      savedAmount: 0,
    };

    let sentToWhatsapp = false;
    let deliveryChannel: 'whatsapp_direct_group' | 'whatsapp_direct_phone' | 'webhook' | 'dashboard_only' =
      'dashboard_only';
    let deliveryDetail =
      'Alerta de teste gerado no painel com o modelo salvo (conecte o WhatsApp via QR Code ou Webhook para envio real).';

    const groupJid = String(state.botConfig.whatsappGroupJid || '').trim();
    const fallbackPhone = String(state.botConfig.whatsappPhone || '').trim();
    const directReady =
      isWhatsappDirectConnected() ||
      (canAutoHealWhatsappDirect() && (await ensureWhatsappDirectConnected(8_000)));

    if (directReady && groupJid) {
      const directRes = await sendWhatsappDirectToGroup(groupJid, whatsappMessage, {
        imageUrl: sampleImageUrl,
      });
      if (directRes.ok) {
        sentToWhatsapp = true;
        deliveryChannel = 'whatsapp_direct_group';
        deliveryDetail = directRes.detail || 'Mensagem de teste enviada no grupo do WhatsApp!';
        alert.whatsappStatus = 'webhook_sent';
      } else {
        deliveryDetail = directRes.detail || 'Falha ao enviar teste no grupo do WhatsApp.';
      }
    } else if (directReady && fallbackPhone) {
      const directRes = await sendWhatsappDirectToPhone(fallbackPhone, whatsappMessage, {
        imageUrl: sampleImageUrl,
      });
      if (directRes.ok) {
        sentToWhatsapp = true;
        deliveryChannel = 'whatsapp_direct_phone';
        deliveryDetail = directRes.detail || 'Mensagem de teste enviada no WhatsApp!';
        alert.whatsappStatus = 'webhook_sent';
      } else {
        deliveryDetail = directRes.detail || 'Falha ao enviar teste no WhatsApp.';
      }
    }

    if (!sentToWhatsapp && state.botConfig.whatsappWebhookUrl.trim()) {
      const sent = await dispatchOptionalWebhook(state.botConfig.whatsappWebhookUrl, alert);
      if (sent) {
        sentToWhatsapp = true;
        deliveryChannel = 'webhook';
        deliveryDetail = 'Mensagem de teste enviada via Webhook com o modelo atual.';
        alert.whatsappStatus = 'webhook_sent';
      } else {
        deliveryDetail = 'Webhook configurado não confirmou o recebimento do teste.';
      }
    }

    state.alerts = [alert, ...state.alerts].slice(0, 60);
    saveState(state);
    broadcast('alert:triggered', alert);
    res.status(201).json({
      ...alert,
      ok: true,
      sentToWhatsapp,
      deliveryChannel,
      deliveryDetail,
    });
  });

  app.post('/api/alerts/test-email', async (req, res) => {
    const state = getState();
    const recipient = String(
      req.body?.emailRecipient ?? state.botConfig.emailRecipient ?? '',
    ).trim();
    const webhookOverride =
      typeof req.body?.emailWebhookUrl === 'string'
        ? req.body.emailWebhookUrl.trim()
        : state.botConfig.emailWebhookUrl || '';

    if (!recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
      res.status(400).json({
        ok: false,
        error: 'Informe um endereço de e-mail válido para receber os alertas de preço alvo.',
      });
      return;
    }

    const product =
      state.products.find((p) => p.id === req.body?.productId) || state.products[0];
    if (!product) {
      res.status(400).json({ok: false, error: 'Nenhum produto monitorado para testar.'});
      return;
    }
    const bestOffer = [...product.offers].sort((a, b) => a.pixPrice - b.pixPrice)[0];
    const store = state.stores.find((s) => s.id === bestOffer.storeId);
    const affiliateUrl = buildAffiliateUrl(bestOffer.rawUrl, store);
    const oldPrice = Math.max(product.avgPrice, Math.round(bestOffer.pixPrice * 1.15));
    const discountPercent = Number((((oldPrice - bestOffer.pixPrice) / oldPrice) * 100).toFixed(1));

    const testAlert: AlertNotification = {
      id: `alert-email-test-${Date.now()}`,
      productId: product.id,
      productName: product.name,
      storeId: bestOffer.storeId,
      storeName: bestOffer.storeName,
      oldPrice,
      newPrice: bestOffer.pixPrice,
      discountPercent,
      targetMaxPrice: product.targetMaxPrice,
      rawUrl: bestOffer.rawUrl,
      affiliateUrl,
      channels: ['email', 'dashboard'],
      whatsappStatus: 'manual_ready',
      whatsappMessage: '',
      emailStatus: 'sent',
      createdAt: new Date().toISOString(),
      read: false,
      purchased: false,
      savedAmount: 0,
    };

    const result = await dispatchTargetPriceEmailAlert(testAlert, {
      recipientOverride: recipient,
      webhookOverride,
    });
    testAlert.emailStatus = result.ok ? 'sent' : 'queued';
    state.alerts = [testAlert, ...state.alerts].slice(0, 60);
    saveState(state);
    broadcast('alert:triggered', testAlert);
    broadcast('bot:updated', state.botConfig);
    res.json({
      ok: true,
      detail: result.detail,
      alert: testAlert,
    });
  });

  return {
    upgradeActiveMlDealsToOfficialShortLinks,
    scanActiveCustomerPriceWatches,
    isScanningCustomerWatches: () => isScanningCustomerWatches,
  };
}
