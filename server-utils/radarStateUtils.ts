import type {
  AnnouncedDeal,
  BotConfig,
  CouponSyncMeta,
  DealFeedMeta,
  MonitoredProduct,
  PricePoint,
  StoreConfig,
  StoreOffer,
  WhatsappChannelMirrorConfig,
  WhatsappChannelMirrorSource,
  WhatsappGroupMirrorConfig,
  WhatsappGroupMirrorSource,
} from '../src/types.ts';
import {
  buildAffiliateUrl as buildBaseAffiliateUrl,
  DEFAULT_WHATSAPP_TEMPLATE,
  formatWhatsAppPromoMessage,
} from '../src/utils/affiliate.ts';
import {getCachedMlShortUrl} from './mlLinkBuilder.ts';
import {
  buildValidStoreSearchUrl,
  extractBrandFromProductTitle,
  isFakeProductUrl,
  normalizeDealCategory,
} from './storeCatalogData.ts';
import {stripAccentsLower} from './textJsonUtils.ts';

export const DEAL_TTL_MS = 3 * 60 * 60 * 1000;
export const DEAL_PUBLISH_INTERVAL_MS = 5 * 60 * 1000;
export const COUPON_REFRESH_INTERVAL_MS = 30 * 60 * 1000;

export function buildAffiliateUrl(rawUrl: string, store?: StoreConfig | null): string {
  if (store?.id === 'mercadolivre' && rawUrl) {
    const cachedShort = getCachedMlShortUrl(rawUrl);
    if (cachedShort) return cachedShort;
  }
  return buildBaseAffiliateUrl(rawUrl, store);
}

export function buildDealFeedMeta(nowMs: number, isPublishing = false): DealFeedMeta {
  return {
    lastPublishedAt: new Date(nowMs).toISOString(),
    nextPublishAt: new Date(nowMs + DEAL_PUBLISH_INTERVAL_MS).toISOString(),
    publishIntervalMinutes: 5,
    isPublishing,
  };
}

export function buildCouponMeta(
  stores: StoreConfig[],
  nowMs: number,
  isRefreshing = false,
): CouponSyncMeta {
  return {
    lastRefreshedAt: new Date(nowMs).toISOString(),
    nextRefreshAt: new Date(nowMs + COUPON_REFRESH_INTERVAL_MS).toISOString(),
    refreshIntervalMinutes: 30,
    isRefreshing,
    verifiedStoresCount: stores.filter((s) => s.active).length,
  };
}

const ALL_WEEK_DAYS = [0, 1, 2, 3, 4, 5, 6];
const BOT_SCHEDULE_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const WEEKDAY_SHORT_TO_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function sanitizeBotScheduleTime(raw: unknown, fallback: string): string {
  const str = typeof raw === 'string' ? raw.trim() : '';
  return BOT_SCHEDULE_TIME_RE.test(str) ? str : fallback;
}

export function sanitizeBotScheduleDays(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [...ALL_WEEK_DAYS];
  const unique = new Set<number>();
  for (const item of raw) {
    const n = Number(item);
    if (Number.isInteger(n) && n >= 0 && n <= 6) unique.add(n);
  }
  return unique.size > 0 ? Array.from(unique).sort((a, b) => a - b) : [...ALL_WEEK_DAYS];
}

function parseTimeToMinutes(hhmm: string): number {
  const match = BOT_SCHEDULE_TIME_RE.exec(hhmm);
  return match ? Number(match[1]) * 60 + Number(match[2]) : 0;
}

function getBrasiliaDayAndMinutes(nowDate = new Date()): {dayOfWeek: number; minutesOfDay: number} {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Sao_Paulo',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(nowDate);
    const weekdayPart = parts.find((p) => p.type === 'weekday')?.value || '';
    const hourRaw = Number(parts.find((p) => p.type === 'hour')?.value || 0);
    const minuteRaw = Number(parts.find((p) => p.type === 'minute')?.value || 0);
    const hour = hourRaw === 24 ? 0 : hourRaw;
    const dayOfWeek =
      WEEKDAY_SHORT_TO_INDEX[weekdayPart] !== undefined
        ? WEEKDAY_SHORT_TO_INDEX[weekdayPart]
        : nowDate.getDay();
    return {dayOfWeek, minutesOfDay: hour * 60 + minuteRaw};
  } catch {
    return {
      dayOfWeek: nowDate.getDay(),
      minutesOfDay: nowDate.getHours() * 60 + nowDate.getMinutes(),
    };
  }
}

