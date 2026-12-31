import compression from 'compression';
import crypto from 'crypto';
import express from 'express';
import http from 'http';
import path from 'path';
import {fileURLToPath} from 'url';
import {WebSocketServer, WebSocket} from 'ws';
import {
  flushCustomerWatchesSync,
  loadCustomerWatchesDb,
} from './server-utils/customerLinkCompare.ts';
import {resolveSafeDataDir} from './server-utils/dataDir.ts';
import {createAlertDispatcher} from './server-utils/emailWebhookAlerts.ts';
import {registerFlightsRoutes} from './server-utils/flightsRouter.ts';
import {registerAuthRoutes} from './server-utils/localAuthStore.ts';
import {
  initMlLinkBuilderFromRedis,
  isMlSessionConnected,
} from './server-utils/mlLinkBuilder.ts';
import {createRadarDealsEngine} from './server-utils/radarDealsEngine.ts';
import {
  DEFAULT_WHATSAPP_CHANNEL_MIRROR_CONFIG,
  DEFAULT_WHATSAPP_GROUP_MIRROR_CONFIG,
  buildAffiliateUrl,
  buildCouponMeta,
  getBrasiliaGreetingWindow,
  isWithinBotSchedule,
} from './server-utils/radarStateUtils.ts';
import {
  applyPersistedBotPanelConfig,
  applyPersistedTelegramConfig,
  isBotPanelConfigHydratedFromRedis,
  loadBotPanelConfigFromRedis,
  loadStoresConfigFromRedis,
  loadTelegramConfigFromRedis,
  loadWhatsappMirrorConfigFromRedis,
  mergeStoresWithRedisPriority,
  saveWhatsappMirrorConfigToRedis,
} from './server-utils/redisConfigStore.ts';
import {registerBotWhatsappAdminRoutes} from './server-utils/routesBotWhatsappAdmin.ts';
import {registerCatalogRadarRoutes} from './server-utils/routesCatalogRadar.ts';
import {
  createStatePersistence,
  resolveBotIntegrationEnvDefaults,
} from './server-utils/statePersistence.ts';
import {isStoreSearchUrl} from './server-utils/storeCatalogData.ts';
import {
  autoRestoreWhatsappDirectSession,
  canAutoHealWhatsappDirect,
  formatBrasiliaTimestamp,
  getCachedWhatsappDirectGroups,
  gracefulShutdownWhatsappDirect,
  isWhatsappDirectConnected,
  listWhatsappDirectChannels,
  listWhatsappDirectGroups,
  pollWhatsappDirectChannels,
  recoverWhatsappDirectAfterSocketError,
  resolveWhatsappDirectChannel,
  setWhatsappDirectChannelDiscoveredListener,
  setWhatsappDirectIncomingChannelMessageListener,
  setWhatsappDirectIncomingGroupMessageListener,
  setWhatsappDirectStatusListener,
  setWhatsappFatalExitHandler,
  subscribeWhatsappDirectChannels,
} from './server-utils/whatsappDirect.ts';
import {
  createWhatsappDispatchEngine,
  type WhatsappDispatchEngine,
} from './server-utils/whatsappDispatchEngine.ts';
import {
  DEFAULT_MIRROR_TARGET_GROUP_NAME,
  isPendingMirrorJid,
  isRealWhatsappChannelJid,
  isRealWhatsappGroupJid,
  mergeMirrorConfigPreservingRealSources,
  reconcileMirrorConfigWithWhatsapp,
  saveMirrorConfigToDisk,
  type WhatsappDiscoveredChannelLike,
  type WhatsappDiscoveredGroupLike,
} from './server-utils/whatsappMirrorConfigStore.ts';
import {
  isTelegramGroupReady,
  sanitizeBotConfigForClient,
} from './server-utils/telegramGroupSender.ts';
import {
  sanitizeOfferImageUrl,
  stripBase64Images,
} from './server-utils/httpCompression.ts';
import type {AppStateSnapshot, BotConfig} from './src/types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT) || 8080;
const SERVER_BOOT_ID = crypto.randomUUID();
const DATA_DIR = resolveSafeDataDir(__dirname);

const customerWatchesDb = loadCustomerWatchesDb();
const {loadState, saveState, flushStateSync} = createStatePersistence(DATA_DIR);

// --- Runtime State, Greeting Window & Lightweight Delta WebSocket Broadcast ---

const state: AppStateSnapshot = loadState();
const clients = new Set<WebSocket>();
const WS_THROTTLE_MS = 2_000;

const wsLastEmitAt = new Map<string, number>();
const wsLastSentJson = new Map<string, string>();
const wsPendingTimers = new Map<string, NodeJS.Timeout>();
const wsPendingMessages = new Map<string, {wireType: string; payload: unknown}>();

function hasOpenWsClient(): boolean {
  if (clients.size === 0) return false;
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) {
      return true;
    }
  }
  return false;
}

function sendRawWsFrame(wireType: string, payload: unknown, dedupeKey?: string): void {
  if (!hasOpenWsClient()) return;
  const sanitized = stripBase64Images(payload);
  const bodyJson = JSON.stringify(sanitized);
  if (dedupeKey && wsLastSentJson.get(dedupeKey) === bodyJson) {
    return;
  }
  if (dedupeKey) {
    wsLastSentJson.set(dedupeKey, bodyJson);
  }
  const message = JSON.stringify({
    type: wireType,
    payload: sanitized,
    timestamp: new Date().toISOString(),
  });
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(message);
    }
  }
}

function emitThrottledWsEvent(
  throttleKey: string,
  wireType: string,
  payload: unknown,
  options?: {immediate?: boolean; dedupe?: boolean},
): void {
  if (!hasOpenWsClient()) return;
  const now = Date.now();
  const lastAt = wsLastEmitAt.get(throttleKey) || 0;
  const elapsed = now - lastAt;
  const dedupeKey = options?.dedupe ? throttleKey : undefined;

  if (options?.immediate || elapsed >= WS_THROTTLE_MS) {
    const existingTimer = wsPendingTimers.get(throttleKey);
    if (existingTimer) {
      clearTimeout(existingTimer);
      wsPendingTimers.delete(throttleKey);
    }
    wsPendingMessages.delete(throttleKey);
    wsLastEmitAt.set(throttleKey, now);
    sendRawWsFrame(wireType, payload, dedupeKey);
    return;
  }

  wsPendingMessages.set(throttleKey, {wireType, payload});
  if (!wsPendingTimers.has(throttleKey)) {
    const waitMs = Math.max(250, WS_THROTTLE_MS - elapsed);
    const timer = setTimeout(() => {
      wsPendingTimers.delete(throttleKey);
      const pending = wsPendingMessages.get(throttleKey);
      wsPendingMessages.delete(throttleKey);
      if (!pending || !hasOpenWsClient()) return;
      wsLastEmitAt.set(throttleKey, Date.now());
      sendRawWsFrame(pending.wireType, pending.payload, dedupeKey);
    }, waitMs);
    timer.unref?.();
    wsPendingTimers.set(throttleKey, timer);
  }
}

