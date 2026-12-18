import fs from 'fs';
import path from 'path';
import type {
  AlertNotification,
  AppStateSnapshot,
  BotConfig,
  CouponSyncMeta,
  DealFeedMeta,
  GroupForwardEntry,
  MonitoredProduct,
  MonthlySavingsEntry,
  WhatsappMirrorLogEntry,
} from '../src/types.ts';
import {
  DEFAULT_WHATSAPP_GROUP_NAME,
  DEFAULT_WHATSAPP_PHONE,
  DEFAULT_WHATSAPP_SCAN_INTERVAL_SEC,
  DEFAULT_WHATSAPP_TEMPLATE,
  LEGACY_RENDER_DEFAULT_WHATSAPP_TEMPLATE,
  formatWhatsAppPromoMessage,
  isValidWhatsAppTemplateForDispatch,
  resolveSafeWhatsAppTemplate,
} from '../src/utils/affiliate.ts';
import {
  containsBlockedShopeeSearchUrl,
  normalizeShopeeImageUrl,
} from './mirrorUrlUtils.ts';
import {
  buildAffiliateUrl,
  buildCouponMeta,
  buildDealFeedMeta,
  generateProductHistory,
  normalizeProductFingerprint,
  recomputeProductMetrics,
  sanitizeBotScheduleDays,
  sanitizeBotScheduleTime,
  sanitizeWhatsappChannelMirrorConfig,
  sanitizeWhatsappGroupMirrorConfig,
  syncDealsIntoRadarProducts,
} from './radarStateUtils.ts';
import {
  DEFAULT_ML_AFFILIATE_TAG,
  buildValidStoreSearchUrl,
  createDefaultStores,
  isCouponTextExpired,
  isFakeProductUrl,
  normalizeDealCategory,
} from './storeCatalogData.ts';
import {sanitizeTelegramChatId, sanitizeTelegramToken} from './telegramGroupSender.ts';
import {
  DEFAULT_MIRROR_TARGET_GROUP_NAME,
  buildDefaultPersistentMirrorConfig,
  resolveInitialMirrorConfig,
  saveMirrorConfigToDisk,
} from './whatsappMirrorConfigStore.ts';

const ALL_WEEK_DAYS = [0, 1, 2, 3, 4, 5, 6];