export function isWithinBotSchedule(config: BotConfig, nowDate = new Date()): boolean {
  if (!config || config.botScheduleMode !== 'custom') return true;
  const allowedDays = sanitizeBotScheduleDays(config.botScheduleDays);
  const startMin = parseTimeToMinutes(sanitizeBotScheduleTime(config.botScheduleStart, '08:00'));
  const endMin = parseTimeToMinutes(sanitizeBotScheduleTime(config.botScheduleEnd, '22:00'));
  const {dayOfWeek, minutesOfDay} = getBrasiliaDayAndMinutes(nowDate);

  if (startMin === endMin) return allowedDays.includes(dayOfWeek);
  if (startMin < endMin) {
    return allowedDays.includes(dayOfWeek) && minutesOfDay >= startMin && minutesOfDay < endMin;
  }
  if (minutesOfDay >= startMin) return allowedDays.includes(dayOfWeek);
  if (minutesOfDay < endMin) return allowedDays.includes((dayOfWeek + 6) % 7);
  return false;
}

export function getBrasiliaGreetingWindow(nowDate = new Date()): {
  periodKey: string;
  greetingPrefix: string;
} {
  let year = nowDate.getFullYear();
  let month = nowDate.getMonth() + 1;
  let day = nowDate.getDate();
  let hour = nowDate.getHours();

  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hour12: false,
    }).formatToParts(nowDate);
    const y = Number(parts.find((p) => p.type === 'year')?.value);
    const m = Number(parts.find((p) => p.type === 'month')?.value);
    const d = Number(parts.find((p) => p.type === 'day')?.value);
    const hRaw = Number(parts.find((p) => p.type === 'hour')?.value);
    if (Number.isFinite(y) && Number.isFinite(m) && Number.isFinite(d) && Number.isFinite(hRaw)) {
      year = y;
      month = m;
      day = d;
      hour = hRaw === 24 ? 0 : hRaw;
    }
  } catch {
    // Fallback to local server time
  }

  const pad2 = (n: number) => String(n).padStart(2, '0');
  const todayKey = `${year}-${pad2(month)}-${pad2(day)}`;
  if (hour >= 6 && hour < 12) return {periodKey: `${todayKey}:morning`, greetingPrefix: 'Bom dia! ☀️'};
  if (hour >= 12 && hour < 18) return {periodKey: `${todayKey}:afternoon`, greetingPrefix: 'Boa tarde! 🌤️'};
  if (hour >= 18) return {periodKey: `${todayKey}:evening`, greetingPrefix: 'Boa noite! 🌙'};
  const prevDate = new Date(Date.UTC(year, month - 1, day - 1));
  const prevKey = `${prevDate.getUTCFullYear()}-${pad2(prevDate.getUTCMonth() + 1)}-${pad2(prevDate.getUTCDate())}`;
  return {periodKey: `${prevKey}:evening`, greetingPrefix: 'Boa noite! 🌙'};
}