function compactLogEntry(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null;
  const entry = raw as Record<string, unknown>;
  const compact: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(entry)) {
    if (key === 'imageUrl' || key === 'mediaUrl') {
      const cleanUrl = sanitizeOfferImageUrl(val);
      if (cleanUrl) compact[key] = cleanUrl;
      continue;
    }
    if (typeof val === 'string') {
      if (/^data:image\//i.test(val)) continue;
      compact[key] = val.length > 220 ? `${val.slice(0, 217)}...` : val;
    } else if (
      typeof val === 'number' ||
      typeof val === 'boolean' ||
      val === null
    ) {
      compact[key] = val;
    } else if (Array.isArray(val) && val.length <= 6) {
      compact[key] = val.map((item) =>
        typeof item === 'string' ? item.slice(0, 120) : item,
      );
    }
  }
  return compact;
}

function broadcast(type: string, payload: unknown) {
  // Never serialize or emit anything over WebSocket when no admin/client panel is open
  if (!hasOpenWsClient()) return;

  // Never push full group caches over WebSocket — send tiny counter/active-group delta only
  if (type === 'whatsappDirect:groups') {
    const obj = (payload && typeof payload === 'object' ? payload : {}) as {
      groups?: unknown[];
      count?: number;
      activeGroupJid?: string;
      activeGroupName?: string;
    };
    const count =
      typeof obj.count === 'number'
        ? obj.count
        : Array.isArray(obj.groups)
          ? obj.groups.length
          : 0;
    emitThrottledWsEvent(
      'whatsappDirect:groupsUpdated',
      'whatsappDirect:groupsUpdated',
      {
        count,
        activeGroupJid: obj.activeGroupJid || '',
        activeGroupName: obj.activeGroupName || '',
      },
      {dedupe: true},
    );
    return;
  }

  // Never push full log arrays — emit a single throttled (>=2s) summarized log line
  if (type === 'groupForwardLog:synced' || type === 'whatsappMirrorLog:synced') {
    const stream = type === 'groupForwardLog:synced' ? 'groupForward' : 'whatsappMirror';
    const arr = Array.isArray(payload) ? payload : [];
    emitThrottledWsEvent(
      `log:${stream}`,
      'log:delta',
      {
        stream,
        totalCount: arr.length,
        latest: arr.length > 0 ? compactLogEntry(arr[0]) : null,
      },
      {dedupe: true},
    );
    return;
  }

  // Never push full product/deal/coupon/alert/state arrays — emit lightweight invalidation deltas
  if (
    type === 'products:synced' ||
    type === 'announcedDeals:synced' ||
    type === 'coupons:synced' ||
    type === 'alerts:synced' ||
    type === 'state:synced'
  ) {
    const scope =
      type === 'products:synced'
        ? 'products'
        : type === 'announcedDeals:synced'
          ? 'deals'
          : type === 'coupons:synced'
            ? 'coupons'
            : type === 'alerts:synced'
              ? 'alerts'
              : 'all';
    const count = Array.isArray(payload)
      ? payload.length
      : type === 'state:synced'
        ? state.announcedDeals.length
        : 0;
    emitThrottledWsEvent(
      `state:${scope}`,
      'state:delta',
      {
        scope,
        count,
        dealsCount: state.announcedDeals.length,
        productsCount: state.products.length,
        couponsCount: state.coupons.length,
        updatedAt: new Date().toISOString(),
      },
    );
    return;
  }

  if (type === 'whatsappQueue:synced') {
    emitThrottledWsEvent('whatsappQueue:synced', 'whatsappQueue:synced', payload, {
      dedupe: true,
    });
    return;
  }

  if (type === 'whatsappDirect:status') {
    const statusObj = (payload && typeof payload === 'object' ? payload : {}) as Record<
      string,
      unknown
    >;
    const minimalStatus = {
      status: statusObj.status,
      connected: Boolean(statusObj.connected),
      connectedPhone: statusObj.connectedPhone ?? null,
      connectedName: statusObj.connectedName ?? null,
      connectedAt: statusObj.connectedAt ?? null,
      groupsCount: typeof statusObj.groupsCount === 'number' ? statusObj.groupsCount : 0,
      lastError: statusObj.lastError ?? null,
      activeGroupJid: statusObj.activeGroupJid ?? '',
      activeGroupName: statusObj.activeGroupName ?? '',
    };
    emitThrottledWsEvent('whatsappDirect:status', 'whatsappDirect:status', minimalStatus, {
      dedupe: true,
    });
    return;
  }

  const safePayload =
    (type === 'bot:updated' || type === 'botConfig:synced') && payload && typeof payload === 'object'
      ? sanitizeBotConfigForClient(payload as BotConfig)
      : payload;

  emitThrottledWsEvent(`evt:${type}`, type, safePayload);
}

function applyFirstPeriodGreeting(
  rawMessage: string,
  nowDate = new Date(),
): {message: string; periodKeyToCommit: string | null} {
  const {periodKey, greetingPrefix} = getBrasiliaGreetingWindow(nowDate);
  if (state.botConfig.lastGreetingPeriodKey === periodKey) {
    return {message: rawMessage, periodKeyToCommit: null};
  }
  return {
    message: `${greetingPrefix}\n\n${rawMessage}`,
    periodKeyToCommit: periodKey,
  };
}

function commitPeriodGreetingSent(periodKey: string | null): void {
  if (!periodKey) return;
  if (state.botConfig.lastGreetingPeriodKey === periodKey) return;
  state.botConfig = {
    ...state.botConfig,
    lastGreetingPeriodKey: periodKey,
  };
  saveState(state);
}

// --- Domain Engines (Acyclic Dependency Wiring) ---

const {dispatchTargetPriceEmailAlert, dispatchOptionalWebhook} = createAlertDispatcher({
  dataDir: DATA_DIR,
  getState: () => state,
  applyFirstPeriodGreeting,
  commitPeriodGreetingSent,
});

let whatsappEngine!: WhatsappDispatchEngine;

const radarEngine = createRadarDealsEngine({
  getState: () => state,
  saveState,
  broadcast,
  forwardDealsToWhatsappGroup: (deals, opts) =>
    whatsappEngine.forwardDealsToWhatsappGroup(deals, opts),
  dispatchOptionalWebhook,
  dispatchTargetPriceEmailAlert,
});

whatsappEngine = createWhatsappDispatchEngine({
  getState: () => state,
  saveState,
  broadcast,
  applyFirstPeriodGreeting,
  commitPeriodGreetingSent,
  resolveVerifiedImageForDeal: (deal) => radarEngine.resolveVerifiedImageForDeal(deal),
  searchProductAcrossConfiguredStores: (q) => radarEngine.searchProductAcrossConfiguredStores(q),
  refreshStoreCoupons: async () => (await radarEngine.refreshStoreCoupons()).coupons,
});

const MAX_PUBLIC_ANNOUNCED_DEALS = 30;
const MAX_PUBLIC_ANNOUNCED_DEALS_HARD_CAP = 50;
const MAX_PUBLIC_PRODUCTS = 40;
const MAX_PUBLIC_PRODUCT_HISTORY = 10;
const MAX_PUBLIC_ALERTS = 20;
const MAX_PUBLIC_LOGS = 15;

function resolveDirectPublicImageUrl(raw: unknown): string {
  const clean = sanitizeOfferImageUrl(raw);
  if (!clean) return '';
  if (clean.startsWith('/api/image-proxy?')) {
    try {
      const parsed = new URL(clean, 'http://localhost');
      const original = parsed.searchParams.get('url');
      if (original && /^https?:\/\//i.test(original)) {
        return sanitizeOfferImageUrl(original);
      }
    } catch {
      return '';
    }
  }
  return clean;
}