export function createInitialState(): AppStateSnapshot {
  const stores = createDefaultStores();
  const nowIso = new Date().toISOString();

  const rawProducts: Array<{
    id: string;
    name: string;
    category: string;
    brand: string;
    sku: string;
    slug: string;
    imageUrl: string;
    basePrice: number;
    targetMinPrice: number;
    targetMaxPrice: number;
    minDiscountPercent: number;
    trackedStoreIds: string[];
  }> = [
    {
      id: 'prod-rtx4070',
      name: 'Placa de Vídeo NVIDIA GeForce RTX 4070 Ti Super 16GB',
      category: 'Hardware',
      brand: 'NVIDIA',
      sku: 'RTX4070TIS-16G',
      slug: 'placa-de-video-rtx-4070-ti-super-16gb',
      imageUrl: '/src/assets/images/product_rtx_gpu_1795441707199.jpg',
      basePrice: 5490,
      targetMinPrice: 4400,
      targetMaxPrice: 5150,
      minDiscountPercent: 8,
      trackedStoreIds: ['kabum', 'amazon', 'mercadolivre', 'magalu'],
    },
    {
      id: 'prod-iphone',
      name: 'Smartphone Titanium Pro 256GB 5G Tela 120Hz',
      category: 'Smartphones',
      brand: 'Titanium',
      sku: 'TITAN-PRO-256',
      slug: 'smartphone-titanium-pro-256gb-5g',
      imageUrl: '/src/assets/images/product_iphone_pro_1795441710113.jpg',
      basePrice: 6899,
      targetMinPrice: 5500,
      targetMaxPrice: 6350,
      minDiscountPercent: 10,
      trackedStoreIds: ['amazon', 'mercadolivre', 'magalu', 'casasbahia', 'shopee'],
    },
    {
      id: 'prod-sony-xm5',
      name: 'Fone Bluetooth Sony WH-1000XM5 Cancelamento de Ruído',
      category: 'Áudio',
      brand: 'Sony',
      sku: 'WH1000XM5-BLK',
      slug: 'fone-bluetooth-sony-wh-1000xm5',
      imageUrl: '/src/assets/images/product_sony_headphones_1795441762095.jpg',
      basePrice: 2190,
      targetMinPrice: 1550,
      targetMaxPrice: 1990,
      minDiscountPercent: 12,
      trackedStoreIds: ['amazon', 'mercadolivre', 'kabum', 'shopee'],
    },
    {
      id: 'prod-oled-55',
      name: 'Smart TV OLED 55" 4K 120Hz Dolby Vision & HDMI 2.1',
      category: 'TV & Casa',
      brand: 'OLED Studio',
      sku: 'OLED55-4K-120',
      slug: 'smart-tv-oled-55-4k-120hz',
      imageUrl: '/src/assets/images/product_oled_tv_1795441716234.jpg',
      basePrice: 5199,
      targetMinPrice: 4100,
      targetMaxPrice: 4850,
      minDiscountPercent: 10,
      trackedStoreIds: ['magalu', 'amazon', 'casasbahia', 'mercadolivre'],
    },
    {
      id: 'prod-espresso',
      name: 'Cafeteira Espresso Inox Aurora 15 Bar com Vaporizador',
      category: 'Eletroportáteis',
      brand: 'Aurora',
      sku: 'AUR-ESP-15B',
      slug: 'cafeteira-espresso-inox-aurora-15-bar',
      imageUrl: '/src/assets/images/product_espresso_machine_1795441770941.jpg',
      basePrice: 1490,
      targetMinPrice: 980,
      targetMaxPrice: 1320,
      minDiscountPercent: 12,
      trackedStoreIds: ['amazon', 'magalu', 'mercadolivre', 'shopee', 'casasbahia'],
    },
    {
      id: 'prod-monitor-qhd',
      name: 'Monitor Gamer QHD 27" 180Hz Painel Fast IPS 1ms',
      category: 'Monitores',
      brand: 'Avalon',
      sku: 'AVL-27QHD-180',
      slug: 'monitor-gamer-qhd-27-180hz-ips',
      imageUrl: '/src/assets/images/product_gaming_monitor_1795441894300.jpg',
      basePrice: 1849,
      targetMinPrice: 1350,
      targetMaxPrice: 1680,
      minDiscountPercent: 10,
      trackedStoreIds: ['kabum', 'amazon', 'mercadolivre', 'magalu'],
    },
    {
      id: 'prod-monster-energy-sabores',
      name: 'Kit 6x Energético Monster Energy 473ml (Vários Sabores: Mango Loco, Ultra, Pipeline, Tradicional)',
      category: 'Bebidas & Mercado',
      brand: 'Monster',
      sku: 'MNSTR-473-6PK',
      slug: 'energetico-monster-energy-473ml',
      imageUrl: 'https://m.media-amazon.com/images/I/61zJofTCTnL._AC_UL320_.jpg',
      basePrice: 53.9,
      targetMinPrice: 36.9,
      targetMaxPrice: 47.9,
      minDiscountPercent: 10,
      trackedStoreIds: ['amazon', 'shopee', 'mercadolivre', 'magalu'],
    },
  ];

  const products: MonitoredProduct[] = rawProducts.map((item) => {
    const {history, offers} = generateProductHistory(
      item.id,
      item.basePrice,
      stores,
      item.trackedStoreIds,
      item.slug,
    );
    return recomputeProductMetrics({
      id: item.id,
      name: item.name,
      category: item.category,
      brand: item.brand,
      sku: item.sku,
      imageUrl: item.imageUrl,
      targetMinPrice: item.targetMinPrice,
      targetMaxPrice: item.targetMaxPrice,
      minDiscountPercent: item.minDiscountPercent,
      notifyWhatsApp: true,
      notifyPush: true,
      active: true,
      trackedStoreIds: item.trackedStoreIds,
      offers,
      history,
      lastCheckedAt: nowIso,
      bestPrice: item.basePrice,
      bestStoreId: item.trackedStoreIds[0],
      avgPrice: item.basePrice,
      allTimeLow: item.basePrice,
      allTimeHigh: item.basePrice,
    });
  });

  const alerts: AlertNotification[] = products.slice(0, 4).map((prod, idx) => {
    const bestOffer = [...prod.offers].sort((a, b) => a.pixPrice - b.pixPrice)[0];
    const store = stores.find((s) => s.id === bestOffer.storeId);
    const oldPrice = Math.round(bestOffer.pixPrice * (1.13 + idx * 0.02));
    const discountPercent = Number(
      (((oldPrice - bestOffer.pixPrice) / oldPrice) * 100).toFixed(1),
    );
    const affiliateUrl = buildAffiliateUrl(bestOffer.rawUrl, store);
    const whatsappMessage = formatWhatsAppPromoMessage({
      template: DEFAULT_WHATSAPP_TEMPLATE,
      productName: prod.name,
      storeName: bestOffer.storeName,
      oldPrice,
      newPrice: bestOffer.pixPrice,
      discountPercent,
      affiliateUrl,
    });

    return {
      id: `alert-init-${idx + 1}`,
      productId: prod.id,
      productName: prod.name,
      storeId: bestOffer.storeId,
      storeName: bestOffer.storeName,
      oldPrice,
      newPrice: bestOffer.pixPrice,
      discountPercent,
      targetMaxPrice: prod.targetMaxPrice,
      rawUrl: bestOffer.rawUrl,
      affiliateUrl,
      channels: ['whatsapp', 'push', 'dashboard'],
      whatsappStatus: idx < 2 ? 'dispatched' : 'manual_ready',
      whatsappMessage,
      createdAt: new Date(Date.now() - (idx + 1) * 38 * 60 * 1000).toISOString(),
      read: idx > 1,
      purchased: idx === 2,
      savedAmount: idx === 2 ? oldPrice - bestOffer.pixPrice : 0,
    };
  });

  const monthlySavings: MonthlySavingsEntry[] = [
    {monthKey: '2026-01', label: 'Jan', savedTotal: 520, dealsPurchased: 2, alertsTriggered: 18, avgDiscount: 12.8, topStore: 'Amazon BR'},
    {monthKey: '2026-02', label: 'Fev', savedTotal: 740, dealsPurchased: 3, alertsTriggered: 22, avgDiscount: 14.1, topStore: 'Mercado Livre'},
    {monthKey: '2026-03', label: 'Mar', savedTotal: 960, dealsPurchased: 4, alertsTriggered: 29, avgDiscount: 15.6, topStore: 'KaBuM!'},
    {monthKey: '2026-04', label: 'Abr', savedTotal: 810, dealsPurchased: 3, alertsTriggered: 25, avgDiscount: 14.9, topStore: 'Shopee'},
    {monthKey: '2026-05', label: 'Mai', savedTotal: 1190, dealsPurchased: 5, alertsTriggered: 34, avgDiscount: 16.5, topStore: 'Magazine Luiza'},
    {monthKey: '2026-06', label: 'Jun', savedTotal: 640, dealsPurchased: 3, alertsTriggered: 24, avgDiscount: 14.2, topStore: 'Amazon BR'},
    {monthKey: '2026-07', label: 'Jul', savedTotal: 1120, dealsPurchased: 5, alertsTriggered: 39, avgDiscount: 17.8, topStore: 'KaBuM!'},
    {monthKey: '2026-08', label: 'Ago', savedTotal: 890, dealsPurchased: 4, alertsTriggered: 31, avgDiscount: 15.4, topStore: 'Mercado Livre'},
    {monthKey: '2026-09', label: 'Set', savedTotal: 1480, dealsPurchased: 6, alertsTriggered: 48, avgDiscount: 19.1, topStore: 'Amazon BR'},
    {monthKey: '2026-10', label: 'Out', savedTotal: 1920, dealsPurchased: 7, alertsTriggered: 56, avgDiscount: 21.3, topStore: 'Magazine Luiza'},
    {monthKey: '2026-11', label: 'Nov', savedTotal: 2640, dealsPurchased: 9, alertsTriggered: 74, avgDiscount: 24.6, topStore: 'KaBuM!'},
    {monthKey: '2026-12', label: 'Dez', savedTotal: 2980, dealsPurchased: 11, alertsTriggered: 82, avgDiscount: 25.4, topStore: 'Mercado Livre'},
  ];

  const envDefaults = resolveBotIntegrationEnvDefaults();
  const defaultMirror = buildDefaultPersistentMirrorConfig();
  const botConfig: BotConfig = {
    enabled: true,
    scanIntervalSec: envDefaults.scanIntervalSec,
    whatsappPhone: envDefaults.whatsappPhone,
    whatsappGroupName:
      envDefaults.whatsappGroupName ||
      defaultMirror.targetGroupName ||
      DEFAULT_MIRROR_TARGET_GROUP_NAME,
    whatsappGroupInviteUrl: '',
    whatsappGroupJid: defaultMirror.targetGroupJid || '',
    autoForwardAllDealsToGroup: true,
    autoForwardCouponsToGroup: true,
    couponGroupIntervalHours: 2,
    lastCouponGroupSentAt: '',
    nextCouponGroupSendAt: '',
    whatsappWebhookUrl: envDefaults.whatsappWebhookUrl,
    whatsappTemplate: envDefaults.whatsappTemplate,
    whatsappGroupMirror: defaultMirror.groupMirror,
    whatsappChannelMirror: defaultMirror.channelMirror,
    pushEnabled: true,
    pushMinDiscount: 8,
    globalSilentMode: false,
    soundAlertsEnabled: true,
    soundAlertTone: 'radar_siren',
    soundAlertVolume: 80,
    soundAlertMinDiscount: 10,
    soundAlertCriticalOnly: true,
    emailAlertsEnabled: false,
    emailRecipient: '',
    emailOnlyTargetPrice: true,
    emailWebhookUrl: '',
    lastEmailSentAt: '',
    lastEmailStatus: '',
    diagnosticLogRetentionHours: 24,
    lastDiagnosticCleanupAt: '',
    lastDiagnosticPrunedCount: 0,
    performanceAlertThresholdMs: 2000,
    maxAcceptablePingMs: 300,
    quietHoursStart: '23:00',
    quietHoursEnd: '07:00',
    botScheduleMode: '24h',
    botScheduleStart: '08:00',
    botScheduleEnd: '22:00',
    botScheduleDays: [...ALL_WEEK_DAYS],
    autoDispatchWhatsApp: true,
    telegramGroupEnabled: envDefaults.telegramGroupEnabled,
    telegramBotToken: envDefaults.telegramBotToken,
    telegramBotTokenConfigured: envDefaults.telegramBotToken.length > 0,
    telegramChatId: envDefaults.telegramChatId,
    telegramGroupName: envDefaults.telegramGroupName,
    telegramImportedCount: 0,
    lastScanAt: nowIso,
  };

  const initNow = Date.now();
  return {
    products,
    stores,
    alerts,
    monthlySavings,
    botConfig,
    announcedDeals: [],
    dealFeedMeta: buildDealFeedMeta(initNow),
    publishedProductHistory: [],
    groupForwardLog: [],
    whatsappMirrorLog: [],
    coupons: [],
    couponMeta: buildCouponMeta(stores, initNow),
  };
}