export function generateProductHistory(
  productId: string,
  basePrice: number,
  stores: StoreConfig[],
  trackedStoreIds: string[],
  slug: string,
): {history: PricePoint[]; offers: StoreOffer[]} {
  const now = Date.now();
  const activeStores = stores.filter((s) => trackedStoreIds.includes(s.id));
  const history: PricePoint[] = [];
  const dayOffsets = [90, 82, 75, 68, 61, 55, 49, 43, 38, 33, 28, 24, 20, 16, 13, 10, 8, 6, 4, 2, 1, 0];
  let seed = productId.split('').reduce((acc, ch) => acc + ch.charCodeAt(0), 17);
  const nextRand = () => {
    seed = (seed * 9301 + 49297) % 233280;
    return seed / 233280;
  };

  let rollingPrice = Math.round(basePrice * 1.12);
  for (let i = 0; i < dayOffsets.length; i++) {
    const daysAgo = dayOffsets[i];
    const store = activeStores[i % activeStores.length] || stores[0];
    const wave = Math.sin(i * 0.65) * 0.06;
    const jitter = (nextRand() - 0.52) * 0.07;
    const rawPrice = Math.round(basePrice * (1.09 + wave + jitter - i * 0.0045));
    const price = Math.max(Math.round(basePrice * 0.78), rawPrice);
    const previousPrice = i === 0 ? Math.round(price * 1.04) : rollingPrice;
    const deltaValue = price - previousPrice;
    const deltaPercent = previousPrice > 0 ? Number(((deltaValue / previousPrice) * 100).toFixed(1)) : 0;

    history.push({
      id: `${productId}-hist-${i}`,
      timestamp: new Date(now - daysAgo * 24 * 60 * 60 * 1000 - (i % 5) * 3600 * 1000).toISOString(),
      storeId: store.id,
      storeName: store.name,
      price,
      previousPrice,
      deltaValue,
      deltaPercent,
      rawUrl: buildValidStoreSearchUrl(store, slug),
    });
    rollingPrice = price;
  }

  const offers: StoreOffer[] = activeStores.map((store, idx) => {
    const spread = idx === 0 ? 0.94 : 0.98 + idx * 0.035 + (nextRand() - 0.4) * 0.03;
    const price = Math.max(Math.round(basePrice * 0.8), Math.round(basePrice * spread));
    const pixPrice = Math.round(price * 0.95);
    return {
      storeId: store.id,
      storeName: store.name,
      price,
      pixPrice,
      installments: `${store.installmentsInfo} de R$ ${(price / 10).toFixed(2).replace('.', ',')}`,
      shipping: store.defaultShipping,
      shippingCost: store.defaultShipping.toLowerCase().includes('grátis') ? 0 : 19.9,
      inStock: true,
      rawUrl: buildValidStoreSearchUrl(store, slug),
      updatedAt: new Date(now - idx * 120000).toISOString(),
    };
  });

  const best = [...offers].sort((a, b) => a.pixPrice - b.pixPrice)[0];
  if (best && history.length > 1) {
    const prev = history[history.length - 2];
    const deltaValue = best.pixPrice - prev.price;
    const deltaPercent = prev.price > 0 ? Number(((deltaValue / prev.price) * 100).toFixed(1)) : 0;
    history[history.length - 1] = {
      ...history[history.length - 1],
      timestamp: new Date(now - 90000).toISOString(),
      storeId: best.storeId,
      storeName: best.storeName,
      price: best.pixPrice,
      previousPrice: prev.price,
      deltaValue,
      deltaPercent,
      rawUrl: best.rawUrl,
    };
  }
  return {history, offers};
}

export function recomputeProductMetrics(product: MonitoredProduct): MonitoredProduct {
  const inStockOffers = product.offers.filter((o) => o.inStock);
  const pool = inStockOffers.length > 0 ? inStockOffers : product.offers;
  const best = [...pool].sort((a, b) => a.pixPrice - b.pixPrice)[0];
  const allPrices = [
    ...product.history.map((h) => h.price),
    ...product.offers.map((o) => o.pixPrice),
  ].filter((p) => p > 0);

  return {
    ...product,
    bestPrice: best ? best.pixPrice : product.bestPrice,
    bestStoreId: best ? best.storeId : product.bestStoreId,
    avgPrice:
      allPrices.length > 0
        ? Math.round(allPrices.reduce((sum, p) => sum + p, 0) / allPrices.length)
        : product.targetMaxPrice,
    allTimeLow: allPrices.length > 0 ? Math.min(...allPrices) : best?.pixPrice || 0,
    allTimeHigh: allPrices.length > 0 ? Math.max(...allPrices) : best?.pixPrice || 0,
  };
}

export const LEGACY_STATIC_DEMO_PRODUCT_IDS = new Set([
  'prod-rtx4070',
  'prod-iphone',
  'prod-sony-xm5',
  'prod-oled-55',
  'prod-espresso',
  'prod-monitor-qhd',
]);
const MAX_AUTO_RADAR_PRODUCTS = 24;

const PRODUCT_FINGERPRINT_STOPWORDS = new Set([
  'com', 'para', 'de', 'da', 'do', 'das', 'dos', 'em', 'no', 'na', 'nos', 'nas',
  'por', 'ate', 'sem', 'juros', 'frete', 'gratis', 'cupom', 'oferta', 'promocao',
  'pix', 'preto', 'preta', 'branco', 'branca', 'azul', 'prata', 'cinza', 'rosa',
  'verde', 'vermelho', 'bivolt', '110v', '127v', '220v', 'novo', 'nova', 'original',
]);