function getPublicStatePayload(options?: {dealsLimit?: number; dealsPage?: number}): AppStateSnapshot {
  const requestedLimit =
    typeof options?.dealsLimit === 'number' && Number.isFinite(options.dealsLimit)
      ? Math.round(options.dealsLimit)
      : MAX_PUBLIC_ANNOUNCED_DEALS;
  const effectiveDealsLimit = Math.max(
    1,
    Math.min(MAX_PUBLIC_ANNOUNCED_DEALS_HARD_CAP, requestedLimit),
  );
  const effectiveDealsPage =
    typeof options?.dealsPage === 'number' && Number.isFinite(options.dealsPage)
      ? Math.max(1, Math.round(options.dealsPage))
      : 1;
  const dealsOffset = (effectiveDealsPage - 1) * effectiveDealsLimit;

  const sanitizedProducts = state.products.slice(0, MAX_PUBLIC_PRODUCTS).map((p) => {
    const cleanImg = resolveDirectPublicImageUrl(p.imageUrl);
    const trimmedHistory = Array.isArray(p.history)
      ? p.history.slice(-MAX_PUBLIC_PRODUCT_HISTORY)
      : [];
    return {
      ...p,
      imageUrl: cleanImg,
      history: trimmedHistory,
    };
  });

  const seenDealIds = new Set<string>();
  const sanitizedDeals = state.announcedDeals
    .filter((d) => {
      if (!d?.id || seenDealIds.has(d.id)) return false;
      seenDealIds.add(d.id);
      return true;
    })
    .slice(dealsOffset, dealsOffset + effectiveDealsLimit)
    .map((d) => {
      const cleanImg = resolveDirectPublicImageUrl(d.imageUrl);
      return cleanImg === d.imageUrl ? d : {...d, imageUrl: cleanImg};
    });

  const compactDealFeedMeta = state.dealFeedMeta
    ? {
        ...state.dealFeedMeta,
        recentCycleReports: Array.isArray(state.dealFeedMeta.recentCycleReports)
          ? state.dealFeedMeta.recentCycleReports.slice(0, 3)
          : undefined,
      }
    : undefined;

  return stripBase64Images({
    ...state,
    products: sanitizedProducts,
    announcedDeals: sanitizedDeals,
    dealFeedMeta: compactDealFeedMeta,
    alerts: (state.alerts || []).slice(0, MAX_PUBLIC_ALERTS),
    publishedProductHistory: [],
    groupForwardLog: (state.groupForwardLog || []).slice(0, MAX_PUBLIC_LOGS),
    whatsappMirrorLog: (state.whatsappMirrorLog || []).slice(0, MAX_PUBLIC_LOGS),
    botConfig: sanitizeBotConfigForClient(state.botConfig),
    whatsappQueueStatus: whatsappEngine.getWhatsappQueueStatus(),
  });
}

// Prune any expired or invalid deals immediately on boot
radarEngine.pruneExpiredAndInvalidDeals(false);

// --- Express, WebSocket & Background Scheduler ---