export interface BotIntegrationEnvDefaults {
  whatsappPhone: string;
  whatsappGroupName: string;
  whatsappWebhookUrl: string;
  scanIntervalSec: number;
  whatsappTemplate: string;
  telegramGroupEnabled: boolean;
  telegramBotToken: string;
  telegramChatId: string;
  telegramGroupName: string;
  hasEnvWhatsappNumber: boolean;
  hasEnvWhatsappGroupName: boolean;
  hasEnvWhatsappWebhookUrl: boolean;
  hasEnvScanInterval: boolean;
  hasEnvWhatsappTemplate: boolean;
  hasEnvTelegramBotToken: boolean;
  hasEnvTelegramChatId: boolean;
  hasEnvTelegramGroupName: boolean;
  hasEnvTelegramEnabled: boolean;
}

function parseOptionalEnvBoolean(raw: string | undefined): boolean | null {
  const normalized = String(raw || '').trim().toLowerCase();
  if (!normalized) return null;
  if (['1', 'true', 'yes', 'on', 'sim', 'ativo', 'enabled'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off', 'nao', 'não', 'inativo', 'disabled'].includes(normalized)) {
    return false;
  }
  return null;
}

export function resolveBotIntegrationEnvDefaults(): BotIntegrationEnvDefaults {
  const rawPhone = String(process.env.WHATSAPP_NUMBER || '').trim().slice(0, 40);
  const rawGroupName = String(
    process.env.WHATSAPP_GROUP_NAME || process.env.WHATSAPP_TARGET_GROUP_NAME || '',
  )
    .trim()
    .slice(0, 100);
  const rawWebhookUrl = String(process.env.WHATSAPP_WEBHOOK_URL || '').trim().slice(0, 500);
  const rawIntervalNum = Number(String(process.env.WHATSAPP_SCAN_INTERVAL || '').trim());
  const hasEnvScanInterval = Number.isFinite(rawIntervalNum) && rawIntervalNum > 0;
  const scanIntervalSec = hasEnvScanInterval
    ? Math.max(8, Math.min(300, Math.round(rawIntervalNum)))
    : DEFAULT_WHATSAPP_SCAN_INTERVAL_SEC;

  const rawEnvTemplate = String(process.env.WHATSAPP_MESSAGE_TEMPLATE || '')
    .replace(/\\n/g, '\n')
    .trim();
  const hasEnvWhatsappTemplate = isValidWhatsAppTemplateForDispatch(rawEnvTemplate);
  const whatsappTemplate = hasEnvWhatsappTemplate
    ? rawEnvTemplate.slice(0, 4000)
    : DEFAULT_WHATSAPP_TEMPLATE;

  const telegramBotToken = sanitizeTelegramToken(process.env.TELEGRAM_BOT_TOKEN);
  const telegramChatId = sanitizeTelegramChatId(process.env.TELEGRAM_CHAT_ID);
  const telegramGroupName = String(
    process.env.TELEGRAM_CHAT_NAME || process.env.TELEGRAM_GROUP_NAME || '',
  )
    .trim()
    .slice(0, 100);
  const explicitTelegramEnabled = parseOptionalEnvBoolean(process.env.TELEGRAM_ENABLED);
  const telegramGroupEnabled =
    explicitTelegramEnabled !== null
      ? explicitTelegramEnabled
      : Boolean(telegramBotToken && telegramChatId);

  return {
    whatsappPhone: rawPhone || DEFAULT_WHATSAPP_PHONE,
    whatsappGroupName: rawGroupName || DEFAULT_WHATSAPP_GROUP_NAME,
    whatsappWebhookUrl: rawWebhookUrl,
    scanIntervalSec,
    whatsappTemplate,
    telegramGroupEnabled,
    telegramBotToken,
    telegramChatId,
    telegramGroupName,
    hasEnvWhatsappNumber: rawPhone.length > 0,
    hasEnvWhatsappGroupName: rawGroupName.length > 0,
    hasEnvWhatsappWebhookUrl: rawWebhookUrl.length > 0,
    hasEnvScanInterval,
    hasEnvWhatsappTemplate,
    hasEnvTelegramBotToken: telegramBotToken.length > 0,
    hasEnvTelegramChatId: telegramChatId.length > 0,
    hasEnvTelegramGroupName: telegramGroupName.length > 0,
    hasEnvTelegramEnabled: explicitTelegramEnabled !== null,
  };
}

export function createStatePersistence(dataDir: string) {
  const dbFile = path.join(dataDir, 'ofertaradar-db.json');

  function loadState(): AppStateSnapshot {
    const envDefaults = resolveBotIntegrationEnvDefaults();
    try {
      if (fs.existsSync(dbFile)) {
        const parsed = JSON.parse(fs.readFileSync(dbFile, 'utf-8')) as Partial<AppStateSnapshot>;
        if (parsed && Array.isArray(parsed.products) && Array.isArray(parsed.stores)) {
          if (parsed.botConfig?.whatsappGroupName?.includes('OfertaRadar')) {
            parsed.botConfig.whatsappGroupName = envDefaults.whatsappGroupName;
          }
          if (
            !isValidWhatsAppTemplateForDispatch(parsed.botConfig?.whatsappTemplate) ||
            parsed.botConfig.whatsappTemplate.includes('OfertaRadar') ||
            parsed.botConfig.whatsappTemplate.startsWith('⚡ *MEGA ACHADOS 027 — OFERTA ENCONTRADA*') ||
            parsed.botConfig.whatsappTemplate.trim() === LEGACY_RENDER_DEFAULT_WHATSAPP_TEMPLATE.trim()
          ) {
            if (parsed.botConfig) {
              parsed.botConfig.whatsappTemplate = envDefaults.whatsappTemplate;
            }
          }
          const stores = parsed.stores.map((s) => {
            let affiliateTag = s.affiliateTag.replace(/ofertaradar/gi, 'megaachados027');
            let affiliateTemplate = s.affiliateTemplate;
            if (s.id === 'mercadolivre') {
              const trimmedTag = affiliateTag.trim().toLowerCase();
              if (
                !trimmedTag ||
                trimmedTag === 'megaachados027' ||
                trimmedTag === 'mh20241004134402' ||
                (trimmedTag.includes('mh20241004134402') && !trimmedTag.includes('matt_tool='))
              ) {
                affiliateTag = DEFAULT_ML_AFFILIATE_TAG;
                affiliateTemplate = '{raw_url}?{id}';
              }
            }
            return {...s, affiliateTag, affiliateTemplate};
          });
          const storeById = new Map(stores.map((s) => [s.id, s]));

          const products = parsed.products.map((prod) => ({
            ...prod,
            category: normalizeDealCategory(prod.category, prod.name),
            offers: (prod.offers || [])
              .filter(
                (offer) =>
                  !(
                    offer.storeId === 'shopee' &&
                    (isFakeProductUrl(offer.rawUrl) || containsBlockedShopeeSearchUrl(offer.rawUrl))
                  ),
              )
              .map((offer) => {
                const store = storeById.get(offer.storeId);
                if (store && store.id !== 'shopee' && isFakeProductUrl(offer.rawUrl)) {
                  return {...offer, rawUrl: buildValidStoreSearchUrl(store, prod.name)};
                }
                return offer;
              }),
            history: (prod.history || [])
              .filter(
                (pt) =>
                  !(
                    pt.storeId === 'shopee' &&
                    (isFakeProductUrl(pt.rawUrl) || containsBlockedShopeeSearchUrl(pt.rawUrl))
                  ),
              )
              .map((pt) => {
                const store = storeById.get(pt.storeId);
                if (store && store.id !== 'shopee' && isFakeProductUrl(pt.rawUrl)) {
                  return {...pt, rawUrl: buildValidStoreSearchUrl(store, prod.name)};
                }
                return pt;
              }),
          }));

          const alerts = (parsed.alerts || [])
            .filter(
              (a) =>
                !(
                  a.storeId === 'shopee' &&
                  (containsBlockedShopeeSearchUrl(a.rawUrl) ||
                    containsBlockedShopeeSearchUrl(a.affiliateUrl))
                ),
            )
            .map((a) => {
              const store = storeById.get(a.storeId);
              let rawUrl = a.rawUrl;
              let affiliateUrl = a.affiliateUrl;
              if (store && store.id !== 'shopee' && isFakeProductUrl(rawUrl)) {
                rawUrl = buildValidStoreSearchUrl(store, a.productName);
              }
              const keepOfficialShort =
                /^https?:\/\/(?:s\.shopee\.com\.br|shp\.ee|shope\.ee|meli\.la)\//i.test(
                  String(affiliateUrl || '').trim(),
                );
              if (store && !keepOfficialShort) {
                affiliateUrl = buildAffiliateUrl(rawUrl, store);
              }
              const cleanedMsg = a.whatsappMessage
                .replace(/OfertaRadar/g, 'Mega Achados 027')
                .replace(a.affiliateUrl, affiliateUrl);
              return {...a, rawUrl, affiliateUrl, whatsappMessage: cleanedMsg};
            });

          const seenHydratedDealIds = new Set<string>();
          const announcedDeals = Array.isArray(parsed.announcedDeals)
            ? parsed.announcedDeals
                .filter((d) => {
                  if (!d?.id || seenHydratedDealIds.has(d.id)) return false;
                  if (
                    isFakeProductUrl(d.rawUrl) ||
                    containsBlockedShopeeSearchUrl(d.rawUrl) ||
                    containsBlockedShopeeSearchUrl(d.affiliateUrl)
                  ) {
                    return false;
                  }
                  seenHydratedDealIds.add(d.id);
                  return true;
                })
                .map((d) => {
                  const store = storeById.get(d.storeId);
                  const keepOfficialShort =
                    /^https?:\/\/(?:s\.shopee\.com\.br|shp\.ee|shope\.ee|meli\.la)\//i.test(
                      String(d.affiliateUrl || '').trim(),
                    );
                  const rawImg = (d.imageUrl || '').replace(
                    /^https:\/\/i\.promobit\.com\.br\/520\//i,
                    'https://i.promobit.com.br/300/',
                  );
                  return {
                    ...d,
                    affiliateUrl:
                      keepOfficialShort || !store
                        ? d.affiliateUrl
                        : buildAffiliateUrl(d.rawUrl, store),
                    category: normalizeDealCategory(d.category, d.productName),
                    imageUrl: normalizeShopeeImageUrl(rawImg) || rawImg,
                  };
                })
            : [];

          const syncedRadarOnLoad =
            announcedDeals.length > 0
              ? syncDealsIntoRadarProducts(products, announcedDeals, stores).products
              : products;

          const nowMs = Date.now();
          const coupons = Array.isArray(parsed.coupons)
            ? parsed.coupons
                .filter(
                  (c) =>
                    c.active &&
                    c.verificationSource === 'google_search' &&
                    !isCouponTextExpired(`${c.title || ''} ${c.description || ''}`, nowMs),
                )
                .map((c) => {
                  const store = storeById.get(c.storeId);
                  return store && c.affiliateUrl
                    ? {...c, affiliateUrl: buildAffiliateUrl(c.affiliateUrl, store)}
                    : c;
                })
            : [];
          const couponMeta: CouponSyncMeta =
            parsed.couponMeta && parsed.couponMeta.nextRefreshAt && coupons.length > 0
              ? {...parsed.couponMeta, isRefreshing: false, refreshIntervalMinutes: 30}
              : buildCouponMeta(stores, nowMs);
          const dealFeedMeta: DealFeedMeta =
            parsed.dealFeedMeta && parsed.dealFeedMeta.nextPublishAt
              ? {...parsed.dealFeedMeta, isPublishing: false, publishIntervalMinutes: 5}
              : buildDealFeedMeta(nowMs);

          const historySet = new Set<string>(
            Array.isArray(parsed.publishedProductHistory) ? parsed.publishedProductHistory : [],
          );
          for (const d of announcedDeals) {
            if (d.productId) historySet.add(`id:${d.productId}`);
            const fp = normalizeProductFingerprint(d.productName || '');
            if (fp) historySet.add(`fp:${fp}`);
          }
          const publishedProductHistory = Array.from(historySet).slice(-3000);

          const rawBotConfig = (parsed.botConfig || {}) as BotConfig;
          const resolvedMirror = resolveInitialMirrorConfig(dataDir, {
            targetGroupJid: rawBotConfig.whatsappGroupJid || '',
            targetGroupName: rawBotConfig.whatsappGroupName || '',
            whatsappTemplate: rawBotConfig.whatsappTemplate || '',
            groupMirror: rawBotConfig.whatsappGroupMirror,
            channelMirror: rawBotConfig.whatsappChannelMirror,
          });
          console.log(
            `[MirrorConfig] Configuração carregada (${resolvedMirror.source}): destino="${resolvedMirror.config.targetGroupName}" · grupos=${resolvedMirror.config.groupMirror.sourceGroups.length} (${resolvedMirror.config.groupMirror.enabled ? 'ATIVO' : 'pausado'}) · canais=${resolvedMirror.config.channelMirror.sourceChannels.length} (${resolvedMirror.config.channelMirror.enabled ? 'ATIVO' : 'pausado'})`,
          );
          const resolvedTargetJid =
            rawBotConfig.whatsappGroupJid || resolvedMirror.config.targetGroupJid || '';
          const resolvedTargetName =
            rawBotConfig.whatsappGroupName?.trim() &&
            rawBotConfig.whatsappGroupName.trim() !== 'Grupo VIP Mega Achados 027'
              ? rawBotConfig.whatsappGroupName.trim()
              : envDefaults.hasEnvWhatsappGroupName
                ? envDefaults.whatsappGroupName
                : resolvedMirror.config.targetGroupName || envDefaults.whatsappGroupName;
          const rawDiskTemplate =
            rawBotConfig.whatsappTemplate?.trim() === LEGACY_RENDER_DEFAULT_WHATSAPP_TEMPLATE.trim()
              ? ''
              : rawBotConfig.whatsappTemplate;
          const rawMirrorTemplate =
            resolvedMirror.config.whatsappTemplate?.trim() ===
            LEGACY_RENDER_DEFAULT_WHATSAPP_TEMPLATE.trim()
              ? ''
              : resolvedMirror.config.whatsappTemplate;
          const resolvedTemplate = isValidWhatsAppTemplateForDispatch(rawDiskTemplate)
            ? rawDiskTemplate
            : isValidWhatsAppTemplateForDispatch(rawMirrorTemplate)
              ? rawMirrorTemplate
              : envDefaults.whatsappTemplate;
          const resolvedWhatsappPhone =
            typeof rawBotConfig.whatsappPhone === 'string' && rawBotConfig.whatsappPhone.trim()
              ? rawBotConfig.whatsappPhone.trim()
              : envDefaults.whatsappPhone;
          const resolvedWhatsappWebhookUrl =
            typeof rawBotConfig.whatsappWebhookUrl === 'string' &&
            rawBotConfig.whatsappWebhookUrl.trim()
              ? rawBotConfig.whatsappWebhookUrl.trim()
              : envDefaults.whatsappWebhookUrl;
          const resolvedScanIntervalSec =
            typeof rawBotConfig.scanIntervalSec === 'number' &&
            Number.isFinite(rawBotConfig.scanIntervalSec) &&
            rawBotConfig.scanIntervalSec >= 8
              ? Math.max(8, Math.min(300, Math.round(rawBotConfig.scanIntervalSec)))
              : envDefaults.scanIntervalSec;
          const rawDiskTelegramToken = sanitizeTelegramToken(rawBotConfig.telegramBotToken);
          const rawDiskTelegramChatId = sanitizeTelegramChatId(rawBotConfig.telegramChatId);
          const rawDiskTelegramGroupName =
            typeof rawBotConfig.telegramGroupName === 'string'
              ? rawBotConfig.telegramGroupName.trim().slice(0, 100)
              : '';
          const localTelegramCredentialsEmpty = !rawDiskTelegramToken && !rawDiskTelegramChatId;
          const resolvedTelegramBotToken = rawDiskTelegramToken || envDefaults.telegramBotToken;
          const resolvedTelegramChatId = rawDiskTelegramChatId || envDefaults.telegramChatId;
          const resolvedTelegramGroupName = rawDiskTelegramGroupName || envDefaults.telegramGroupName;
          const resolvedTelegramEnabled =
            typeof rawBotConfig.telegramGroupEnabled === 'boolean'
              ? localTelegramCredentialsEmpty
                ? rawBotConfig.telegramGroupEnabled || envDefaults.telegramGroupEnabled
                : rawBotConfig.telegramGroupEnabled
              : envDefaults.telegramGroupEnabled;
          console.log(
            `[BotIntegration] Configuração carregada do disco/env · Telegram=${resolvedTelegramEnabled ? 'ATIVO' : 'inativo'} (token=${resolvedTelegramBotToken ? (rawDiskTelegramToken ? 'disco' : 'env') : 'vazio'}, chatId=${resolvedTelegramChatId ? (rawDiskTelegramChatId ? 'disco' : 'env') : 'vazio'}, nome="${resolvedTelegramGroupName || '-'}")`,
          );
          const botConfig: BotConfig = {
            ...rawBotConfig,
            scanIntervalSec: resolvedScanIntervalSec,
            whatsappPhone: resolvedWhatsappPhone,
            whatsappWebhookUrl: resolvedWhatsappWebhookUrl,
            whatsappTemplate: resolvedTemplate,
            whatsappGroupInviteUrl: rawBotConfig.whatsappGroupInviteUrl || '',
            whatsappGroupJid: resolvedTargetJid,
            whatsappGroupName: resolvedTargetName,
            autoForwardAllDealsToGroup:
              typeof rawBotConfig.autoForwardAllDealsToGroup === 'boolean'
                ? rawBotConfig.autoForwardAllDealsToGroup
                : true,
            whatsappGroupMirror: sanitizeWhatsappGroupMirrorConfig(
              resolvedMirror.config.groupMirror,
              resolvedTargetJid,
              resolvedTargetName,
            ),
            whatsappChannelMirror: sanitizeWhatsappChannelMirrorConfig(
              resolvedMirror.config.channelMirror,
            ),
            botScheduleMode: rawBotConfig.botScheduleMode === 'custom' ? 'custom' : '24h',
            botScheduleStart: sanitizeBotScheduleTime(rawBotConfig.botScheduleStart, '08:00'),
            botScheduleEnd: sanitizeBotScheduleTime(rawBotConfig.botScheduleEnd, '22:00'),
            botScheduleDays: sanitizeBotScheduleDays(rawBotConfig.botScheduleDays),
            globalSilentMode:
              typeof rawBotConfig.globalSilentMode === 'boolean'
                ? rawBotConfig.globalSilentMode
                : false,
            soundAlertsEnabled:
              typeof rawBotConfig.soundAlertsEnabled === 'boolean'
                ? rawBotConfig.soundAlertsEnabled
                : true,
            soundAlertTone:
              rawBotConfig.soundAlertTone === 'cash_register' ||
              rawBotConfig.soundAlertTone === 'sonar_pulse' ||
              rawBotConfig.soundAlertTone === 'crystal_bell' ||
              rawBotConfig.soundAlertTone === 'urgent_triple'
                ? rawBotConfig.soundAlertTone
                : 'radar_siren',
            soundAlertVolume:
              typeof rawBotConfig.soundAlertVolume === 'number'
                ? Math.max(10, Math.min(100, Math.round(rawBotConfig.soundAlertVolume)))
                : 80,
            soundAlertMinDiscount:
              typeof rawBotConfig.soundAlertMinDiscount === 'number'
                ? Math.max(1, Math.min(90, Math.round(rawBotConfig.soundAlertMinDiscount)))
                : 10,
            soundAlertCriticalOnly:
              typeof rawBotConfig.soundAlertCriticalOnly === 'boolean'
                ? rawBotConfig.soundAlertCriticalOnly
                : true,
            emailAlertsEnabled:
              typeof rawBotConfig.emailAlertsEnabled === 'boolean'
                ? rawBotConfig.emailAlertsEnabled
                : false,
            emailRecipient:
              typeof rawBotConfig.emailRecipient === 'string'
                ? rawBotConfig.emailRecipient.trim().slice(0, 160)
                : '',
            emailOnlyTargetPrice:
              typeof rawBotConfig.emailOnlyTargetPrice === 'boolean'
                ? rawBotConfig.emailOnlyTargetPrice
                : true,
            emailWebhookUrl:
              typeof rawBotConfig.emailWebhookUrl === 'string'
                ? rawBotConfig.emailWebhookUrl.trim().slice(0, 400)
                : '',
            lastEmailSentAt:
              typeof rawBotConfig.lastEmailSentAt === 'string' ? rawBotConfig.lastEmailSentAt : '',
            lastEmailStatus:
              typeof rawBotConfig.lastEmailStatus === 'string' ? rawBotConfig.lastEmailStatus : '',
            diagnosticLogRetentionHours:
              typeof rawBotConfig.diagnosticLogRetentionHours === 'number' &&
              Number.isFinite(rawBotConfig.diagnosticLogRetentionHours)
                ? Math.max(1, Math.min(720, Math.round(rawBotConfig.diagnosticLogRetentionHours)))
                : 24,
            lastDiagnosticCleanupAt:
              typeof rawBotConfig.lastDiagnosticCleanupAt === 'string'
                ? rawBotConfig.lastDiagnosticCleanupAt
                : '',
            lastDiagnosticPrunedCount:
              typeof rawBotConfig.lastDiagnosticPrunedCount === 'number' &&
              Number.isFinite(rawBotConfig.lastDiagnosticPrunedCount)
                ? Math.max(0, Math.round(rawBotConfig.lastDiagnosticPrunedCount))
                : 0,
            performanceAlertThresholdMs:
              typeof rawBotConfig.performanceAlertThresholdMs === 'number' &&
              Number.isFinite(rawBotConfig.performanceAlertThresholdMs)
                ? Math.max(100, Math.min(30000, Math.round(rawBotConfig.performanceAlertThresholdMs)))
                : 2000,
            maxAcceptablePingMs:
              typeof rawBotConfig.maxAcceptablePingMs === 'number' &&
              Number.isFinite(rawBotConfig.maxAcceptablePingMs)
                ? Math.max(20, Math.min(15000, Math.round(rawBotConfig.maxAcceptablePingMs)))
                : 300,
            telegramGroupEnabled: resolvedTelegramEnabled,
            telegramBotToken: resolvedTelegramBotToken,
            telegramBotTokenConfigured: resolvedTelegramBotToken.length > 0,
            telegramChatId: resolvedTelegramChatId,
            telegramGroupName: resolvedTelegramGroupName,
          };

          const groupForwardLog: GroupForwardEntry[] = Array.isArray(parsed.groupForwardLog)
            ? parsed.groupForwardLog.slice(0, 60)
            : [];
          const whatsappMirrorLog: WhatsappMirrorLogEntry[] = Array.isArray(parsed.whatsappMirrorLog)
            ? parsed.whatsappMirrorLog.slice(0, 50)
            : [];

          const existingSavingsMap = new Map<string, MonthlySavingsEntry>(
            (Array.isArray(parsed.monthlySavings) ? parsed.monthlySavings : []).map((m) => [
              m.monthKey,
              m,
            ]),
          );
          const mergedMonthlySavings: MonthlySavingsEntry[] = createInitialState().monthlySavings.map(
            (def: MonthlySavingsEntry) => existingSavingsMap.get(def.monthKey) || def,
          );
          for (const [key, entry] of existingSavingsMap.entries()) {
            if (!mergedMonthlySavings.some((m) => m.monthKey === key)) {
              mergedMonthlySavings.push(entry);
            }
          }
          mergedMonthlySavings.sort((a, b) => a.monthKey.localeCompare(b.monthKey));

          return {
            products: syncedRadarOnLoad,
            stores,
            alerts,
            monthlySavings: mergedMonthlySavings,
            botConfig,
            announcedDeals,
            dealFeedMeta,
            publishedProductHistory,
            groupForwardLog,
            whatsappMirrorLog,
            coupons,
            couponMeta,
          };
        }
      }
    } catch (err) {
      console.warn('Could not read existing DB file, initializing defaults:', err);
    }
    const initial = createInitialState();
    const resolvedMirror = resolveInitialMirrorConfig(dataDir, {
      targetGroupJid: initial.botConfig.whatsappGroupJid,
      targetGroupName: initial.botConfig.whatsappGroupName,
      groupMirror: initial.botConfig.whatsappGroupMirror,
      channelMirror: initial.botConfig.whatsappChannelMirror,
    });
    console.log(
      `[MirrorConfig] Estado inicial carregado (${resolvedMirror.source}): destino="${resolvedMirror.config.targetGroupName}" · grupos=${resolvedMirror.config.groupMirror.sourceGroups.length} (${resolvedMirror.config.groupMirror.enabled ? 'ATIVO' : 'pausado'}) · canais=${resolvedMirror.config.channelMirror.sourceChannels.length} (${resolvedMirror.config.channelMirror.enabled ? 'ATIVO' : 'pausado'})`,
    );
    console.log(
      `[BotIntegration] Estado inicial pronto · WhatsApp="${initial.botConfig.whatsappPhone}" · Grupo="${initial.botConfig.whatsappGroupName}" · Intervalo=${initial.botConfig.scanIntervalSec}s · Telegram=${initial.botConfig.telegramGroupEnabled ? 'ATIVO' : 'inativo'} (token=${initial.botConfig.telegramBotTokenConfigured ? 'OK' : 'vazio'}, chatId=${initial.botConfig.telegramChatId ? 'OK' : 'vazio'})`,
    );
    const mirrorTemplateCandidate =
      resolvedMirror.config.whatsappTemplate?.trim() ===
      LEGACY_RENDER_DEFAULT_WHATSAPP_TEMPLATE.trim()
        ? ''
        : resolvedMirror.config.whatsappTemplate;
    initial.botConfig = {
      ...initial.botConfig,
      whatsappGroupJid: resolvedMirror.config.targetGroupJid,
      whatsappGroupName:
        envDefaults.hasEnvWhatsappGroupName
          ? envDefaults.whatsappGroupName
          : resolvedMirror.config.targetGroupName || initial.botConfig.whatsappGroupName,
      whatsappTemplate: envDefaults.hasEnvWhatsappTemplate
        ? envDefaults.whatsappTemplate
        : isValidWhatsAppTemplateForDispatch(mirrorTemplateCandidate)
          ? mirrorTemplateCandidate
          : initial.botConfig.whatsappTemplate,
      whatsappGroupMirror: sanitizeWhatsappGroupMirrorConfig(
        resolvedMirror.config.groupMirror,
        resolvedMirror.config.targetGroupJid,
        resolvedMirror.config.targetGroupName,
      ),
      whatsappChannelMirror: sanitizeWhatsappChannelMirrorConfig(
        resolvedMirror.config.channelMirror,
      ),
    };
    return initial;
  }

  let pendingStateToPersist: AppStateSnapshot | null = null;
  let statePersistTimer: ReturnType<typeof setTimeout> | null = null;
  let isPersistingState = false;
  let statePersistQueued = false;

  async function writeStateAtomically(snapshot: AppStateSnapshot) {
    const payload = JSON.stringify(snapshot);
    const tmpFile = `${dbFile}.${process.pid}.tmp`;
    await fs.promises.mkdir(dataDir, {recursive: true});
    await fs.promises.writeFile(tmpFile, payload, 'utf-8');
    await fs.promises.rename(tmpFile, dbFile);
    if (snapshot.botConfig?.whatsappGroupMirror && snapshot.botConfig?.whatsappChannelMirror) {
      saveMirrorConfigToDisk(dataDir, {
        targetGroupJid: snapshot.botConfig.whatsappGroupJid || '',
        targetGroupName: snapshot.botConfig.whatsappGroupName || DEFAULT_MIRROR_TARGET_GROUP_NAME,
        whatsappTemplate: resolveSafeWhatsAppTemplate(
          snapshot.botConfig.whatsappTemplate,
          'writeStateAtomically',
        ),
        groupMirror: snapshot.botConfig.whatsappGroupMirror,
        channelMirror: snapshot.botConfig.whatsappChannelMirror,
      });
    }
  }

  async function drainPendingStatePersist() {
    if (isPersistingState) {
      statePersistQueued = true;
      return;
    }
    const snapshot = pendingStateToPersist;
    if (!snapshot) return;
    pendingStateToPersist = null;
    isPersistingState = true;
    try {
      await writeStateAtomically(snapshot);
    } catch (err) {
      console.warn('Could not persist state to disk:', err);
    } finally {
      isPersistingState = false;
      if (statePersistQueued || pendingStateToPersist) {
        statePersistQueued = false;
        void drainPendingStatePersist();
      }
    }
  }

  function flushStateSync() {
    if (statePersistTimer) {
      clearTimeout(statePersistTimer);
      statePersistTimer = null;
    }
    const snapshot = pendingStateToPersist;
    if (!snapshot) return;
    pendingStateToPersist = null;
    try {
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, {recursive: true});
      }
      const tmpFile = `${dbFile}.${process.pid}.sync.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify(snapshot), 'utf-8');
      fs.renameSync(tmpFile, dbFile);
    } catch (err) {
      console.warn('Could not flush state synchronously to disk:', err);
    }
  }

  function saveState(nextState: AppStateSnapshot) {
    pendingStateToPersist = nextState;
    if (statePersistTimer) return;
    statePersistTimer = setTimeout(() => {
      statePersistTimer = null;
      void drainPendingStatePersist();
    }, 350);
  }

  return {loadState, saveState, flushStateSync};
}