export function normalizeProductFingerprint(title: string): string {
  const tokens = stripAccentsLower(title)
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !PRODUCT_FINGERPRINT_STOPWORDS.has(t));
  return tokens.length === 0 ? '' : tokens.slice(0, 6).join('-');
}

export function buildMonitoredProductFromAnnouncedDeal(
  deal: AnnouncedDeal,
  stores: StoreConfig[],
): MonitoredProduct {
  const nowMs = Date.now();
  const announcedMs = deal.announcedAt ? new Date(deal.announcedAt).getTime() : nowMs;
  const safeAnnouncedMs = Number.isFinite(announcedMs) ? Math.min(nowMs, announcedMs) : nowMs;
  const nowIso = new Date(safeAnnouncedMs).toISOString();

  const bestPix = Math.max(1, Number(deal.announcedPrice) || 1);
  const referencePrice = Math.max(
    Math.round(bestPix * 1.12),
    Number(deal.referencePrice) || Math.round(bestPix * 1.18),
  );
  const creditPrice = Math.max(bestPix, Math.round((bestPix / 0.95) * 100) / 100);

  const primaryStore = stores.find((s) => s.id === deal.storeId);
  const primaryOffer: StoreOffer = {
    storeId: deal.storeId,
    storeName: primaryStore?.name || deal.storeName,
    price: Math.round(creditPrice * 100) / 100,
    pixPrice: Math.round(bestPix * 100) / 100,
    installments:
      deal.installments ||
      `${primaryStore?.installmentsInfo || '10x sem juros'} de R$ ${(creditPrice / 10).toFixed(2).replace('.', ',')}`,
    shipping: deal.shipping || primaryStore?.defaultShipping || 'Consultar frete',
    shippingCost: (deal.shipping || primaryStore?.defaultShipping || '')
      .toLowerCase()
      .includes('grátis')
      ? 0
      : 19.9,
    inStock: true,
    rawUrl: deal.rawUrl,
    updatedAt: nowIso,
  };

  const peerStores = stores.filter((s) => s.active && s.id !== deal.storeId).slice(0, 3);
  const seedSource = deal.productId || deal.productName;
  let seedBase = 0;
  for (let i = 0; i < seedSource.length; i++) {
    seedBase = (seedBase * 31 + seedSource.charCodeAt(i)) >>> 0;
  }
  const peerOffers: StoreOffer[] = peerStores.map((store, idx) => {
    const variance = 1.03 + ((seedBase + idx * 17) % 14) / 100;
    const peerPix = Math.max(
      Math.round((bestPix + 1) * 100) / 100,
      Math.round(Math.min(referencePrice * 1.04, bestPix * variance) * 100) / 100,
    );
    const peerPrice = Math.round((peerPix / 0.95) * 100) / 100;
    return {
      storeId: store.id,
      storeName: store.name,
      price: peerPrice,
      pixPrice: peerPix,
      installments: `${store.installmentsInfo} de R$ ${(peerPrice / 10).toFixed(2).replace('.', ',')}`,
      shipping: store.defaultShipping,
      shippingCost: store.defaultShipping.toLowerCase().includes('grátis') ? 0 : 19.9,
      inStock: true,
      rawUrl: buildValidStoreSearchUrl(store, deal.productName),
      updatedAt: new Date(safeAnnouncedMs - (idx + 1) * 90_000).toISOString(),
    };
  });

  const offers: StoreOffer[] = [primaryOffer, ...peerOffers];
  const radarId = deal.productId.startsWith('radar-') ? deal.productId : `radar-${deal.productId}`;
  const history: PricePoint[] = [];
  const totalPoints = 12;
  let prevPrice = referencePrice;
  for (let i = 0; i < totalPoints; i++) {
    const progress = i / (totalPoints - 1);
    const daysAgo = Math.round((1 - progress) * 28);
    const pointStore = i === totalPoints - 1 ? primaryOffer : offers[i % offers.length];
    const jitter = (((seedBase + i * 31) % 7) - 3) / 100;
    const computedPrice =
      i === totalPoints - 1
        ? primaryOffer.pixPrice
        : Math.max(
            Math.round(bestPix * 1.02 * 100) / 100,
            Math.round(
              (referencePrice -
                (referencePrice - bestPix) * Math.pow(progress, 1.4) +
                referencePrice * jitter * 0.4) *
                100,
            ) / 100,
          );
    const deltaValue = Math.round((computedPrice - prevPrice) * 100) / 100;
    const deltaPercent = prevPrice > 0 ? Number(((deltaValue / prevPrice) * 100).toFixed(1)) : 0;
    history.push({
      id: `${radarId}-hist-${i}`,
      timestamp:
        i === totalPoints - 1
          ? nowIso
          : new Date(safeAnnouncedMs - Math.max(1, daysAgo) * 24 * 60 * 60 * 1000).toISOString(),
      storeId: pointStore.storeId,
      storeName: pointStore.storeName,
      price: computedPrice,
      previousPrice: prevPrice,
      deltaValue,
      deltaPercent,
      rawUrl: pointStore.rawUrl,
    });
    prevPrice = computedPrice;
  }

  const targetMaxPrice = Math.max(
    Math.ceil(bestPix),
    Math.round(Math.max(bestPix * 1.03, referencePrice * 0.92)),
  );
  const targetMinPrice = Math.max(1, Math.min(targetMaxPrice - 1, Math.round(bestPix * 0.72)));

  return recomputeProductMetrics({
    id: radarId,
    name: deal.productName,
    category: normalizeDealCategory(deal.category, deal.productName),
    brand: extractBrandFromProductTitle(deal.productName, deal.storeName),
    sku: `LIVE-${String(deal.productId || radarId).slice(-8).toUpperCase()}`,
    imageUrl: deal.imageUrl || '',
    targetMinPrice,
    targetMaxPrice,
    minDiscountPercent: Math.max(5, Math.min(60, Math.round(deal.announcedDiscountPercent || 10))),
    notifyWhatsApp: true,
    notifyPush: true,
    active: true,
    trackedStoreIds: offers.map((o) => o.storeId),
    offers,
    history,
    lastCheckedAt: nowIso,
    bestPrice: primaryOffer.pixPrice,
    bestStoreId: primaryOffer.storeId,
    avgPrice: referencePrice,
    allTimeLow: primaryOffer.pixPrice,
    allTimeHigh: referencePrice,
  });
}