async function startServer() {
  // Hydrate stores:config, bot:panel:config, telegram:config and whatsapp:mirror:config from Upstash Redis BEFORE serving requests or running Radar
  try {
    const [redisStores, redisBotPanel, redisTelegram, redisMirrorConfig] = await Promise.all([
      loadStoresConfigFromRedis(),
      loadBotPanelConfigFromRedis(),
      loadTelegramConfigFromRedis(),
      loadWhatsappMirrorConfigFromRedis(),
    ]);
    const envBotDefaults = resolveBotIntegrationEnvDefaults();
    if (redisStores && redisStores.length > 0) {
      state.stores = mergeStoresWithRedisPriority(state.stores, redisStores);
      for (const store of state.stores) {
        radarEngine.refreshAffiliateLinksForStore(store);
      }
      const activeStoreIds = new Set(state.stores.filter((s) => s.active).map((s) => s.id));
      state.coupons = state.coupons.filter((c) => activeStoreIds.has(c.storeId));
      state.couponMeta = buildCouponMeta(state.stores, Date.now());
      radarEngine.pruneExpiredAndInvalidDeals(false);
      const inactiveNames = state.stores.filter((s) => !s.active).map((s) => s.name);
      console.log(
        `[RedisConfig] stores:config carregado do Upstash Redis (${state.stores.length} lojas · ${activeStoreIds.size} ativas${inactiveNames.length > 0 ? ` · pausadas: ${inactiveNames.join(', ')}` : ''}).`,
      );
    }
    if (redisBotPanel) {
      state.botConfig = applyPersistedBotPanelConfig(state.botConfig, redisBotPanel);
      console.log(
        `[RedisConfig] bot:panel:config carregado do Upstash Redis (webhook=${state.botConfig.whatsappWebhookUrl ? 'definido' : 'vazio'}, groupJid=${state.botConfig.whatsappGroupJid ? 'definido' : 'vazio'}).`,
      );
    }
    if (redisMirrorConfig) {
      const mergedMirror = mergeMirrorConfigPreservingRealSources(
        {
          targetGroupJid: state.botConfig.whatsappGroupJid || '',
          targetGroupName: state.botConfig.whatsappGroupName || DEFAULT_MIRROR_TARGET_GROUP_NAME,
          whatsappTemplate: state.botConfig.whatsappTemplate,
          groupMirror: state.botConfig.whatsappGroupMirror || DEFAULT_WHATSAPP_GROUP_MIRROR_CONFIG,
          channelMirror:
            state.botConfig.whatsappChannelMirror || DEFAULT_WHATSAPP_CHANNEL_MIRROR_CONFIG,
          updatedAt: new Date().toISOString(),
        },
        redisMirrorConfig,
      );
      state.botConfig = {
        ...state.botConfig,
        ...(mergedMirror.targetGroupJid ? {whatsappGroupJid: mergedMirror.targetGroupJid} : {}),
        ...(mergedMirror.targetGroupName ? {whatsappGroupName: mergedMirror.targetGroupName} : {}),
        whatsappGroupMirror: mergedMirror.groupMirror,
        whatsappChannelMirror: mergedMirror.channelMirror,
      };
      saveMirrorConfigToDisk(DATA_DIR, mergedMirror);
      const realGroupsCount = mergedMirror.groupMirror.sourceGroups.filter((g) =>
        isRealWhatsappGroupJid(g.jid),
      ).length;
      const realChannelsCount = mergedMirror.channelMirror.sourceChannels.filter((c) =>
        isRealWhatsappChannelJid(c.jid),
      ).length;
      console.log(
        `[RedisConfig] whatsapp:mirror:config carregado do Upstash Redis (grupos reais=${realGroupsCount}/${mergedMirror.groupMirror.sourceGroups.length} · canais @newsletter reais=${realChannelsCount}/${mergedMirror.channelMirror.sourceChannels.length} · destino="${mergedMirror.targetGroupName}").`,
      );
    }
    state.botConfig = applyPersistedTelegramConfig(
      state.botConfig,
      redisTelegram,
      envBotDefaults,
    );
    console.log(
      `[RedisConfig] telegram:config hidratado (origem=${redisTelegram ? 'Upstash Redis' : envBotDefaults.hasEnvTelegramBotToken || envBotDefaults.hasEnvTelegramChatId ? 'Env Fallback' : 'local/vazio'} | ativo=${state.botConfig.telegramGroupEnabled ? 'sim' : 'não'} | token=${state.botConfig.telegramBotTokenConfigured ? 'OK' : 'vazio'} | chatId=${state.botConfig.telegramChatId || 'vazio'}).`,
    );
    if (redisStores || redisBotPanel || redisTelegram || redisMirrorConfig) {
      saveState(state);
    }
  } catch (err) {
    console.warn(
      '[RedisConfig] Falha não-fatal ao hidratar configurações do Upstash Redis no boot:',
      err instanceof Error ? err.message : String(err),
    );
  }

  const app = express();
  app.set('trust proxy', 1);
  app.set('etag', 'weak');

  // Enable Brotli + Gzip compression (compression@1.8 supports both br & gzip) before static files and routes
  app.use(compression({threshold: 512}));

  const isProduction = process.env.NODE_ENV === 'production';
  const distPath = path.resolve(__dirname, 'dist');

  // Serve built Vite static files with Cloudflare-compatible caching (immutable for hashed /assets/*, 7d default)
  if (isProduction) {
    app.use(
      express.static(distPath, {
        maxAge: '7d',
        etag: true,
        lastModified: true,
        fallthrough: true,
        setHeaders: (res, filePath) => {
          const normalized = filePath.replace(/\\/g, '/');
          if (normalized.includes('/assets/')) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else if (
            normalized.endsWith('/sw.js') ||
            normalized.endsWith('/registerSW.js') ||
            normalized.endsWith('/dev-sw.js')
          ) {
            res.setHeader('Cache-Control', 'no-cache, must-revalidate');
          } else if (normalized.endsWith('/index.html')) {
            // Allow ETag/304 conditional revalidation via browser & Cloudflare without trapping deploys
            res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
          }
        },
      }),
    );
  }

  app.use(express.json({limit: '2mb'}));
  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction,
    ) => {
      if (
        err instanceof SyntaxError &&
        'status' in err &&
        (err as {status?: number}).status === 400
      ) {
        res.status(400).json({error: 'Corpo JSON inválido na requisição.'});
        return;
      }
      next(err);
    },
  );

  // Conditional revalidation for HTML & Service Worker (avoids unnecessary no-store blocking Cloudflare ETag/304)
  app.use((req, res, next) => {
    const p = req.path || '';
    if (p === '/sw.js' || p === '/dev-sw.js' || p === '/registerSW.js') {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    } else if (p === '/index.html' || p === '/') {
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
    }
    next();
  });

  // Ultra-lightweight healthcheck for Render / uptime monitors (no Redis, no heavy logic)
  app.get('/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).type('text/plain').send('ok');
  });

  // Register modular HTTP routes by domain
  const {verifyAdminRequest, verifyAuthenticatedCustomer} = registerAuthRoutes(app, {
    dataDir: DATA_DIR,
    rootDir: __dirname,
    getBotConfig: () => state.botConfig,
  });

  const {
    upgradeActiveMlDealsToOfficialShortLinks,
    scanActiveCustomerPriceWatches,
    isScanningCustomerWatches,
  } = registerCatalogRadarRoutes(app, {
    getState: () => state,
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
  });

  function broadcastLiveWhatsappGroupsSnapshot(
    fallbackGroups?: WhatsappDiscoveredGroupLike[],
  ): void {
    const cached = getCachedWhatsappDirectGroups();
    const count = cached.length > 0 ? cached.length : (fallbackGroups || []).length;
    broadcast('whatsappDirect:groups', {
      count,
      activeGroupJid: String(state.botConfig.whatsappGroupJid || '').trim(),
      activeGroupName:
        String(state.botConfig.whatsappGroupName || '').trim() || DEFAULT_MIRROR_TARGET_GROUP_NAME,
    });
  }

  function kickstartWhatsappQueueIfReady(): void {
    if (!isWhatsappDirectConnected()) return;
    if (!state.botConfig.whatsappGroupJid) return;
    if (state.botConfig.autoForwardAllDealsToGroup !== false) {
      const fifteenMinAgo = Date.now() - 15 * 60 * 1000;
      const existingIds = new Set((state.groupForwardLog || []).map((e) => e.dealId));
      const recentUnforwarded = state.announcedDeals
        .filter((d) => !existingIds.has(d.id) && new Date(d.announcedAt).getTime() >= fifteenMinAgo)
        .slice(0, 3);
      if (recentUnforwarded.length > 0) {
        void whatsappEngine.forwardDealsToWhatsappGroup(recentUnforwarded);
      }
      whatsappEngine.requeuePendingGroupDealsOnReady({forceResetRetries: true});
    }
    const qMeta = whatsappEngine.getQueueRuntimeMeta();
    if (qMeta.pendingCount > 0 && !qMeta.isWorkerRunning) {
      void whatsappEngine.runWhatsappGroupQueueWorker();
    }
  }

  let isReconcilingMirrors = false;
  async function reconcileMirrorSourcesWithWhatsapp(opts?: {
    liveGroups?: WhatsappDiscoveredGroupLike[];
    liveChannels?: WhatsappDiscoveredChannelLike[];
  }): Promise<void> {
    if (!opts?.liveGroups && !opts?.liveChannels && !isWhatsappDirectConnected()) return;
    if (isReconcilingMirrors && !opts?.liveGroups && !opts?.liveChannels) return;

    const shouldFetchMissing = !opts?.liveGroups && !opts?.liveChannels;
    if (shouldFetchMissing) isReconcilingMirrors = true;
    try {
      const currentGroupMirror =
        state.botConfig.whatsappGroupMirror || DEFAULT_WHATSAPP_GROUP_MIRROR_CONFIG;
      const currentChannelMirror =
        state.botConfig.whatsappChannelMirror || DEFAULT_WHATSAPP_CHANNEL_MIRROR_CONFIG;

      // Attempt to resolve any pending channel that already has an inviteCode saved
      const resolvedByInvite: WhatsappDiscoveredChannelLike[] = [];
      if (isWhatsappDirectConnected()) {
        for (const ch of currentChannelMirror.sourceChannels) {
          if (isPendingMirrorJid(ch.jid) && ch.inviteCode) {
            try {
              const res = await resolveWhatsappDirectChannel(ch.inviteCode, true);
              if (res.ok && res.channel) {
                resolvedByInvite.push(res.channel);
              }
            } catch {
              // Non-fatal: keep saved pending entry
            }
          }
        }
      }

      const liveGroups =
        opts?.liveGroups !== undefined
          ? opts.liveGroups
          : isWhatsappDirectConnected()
            ? await listWhatsappDirectGroups({forceRefresh: false}).catch(() => [])
            : [];
      const fetchedChannels =
        opts?.liveChannels !== undefined
          ? opts.liveChannels
          : isWhatsappDirectConnected()
            ? await listWhatsappDirectChannels(currentChannelMirror.sourceChannels).catch(() => [])
            : [];
      const liveChannelsMap = new Map<string, WhatsappDiscoveredChannelLike>();
      for (const ch of [...fetchedChannels, ...resolvedByInvite]) {
        if (ch?.id) liveChannelsMap.set(ch.id, ch);
      }
      const liveChannels = Array.from(liveChannelsMap.values());

      const result = reconcileMirrorConfigWithWhatsapp({
        targetGroupJid: state.botConfig.whatsappGroupJid || '',
        targetGroupName: state.botConfig.whatsappGroupName || DEFAULT_MIRROR_TARGET_GROUP_NAME,
        groupMirror: currentGroupMirror,
        channelMirror: currentChannelMirror,
        liveGroups,
        liveChannels,
      });

      if (result.changed) {
        state.botConfig = {
          ...state.botConfig,
          whatsappGroupJid: result.targetGroupJid,
          whatsappGroupName: result.targetGroupName,
          whatsappGroupMirror: result.groupMirror,
          whatsappChannelMirror: result.channelMirror,
        };
        saveState(state);
        const mirrorPayload = {
          targetGroupJid: result.targetGroupJid,
          targetGroupName: result.targetGroupName,
          whatsappTemplate: state.botConfig.whatsappTemplate,
          groupMirror: result.groupMirror,
          channelMirror: result.channelMirror,
          updatedAt: new Date().toISOString(),
        };
        saveMirrorConfigToDisk(DATA_DIR, mirrorPayload);
        void saveWhatsappMirrorConfigToRedis(mirrorPayload, {explicitUserEdit: false}).catch(
          () => {},
        );
        broadcast('bot:updated', state.botConfig);
        if (result.fallbackToDefaultTarget) {
          console.warn(
            `[${formatBrasiliaTimestamp()}] [WhatsApp Bootstrap] Grupo salvo estava vazio ou inválido; fallback automático ativado para "${result.targetGroupName}" (${result.targetGroupJid}).`,
          );
        }
        if (result.matchedTarget && result.targetGroupJid) {
          kickstartWhatsappQueueIfReady();
        }
      }

      if (result.changed || shouldFetchMissing) {
        const linkedGroupNames = result.groupMirror.sourceGroups
          .filter((g) => isRealWhatsappGroupJid(g.jid))
          .map((g) => `${g.subject} (${g.jid})`)
          .join(', ');
        const linkedChannelNames = result.channelMirror.sourceChannels
          .filter((c) => isRealWhatsappChannelJid(c.jid))
          .map((c) => `${c.name} (${c.jid})`)
          .join(', ');
        console.log(
          `[${formatBrasiliaTimestamp()}] [MirrorSync] Auto-reconciliação concluída: destino="${result.targetGroupName}" (${result.targetGroupJid ? 'OK' : 'aguardando'}) · grupos vinculados=${result.linkedGroupCount}/${result.groupMirror.sourceGroups.length} (+${result.matchedGroupCount}) · canais vinculados=${result.linkedChannelCount}/${result.channelMirror.sourceChannels.length} (+${result.matchedChannelCount})`,
        );
        if (linkedGroupNames) {
          console.log(`[MirrorSync] Grupos ativos: ${linkedGroupNames}`);
        }
        if (linkedChannelNames) {
          console.log(`[MirrorSync] Canais @newsletter ativos: ${linkedChannelNames}`);
        } else if (result.pendingChannelCount > 0) {
          const pendingNames = result.channelMirror.sourceChannels
            .filter((c) => isPendingMirrorJid(c.jid))
            .map((c) => c.name)
            .join(', ');
          console.log(
            `[MirrorSync] Canais aguardando JID @newsletter (${result.pendingChannelCount} pendentes — adicione o link do canal no painel para vincular definitivamente no Redis): ${pendingNames}`,
          );
        }
      }

      if (liveGroups.length > 0) {
        broadcastLiveWhatsappGroupsSnapshot(liveGroups);
      }

      const activeChannelJids = (
        state.botConfig.whatsappChannelMirror?.sourceChannels || []
      )
        .map((c) => c.jid)
        .filter((jid) => isRealWhatsappChannelJid(jid));
      if (
        state.botConfig.whatsappChannelMirror?.enabled &&
        activeChannelJids.length > 0 &&
        isWhatsappDirectConnected()
      ) {
        void subscribeWhatsappDirectChannels(activeChannelJids);
      }
    } catch (err) {
      console.warn(
        `[${formatBrasiliaTimestamp()}] [MirrorSync] Falha ao reconciliar grupos/canais no WhatsApp:`,
        err instanceof Error ? err.message : err,
      );
    } finally {
      if (shouldFetchMissing) isReconcilingMirrors = false;
    }
  }

  const {runAutomaticDiagnosticLogCleanup} = registerBotWhatsappAdminRoutes(app, {
    rootDir: __dirname,
    dataDir: DATA_DIR,
    serverBootId: SERVER_BOOT_ID,
    getState: () => state,
    saveState,
    broadcast,
    getWsClientCount: () => clients.size,
    applyFirstPeriodGreeting,
    commitPeriodGreetingSent,
    verifyAdminRequest,
    radarEngine,
    whatsappEngine,
    reconcileMirrorSourcesWithWhatsapp,
  });

  registerFlightsRoutes(app, {
    getState: () => state,
    saveState,
    broadcast,
    buildAffiliateUrl,
    dispatchOptionalWebhook,
  });

  // HTTP + WebSocket Server (with perMessageDeflate compression and lightweight handshake)
  const server = http.createServer(app);
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: {
      threshold: 256,
    },
  });

  server.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url || '/', 'http://localhost').pathname;
    if (pathname === '/ws') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    }
  });

  wss.on('connection', (ws) => {
    clients.add(ws);
    // Lightweight handshake only — never dump full state/caches over WebSocket
    ws.send(
      JSON.stringify({
        type: 'ws:ready',
        payload: {
          serverBootId: SERVER_BOOT_ID,
          dealsCount: state.announcedDeals.length,
          productsCount: state.products.length,
          couponsCount: state.coupons.length,
          whatsappQueueStatus: whatsappEngine.getWhatsappQueueStatus(),
        },
        timestamp: new Date().toISOString(),
      }),
    );

    ws.on('close', () => {
      clients.delete(ws);
    });
    ws.on('error', () => {
      clients.delete(ws);
    });
  });

  // Startup tasks: live coupon verification, deal URL repair & ML shortlink upgrade
  const hasOnlyLiveCoupons =
    state.coupons.length > 0 &&
    state.coupons.every((c) => c.verificationSource === 'google_search');
  if (
    !hasOnlyLiveCoupons ||
    !state.couponMeta?.nextRefreshAt ||
    Date.now() >= new Date(state.couponMeta.nextRefreshAt).getTime()
  ) {
    void radarEngine.refreshStoreCoupons();
  }

  const initialNextDealPublishMs = state.dealFeedMeta?.nextPublishAt
    ? new Date(state.dealFeedMeta.nextPublishAt).getTime()
    : 0;
  if (state.announcedDeals.some((d) => isStoreSearchUrl(d.rawUrl))) {
    void radarEngine.repairSearchUrlAnnouncedDeals();
  } else {
    radarEngine.markInitialDealUrlRepairComplete();
    if (state.announcedDeals.length === 0 || Date.now() >= initialNextDealPublishMs) {
      void radarEngine.publishScheduledDealBatch();
    }
  }

  if (isMlSessionConnected()) {
    void upgradeActiveMlDealsToOfficialShortLinks();
  }

  // WhatsApp direct connection lifecycle, mirror listeners & fatal watchdog exit handler
  let lastWaConnectedState = false;
  let waConnectRetryTimers: NodeJS.Timeout[] = [];

  function clearWaConnectRetryTimers(): void {
    for (const t of waConnectRetryTimers) {
      clearTimeout(t);
    }
    waConnectRetryTimers = [];
  }

  async function runBackendWhatsappBootstrapOnConnect(attemptLabel: string): Promise<void> {
    if (!isWhatsappDirectConnected()) return;
    await reconcileMirrorSourcesWithWhatsapp();
    const cachedGroups = getCachedWhatsappDirectGroups();
    if (cachedGroups.length > 0) {
      broadcastLiveWhatsappGroupsSnapshot(cachedGroups);
    }
    if (state.botConfig.whatsappGroupJid) {
      kickstartWhatsappQueueIfReady();
    } else {
      console.warn(
        `[${formatBrasiliaTimestamp()}] [WhatsApp Bootstrap] (${attemptLabel}) Nenhum grupo de destino resolvido ainda (grupos carregados=${cachedGroups.length}).`,
      );
    }
    const chCfg = state.botConfig.whatsappChannelMirror || DEFAULT_WHATSAPP_CHANNEL_MIRROR_CONFIG;
    const realChannelJids = chCfg.sourceChannels
      .map((c) => c.jid)
      .filter((jid) => isRealWhatsappChannelJid(jid));
    if (chCfg.enabled && realChannelJids.length > 0) {
      void subscribeWhatsappDirectChannels(realChannelJids);
    }
  }

  setWhatsappDirectStatusListener((waStatus) => {
    broadcast('whatsappDirect:status', {
      status: waStatus.status,
      connected: waStatus.connected,
      connectedPhone: waStatus.connectedPhone,
      connectedName: waStatus.connectedName,
      connectedAt: waStatus.connectedAt,
      groupsCount: waStatus.groupsCount,
      lastError: waStatus.lastError,
      activeGroupJid: String(state.botConfig.whatsappGroupJid || '').trim(),
      activeGroupName:
        String(state.botConfig.whatsappGroupName || '').trim() || DEFAULT_MIRROR_TARGET_GROUP_NAME,
    });
    const justConnected = waStatus.connected && !lastWaConnectedState;
    lastWaConnectedState = waStatus.connected;

    if (!waStatus.connected) {
      clearWaConnectRetryTimers();
      return;
    }

    if (justConnected) {
      clearWaConnectRetryTimers();
      console.log(
        `[${formatBrasiliaTimestamp()}] [WhatsApp Bootstrap] Conexão aberta no backend — carregando grupos automaticamente e resolvendo destino sem depender do frontend...`,
      );
      void runBackendWhatsappBootstrapOnConnect('imediato');

      // Automatic backend retries if Baileys is still finishing app-state sync right after socket open
      for (const delayMs of [3_000, 8_000, 18_000]) {
        const timer = setTimeout(() => {
          if (!isWhatsappDirectConnected()) return;
          const cached = getCachedWhatsappDirectGroups();
          const hasValidTarget =
            Boolean(state.botConfig.whatsappGroupJid) &&
            cached.some((g) => g.id === state.botConfig.whatsappGroupJid);
          const hasPendingGroups = (
            state.botConfig.whatsappGroupMirror?.sourceGroups || []
          ).some((g) => isPendingMirrorJid(g.jid));
          const hasPendingChannels = (
            state.botConfig.whatsappChannelMirror?.sourceChannels || []
          ).some((c) => isPendingMirrorJid(c.jid));
          if (cached.length === 0 || !hasValidTarget || hasPendingGroups || hasPendingChannels) {
            void runBackendWhatsappBootstrapOnConnect(`retry+${delayMs / 1000}s`);
          }
        }, delayMs);
        waConnectRetryTimers.push(timer);
      }
    }
  });

  setWhatsappDirectChannelDiscoveredListener((discoveredChannel) => {
    void reconcileMirrorSourcesWithWhatsapp({liveChannels: [discoveredChannel]});
  });

  setWhatsappDirectIncomingGroupMessageListener((incomingMsg) =>
    whatsappEngine.handleIncomingGroupMessageForMirror(incomingMsg),
  );

  setWhatsappDirectIncomingChannelMessageListener((incomingChannelMsg) =>
    whatsappEngine.handleIncomingChannelMessageForMirror(incomingChannelMsg),
  );

  setWhatsappFatalExitHandler((reason) => {
    console.warn(
      `[${formatBrasiliaTimestamp()}] [Server:Watchdog] Reconexão do WhatsApp pausada por proteção anti-loop/OOM (servidor HTTP mantido online sem exit(1)). Motivo: ${reason}`,
    );
    flushStateSync();
    flushCustomerWatchesSync();
  });

  void autoRestoreWhatsappDirectSession()
    .then(({restoredMeta}) => {
      if (
        restoredMeta?.groupJid &&
        !state.botConfig.whatsappGroupJid &&
        !isBotPanelConfigHydratedFromRedis()
      ) {
        state.botConfig = {
          ...state.botConfig,
          whatsappGroupJid: restoredMeta.groupJid,
          whatsappGroupName: restoredMeta.groupName || state.botConfig.whatsappGroupName,
        };
        saveState(state);
        broadcast('botConfig:synced', state.botConfig);
      }
      whatsappEngine.requeuePendingGroupDealsOnReady({forceResetRetries: true});
    })
    .catch(() => {});

  // Hydrate Mercado Livre affiliate session & meli.la link cache from Upstash Redis on boot + start 45-min keep-alive
  void initMlLinkBuilderFromRedis().catch(() => {});

  // Background scheduler timers
  let lastAutoScanMs = Date.now();
  let lastCouponDealVerifyMs = 0;
  let lastCustomerWatchScanMs = 0;
  let lastChannelSubscribeMs = 0;
  let lastChannelPollMs = 0;
  let isPollingChannels = false;
  let channelPollStartedAtMs = 0;
  let lastDiagnosticLogCleanupMs = Date.now();
  let lastDealExistenceAndImageVerifyMs = Date.now();

  const BACKGROUND_CYCLE_TIMEOUT_MS = 120_000;
  const HEARTBEAT_INTERVAL_MS = 15 * 60 * 1000;

  const runBackgroundCycleSafe = (
    label: string,
    task: () => Promise<unknown>,
    timeoutMs = BACKGROUND_CYCLE_TIMEOUT_MS,
  ): void => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Timeout global de ${Math.round(timeoutMs / 1000)}s no ciclo ${label}`));
      }, timeoutMs);
      if (typeof (timer as {unref?: () => void}).unref === 'function') {
        (timer as {unref: () => void}).unref();
      }
    });
    void Promise.race([Promise.resolve().then(task), timeoutPromise])
      .catch((err) => {
        const detail = err instanceof Error ? err.stack || err.message : String(err || 'erro');
        console.warn(`[${formatBrasiliaTimestamp()}] [Scheduler:${label}] Falha/timeout:`, detail);
      })
      .finally(() => {
        if (timer) clearTimeout(timer);
      });
  };

  const formatBrasiliaHourMin = (value: string | number | null | undefined): string => {
    if (!value) return 'nenhum';
    const ms = typeof value === 'number' ? value : new Date(value).getTime();
    if (!Number.isFinite(ms) || ms <= 0) return 'nenhum';
    try {
      return new Intl.DateTimeFormat('pt-BR', {
        timeZone: 'America/Sao_Paulo',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(new Date(ms));
    } catch {
      return new Date(ms).toISOString().slice(11, 16);
    }
  };

  const logBotHeartbeat = (): void => {
    try {
      const queueMeta = whatsappEngine.getQueueRuntimeMeta();
      const botActiveNow = state.botConfig.enabled && isWithinBotSchedule(state.botConfig);
      const waConnected = isWhatsappDirectConnected();
      const tgReady = isTelegramGroupReady(state.botConfig);
      const lastSendLabel = formatBrasiliaHourMin(queueMeta.lastSentAt);
      console.log(
        `[${formatBrasiliaTimestamp()}] [HEARTBEAT] Bot ${botActiveNow ? 'ativo' : 'pausado'} | Fila: ${queueMeta.pendingCount} (espelho: ${queueMeta.mirrorIngressPendingCount}) | Último envio: ${lastSendLabel} | WA: ${waConnected ? 'conectado' : 'desconectado'} | TG: ${tgReady ? 'ativo' : 'inativo'}`,
      );
    } catch (err) {
      console.warn(
        `[${formatBrasiliaTimestamp()}] [HEARTBEAT] Falha ao emitir status:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  };

  runAutomaticDiagnosticLogCleanup(true);
  radarEngine.pruneExpiredAndInvalidDeals(true);
  const bootVerifyTimer = setTimeout(() => {
    lastDealExistenceAndImageVerifyMs = Date.now();
    runBackgroundCycleSafe('verifyAndHealActiveDealsAndImages:boot', () =>
      radarEngine.verifyAndHealActiveDealsAndImages(),
    );
  }, 45_000);
  if (typeof bootVerifyTimer.unref === 'function') {
    bootVerifyTimer.unref();
  }

  const heartbeatTimer = setInterval(logBotHeartbeat, HEARTBEAT_INTERVAL_MS);
  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  setInterval(() => {
    try {
      // 1. Always enforce 3-hour deal TTL & active discount verification
      radarEngine.pruneExpiredAndInvalidDeals(true);

      // 1a. Periodically enforce diagnostic log retention & verify deal existence/images
      if (Date.now() - lastDiagnosticLogCleanupMs >= 5 * 60 * 1000) {
        lastDiagnosticLogCleanupMs = Date.now();
        runAutomaticDiagnosticLogCleanup(false);
      }
      if (Date.now() - lastDealExistenceAndImageVerifyMs >= 4 * 60 * 1000) {
        lastDealExistenceAndImageVerifyMs = Date.now();
        runBackgroundCycleSafe('verifyAndHealActiveDealsAndImages', () =>
          radarEngine.verifyAndHealActiveDealsAndImages(),
        );
      }

      const botActiveNow = state.botConfig.enabled && isWithinBotSchedule(state.botConfig);

      // 1b. Resume any queued or stalled WhatsApp/Telegram dispatches whenever active
      whatsappEngine.tickWhatsappQueue(botActiveNow);

      // 1c. Keep WhatsApp Channel (@newsletter) live subscriptions renewed & run periodic fallback poll
      const channelMirrorCfg =
        state.botConfig.whatsappChannelMirror || DEFAULT_WHATSAPP_CHANNEL_MIRROR_CONFIG;
      const realChannelJids = channelMirrorCfg.sourceChannels
        .map((c) => c.jid)
        .filter((jid) => isRealWhatsappChannelJid(jid));
      if (
        botActiveNow &&
        channelMirrorCfg.enabled &&
        realChannelJids.length > 0 &&
        isWhatsappDirectConnected()
      ) {
        const channelJids = realChannelJids;
        const nowMs = Date.now();
        if (nowMs - lastChannelSubscribeMs >= 4 * 60 * 1000) {
          lastChannelSubscribeMs = nowMs;
          runBackgroundCycleSafe(
            'subscribeWhatsappDirectChannels',
            () => subscribeWhatsappDirectChannels(channelJids),
            60_000,
          );
        }
        if (
          isPollingChannels &&
          channelPollStartedAtMs > 0 &&
          nowMs - channelPollStartedAtMs > BACKGROUND_CYCLE_TIMEOUT_MS
        ) {
          console.warn(
            `[${formatBrasiliaTimestamp()}] [WhatsApp Channels] Lock de polling preso (>2min); liberando flag.`,
          );
          isPollingChannels = false;
          channelPollStartedAtMs = 0;
        }
        if (!isPollingChannels && nowMs - lastChannelPollMs >= 45 * 1000) {
          isPollingChannels = true;
          channelPollStartedAtMs = nowMs;
          const sinceSec = Math.floor((nowMs - 5 * 60 * 1000) / 1000);
          lastChannelPollMs = nowMs;
          let pollTimer: ReturnType<typeof setTimeout> | null = null;
          void Promise.race([
            pollWhatsappDirectChannels(channelJids, sinceSec),
            new Promise<void>((resolve) => {
              pollTimer = setTimeout(resolve, 60_000);
            }),
          ])
            .catch((err) => {
              console.warn(
                `[${formatBrasiliaTimestamp()}] [WhatsApp Channels] Erro no polling:`,
                err instanceof Error ? err.message : String(err),
              );
            })
            .finally(() => {
              if (pollTimer) clearTimeout(pollTimer);
              isPollingChannels = false;
              channelPollStartedAtMs = 0;
            });
        }
      }

      const schedulerStatus = radarEngine.getSchedulerStatus();

      // 2. Automatically publish new real deals every 5 minutes (lock auto-expires after 3 minutes)
      const nextDealPublishMs = state.dealFeedMeta?.nextPublishAt
        ? new Date(state.dealFeedMeta.nextPublishAt).getTime()
        : 0;
      if (
        botActiveNow &&
        (!schedulerStatus.isPublishingScheduledDeals ||
          (schedulerStatus.isPublishingScheduledDealsStartedAtMs > 0 &&
            Date.now() - schedulerStatus.isPublishingScheduledDealsStartedAtMs > 180_000)) &&
        Date.now() >= nextDealPublishMs
      ) {
        runBackgroundCycleSafe(
          'publishScheduledDealBatch',
          () => radarEngine.publishScheduledDealBatch({trigger: 'scheduler'}),
          170_000,
        );
      }

      // 3. Automatically renew & re-verify store coupons every 30 minutes
      const nextCouponRefreshMs = state.couponMeta?.nextRefreshAt
        ? new Date(state.couponMeta.nextRefreshAt).getTime()
        : 0;
      if (
        (!schedulerStatus.isRefreshingCoupons ||
          (schedulerStatus.isRefreshingCouponsStartedAtMs > 0 &&
            Date.now() - schedulerStatus.isRefreshingCouponsStartedAtMs > 135_000)) &&
        Date.now() >= nextCouponRefreshMs
      ) {
        runBackgroundCycleSafe('refreshStoreCoupons', () => radarEngine.refreshStoreCoupons());
      }

      // 3b. Re-verify active deal coupons against source status every 10 minutes
      if (
        (!schedulerStatus.isReverifyingDealCoupons ||
          (schedulerStatus.isReverifyingDealCouponsStartedAtMs > 0 &&
            Date.now() - schedulerStatus.isReverifyingDealCouponsStartedAtMs > 135_000)) &&
        Date.now() - lastCouponDealVerifyMs >= 10 * 60 * 1000
      ) {
        lastCouponDealVerifyMs = Date.now();
        runBackgroundCycleSafe('reverifyActiveCouponDeals', () =>
          radarEngine.reverifyActiveCouponDeals(),
        );
      }

      // 4. Automatically send active store coupons digest to the official WhatsApp/Telegram group every 2 hours
      if (
        botActiveNow &&
        !whatsappEngine.isSendingCouponGroupDigest() &&
        state.botConfig.autoForwardCouponsToGroup !== false &&
        ((canAutoHealWhatsappDirect() && Boolean(state.botConfig.whatsappGroupJid)) ||
          Boolean(state.botConfig.whatsappWebhookUrl) ||
          isTelegramGroupReady(state.botConfig))
      ) {
        const intervalMs =
          Math.max(1, Number(state.botConfig.couponGroupIntervalHours) || 2) * 60 * 60 * 1000;
        const lastSentMs = state.botConfig.lastCouponGroupSentAt
          ? new Date(state.botConfig.lastCouponGroupSentAt).getTime()
          : 0;
        const nextDueMs = state.botConfig.nextCouponGroupSendAt
          ? new Date(state.botConfig.nextCouponGroupSendAt).getTime()
          : lastSentMs > 0
            ? lastSentMs + intervalMs
            : 0;
        if (nextDueMs === 0 || Date.now() >= nextDueMs) {
          runBackgroundCycleSafe('forwardCouponsToWhatsappGroup', () =>
            whatsappEngine.forwardCouponsToWhatsappGroup(),
          );
        }
      }

      // 5. Background price monitoring for customer private WhatsApp target-price watches (every 15 min)
      if (!isScanningCustomerWatches() && Date.now() - lastCustomerWatchScanMs >= 15 * 60 * 1000) {
        lastCustomerWatchScanMs = Date.now();
        runBackgroundCycleSafe('scanActiveCustomerPriceWatches', () =>
          scanActiveCustomerPriceWatches(),
        );
      }

      // 6. Background price monitoring for Radar alerts
      if (!botActiveNow) return;
      const intervalMs = Math.max(8, state.botConfig.scanIntervalSec) * 1000;
      if (Date.now() - lastAutoScanMs >= intervalMs) {
        lastAutoScanMs = Date.now();
        runBackgroundCycleSafe('runPriceScan', () => radarEngine.runPriceScan());
      }
    } catch (err) {
      console.error(
        `[${formatBrasiliaTimestamp()}] [Scheduler] Erro inesperado no tick de 3s:`,
        err instanceof Error ? err.stack || err.message : String(err),
      );
    }
  }, 3000);

  // Vite middleware in development, SPA fallback in production (static dist is already mounted at top)
  if (!isProduction) {
    const {createServer: createViteServer} = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        hmr: {server, path: '/__vite_hmr'},
        ws: {server, path: '/__vite_hmr'},
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.get('/dev-sw.js', (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      res.send(
        "self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',()=>{self.registration.unregister().catch(()=>{});});",
      );
    });
    const STATIC_OR_API_NON_SPA_RE =
      /^\/(?:assets|api)\/|\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|eot|json|webmanifest|txt|xml)$/i;
    app.get('*', (req, res) => {
      const reqPath = req.path || '';
      if (STATIC_OR_API_NON_SPA_RE.test(reqPath)) {
        res.status(404).type('text/plain').send('Not Found');
        return;
      }
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Mega Achados 027 server running on http://localhost:${PORT}`);
  });
}