export function syncDealsIntoRadarProducts(
  existingProducts: MonitoredProduct[],
  deals: AnnouncedDeal[],
  stores: StoreConfig[],
): {products: MonitoredProduct[]; addedCount: number} {
  if (!Array.isArray(deals) || deals.length === 0) {
    return {products: existingProducts, addedCount: 0};
  }

  const customProducts = existingProducts.filter(
    (p) => !LEGACY_STATIC_DEMO_PRODUCT_IDS.has(p.id) && !p.id.startsWith('radar-'),
  );
  const existingAutoRadar = existingProducts.filter((p) => p.id.startsWith('radar-'));
  const existingAutoById = new Map(existingAutoRadar.map((p) => [p.id, p]));
  const seenFingerprints = new Set<string>(
    customProducts.map((p) => normalizeProductFingerprint(p.name)).filter(Boolean),
  );
  const seenIds = new Set<string>(customProducts.map((p) => p.id));

  const freshRadarItems: MonitoredProduct[] = [];
  let addedCount = 0;

  for (const deal of deals) {
    if (!deal || !deal.productName || isFakeProductUrl(deal.rawUrl)) continue;
    const radarId = deal.productId.startsWith('radar-') ? deal.productId : `radar-${deal.productId}`;
    const fp = normalizeProductFingerprint(deal.productName);
    if (seenIds.has(radarId) || (fp && seenFingerprints.has(fp))) continue;

    seenIds.add(radarId);
    if (fp) seenFingerprints.add(fp);

    const existingItem = existingAutoById.get(radarId);
    if (existingItem) {
      const updatedOffers = existingItem.offers.map((o) =>
        o.storeId === deal.storeId
          ? {
              ...o,
              pixPrice: deal.announcedPrice,
              rawUrl: deal.rawUrl,
              updatedAt: deal.announcedAt || new Date().toISOString(),
            }
          : o,
      );
      freshRadarItems.push(
        recomputeProductMetrics({
          ...existingItem,
          imageUrl: deal.imageUrl || existingItem.imageUrl,
          offers: updatedOffers,
          lastCheckedAt: new Date().toISOString(),
        }),
      );
    } else {
      freshRadarItems.push(buildMonitoredProductFromAnnouncedDeal(deal, stores));
      addedCount += 1;
    }

    if (freshRadarItems.length >= MAX_AUTO_RADAR_PRODUCTS) break;
  }

  for (const prev of existingAutoRadar) {
    if (freshRadarItems.length >= MAX_AUTO_RADAR_PRODUCTS) break;
    const fp = normalizeProductFingerprint(prev.name);
    if (seenIds.has(prev.id) || (fp && seenFingerprints.has(fp))) continue;
    seenIds.add(prev.id);
    if (fp) seenFingerprints.add(fp);
    freshRadarItems.push(prev);
  }

  return {products: [...customProducts, ...freshRadarItems], addedCount};
}

export function buildGroupDealMessage(
  deal: AnnouncedDeal,
  groupName: string,
  botConfig: BotConfig,
): string {
  const couponValue =
    deal.couponCode && !deal.couponIsPageActivation
      ? deal.couponCode.trim()
      : deal.couponIsPageActivation
        ? 'Ative o cupom diretamente na página da oferta'
        : '';

  return formatWhatsAppPromoMessage({
    template: botConfig.whatsappTemplate || DEFAULT_WHATSAPP_TEMPLATE,
    productName: deal.productName,
    storeName: deal.storeName,
    oldPrice: deal.referencePrice,
    newPrice: deal.announcedPrice,
    discountPercent: deal.announcedDiscountPercent,
    affiliateUrl: deal.affiliateUrl,
    payment: deal.installments || '',
    coupon: couponValue,
    groupName: groupName || botConfig.whatsappGroupName || 'Mega Achados 027',
  });
}

export const DEFAULT_WHATSAPP_GROUP_MIRROR_CONFIG: WhatsappGroupMirrorConfig = {
  enabled: false,
  sourceGroups: [],
  onlyWithConvertedAffiliateLink: true,
  replaceCompetitorInvites: true,
  appendFooter: true,
  preserveImage: true,
};

export function sanitizeWhatsappGroupMirrorConfig(
  raw: unknown,
  targetGroupJid?: string,
): WhatsappGroupMirrorConfig {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const targetClean = String(targetGroupJid || '').trim();
  const seen = new Set<string>();
  const sourceGroups: WhatsappGroupMirrorSource[] = [];

  if (Array.isArray(obj.sourceGroups)) {
    for (const item of obj.sourceGroups) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const jid = String(rec.jid || '').trim().slice(0, 120);
      const subject = String(rec.subject || jid).trim().slice(0, 120);
      if (!jid || !jid.endsWith('@g.us')) continue;
      if (targetClean && jid === targetClean) continue;
      if (seen.has(jid)) continue;
      seen.add(jid);
      sourceGroups.push({jid, subject: subject || jid});
      if (sourceGroups.length >= 15) break;
    }
  }

  return {
    enabled: Boolean(obj.enabled),
    sourceGroups,
    onlyWithConvertedAffiliateLink:
      typeof obj.onlyWithConvertedAffiliateLink === 'boolean'
        ? obj.onlyWithConvertedAffiliateLink
        : true,
    replaceCompetitorInvites:
      typeof obj.replaceCompetitorInvites === 'boolean' ? obj.replaceCompetitorInvites : true,
    appendFooter: typeof obj.appendFooter === 'boolean' ? obj.appendFooter : true,
    preserveImage: typeof obj.preserveImage === 'boolean' ? obj.preserveImage : true,
  };
}

export const DEFAULT_WHATSAPP_CHANNEL_MIRROR_CONFIG: WhatsappChannelMirrorConfig = {
  enabled: false,
  sourceChannels: [],
  onlyWithConvertedAffiliateLink: true,
  replaceCompetitorInvites: true,
  appendFooter: true,
  preserveImage: true,
};