// --- Process Resilience & Clean Shutdown ---

function isNonFatalBaileysProtocolError(err: unknown): boolean {
  const errObj = err as {output?: {statusCode?: number}; data?: number; message?: string} | null;
  const statusCode =
    typeof errObj?.output?.statusCode === 'number'
      ? errObj.output.statusCode
      : typeof errObj?.data === 'number'
        ? errObj.data
        : undefined;
  if (
    statusCode === 400 ||
    statusCode === 403 ||
    statusCode === 404 ||
    statusCode === 409 ||
    statusCode === 410 ||
    statusCode === 440
  ) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err || '');
  return /\b(bad-request|item-not-found|not-acceptable|not-authorized|forbidden|gone|conflict|connectionReplaced|resource-constraint|feature-not-implemented|bad mac|no sessions)\b|stream errored \(conflict\)/i.test(
    msg,
  );
}

function isRecoverableSocketOrBaileysError(err: unknown): boolean {
  if (isNonFatalBaileysProtocolError(err)) return false;
  const msg = err instanceof Error ? err.message : String(err || '');
  const stack = err instanceof Error ? err.stack || '' : '';
  const combined = `${msg}\n${stack}`;
  return /unsupported state or unable to authenticate data|aesDecryptGCM|noise-handler|decipheriv|websocket|econnreset|etimedout|epipe|econnrefused|socket hang up/i.test(
    combined,
  );
}