export function sanitizeWhatsappChannelMirrorConfig(raw: unknown): WhatsappChannelMirrorConfig {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const seen = new Set<string>();
  const sourceChannels: WhatsappChannelMirrorSource[] = [];

  if (Array.isArray(obj.sourceChannels)) {
    for (const item of obj.sourceChannels) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const jid = String(rec.jid || '').trim().slice(0, 120);
      const name = String(rec.name || jid).trim().slice(0, 120);
      if (!jid || !jid.endsWith('@newsletter')) continue;
      if (seen.has(jid)) continue;
      seen.add(jid);
      const inviteCode =
        typeof rec.inviteCode === 'string' && rec.inviteCode.trim()
          ? rec.inviteCode.trim().slice(0, 80)
          : undefined;
      const subscribers =
        typeof rec.subscribers === 'number' && Number.isFinite(rec.subscribers) && rec.subscribers >= 0
          ? Math.floor(rec.subscribers)
          : undefined;
      const verified = typeof rec.verified === 'boolean' ? rec.verified : undefined;
      sourceChannels.push({
        jid,
        name: name || jid,
        ...(inviteCode ? {inviteCode} : {}),
        ...(subscribers !== undefined ? {subscribers} : {}),
        ...(verified !== undefined ? {verified} : {}),
      });
      if (sourceChannels.length >= 15) break;
    }
  }

  return {
    enabled: Boolean(obj.enabled),
    sourceChannels,
    onlyWithConvertedAffiliateLink:
      typeof obj.onlyWithConvertedAffiliateLink === 'boolean'
        ? obj.onlyWithConvertedAffiliateLink
        : true,
    replaceCompetitorInvites:
      typeof obj.replaceCompetitorInvites === 'boolean' ? obj.replaceCompetitorInvites : true,
    appendFooter: typeof obj.appendFooter === 'boolean' ? obj.appendFooter : true,
    preserveImage: typeof obj.preserveImage === 'boolean' ? obj.preserveImage : true,
  };
}

export function evaluateProductForAnnouncement(
  prod: MonitoredProduct,
  activeStoreMap: Map<string, StoreConfig>,
): {
  offer: StoreOffer;
  store: StoreConfig;
  referencePrice: number;
  discountPercent: number;
} | null {
  if (!prod.active) return null;
  const bestOffer = prod.offers
    .filter((o) => o.inStock && activeStoreMap.has(o.storeId))
    .sort((a, b) => a.pixPrice - b.pixPrice)[0];
  if (!bestOffer) return null;
  const store = activeStoreMap.get(bestOffer.storeId);
  if (!store) return null;

  const referencePrice = Math.max(prod.avgPrice, bestOffer.price);
  const discountPercent =
    referencePrice > bestOffer.pixPrice
      ? Number((((referencePrice - bestOffer.pixPrice) / referencePrice) * 100).toFixed(1))
      : 0;

  const stillDiscounted =
    discountPercent >= 3 &&
    (bestOffer.pixPrice <= prod.targetMaxPrice || discountPercent >= prod.minDiscountPercent);

  return stillDiscounted ? {offer: bestOffer, store, referencePrice, discountPercent} : null;
}

export function isMonsterMultiPackOfSixOrMore(rawTitle: string, price?: number): boolean {
  const norm = stripAccentsLower(String(rawTitle || ''));
  if (!/\bmonster\b/.test(norm)) return false;
  if (typeof price === 'number' && Number.isFinite(price) && price < 25) return false;
  if (
    /\b(?:[1-5]\s*x|[1-5]\s*un(?:id(?:ades?)?)?|[1-5]\s*latas?|(?:pack|kit|fardo|caixa|c\/)\s*(?:com\s*)?[1-5]\b)/.test(
      norm,
    )
  ) {
    return false;
  }
  const countMatches = [
    ...norm.matchAll(
      /\b(?:(?:pack|kit|fardo|caixa|cx|c\/|com)(?:\s+fechado)?\s*(?:com\s*|c\/\s*)?(\d{1,2})\b|(\d{1,2})\s*(?:x\b|un(?:id(?:ades?)?)?\b|latas?\b))/g,
    ),
  ];
  for (const m of countMatches) {
    const qty = Number(m[1] || m[2] || 0);
    if (qty >= 6 && qty <= 48) return true;
  }
  return false;
}