process.on('uncaughtException', (err) => {
  const code = (err as NodeJS.ErrnoException)?.code || '';
  const stackTrace = err instanceof Error ? err.stack || err.message : String(err || '');
  if (code === 'EADDRINUSE' || code === 'EACCES') {
    console.error(
      `[${formatBrasiliaTimestamp()}] [Server] Erro fatal ao iniciar porta HTTP:\n${stackTrace}`,
    );
    flushStateSync();
    process.exit(1);
  }
  console.error(
    `[${formatBrasiliaTimestamp()}] [Server] Exceção não capturada (uncaughtException) sem derrubar o processo:\n${stackTrace}`,
  );
  if (isRecoverableSocketOrBaileysError(err)) {
    recoverWhatsappDirectAfterSocketError(err?.message || 'uncaughtException', {force: true});
  }
});

process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason || '');
  const stackTrace = reason instanceof Error ? reason.stack || reason.message : String(reason || '');
  if (isNonFatalBaileysProtocolError(reason)) {
    console.warn(
      `[${formatBrasiliaTimestamp()}] [Server] Rejeição não-fatal de protocolo WhatsApp ignorada: ${msg || 'bad-request'}`,
    );
    return;
  }
  console.error(
    `[${formatBrasiliaTimestamp()}] [Server] Promise rejeitada não tratada (unhandledRejection):\n${stackTrace}`,
  );
  if (isRecoverableSocketOrBaileysError(reason)) {
    recoverWhatsappDirectAfterSocketError(msg || 'unhandledRejection', {force: true});
  }
});

process.on('beforeExit', () => {
  flushStateSync();
  flushCustomerWatchesSync();
});

let isShuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(
      `[${formatBrasiliaTimestamp()}] [Server] Sinal ${signal} recebido — encerrando socket WhatsApp (sem logout/sem apagar Redis) e salvando estado.`,
    );
    flushStateSync();
    flushCustomerWatchesSync();
    void Promise.race([
      gracefulShutdownWhatsappDirect().catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
    ]).finally(() => {
      process.exit(0);
    });
  });
}

void startServer();
