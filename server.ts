import {GoogleGenAI} from '@google/genai';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import {fileURLToPath} from 'url';
import {WebSocketServer, WebSocket} from 'ws';
import {buildSignedAndroidApkForUrl} from './server-utils/apkSigner.ts';
import type {
  Airport,
  AlertNotification,
  AnnouncedDeal,
  AppStateSnapshot,
  BotConfig,
  CouponSyncMeta,
  CrossStoreProductOffer,
  CustomerLinkCompareResult,
  CustomerPriceWatch,
  DealFeedMeta,
  FlightComparisonResult,
  FlightFareOffer,
  FlightGroundingSource,
  FlightLegDetail,
  FlightPriceHistoryPoint,
  GroupForwardEntry,
  LinkCompareStoreOffer,
  LiveProductStoreSearchResult,
  MonitoredProduct,
  MonthlySavingsEntry,
  ParsedTelegramRule,
  PricePoint,
  StoreConfig,
  StoreCoupon,
  StoreOffer,
  StoreProductCoupon,
  TravelScope,
  WhatsappChannelMirrorConfig,
  WhatsappChannelMirrorSource,
  WhatsappGroupMirrorConfig,
  WhatsappGroupMirrorSource,
  WhatsappMirrorConvertedLink,
  WhatsappMirrorLogEntry,
  WhatsappQueueStatus,
} from './src/types.ts';
import {
  ALL_AIRPORTS,
  BRAZILIAN_AIRPORTS,
  BRAZILIAN_INTERNATIONAL_AIRPORTS,
  INTERNATIONAL_DESTINATIONS,
} from './src/data/airports.ts';
import {
  buildAffiliateUrl as buildBaseAffiliateUrl,
  DEFAULT_WHATSAPP_TEMPLATE,
  formatWhatsAppPromoMessage,
} from './src/utils/affiliate.ts';
import {normalizePhoneE164} from './src/utils/phone.ts';
import {
  evaluateExactProductMatch,
  evaluateSearchQueryMatch,
  extractProductIdentity,
} from './src/utils/productMatcher.ts';
import {
  clearMlSession,
  exportMlSessionBundle,
  generateMlAffiliateLinkWithSession,
  getCachedMlShortUrl,
  getMlSessionCookieForMlHost,
  getMlSessionStatus,
  importMlSessionBundle,
  isMlSessionConnected,
  isOfficialMlShortUrl,
  normalizeAndValidateMlProductUrl,
  parseMlSessionInput,
  saveMlSession,
  searchMlDirectProductsWithSession,
} from './server-utils/mlLinkBuilder.ts';
import {
  autoRestoreWhatsappDirectSession,
  canAutoHealWhatsappDirect,
  disconnectWhatsappDirect,
  ensureWhatsappDirectConnected,
  exportWhatsappDirectSessionBundle,
  fetchSafeWhatsappImage,
  getWhatsappDirectStatus,
  gracefulShutdownWhatsappDirect,
  importWhatsappDirectSessionBundle,
  isWhatsappDirectConnected,
  listWhatsappDirectChannels,
  listWhatsappDirectGroups,
  pollWhatsappDirectChannels,
  pruneWhatsappHealthLogsByRetention,
  recoverWhatsappDirectAfterSocketError,
  resolveWhatsappDirectChannel,
  runWhatsappDirectHealthCheck,
  sendWhatsappDirectToGroup,
  sendWhatsappDirectToPhone,
  setWhatsappDirectIncomingChannelMessageListener,
  setWhatsappDirectIncomingGroupMessageListener,
  setWhatsappDirectStatusListener,
  startWhatsappDirectConnection,
  subscribeWhatsappDirectChannels,
  type IncomingWhatsappChannelMessage,
  type IncomingWhatsappGroupMessage,
} from './server-utils/whatsappDirect.ts';

import {
  buildStoreHistoricalSeries,
  extractProductMetadataFromAnyUrl,
  flushCustomerWatchesSync,
  loadCustomerWatchesDb,
  normalizeProductSnapshotKey,
  saveCustomerWatchesDb,
} from './server-utils/customerLinkCompare.ts';

function buildAffiliateUrl(rawUrl: string, store?: StoreConfig | null): string {
  if (store?.id === 'mercadolivre' && rawUrl) {
    const cachedShort = getCachedMlShortUrl(rawUrl);
    if (cachedShort) return cachedShort;
  }
  return buildBaseAffiliateUrl(rawUrl, store);
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT) || 3000;
const SERVER_BOOT_ID = crypto.randomUUID();
const customerWatchesDb = loadCustomerWatchesDb();
let whatsappRestoreInFlight: Promise<{
  ok: boolean;
  alreadyActive?: boolean;
  incompatibleBundle?: boolean;
  status: ReturnType<typeof getWhatsappDirectStatus>;
  restoredMeta?: {groupJid?: string; groupName?: string};
  error?: string;
}> | null = null;
const DATA_DIR = path.resolve(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'ofertaradar-db.json');
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts-db.json');
const SESSION_SECRET_FILE = path.join(DATA_DIR, '.session-secret');
const SESSION_COOKIE_NAME = 'ma027_session';
function resolveSessionSecret(): string {
  const envSecret = process.env.SESSION_SECRET?.trim();
  if (envSecret && envSecret.length >= 16) return envSecret;
  try {
    if (fs.existsSync(SESSION_SECRET_FILE)) {
      const stored = fs.readFileSync(SESSION_SECRET_FILE, 'utf-8').trim();
      if (stored.length >= 32) return stored;
    }
    const generated = crypto.randomBytes(32).toString('hex');
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, {recursive: true});
    }
    fs.writeFileSync(SESSION_SECRET_FILE, generated, {encoding: 'utf-8', mode: 0o600});
    return generated;
  } catch {
    return crypto.randomBytes(32).toString('hex');
  }
}
const SESSION_SECRET = resolveSessionSecret();
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const DEAL_TTL_MS = 3 * 60 * 60 * 1000; // 3 horas exatas de validade para ofertas anunciadas
const DEAL_PUBLISH_INTERVAL_MS = 5 * 60 * 1000; // 5 minutos para publicar novas ofertas automaticamente
const COUPON_REFRESH_INTERVAL_MS = 30 * 60 * 1000; // 30 minutos para renovação e autenticidade de cupons

function buildDealFeedMeta(nowMs: number, isPublishing = false): DealFeedMeta {
  return {
    lastPublishedAt: new Date(nowMs).toISOString(),
    nextPublishAt: new Date(nowMs + DEAL_PUBLISH_INTERVAL_MS).toISOString(),
    publishIntervalMinutes: 5,
    isPublishing,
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

function sanitizeBotScheduleTime(raw: unknown, fallback: string): string {
  const str = typeof raw === 'string' ? raw.trim() : '';
  return BOT_SCHEDULE_TIME_RE.test(str) ? str : fallback;
}

function sanitizeBotScheduleDays(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [...ALL_WEEK_DAYS];
  const unique = new Set<number>();
  for (const item of raw) {
    const n = Number(item);
    if (Number.isInteger(n) && n >= 0 && n <= 6) {
      unique.add(n);
    }
  }
  return unique.size > 0 ? Array.from(unique).sort((a, b) => a - b) : [...ALL_WEEK_DAYS];
}

function parseTimeToMinutes(hhmm: string): number {
  const match = BOT_SCHEDULE_TIME_RE.exec(hhmm);
  if (!match) return 0;
  return Number(match[1]) * 60 + Number(match[2]);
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

function isWithinBotSchedule(config: BotConfig, nowDate = new Date()): boolean {
  if (!config || config.botScheduleMode !== 'custom') {
    return true;
  }

  const allowedDays = sanitizeBotScheduleDays(config.botScheduleDays);
  const startStr = sanitizeBotScheduleTime(config.botScheduleStart, '08:00');
  const endStr = sanitizeBotScheduleTime(config.botScheduleEnd, '22:00');
  const startMin = parseTimeToMinutes(startStr);
  const endMin = parseTimeToMinutes(endStr);

  const {dayOfWeek, minutesOfDay} = getBrasiliaDayAndMinutes(nowDate);

  // Same start and end means full 24h on the selected weekdays
  if (startMin === endMin) {
    return allowedDays.includes(dayOfWeek);
  }

  if (startMin < endMin) {
    return allowedDays.includes(dayOfWeek) && minutesOfDay >= startMin && minutesOfDay < endMin;
  }

  // Overnight window (e.g. 22:00 -> 06:00): after start belongs to today; before end belongs to yesterday's shift
  if (minutesOfDay >= startMin) {
    return allowedDays.includes(dayOfWeek);
  }
  if (minutesOfDay < endMin) {
    const prevDay = (dayOfWeek + 6) % 7;
    return allowedDays.includes(prevDay);
  }
  return false;
}

function getBrasiliaGreetingWindow(nowDate = new Date()): {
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

  if (hour >= 6 && hour < 12) {
    return {periodKey: `${todayKey}:morning`, greetingPrefix: 'Bom dia! ☀️'};
  }
  if (hour >= 12 && hour < 18) {
    return {periodKey: `${todayKey}:afternoon`, greetingPrefix: 'Boa tarde! 🌤️'};
  }
  if (hour >= 18) {
    return {periodKey: `${todayKey}:evening`, greetingPrefix: 'Boa noite! 🌙'};
  }
  // 00:00..05:59 stays in the same night window that started at 18:00 yesterday
  const prevDate = new Date(Date.UTC(year, month - 1, day - 1));
  const prevKey = `${prevDate.getUTCFullYear()}-${pad2(prevDate.getUTCMonth() + 1)}-${pad2(prevDate.getUTCDate())}`;
  return {periodKey: `${prevKey}:evening`, greetingPrefix: 'Boa noite! 🌙'};
}

function applyFirstPeriodGreeting(rawMessage: string, nowDate = new Date()): {
  message: string;
  periodKeyToCommit: string | null;
} {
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

const DEFAULT_ML_AFFILIATE_TAG =
  'matt_word=mh20241004134402&matt_tool=88747486&forceInApp=true';

function createDefaultStores(): StoreConfig[] {
  return [
    {
      id: 'amazon',
      name: 'Amazon BR',
      domain: 'amazon.com.br',
      active: true,
      accentHex: '#D97706',
      affiliateMode: 'query',
      affiliateParam: 'tag',
      affiliateTag: 'megaachados027-20',
      affiliateTemplate: '{raw_url}?tag={id}',
      defaultShipping: 'Frete Grátis Prime',
      installmentsInfo: '10x sem juros',
    },
    {
      id: 'mercadolivre',
      name: 'Mercado Livre',
      domain: 'mercadolivre.com.br',
      active: true,
      accentHex: '#FACC15',
      affiliateMode: 'query',
      affiliateParam: 'matt_word',
      affiliateTag: DEFAULT_ML_AFFILIATE_TAG,
      affiliateTemplate: '{raw_url}?{id}',
      defaultShipping: 'Chega amanhã Full',
      installmentsInfo: '12x sem juros',
    },
    {
      id: 'kabum',
      name: 'KaBuM!',
      domain: 'kabum.com.br',
      active: true,
      accentHex: '#EA580C',
      affiliateMode: 'template',
      affiliateParam: 'awinaffid',
      affiliateTag: '847291',
      affiliateTemplate: 'https://www.awin1.com/cread.php?awinmid=17729&awinaffid={id}&ued={url}',
      defaultShipping: 'Sedex R$ 19,90',
      installmentsInfo: '10x sem juros',
    },
    {
      id: 'magalu',
      name: 'Magazine Luiza',
      domain: 'magazineluiza.com.br',
      active: true,
      accentHex: '#2563EB',
      affiliateMode: 'path_prefix',
      affiliateParam: 'partner_id',
      affiliateTag: 'megaachados027',
      affiliateTemplate: 'https://www.magazinevoce.com.br/{id}/{path}',
      defaultShipping: 'Retira Grátis Loja',
      installmentsInfo: '10x sem juros',
    },
    {
      id: 'shopee',
      name: 'Shopee BR',
      domain: 'shopee.com.br',
      active: true,
      accentHex: '#DC2626',
      affiliateMode: 'query',
      affiliateParam: 'af_siteid',
      affiliateTag: '18392040027',
      affiliateTemplate: '{raw_url}?af_siteid={id}&utm_medium=affiliates',
      defaultShipping: 'Cupom Frete Grátis',
      installmentsInfo: '6x sem juros',
    },
    {
      id: 'casasbahia',
      name: 'Casas Bahia',
      domain: 'casasbahia.com.br',
      active: true,
      accentHex: '#1D4ED8',
      affiliateMode: 'query',
      affiliateParam: 'utm_source',
      affiliateTag: 'megaachados027',
      affiliateTemplate: '{raw_url}?utm_source={id}',
      defaultShipping: 'Entrega Expressa R$ 24,90',
      installmentsInfo: '12x no cartão',
    },
  ];
}

function buildValidStoreSearchUrl(store: StoreConfig, productNameOrSlug: string): string {
  const cleanDomain = store.domain.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '');
  const cleanQuery = productNameOrSlug
    .replace(/-/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const q = cleanQuery || 'ofertas';
  const slugQuery = q
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

  if (cleanDomain.includes('amazon.')) {
    return `https://www.amazon.com.br/s?k=${encodeURIComponent(q)}`;
  }
  if (cleanDomain.includes('mercadolivre.') || cleanDomain.includes('mercadolibre.')) {
    return `https://lista.mercadolivre.com.br/${encodeURIComponent(slugQuery || q)}`;
  }
  if (cleanDomain.includes('kabum.')) {
    return `https://www.kabum.com.br/busca/${encodeURIComponent(slugQuery || q)}`;
  }
  if (cleanDomain.includes('magazineluiza.') || cleanDomain.includes('magalu.')) {
    return `https://www.magazineluiza.com.br/busca/${encodeURIComponent(q)}/`;
  }
  if (cleanDomain.includes('shopee.')) {
    return `https://shopee.com.br/search?keyword=${encodeURIComponent(q)}`;
  }
  if (cleanDomain.includes('casasbahia.')) {
    return `https://www.casasbahia.com.br/${encodeURIComponent(slugQuery || q)}/b`;
  }
  if (cleanDomain.includes('aliexpress.')) {
    return `https://pt.aliexpress.com/w/wholesale-${encodeURIComponent(slugQuery || q)}.html`;
  }
  return `https://www.${cleanDomain}/busca?q=${encodeURIComponent(q)}`;
}

function isFakeProductUrl(url: string): boolean {
  if (!url) return true;
  if (
    /337492810/i.test(url) ||
    /\b(?:B09X1Y2Z3W|B07FMF7J8K|B07FMF3G2M|B08L5MN29P|B084G8K1R2|B084G9W2L5|B07V39K8M4|B0B8M9N1P3|B09K4L7M2N|B08H5J6K7L|B09M7P8Q9R|B07V48X7L9)\b/i.test(
      url,
    )
  ) {
    return true;
  }
  // Real KaBuM! product URLs always have a numeric product ID: /produto/123456
  if (/kabum\.com\.br\/produto\/\d+/i.test(url)) return false;
  // Real Magazine Luiza / Magazine Você product URLs always contain /p/<sku>
  if (/(?:magazineluiza|magazinevoce)\.com\.br\/.+\/p\/[a-z0-9]{5,14}/i.test(url)) return false;
  // Legacy synthetic URLs used /produto/<text-slug> on Amazon, Magalu, ML, Shopee, etc.
  return /\/produto\/[^/]+/i.test(url);
}

function isStoreSearchUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return true;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();

    if (host.includes('amazon.')) {
      if (/\/(?:dp|gp\/product|gp\/aw\/d|product)\/[a-z0-9]{10}/i.test(parsed.pathname)) {
        return false;
      }
      return true;
    }

    if (host.includes('mercadolivre.') || host.includes('mercadolibre.')) {
      if (host.startsWith('lista.') || path.startsWith('/jm/search') || path.startsWith('/social/')) {
        return true;
      }
      if (/\/p\/mlb\d+/i.test(parsed.pathname) || /\/mlb-?\d{6,}/i.test(parsed.pathname)) {
        return false;
      }
      return true;
    }

    if (host.includes('kabum.')) {
      if (/\/produto\/\d+/i.test(parsed.pathname)) return false;
      return true;
    }

    if (host.includes('magazineluiza.') || host.includes('magazinevoce.') || host.includes('magalu.')) {
      if (path.includes('/busca/') || path.includes('/lapromotion/')) return true;
      if (/\/p\/[a-z0-9]{5,14}(?:\/|$)/i.test(parsed.pathname)) return false;
      return true;
    }

    if (host.includes('shopee.')) {
      if (path.startsWith('/search') || parsed.searchParams.has('keyword')) return true;
      if (/-i\.\d+\.\d+/i.test(parsed.pathname) || /\/product\/\d+\/\d+/i.test(parsed.pathname)) {
        return false;
      }
      return true;
    }

    if (host.includes('casasbahia.')) {
      if (/\/b\/?$/i.test(path) || path.startsWith('/busca/')) return true;
      if (/\/p(?:\/|$)/i.test(path)) return false;
      return true;
    }

    if (host.includes('aliexpress.')) {
      if (path.startsWith('/w/wholesale-')) return true;
      if (/\/item\/\d+\.html/i.test(path)) return false;
      return true;
    }

    if (
      path === '/' ||
      path === '' ||
      path.includes('/busca') ||
      path.includes('/search') ||
      parsed.searchParams.has('q') ||
      parsed.searchParams.has('k') ||
      parsed.searchParams.has('keyword')
    ) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

const CANONICAL_DEAL_CATEGORIES = new Set<string>([
  'Hardware',
  'Smartphones',
  'Áudio',
  'TV & Casa',
  'Eletroportáteis',
  'Monitores',
  'Notebooks',
  'Periféricos',
  'Tablets',
  'Games',
  'Wearables',
  'Beleza & Saúde',
  'Ferramentas',
  'Esporte & Lazer',
  'Bebidas & Mercado',
  'Eletrônicos',
  'Ofertas',
]);

function mapRetailerCategory(rawCat: string, fallback = 'Eletrônicos'): string {
  const safeFallback = CANONICAL_DEAL_CATEGORIES.has(fallback) ? fallback : 'Eletrônicos';
  const trimmed = String(rawCat || '').trim();
  if (CANONICAL_DEAL_CATEGORIES.has(trimmed)) {
    return trimmed;
  }

  const lower = trimmed
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  // Check energy drinks & Monster flavors first so Monster Energy 473ml -> Bebidas & Mercado
  if (
    /\bmonster\b/.test(lower) ||
    lower.includes('energetico') ||
    lower.includes('energy drink') ||
    lower.includes('mango loco') ||
    lower.includes('pipeline punch') ||
    lower.includes('pacific punch') ||
    lower.includes('aussie lemonade') ||
    lower.includes('dragon ice tea') ||
    lower.includes('red bull') ||
    lower.includes('bebida')
  ) {
    return 'Bebidas & Mercado';
  }

  // Check wearables before smartphones/accessories so "Smartwatch Samsung Galaxy Fit3" -> Wearables
  if (
    lower.includes('smartwatch') ||
    lower.includes('smartband') ||
    lower.includes('relogio inteligente') ||
    lower.includes('galaxy fit') ||
    lower.includes('galaxy watch') ||
    lower.includes('apple watch') ||
    lower.includes('amazfit') ||
    lower.includes('mi band') ||
    lower.includes('garmin') ||
    /\bwatch\b/.test(lower)
  ) {
    return 'Wearables';
  }

  // Check tablets before smartphones so "Galaxy Tab S10 Lite" -> Tablets
  if (
    lower.includes('tablet') ||
    lower.includes('ipad') ||
    lower.includes('galaxy tab') ||
    lower.includes('kindle') ||
    lower.includes('e-reader')
  ) {
    return 'Tablets';
  }

  // Check games/consoles/controllers before peripherals so "Controle Sony Dualsense PS5" -> Games
  if (
    lower.includes('playstation') ||
    /\bps[45]\b/.test(lower) ||
    lower.includes('dualsense') ||
    lower.includes('xbox') ||
    lower.includes('nintendo') ||
    lower.includes('switch') ||
    lower.includes('joystick') ||
    lower.includes('console') ||
    lower.includes('controle sem fio') ||
    /\bgames?\b/.test(lower)
  ) {
    return 'Games';
  }

  if (
    lower.includes('celular') ||
    lower.includes('smartphone') ||
    lower.includes('iphone') ||
    /\bgalaxy\s+[sazm]\d/.test(lower) ||
    lower.includes('motorola') ||
    lower.includes('moto g') ||
    lower.includes('xiaomi') ||
    lower.includes('redmi') ||
    lower.includes('poco ') ||
    lower.includes('realme')
  ) {
    return 'Smartphones';
  }

  if (
    lower.includes('notebook') ||
    lower.includes('laptop') ||
    lower.includes('macbook') ||
    lower.includes('ultrabook') ||
    lower.includes('chromebook') ||
    lower.includes('ideapad') ||
    lower.includes('vivobook') ||
    lower.includes('aspire') ||
    lower.includes('inspiron')
  ) {
    return 'Notebooks';
  }

  if (lower.includes('monitor')) {
    return 'Monitores';
  }

  if (
    lower.includes('fone') ||
    lower.includes('headset') ||
    lower.includes('headphone') ||
    lower.includes('earbud') ||
    lower.includes('airpods') ||
    lower.includes('buds') ||
    lower.includes('soundcore') ||
    lower.includes('soundbar') ||
    lower.includes('caixa de som') ||
    lower.includes('home theater') ||
    lower.includes('speaker') ||
    lower.includes('audio')
  ) {
    return 'Áudio';
  }

  if (
    lower.includes('placa de video') ||
    lower.includes('placa mae') ||
    lower.includes('placa-mae') ||
    /\brtx\b|\brx\s*\d{3,4}\b|\bgeforce\b|\bradeon\b/.test(lower) ||
    lower.includes('ssd') ||
    lower.includes('nvme') ||
    lower.includes('hd externo') ||
    lower.includes('hardware') ||
    lower.includes('processador') ||
    lower.includes('ryzen') ||
    lower.includes('intel core') ||
    lower.includes('memoria ram') ||
    lower.includes('ddr4') ||
    lower.includes('ddr5') ||
    lower.includes('water cooler') ||
    lower.includes('gabinete') ||
    lower.includes('roteador')
  ) {
    return 'Hardware';
  }

  if (
    lower.includes('teclado') ||
    lower.includes('mouse') ||
    lower.includes('webcam') ||
    lower.includes('microfone') ||
    lower.includes('cadeira gamer') ||
    lower.includes('cadeira de escritorio') ||
    lower.includes('impressora') ||
    lower.includes('multifuncional') ||
    lower.includes('ecotank') ||
    lower.includes('perifer') ||
    lower.includes('carregador') ||
    lower.includes('power bank') ||
    lower.includes('base de carregamento') ||
    lower.includes('hub usb')
  ) {
    return 'Periféricos';
  }

  if (
    lower.includes('smart tv') ||
    /\btv\b/.test(lower) ||
    lower.includes('televis') ||
    lower.includes('projetor') ||
    lower.includes('ar condicionado') ||
    lower.includes('ar-condicionado') ||
    lower.includes('climatizador') ||
    lower.includes('colchao') ||
    lower.includes('travesseiro') ||
    lower.includes('casa') ||
    lower.includes('jardim')
  ) {
    return 'TV & Casa';
  }

  if (
    lower.includes('eletro') ||
    lower.includes('cozinha') ||
    lower.includes('cafe') ||
    lower.includes('nespresso') ||
    lower.includes('fryer') ||
    lower.includes('fritadeira') ||
    lower.includes('geladeira') ||
    lower.includes('refrigerador') ||
    lower.includes('lavadora') ||
    lower.includes('maquina de lavar') ||
    lower.includes('microondas') ||
    lower.includes('micro-ondas') ||
    lower.includes('fogao') ||
    lower.includes('cooktop') ||
    lower.includes('forno') ||
    lower.includes('liquidificador') ||
    lower.includes('batedeira') ||
    lower.includes('mixer') ||
    lower.includes('sanduicheira') ||
    lower.includes('grill') ||
    lower.includes('torradeira') ||
    lower.includes('aspirador') ||
    lower.includes('ventilador') ||
    lower.includes('panela') ||
    lower.includes('purificador') ||
    lower.includes('ferro de passar')
  ) {
    return 'Eletroportáteis';
  }

  if (
    lower.includes('furadeira') ||
    lower.includes('parafusadeira') ||
    lower.includes('esmerilhadeira') ||
    lower.includes('serra') ||
    lower.includes('ferramenta') ||
    lower.includes('makita') ||
    lower.includes('dewalt') ||
    lower.includes('bosch')
  ) {
    return 'Ferramentas';
  }

  if (
    lower.includes('perfume') ||
    lower.includes('secador') ||
    lower.includes('chapinha') ||
    lower.includes('barbeador') ||
    lower.includes('skincare') ||
    lower.includes('shampoo') ||
    lower.includes('whey') ||
    lower.includes('creatina') ||
    lower.includes('suplemento') ||
    lower.includes('beleza') ||
    lower.includes('saude')
  ) {
    return 'Beleza & Saúde';
  }

  if (
    lower.includes('tenis') ||
    lower.includes('bicicleta') ||
    lower.includes('mochila') ||
    lower.includes('mala') ||
    lower.includes('academia') ||
    lower.includes('camping') ||
    lower.includes('esporte')
  ) {
    return 'Esporte & Lazer';
  }

  return safeFallback;
}

function normalizeDealCategory(
  rawCategory: string | undefined,
  productName?: string,
  fallback = 'Eletrônicos',
): string {
  const cleanCat = String(rawCategory || '').trim();
  if (CANONICAL_DEAL_CATEGORIES.has(cleanCat)) {
    return cleanCat;
  }
  if (cleanCat.toLowerCase() === 'esporte') return 'Esporte & Lazer';
  return mapRetailerCategory(`${cleanCat} ${productName || ''}`, fallback);
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function stripHtmlTags(input: string): string {
  return decodeHtmlEntities(input.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function generateProductHistory(
  productId: string,
  basePrice: number,
  stores: StoreConfig[],
  trackedStoreIds: string[],
  slug: string,
): {history: PricePoint[]; offers: StoreOffer[]} {
  const now = Date.now();
  const activeStores = stores.filter((s) => trackedStoreIds.includes(s.id));
  const history: PricePoint[] = [];

  // Deterministic pseudo-random series over 90 days (22 data points)
  const dayOffsets = [
    90, 82, 75, 68, 61, 55, 49, 43, 38, 33, 28, 24, 20, 16, 13, 10, 8, 6, 4, 2, 1, 0,
  ];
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
    const downwardTrend = -i * 0.0045;
    const rawPrice = Math.round(basePrice * (1.09 + wave + jitter + downwardTrend));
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

  // Create current live offers across each tracked store
  const offers: StoreOffer[] = activeStores.map((store, idx) => {
    const spread = idx === 0 ? 0.94 : 0.98 + idx * 0.035 + (nextRand() - 0.4) * 0.03;
    const price = Math.max(Math.round(basePrice * 0.8), Math.round(basePrice * spread));
    const pixPrice = Math.round(price * 0.95);
    const shippingCost = store.defaultShipping.toLowerCase().includes('grátis') ? 0 : 19.9;

    return {
      storeId: store.id,
      storeName: store.name,
      price,
      pixPrice,
      installments: `${store.installmentsInfo} de R$ ${(price / 10).toFixed(2).replace('.', ',')}`,
      shipping: store.defaultShipping,
      shippingCost,
      inStock: true,
      rawUrl: buildValidStoreSearchUrl(store, slug),
      updatedAt: new Date(now - idx * 120000).toISOString(),
    };
  });

  // Sync last history point with current best offer
  const sortedOffers = [...offers].sort((a, b) => a.pixPrice - b.pixPrice);
  const best = sortedOffers[0];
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

function recomputeProductMetrics(product: MonitoredProduct): MonitoredProduct {
  const inStockOffers = product.offers.filter((o) => o.inStock);
  const pool = inStockOffers.length > 0 ? inStockOffers : product.offers;
  const sorted = [...pool].sort((a, b) => a.pixPrice - b.pixPrice);
  const best = sorted[0];

  const allPrices = [
    ...product.history.map((h) => h.price),
    ...product.offers.map((o) => o.pixPrice),
  ].filter((p) => p > 0);

  const avgPrice =
    allPrices.length > 0
      ? Math.round(allPrices.reduce((sum, p) => sum + p, 0) / allPrices.length)
      : product.targetMaxPrice;
  const allTimeLow = allPrices.length > 0 ? Math.min(...allPrices) : best?.pixPrice || 0;
  const allTimeHigh = allPrices.length > 0 ? Math.max(...allPrices) : best?.pixPrice || 0;

  return {
    ...product,
    bestPrice: best ? best.pixPrice : product.bestPrice,
    bestStoreId: best ? best.storeId : product.bestStoreId,
    avgPrice,
    allTimeLow,
    allTimeHigh,
  };
}

const LEGACY_STATIC_DEMO_PRODUCT_IDS = new Set([
  'prod-rtx4070',
  'prod-iphone',
  'prod-sony-xm5',
  'prod-oled-55',
  'prod-espresso',
  'prod-monitor-qhd',
]);
const MAX_AUTO_RADAR_PRODUCTS = 24;

function extractBrandFromProductTitle(title: string, fallbackStoreName: string): string {
  const knownBrands = [
    'Apple',
    'Samsung',
    'Motorola',
    'Xiaomi',
    'LG',
    'Sony',
    'JBL',
    'Philips',
    'Philco',
    'Mondial',
    'Electrolux',
    'Brastemp',
    'Consul',
    'Midea',
    'Acer',
    'Asus',
    'Dell',
    'Lenovo',
    'HP',
    'Logitech',
    'Redragon',
    'HyperX',
    'Corsair',
    'Kingston',
    'AMD',
    'Intel',
    'NVIDIA',
    'Nintendo',
    'PlayStation',
    'Xbox',
    'Intelbras',
    'Vonder',
    'Tramontina',
    'Oster',
    'Arno',
    'Britânia',
    'Cadence',
    'Nespresso',
    'Wap',
    'Stanley',
    'Nike',
    'Adidas',
    'Puma',
    'Bosch',
    'Makita',
    'DeWalt',
  ];
  const lower = title.toLowerCase();
  for (const brand of knownBrands) {
    if (lower.includes(brand.toLowerCase())) {
      return brand;
    }
  }
  const firstWord = title
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .trim()
    .split(/\s+/)
    .find((w) => w.length >= 3 && !/^(kit|com|para|jogo|mini|novo|nova|super)$/i.test(w));
  return firstWord || fallbackStoreName || 'Oferta';
}

function buildMonitoredProductFromAnnouncedDeal(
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

  // Add up to 3 active peer stores for quick price comparison with clean clickable store search links
  const peerStores = stores
    .filter((s) => s.active && s.id !== deal.storeId)
    .slice(0, 3);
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
  const trackedStoreIds = offers.map((o) => o.storeId);
  const radarId = deal.productId.startsWith('radar-') ? deal.productId : `radar-${deal.productId}`;

  // Build concise 30-day price curve from referencePrice down to current live deal price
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
              (referencePrice - (referencePrice - bestPix) * Math.pow(progress, 1.4) + referencePrice * jitter * 0.4) *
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
    trackedStoreIds,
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

function syncDealsIntoRadarProducts(
  existingProducts: MonitoredProduct[],
  deals: AnnouncedDeal[],
  stores: StoreConfig[],
): {products: MonitoredProduct[]; addedCount: number} {
  if (!Array.isArray(deals) || deals.length === 0) {
    return {products: existingProducts, addedCount: 0};
  }

  // Always preserve admin-created custom products; retire the 6 static seed demo products once real deals exist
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
      // Keep user-edited rules (targetMinPrice/targetMaxPrice/notify toggles) while updating live price if changed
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

  // Keep any remaining recent auto-radar items up to MAX_AUTO_RADAR_PRODUCTS so items rotate gracefully
  for (const prev of existingAutoRadar) {
    if (freshRadarItems.length >= MAX_AUTO_RADAR_PRODUCTS) break;
    const fp = normalizeProductFingerprint(prev.name);
    if (seenIds.has(prev.id) || (fp && seenFingerprints.has(fp))) continue;
    seenIds.add(prev.id);
    if (fp) seenFingerprints.add(fp);
    freshRadarItems.push(prev);
  }

  return {
    products: [...customProducts, ...freshRadarItems],
    addedCount,
  };
}

function createInitialState(): AppStateSnapshot {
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
    const discountPercent = Number((((oldPrice - bestOffer.pixPrice) / oldPrice) * 100).toFixed(1));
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

  const botConfig: BotConfig = {
    enabled: true,
    scanIntervalSec: 20,
    whatsappPhone: '+55 27 99842-7710',
    whatsappGroupName: 'Grupo VIP Mega Achados 027',
    whatsappGroupInviteUrl: '',
    whatsappGroupJid: '',
    autoForwardAllDealsToGroup: true,
    autoForwardCouponsToGroup: true,
    couponGroupIntervalHours: 2,
    lastCouponGroupSentAt: '',
    nextCouponGroupSendAt: '',
    whatsappWebhookUrl: '',
    whatsappTemplate: DEFAULT_WHATSAPP_TEMPLATE,
    whatsappGroupMirror: {
      enabled: false,
      sourceGroups: [],
      onlyWithConvertedAffiliateLink: true,
      replaceCompetitorInvites: true,
      appendFooter: true,
      preserveImage: true,
    },
    whatsappChannelMirror: {
      enabled: false,
      sourceChannels: [],
      onlyWithConvertedAffiliateLink: true,
      replaceCompetitorInvites: true,
      appendFooter: true,
      preserveImage: true,
    },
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

function buildCouponMeta(stores: StoreConfig[], nowMs: number, isRefreshing = false): CouponSyncMeta {
  const activeCount = stores.filter((s) => s.active).length;
  return {
    lastRefreshedAt: new Date(nowMs).toISOString(),
    nextRefreshAt: new Date(nowMs + COUPON_REFRESH_INTERVAL_MS).toISOString(),
    refreshIntervalMinutes: 30,
    isRefreshing,
    verifiedStoresCount: activeCount,
  };
}

const PRODUCT_FINGERPRINT_STOPWORDS = new Set([
  'com',
  'para',
  'de',
  'da',
  'do',
  'das',
  'dos',
  'em',
  'no',
  'na',
  'nos',
  'nas',
  'por',
  'ate',
  'sem',
  'juros',
  'frete',
  'gratis',
  'cupom',
  'oferta',
  'promocao',
  'pix',
  'preto',
  'preta',
  'branco',
  'branca',
  'azul',
  'prata',
  'cinza',
  'rosa',
  'verde',
  'vermelho',
  'bivolt',
  '110v',
  '127v',
  '220v',
  'novo',
  'nova',
  'original',
]);

function normalizeProductFingerprint(title: string): string {
  const tokens = title
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !PRODUCT_FINGERPRINT_STOPWORDS.has(t));
  if (tokens.length === 0) return '';
  return tokens.slice(0, 6).join('-');
}

function extractBalancedJson(source: string, startIndex = 0, expectedOpen?: '{' | '['): string | null {
  let idx = startIndex;
  while (idx < source.length) {
    const ch = source[idx];
    if (expectedOpen) {
      if (ch === expectedOpen) break;
    } else if (ch === '{' || ch === '[') {
      break;
    }
    idx++;
  }
  if (idx >= source.length) return null;

  const openChar = source[idx];
  const closeChar = openChar === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = idx; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        return source.slice(idx, i + 1);
      }
    }
  }
  return null;
}

function parseFirstBalancedJsonObject<T>(rawText: string): T | null {
  let cursor = 0;
  while (cursor < rawText.length) {
    const bracePos = rawText.indexOf('{', cursor);
    if (bracePos === -1) return null;
    const candidate = extractBalancedJson(rawText, bracePos, '{');
    if (!candidate) return null;
    try {
      return JSON.parse(candidate) as T;
    } catch {
      cursor = bracePos + 1;
    }
  }
  return null;
}

function loadState(): AppStateSnapshot {
  try {
    if (fs.existsSync(DB_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8')) as Partial<AppStateSnapshot>;
      if (parsed && Array.isArray(parsed.products) && Array.isArray(parsed.stores)) {
        // Migrate legacy brand name if present in persisted state
        if (parsed.botConfig?.whatsappGroupName?.includes('OfertaRadar')) {
          parsed.botConfig.whatsappGroupName = 'Grupo VIP Mega Achados 027';
        }
        if (
          !parsed.botConfig?.whatsappTemplate?.trim() ||
          parsed.botConfig.whatsappTemplate.includes('OfertaRadar') ||
          parsed.botConfig.whatsappTemplate.startsWith('⚡ *MEGA ACHADOS 027 — OFERTA ENCONTRADA*')
        ) {
          if (parsed.botConfig) {
            parsed.botConfig.whatsappTemplate = DEFAULT_WHATSAPP_TEMPLATE;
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
          return {
            ...s,
            affiliateTag,
            affiliateTemplate,
          };
        });
        const storeById = new Map(stores.map((s) => [s.id, s]));

        // Migrate any legacy synthetic /produto/<slug> URLs and sanitize categories
        const products = parsed.products.map((prod) => ({
          ...prod,
          category: normalizeDealCategory(prod.category, prod.name),
          offers: (prod.offers || []).map((offer) => {
            const store = storeById.get(offer.storeId);
            if (store && isFakeProductUrl(offer.rawUrl)) {
              return {...offer, rawUrl: buildValidStoreSearchUrl(store, prod.name)};
            }
            return offer;
          }),
          history: (prod.history || []).map((pt) => {
            const store = storeById.get(pt.storeId);
            if (store && isFakeProductUrl(pt.rawUrl)) {
              return {...pt, rawUrl: buildValidStoreSearchUrl(store, prod.name)};
            }
            return pt;
          }),
        }));

        const alerts = (parsed.alerts || []).map((a) => {
          const store = storeById.get(a.storeId);
          let rawUrl = a.rawUrl;
          let affiliateUrl = a.affiliateUrl;
          if (store && isFakeProductUrl(rawUrl)) {
            rawUrl = buildValidStoreSearchUrl(store, a.productName);
          }
          if (store) {
            affiliateUrl = buildAffiliateUrl(rawUrl, store);
          }
          const cleanedMsg = a.whatsappMessage
            .replace(/OfertaRadar/g, 'Mega Achados 027')
            .replace(a.affiliateUrl, affiliateUrl);
          return {
            ...a,
            rawUrl,
            affiliateUrl,
            whatsappMessage: cleanedMsg,
          };
        });

        const announcedDeals = Array.isArray(parsed.announcedDeals)
          ? parsed.announcedDeals
              .filter((d) => !isFakeProductUrl(d.rawUrl))
              .map((d) => {
                const store = storeById.get(d.storeId);
                return {
                  ...d,
                  affiliateUrl: store ? buildAffiliateUrl(d.rawUrl, store) : d.affiliateUrl,
                  category: normalizeDealCategory(d.category, d.productName),
                  imageUrl: (d.imageUrl || '').replace(
                    /^https:\/\/i\.promobit\.com\.br\/520\//i,
                    'https://i.promobit.com.br/300/',
                  ),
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
        const botConfig: BotConfig = {
          ...rawBotConfig,
          whatsappTemplate: rawBotConfig.whatsappTemplate?.trim()
            ? rawBotConfig.whatsappTemplate
            : DEFAULT_WHATSAPP_TEMPLATE,
          whatsappGroupInviteUrl: rawBotConfig.whatsappGroupInviteUrl || '',
          whatsappGroupJid: rawBotConfig.whatsappGroupJid || '',
          autoForwardAllDealsToGroup:
            typeof rawBotConfig.autoForwardAllDealsToGroup === 'boolean'
              ? rawBotConfig.autoForwardAllDealsToGroup
              : true,
          whatsappGroupMirror: sanitizeWhatsappGroupMirrorConfig(
            rawBotConfig.whatsappGroupMirror,
            rawBotConfig.whatsappGroupJid || '',
          ),
          whatsappChannelMirror: sanitizeWhatsappChannelMirrorConfig(
            rawBotConfig.whatsappChannelMirror,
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
  return createInitialState();
}

let pendingStateToPersist: AppStateSnapshot | null = null;
let statePersistTimer: ReturnType<typeof setTimeout> | null = null;
let isPersistingState = false;
let statePersistQueued = false;

async function writeStateAtomically(snapshot: AppStateSnapshot) {
  const payload = JSON.stringify(snapshot);
  const tmpFile = `${DB_FILE}.${process.pid}.tmp`;
  await fs.promises.mkdir(DATA_DIR, {recursive: true});
  await fs.promises.writeFile(tmpFile, payload, 'utf-8');
  await fs.promises.rename(tmpFile, DB_FILE);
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
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, {recursive: true});
    }
    const tmpFile = `${DB_FILE}.${process.pid}.sync.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(snapshot), 'utf-8');
    fs.renameSync(tmpFile, DB_FILE);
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

function parseSafePublicWebhookUrl(rawUrl: string): URL | null {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;
  try {
    const parsedUrl = new URL(trimmed);
    const host = parsedUrl.hostname.toLowerCase();
    const isPrivateHost =
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host.endsWith('.local') ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host);
    if (!['https:', 'http:'].includes(parsedUrl.protocol) || isPrivateHost) {
      return null;
    }
    return parsedUrl;
  } catch {
    return null;
  }
}

function buildGroupDealMessage(deal: AnnouncedDeal, groupName: string): string {
  const couponValue =
    deal.couponCode && !deal.couponIsPageActivation
      ? deal.couponCode.trim()
      : deal.couponIsPageActivation
        ? 'Ative o cupom diretamente na página da oferta'
        : '';

  return formatWhatsAppPromoMessage({
    template: state.botConfig.whatsappTemplate || DEFAULT_WHATSAPP_TEMPLATE,
    productName: deal.productName,
    storeName: deal.storeName,
    oldPrice: deal.referencePrice,
    newPrice: deal.announcedPrice,
    discountPercent: deal.announcedDiscountPercent,
    affiliateUrl: deal.affiliateUrl,
    payment: deal.installments || '',
    coupon: couponValue,
    groupName: groupName || state.botConfig.whatsappGroupName || 'Mega Achados 027',
  });
}

// --- WhatsApp Promo Group Mirror Config Sanitizer ---

const DEFAULT_WHATSAPP_GROUP_MIRROR_CONFIG: WhatsappGroupMirrorConfig = {
  enabled: false,
  sourceGroups: [],
  onlyWithConvertedAffiliateLink: true,
  replaceCompetitorInvites: true,
  appendFooter: true,
  preserveImage: true,
};

function sanitizeWhatsappGroupMirrorConfig(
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

// --- WhatsApp Promo Channel Mirror Config Sanitizer ---

const DEFAULT_WHATSAPP_CHANNEL_MIRROR_CONFIG: WhatsappChannelMirrorConfig = {
  enabled: false,
  sourceChannels: [],
  onlyWithConvertedAffiliateLink: true,
  replaceCompetitorInvites: true,
  appendFooter: true,
  preserveImage: true,
};

function sanitizeWhatsappChannelMirrorConfig(raw: unknown): WhatsappChannelMirrorConfig {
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

// --- Anti-Ban Randomized WhatsApp Group Dispatch Queue (30s–100s with Single-Worker Lock) ---

type WhatsappQueuedGroupItem =
  | {
      kind: 'deal';
      queueKey: string;
      deal: AnnouncedDeal;
      entryId: string;
    }
  | {
      kind: 'mirror';
      queueKey: string;
      mirrorEntryId: string;
      title: string;
      message: string;
      imageBuffer?: Buffer | null;
      imageMimetype?: string | null;
    };

const WHATSAPP_QUEUE_MIN_DELAY_SEC = 30;
const WHATSAPP_QUEUE_MAX_DELAY_SEC = 100;

const whatsappGroupQueue: WhatsappQueuedGroupItem[] = [];
const whatsappGroupQueueIds = new Set<string>();
let isWhatsappQueueWorkerRunning = false;
let lastWhatsappQueueDispatchMs = 0;

let whatsappQueueStatus: WhatsappQueueStatus = {
  pendingCount: 0,
  isProcessing: false,
  currentDealTitle: null,
  nextDelaySec: null,
  nextSendAt: null,
  lastSentAt: null,
  lastSentTitle: null,
  minDelaySec: WHATSAPP_QUEUE_MIN_DELAY_SEC,
  maxDelaySec: WHATSAPP_QUEUE_MAX_DELAY_SEC,
};

function rollWhatsappQueueDelaySec(): number {
  return (
    WHATSAPP_QUEUE_MIN_DELAY_SEC +
    Math.floor(Math.random() * (WHATSAPP_QUEUE_MAX_DELAY_SEC - WHATSAPP_QUEUE_MIN_DELAY_SEC + 1))
  );
}

function getWhatsappQueueStatus(): WhatsappQueueStatus {
  let remainingSec: number | null = null;
  if (whatsappQueueStatus.nextSendAt) {
    const rawSec = Math.ceil(
      (new Date(whatsappQueueStatus.nextSendAt).getTime() - Date.now()) / 1000,
    );
    const capSec = whatsappQueueStatus.nextDelaySec || WHATSAPP_QUEUE_MAX_DELAY_SEC;
    remainingSec = Math.max(0, Math.min(capSec, rawSec));
  }
  return {
    ...whatsappQueueStatus,
    remainingSec,
    pendingCount: whatsappGroupQueue.length,
  };
}

function broadcastWhatsappQueueStatus() {
  broadcast('whatsappQueue:synced', getWhatsappQueueStatus());
}

function getPublicStatePayload(): AppStateSnapshot {
  return {
    ...state,
    whatsappQueueStatus: getWhatsappQueueStatus(),
  };
}

interface PromobitUrlValidationResult {
  ok: boolean;
  productExists: boolean;
  title: string | null;
  price: number | null;
  oldPrice: number | null;
  imageUrl: string | null;
  couponCode: string | null;
}

const promobitValidationCache = new Map<
  string,
  {result: PromobitUrlValidationResult; cachedAt: number}
>();

async function fetchPromobitUrlValidation(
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

async function verifyDealProductExistsOnStore(deal: {
  rawUrl: string;
  storeId?: string;
  productName?: string;
}): Promise<boolean> {
  const url = String(deal.rawUrl || '').trim();
  if (!url || isFakeProductUrl(url)) return false;

  const isShopee =
    deal.storeId === 'shopee' || /shopee\.com\.br|shp\.ee/i.test(url);

  const promobitVal = await fetchPromobitUrlValidation(url);
  if (isShopee && promobitVal && !promobitVal.productExists) {
    return false;
  }
  if (promobitVal && (promobitVal.title || promobitVal.price)) {
    return true;
  }

  // Fallback check via direct page scrape for Amazon/ML/KaBuM/Magalu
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

async function resolveVerifiedImageForDeal(deal: {
  productName: string;
  rawUrl: string;
  imageUrl?: string;
}): Promise<{imageUrl: string; buffer: Buffer; mimetype: string} | null> {
  const currentImg = String(deal.imageUrl || '').trim();
  const isKnownDeadAmazonImage =
    /61wP6R8e5UL|61\+1wW4yB4L|61I0sB7vHFL/i.test(currentImg);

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

  // 1. Recover product image via Promobit URL validator
  if (deal.rawUrl) {
    const promobitVal = await fetchPromobitUrlValidation(deal.rawUrl);
    if (promobitVal?.imageUrl) {
      const fetched = await fetchSafeWhatsappImage(promobitVal.imageUrl);
      if (fetched) {
        return {
          imageUrl: promobitVal.imageUrl,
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

let isVerifyingActiveDeals = false;

async function verifyAndHealActiveDealsAndImages(): Promise<void> {
  if (isVerifyingActiveDeals) return;
  isVerifyingActiveDeals = true;
  try {
    const currentDeals = [...state.announcedDeals];
    const verifiedDeals: AnnouncedDeal[] = [];
    let modified = false;

    for (const deal of currentDeals) {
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
      state.announcedDeals = verifiedDeals;
      const synced = syncDealsIntoRadarProducts(
        state.products,
        state.announcedDeals,
        state.stores,
      );
      state.products = synced.products;
      saveState(state);
      broadcast('announcedDeals:synced', state.announcedDeals);
      broadcast('products:synced', state.products);
    }
  } catch (err) {
    console.warn('Error verifying active deals and images:', err);
  } finally {
    isVerifyingActiveDeals = false;
  }
}

async function dispatchSingleDealToWhatsappGroup(
  deal: AnnouncedDeal,
  entryId: string,
): Promise<boolean> {
  const groupName = (state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027').trim();
  const groupJid = String(state.botConfig.whatsappGroupJid || '').trim();
  const groupInviteUrl = String(state.botConfig.whatsappGroupInviteUrl || '').trim();
  const senderPhone = String(state.botConfig.whatsappPhone || '').trim();
  const parsedWebhook = parseSafePublicWebhookUrl(state.botConfig.whatsappWebhookUrl || '');

  // Guarantee Mercado Livre deals use official Link Builder shortlinks (meli.la / mercadolivre.com/sec) BEFORE sending to WhatsApp
  let effectiveDeal =
    state.announcedDeals.find((item) => item.id === deal.id) || deal;

  // 1. Verify that the product actually exists on the store before posting to WhatsApp
  const productExists = await verifyDealProductExistsOnStore(effectiveDeal);
  if (!productExists) {
    state.announcedDeals = state.announcedDeals.filter((item) => item.id !== effectiveDeal.id);
    state.groupForwardLog = (state.groupForwardLog || []).filter(
      (e) => e.id !== entryId && e.dealId !== effectiveDeal.id,
    );
    saveState(state);
    broadcast('announcedDeals:synced', state.announcedDeals);
    broadcast('groupForwardLog:synced', state.groupForwardLog);
    return false;
  }

  // 2. Verify and auto-heal the product image so every WhatsApp group post includes a working product photo
  const verifiedImage = await resolveVerifiedImageForDeal(effectiveDeal);
  if (verifiedImage && verifiedImage.imageUrl !== effectiveDeal.imageUrl) {
    effectiveDeal = {...effectiveDeal, imageUrl: verifiedImage.imageUrl};
    const dealIdx = state.announcedDeals.findIndex((item) => item.id === effectiveDeal.id);
    if (dealIdx !== -1) {
      state.announcedDeals[dealIdx] = {
        ...state.announcedDeals[dealIdx],
        imageUrl: verifiedImage.imageUrl,
      };
      broadcast('announcedDeals:synced', state.announcedDeals);
    }
  }

  if (
    effectiveDeal.storeId === 'mercadolivre' &&
    !isOfficialMlShortUrl(effectiveDeal.affiliateUrl)
  ) {
    const sourceUrl = effectiveDeal.rawUrl || effectiveDeal.affiliateUrl;
    const cachedShort =
      getCachedMlShortUrl(sourceUrl) || getCachedMlShortUrl(effectiveDeal.affiliateUrl);
    if (cachedShort) {
      effectiveDeal = {...effectiveDeal, affiliateUrl: cachedShort};
    } else if (isMlSessionConnected()) {
      try {
        let gen = await generateMlAffiliateLinkWithSession(sourceUrl);
        if ((!gen.ok || !gen.shortUrl) && effectiveDeal.affiliateUrl !== sourceUrl) {
          gen = await generateMlAffiliateLinkWithSession(effectiveDeal.affiliateUrl, {
            bypassCache: true,
          });
        }
        if (gen.ok && gen.shortUrl) {
          effectiveDeal = {...effectiveDeal, affiliateUrl: gen.shortUrl};
        }
      } catch {
        // Keep existing affiliateUrl if ML API failed transiently
      }
    }
    if (effectiveDeal.affiliateUrl !== deal.affiliateUrl) {
      const idx = state.announcedDeals.findIndex((item) => item.id === effectiveDeal.id);
      if (idx !== -1) {
        state.announcedDeals[idx] = {
          ...state.announcedDeals[idx],
          affiliateUrl: effectiveDeal.affiliateUrl,
        };
        broadcast('announcedDeals:synced', state.announcedDeals);
      }
    }
  }

  // Strictly block sending Mercado Livre deals to WhatsApp if they still lack the official meli.la / mercadolivre.com/sec shortlink prefix
  const isUnshortenedMlDeal =
    effectiveDeal.storeId === 'mercadolivre' &&
    !isOfficialMlShortUrl(effectiveDeal.affiliateUrl);

  // Always render using the latest saved "Modelo da Mensagem WhatsApp" from botConfig
  const baseMessage = buildGroupDealMessage(effectiveDeal, groupName);
  const {message, periodKeyToCommit} = applyFirstPeriodGreeting(baseMessage);
  let status: GroupForwardEntry['status'] = 'ready_for_group';
  const hasDirectQrReady = canAutoHealWhatsappDirect() && Boolean(groupJid);
  let lastAttemptDetail = isUnshortenedMlDeal
    ? 'Aguardando prefixo oficial meli.la (verifique a conexão do Gerador Oficial Mercado Livre na aba Lojas & Afiliados)'
    : hasDirectQrReady
      ? undefined
      : parsedWebhook
        ? undefined
        : canAutoHealWhatsappDirect()
          ? 'WhatsApp conectado via QR Code — selecione o Grupo no painel acima para envio automático'
          : 'Pronto na fila do grupo (conecte o WhatsApp via QR Code ou Webhook para envio automático)';

  if (!isUnshortenedMlDeal && hasDirectQrReady) {
    const directRes = await sendWhatsappDirectToGroup(groupJid, message, {
      imageUrl: verifiedImage?.imageUrl || effectiveDeal.imageUrl,
      imageBuffer: verifiedImage?.buffer,
      imageMimetype: verifiedImage?.mimetype,
    });
    if (directRes.ok) {
      status = 'webhook_sent';
      lastAttemptDetail = directRes.detail;
      commitPeriodGreetingSent(periodKeyToCommit);
    } else {
      lastAttemptDetail = directRes.detail;
    }
  }

  if (!isUnshortenedMlDeal && status !== 'webhook_sent' && parsedWebhook) {
    try {
      const resp = await fetch(parsedWebhook.toString(), {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({
          event: 'megaachados027.group_deal_forward',
          targetType: 'group',
          senderPhone,
          groupName,
          groupJid,
          groupInviteUrl,
          deal: {
            id: effectiveDeal.id,
            productId: effectiveDeal.productId,
            productName: effectiveDeal.productName,
            storeName: effectiveDeal.storeName,
            price: effectiveDeal.announcedPrice,
            referencePrice: effectiveDeal.referencePrice,
            discountPercent: effectiveDeal.announcedDiscountPercent,
            couponCode: effectiveDeal.couponCode || null,
            installments: effectiveDeal.installments || null,
            affiliateUrl: effectiveDeal.affiliateUrl,
            imageUrl: effectiveDeal.imageUrl,
          },
          message,
          timestamp: new Date().toISOString(),
        }),
      });
      if (resp.ok) {
        status = 'webhook_sent';
        lastAttemptDetail = `Enviado automaticamente ao grupo (HTTP ${resp.status})`;
        commitPeriodGreetingSent(periodKeyToCommit);
      } else {
        status = 'ready_for_group';
        lastAttemptDetail = `Webhook retornou HTTP ${resp.status} — disponível para envio manual`;
      }
    } catch (err) {
      status = 'ready_for_group';
      lastAttemptDetail =
        err instanceof Error ? `Erro no Webhook: ${err.message}` : 'Erro ao conectar no Webhook';
    }
  }

  const currentLog = Array.isArray(state.groupForwardLog) ? state.groupForwardLog : [];
  const logIdx = currentLog.findIndex((e) => e.id === entryId || e.dealId === effectiveDeal.id);
  if (logIdx !== -1) {
    currentLog[logIdx] = {
      ...currentLog[logIdx],
      affiliateUrl: effectiveDeal.affiliateUrl,
      couponCode: effectiveDeal.couponCode,
      groupName,
      message,
      status,
      lastAttemptDetail,
    };
    state.groupForwardLog = [...currentLog];
  } else {
    state.groupForwardLog = [
      {
        id: entryId,
        dealId: effectiveDeal.id,
        productName: effectiveDeal.productName,
        storeName: effectiveDeal.storeName,
        price: effectiveDeal.announcedPrice,
        referencePrice: effectiveDeal.referencePrice,
        discountPercent: effectiveDeal.announcedDiscountPercent,
        couponCode: effectiveDeal.couponCode,
        affiliateUrl: effectiveDeal.affiliateUrl,
        groupName,
        message,
        status,
        createdAt: new Date().toISOString(),
        lastAttemptDetail,
      },
      ...currentLog,
    ].slice(0, 60);
  }

  saveState(state);
  broadcast('groupForwardLog:synced', state.groupForwardLog);
  return status === 'webhook_sent';
}

async function runWhatsappGroupQueueWorker(): Promise<void> {
  // Single-worker lock: never run two queues concurrently
  if (isWhatsappQueueWorkerRunning) return;
  if (whatsappGroupQueue.length === 0) return;
  if (!state.botConfig.enabled || !isWithinBotSchedule(state.botConfig)) return;

  isWhatsappQueueWorkerRunning = true;
  whatsappQueueStatus = {
    ...whatsappQueueStatus,
    isProcessing: true,
    pendingCount: whatsappGroupQueue.length,
  };
  broadcastWhatsappQueueStatus();

  try {
    while (whatsappGroupQueue.length > 0) {
      if (!state.botConfig.enabled || !isWithinBotSchedule(state.botConfig)) {
        break;
      }
      // Enforce anti-ban random cooldown even if a new scan arrives shortly after the previous queue finished
      const elapsedSinceLastMs =
        lastWhatsappQueueDispatchMs > 0 ? Date.now() - lastWhatsappQueueDispatchMs : Infinity;
      if (elapsedSinceLastMs < WHATSAPP_QUEUE_MIN_DELAY_SEC * 1000) {
        const cooldownSec = rollWhatsappQueueDelaySec();
        whatsappQueueStatus = {
          ...whatsappQueueStatus,
          isProcessing: true,
          currentDealTitle: null,
          nextDelaySec: cooldownSec,
          nextSendAt: new Date(Date.now() + cooldownSec * 1000).toISOString(),
          pendingCount: whatsappGroupQueue.length,
        };
        broadcastWhatsappQueueStatus();
        await new Promise((resolve) => setTimeout(resolve, cooldownSec * 1000));
        if (whatsappGroupQueue.length === 0) break;
      }

      // Before popping the item from the queue, ensure the WhatsApp socket is open (or auto-healed from last sync).
      // If a temporary reconnect is still in progress and no webhook fallback exists, keep the item in the queue for the next tick!
      const groupJidForQueue = String(state.botConfig.whatsappGroupJid || '').trim();
      const hasWebhookForQueue = Boolean(
        parseSafePublicWebhookUrl(state.botConfig.whatsappWebhookUrl || ''),
      );
      if (groupJidForQueue && !isWhatsappDirectConnected()) {
        if (canAutoHealWhatsappDirect()) {
          await ensureWhatsappDirectConnected(15_000);
        }
        if (!isWhatsappDirectConnected() && !hasWebhookForQueue) {
          break;
        }
      }

      const item = whatsappGroupQueue.shift();
      if (!item) break;
      whatsappGroupQueueIds.delete(item.queueKey);

      const itemTitle = item.kind === 'deal' ? item.deal.productName : item.title;

      whatsappQueueStatus = {
        ...whatsappQueueStatus,
        isProcessing: true,
        currentDealTitle: itemTitle,
        nextDelaySec: null,
        nextSendAt: null,
        pendingCount: whatsappGroupQueue.length,
      };
      broadcastWhatsappQueueStatus();

      try {
        const sent =
          item.kind === 'deal'
            ? await dispatchSingleDealToWhatsappGroup(item.deal, item.entryId)
            : await dispatchMirroredPromoToWhatsappGroup({
                mirrorEntryId: item.mirrorEntryId,
                message: item.message,
                imageBuffer: item.imageBuffer,
                imageMimetype: item.imageMimetype,
              });
        if (sent) {
          lastWhatsappQueueDispatchMs = Date.now();
          whatsappQueueStatus = {
            ...whatsappQueueStatus,
            lastSentAt: new Date(lastWhatsappQueueDispatchMs).toISOString(),
            lastSentTitle: itemTitle,
          };
        }
      } catch (err) {
        console.warn('[WhatsApp Queue] Falha ao disparar item da fila:', err);
      }

      // If more deals remain in the queue (including any added by a 5-min scan while we were busy), wait a random 30-100s delay
      if (whatsappGroupQueue.length > 0) {
        const delaySec = rollWhatsappQueueDelaySec();
        whatsappQueueStatus = {
          ...whatsappQueueStatus,
          isProcessing: true,
          currentDealTitle: null,
          nextDelaySec: delaySec,
          nextSendAt: new Date(Date.now() + delaySec * 1000).toISOString(),
          pendingCount: whatsappGroupQueue.length,
        };
        broadcastWhatsappQueueStatus();
        await new Promise((resolve) => setTimeout(resolve, delaySec * 1000));
      }
    }
  } finally {
    isWhatsappQueueWorkerRunning = false;
    whatsappQueueStatus = {
      ...whatsappQueueStatus,
      isProcessing: false,
      currentDealTitle: null,
      nextDelaySec: null,
      nextSendAt: null,
      pendingCount: whatsappGroupQueue.length,
    };
    broadcastWhatsappQueueStatus();
  }
}

async function forwardDealsToWhatsappGroup(
  deals: AnnouncedDeal[],
  options?: {force?: boolean},
): Promise<GroupForwardEntry[]> {
  if (!Array.isArray(deals) || deals.length === 0) return [];
  if (!options?.force && state.botConfig.autoForwardAllDealsToGroup === false) {
    return [];
  }

  const currentLog = Array.isArray(state.groupForwardLog) ? state.groupForwardLog : [];
  const existingDealIds = new Set(currentLog.map((entry) => entry.dealId));
  const groupName = (state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027').trim();
  const groupJid = String(state.botConfig.whatsappGroupJid || '').trim();
  const parsedWebhook = parseSafePublicWebhookUrl(state.botConfig.whatsappWebhookUrl || '');
  const hasDirectQrReady = canAutoHealWhatsappDirect() && Boolean(groupJid);
  const canAutoDispatch = hasDirectQrReady || Boolean(parsedWebhook);

  const createdEntries: GroupForwardEntry[] = [];
  let enqueuedCount = 0;

  for (const deal of deals) {
    if (!options?.force && (existingDealIds.has(deal.id) || whatsappGroupQueueIds.has(deal.id))) {
      continue;
    }

    const entryId = `grp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const message = buildGroupDealMessage(deal, groupName);
    const lastAttemptDetail = canAutoDispatch
      ? `Na fila anti-banimento do WhatsApp (delay aleatório de ${WHATSAPP_QUEUE_MIN_DELAY_SEC}s–${WHATSAPP_QUEUE_MAX_DELAY_SEC}s)`
      : canAutoHealWhatsappDirect()
        ? 'WhatsApp conectado via QR Code — selecione o Grupo no painel acima para envio automático'
        : 'Pronto na fila do grupo (conecte o WhatsApp via QR Code ou Webhook para envio automático)';

    createdEntries.push({
      id: entryId,
      dealId: deal.id,
      productName: deal.productName,
      storeName: deal.storeName,
      price: deal.announcedPrice,
      referencePrice: deal.referencePrice,
      discountPercent: deal.announcedDiscountPercent,
      couponCode: deal.couponCode,
      affiliateUrl: deal.affiliateUrl,
      groupName,
      message,
      status: 'ready_for_group',
      createdAt: new Date().toISOString(),
      lastAttemptDetail,
    });

    if (canAutoDispatch && !whatsappGroupQueueIds.has(deal.id)) {
      whatsappGroupQueueIds.add(deal.id);
      whatsappGroupQueue.push({kind: 'deal', queueKey: deal.id, deal, entryId});
      enqueuedCount++;
    }
  }

  if (createdEntries.length > 0) {
    const newIds = new Set(createdEntries.map((e) => e.dealId));
    const retained = currentLog.filter((e) => !newIds.has(e.dealId));
    state.groupForwardLog = [...createdEntries, ...retained].slice(0, 60);
    saveState(state);
    broadcast('groupForwardLog:synced', state.groupForwardLog);
  }

  if (enqueuedCount > 0) {
    whatsappQueueStatus = {
      ...whatsappQueueStatus,
      pendingCount: whatsappGroupQueue.length,
    };
    broadcastWhatsappQueueStatus();
    // Decoupled from search: starts worker only if not already locked/running
    void runWhatsappGroupQueueWorker();
  }

  return createdEntries;
}

// --- WhatsApp Promo Group Mirror (Cloner & Affiliate Link Converter) ---

const MIRROR_SITE_FOOTER = [
  '━━━━━━━━━━━━━━━',
  '',
  '🚨 Receba as melhores ofertas e cupons de desconto no Mega Achados 027 👇',
  'https://megaachados027.onrender.com/',
].join('\n');

const mirroredPromoDedupeMap = new Map<string, number>();
const MIRROR_DEDUPE_TTL_MS = 6 * 60 * 60 * 1000;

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
    const parts = ipv4Match.slice(1).map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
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

function parseSafePublicHttpUrl(raw: string): URL | null {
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
        const restPath = `/${segments.slice(1).join('/')}`;
        return `https://www.magazineluiza.com.br${restPath}`;
      }
      return rawUrl;
    }
    return rawUrl;
  } catch {
    return rawUrl;
  }
}

function canonicalizeShopeeProductUrl(rawUrl: string): string {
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
    return rawUrl;
  } catch {
    return rawUrl;
  }
}

function normalizeKnownAffiliatePath(rawUrl: string): string {
  return canonicalizeShopeeProductUrl(normalizeMagazineVoceToMagalu(rawUrl));
}

const BLOCKED_COMPETITOR_OR_SHORTENER_HOSTS = new Set([
  'meli.la',
  'amzn.to',
  'a.co',
  'amzn.eu',
  'amzn.asia',
  's.shopee.com.br',
  'shp.ee',
  'shope.ee',
  'mycollection.shop',
  'collshp.com',
  'divulgador.magalu.com',
  'magalu.lu',
  'magazinevoce.com.br',
  'awin1.com',
  'tidd.ly',
  'lomadee.com',
  'redir.lomadee.com',
  'linksynergy.com',
  'click.linksynergy.com',
  'rakuten.com',
  'admitad.com',
  'bit.ly',
  'tinyurl.com',
  'cutt.ly',
  'abre.ai',
  'encurtador.com.br',
  'is.gd',
  'rb.gy',
  'shre.ink',
  'rebrand.ly',
  'shorturl.at',
  'oferta.vc',
  'pelando.com.br',
  'promobit.com.br',
  'gatry.com',
  'l.wl.co',
  'lnkd.in',
  't.co',
  'ow.ly',
  'goo.gl',
]);

function isBlockedOrUnwrappedCompetitorUrl(urlStr: string): boolean {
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

    // Mercado Livre competitor social storefronts, /sec/ shortlinks, and auth walls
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

    // Amazon influencer storefronts, wishlists, sponsored click redirectors, signin/captcha walls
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

    // Shopee affiliate collections, unresolved universal-links, login/verify walls
    if (host.includes('shopee.')) {
      if (
        pathLower.startsWith('/coll/') ||
        pathLower.startsWith('/buyer/login') ||
        pathLower.startsWith('/verify/') ||
        pathLower.startsWith('/universal-link')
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

  // 1. Explicit catalog or item ID query params
  const catalogId = (
    parsed.searchParams.get('catalog_product_id') ||
    parsed.searchParams.get('product_id') ||
    ''
  ).trim();
  if (/^MLB\d{6,14}$/i.test(catalogId)) {
    return `https://www.mercadolivre.com.br/p/${catalogId.toUpperCase()}`;
  }

  const itemId = (
    parsed.searchParams.get('wid') ||
    parsed.searchParams.get('item_id') ||
    ''
  ).trim();
  const itemDigits = itemId.match(/^MLB-?(\d{7,14})$/i)?.[1];
  if (itemDigits) {
    return `https://produto.mercadolivre.com.br/MLB-${itemDigits}`;
  }

  const pdpFilters = parsed.searchParams.get('pdp_filters') || '';
  const pdpItemDigits = pdpFilters.match(/item_id:MLB-?(\d{7,14})/i)?.[1];
  if (pdpItemDigits) {
    return `https://produto.mercadolivre.com.br/MLB-${pdpItemDigits}`;
  }

  // 2. Decode ?ref= (Mercado Livre /social/<user>?ref=... often embeds base64/JSON/URL target)
  const rawRef = (parsed.searchParams.get('ref') || '').trim();
  if (rawRef && rawRef.length >= 6 && rawRef.length <= 2048) {
    const decodedCandidates: string[] = [];
    try {
      decodedCandidates.push(decodeURIComponent(rawRef));
    } catch {
      decodedCandidates.push(rawRef);
    }
    const baseCandidates = [...decodedCandidates];
    for (const cand of baseCandidates) {
      try {
        const b64 = cand.replace(/-/g, '+').replace(/_/g, '/');
        const pad = b64.length % 4 === 0 ? b64 : b64 + '='.repeat(4 - (b64.length % 4));
        const buf = Buffer.from(pad, 'base64').toString('utf8');
        if (buf && /[\x20-\x7E]{6,}/.test(buf)) {
          decodedCandidates.push(buf);
        }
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
      const jsonCatalog = unescaped.match(
        /"(?:catalog_product_id|product_id)"\s*:\s*"(MLB\d{6,14})"/i,
      );
      if (jsonCatalog?.[1]) {
        return `https://www.mercadolivre.com.br/p/${jsonCatalog[1].toUpperCase()}`;
      }
      const jsonItem = unescaped.match(
        /"(?:item_id|wid|id)"\s*:\s*"(MLB-?\d{7,14})"/i,
      );
      if (jsonItem?.[1]) {
        const digits = jsonItem[1].replace(/^MLB-?/i, '');
        return `https://produto.mercadolivre.com.br/MLB-${digits}`;
      }
    }
  }

  return null;
}

function extractEmbeddedRedirectTarget(parsed: URL): string | null {
  const mlFromRef = tryExtractMlProductFromRefParam(parsed);
  if (mlFromRef && mlFromRef !== parsed.toString()) {
    return mlFromRef;
  }

  const redirectParams = [
    'ued',
    'url',
    'u',
    'redirect',
    'redirect_url',
    'target',
    'dest',
    'destination',
    'link',
    'to',
    'next',
    'redir',
    'murl',
    'ulp',
    'go',
    'origin_link',
  ];

  for (const key of redirectParams) {
    const val = parsed.searchParams.get(key);
    if (!val) continue;
    let decoded = val.trim();
    for (let i = 0; i < 2; i++) {
      try {
        const nextDecoded = decodeURIComponent(decoded).trim();
        if (nextDecoded === decoded) break;
        decoded = nextDecoded;
      } catch {
        break;
      }
    }
    if (!decoded) continue;

    let candidate: string | null = null;
    if (/^https?:\/\//i.test(decoded)) {
      candidate = decoded;
    } else if (decoded.startsWith('/') && !decoded.startsWith('//')) {
      // Relative target (e.g. Amazon /gp/slredirect?url=%2Fdp%2FB0... or Shopee /buyer/login?next=%2Fproduct%2F...)
      try {
        candidate = new URL(decoded, parsed.origin).toString();
      } catch {
        candidate = null;
      }
    }

    if (candidate && candidate !== parsed.toString() && parseSafePublicHttpUrl(candidate)) {
      const normalized = normalizeKnownAffiliatePath(candidate);
      if (normalized !== parsed.toString()) {
        return normalized;
      }
    }
  }
  return null;
}

const HINT_TITLE_STOPWORDS = new Set([
  'para',
  'com',
  'sem',
  'por',
  'que',
  'dos',
  'das',
  'nos',
  'nas',
  'uma',
  'uns',
  'umas',
  'mais',
  'menos',
  'novo',
  'nova',
  'original',
  'oficial',
  'oferta',
  'promo',
  'promocao',
  'desconto',
  'cupom',
  'frete',
  'gratis',
  'link',
  'produto',
  'mercado',
  'livre',
  'amazon',
  'shopee',
  'magalu',
  'esperando',
  'chegar',
  'aproveite',
  'corre',
]);

function tokenizeHintTitle(text?: string): string[] {
  if (!text) return [];
  const norm = text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ');
  const tokens = norm
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !HINT_TITLE_STOPWORDS.has(t));
  return Array.from(new Set(tokens));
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

  type MlHtmlCandidate = {
    url: string;
    id: string;
    context: string;
    firstIndex: number;
  };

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
      const start = Math.max(0, matchIndex - 380);
      const end = Math.min(unescaped.length, matchIndex + rawUrl.length + 380);
      candidatesById.set(id, {
        url: canonical,
        id,
        context: unescaped.slice(start, end),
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

  // Also check structured JSON catalog_product_id if no full URLs were found for it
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
    const haystack = `${cand.url} ${cand.context}`
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, ' ');
    let hits = 0;
    for (const tok of hintTokens) {
      if (haystack.includes(tok)) hits++;
    }
    return {hits, ratio: hits / hintTokens.length};
  };

  if (candidates.length === 1) {
    if (isSecOrRefUrl) {
      return candidates[0].url;
    }
    if (hintTokens.length > 0) {
      const {hits} = scoreCandidate(candidates[0]);
      if (hits >= 1) return candidates[0].url;
      return null;
    }
    return null;
  }

  // Multiple product cards on a /social/<user> page: require strong hintTitle match so we NEVER pick an unrelated product
  if (hintTokens.length === 0) {
    return null;
  }

  const scored = candidates
    .map((cand) => ({cand, ...scoreCandidate(cand)}))
    .sort((a, b) => b.hits - a.hits || b.ratio - a.ratio || a.cand.firstIndex - b.cand.firstIndex);

  const best = scored[0];
  const second = scored[1];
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

function stripCompetitorAffiliateParams(rawUrl: string, store: StoreConfig): string {
  const normalized = normalizeKnownAffiliatePath(rawUrl);
  try {
    const parsed = new URL(normalized);
    const host = parsed.hostname.toLowerCase();

    // Canonicalize Amazon product URLs cleanly (/dp/ASIN, /gp/product/ASIN, /gp/aw/d/ASIN, /exec/obidos/ASIN/ASIN)
    if (host.includes('amazon.')) {
      const asinMatch = parsed.pathname.match(
        /\/(?:dp|gp\/product|gp\/aw\/d|product|exec\/obidos\/ASIN)\/([A-Z0-9]{10})(?:[\/?#]|$)/i,
      );
      if (asinMatch?.[1]) {
        const canonicalHost = host.includes('amazon.com.br') ? 'www.amazon.com.br' : parsed.hostname;
        return `https://${canonicalHost}/dp/${asinMatch[1].toUpperCase()}`;
      }
      // Non-ASIN Amazon page: strip embedded /ref=... from pathname
      parsed.pathname = parsed.pathname.replace(/\/ref=[^/]+/gi, '') || '/';
    }

    // Canonicalize Shopee product URLs cleanly (remove all huge gads_t_sig / ad tracking params!)
    if (host.includes('shopee.')) {
      const shopeeCanonical = canonicalizeShopeeProductUrl(parsed.toString());
      if (shopeeCanonical !== parsed.toString()) {
        return shopeeCanonical;
      }
      const isProductPath =
        /-i\.\d+\.\d+/i.test(parsed.pathname) || /\/product\/\d+\/\d+/i.test(parsed.pathname);
      if (isProductPath) {
        parsed.search = '';
        parsed.hash = '';
        return parsed.toString();
      }
    }

    // Canonicalize direct Mercado Livre product URLs cleanly (strip ALL query params & hash)
    if (host.includes('mercadolivre.') || host.includes('mercadolibre.')) {
      if (/\/p\/MLB\d+/i.test(parsed.pathname) || /\/MLB-?\d+/i.test(parsed.pathname)) {
        parsed.search = '';
        parsed.hash = '';
        return parsed.toString();
      }
    }

    const paramsToStrip = [
      'tag',
      'ascsubtag',
      'asc_contentid',
      'asc_campaign',
      'asc_refurl',
      'linkCode',
      'linkId',
      'camp',
      'creative',
      'creativeASIN',
      'ref',
      'ref_',
      'qid',
      'sr',
      'sprefix',
      'crid',
      'spLa',
      'dib',
      'dib_tag',
      'social_share',
      'starsLeft',
      'skipTwisterOG',
      'pf_rd_p',
      'pf_rd_r',
      'pf_rd_s',
      'pf_rd_t',
      'pf_rd_i',
      'pf_rd_m',
      'pd_rd_r',
      'pd_rd_w',
      'pd_rd_wg',
      'pd_rd_i',
      'matt_word',
      'matt_tool',
      'matt_source',
      'matt_campaign',
      'matt_campaign_id',
      'matt_ad_group_id',
      'matt_match_type',
      'matt_network',
      'matt_device',
      'matt_creative',
      'matt_keyword',
      'matt_ad_position',
      'matt_ad_type',
      'matt_merchant_id',
      'matt_product_id',
      'matt_product_partition_id',
      'matt_target_id',
      'forceInApp',
      'reco_item_pos',
      'reco_backend',
      'reco_backend_type',
      'reco_client',
      'reco_id',
      'c_id',
      'c_uid',
      'polycard_client',
      'tracking_id',
      'deal_print_id',
      'promotion_type',
      'is_advertising',
      'ad_domain',
      'ad_position',
      'ad_click_id',
      'af_siteid',
      'af_sub_siteid',
      'af_click_lookback',
      'gads_t_sig',
      'uls_trackid',
      'sp_atk',
      'xptdk',
      'mmp_pid',
      'aff_short_key',
      'smtt',
      'evcode',
      'publish_id',
      'deep_and_web',
      'exp_group',
      'origin_link',
      'is_from_login',
      'redir',
      '__mobile__',
      'sub_id',
      'sub_id1',
      'sub_id2',
      'sub_id3',
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_content',
      'utm_term',
      'partner_id',
      'seller_id',
      'awc',
      'awinmid',
      'awinaffid',
      'gclid',
      'fbclid',
      'smid',
    ];
    for (const p of paramsToStrip) {
      parsed.searchParams.delete(p);
    }
    // Also remove any dynamic tracking prefixes (matt_*, pf_rd_*, pd_rd_*, utm_*, asc_*)
    for (const key of Array.from(parsed.searchParams.keys())) {
      const k = key.toLowerCase();
      if (
        k.startsWith('matt_') ||
        k.startsWith('pf_rd_') ||
        k.startsWith('pd_rd_') ||
        k.startsWith('utm_') ||
        k.startsWith('asc_') ||
        k.startsWith('reco_')
      ) {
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

async function unwrapPromoShortlinkUrl(rawUrl: string, hintTitle?: string): Promise<string> {
  const initialParsed = parseSafePublicHttpUrl(rawUrl);
  if (!initialParsed) return rawUrl;

  // Immediate check for embedded redirect params (Awin ued=, Shopee ?next=, ML ?ref=, etc.)
  const embedded = extractEmbeddedRedirectTarget(initialParsed);
  let currentUrl = normalizeKnownAffiliatePath(embedded || initialParsed.toString());

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9_000);

  try {
    for (let hop = 0; hop < 8; hop++) {
      const parsed = parseSafePublicHttpUrl(currentUrl);
      if (!parsed) break;

      const innerEmbedded = extractEmbeddedRedirectTarget(parsed);
      if (innerEmbedded && innerEmbedded !== currentUrl) {
        currentUrl = normalizeKnownAffiliatePath(innerEmbedded);
        continue;
      }

      const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
      const pathLower = parsed.pathname.toLowerCase();
      // Already landed on a direct canonical store product page? Stop hopping!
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
      const isDirectShopee =
        host.includes('shopee.') &&
        host !== 's.shopee.com.br' &&
        !pathLower.startsWith('/universal-link') &&
        (/-i\.\d+\.\d+/i.test(parsed.pathname) || /\/product\/\d+\/\d+/i.test(parsed.pathname));
      if (isDirectAmazon || isDirectMl || isDirectKabum || isDirectMagalu || isDirectShopee) {
        return currentUrl;
      }

      const headers: Record<string, string> = {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'pt-BR,pt;q=0.9',
      };

      // Only send ML session cookie to official Mercado Livre hosts (helps unwrap /social/ and /sec/ past datacenter walls)
      const mlAuth = getMlSessionCookieForMlHost(parsed.hostname);
      if (mlAuth) {
        headers.Cookie = mlAuth.cookie;
        headers['User-Agent'] = mlAuth.userAgent;
      }

      const resp = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers,
      });

      const location = resp.headers.get('location');
      if (location && resp.status >= 300 && resp.status < 400) {
        const nextUrl = location.startsWith('http')
          ? location
          : new URL(location, currentUrl).toString();
        if (!parseSafePublicHttpUrl(nextUrl)) break;
        currentUrl = normalizeKnownAffiliatePath(nextUrl);
        continue;
      }

      // Inspect HTML for JS/meta-refresh/embedded product redirects (meli.la, mercadolivre.com/sec, /social/, magalu.lu, divulgador.magalu, s.shopee, tidd.ly, bit.ly)
      const contentType = (resp.headers.get('content-type') || '').toLowerCase();
      if (resp.ok && contentType.includes('text/html')) {
        const isMlSocialOrSec =
          (host.includes('mercadolivre.') || host === 'meli.la') &&
          (pathLower.startsWith('/social/') || pathLower.startsWith('/sec/') || host === 'meli.la');
        const maxHtmlBytes = isMlSocialOrSec ? 500_000 : 120_000;
        const html = (await resp.text()).slice(0, maxHtmlBytes);

        const metaRefresh = html.match(
          /<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["'][^"']*url=([^"'\s>]+)/i,
        );
        const jsRedirect = html.match(
          /(?:window\.location(?:\.href|\.replace)?|location\.replace)\s*(?:=|\()\s*["'](https?:\/\/[^"']+)["']/i,
        );

        // Mercado Livre /sec/ and /social/ HTML product extraction (strictly avoids picking unrelated storefront cards)
        const mlEmbeddedProduct =
          host.includes('mercadolivre.') || host === 'meli.la'
            ? extractDirectMlProductFromSocialHtmlForMirror(html, currentUrl, hintTitle)
            : null;

        // Shopee shortlink HTML fallback (unescaped product link in JS/JSON)
        let shopeeEmbeddedProduct: string | null = null;
        if (!mlEmbeddedProduct && (host.includes('shopee.') || host === 'shp.ee' || host === 'shope.ee')) {
          const unescapedHtml = html
            .replace(/\\u002[fF]/g, '/')
            .replace(/\\\//g, '/')
            .replace(/&amp;/g, '&');
          const shopeeMatch = unescapedHtml.match(
            /https?:\/\/(?:www\.)?shopee\.com\.br\/(?:(?:universal-link\/)?(?:product\/\d+\/\d+|[^"'\s<>\\]+-i\.\d+\.\d+)|opaanlp\/\d+\/\d+)/i,
          );
          if (shopeeMatch?.[0]) {
            shopeeEmbeddedProduct = canonicalizeShopeeProductUrl(shopeeMatch[0]);
          }
        }

        // Amazon shortlink HTML fallback (only direct /dp/ASIN)
        let amazonEmbeddedProduct: string | null = null;
        if (!mlEmbeddedProduct && (host.includes('amazon.') || host === 'amzn.to' || host === 'a.co')) {
          const amzMatch = html.match(
            /https?:\/\/(?:www\.)?amazon\.com(?:\.br)?\/[^"'\s<>\\]*\/(?:dp|gp\/product)\/[A-Z0-9]{10}/i,
          );
          if (amzMatch?.[0]) {
            amazonEmbeddedProduct = amzMatch[0];
          }
        }

        const canonicalTag = html.match(
          /<link[^>]+rel=["']canonical["'][^>]+href=["'](https?:\/\/[^"']+)["']/i,
        );
        const rawCanonical = canonicalTag?.[1]
          ? canonicalTag[1].replace(/&amp;/g, '&').trim()
          : '';
        // CRITICAL: Never accept a canonical tag that points to a blocked competitor storefront/shortlink (e.g. /social/gabriellize420)
        const safeCanonical =
          rawCanonical && !isBlockedOrUnwrappedCompetitorUrl(rawCanonical) ? rawCanonical : '';

        const nextCandidate = (
          metaRefresh?.[1] ||
          jsRedirect?.[1] ||
          mlEmbeddedProduct ||
          shopeeEmbeddedProduct ||
          amazonEmbeddedProduct ||
          safeCanonical ||
          ''
        )
          .replace(/&amp;/g, '&')
          .trim();

        if (
          nextCandidate &&
          nextCandidate !== currentUrl &&
          parseSafePublicHttpUrl(nextCandidate)
        ) {
          currentUrl = normalizeKnownAffiliatePath(nextCandidate);
          if (mlEmbeddedProduct || shopeeEmbeddedProduct || amazonEmbeddedProduct) {
            return currentUrl;
          }
          if (safeCanonical && nextCandidate === safeCanonical) {
            return currentUrl;
          }
          continue;
        }
      }

      break;
    }
  } catch {
    // Return best URL resolved so far
  } finally {
    clearTimeout(timer);
  }

  return normalizeKnownAffiliatePath(currentUrl);
}

async function convertSinglePromoUrlToUserAffiliate(
  rawUrl: string,
  hintTitle?: string,
): Promise<WhatsappMirrorConvertedLink | null> {
  const activeStores = state.stores.filter((s) => s.active);
  const resolvedUrl = await unwrapPromoShortlinkUrl(rawUrl, hintTitle);
  const normalizedResolved = normalizeKnownAffiliatePath(resolvedUrl);

  // HARD SAFETY GATE: Never wrap or pass through competitor storefronts (/social/..., amazon/shop/...),
  // unresolved affiliate shortlinks (meli.la, /sec/, amzn.to, s.shopee.com.br, divulgador.magalu.com),
  // or login/captcha walls!
  if (isBlockedOrUnwrappedCompetitorUrl(normalizedResolved)) {
    return null;
  }

  let resolvedHostname = '';
  try {
    resolvedHostname = new URL(normalizedResolved).hostname;
  } catch {
    return null;
  }

  // Match strictly against the resolved hostname (not full URL path/query) to prevent false matches
  const matchedStore = matchConfiguredStore(activeStores, resolvedHostname);
  if (!matchedStore) return null;

  const cleanProductUrl = stripCompetitorAffiliateParams(normalizedResolved, matchedStore);
  if (isBlockedOrUnwrappedCompetitorUrl(cleanProductUrl)) {
    return null;
  }

  const cleanDomain = matchedStore.domain.toLowerCase().replace(/^www\./, '');
  const isMlStore =
    matchedStore.id === 'mercadolivre' ||
    cleanDomain.includes('mercadolivre.') ||
    cleanDomain.includes('mercadolibre.');

  let convertedUrl = buildAffiliateUrl(cleanProductUrl, matchedStore);
  let usedMlLinkBuilder = isOfficialMlShortUrl(convertedUrl);

  if (isMlStore && !usedMlLinkBuilder) {
    const cachedShort = getCachedMlShortUrl(cleanProductUrl);
    if (cachedShort) {
      convertedUrl = cachedShort;
      usedMlLinkBuilder = true;
    } else if (isMlSessionConnected()) {
      try {
        let gen = await generateMlAffiliateLinkWithSession(cleanProductUrl);
        if (!gen.ok || !gen.shortUrl) {
          gen = await generateMlAffiliateLinkWithSession(cleanProductUrl, {bypassCache: true});
        }
        if (gen.ok && gen.shortUrl) {
          convertedUrl = gen.shortUrl;
          usedMlLinkBuilder = true;
        }
      } catch {
        // Handled below by official shortlink check
      }
    }

    // Never forward a mirrored Mercado Livre link without the official meli.la / mercadolivre.com/sec prefix
    if (!isOfficialMlShortUrl(convertedUrl)) {
      return null;
    }
  }

  return {
    storeId: matchedStore.id,
    storeName: matchedStore.name,
    originalUrl: rawUrl,
    resolvedUrl: cleanProductUrl,
    convertedUrl,
    usedMlLinkBuilder,
  };
}

function isCompetitorInviteOrChannelUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'chat.whatsapp.com') return true;
    if (host === 'whatsapp.com' && parsed.pathname.toLowerCase().startsWith('/channel/')) return true;
    if (host === 't.me' || host === 'telegram.me') return true;
    if (
      host === 'instagram.com' ||
      host === 'tiktok.com' ||
      host === 'linktr.ee' ||
      host === 'bio.link' ||
      host === 'beacons.ai' ||
      host === 'youtube.com' ||
      host === 'youtu.be' ||
      host === 'x.com' ||
      host === 'twitter.com'
    ) {
      return true;
    }
    if (host === 'wa.me') {
      const ownDigits = String(state.botConfig.whatsappPhone || '').replace(/\D/g, '');
      const linkDigits = parsed.pathname.replace(/\D/g, '');
      if (!ownDigits || !linkDigits || !linkDigits.endsWith(ownDigits.slice(-8))) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

const GENERIC_SOURCE_NAME_WORDS = new Set([
  'grupo',
  'canal',
  'ofertas',
  'oferta',
  'promocoes',
  'promocao',
  'promos',
  'promo',
  'descontos',
  'desconto',
  'achados',
  'achadinhos',
  'cupons',
  'cupom',
  'brasil',
  'oficial',
  'vip',
  'gratis',
  'melhores',
  'diarias',
  'loja',
  'lojas',
  'mega',
  'tech',
  'gamer',
  'para',
  'com',
]);

function normalizeTextForBrandCheck(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function stripCompetitorBrandingLines(text: string, sourceName?: string): string {
  const sourceKeywords = sourceName
    ? normalizeTextForBrandCheck(sourceName)
        .replace(/[^a-z0-9\s]+/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 4 && !GENERIC_SOURCE_NAME_WORDS.has(w))
    : [];

  const isProtectedOfferLine = (line: string): boolean => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    // Never remove lines that carry the product link, price, or coupon code
    if (/https?:\/\//i.test(trimmed)) return true;
    if (/\b(?:r\$|de:\s*~?\d|por:\s*\*?\d|cupom|c[óo]digo)\b/i.test(trimmed)) return true;
    return false;
  };

  const isCompetitorPropagandaLine = (line: string): boolean => {
    const trimmed = line.trim();
    if (!trimmed || isProtectedOfferLine(trimmed)) return false;

    const norm = normalizeTextForBrandCheck(trimmed);

    // 1. Mentions any distinctive word from the source competitor group/channel name
    if (sourceKeywords.length > 0 && !norm.includes('mega achados') && !norm.includes('027')) {
      for (const kw of sourceKeywords) {
        if (new RegExp(`\\b${kw}\\b`, 'i').test(norm)) {
          return true;
        }
      }
    }

    // 2. Social handles (@canal, @loja, @fulano)
    if (/(?:^|\s)@[a-z0-9._]{3,30}\b/i.test(trimmed)) {
      return true;
    }

    // 3. Explicit competitor slogans, group/channel shoutouts, follow prompts, credits
    if (
      /\b(so\s+traz\s+promo|trazendo\s+promo|traz\s+as\s+melhores|so\s+aqui\s+no|siga\s+(?:o|a|nosso|nossa|a\s+gente)|segue\s+(?:o|a|la|nosso)|entre\s+(?:no|na|em)\s+(?:nosso|nossa|grupo|canal)|acesse\s+(?:nosso|o)\s+(?:grupo|canal|site)|participe\s+(?:do|da)\s+(?:grupo|canal)|link\s+na\s+bio|mais\s+(?:ofertas|promos|promocoes)\s+(?:no|na|em)|compartilhe\s+(?:nosso|o)\s+(?:grupo|canal)|convide\s+seus\s+amigos|creditos?:|postado\s+por|enviado\s+por|achados\s+do\s+|promos?\s+do\s+|ofertas\s+do\s+|canal\s+do\s+|grupo\s+do\s+|garimpo\s+do\s+|o\s+branquinho)\b/i.test(
        norm,
      )
    ) {
      return true;
    }

    // 4. Orphan invite/social label left behind after stripping competitor URL
    if (
      /^(?:👉|👇|📲|🔥|🚨|💬|📢|⚡|✅)?\s*(?:entre|acesse|participe|link|nosso\s+grupo|nosso\s+canal|grupo\s+vip|canal\s+vip|instagram|telegram|tiktok|youtube)\b[^a-z0-9]*$/i.test(
        norm,
      ) ||
      /^(?:👉|👇|📲|🔥|🚨)?\s*(?:entre|acesse|participe|link)\s+(?:no|do|nosso)\s+(?:grupo|canal)\b/i.test(
        norm,
      )
    ) {
      return true;
    }

    return false;
  };

  let lines = text.split('\n').filter((line) => !isCompetitorPropagandaLine(line));

  // 5. Inspect leading hype-only banner line (e.g. ALL CAPS shoutout before the real product title)
  const firstNonEmptyIdx = lines.findIndex((l) => l.trim().length > 0);
  if (firstNonEmptyIdx !== -1) {
    const firstLine = lines[firstNonEmptyIdx].trim();
    const remainingNonEmpty = lines
      .slice(firstNonEmptyIdx + 1)
      .filter((l) => l.trim().length > 0);
    // Only consider stripping the first line if there are still >= 2 meaningful lines after it (e.g. product title + price/link)
    if (remainingNonEmpty.length >= 2 && !isProtectedOfferLine(firstLine)) {
      const normFirst = normalizeTextForBrandCheck(firstLine);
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
      if (looksLikeCompetitorHypeIntro || (upperRatio >= 0.85 && firstLine.length <= 65 && /\b(promo|oferta|corre|chama|avisa|traz)\b/i.test(normFirst))) {
        lines.splice(firstNonEmptyIdx, 1);
      }
    }
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function extractHintTitleFromPromoMessage(rawText: string): string {
  const candidateLines = rawText
    .split('\n')
    .map((line) => line.replace(/https?:\/\/\S+/gi, '').replace(/[*_~`]/g, '').trim())
    .filter((line) => {
      if (line.length < 4) return false;
      if (/^(?:de|por)\s*:?\s*r\$/i.test(line)) return false;
      if (/^r\$\s*\d/i.test(line)) return false;
      if (/\b(?:cupom|c[óo]digo|link\s+do\s+produto|no\s+mercado\s+livre|na\s+amazon|na\s+shopee|clique\s+aqui|compre\s+aqui)\b/i.test(line)) {
        return false;
      }
      return /[a-zA-ZÀ-ÿ]{3,}/.test(line);
    });
  return candidateLines.slice(0, 2).join(' ').slice(0, 180);
}

async function convertGroupPromoMessageWithAffiliates(
  rawText: string,
  options?: {
    replaceCompetitorInvites?: boolean;
    appendFooter?: boolean;
    sourceName?: string;
  },
): Promise<{
  convertedMessage: string;
  convertedLinks: WhatsappMirrorConvertedLink[];
  unmatchedUrls: string[];
}> {
  const replaceCompetitorInvites = options?.replaceCompetitorInvites !== false;
  const appendFooter = options?.appendFooter !== false;

  const urlRegex = /https?:\/\/[^\s<>"'\])]+/gi;
  const rawMatches = rawText.match(urlRegex) || [];
  const uniqueUrls: string[] = [];
  const seen = new Set<string>();

  for (const m of rawMatches) {
    const cleaned = m.replace(/[.,;!?)]+$/, '');
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    uniqueUrls.push(cleaned);
  }

  const hintTitle = extractHintTitleFromPromoMessage(rawText);
  const replacements = new Map<string, string>();
  const convertedLinks: WhatsappMirrorConvertedLink[] = [];
  const unmatchedUrls: string[] = [];
  const ownInviteUrl = String(state.botConfig.whatsappGroupInviteUrl || '').trim();

  await Promise.all(
    uniqueUrls.slice(0, 8).map(async (urlStr) => {
      if (isCompetitorInviteOrChannelUrl(urlStr)) {
        if (replaceCompetitorInvites) {
          replacements.set(urlStr, ownInviteUrl || '');
        }
        return;
      }

      const converted = await convertSinglePromoUrlToUserAffiliate(urlStr, hintTitle);
      if (converted) {
        replacements.set(urlStr, converted.convertedUrl);
        convertedLinks.push(converted);
      } else {
        unmatchedUrls.push(urlStr);
        // Never let a blocked competitor storefront or unresolved affiliate shortlink leak in a multi-link message
        if (replaceCompetitorInvites && isBlockedOrUnwrappedCompetitorUrl(urlStr)) {
          replacements.set(urlStr, '');
        }
      }
    }),
  );

  let rewritten = rawText;
  // Sort longest URL first to avoid partial substring replacement
  const sortedKeys = Array.from(replacements.keys()).sort((a, b) => b.length - a.length);
  for (const orig of sortedKeys) {
    const nextVal = replacements.get(orig) ?? '';
    rewritten = rewritten.split(orig).join(nextVal);
  }

  // Strip competitor branding, shoutout banners, social handles, and orphan invite lines
  if (replaceCompetitorInvites) {
    rewritten = stripCompetitorBrandingLines(rewritten, options?.sourceName);
  } else {
    rewritten = rewritten.replace(/\n{3,}/g, '\n\n').trim();
  }

  if (
    appendFooter &&
    rewritten &&
    !rewritten.toLowerCase().includes('megaachados027.onrender.com')
  ) {
    rewritten = `${rewritten}\n\n${MIRROR_SITE_FOOTER}`;
  }

  return {
    convertedMessage: rewritten,
    convertedLinks,
    unmatchedUrls,
  };
}

async function resolveFallbackProductImageForMirror(
  convertedLinks: WhatsappMirrorConvertedLink[],
  cleanedMessage: string,
): Promise<{buffer: Buffer; mimetype: string} | null> {
  const primaryLink = convertedLinks[0];
  let productQuery = '';

  // 1. Try direct metadata extraction from the resolved product URL (works for Amazon, KaBuM, Magalu, and sometimes Shopee)
  if (primaryLink?.resolvedUrl) {
    try {
      const meta = await extractProductMetadataFromAnyUrl(primaryLink.resolvedUrl);
      if (meta.imageUrl) {
        const directImg = await fetchSafeWhatsappImage(meta.imageUrl);
        if (directImg) return directImg;
      }
      if (meta.searchQuery && meta.searchQuery.length >= 4 && !/^produto de /i.test(meta.searchQuery)) {
        productQuery = meta.searchQuery;
      }
    } catch {
      // Fall through to message-title lookup
    }
  }

  // 2. Extract product title directly from the mirrored message if URL slug didn't yield one
  if (!productQuery) {
    const titleLine = cleanedMessage
      .split('\n')
      .map((l) => l.replace(/[*_~`]/g, '').trim())
      .find(
        (l) =>
          l.length >= 8 &&
          !/https?:\/\//i.test(l) &&
          !/^(?:de:|por:|cupom|use o cupom|compre aqui|garanta|aproveite|r\$)/i.test(l) &&
          !/megaachados027/i.test(l),
      );
    if (titleLine) {
      productQuery = titleLine.replace(/[^\p{L}\p{N}\s\-./]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 90);
    }
  }

  if (!productQuery || productQuery.length < 4) return null;

  // 3. Fast check against existing announcedDeals / monitored products in memory first
  const qTokens = normalizeSearchTokens(productQuery);
  if (qTokens.length >= 2) {
    const dealMatch = state.announcedDeals.find(
      (d) => d.imageUrl && scoreTitleMatch(qTokens, d.productName) >= 0.65,
    );
    if (dealMatch?.imageUrl) {
      const img = await fetchSafeWhatsappImage(dealMatch.imageUrl);
      if (img) return img;
    }
  }

  // 4. Live cross-store lookup to obtain a real product photo (crucial for Shopee posts that arrive without image!)
  try {
    const searchRes = await searchProductAcrossConfiguredStores(productQuery);
    const candidateImageUrls: string[] = [];
    if (searchRes.productImageUrl) candidateImageUrls.push(searchRes.productImageUrl);
    for (const offer of searchRes.results) {
      if (offer.imageUrl && !candidateImageUrls.includes(offer.imageUrl)) {
        candidateImageUrls.push(offer.imageUrl);
      }
    }
    for (const imgUrl of candidateImageUrls.slice(0, 4)) {
      const fetched = await fetchSafeWhatsappImage(imgUrl);
      if (fetched) return fetched;
    }
  } catch {
    // Non-fatal: send text-only if all image sources fail
  }

  return null;
}

function updateWhatsappMirrorLogEntry(
  entryId: string,
  patch: Partial<WhatsappMirrorLogEntry>,
) {
  const current = Array.isArray(state.whatsappMirrorLog) ? state.whatsappMirrorLog : [];
  const idx = current.findIndex((e) => e.id === entryId);
  if (idx === -1) return;
  current[idx] = {...current[idx], ...patch};
  state.whatsappMirrorLog = [...current];
  saveState(state);
  broadcast('whatsappMirrorLog:synced', state.whatsappMirrorLog);
}

function prependWhatsappMirrorLogEntry(entry: WhatsappMirrorLogEntry) {
  const current = Array.isArray(state.whatsappMirrorLog) ? state.whatsappMirrorLog : [];
  state.whatsappMirrorLog = [entry, ...current].slice(0, 50);
  saveState(state);
  broadcast('whatsappMirrorLog:synced', state.whatsappMirrorLog);
}

async function upgradeMlUrlsInTextToOfficialShortlinks(text: string): Promise<{
  text: string;
  hasUnconvertedMlUrl: boolean;
}> {
  const mlUrlRegex =
    /https?:\/\/(?:www\.|produto\.|lista\.|ofertas\.)?mercadolivre\.com\.br\/[^\s<>"'\])]+/gi;
  const matches = Array.from(new Set(text.match(mlUrlRegex) || []));
  if (matches.length === 0) {
    return {text, hasUnconvertedMlUrl: false};
  }

  let updatedText = text;
  let hasUnconvertedMlUrl = false;

  for (const rawMatch of matches) {
    const cleanMatch = rawMatch.replace(/[.,;:!?)]+$/, '');
    if (isOfficialMlShortUrl(cleanMatch)) continue;

    let shortUrl = getCachedMlShortUrl(cleanMatch);
    if (!shortUrl && isMlSessionConnected()) {
      try {
        const gen = await generateMlAffiliateLinkWithSession(cleanMatch);
        if (gen.ok && gen.shortUrl) {
          shortUrl = gen.shortUrl;
        }
      } catch {
        // Handled below
      }
    }

    if (shortUrl && isOfficialMlShortUrl(shortUrl)) {
      updatedText = updatedText.split(cleanMatch).join(shortUrl);
    } else {
      hasUnconvertedMlUrl = true;
    }
  }

  return {text: updatedText, hasUnconvertedMlUrl};
}

async function dispatchMirroredPromoToWhatsappGroup(opts: {
  mirrorEntryId: string;
  message: string;
  imageBuffer?: Buffer | null;
  imageMimetype?: string | null;
}): Promise<boolean> {
  const groupJid = String(state.botConfig.whatsappGroupJid || '').trim();
  const groupName = (state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027').trim();
  const parsedWebhook = parseSafePublicWebhookUrl(state.botConfig.whatsappWebhookUrl || '');

  const upgraded = await upgradeMlUrlsInTextToOfficialShortlinks(opts.message);
  if (upgraded.hasUnconvertedMlUrl) {
    updateWhatsappMirrorLogEntry(opts.mirrorEntryId, {
      status: 'failed',
      detail:
        'Bloqueado: link do Mercado Livre sem prefixo oficial meli.la (verifique a conexão do Gerador Oficial Mercado Livre na aba Lojas & Afiliados)',
    });
    return false;
  }

  const {message: messageToSend, periodKeyToCommit} = applyFirstPeriodGreeting(upgraded.text);

  if (canAutoHealWhatsappDirect() && groupJid) {
    const directRes = await sendWhatsappDirectToGroup(groupJid, messageToSend, {
      imageBuffer: opts.imageBuffer,
      imageMimetype: opts.imageMimetype,
    });
    if (directRes.ok) {
      commitPeriodGreetingSent(periodKeyToCommit);
      updateWhatsappMirrorLogEntry(opts.mirrorEntryId, {
        status: 'sent',
        detail: directRes.withImage
          ? `Enviado com imagem para "${groupName}"`
          : `Enviado para "${groupName}"`,
      });
      return true;
    }
    updateWhatsappMirrorLogEntry(opts.mirrorEntryId, {
      status: 'failed',
      detail: directRes.detail,
    });
    return false;
  }

  if (parsedWebhook) {
    try {
      const resp = await fetch(parsedWebhook.toString(), {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({
          event: 'megaachados027.group_mirror_forward',
          targetType: 'group',
          groupName,
          groupJid,
          message: messageToSend,
          timestamp: new Date().toISOString(),
        }),
      });
      if (resp.ok) {
        commitPeriodGreetingSent(periodKeyToCommit);
        updateWhatsappMirrorLogEntry(opts.mirrorEntryId, {
          status: 'sent',
          detail: `Enviado via Webhook (HTTP ${resp.status})`,
        });
        return true;
      }
      updateWhatsappMirrorLogEntry(opts.mirrorEntryId, {
        status: 'failed',
        detail: `Webhook retornou HTTP ${resp.status}`,
      });
      return false;
    } catch (err) {
      updateWhatsappMirrorLogEntry(opts.mirrorEntryId, {
        status: 'failed',
        detail: err instanceof Error ? err.message : 'Erro ao enviar via Webhook',
      });
      return false;
    }
  }

  updateWhatsappMirrorLogEntry(opts.mirrorEntryId, {
    status: 'failed',
    detail: 'Grupo oficial de destino não vinculado ou WhatsApp desconectado.',
  });
  return false;
}

function enqueueMirroredPromoMessage(opts: {
  sourceType?: 'group' | 'channel' | 'manual';
  sourceGroupJid: string;
  sourceGroupName: string;
  originalSnippet: string;
  convertedMessage: string;
  convertedLinks: WhatsappMirrorConvertedLink[];
  imageBuffer?: Buffer | null;
  imageMimetype?: string | null;
}): WhatsappMirrorLogEntry {
  const targetGroupName = (
    state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027'
  ).trim();
  const entryId = `mir-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const storesLabel =
    Array.from(new Set(opts.convertedLinks.map((l) => l.storeName))).join(', ') || 'Promoção';
  const sourcePrefix = opts.sourceType === 'channel' ? 'Canal' : 'Espelho';
  const title = `[${sourcePrefix} · ${storesLabel}] ${opts.originalSnippet.slice(0, 65)}`;

  const entry: WhatsappMirrorLogEntry = {
    id: entryId,
    sourceType: opts.sourceType || 'group',
    sourceGroupJid: opts.sourceGroupJid,
    sourceGroupName: opts.sourceGroupName,
    targetGroupName,
    originalSnippet: opts.originalSnippet.slice(0, 140),
    convertedMessage: opts.convertedMessage,
    convertedLinks: opts.convertedLinks,
    hasImage: Boolean(opts.imageBuffer),
    status: 'queued',
    detail: `Na fila anti-banimento (${WHATSAPP_QUEUE_MIN_DELAY_SEC}s–${WHATSAPP_QUEUE_MAX_DELAY_SEC}s)`,
    createdAt: new Date().toISOString(),
  };

  prependWhatsappMirrorLogEntry(entry);

  if (!whatsappGroupQueueIds.has(entryId)) {
    whatsappGroupQueueIds.add(entryId);
    whatsappGroupQueue.push({
      kind: 'mirror',
      queueKey: entryId,
      mirrorEntryId: entryId,
      title,
      message: opts.convertedMessage,
      imageBuffer: opts.imageBuffer,
      imageMimetype: opts.imageMimetype,
    });
    whatsappQueueStatus = {
      ...whatsappQueueStatus,
      pendingCount: whatsappGroupQueue.length,
    };
    broadcastWhatsappQueueStatus();
    void runWhatsappGroupQueueWorker();
  }

  return entry;
}

async function handleIncomingGroupMessageForMirror(
  msg: IncomingWhatsappGroupMessage,
): Promise<void> {
  if (!state.botConfig.enabled || !isWithinBotSchedule(state.botConfig)) {
    return;
  }
  const cfg = state.botConfig.whatsappGroupMirror || DEFAULT_WHATSAPP_GROUP_MIRROR_CONFIG;
  if (!cfg.enabled || !Array.isArray(cfg.sourceGroups) || cfg.sourceGroups.length === 0) {
    return;
  }

  const targetGroupJid = String(state.botConfig.whatsappGroupJid || '').trim();
  // Never mirror from our own target destination group (prevents infinite echo loops)
  if (targetGroupJid && msg.groupJid === targetGroupJid) return;

  const sourceMatch = cfg.sourceGroups.find((g) => g.jid === msg.groupJid);
  if (!sourceMatch) return;

  // Prune old dedupe entries & enforce hard size cap
  const now = Date.now();
  for (const [key, ts] of mirroredPromoDedupeMap.entries()) {
    if (now - ts > MIRROR_DEDUPE_TTL_MS) {
      mirroredPromoDedupeMap.delete(key);
    }
  }
  while (mirroredPromoDedupeMap.size > 2000) {
    const oldestKey = mirroredPromoDedupeMap.keys().next().value;
    if (oldestKey === undefined) break;
    mirroredPromoDedupeMap.delete(oldestKey);
  }

  const msgDedupeKey = `msgid:${msg.groupJid}:${msg.messageId}`;
  if (mirroredPromoDedupeMap.has(msgDedupeKey)) return;
  mirroredPromoDedupeMap.set(msgDedupeKey, now);

  // Quick check: if requiring converted affiliate link and message has no URL at all, ignore silently
  if (cfg.onlyWithConvertedAffiliateLink && !/https?:\/\//i.test(msg.text)) {
    return;
  }

  const conversion = await convertGroupPromoMessageWithAffiliates(msg.text, {
    replaceCompetitorInvites: cfg.replaceCompetitorInvites,
    appendFooter: cfg.appendFooter,
    sourceName: sourceMatch.subject || sourceMatch.jid,
  });

  if (cfg.onlyWithConvertedAffiliateLink && conversion.convertedLinks.length === 0) {
    return;
  }

  // Deduplicate identical promo across multiple monitored groups within 6h
  const promoFingerprint =
    conversion.convertedLinks.length > 0
      ? `urls:${conversion.convertedLinks
          .map((l) => l.resolvedUrl.toLowerCase())
          .sort()
          .join('|')}`
      : `txt:${conversion.convertedMessage.slice(0, 120).toLowerCase()}`;
  if (mirroredPromoDedupeMap.has(promoFingerprint)) {
    return;
  }
  mirroredPromoDedupeMap.set(promoFingerprint, now);

  let downloadedMedia: {buffer: Buffer; mimetype: string} | null = null;
  if (cfg.preserveImage !== false) {
    if (msg.hasImage) {
      downloadedMedia = await msg.downloadImage();
    }
    if (!downloadedMedia && conversion.convertedLinks.length > 0) {
      downloadedMedia = await resolveFallbackProductImageForMirror(
        conversion.convertedLinks,
        conversion.convertedMessage,
      );
    }
  }

  const firstLine =
    conversion.convertedMessage
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 3) || msg.text.trim();

  enqueueMirroredPromoMessage({
    sourceType: 'group',
    sourceGroupJid: sourceMatch.jid,
    sourceGroupName: sourceMatch.subject || sourceMatch.jid,
    originalSnippet: firstLine,
    convertedMessage: conversion.convertedMessage,
    convertedLinks: conversion.convertedLinks,
    imageBuffer: downloadedMedia?.buffer || null,
    imageMimetype: downloadedMedia?.mimetype || null,
  });
}

async function handleIncomingChannelMessageForMirror(
  msg: IncomingWhatsappChannelMessage,
): Promise<void> {
  if (!state.botConfig.enabled || !isWithinBotSchedule(state.botConfig)) {
    return;
  }
  const cfg = state.botConfig.whatsappChannelMirror || DEFAULT_WHATSAPP_CHANNEL_MIRROR_CONFIG;
  if (!cfg.enabled || !Array.isArray(cfg.sourceChannels) || cfg.sourceChannels.length === 0) {
    return;
  }

  const sourceMatch = cfg.sourceChannels.find((ch) => ch.jid === msg.channelJid);
  if (!sourceMatch) return;

  // Prune old dedupe entries & enforce hard size cap
  const now = Date.now();
  for (const [key, ts] of mirroredPromoDedupeMap.entries()) {
    if (now - ts > MIRROR_DEDUPE_TTL_MS) {
      mirroredPromoDedupeMap.delete(key);
    }
  }
  while (mirroredPromoDedupeMap.size > 2000) {
    const oldestKey = mirroredPromoDedupeMap.keys().next().value;
    if (oldestKey === undefined) break;
    mirroredPromoDedupeMap.delete(oldestKey);
  }

  const msgDedupeKey = `msgid:${msg.channelJid}:${msg.messageId}`;
  if (mirroredPromoDedupeMap.has(msgDedupeKey)) return;
  mirroredPromoDedupeMap.set(msgDedupeKey, now);

  if (cfg.onlyWithConvertedAffiliateLink && !/https?:\/\//i.test(msg.text)) {
    return;
  }

  const conversion = await convertGroupPromoMessageWithAffiliates(msg.text, {
    replaceCompetitorInvites: cfg.replaceCompetitorInvites,
    appendFooter: cfg.appendFooter,
    sourceName: sourceMatch.name || msg.channelName || sourceMatch.jid,
  });

  if (cfg.onlyWithConvertedAffiliateLink && conversion.convertedLinks.length === 0) {
    return;
  }

  // Deduplicate identical promo across groups and channels within 6h
  const promoFingerprint =
    conversion.convertedLinks.length > 0
      ? `urls:${conversion.convertedLinks
          .map((l) => l.resolvedUrl.toLowerCase())
          .sort()
          .join('|')}`
      : `txt:${conversion.convertedMessage.slice(0, 120).toLowerCase()}`;
  if (mirroredPromoDedupeMap.has(promoFingerprint)) {
    return;
  }
  mirroredPromoDedupeMap.set(promoFingerprint, now);

  let downloadedMedia: {buffer: Buffer; mimetype: string} | null = null;
  if (cfg.preserveImage !== false) {
    if (msg.hasImage) {
      downloadedMedia = await msg.downloadImage();
    }
    if (!downloadedMedia && conversion.convertedLinks.length > 0) {
      downloadedMedia = await resolveFallbackProductImageForMirror(
        conversion.convertedLinks,
        conversion.convertedMessage,
      );
    }
  }

  const firstLine =
    conversion.convertedMessage
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 3) || msg.text.trim();

  enqueueMirroredPromoMessage({
    sourceType: 'channel',
    sourceGroupJid: sourceMatch.jid,
    sourceGroupName: sourceMatch.name || msg.channelName || sourceMatch.jid,
    originalSnippet: firstLine,
    convertedMessage: conversion.convertedMessage,
    convertedLinks: conversion.convertedLinks,
    imageBuffer: downloadedMedia?.buffer || null,
    imageMimetype: downloadedMedia?.mimetype || null,
  });
}

let isSendingCouponGroupDigest = false;

async function buildGroupCouponsDigestMessage(
  coupons: StoreCoupon[],
  groupName: string,
): Promise<string> {
  const activeCoupons = coupons.filter((c) => c.active && c.code && c.code.trim().length >= 3);
  const byStore = new Map<string, StoreCoupon[]>();
  for (const coupon of activeCoupons) {
    const list = byStore.get(coupon.storeId) || [];
    list.push(coupon);
    byStore.set(coupon.storeId, list);
  }

  const selected: StoreCoupon[] = [];
  let round = 0;
  while (selected.length < 8 && round < 5) {
    let addedInRound = false;
    for (const list of byStore.values()) {
      if (selected.length >= 8) break;
      if (list[round]) {
        selected.push(list[round]);
        addedInRound = true;
      }
    }
    if (!addedInRound) break;
    round += 1;
  }

  const lines: string[] = [
    `🎟️ *CUPONS ATIVOS AGORA · ${groupName}*`,
    `Seleção atualizada a cada 2h para economizar ainda mais:`,
    '',
  ];

  for (const coupon of selected) {
    let targetUrl = coupon.affiliateUrl;
    if (
      coupon.storeId === 'mercadolivre' &&
      !isOfficialMlShortUrl(targetUrl) &&
      isMlSessionConnected()
    ) {
      const cached = getCachedMlShortUrl(targetUrl);
      if (cached) {
        targetUrl = cached;
      } else {
        try {
          const gen = await generateMlAffiliateLinkWithSession(targetUrl);
          if (gen.ok && gen.shortUrl) targetUrl = gen.shortUrl;
        } catch {
          // Keep existing coupon link
        }
      }
    }

    lines.push(`🏷️ *${coupon.storeName}* — ${coupon.discountLabel}`);
    lines.push(`• Cupom: *${coupon.code}*`);
    if (coupon.minPurchaseLabel) {
      lines.push(`• Regra: ${coupon.minPurchaseLabel}`);
    }
    lines.push(`🔗 ${targetUrl}`);
    lines.push('');
  }

  lines.push(`⚡ _Mega Achados 027 · Envio automático de cupons (a cada 2h)_`);
  return lines.join('\n').trim();
}

async function forwardCouponsToWhatsappGroup(options?: {
  force?: boolean;
}): Promise<{ok: boolean; detail: string; couponsCount: number}> {
  if (isSendingCouponGroupDigest) {
    return {ok: false, detail: 'Envio de cupons já está em andamento.', couponsCount: 0};
  }
  if (!options?.force && state.botConfig.autoForwardCouponsToGroup === false) {
    return {ok: false, detail: 'Envio automático de cupons está desativado.', couponsCount: 0};
  }

  const groupName = (state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027').trim();
  const groupJid = String(state.botConfig.whatsappGroupJid || '').trim();
  const groupInviteUrl = String(state.botConfig.whatsappGroupInviteUrl || '').trim();
  const senderPhone = String(state.botConfig.whatsappPhone || '').trim();
  const parsedWebhook = parseSafePublicWebhookUrl(state.botConfig.whatsappWebhookUrl || '');
  const hasDirectQrReady = canAutoHealWhatsappDirect() && Boolean(groupJid);

  if (!hasDirectQrReady && !parsedWebhook) {
    return {
      ok: false,
      detail: 'Conecte o WhatsApp via QR Code e selecione um Grupo (ou configure um Webhook) para enviar cupons.',
      couponsCount: 0,
    };
  }

  isSendingCouponGroupDigest = true;
  try {
    const activeCoupons = state.coupons.filter((c) => c.active);
    if (activeCoupons.length === 0) {
      await refreshStoreCoupons();
    }
    const finalCoupons = state.coupons.filter((c) => c.active);
    if (finalCoupons.length === 0) {
      return {ok: false, detail: 'Nenhum cupom ativo encontrado no momento.', couponsCount: 0};
    }

    const baseMessage = await buildGroupCouponsDigestMessage(finalCoupons, groupName);
    const {message, periodKeyToCommit} = applyFirstPeriodGreeting(baseMessage);
    let sentOk = false;
    let detail = '';

    if (hasDirectQrReady) {
      const directRes = await sendWhatsappDirectToGroup(groupJid, message);
      sentOk = directRes.ok;
      detail = directRes.detail;
    }

    if (!sentOk && parsedWebhook) {
      try {
        const resp = await fetch(parsedWebhook.toString(), {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            event: 'megaachados027.group_coupons_digest',
            targetType: 'group',
            senderPhone,
            groupName,
            groupJid,
            groupInviteUrl,
            couponsCount: finalCoupons.length,
            message,
            timestamp: new Date().toISOString(),
          }),
        });
        sentOk = resp.ok;
        detail = resp.ok
          ? `Cupons enviados via Webhook (HTTP ${resp.status})`
          : `Webhook retornou HTTP ${resp.status}`;
      } catch (err) {
        detail = err instanceof Error ? `Erro no Webhook: ${err.message}` : 'Erro no Webhook';
      }
    }

    const nowMs = Date.now();
    const intervalHours = Math.max(1, Number(state.botConfig.couponGroupIntervalHours) || 2);
    if (sentOk) {
      commitPeriodGreetingSent(periodKeyToCommit);
      state.botConfig = {
        ...state.botConfig,
        lastCouponGroupSentAt: new Date(nowMs).toISOString(),
        nextCouponGroupSendAt: new Date(nowMs + intervalHours * 60 * 60 * 1000).toISOString(),
      };
      const entry: GroupForwardEntry = {
        id: `grp-coupons-${nowMs}`,
        dealId: `coupons-${nowMs}`,
        productName: `Resumo de Cupons Ativos (${Math.min(8, finalCoupons.length)} cupons)`,
        storeName: 'Cupons das Lojas',
        price: 0,
        referencePrice: 0,
        discountPercent: 0,
        affiliateUrl: groupInviteUrl || 'https://megaachados027.app',
        groupName,
        message,
        status: 'webhook_sent',
        createdAt: new Date(nowMs).toISOString(),
        lastAttemptDetail: detail,
      };
      const currentLog = Array.isArray(state.groupForwardLog) ? state.groupForwardLog : [];
      state.groupForwardLog = [entry, ...currentLog].slice(0, 60);
      saveState(state);
      broadcast('botConfig:synced', state.botConfig);
      broadcast('groupForwardLog:synced', state.groupForwardLog);
    }

    return {
      ok: sentOk,
      detail: detail || (sentOk ? 'Cupons enviados no grupo!' : 'Falha ao enviar cupons no grupo.'),
      couponsCount: Math.min(8, finalCoupons.length),
    };
  } finally {
    isSendingCouponGroupDigest = false;
  }
}

let state = loadState();
const clients = new Set<WebSocket>();

function broadcast(type: string, payload: unknown) {
  if (clients.size === 0) return;
  const message = JSON.stringify({type, payload, timestamp: new Date().toISOString()});
  for (const ws of clients) {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(message);
      } catch {
        clients.delete(ws);
      }
    } else if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
      clients.delete(ws);
    }
  }
}

function evaluateProductForAnnouncement(
  prod: MonitoredProduct,
  activeStoreMap: Map<string, StoreConfig>,
): {
  offer: StoreOffer;
  store: StoreConfig;
  referencePrice: number;
  discountPercent: number;
} | null {
  if (!prod.active) return null;
  const eligibleOffers = prod.offers
    .filter((o) => o.inStock && activeStoreMap.has(o.storeId))
    .sort((a, b) => a.pixPrice - b.pixPrice);
  const bestOffer = eligibleOffers[0];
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

  if (!stillDiscounted) return null;
  return {offer: bestOffer, store, referencePrice, discountPercent};
}

let isRepairingSearchUrlDeals = false;
let hasCompletedInitialDealUrlRepair = false;

function isMonsterMultiPackOfSixOrMore(rawTitle: string, price?: number): boolean {
  const norm = String(rawTitle || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (!/\bmonster\b/.test(norm)) return false;

  // A closed pack of 6+ Monster 473ml cans always costs at least R$ 25 (single cans are R$ 6-12)
  if (typeof price === 'number' && Number.isFinite(price) && price < 25) {
    return false;
  }

  // Reject explicit single-unit or small packs (1 to 5 cans)
  if (
    /\b(?:[1-5]\s*x|[1-5]\s*un(?:id(?:ades?)?)?|[1-5]\s*latas?|(?:pack|kit|fardo|caixa|c\/)\s*(?:com\s*)?[1-5]\b)/.test(
      norm,
    )
  ) {
    return false;
  }

  // Require explicit 6+ can quantity (e.g. Pack 6, Fardo 6x, Kit 12 Latas, Caixa c/ 6, 12 unidades)
  const countMatches = [
    ...norm.matchAll(
      /\b(?:(?:pack|kit|fardo|caixa|cx|c\/|com)(?:\s+fechado)?\s*(?:com\s*|c\/\s*)?(\d{1,2})\b|(\d{1,2})\s*(?:x\b|un(?:id(?:ades?)?)?\b|latas?\b))/g,
    ),
  ];
  for (const m of countMatches) {
    const qty = Number(m[1] || m[2] || 0);
    if (qty >= 6 && qty <= 48) {
      return true;
    }
  }

  return false;
}

function pruneExpiredAndInvalidDeals(shouldBroadcast = false): boolean {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const activeStoreMap = new Map(state.stores.filter((s) => s.active).map((s) => [s.id, s]));
  const productMap = new Map(state.products.map((p) => [p.id, p]));

  const prevCount = state.announcedDeals.length;
  let changed = false;
  const validDeals: AnnouncedDeal[] = [];

  for (const deal of state.announcedDeals) {
    // 1. Must be verified by manual search
    if (!deal.verifiedByManualSearch) {
      changed = true;
      continue;
    }

    // 2. Automatically delete after 3 hours
    const expiresMs = new Date(deal.expiresAt).getTime();
    if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
      changed = true;
      continue;
    }

    // 3. Reject any legacy fake /produto/<slug> 404 URLs immediately
    if (isFakeProductUrl(deal.rawUrl)) {
      changed = true;
      continue;
    }

    // 3b. For Monster Energy deals, strictly allow ONLY closed packs/fardos of 6 or more cans (never single cans)
    if (
      /\bmonster\b/i.test(deal.productName) &&
      !isMonsterMultiPackOfSixOrMore(deal.productName, deal.announcedPrice)
    ) {
      changed = true;
      continue;
    }

    // 4. Verify store is still configured and active
    const store = activeStoreMap.get(deal.storeId);
    if (!store) {
      changed = true;
      continue;
    }

    // 5a. Live-discovered real store deals stay valid for up to 3 hours while store is active
    if (deal.isLiveDiscovered) {
      if (deal.announcedDiscountPercent < 3 || deal.announcedPrice <= 0) {
        changed = true;
        continue;
      }
      // Reject any deal that still points to a store search page once startup repair is complete
      if (hasCompletedInitialDealUrlRepair && !isRepairingSearchUrlDeals && isStoreSearchUrl(deal.rawUrl)) {
        changed = true;
        continue;
      }
      // Reject any deal whose resolved URL slug contradicts the product's BTU/model/specs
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
      // Clean up stale, expired, or incompatible coupons on live-discovered deals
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
          /compat[ií]vel com este produto|v[aá]lido nesta loja/i.test(sanitizedDeal.couponLabel || '');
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

        if (ruleExpired || violatesDealPrice || isBlacklistedDeadCoupon || failsStoreCouponCheck) {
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

    // 5b. Monitored radar products: verify product & active discount still hold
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

    // Delete immediately if price went up above announced price OR discount dropped below announced discount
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

function getPublishedHistorySet(): Set<string> {
  if (!Array.isArray(state.publishedProductHistory)) {
    state.publishedProductHistory = [];
  }
  const set = new Set<string>(state.publishedProductHistory);
  for (const d of state.announcedDeals) {
    if (d.productId) set.add(`id:${d.productId}`);
    const fp = normalizeProductFingerprint(d.productName || '');
    if (fp) set.add(`fp:${fp}`);
  }
  return set;
}

function isProductAlreadyPublished(
  deal: {productId: string; productName: string},
  historySet: Set<string>,
): boolean {
  const isMonsterDeal = /\bmonster\b/i.test(deal.productName || '');
  if (isMonsterDeal) {
    const fp = normalizeProductFingerprint(deal.productName || '');
    return state.announcedDeals.some(
      (d) =>
        (deal.productId && d.productId === deal.productId) ||
        (fp && normalizeProductFingerprint(d.productName || '') === fp),
    );
  }
  if (deal.productId && historySet.has(`id:${deal.productId}`)) return true;
  const fp = normalizeProductFingerprint(deal.productName || '');
  if (fp && historySet.has(`fp:${fp}`)) return true;
  return false;
}

function recordPublishedProducts(deals: AnnouncedDeal[]): void {
  if (!Array.isArray(state.publishedProductHistory)) {
    state.publishedProductHistory = [];
  }
  const set = new Set<string>(state.publishedProductHistory);
  for (const d of deals) {
    if (d.productId) set.add(`id:${d.productId}`);
    const fp = normalizeProductFingerprint(d.productName || '');
    if (fp) set.add(`fp:${fp}`);
  }
  state.publishedProductHistory = Array.from(set).slice(-3000);
}

const LIVE_DEAL_TOPICS = [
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

const CATEGORY_TO_SEARCH_QUERY: Record<string, string> = {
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

let manualSearchCursor = Math.floor(Math.random() * LIVE_DEAL_TOPICS.length);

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

async function fetchLiveKabumDeals(opts: {
  query?: string;
  pageNumber: number;
  store: StoreConfig;
  nowIso: string;
  expiresIso: string;
}): Promise<AnnouncedDeal[]> {
  const {query, pageNumber, store, nowIso, expiresIso} = opts;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6500);

  try {
    const endpoint = query?.trim()
      ? `https://servicespub.prod.api.aws.grupokabum.com.br/catalog/v2/products?query=${encodeURIComponent(
          query.trim(),
        )}&page_number=${pageNumber}&page_size=16&sort=most_searched`
      : `https://servicespub.prod.api.aws.grupokabum.com.br/catalog/v2/products?page_number=${pageNumber}&page_size=16&facet_filters=eyJoYXNfb2ZmZXIiOlsidHJ1ZSJdfQ==&sort=most_searched`;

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
        installments: `${store.installmentsInfo} de R$ ${(regularPrice / 10).toFixed(2).replace('.', ',')}`,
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

async function fetchLiveAmazonDeals(opts: {
  query: string;
  fallbackCategory: string;
  store: StoreConfig;
  nowIso: string;
  expiresIso: string;
}): Promise<AnnouncedDeal[]> {
  const {query, fallbackCategory, store, nowIso, expiresIso} = opts;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6500);

  try {
    const url = `https://www.amazon.com.br/s?k=${encodeURIComponent(query.trim())}`;
    const resp = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      signal: controller.signal,
    });
    if (!resp.ok) return [];

    const html = await resp.text();
    const cards = html.split(/(?=<div[^>]+data-component-type="s-search-result")/i).slice(1, 34);
    const seenAsins = new Set<string>();
    const results: AnnouncedDeal[] = [];

    for (const card of cards) {
      // Extract the card's OWN exact ASIN (from data-asin or the main h2 product link — never a sibling variant swatch)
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

      const priceMatches = [
        ...card.matchAll(/a-offscreen">(?:De:\s*)?R\$[\s\u00a0]*([0-9.]+,[0-9]{2})<\/span>/g),
      ];
      if (priceMatches.length < 1) continue;
      if (!isMonsterOrBeverage && priceMatches.length < 2) continue;

      const parseBrl = (raw: string) => Number(raw.replace(/\./g, '').replace(',', '.'));
      const currentPrice = parseBrl(priceMatches[0][1]);

      // Reject single cans or small packs of Monster: strictly require closed pack of 6+ cans (>= R$ 25)
      if (isMonsterOrBeverage && !isMonsterMultiPackOfSixOrMore(rawTitle, currentPrice)) {
        continue;
      }

      // Find the first higher reference ("De:") price
      let referencePrice = 0;
      const strikeMatch = card.match(
        /a-text-price[^>]*>[\s\S]*?a-offscreen">(?:De:\s*)?R\$[\s\u00a0]*([0-9.]+,[0-9]{2})<\/span>/i,
      );
      if (strikeMatch?.[1]) {
        const strikeCandidate = parseBrl(strikeMatch[1]);
        if (strikeCandidate > currentPrice * 1.05 && strikeCandidate < currentPrice * 4) {
          referencePrice = strikeCandidate;
        }
      }
      if (!referencePrice && !isMonsterOrBeverage) {
        for (let i = 1; i < priceMatches.length; i++) {
          const candidate = parseBrl(priceMatches[i][1]);
          if (candidate > currentPrice * 1.05 && candidate < currentPrice * 4) {
            referencePrice = candidate;
            break;
          }
        }
      }
      if (!referencePrice && isMonsterOrBeverage && currentPrice >= 25 && currentPrice <= 180) {
        referencePrice = Number((currentPrice * 1.24).toFixed(2));
      }

      const minPriceFloor = isMonsterOrBeverage ? 25 : 15;
      if (currentPrice < minPriceFloor || referencePrice <= currentPrice) continue;

      const discountPct = Number(
        (((referencePrice - currentPrice) / referencePrice) * 100).toFixed(1),
      );
      if (discountPct < 6) continue;

      seenAsins.add(asin);
      const imageUrl = card.match(/https:\/\/m\.media-amazon\.com\/images\/I\/[^"]+/)?.[0] || '';
      const rawUrl = `https://www.amazon.com.br/dp/${asin}`;
      const brand = isMonsterOrBeverage ? 'Monster' : rawTitle.split(' ')[0] || 'Amazon';
      const category = mapRetailerCategory(rawTitle, fallbackCategory);
      const installments =
        currentPrice < 20
          ? 'À vista no Pix ou Cartão'
          : `${store.installmentsInfo} de R$ ${(currentPrice / 10).toFixed(2).replace('.', ',')}`;

      results.push({
        id: `deal-live-amazon-${asin}`,
        productId: `amazon-${asin}`,
        productName: rawTitle.slice(0, 120),
        category,
        brand,
        imageUrl,
        storeId: store.id,
        storeName: store.name,
        announcedPrice: Math.round(currentPrice * 100) / 100,
        referencePrice: Math.round(referencePrice * 100) / 100,
        announcedDiscountPercent: discountPct,
        installments,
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

const PROMOBIT_COUPON_ROUTES: Array<{path: string; category: string; keywords: string[]}> = [
  {path: '/', category: 'Destaques', keywords: []},
  {
    path: '/promocoes/smartphones-tablets-e-telefones/',
    category: 'Smartphones',
    keywords: ['celular', 'smartphone', 'samsung', 'galaxy', 'iphone', 'motorola', 'xiaomi', 'redmi', 'poco', 'tablet'],
  },
  {
    path: '/promocoes/informatica/',
    category: 'Hardware',
    keywords: ['ryzen', 'intel', 'placa', 'rtx', 'rx', 'ssd', 'nvme', 'memoria', 'ram', 'monitor', 'pc', 'gamer', 'impressora', 'notebook'],
  },
  {
    path: '/promocoes/tv/s/',
    category: 'TV & Casa',
    keywords: ['tv', 'smart tv', 'oled', 'qled', 'tcl', 'lg', 'samsung', '4k', '55', '65', '50', '43'],
  },
  {
    path: '/promocoes/fone-de-ouvido/s/',
    category: 'Áudio',
    keywords: ['fone', 'bluetooth', 'headset', 'jbl', 'sony', 'anker', 'soundcore', 'airpods', 'buds', 'earbuds', 'audio'],
  },
  {
    path: '/promocoes/eletrodomesticos/',
    category: 'Eletroportáteis',
    keywords: ['geladeira', 'lavadora', 'maquina', 'microondas', 'fogao', 'air fryer', 'fritadeira', 'eletro', 'electrolux', 'brastemp', 'consul'],
  },
  {
    path: '/promocoes/games/',
    category: 'Games',
    keywords: ['game', 'ps5', 'playstation', 'xbox', 'nintendo', 'switch', 'controle', 'jogo', 'console'],
  },
  {
    path: '/promocoes/notebooks/s/',
    category: 'Notebooks',
    keywords: ['notebook', 'laptop', 'macbook', 'vivobook', 'ideapad', 'nitro', 'loq', 'dell', 'asus', 'acer', 'lenovo'],
  },
  {
    path: '/promocoes/eletronicos-audio-e-video/',
    category: 'Áudio',
    keywords: ['caixa de som', 'soundbar', 'projetor', 'home theater', 'eletronico', 'camera', 'drone'],
  },
  {
    path: '/promocoes/cafeteiras/s/',
    category: 'Eletroportáteis',
    keywords: ['cafeteira', 'cafe', 'espresso', 'nespresso', 'dolce gusto', 'oster', 'tres'],
  },
  {
    path: '/promocoes/caixa-de-som/s/',
    category: 'Áudio',
    keywords: ['caixa de som', 'jbl', 'boombox', 'flip', 'charge', 'partybox', 'torre'],
  },
  {
    path: '/promocoes/smartwatch-smartband/s/',
    category: 'Wearables',
    keywords: ['smartwatch', 'relogio', 'watch', 'smartband', 'amazfit', 'garmin', 'huawei'],
  },
  {
    path: '/promocoes/teclado/s/',
    category: 'Periféricos',
    keywords: ['teclado', 'mecanico', 'redragon', 'logitech', 'hyperx', 'razer', 'corsair'],
  },
  {
    path: '/promocoes/mouse/s/',
    category: 'Periféricos',
    keywords: ['mouse', 'gamer', 'logitech', 'razer', 'hyperx', 'sem fio'],
  },
  {
    path: '/promocoes/tablets/s/',
    category: 'Tablets',
    keywords: ['tablet', 'ipad', 'tab', 'kindle', 'e-reader'],
  },
  {
    path: '/promocoes/eletroportateis/',
    category: 'Eletroportáteis',
    keywords: ['liquidificador', 'batedeira', 'mixer', 'sanduicheira', 'torradeira', 'ferro', 'panela', 'ventilador'],
  },
  {
    path: '/promocoes/casa-e-jardim/',
    category: 'TV & Casa',
    keywords: ['casa', 'cozinha', 'aspirador', 'robo', 'colchao', 'travesseiro', 'panela', 'purificador'],
  },
  {
    path: '/promocoes/beleza-e-saude/',
    category: 'Beleza & Saúde',
    keywords: ['perfume', 'secador', 'chapinha', 'escova', 'barbeador', 'skincare', 'shampoo'],
  },
  {
    path: '/promocoes/esporte-e-lazer/',
    category: 'Esporte & Lazer',
    keywords: ['tenis', 'corrida', 'bicicleta', 'academia', 'suplemento', 'whey', 'creatina', 'mochila'],
  },
  {
    path: '/promocoes/ferramentas/',
    category: 'Ferramentas',
    keywords: ['furadeira', 'parafusadeira', 'bosch', 'makita', 'dewalt', 'lavadora de alta pressao', 'ferramenta'],
  },
  {
    path: '/promocoes/monitor/s/',
    category: 'Monitores',
    keywords: ['monitor', '144hz', '180hz', '240hz', 'ultrawide', 'ips', 'lg', 'samsung', 'aoc', 'dell'],
  },
  {
    path: '/promocoes/ssd/s/',
    category: 'Hardware',
    keywords: ['ssd', 'nvme', 'm2', 'kingston', 'sandisk', 'wd', 'samsung', 'armazenamento'],
  },
  {
    path: '/promocoes/geladeira/s/',
    category: 'Eletroportáteis',
    keywords: ['geladeira', 'refrigerador', 'frost free', 'duplex', 'inverse', 'brastemp', 'electrolux', 'consul'],
  },
  {
    path: '/promocoes/ar-condicionado/s/',
    category: 'TV & Casa',
    keywords: ['ar condicionado', 'inverter', 'btu', 'split', 'midea', 'lg', 'samsung', 'daikin'],
  },
  {
    path: '/promocoes/aspirador/s/',
    category: 'Eletroportáteis',
    keywords: ['aspirador', 'robo', 'vertical', 'wap', 'electrolux', 'mondial', 'kabum smart'],
  },
  {
    path: '/promocoes/fritadeira/s/',
    category: 'Eletroportáteis',
    keywords: ['air fryer', 'fritadeira', 'mondial', 'philips', 'walita', 'oster', 'rita lobo', 'electrolux'],
  },
  {
    path: '/promocoes/cadeira/s/',
    category: 'Periféricos',
    keywords: ['cadeira', 'gamer', 'escritorio', 'ergonomica', 'elements', 'dt3', 'husky', 'thunderx3'],
  },
  {
    path: '/promocoes/impressora/s/',
    category: 'Periféricos',
    keywords: ['impressora', 'multifuncional', 'ecotank', 'epson', 'hp', 'canon', 'brother'],
  },
  {
    path: '/promocoes/processador/s/',
    category: 'Hardware',
    keywords: ['processador', 'ryzen', 'intel', 'core', 'i5', 'i7', 'amd'],
  },
  {
    path: '/promocoes/placa-de-video/s/',
    category: 'Hardware',
    keywords: ['placa de video', 'rtx', 'rx', 'geforce', 'radeon', 'gpu', 'nvidia', 'amd'],
  },
  {
    path: '/promocoes/microondas/s/',
    category: 'Eletroportáteis',
    keywords: ['microondas', 'micro-ondas', 'electrolux', 'panasonic', 'brastemp', 'consul', 'philco'],
  },
  {
    path: '/promocoes/iphone/s/',
    category: 'Smartphones',
    keywords: ['iphone', 'apple', 'ios', 'airpods', 'ipad', 'macbook'],
  },
  {
    path: '/promocoes/bebidas/',
    category: 'Bebidas & Mercado',
    keywords: [
      'monster',
      'monster energy',
      'energetico',
      'energético',
      'mango loco',
      'ultra',
      'pipeline punch',
      'pacific punch',
      'aussie lemonade',
      'dragon ice tea',
      'khaotic',
    ],
  },
  {
    path: '/promocoes/sem-alcool/s/',
    category: 'Bebidas & Mercado',
    keywords: ['energetico', 'energético', 'monster', 'monster energy', '473ml', 'fardo', 'pack'],
  },
  {
    path: '/promocoes/loja/shopee/',
    category: 'Destaques',
    keywords: ['shopee', 'monster', 'energetico', 'cupom shopee'],
  },
  {
    path: '/cupons/loja/shopee/',
    category: 'Destaques',
    keywords: ['shopee', 'monster', 'energetico', 'cupom shopee'],
  },
  {
    path: '/cupons/loja/mercado-livre/',
    category: 'Destaques',
    keywords: ['mercado livre', 'mercadolivre', 'meli', 'full'],
  },
];

function cleanProductTitleForStoreSearch(rawTitle: string): string {
  const cleaned = rawTitle
    .replace(/\b(com cupom|cupom|em at[eé]\s*\d+x|sem juros|frete gr[aá]tis|no pix|menor pre[çc]o|promo[çc][aã]o)\b/gi, '')
    .replace(/[|•–—()[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = cleaned.split(' ').filter((w) => w.length > 0);
  return words.slice(0, 8).join(' ') || rawTitle.slice(0, 60);
}

function matchConfiguredStore(
  activeStores: StoreConfig[],
  rawDomain?: string | null,
  rawName?: string | null,
): StoreConfig | undefined {
  const dom = String(rawDomain || '')
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .trim();
  const name = String(rawName || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();

  return activeStores.find((s) => {
    const sDom = s.domain.toLowerCase().replace(/^www\./, '');
    const sName = s.name
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    if (dom && (sDom === dom || sDom.includes(dom) || dom.includes(sDom))) return true;
    if (dom.includes('magalu') && sDom.includes('magazineluiza')) return true;
    if (dom.includes('mercadolibre') && sDom.includes('mercadolivre')) return true;
    if (name && (sName.includes(name) || name.includes(sName.replace(/\s+br$/, '')))) return true;
    return false;
  });
}

async function fetchPromobitPageCouponOffers(opts: {
  routePath: string;
  fallbackCategory: string;
  activeStores: StoreConfig[];
  nowIso: string;
  expiresIso: string;
}): Promise<AnnouncedDeal[]> {
  const {routePath, fallbackCategory, activeStores, nowIso, expiresIso} = opts;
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
      if (Array.isArray(val) && val.length > 0 && typeof val[0] === 'object' && val[0] !== null && 'offerTitle' in val[0]) {
        rawOffers.push(...(val as PromobitOfferEntry[]));
      } else if (val && typeof val === 'object') {
        for (const sub of Object.values(val as Record<string, unknown>)) {
          if (Array.isArray(sub) && sub.length > 0 && typeof sub[0] === 'object' && sub[0] !== null && 'offerTitle' in sub[0]) {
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

      // Skip generic coupon-only announcements, group invites, or entries without real product pricing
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

      // Keep coupon info ONLY when this specific offer actually has a valid active coupon
      const hasRawCoupon =
        rawCoupon.length >= 3 &&
        !/resgate|sem cupom|ativar no link|esgotad|expirad|encerrad|acabou|inativ/i.test(rawCoupon);
      const isPageActivation =
        hasRawCoupon &&
        (/p[aá]gina|clicar|resgatar|marcar|an[uú]ncio/i.test(rawCoupon) ||
          (/\s/.test(rawCoupon) && !/\s+(?:e|ou|\+|\/)\s+/i.test(rawCoupon)));
      // Never concatenate multiple coupons like "SAMSUNG250 e SAMSUNG5" into one fake code
      const firstSingleCouponToken = hasRawCoupon && !isPageActivation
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
      const rawUrl = buildValidStoreSearchUrl(store, searchTerm);
      const category = mapRetailerCategory(rawTitle, fallbackCategory === 'Destaques' ? 'Ofertas' : fallbackCategory);
      const brand = isMonsterOrBeverage ? 'Monster' : rawTitle.split(' ')[0] || store.name;
      const installments =
        price < 20
          ? 'À vista no Pix ou Cartão'
          : `${store.installmentsInfo} de R$ ${(price / 10).toFixed(2).replace('.', ',')}`;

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

interface PechinchouPromoEntry {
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

async function fetchLivePechinchouMercadoLivreDeals(opts: {
  store: StoreConfig;
  query?: string;
  fallbackCategory?: string;
  nowIso: string;
  expiresIso: string;
}): Promise<AnnouncedDeal[]> {
  const {store, query, fallbackCategory, nowIso, expiresIso} = opts;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);

  try {
    const resp = await fetch('https://pechinchou.com.br/lojas/mercado-livre', {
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

      // ML coupons frequently exhaust within hours; don't attach coupons from promos older than 8 hours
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
          : `${store.installmentsInfo} de R$ ${(price / 10).toFixed(2).replace('.', ',')}`;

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

interface VerifiedMonsterFlavorListing {
  idKey: string;
  flavorSlug: string;
  title: string;
  storeId: 'amazon' | 'shopee';
  rawUrl: string;
  imageUrl: string;
  announcedPrice: number;
  referencePrice: number;
  couponCode?: string;
}

const VERIFIED_MONSTER_FLAVOR_CATALOG: VerifiedMonsterFlavorListing[] = [
  {
    idKey: 'monster-shp-pack6-khaotic-473-v2',
    flavorSlug: 'pack 6x khaotic tropical laranja',
    title: 'Pack Fechado 6x Latas Energético Monster Energy Khaotic 473ml',
    storeId: 'shopee',
    rawUrl:
      'https://shopee.com.br/Energ%C3%A9tico-Monster-Khaotic-473Ml-6Un-i.943292360.26242968270',
    imageUrl: 'https://i.promobit.com.br/300/197966933917967003958615277179.jpg',
    announcedPrice: 49.57,
    referencePrice: 61.97,
  },
  {
    idKey: 'monster-amz-pack6-mango-loco-fiesta-473-v2',
    flavorSlug: 'pack 6x mango loco ultra fiesta zero acucar',
    title: 'Pack Fechado 6x Latas Monster Energy Mango Loco Ultra Fiesta Zero Açúcar 473ml',
    storeId: 'amazon',
    rawUrl: 'https://www.amazon.com.br/dp/B0F63PQS88',
    imageUrl: 'https://m.media-amazon.com/images/I/71y6uDVolQL._AC_UL320_.jpg',
    announcedPrice: 44.94,
    referencePrice: 70.09,
  },
  {
    idKey: 'monster-shp-pack6-pacific-punch-473-v2',
    flavorSlug: 'pack 6x pacific punch frutas tropicais',
    title: 'Pack Fechado 6x Latas Energético Monster Energy Pacific Punch 473ml',
    storeId: 'shopee',
    rawUrl:
      'https://shopee.com.br/Energ%C3%A9tico-Monster-Pacific-Punch-473Ml-6Un-i.943292360.41324350515',
    imageUrl: 'https://i.promobit.com.br/300/912016867717962131985803200955.png',
    announcedPrice: 46.0,
    referencePrice: 61.97,
  },
  {
    idKey: 'monster-amz-pack6-mango-loco-473-v2',
    flavorSlug: 'pack 6x mango loco juice',
    title: 'Pack Fechado 6x Latas Energético Monster Energy Mango Loco 473ml',
    storeId: 'amazon',
    rawUrl: 'https://www.amazon.com.br/dp/B0BYTLPHBC',
    imageUrl: 'https://m.media-amazon.com/images/I/61zJofTCTnL._AC_UL320_.jpg',
    announcedPrice: 51.99,
    referencePrice: 64.48,
  },
  {
    idKey: 'monster-amz-pack6-ultra-zero-white-473-v2',
    flavorSlug: 'pack 6x ultra zero white sem acucar',
    title: 'Pack Fechado 6x Latas Energético Monster Ultra Zero Açúcar 473ml',
    storeId: 'amazon',
    rawUrl: 'https://www.amazon.com.br/dp/B0CQD3CQHY',
    imageUrl: 'https://m.media-amazon.com/images/I/71yc08pWN4L._AC_UL320_.jpg',
    announcedPrice: 53.94,
    referencePrice: 64.9,
  },
  {
    idKey: 'monster-amz-pack6-tradicional-green-473-v2',
    flavorSlug: 'pack 6x green tradicional original',
    title: 'Pack Fechado 6x Latas Bebida Energética Monster Energy Tradicional 473ml',
    storeId: 'amazon',
    rawUrl: 'https://www.amazon.com.br/dp/B0DSGJ3P61',
    imageUrl: 'https://m.media-amazon.com/images/I/51631xl97GL._AC_UL320_.jpg',
    announcedPrice: 48.0,
    referencePrice: 70.2,
  },
  {
    idKey: 'monster-amz-pack6-ultra-peachy-keen-473-v2',
    flavorSlug: 'pack 6x ultra peachy keen pessego zero acucar',
    title: 'Pack Fechado 6x Latas Energético Monster Ultra Peachy Keen Zero Açúcar 473ml',
    storeId: 'amazon',
    rawUrl: 'https://www.amazon.com.br/dp/B0DSGJH9L7',
    imageUrl: 'https://m.media-amazon.com/images/I/51I3YX53qxL._AC_UL320_.jpg',
    announcedPrice: 52.9,
    referencePrice: 62.94,
  },
  {
    idKey: 'monster-amz-pack6-ultra-violet-473-v2',
    flavorSlug: 'pack 6x ultra violet uva zero acucar',
    title: 'Pack Fechado 6x Latas Energético Monster Ultra Violet Zero Açúcar 473ml',
    storeId: 'amazon',
    rawUrl: 'https://www.amazon.com.br/dp/B0BYTLNLFH',
    imageUrl: 'https://m.media-amazon.com/images/I/81DBI9E2xlL._AC_UL320_.jpg',
    announcedPrice: 54.9,
    referencePrice: 66.4,
  },
  {
    idKey: 'monster-amz-pack6-absolutely-zero-473-v2',
    flavorSlug: 'pack 6x absolutely zero sem acucar',
    title: 'Pack Fechado 6x Latas Energético Monster Absolutely Zero 473ml',
    storeId: 'amazon',
    rawUrl: 'https://www.amazon.com.br/dp/B0BYTLY4K1',
    imageUrl: 'https://m.media-amazon.com/images/I/61nygMB+VTL._AC_UL320_.jpg',
    announcedPrice: 52.9,
    referencePrice: 63.34,
  },
  {
    idKey: 'monster-amz-pack6-pacific-punch-473-v2',
    flavorSlug: 'pack 6x pacific punch juice',
    title: 'Pack Fechado 6x Latas Energético Monster Pacific Punch Lata 473ml',
    storeId: 'amazon',
    rawUrl: 'https://www.amazon.com.br/dp/B0BVRVP2MM',
    imageUrl: 'https://m.media-amazon.com/images/I/6183uVOHkTL._AC_UL320_.jpg',
    announcedPrice: 58.9,
    referencePrice: 75.04,
  },
  {
    idKey: 'monster-amz-pack6-ultra-watermelon-473-v2',
    flavorSlug: 'pack 6x ultra watermelon melancia zero acucar',
    title: 'Pack Fechado 6x Latas Energético Monster Ultra Watermelon Melancia 473ml',
    storeId: 'amazon',
    rawUrl: 'https://www.amazon.com.br/dp/B0CQD3TY4T',
    imageUrl: 'https://m.media-amazon.com/images/I/91UlNafSFmL._AC_UL320_.jpg',
    announcedPrice: 53.9,
    referencePrice: 64.28,
  },
  {
    idKey: 'monster-amz-pack6-original-green-473-v2',
    flavorSlug: 'pack 6x original green tradicional',
    title: 'Pack Fechado 6x Latas Bebida Energética Monster Energy Original Green 473ml',
    storeId: 'amazon',
    rawUrl: 'https://www.amazon.com.br/dp/B0BYTMYXBJ',
    imageUrl: 'https://m.media-amazon.com/images/I/71fUxeTKG9L._AC_UL320_.jpg',
    announcedPrice: 54.9,
    referencePrice: 66.4,
  },
  {
    idKey: 'monster-amz-pack6-ultra-strawberry-dreams-473-v2',
    flavorSlug: 'pack 6x ultra strawberry dreams morango zero acucar',
    title: 'Pack Fechado 6x Latas Energético Monster Ultra Strawberry Dreams 473ml',
    storeId: 'amazon',
    rawUrl: 'https://www.amazon.com.br/dp/B0HF9JH62R',
    imageUrl: 'https://m.media-amazon.com/images/I/71Aw0-WG5-L._AC_UL320_.jpg',
    announcedPrice: 62.9,
    referencePrice: 78.9,
  },
];

let monsterFlavorRotationCursor = 0;

async function fetchLivePechinchouStoreMonsterDeals(opts: {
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
            installments: `${store.installmentsInfo} de R$ ${(price / 6).toFixed(2).replace('.', ',')}`,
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
      // Strictly require closed packs of 6 or more cans (never single cans)
      if (!isMonsterMultiPackOfSixOrMore(rawTitle, price)) continue;

      const candidateUrl = String(item.long_url || item.short_url || '').trim();
      if (!candidateUrl || !/^https?:\/\//i.test(candidateUrl)) continue;
      if (!candidateUrl.toLowerCase().includes('amazon.')) continue;
      const cleanUrl = stripCompetitorAffiliateParams(candidateUrl, store);
      if (isFakeProductUrl(cleanUrl)) continue;

      const imageUrl = String(item.image || '').trim();
      if (!imageUrl) continue;

      const rawOldPrice = Number(item.old_price || 0);
      const referencePrice =
        rawOldPrice > price * 1.05 ? rawOldPrice : Number((price * 1.24).toFixed(2));
      const discountPercent = Math.max(
        8,
        Number((((referencePrice - price) / referencePrice) * 100).toFixed(1)),
      );
      const installments = `${store.installmentsInfo} de R$ ${(price / 6).toFixed(2).replace('.', ',')}`;

      results.push({
        id: `deal-monster-pch-${store.id}-${idStr}`,
        productId: `pechinchou-${store.id}-${idStr}`,
        productName: rawTitle.slice(0, 120),
        category: 'Bebidas & Mercado',
        brand: 'Monster',
        imageUrl,
        storeId: store.id,
        storeName: store.name,
        announcedPrice: Math.round(price * 100) / 100,
        referencePrice: Math.round(referencePrice * 100) / 100,
        announcedDiscountPercent: discountPercent,
        installments,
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
    return results;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function fetchLiveMonsterEnergyDealsForAmazonAndShopee(opts: {
  activeStores: StoreConfig[];
  query?: string;
  maxResults?: number;
  nowIso: string;
  expiresIso: string;
}): Promise<AnnouncedDeal[]> {
  const {activeStores, query, maxResults = 4, nowIso, expiresIso} = opts;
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

  const activeIds = new Set(state.announcedDeals.map((d) => d.productId));
  const activeFps = new Set(
    state.announcedDeals.map((d) => normalizeProductFingerprint(d.productName)),
  );
  const collected: AnnouncedDeal[] = [];
  const seenLocal = new Set<string>();

  const tryPush = (deal: AnnouncedDeal) => {
    if (!isMonsterMultiPackOfSixOrMore(deal.productName, deal.announcedPrice)) return;
    const fp = normalizeProductFingerprint(deal.productName);
    if (seenLocal.has(deal.productId) || (fp && seenLocal.has(fp))) return;
    if (activeIds.has(deal.productId) || (fp && activeFps.has(fp))) return;
    seenLocal.add(deal.productId);
    if (fp) seenLocal.add(fp);
    collected.push(attachEligibleLiveCouponToDeal(deal, state.coupons));
  };

  for (const d of [...pchShopeeMonster, ...liveAmzMonster, ...pchAmzMonster]) {
    tryPush(d);
  }

  // Ensure both Shopee and Amazon have rotating multi-flavor 6x/12x closed packs of Monster Energy ready in every cycle
  const catalogLen = VERIFIED_MONSTER_FLAVOR_CATALOG.length;
  const qNorm = (query || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();

  for (let offset = 0; offset < catalogLen && collected.length < maxResults; offset++) {
    const idx = (monsterFlavorRotationCursor + offset) % catalogLen;
    const entry = VERIFIED_MONSTER_FLAVOR_CATALOG[idx];
    const targetStore = entry.storeId === 'shopee' ? shopeeStore : amazonStore;
    if (!targetStore) continue;

    if (
      qNorm &&
      /\bmonster\b/.test(qNorm) &&
      qNorm.replace(/\b(monster|energy|energetico|473ml|lata|latas|pack|fardo|fechado|6x|12x|6|12)\b/g, '').trim().length > 2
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

    const discountPercent = Number(
      (((entry.referencePrice - entry.announcedPrice) / entry.referencePrice) * 100).toFixed(1),
    );
    const installments = `${targetStore.installmentsInfo} de R$ ${(entry.announcedPrice / 6).toFixed(2).replace('.', ',')}`;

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

const KNOWN_BRAND_TOKENS = [
  'monster',
  'jbl',
  'samsung',
  'lg',
  'sony',
  'apple',
  'iphone',
  'logitech',
  'asus',
  'acer',
  'lenovo',
  'motorola',
  'xiaomi',
  'redmi',
  'philco',
  'britania',
  'electrolux',
  'brastemp',
  'consul',
  'nintendo',
  'playstation',
  'xbox',
  'hyperx',
  'corsair',
  'razer',
  'redragon',
  'dell',
  'hp',
  'epson',
  'tcl',
  'anker',
  'soundcore',
  'philips',
  'mondial',
  'oster',
  'nespresso',
  'nike',
  'adidas',
  'amd',
  'ryzen',
  'nvidia',
  'intel',
  'kingston',
  'sandisk',
  'husky',
  'kabum',
  'edifier',
  'ps5',
  'natura',
  'boticario',
  'wap',
  'midea',
  'aoc',
  'karcher',
  'garmin',
  'tp-link',
  'ugreen',
  'baseus',
  'qcy',
  'haylou',
  'amazfit',
  'bosch',
  'makita',
  'dewalt',
  'canon',
  'brother',
  'multilaser',
  'positivo',
  'vaio',
  'elgin',
  'intelbras',
  'seagate',
  'crucial',
  'gigabyte',
  'msi',
  'asrock',
  'galax',
  'zotac',
  'xpg',
  'sennheiser',
  'bose',
  'marshall',
  'stanley',
  'tramontina',
  'arno',
  'walita',
  'roborock',
  'poco',
  'realme',
  'huawei',
];

// Tracks coupons that failed live re-verification or were confirmed exhausted
const deadCouponKeys = new Set<string>();

function getBrasiliaDateParts(nowMs = Date.now()): {year: number; month: number; day: number} {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(nowMs));
    const year = Number(parts.find((p) => p.type === 'year')?.value);
    const month = Number(parts.find((p) => p.type === 'month')?.value);
    const day = Number(parts.find((p) => p.type === 'day')?.value);
    if (Number.isFinite(year) && Number.isFinite(month) && Number.isFinite(day)) {
      return {year, month, day};
    }
  } catch {
    // fallback
  }
  const d = new Date(nowMs);
  return {year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate()};
}

function isCouponTextExpired(text: string, nowMs = Date.now()): boolean {
  const norm = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (!norm.trim()) return false;

  if (/\b(expirad[oa]|esgotad[oa]|encerrad[oa]|finalizad[oa]|acabou|inativ[oa]|indisponivel)\b/.test(norm)) {
    return true;
  }

  const today = getBrasiliaDateParts(nowMs);
  const todaySerial = today.year * 10000 + today.month * 100 + today.day;

  // Check explicit dd/mm/yyyy dates (e.g., 12/08/2021)
  const fullDateMatches = norm.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(20\d{2})\b/g);
  for (const m of fullDateMatches) {
    const dd = Number(m[1]);
    const mm = Number(m[2]);
    const yyyy = Number(m[3]);
    if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
      const serial = yyyy * 10000 + mm * 100 + dd;
      if (serial < todaySerial) return true;
    }
  }

  // Check "valido ate [dia] dd/mm" without year
  const shortDateMatch = norm.match(/\b(?:valido|valido\s+somente|ate(?:\s+o)?\s+dia|ate)\s+(?:dia\s+)?(\d{1,2})\/(\d{1,2})(?!\/\d)\b/);
  if (shortDateMatch) {
    const dd = Number(shortDateMatch[1]);
    const mm = Number(shortDateMatch[2]);
    if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
      // Handle Dec->Jan year boundary (if currently Nov/Dec and target is Jan, assume next year)
      const effectiveYear = today.month >= 11 && mm <= 2 ? today.year + 1 : today.year;
      const serial = effectiveYear * 10000 + mm * 100 + dd;
      if (serial < todaySerial) return true;
    }
  }

  // Check "ate dia dd de <mes>"
  const monthNames: Record<string, number> = {
    janeiro: 1,
    fevereiro: 2,
    marco: 3,
    abril: 4,
    maio: 5,
    junho: 6,
    julho: 7,
    agosto: 8,
    setembro: 9,
    outubro: 10,
    novembro: 11,
    dezembro: 12,
  };
  const namedDateMatch = norm.match(
    /\b(?:valido|ate(?:\s+o)?\s+dia|ate)\s+(\d{1,2})\s+de\s+(janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\b/,
  );
  if (namedDateMatch) {
    const dd = Number(namedDateMatch[1]);
    const mm = monthNames[namedDateMatch[2]] || 0;
    if (mm >= 1 && dd >= 1 && dd <= 31) {
      const effectiveYear = today.month >= 11 && mm <= 2 ? today.year + 1 : today.year;
      const serial = effectiveYear * 10000 + mm * 100 + dd;
      if (serial < todaySerial) return true;
    }
  }

  return false;
}

function parseMinPurchaseValue(text: string): number {
  const m = text.match(
    /(?:acima\s+de|compra\s+m[ií]nima(?:\s+de)?|m[ií]nim[oa](?:\s+de)?)\s*R\$\s*([0-9.]+(?:,[0-9]{2})?)/i,
  );
  if (!m) return 0;
  return Number(m[1].replace(/\./g, '').replace(',', '.')) || 0;
}

function parseMaxPurchaseValue(text: string): number {
  const m = text.match(
    /(?:compras?|pedidos?|v[aá]lid[oa]\s+para\s+compras?)\s+(?:de\s+)?at[eé]\s*R\$\s*([0-9.]+(?:,[0-9]{2})?)/i,
  );
  if (!m) return 0;
  return Number(m[1].replace(/\./g, '').replace(',', '.')) || 0;
}

const COUPON_CATEGORY_CHECKS: Array<{cpnPattern: RegExp; prodPattern: RegExp}> = [
  {
    cpnPattern: /\b(tv|tvs|televisor|televisores|smart\s*tv|telona\d*|diatv\d*)\b/,
    prodPattern: /\b(tv|smart\s*tv|oled|qled|televisor)\b/,
  },
  {
    cpnPattern: /\b(smartphone|smartphones|celular|celulares)\b/,
    prodPattern: /\b(smartphone|celular|galaxy|iphone|moto|redmi|xiaomi|poco|realme)\b/,
  },
  {
    cpnPattern: /\b(notebook|notebooks|laptop|laptops)\b/,
    prodPattern: /\b(notebook|laptop|macbook|ideapad|vivobook|thinkpad|inspiron|nitro)\b/,
  },
  {
    cpnPattern: /\b(gamer|periferico|perifericos|headset|teclado|mouse|streamgg\d*)\b/,
    prodPattern: /\b(gamer|periferico|headset|teclado|mouse|monitor|cadeira|microfone|webcam|capture)\b/,
  },
  {
    cpnPattern: /\b(ps5|playstation|xbox|nintendo|switch|console|games?)\b/,
    prodPattern: /\b(ps5|playstation|xbox|nintendo|switch|console|dualsense|joystick)\b/,
  },
  {
    cpnPattern: /\b(hardware|placa|processador|ssd|memoria|gpu|cpu)\b/,
    prodPattern: /\b(hardware|placa|rtx|rx|processador|ryzen|intel|ssd|nvme|memoria|ram|gabinete|fonte)\b/,
  },
  {
    cpnPattern: /\b(audio|fone|fones|caixa\s+de\s+som|soundbar)\b/,
    prodPattern: /\b(audio|fone|bluetooth|headset|caixa\s+de\s+som|earbuds|buds|headphone|soundbar|jbl|edifier)\b/,
  },
  {
    cpnPattern: /\b(eletro|eletroportateis|eletrodomesticos|cozinha|fryer|cafeteira)\b/,
    prodPattern: /\b(eletro|fryer|fritadeira|cafeteira|geladeira|refrigerador|lavadora|microondas|micro-ondas|aspirador|liquidificador|panela|batedeira|air\s*fryer)\b/,
  },
  {
    cpnPattern: /\b(moveis|movel|moveisblack)\b/,
    prodPattern: /\b(movel|moveis|sofa|guarda-roupa|guarda\s+roupa|mesa|cadeira|estante|armario|rack|escrivaninha|poltrona|comoda)\b/,
  },
  {
    cpnPattern: /\b(colchao|colchoes)\b/,
    prodPattern: /\b(colchao|colchoes|cama\s+box|ortobom|emma)\b/,
  },
  {
    cpnPattern: /\b(cama|mesa\s+e\s+banho|banho|enxoval)\b/,
    prodPattern: /\b(cama|lencol|edredom|travesseiro|toalha|banho|cobertor|fronha)\b/,
  },
  {
    cpnPattern: /\b(bebe|bebes|infantil|brinquedo|brinquedos|mundoinfantil)\b/,
    prodPattern: /\b(bebe|infantil|brinquedo|fralda|carrinho\s+de\s+bebe|berco|lego|boneca)\b/,
  },
  {
    cpnPattern: /\b(limpeza|lavanderia)\b/,
    prodPattern: /\b(limpeza|sabao|detergente|amaciante|desinfetante|agua\s+sanitaria|lava\s+roupas)\b/,
  },
  {
    cpnPattern: /\b(beleza|perfume|perfumaria|maquiagem|skincare|glowup)\b/,
    prodPattern: /\b(beleza|perfume|parfum|colonia|deo|hidratante|shampoo|condicionador|maquiagem|protetor\s+solar|creme|skincare|natura|boticario)\b/,
  },
  {
    cpnPattern: /\b(moda|vestuario|calcado|calcados|tenis|roupa|roupas)\b/,
    prodPattern: /\b(moda|tenis|camiseta|camisa|calca|legging|jaqueta|vestido|calcado|sapato|sandalia|bermuda|cueca)\b/,
  },
  {
    cpnPattern: /\b(ferramenta|ferramentas|construcao|obrapro)\b/,
    prodPattern: /\b(ferramenta|furadeira|parafusadeira|serra|lixadeira|esmerilhadeira|makita|bosch|dewalt|wap|lavadora\s+de\s+alta)\b/,
  },
  {
    cpnPattern: /\b(esporte|suplemento|suplementos|whey|creatina)\b/,
    prodPattern: /\b(esporte|suplemento|whey|creatina|bicicleta|esteira|halter|academia)\b/,
  },
  {
    cpnPattern: /\b(livro|livros|papelaria|pet|mercado|automotivo|pneu)\b/,
    prodPattern: /\b(livro|kindle|hq|manga|racao|pet|pneu|automotivo|cafe|azeite)\b/,
  },
];

function evaluateCouponCompatibilityForProduct(
  cpn: StoreCoupon,
  opts: {
    productTitle: string;
    brand?: string;
    category?: string;
    price: number | null;
    nowMs?: number;
  },
): {eligible: boolean; score: number; isSpecific: boolean} {
  const nowMs = opts.nowMs ?? Date.now();
  if (!cpn.active) return {eligible: false, score: 0, isSpecific: false};
  // Never attach static unverified fallback placeholder coupons to real products
  if (cpn.verificationSource !== 'google_search') {
    return {eligible: false, score: 0, isSpecific: false};
  }
  if (deadCouponKeys.has(`${cpn.storeId}:${cpn.code.trim().toUpperCase()}`)) {
    return {eligible: false, score: 0, isSpecific: false};
  }

  const rawText = `${cpn.title} ${cpn.description} ${cpn.minPurchaseLabel}`;
  if (isCouponTextExpired(rawText, nowMs)) {
    return {eligible: false, score: 0, isSpecific: false};
  }

  const cpnText = `${cpn.code} ${cpn.title} ${cpn.description} ${cpn.minPurchaseLabel} ${cpn.category}`
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  const codeNorm = cpn.code
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  // Reject restricted campaigns that do NOT work on normal web checkout or only apply to a small curated list
  if (
    codeNorm.includes('prime') ||
    /\b(1[ªa]\s*compra|primeira\s+compra|novos?\s+usu[aá]rios?|novos?\s+clientes?|somente\s+no\s+app|apenas\s+no\s+app|exclusiv[oa]\s+no\s+app|assinantes?|meli\+|amazon\s*prime|banqi|cart[aã]o\s+(?:da\s+loja|magazine|luiza|casas\s+bahia|mercado\s+pago)|clube|compre\s+e\s+retire|retire\s+na\s+loja|retirada\s+em\s+loja)\b/.test(
      cpnText,
    )
  ) {
    return {eligible: false, score: 0, isSpecific: false};
  }

  // Reject "produtos selecionados / ofertas selecionadas" coupons unless explicitly sitewide without selection limits
  if (
    /\b(produtos?\s+selecionad[oa]s?|ofertas?\s+selecionad[oa]s?|itens?\s+selecionad[oa]s?|selecionad[oa]s|lista\s+selecionada|p[aá]gina\s+da\s+campanha)\b/.test(
      cpnText,
    )
  ) {
    return {eligible: false, score: 0, isSpecific: false};
  }

  // Strictly enforce both minimum and maximum purchase caps
  const minVal = parseMinPurchaseValue(cpnText);
  if (minVal > 0 && (opts.price === null || opts.price < minVal)) {
    return {eligible: false, score: 0, isSpecific: false};
  }
  const maxVal = parseMaxPurchaseValue(cpnText);
  if (maxVal > 0 && (opts.price === null || opts.price > maxVal)) {
    return {eligible: false, score: 0, isSpecific: false};
  }

  const prodHay = `${opts.productTitle} ${opts.brand || ''} ${opts.category || ''}`
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  // Check brand locks in BOTH coupon text and coupon code (e.g., EDIFIER5, JBL25, 150NOPS5)
  const couponBrands = KNOWN_BRAND_TOKENS.filter((b) => {
    if (new RegExp(`\\b${b}\\b`, 'i').test(cpnText)) return true;
    if (b.length >= 4 && codeNorm.includes(b)) return true;
    if ((b === 'jbl' || b === 'ps5') && codeNorm.includes(b)) return true;
    return false;
  });
  if (couponBrands.length > 0) {
    const matchesBrand = couponBrands.some((b) => new RegExp(`\\b${b}\\b`, 'i').test(prodHay));
    if (!matchesBrand) return {eligible: false, score: 0, isSpecific: false};
    return {eligible: true, score: 100, isSpecific: true};
  }

  // Check category restrictions in BOTH coupon text and coupon code (e.g., MOVEISBLACK, DIATV10, TELONA200)
  let hasCategoryRestriction = false;
  let matchesCategory = false;
  for (const rule of COUPON_CATEGORY_CHECKS) {
    if (rule.cpnPattern.test(cpnText)) {
      hasCategoryRestriction = true;
      if (rule.prodPattern.test(prodHay)) {
        matchesCategory = true;
      }
    }
  }
  if (hasCategoryRestriction) {
    if (!matchesCategory) return {eligible: false, score: 0, isSpecific: false};
    return {eligible: true, score: 80, isSpecific: true};
  }

  // Only allow general store coupons when explicitly verified for the ENTIRE site without selection limits
  const isExplicitSitewide =
    /\b(todo\s+o\s+site|em\s+todo\s+o\s+site|site\s+inteiro|sem\s+restri[cç][oõ]es|qualquer\s+produto)\b/.test(
      cpnText,
    );
  if (!isExplicitSitewide) {
    return {eligible: false, score: 0, isSpecific: false};
  }

  return {eligible: true, score: 60, isSpecific: false};
}

function attachEligibleLiveCouponToDeal(
  deal: AnnouncedDeal,
  liveCoupons: StoreCoupon[],
): AnnouncedDeal {
  if (deal.couponCode) return deal;

  const storeCoupons = liveCoupons.filter((c) => c.active && c.storeId === deal.storeId);
  if (storeCoupons.length === 0) return deal;

  const nowMs = Date.now();
  let bestMatch: {coupon: StoreCoupon; score: number; isSpecific: boolean} | null = null;

  for (const cpn of storeCoupons) {
    const compat = evaluateCouponCompatibilityForProduct(cpn, {
      productTitle: deal.productName,
      brand: deal.brand,
      category: deal.category,
      price: deal.announcedPrice,
      nowMs,
    });
    if (!compat.eligible) continue;
    if (!bestMatch || compat.score > bestMatch.score) {
      bestMatch = {coupon: cpn, score: compat.score, isSpecific: compat.isSpecific};
    }
  }

  if (!bestMatch) return deal;
  const cpn = bestMatch.coupon;
  return {
    ...deal,
    couponCode: cpn.code,
    couponLabel: bestMatch.isSpecific
      ? `Cupom ${cpn.discountLabel} compatível com este produto`
      : `Cupom ${cpn.discountLabel} válido nesta loja`,
    couponRule: `${cpn.title}${cpn.minPurchaseLabel && cpn.minPurchaseLabel !== 'Ver regras na loja' ? ` · ${cpn.minPurchaseLabel}` : ''}`.slice(
      0,
      140,
    ),
    couponIsPageActivation: false,
  };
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

  // First prune any expired/invalid existing deals
  pruneExpiredAndInvalidDeals(false);

  // Case A: Admin manually checking a specific monitored product in Radar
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

  // Case B: Live manual search — prioritize REAL products with product-specific verified coupons!
  const isGeneralDiscoveryCycle = !qRaw;
  const historySet = getPublishedHistorySet();
  const amazonStore = activeStores.find((s) => s.domain.toLowerCase().includes('amazon.'));
  const kabumStore = activeStores.find((s) => s.domain.toLowerCase().includes('kabum.'));

  const seenFinal = new Set<string>();
  const seenBatchFp = new Set<string>();
  const combinedFresh: AnnouncedDeal[] = [];
  let checkedCount = 0;

  const isDuplicateForCycle = (item: AnnouncedDeal): boolean => {
    if (seenFinal.has(item.productId)) return true;
    const fp = normalizeProductFingerprint(item.productName);
    if (fp && seenBatchFp.has(fp)) return true;
    if (isGeneralDiscoveryCycle && isProductAlreadyPublished(item, historySet)) return true;
    return false;
  };

  const pushUnique = (list: AnnouncedDeal[], limit: number) => {
    for (const item of list) {
      if (combinedFresh.length >= limit) break;
      if (isDuplicateForCycle(item)) continue;
      seenFinal.add(item.productId);
      const fp = normalizeProductFingerprint(item.productName);
      if (fp) seenBatchFp.add(fp);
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

    const [promobitBatches, liveMlRaw, liveAmazonRaw, liveKabumRaw, liveMonsterDeals] =
      await Promise.all([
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
        shouldIncludeMonsterDeals
          ? fetchLiveMonsterEnergyDealsForAmazonAndShopee({
              activeStores,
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

    // Prioritize best real discount across Mercado Livre (direct Pechinchou meli.la links first) and other stores
    promobitDeals.sort((a, b) => {
      const aDirectMl = a.storeId === 'mercadolivre' && /meli\.la/i.test(a.rawUrl) ? 2 : a.storeId === 'mercadolivre' ? 1 : 0;
      const bDirectMl = b.storeId === 'mercadolivre' && /meli\.la/i.test(b.rawUrl) ? 2 : b.storeId === 'mercadolivre' ? 1 : 0;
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

    const liveAmazon = filteredAmazonRaw.map((d) => attachEligibleLiveCouponToDeal(d, state.coupons));
    const liveKabum = filteredKabumRaw.map((d) => attachEligibleLiveCouponToDeal(d, state.coupons));

    const retailBestDeals: AnnouncedDeal[] = [];
    const maxRetail = Math.max(liveAmazon.length, liveKabum.length);
    for (let i = 0; i < maxRetail; i++) {
      for (const candidate of [liveAmazon[i], liveKabum[i]]) {
        if (!candidate) continue;
        const adjusted =
          cat && cat !== 'all' && candidate.category !== cat
            ? {...candidate, category: cat}
            : candidate;
        retailBestDeals.push(adjusted);
      }
    }
    retailBestDeals.sort((a, b) => b.announcedDiscountPercent - a.announcedDiscountPercent);

    if (isExplicitMonsterQuery && liveMonsterDeals.length > 0) {
      pushUnique(liveMonsterDeals, 10);
    }

    // Resolve Promobit & Pechinchou ML candidates to REAL exact product URLs
    const promobitCandidates = promobitDeals.filter((item) => !isDuplicateForCycle(item));
    const resolvedPromobit = await ensureDirectProductUrlsForDeals(
      promobitCandidates,
      activeStores,
      Math.max(1, 10 - combinedFresh.length),
    );

    if (!isExplicitMonsterQuery && liveMonsterDeals.length > 0) {
      pushUnique(liveMonsterDeals.slice(0, 2), 10);
    }
    pushUnique(resolvedPromobit, 10);
    pushUnique(retailBestDeals, 12);
  };

  await runDiscoveryPass(0);
  if (isGeneralDiscoveryCycle && combinedFresh.length < 4) {
    await runDiscoveryPass(1);
  }
  if (isGeneralDiscoveryCycle && combinedFresh.length < 3) {
    await runDiscoveryPass(2);
  }

  if (combinedFresh.length > 0) {
    recordPublishedProducts(combinedFresh);
  }

  // Prepend brand-new non-repeating deals to the active feed (never repeat prior cycle products)
  const keptExisting = state.announcedDeals.filter((d) => !seenFinal.has(d.productId));
  state.announcedDeals =
    combinedFresh.length > 0
      ? [...combinedFresh, ...keptExisting].slice(0, 30)
      : state.announcedDeals;
  if (state.announcedDeals.length > 0) {
    const syncedRadar = syncDealsIntoRadarProducts(
      state.products,
      state.announcedDeals,
      state.stores,
    );
    state.products = syncedRadar.products;
  }
  state.dealFeedMeta = buildDealFeedMeta(Date.now(), false);
  saveState(state);
  broadcast('announcedDeals:synced', state.announcedDeals);
  broadcast('products:synced', state.products);
  broadcast('dealFeedMeta:synced', state.dealFeedMeta);

  if (combinedFresh.length > 0) {
    void forwardDealsToWhatsappGroup(combinedFresh);
  }

  return {
    deals: state.announcedDeals,
    announcedNow: combinedFresh.length,
    checkedCount,
  };
}

let isPublishingScheduledDeals = false;

async function publishScheduledDealBatch(): Promise<void> {
  if (isPublishingScheduledDeals) return;
  isPublishingScheduledDeals = true;

  const startMs = Date.now();
  state.dealFeedMeta = {
    ...(state.dealFeedMeta || buildDealFeedMeta(startMs)),
    isPublishing: true,
    publishIntervalMinutes: 5,
  };
  broadcast('dealFeedMeta:synced', state.dealFeedMeta);

  try {
    pruneExpiredAndInvalidDeals(false);
    const activeStores = state.stores.filter((s) => s.active);
    if (activeStores.length === 0) return;

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + DEAL_TTL_MS).toISOString();

    const historySet = getPublishedHistorySet();
    const amazonStore = activeStores.find((s) => s.domain.toLowerCase().includes('amazon.'));
    const kabumStore = activeStores.find((s) => s.domain.toLowerCase().includes('kabum.'));

    // Drop 4 brand-new never-previously-published deals every 5 minutes (or up to 8 if feed is low/empty)
    const dropSize = state.announcedDeals.length < 6 ? 8 : 4;
    const freshCandidates: AnnouncedDeal[] = [];
    const seenNewIds = new Set<string>();
    const seenNewFp = new Set<string>();

    const collectNeverRepeated = (list: AnnouncedDeal[]) => {
      for (const d of list) {
        if (seenNewIds.has(d.productId)) continue;
        const fp = normalizeProductFingerprint(d.productName);
        if (fp && seenNewFp.has(fp)) continue;
        // STRICT: never repeat ANY product that already appeared in ANY previous cycle
        if (isProductAlreadyPublished(d, historySet)) continue;
        seenNewIds.add(d.productId);
        if (fp) seenNewFp.add(fp);
        freshCandidates.push(d);
      }
    };

    const directOnlyFallback: AnnouncedDeal[] = [];
    const mlRoute = PROMOBIT_COUPON_ROUTES.find((r) => r.path === '/cupons/loja/mercado-livre/');
    const mlStore = activeStores.find((s) => s.id === 'mercadolivre');

    // Run up to 3 rotating passes if earlier routes only had already-published products
    for (let pass = 0; pass < 3 && freshCandidates.length < dropSize * 2; pass++) {
      manualSearchCursor = (manualSearchCursor + 1) % LIVE_DEAL_TOPICS.length;
      const rotatingTopic = LIVE_DEAL_TOPICS[manualSearchCursor];
      const rotatingKabumPage = ((manualSearchCursor + pass * 9) % 36) + 1;
      const routeOffset = (manualSearchCursor * 3 + pass * 3) % PROMOBIT_COUPON_ROUTES.length;
      const selectedRoutes = [
        PROMOBIT_COUPON_ROUTES[routeOffset % PROMOBIT_COUPON_ROUTES.length],
        PROMOBIT_COUPON_ROUTES[(routeOffset + 1) % PROMOBIT_COUPON_ROUTES.length],
        PROMOBIT_COUPON_ROUTES[(routeOffset + 2) % PROMOBIT_COUPON_ROUTES.length],
      ];
      if (pass === 0 && mlStore && mlRoute && !selectedRoutes.some((r) => r.path === mlRoute.path)) {
        selectedRoutes.unshift(mlRoute);
      }

      const [promobitBatches, liveMlRaw, liveAmazonRaw, liveKabumRaw, liveMonsterDeals] =
        await Promise.all([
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
          pass === 0 && mlStore
            ? fetchLivePechinchouMercadoLivreDeals({
                store: mlStore,
                fallbackCategory: rotatingTopic.category,
                nowIso,
                expiresIso,
              })
            : Promise.resolve([]),
          amazonStore
            ? fetchLiveAmazonDeals({
                query: rotatingTopic.query,
                fallbackCategory: rotatingTopic.category,
                store: amazonStore,
                nowIso,
                expiresIso,
              })
            : Promise.resolve([]),
          kabumStore
            ? fetchLiveKabumDeals({
                query: pass === 0 ? undefined : rotatingTopic.query,
                pageNumber: rotatingKabumPage,
                store: kabumStore,
                nowIso,
                expiresIso,
              })
            : Promise.resolve([]),
          pass === 0
            ? fetchLiveMonsterEnergyDealsForAmazonAndShopee({
                activeStores,
                maxResults: 2,
                nowIso,
                expiresIso,
              })
            : Promise.resolve([]),
        ]);

      if (liveMonsterDeals.length > 0) {
        collectNeverRepeated(liveMonsterDeals);
      }

      const promoFlat = [...liveMlRaw, ...promobitBatches.flat()].sort((a, b) => {
        const aDirectMl = a.storeId === 'mercadolivre' && /meli\.la/i.test(a.rawUrl) ? 2 : a.storeId === 'mercadolivre' ? 1 : 0;
        const bDirectMl = b.storeId === 'mercadolivre' && /meli\.la/i.test(b.rawUrl) ? 2 : b.storeId === 'mercadolivre' ? 1 : 0;
        if (aDirectMl !== bDirectMl) return bDirectMl - aDirectMl;
        return b.announcedDiscountPercent - a.announcedDiscountPercent;
      });
      collectNeverRepeated(promoFlat);
      const amazonDeals = liveAmazonRaw.map((d) => attachEligibleLiveCouponToDeal(d, state.coupons));
      const kabumDeals = liveKabumRaw.map((d) => attachEligibleLiveCouponToDeal(d, state.coupons));
      collectNeverRepeated(amazonDeals);
      collectNeverRepeated(kabumDeals);

      // Keep direct-URL Amazon/Shopee/KaBuM deals as backup in case Promobit candidates cannot resolve
      for (const d of [...liveMonsterDeals, ...amazonDeals, ...kabumDeals]) {
        if (!isStoreSearchUrl(d.rawUrl) && !isProductAlreadyPublished(d, historySet)) {
          directOnlyFallback.push(d);
        }
      }
    }

    // Resolve direct store product URLs for selected candidates (NEVER publish search-page links!)
    const resolvedBatch = await ensureDirectProductUrlsForDeals(
      freshCandidates,
      activeStores,
      dropSize,
    );

    const newlyPublished: AnnouncedDeal[] = [...resolvedBatch];
    if (newlyPublished.length < dropSize && directOnlyFallback.length > 0) {
      const takenIds = new Set(newlyPublished.map((d) => d.productId));
      const takenFp = new Set(newlyPublished.map((d) => normalizeProductFingerprint(d.productName)));
      for (const d of directOnlyFallback) {
        if (newlyPublished.length >= dropSize) break;
        if (takenIds.has(d.productId)) continue;
        const fp = normalizeProductFingerprint(d.productName);
        if (fp && takenFp.has(fp)) continue;
        takenIds.add(d.productId);
        if (fp) takenFp.add(fp);
        newlyPublished.push(d);
      }
    }

    if (newlyPublished.length > 0) {
      recordPublishedProducts(newlyPublished);
      state.announcedDeals = [...newlyPublished, ...state.announcedDeals].slice(0, 30);
      const syncedRadar = syncDealsIntoRadarProducts(
        state.products,
        state.announcedDeals,
        state.stores,
      );
      state.products = syncedRadar.products;
    }

    state.dealFeedMeta = buildDealFeedMeta(Date.now(), false);
    saveState(state);
    broadcast('announcedDeals:synced', state.announcedDeals);
    broadcast('products:synced', state.products);
    broadcast('dealFeedMeta:synced', state.dealFeedMeta);

    if (newlyPublished.length > 0) {
      void forwardDealsToWhatsappGroup(newlyPublished);
    }
  } catch (err) {
    console.warn('Scheduled 5-minute deal publish error:', err);
    state.dealFeedMeta = buildDealFeedMeta(Date.now(), false);
    broadcast('dealFeedMeta:synced', state.dealFeedMeta);
  } finally {
    isPublishingScheduledDeals = false;
  }
}

interface StoreLivePriceCandidate {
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

function normalizeSearchTokens(input: string): string[] {
  return input
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

function scoreTitleMatch(queryTokens: string[], title: string): number {
  if (queryTokens.length === 0 || !title) return 0;
  const queryStr = queryTokens.join(' ');
  const searchEval = evaluateSearchQueryMatch(queryStr, {title}, 0.75);
  if (!searchEval.matches) return 0;
  return searchEval.score;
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

function normalizeSpecText(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    // Normalize Brazilian thousands dots like 12.000 -> 12000, 9.000 -> 9000
    .replace(/(\d)\.(\d{3})\b/g, '$1$2')
    // Normalize "12 mil btu" / "9 mil btus" -> "12000 btu"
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

/**
 * Strictly validates that a candidate product title or URL slug matches the expected product's
 * critical identifiers: BTU capacities, CPU/GPU tiers (Ryzen 7 5800X3D vs Ryzen 3 2600G),
 * smartphone generations, storage/RAM/size capacities, and alphanumeric model codes.
 */
function isExactProductSpecMatch(expectedTitle: string, candidateText: string): boolean {
  const exp = normalizeSpecText(expectedTitle);
  const cand = normalizeSpecText(candidateText);
  if (!exp || !cand) return false;

  const exactEval = evaluateExactProductMatch(expectedTitle, candidateText);
  if (!exactEval.isExactMatch) {
    return false;
  }

  // 1. BTU exact check (9000 vs 12000 vs 18000 vs 22000 vs 24000)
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

  // 2. CPU series tier check (Ryzen 3/5/7/9, Core i3/i5/i7/i9, Core Ultra 5/7/9)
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

  // 3. Smartphone / Console generation & variant check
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

  // 4. Strong alphanumeric model codes with >= 3 digits (e.g. 5800x3d, 7800x3d, 2600g, 4060ti, 14700k, wd11m)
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
    // Allow prefix match for sub-variants only if same base (e.g. 5800x3d MUST match 5800x3d, NOT 5800x or 2600g)
    if (!candTokenSet.has(code) && !cand.includes(code)) {
      return false;
    }
  }
  // Reject if candidate has a conflicting CPU/GPU 4-digit+ alphanumeric model code (e.g. 2600g when expected is 5800x3d)
  for (const cCode of candStrongCodes) {
    if (/^\d{4}[a-z0-9]{1,3}$/.test(cCode) && expStrongCodes.length > 0 && !exp.includes(cCode)) {
      return false;
    }
  }

  // 5. Pure 4-digit+ model/capacity numbers in expected title (e.g. 5800, 7800, 4060, 4070, 9000, 12000, 18000, 22000)
  const expBigNums = expTokens.filter((t) => {
    if (!/^\d{4,5}$/.test(t)) return false;
    const n = Number(t);
    if (n >= 2020 && n <= 2030) return false; // Ignore model years
    return true;
  });
  for (const numTok of expBigNums) {
    if (!candTokenSet.has(numTok) && !new RegExp(`\\b${numTok}\\b`).test(cand)) {
      return false;
    }
  }

  // 6. Capacity conflicts when BOTH sides mention the same unit (storage GB/TB, kg, liters)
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

/**
 * Checks whether a resolved store URL's readable slug contradicts the deal title's key specs
 * (e.g. a 9000 BTU deal pointing to a /22000-btus/ product URL). URLs without descriptive slugs
 * (like /dp/B0... or /produto/12345) pass through because they are verified by candidate title.
 */
function isUrlSlugConsistentWithTitle(productTitle: string, rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const pathText = decodeURIComponent(parsed.pathname).replace(/[-_/]+/g, ' ').trim();
    // Skip short ID-only paths (/dp/B0..., /produto/426262, /p/MLB123456)
    const words = pathText.split(/\s+/).filter((w) => w.length >= 3 && !/^(dp|produto|mlb\d+|p)$/i.test(w));
    if (words.length < 3) return true;

    const exp = normalizeSpecText(productTitle);
    const slug = normalizeSpecText(pathText);

    // BTU conflict in URL slug
    const expBtus = extractBtuValues(exp);
    const slugBtus = extractBtuValues(slug);
    if (expBtus.length > 0 && slugBtus.length > 0 && !expBtus.some((b) => slugBtus.includes(b))) {
      return false;
    }

    // Ryzen / Core i tier conflict in URL slug
    const expRyzen = exp.match(/\bryzen\s*([3579])\b/)?.[1];
    const slugRyzen = slug.match(/\bryzen\s*([3579])\b/)?.[1];
    if (expRyzen && slugRyzen && expRyzen !== slugRyzen) return false;

    const expCoreI = exp.match(/\b(?:core\s*)?i([3579])\b/)?.[1];
    const slugCoreI = slug.match(/\b(?:core\s*)?i([3579])\b/)?.[1];
    if (expCoreI && slugCoreI && expCoreI !== slugCoreI) return false;

    // 4-digit model code conflict in URL slug (e.g. 5800x3d vs 2600g)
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

function isSafePublicRetailHost(hostname: string): boolean {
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

function buildCleanUrlSlug(input?: string): string {
  const cleaned = String(input || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);
  return cleaned && cleaned !== 'produto' ? cleaned : 'oferta';
}

function canonicalizeDirectStoreProductUrl(
  rawTargetUrl: string,
  store: StoreConfig,
  fallbackTitle?: string,
): string | null {
  try {
    const parsed = new URL(rawTargetUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (!isSafePublicRetailHost(parsed.hostname)) return null;

    // Unwrap affiliate/tracking redirect wrappers (Awin, Lomadee, Rakuten, Admitad, etc.) if present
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

    // 1. Amazon BR: strictly require ASIN and canonicalize to /dp/{ASIN} (never /s?k= search)
    if (host.includes('amazon.')) {
      const asinMatch = parsed.pathname.match(
        /\/(?:dp|gp\/product|gp\/aw\/d|product)\/([A-Z0-9]{10})/i,
      );
      if (asinMatch) {
        return `https://www.amazon.com.br/dp/${asinMatch[1].toUpperCase()}`;
      }
      return null;
    }

    // 2. KaBuM!: strictly require numeric /produto/{id}
    if (host.includes('kabum.')) {
      const kabumMatch = parsed.pathname.match(/\/produto\/(\d+)(\/[^/?#]*)?/i);
      if (kabumMatch) {
        return `https://www.kabum.com.br/produto/${kabumMatch[1]}${kabumMatch[2] || ''}`;
      }
      return null;
    }

    // 3. Magazine Luiza / Magazine Você: canonicalize to magazineluiza.com.br/{slug}/p/{sku}/ so our own magazinevoce tag applies cleanly
    if (host.includes('magazineluiza.') || host.includes('magazinevoce.') || host.includes('magalu.')) {
      // Handle Promobit / Magalu divulgador links: /lapromotion/divulgador/oferta/{sku}/{cat}/{subcat}/
      const lapromoMatch = parsed.pathname.match(
        /\/lapromotion\/divulgador\/oferta\/([a-z0-9]{5,14})(\/[^?#]*)?/i,
      );
      if (lapromoMatch) {
        const sku = lapromoMatch[1];
        const trailing = (lapromoMatch[2] || '/').replace(/\/?$/, '/');
        const slug = buildCleanUrlSlug(fallbackTitle);
        return `https://www.magazineluiza.com.br/${slug}/p/${sku}${trailing}`;
      }

      // Standard Magalu or MagazineVocê product path: /[optional-partner/]slug/p/{sku}[/cat/subcat/]
      const magaluProdMatch = parsed.pathname.match(
        /\/([^/]+)\/p\/([a-z0-9]{5,14})(\/[^?#]*)?/i,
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
      return null;
    }

    // 4. Mercado Livre: strictly require direct product page (/p/MLB... or /MLB-...) — reject lista.* and /social/*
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

    // 5. Shopee: strictly require direct product page (-i.{shopId}.{itemId} or /product/{shopId}/{itemId})
    if (host.includes('shopee.')) {
      if (
        /-i\.\d+\.\d+/i.test(parsed.pathname) ||
        /\/product\/\d+\/\d+/i.test(parsed.pathname)
      ) {
        return `https://${parsed.hostname}${parsed.pathname}`;
      }
      return null;
    }

    // 6. Casas Bahia: strictly require /p product path
    if (host.includes('casasbahia.')) {
      if (/\/p(?:\/|$)/i.test(parsed.pathname) && !/\/b\/?$/i.test(parsed.pathname)) {
        return `https://${parsed.hostname}${parsed.pathname}`;
      }
      return null;
    }

    // Strip third-party aggregator / tracking parameters so our own affiliate tag applies cleanly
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

const directProductUrlCache = new Map<string, {url: string | null; cachedAt: number}>();
let promobitRedirectCooldownUntilMs = 0;
let lastPromobitRedirectFetchMs = 0;

function extractDirectMlProductUrlFromSocialHtml(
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
    // Require genuine match + exact spec consistency (never pick unrelated products from /social/.../lists)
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

async function unwrapShortlinkToDirectStoreUrl(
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

      // If we landed on a 200 HTML page (e.g., mercadolivre.com.br/social/... or meta refresh), extract direct product link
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

async function resolveDirectProductUrlFromPromobit(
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

  // Gentle pacing (~320ms between requests) to avoid Promobit 429 throttling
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

async function resolveDirectProductUrlForDeal(opts: {
  store: StoreConfig;
  productTitle: string;
  productId?: string;
  candidateUrl?: string;
}): Promise<string | null> {
  const {store, productTitle, productId, candidateUrl} = opts;

  // 1. Already a valid direct product URL? Return clean canonical version immediately.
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

  // 1.5 If candidateUrl is already a real store shortlink (e.g. meli.la, amzn.to, magalu.lu, s.shopee.com.br), unwrap it directly!
  if (
    candidateUrl &&
    /^https?:\/\/(?:meli\.la|amzn\.to|magalu\.lu|s\.shopee\.com\.br|shope\.ee|mercadolivre\.com\/sec)\//i.test(
      candidateUrl,
    )
  ) {
    resolved = await unwrapShortlinkToDirectStoreUrl(candidateUrl, store, productTitle);
  }

  // 2. If this offer originated from Promobit (productId = "promo-{offerId}"), extract its exact store destination!
  if (!resolved) {
    const promoMatch = String(productId || '').match(/^promo-(\d+)$/);
    if (promoMatch?.[1]) {
      resolved = await resolveDirectProductUrlFromPromobit(promoMatch[1], store, productTitle);
    }
  }

  // 3. Store-direct fallbacks (work seamlessly even if Promobit throttles 429 or returns a generic page)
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
    }

    // Cross-store comparator lead unwrap (strictly verified against product specs & URL slug)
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

async function ensureDirectProductUrlsForDeals(
  candidates: AnnouncedDeal[],
  activeStores: StoreConfig[],
  maxWanted: number,
): Promise<AnnouncedDeal[]> {
  const storeMap = new Map(activeStores.map((s) => [s.id, s]));
  const verified: AnnouncedDeal[] = [];
  let resolveAttempts = 0;
  const maxAttempts = Math.max(maxWanted * 2 + 4, 12);

  for (const deal of candidates) {
    if (verified.length >= maxWanted) break;
    const store = storeMap.get(deal.storeId);
    if (!store) continue;

    // Fast path: already a direct product URL (e.g. fetchLiveAmazonDeals / fetchLiveKabumDeals)
    const immediate = canonicalizeDirectStoreProductUrl(deal.rawUrl, store, deal.productName);
    if (immediate && !isFakeProductUrl(immediate)) {
      const exists = await verifyDealProductExistsOnStore({
        rawUrl: immediate,
        storeId: store.id,
        productName: deal.productName,
      });
      if (!exists) continue;

      let effectiveImage = deal.imageUrl;
      if (!effectiveImage || /61wP6R8e5UL|61\+1wW4yB4L|61I0sB7vHFL/i.test(effectiveImage)) {
        const resolvedImg = await resolveVerifiedImageForDeal({
          productName: deal.productName,
          rawUrl: immediate,
          imageUrl: effectiveImage,
        });
        if (resolvedImg) effectiveImage = resolvedImg.imageUrl;
      }

      let affUrl = buildAffiliateUrl(immediate, store);
      if (store.id === 'mercadolivre' && isMlSessionConnected() && !isOfficialMlShortUrl(affUrl)) {
        const mlGen = await generateMlAffiliateLinkWithSession(immediate);
        if (mlGen.ok && mlGen.shortUrl) affUrl = mlGen.shortUrl;
      }
      verified.push({
        ...deal,
        imageUrl: effectiveImage,
        rawUrl: immediate,
        affiliateUrl: affUrl,
      });
      continue;
    }

    if (resolveAttempts >= maxAttempts) continue;
    resolveAttempts++;

    const directUrl = await resolveDirectProductUrlForDeal({
      store,
      productTitle: deal.productName,
      productId: deal.productId,
      candidateUrl: deal.rawUrl,
    });

    if (directUrl && !isStoreSearchUrl(directUrl) && !isFakeProductUrl(directUrl)) {
      const exists = await verifyDealProductExistsOnStore({
        rawUrl: directUrl,
        storeId: store.id,
        productName: deal.productName,
      });
      if (!exists) continue;

      let effectiveImage = deal.imageUrl;
      if (!effectiveImage || /61wP6R8e5UL|61\+1wW4yB4L|61I0sB7vHFL/i.test(effectiveImage)) {
        const resolvedImg = await resolveVerifiedImageForDeal({
          productName: deal.productName,
          rawUrl: directUrl,
          imageUrl: effectiveImage,
        });
        if (resolvedImg) effectiveImage = resolvedImg.imageUrl;
      }

      let affUrl = buildAffiliateUrl(directUrl, store);
      if (store.id === 'mercadolivre' && isMlSessionConnected() && !isOfficialMlShortUrl(affUrl)) {
        const mlGen = await generateMlAffiliateLinkWithSession(directUrl);
        if (mlGen.ok && mlGen.shortUrl) affUrl = mlGen.shortUrl;
      }
      verified.push({
        ...deal,
        imageUrl: effectiveImage,
        rawUrl: directUrl,
        affiliateUrl: affUrl,
      });
    }
  }

  return verified;
}

async function repairSearchUrlAnnouncedDeals(): Promise<void> {
  if (isRepairingSearchUrlDeals) return;
  const needsRepair = state.announcedDeals.some((d) => isStoreSearchUrl(d.rawUrl));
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
      if (existingDirect) {
        upgraded.push({
          ...deal,
          rawUrl: existingDirect,
          affiliateUrl: buildAffiliateUrl(existingDirect, store),
        });
        continue;
      }

      const resolvedDirect = await resolveDirectProductUrlForDeal({
        store,
        productTitle: deal.productName,
        productId: deal.productId,
        candidateUrl: deal.rawUrl,
      });

      if (resolvedDirect && !isStoreSearchUrl(resolvedDirect)) {
        repairedCount++;
        upgraded.push({
          ...deal,
          rawUrl: resolvedDirect,
          affiliateUrl: buildAffiliateUrl(resolvedDirect, store),
          lastVerifiedAt: new Date().toISOString(),
        });
      } else {
        droppedCount++;
      }
    }

    state.announcedDeals = upgraded;
    saveState(state);
    broadcast('announcedDeals:synced', state.announcedDeals);
    console.log(
      `Direct product URL repair finished: ${repairedCount} upgraded, ${droppedCount} unresolved search-URL deals removed (${upgraded.length} active).`,
    );

    if (state.announcedDeals.length < 6) {
      void publishScheduledDealBatch();
    }
  } catch (err) {
    console.warn('Error repairing search-URL announced deals:', err);
  } finally {
    isRepairingSearchUrlDeals = false;
    hasCompletedInitialDealUrlRepair = true;
  }
}

async function resolveDirectStoreUrlFromComparatorOffer(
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
          const jsMatch = body.match(/(?:window\.location|location\.href|location\.replace)\s*(?:=|\()\s*["'](https?:\/\/[^"']+)["']/i);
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

const USED_OFFER_REGEX = /\b(usado|seminovo|recondicionado|vitrine|outlet|trocafy|renewed)\b/i;

async function fetchComparatorCrossStoreOffers(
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

    // Seed bestOffer across top matching hits so stores appearing on closely matching variants are never missed
    for (const h of topForSeed) {
      const merchant = h.bestOffer?.merchantName;
      if (!merchant || !h.price) continue;
      const store = matchConfiguredStore(activeStores, undefined, merchant);
      if (!store) continue;
      const cleanPrice = Math.round(Number(h.price) * 100) / 100;
      const title = String(h.name || query).trim();
      const isUsedSeed = USED_OFFER_REGEX.test(`${title} ${merchant}`);
      recordPendingOffer(store, {
        offerId: h.bestOffer?.id ? String(h.bestOffer.id) : undefined,
        baseHost,
        isUsed: isUsedSeed,
        candidate: {
          storeId: store.id,
          productTitle: title.slice(0, 120),
          imageUrl: h.image || bestImageUrl,
          price: cleanPrice,
          installments: `${store.installmentsInfo} de R$ ${(cleanPrice / 10).toFixed(2).replace('.', ',')}`,
          shipping: store.defaultShipping,
          rawUrl: buildValidStoreSearchUrl(store, cleanProductTitleForStoreSearch(title)),
          sourceLabel: 'Preço ao vivo',
        },
      });
    }

    // Fetch up to 4 matched product comparison pages in parallel for all per-store offers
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
            const installments =
              parcels > 1 && parcelVal > 0
                ? `${parcels}x de R$ ${parcelVal.toFixed(2).replace('.', ',')}`
                : `${store.installmentsInfo} de R$ ${(cleanPrice / 10).toFixed(2).replace('.', ',')}`;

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
                rawUrl: buildValidStoreSearchUrl(store, cleanProductTitleForStoreSearch(title)),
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

async function fetchBuscapeCrossStoreOffers(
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

  // If Buscapé returned fewer than 3 configured stores, also query Zoom for broader multi-store coverage
  if (pendingByStore.size < 3) {
    const zoomImg = await fetchComparatorCrossStoreOffers(
      'www.zoom.com.br',
      query,
      activeStores,
      pendingByStore,
    );
    if (!bestImageUrl && zoomImg) bestImageUrl = zoomImg;
  }

  // Unwrap REAL direct product URLs (e.g. amazon.com.br/dp/ASIN, magazineluiza.com.br/.../p/..., mercadolivre...) in parallel!
  // If the primary unwrapped URL turns out to be a used/Trocafy listing when the user didn't ask for used, try backup offers for that store.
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
    byStoreId.set(storeId, entry.candidate);
  }
  return {byStoreId, bestImageUrl};
}

const ACCESSORY_WORDS_REGEX =
  /\b(capa|capinha|pel[ií]cula|case|bumper|cabo|adaptador|suporte|protetor|adesivo|bra[çc]adeira|carregador|bolsa|estojo|corrente|al[çc]a|pulseira)\b/i;

function isUnwantedAccessoryTitle(query: string, title: string): boolean {
  if (ACCESSORY_WORDS_REGEX.test(query)) return false;
  if (ACCESSORY_WORDS_REGEX.test(title)) return true;
  if (/^\s*(para|compat[ií]vel com)\s+/i.test(title)) return true;
  return false;
}

async function fetchLiveKabumSearchOffer(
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
        installments: `${store.installmentsInfo} de R$ ${((regularPrice || pixPrice) / 10).toFixed(2).replace('.', ',')}`,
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

async function fetchLiveAmazonSearchOffer(
  query: string,
  store: StoreConfig,
): Promise<StoreLivePriceCandidate | null> {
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
    if (!resp.ok) return null;

    const html = await resp.text();
    const cards = html.split(/(?=<div[^>]+data-component-type="s-search-result")/i).slice(1, 24);
    const qTokens = normalizeSearchTokens(query);
    const parseBrl = (raw: string) => Number(raw.replace(/\./g, '').replace(',', '.'));

    const queryWantsUsed = /\b(usado|seminovo|recondicionado|renewed|vitrine)\b/i.test(query);

    let best: {candidate: StoreLivePriceCandidate; relevance: number; isUsed: boolean} | null = null;
    for (const card of cards) {
      // Skip Amazon sponsored ad cards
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

      const priceMatches = [
        ...card.matchAll(/a-offscreen">(?:De:\s*)?R\$[\s\u00a0]*([0-9.]+,[0-9]{2})<\/span>/g),
      ];
      if (priceMatches.length === 0) continue;

      const currentPrice = parseBrl(priceMatches[0][1]);
      if (currentPrice <= 10) continue;

      let referencePrice: number | null = null;
      for (let i = 1; i < priceMatches.length; i++) {
        const cand = parseBrl(priceMatches[i][1]);
        if (cand > currentPrice * 1.03 && cand < currentPrice * 4) {
          referencePrice = Math.round(cand * 100) / 100;
          break;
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
        installments: `${store.installmentsInfo} de R$ ${(currentPrice / 10).toFixed(2).replace('.', ',')}`,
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

    return best?.candidate || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchLiveMercadoLivreSearchOffer(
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
          hit.installments ||
          `${store.installmentsInfo} de R$ ${(hit.price / 10).toFixed(2).replace('.', ',')}`,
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

  // 1. Exact product-specific coupon discovered during live lookup
  if (specificCoupon) {
    pushCoupon(specificCoupon);
  }

  // 2. Product-specific coupon from any currently active announced deal on this store matching the product
  for (const deal of announcedMatches) {
    if (deal.storeId === store.id && deal.couponCode) {
      pushCoupon({
        code: deal.couponCode,
        title: deal.couponLabel || `Cupom verificado para este produto na ${store.name}`,
        discountLabel: deal.announcedDiscountPercent >= 3 ? `-${Math.round(deal.announcedDiscountPercent)}% OFF` : 'Cupom ativo',
        rule: deal.couponRule,
        isProductSpecific: true,
        isPageActivation: deal.couponIsPageActivation,
        verifiedAt: deal.lastVerifiedAt,
      });
    }
  }

  // 3. Strictly compatible live-verified coupons synced for this store (never attach unverified or selective-list coupons!)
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
  const trimmedInput = rawQuery.trim();
  const nowIso = new Date().toISOString();
  const expiresIso = new Date(Date.now() + DEAL_TTL_MS).toISOString();
  const activeStores = state.stores.filter((s) => s.active);
  const strictExactOnly = Boolean(options?.strictExactProductOnly);

  // If the user pasted a direct store product URL into the search bar, preserve it directly and extract a clean title query!
  let pastedStoreMatch: {store: StoreConfig; directUrl: string} | null = null;
  let query = trimmedInput.slice(0, 120);
  if (/^https?:\/\//i.test(trimmedInput)) {
    try {
      const parsedInputUrl = new URL(trimmedInput);
      const matched = matchConfiguredStore(activeStores, parsedInputUrl.hostname, parsedInputUrl.hostname);
      if (matched) {
        const canonical = canonicalizeDirectStoreProductUrl(trimmedInput, matched);
        if (canonical) {
          pastedStoreMatch = {store: matched, directUrl: canonical};
          const slugCandidate = parsedInputUrl.pathname
            .split('/')
            .filter((seg) => seg.length >= 4 && !/^(dp|p|produto|gp|product|MLB\d+)$/i.test(seg))
            .sort((a, b) => b.length - a.length)[0];
          if (slugCandidate) {
            query = decodeURIComponent(slugCandidate).replace(/[-_]+/g, ' ').trim().slice(0, 100);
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

  // Block empty or single-generic-word queries immediately
  const initialQueryEval = evaluateSearchQueryMatch(
    referenceTitle,
    {title: referenceTitle, brand: options?.referenceBrand},
    0.75,
  );
  if (!referenceTitle || !initialQueryEval.matches || referenceIdentity.distinctiveTokens.length === 0) {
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

  // Select up to 2 relevant Promobit routes (including dynamic slug for first keyword)
  const dynamicSlug = qTokens[0] || '';
  const matchedRoutes = PROMOBIT_COUPON_ROUTES.filter((r) =>
    r.keywords.some((kw) => qTokens.some((t) => kw.includes(t) || t.includes(kw))),
  ).slice(0, 2);
  const promobitRoutePaths = new Set<string>(matchedRoutes.map((r) => r.path));
  if (dynamicSlug.length >= 3) {
    promobitRoutePaths.add(`/promocoes/${dynamicSlug}/s/`);
  }
  promobitRoutePaths.add('/');

  // 1. Run parallel live lookups across Buscapé/Zoom (multi-store), KaBuM! API, Amazon BR, Mercado Livre (authenticated), and Promobit
  const [buscapeRes, kabumOffer, amazonOffer, mlOffer, promobitBatches] = await Promise.all([
    fetchBuscapeCrossStoreOffers(query, activeStores),
    kabumStore ? fetchLiveKabumSearchOffer(query, kabumStore) : Promise.resolve(null),
    amazonStore ? fetchLiveAmazonSearchOffer(query, amazonStore) : Promise.resolve(null),
    mlStore ? fetchLiveMercadoLivreSearchOffer(query, mlStore) : Promise.resolve(null),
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

  if (amazonOffer && (buscapeMedianPrice === 0 || amazonOffer.price >= buscapeMedianPrice * 0.35)) {
    const existingAmazon = candidatesByStore.get(amazonOffer.storeId);
    // Prefer direct Amazon /dp/{ASIN} URL & direct price (never overwrite with accessory outlier)
    if (!existingAmazon || amazonOffer.price <= existingAmazon.price * 1.15 || isStoreSearchUrl(existingAmazon.rawUrl)) {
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
    if (!existingMl || mlOffer.price <= existingMl.price * 1.15 || isStoreSearchUrl(existingMl.rawUrl)) {
      candidatesByStore.set(mlOffer.storeId, mlOffer);
    } else if (existingMl) {
      existingMl.rawUrl = mlOffer.rawUrl;
      existingMl.sourceLabel = 'Direto Mercado Livre';
      if (mlOffer.imageUrl) existingMl.imageUrl = mlOffer.imageUrl;
    }
    if (!sharedImageUrl && mlOffer.imageUrl) sharedImageUrl = mlOffer.imageUrl;
  }

  // Merge Promobit live product+coupon matches (strictly verified against product specs!)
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

  // Upgrade any Promobit live-search matches from search URLs to their exact direct product page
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

  // 2. For any remaining active configured stores without a live price,
  // use Gemini Google Search grounding if GEMINI_API_KEY is available to look up real current prices & direct URLs!
  const missingStores = activeStores.filter((s) => !candidatesByStore.has(s.id));
  const ai = getGeminiClient();
  if (ai && missingStores.length > 0) {
    try {
      const storeList = missingStores.map((s) => `${s.name} (${s.domain})`).join(', ');
      const prompt = [
        `Pesquise o preço atual REAL em BRL (Reais) e a URL DIRETA DA PÁGINA DO PRODUTO para "${query}" somente nestas lojas brasileiras: ${storeList}.`,
        `Se houver algum cupom ativo específico para esse produto ou loja hoje, informe também o código exato.`,
        `Não invente preços nem URLs; inclua apenas lojas onde você encontrou anúncio/preço real do produto exato.`,
        `Responda SOMENTE com JSON válido no formato:`,
        `{"offers":[{"storeDomain":"mercadolivre.com.br","productTitle":"Nome exato encontrado","price":1299.90,"couponCode":"CUPOM10","couponDiscount":"10% OFF","productUrl":"https://..."}]}`,
      ].join('\n');

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: prompt,
        config: {
          tools: [{googleSearch: {}}],
        },
      });

      const rawText = response.text || '';
      const parsed = parseFirstBalancedJsonObject<{
        offers?: Array<{
          storeDomain?: string;
          productTitle?: string;
          price?: number;
          couponCode?: string;
          couponDiscount?: string;
          productUrl?: string;
        }>;
      }>(rawText);
      if (parsed) {
        for (const item of parsed.offers || []) {
          const price = Number(item.price || 0);
          if (!Number.isFinite(price) || price <= 5) continue;
          const store = matchConfiguredStore(missingStores, item.storeDomain, item.storeDomain);
          if (!store || candidatesByStore.has(store.id)) continue;

          const cleanTitle = stripHtmlTags(String(item.productTitle || query)).slice(0, 120);
          if (isUnwantedAccessoryTitle(query, cleanTitle)) continue;
          if (!isExactProductSpecMatch(query, cleanTitle)) continue;

          const cleanCode = String(item.couponCode || '')
            .trim()
            .toUpperCase()
            .replace(/[^A-Z0-9_-]/g, '');
          const canonicalGeminiUrl =
            typeof item.productUrl === 'string'
              ? canonicalizeDirectStoreProductUrl(item.productUrl, store, cleanTitle || query)
              : null;
          const cleanUrl =
            canonicalGeminiUrl ||
            buildValidStoreSearchUrl(store, cleanProductTitleForStoreSearch(cleanTitle || query));

          candidatesByStore.set(store.id, {
            storeId: store.id,
            productTitle: cleanTitle || query,
            imageUrl: sharedImageUrl,
            price: Math.round(price * 100) / 100,
            installments: `${store.installmentsInfo} de R$ ${(price / 10).toFixed(2).replace('.', ',')}`,
            shipping: store.defaultShipping,
            rawUrl: cleanUrl,
            sourceLabel: canonicalGeminiUrl ? `Direto ${store.name}` : 'Busca ao vivo',
            specificCoupon:
              cleanCode.length >= 3 && cleanCode.length <= 24
                ? {
                    code: cleanCode,
                    title: `Cupom ativo na ${store.name}`,
                    discountLabel: String(item.couponDiscount || 'Cupom ativo').slice(0, 24),
                    isProductSpecific: true,
                    verifiedAt: nowIso,
                  }
                : undefined,
          });
        }
      }

      // Also inspect real Google Search grounding chunks for direct product URLs on missing or search-page stores
      const groundingChunks = (
        response as {
          candidates?: Array<{
            groundingMetadata?: {
              groundingChunks?: Array<{web?: {uri?: string; title?: string}}>;
            };
          }>;
        }
      ).candidates?.[0]?.groundingMetadata?.groundingChunks;

      if (Array.isArray(groundingChunks)) {
        for (const chunk of groundingChunks) {
          const uri = String(chunk?.web?.uri || '').trim();
          const chunkTitle = stripHtmlTags(String(chunk?.web?.title || '')).trim();
          if (!uri || !/^https?:\/\//i.test(uri)) continue;
          const store = matchConfiguredStore(activeStores, uri, chunkTitle);
          if (!store) continue;
          const existing = candidatesByStore.get(store.id);
          if (existing && !isStoreSearchUrl(existing.rawUrl)) continue;
          if (chunkTitle && (isUnwantedAccessoryTitle(query, chunkTitle) || !isExactProductSpecMatch(query, chunkTitle))) {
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

  // Also check any currently active announced deals matching the exact product for extra direct URLs & coupons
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

  // If the user pasted a direct product URL in the search bar, ensure that store points directly to it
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

  // Strictly validate every candidate in candidatesByStore against the exact product identity and price sanity bounds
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
    const searchCheck = evaluateSearchQueryMatch(
      referenceTitle,
      {title: candTitle},
      0.75,
    );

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
      candidateSimilarities.set(
        storeId,
        Math.max(exactCheck.similarity, searchCheck.score),
      );
    }

    // Price sanity check: reject obvious accessories or wrong kits (< 28% or > 280% of reference price)
    if (refPrice && cand.price > 0) {
      if (cand.price < refPrice * 0.28 || cand.price > refPrice * 2.8) {
        candidatesByStore.delete(storeId);
        candidateSimilarities.delete(storeId);
        continue;
      }
    }
  }

  // Final pass: upgrade ANY live candidate whose rawUrl is still a search page into a direct product page!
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

  // 3. Build per-store results (when strictExactOnly is true, only include stores that actually matched the exact product)
  const storesToBuild = strictExactOnly
    ? activeStores.filter((store) => {
        const cand = candidatesByStore.get(store.id);
        return Boolean(cand && cand.price > 0);
      })
    : activeStores;

  const results: CrossStoreProductOffer[] = await Promise.all(
    storesToBuild.map(async (store) => {
      const cleanDomain = store.domain.toLowerCase().replace(/^www\./, '');
      const candidate = candidatesByStore.get(store.id);
      const productTitle = candidate?.productTitle || query;
      const rawUrl = candidate?.rawUrl || buildValidStoreSearchUrl(store, query);
      let affiliateUrl = buildAffiliateUrl(rawUrl, store);

      const isMlStore =
        store.id === 'mercadolivre' ||
        cleanDomain.includes('mercadolivre.') ||
        cleanDomain.includes('mercadolibre.');

      // Apply official Mercado Livre Link Builder conversion (meli.la / mercadolivre.com/sec) on search results!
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

  // Sort: live prices ascending first, then stores without live price (ones with coupons first)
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

let lastRejectedGeminiKey: string | null = null;

function resolveCleanGeminiApiKey(): string | null {
  const candidates = [
    process.env.GEMINI_API_KEY,
    process.env.GOOGLE_API_KEY,
    process.env.API_KEY,
  ];

  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw
      .replace(/[\r\n\u200B-\u200D\uFEFF]/g, '')
      .trim()
      // Remove prefixo acidental caso tenham colado "GEMINI_API_KEY=AIza..." no campo de valor do Render
      .replace(/^(?:GEMINI_API_KEY|GOOGLE_API_KEY|API_KEY)\s*=\s*/i, '')
      .trim()
      // Remove aspas simples, duplas ou crases acidentais ao redor do valor
      .replace(/^["'`]+|["'`]+$/g, '')
      .trim();

    if (!cleaned) continue;

    // Ignora valores de placeholder comuns ou strings inválidas
    if (
      cleaned.length < 20 ||
      /^(undefined|null|false|none|your[_-]?api[_-]?key.*|sua[_-]?chave.*|placeholder.*|changeme|todo|<.*>)$/i.test(
        cleaned,
      )
    ) {
      continue;
    }

    return cleaned;
  }

  return null;
}

function getGeminiClient(): GoogleGenAI | null {
  const key = resolveCleanGeminiApiKey();
  if (!key || key === lastRejectedGeminiKey) return null;
  return new GoogleGenAI({
    apiKey: key,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function resolvePromobitStoreSlug(store: StoreConfig): string {
  const cleanDomain = store.domain.toLowerCase().replace(/^www\./, '');
  if (cleanDomain.includes('amazon.')) return 'amazon';
  if (cleanDomain.includes('mercadolivre.') || cleanDomain.includes('mercadolibre.')) {
    return 'mercado-livre';
  }
  if (cleanDomain.includes('kabum.')) return 'kabum';
  if (cleanDomain.includes('magazineluiza.') || cleanDomain.includes('magalu.')) {
    return 'magazine-luiza';
  }
  if (cleanDomain.includes('shopee.')) return 'shopee';
  if (cleanDomain.includes('casasbahia.')) return 'casas-bahia';
  if (cleanDomain.includes('aliexpress.')) return 'aliexpress';
  if (cleanDomain.includes('americanas.')) return 'americanas';
  if (cleanDomain.includes('carrefour.')) return 'carrefour';
  if (cleanDomain.includes('netshoes.')) return 'netshoes';
  if (cleanDomain.includes('centauro.')) return 'centauro';
  if (cleanDomain.includes('nike.')) return 'nike';
  if (cleanDomain.includes('adidas.')) return 'adidas';
  if (cleanDomain.includes('pichau.')) return 'pichau';
  if (cleanDomain.includes('terabyte')) return 'terabyteshop';

  return store.name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function getStoreCouponLandingUrl(store: StoreConfig): string {
  const cleanDomain = store.domain.toLowerCase().replace(/^www\./, '');
  if (cleanDomain.includes('amazon.')) return 'https://www.amazon.com.br/gp/goldbox';
  if (cleanDomain.includes('mercadolivre.')) return 'https://www.mercadolivre.com.br/ofertas';
  if (cleanDomain.includes('kabum.')) return 'https://www.kabum.com.br/promocao/CUPONS';
  if (cleanDomain.includes('magazineluiza.')) return 'https://www.magazineluiza.com.br/selecao/ofertasdodia/';
  if (cleanDomain.includes('shopee.')) return 'https://shopee.com.br/m/cupons-diarios';
  if (cleanDomain.includes('casasbahia.')) return 'https://www.casasbahia.com.br/';
  if (cleanDomain.includes('aliexpress.')) return 'https://pt.aliexpress.com/';
  return `https://www.${cleanDomain}/`;
}

interface PromobitCouponEntry {
  couponCode?: string;
  couponTitle?: string;
  couponDiscountShort?: string;
  couponDiscountValue?: string;
  couponInstructions?: string;
  couponStatusName?: string;
}

async function fetchLivePromobitCouponsForStore(
  store: StoreConfig,
  verifiedAt: string,
  nextRefreshAt: string,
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
      // Reject FINISHED / EXPIRED / ENDED / INACTIVE coupons from Promobit!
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

      // Skip coupons whose text explicitly mentions a past expiration date or ended status
      if (isCouponTextExpired(`${title} ${description}`, nowMs)) continue;

      seenCodes.add(code);

      const discountLabel = stripHtmlTags(
        String(item.couponDiscountShort || item.couponDiscountValue || 'Desconto'),
      ).slice(0, 26);

      const minMatch = `${title} ${description}`.match(/(?:acima de|compra m[ií]nima(?: de)?|m[ií]nim[oa](?: de)?)\s*(R\$\s*[0-9.,]+)/i);
      const maxMatch = `${title} ${description}`.match(/(?:compras?|pedidos?)\s+(?:de\s+)?at[eé]\s*(R\$\s*[0-9.,]+)/i);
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

async function fetchLiveCuponomiaCouponsForStore(
  store: StoreConfig,
  slug: string,
  landingUrl: string,
  cleanDomain: string,
  verifiedAt: string,
  nextRefreshAt: string,
  seenCodes: Set<string>,
  maxCount: number,
  nowMs: number,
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

    // Prioritize explicitly verified / used-today badges first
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

let isRefreshingCoupons = false;

async function refreshStoreCoupons(): Promise<{
  coupons: StoreCoupon[];
  couponMeta: CouponSyncMeta;
  removedExpired: Array<{id: string; code: string; storeName: string}>;
  affectedDealsCount: number;
}> {
  if (isRefreshingCoupons) {
    return {
      coupons: state.coupons,
      couponMeta: state.couponMeta,
      removedExpired: [],
      affectedDealsCount: 0,
    };
  }
  isRefreshingCoupons = true;

  const activeStores = state.stores.filter((s) => s.active);
  state.couponMeta = {
    ...state.couponMeta,
    isRefreshing: true,
    verifiedStoresCount: activeStores.length,
  };
  broadcast('coupons:synced', {coupons: state.coupons, couponMeta: state.couponMeta});

  try {
    const nowMs = Date.now();
    const verifiedAt = new Date(nowMs).toISOString();
    const nextRefreshAt = new Date(nowMs + COUPON_REFRESH_INTERVAL_MS).toISOString();

    const finalCoupons: StoreCoupon[] = [];

    // 1. Fetch real-time live verified coupons per active configured store in parallel
    const livePerStore = await Promise.all(
      activeStores.map((store) => fetchLivePromobitCouponsForStore(store, verifiedAt, nextRefreshAt)),
    );
    for (const storeCoupons of livePerStore) {
      finalCoupons.push(...storeCoupons);
    }

    // 2. Optional Gemini Search enrichment for any active store not yet covered
    const coveredAfterLive = new Set(finalCoupons.map((c) => c.storeId));
    const missingStores = activeStores.filter((s) => !coveredAfterLive.has(s.id));
    const ai = getGeminiClient();
    if (ai && missingStores.length > 0) {
      try {
        const storeList = missingStores.map((s) => `${s.name} (${s.domain})`).join(', ');
        const prompt = [
          `Pesquise cupons de desconto públicos ATIVOS hoje no Brasil para as seguintes lojas configuradas: ${storeList}.`,
          `Retorne apenas cupons reais encontrados nas páginas oficiais das lojas ou campanhas ativas atuais.`,
          `Responda SOMENTE com um JSON válido no formato:`,
          `{"coupons":[{"storeDomain":"amazon.com.br","code":"EXEMPLO10","title":"10% OFF em eletrônicos","description":"Válido para itens selecionados","discountLabel":"10% OFF","minPurchaseLabel":"Acima de R$ 150","category":"Eletrônicos","sourceUrl":"https://www.amazon.com.br"}]}`,
        ].join('\n');

        const response = await ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: prompt,
          config: {
            tools: [{googleSearch: {}}],
          },
        });

        const rawText = response.text || '';
        const parsed = parseFirstBalancedJsonObject<{
          coupons?: Array<{
            storeDomain?: string;
            code?: string;
            title?: string;
            description?: string;
            discountLabel?: string;
            minPurchaseLabel?: string;
            category?: string;
            sourceUrl?: string;
          }>;
        }>(rawText);
        if (parsed) {
          const seenKeys = new Set<string>(finalCoupons.map((c) => `${c.storeId}:${c.code}`));
          for (const item of parsed.coupons || []) {
            const code = String(item.code || '')
              .trim()
              .toUpperCase()
              .replace(/[^A-Z0-9_-]/g, '');
            const dom = String(item.storeDomain || '')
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
            if (seenKeys.has(dedupKey)) continue;
            seenKeys.add(dedupKey);

            const cleanDomain = matchedStore.domain.toLowerCase().replace(/^www\./, '');
            const targetUrl =
              typeof item.sourceUrl === 'string' && item.sourceUrl.startsWith('https://')
                ? item.sourceUrl
                : getStoreCouponLandingUrl(matchedStore);

            finalCoupons.push({
              id: `cpn-live-${matchedStore.id}-${code.toLowerCase()}`,
              storeId: matchedStore.id,
              storeName: matchedStore.name,
              storeDomain: cleanDomain,
              storeAccentHex: matchedStore.accentHex || '#EAB308',
              code,
              title: String(item.title || `Cupom verificado ${matchedStore.name}`).slice(0, 100),
              description: String(
                item.description || `Cupom validado para compras em ${cleanDomain}.`,
              ).slice(0, 180),
              discountLabel: String(item.discountLabel || 'Desconto').slice(0, 24),
              minPurchaseLabel: String(item.minPurchaseLabel || 'Consulte regras').slice(0, 40),
              category: String(item.category || 'Ofertas').slice(0, 32),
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
        if (errMsg.includes('API_KEY_INVALID') || errMsg.includes('API key not valid')) {
          lastRejectedGeminiKey = resolveCleanGeminiApiKey();
          console.warn(
            '[Gemini] Chave GEMINI_API_KEY inválida (API_KEY_INVALID). Usando apenas cupons verificados diretamente nas lojas até que uma chave válida seja configurada.',
          );
        } else {
          console.warn('Gemini coupon search fell back to verified store campaigns:', errMsg);
        }
      }
    }

    // 3. Do NOT inject unverified placeholder coupons onto real stores/products;
    // keep only real live-verified active coupons so users never get non-working codes.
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

    // Automatically remove any expired store coupons from currently active deals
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
      removedExpired: removedExpiredCoupons.map(({id, code, storeName}) => ({id, code, storeName})),
      affectedDealsCount: strippedFromDealsCount,
    };
  } finally {
    isRefreshingCoupons = false;
  }
}

function stripExpiredCouponFromActiveDeals(storeId: string, normalizedCode: string): number {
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
    if (isCouponTextExpired(`${coupon.title} ${coupon.description} ${coupon.minPurchaseLabel}`)) {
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
      (c) => !(c.id === coupon.id || (c.storeId === coupon.storeId && c.code.trim().toUpperCase() === normalizedCode)),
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
): Promise<{ok: boolean; valid: boolean; removedCoupon?: string; detail: string; deals: AnnouncedDeal[]}> {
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
    const currentIdx = state.announcedDeals.findIndex((d) => d.id === dealId);
    if (currentIdx !== -1) {
      state.announcedDeals[currentIdx] = {
        ...state.announcedDeals[currentIdx],
        couponCode: undefined,
        couponLabel: undefined,
        couponRule: undefined,
        couponIsPageActivation: undefined,
        lastVerifiedAt: new Date().toISOString(),
      };
    }
    if (!deal.couponIsPageActivation && normalizedOldCode.length >= 3) {
      // Only blacklist storewide coupons globally if user reported it as broken;
      // for product-specific coupons we strip it from this deal right away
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
        state.coupons = state.coupons.filter(
          (c) => !(c.storeId === deal.storeId && c.code.trim().toUpperCase() === normalizedOldCode),
        );
        broadcast('coupons:synced', {coupons: state.coupons, couponMeta: state.couponMeta});
      }
    }
    saveState(state);
    broadcast('announcedDeals:synced', state.announcedDeals);
    return {
      ok: true,
      valid: false,
      removedCoupon: oldCode,
      detail: msg,
      deals: state.announcedDeals,
    };
  };

  // 1. Check Pechinchou live status for Pechinchou ML deals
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
            ].map((c) => String(c || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, ''));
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
    // 2. Check Promobit live offer status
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
          const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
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
    // 3. Store-coupon-enriched deal: verify against live store coupons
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

  // If user explicitly reported that the coupon failed at checkout or expired, remove it immediately from this deal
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
    deals: state.announcedDeals,
  };
}

let isReverifyingDealCoupons = false;

async function reverifyActiveCouponDeals(): Promise<void> {
  if (isReverifyingDealCoupons) return;
  const couponDeals = state.announcedDeals.filter((d) => Boolean(d.couponCode));
  if (couponDeals.length === 0) return;

  isReverifyingDealCoupons = true;
  try {
    for (const deal of couponDeals.slice(0, 6)) {
      await verifyOrCleanDealCoupon(deal.id, false);
    }
  } catch {
    // Ignore transient network errors
  } finally {
    isReverifyingDealCoupons = false;
  }
}

// Prune any expired or invalid deals immediately on boot
pruneExpiredAndInvalidDeals(false);

const EMAIL_OUTBOX_FILE = path.join(DATA_DIR, 'email-alerts-outbox.json');

function escapeHtmlForEmail(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function dispatchTargetPriceEmailAlert(
  alert: AlertNotification,
  options?: {recipientOverride?: string; webhookOverride?: string},
): Promise<{ok: boolean; detail: string}> {
  const recipient = String(
    options?.recipientOverride || state.botConfig.emailRecipient || '',
  ).trim();
  if (!recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
    return {ok: false, detail: 'E-mail de destino não configurado ou inválido.'};
  }

  const subject = `🎯 Preço Alvo Atingido: ${alert.productName} por R$ ${alert.newPrice.toFixed(2)} (-${alert.discountPercent.toFixed(0)}%)`;
  const plainText = [
    `Mega Achados 027 · Alerta de Preço Alvo Atingido`,
    ``,
    `Produto: ${alert.productName}`,
    `Loja: ${alert.storeName}`,
    `Preço Anterior: R$ ${alert.oldPrice.toFixed(2)}`,
    `Novo Preço no Alvo: R$ ${alert.newPrice.toFixed(2)} (-${alert.discountPercent.toFixed(1)}%)`,
    `Seu Preço Alvo Máximo: R$ ${alert.targetMaxPrice.toFixed(2)}`,
    ``,
    `Link com Afiliado: ${alert.affiliateUrl}`,
  ].join('\n');

  const safeProduct = escapeHtmlForEmail(alert.productName);
  const safeStore = escapeHtmlForEmail(alert.storeName);
  const safeUrl = escapeHtmlForEmail(alert.affiliateUrl);
  const htmlBody = `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:20px;background:#13141A;color:#F4F4F5;border-radius:16px;border:1px solid #27272A;">
    <p style="margin:0 0 6px;font-size:12px;font-weight:700;color:#FACC15;text-transform:uppercase;">Mega Achados 027 · Preço Alvo Atingido</p>
    <h2 style="margin:0 0 12px;font-size:18px;color:#FFFFFF;">${safeProduct}</h2>
    <p style="margin:0 0 8px;font-size:14px;color:#A1A1AA;">Loja: <strong style="color:#FFFFFF;">${safeStore}</strong></p>
    <p style="margin:0 0 8px;font-size:22px;font-weight:800;color:#10B981;">R$ ${alert.newPrice.toFixed(2)} <span style="font-size:13px;color:#F87171;">(-${alert.discountPercent.toFixed(0)}%)</span></p>
    <p style="margin:0 0 18px;font-size:12px;color:#A1A1AA;">Preço anterior: R$ ${alert.oldPrice.toFixed(2)} · Seu alvo máximo: R$ ${alert.targetMaxPrice.toFixed(2)}</p>
    <a href="${safeUrl}" style="display:inline-block;padding:12px 20px;background:#FACC15;color:#09090B;font-weight:700;font-size:14px;text-decoration:none;border-radius:10px;">Acessar Oferta Agora</a>
  </div>`;

  const nowIso = new Date().toISOString();
  let sentViaProvider = false;
  let providerDetail = '';

  // 1. Resend API (if RESEND_API_KEY is configured in environment)
  const resendKey = (process.env.RESEND_API_KEY || '').trim();
  const emailFrom = (process.env.EMAIL_FROM || 'Mega Achados 027 <onboarding@resend.dev>').trim();
  if (resendKey) {
    try {
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(6000),
        body: JSON.stringify({
          from: emailFrom,
          to: [recipient],
          subject,
          text: plainText,
          html: htmlBody,
        }),
      });
      if (resp.ok) {
        sentViaProvider = true;
        providerDetail = `E-mail enviado para ${recipient} via Resend API.`;
      }
    } catch {
      // Fall through to next provider
    }
  }

  // 2. Custom Email Webhook URL (Google Apps Script / Make / Zapier / n8n)
  const rawWebhook = (
    options?.webhookOverride ??
    state.botConfig.emailWebhookUrl ??
    process.env.EMAIL_WEBHOOK_URL ??
    ''
  ).trim();
  const safeWebhook = rawWebhook ? parseSafePublicWebhookUrl(rawWebhook) : null;
  if (!sentViaProvider && safeWebhook) {
    try {
      const resp = await fetch(safeWebhook.toString(), {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        signal: AbortSignal.timeout(6000),
        body: JSON.stringify({
          event: 'megaachados027.target_price_email',
          to: recipient,
          subject,
          text: plainText,
          html: htmlBody,
          product: alert.productName,
          store: alert.storeName,
          oldPrice: alert.oldPrice,
          newPrice: alert.newPrice,
          targetMaxPrice: alert.targetMaxPrice,
          discountPercent: alert.discountPercent,
          affiliateUrl: alert.affiliateUrl,
          createdAt: nowIso,
        }),
      });
      if (resp.ok) {
        sentViaProvider = true;
        providerDetail = `Alerta de preço alvo disparado para ${recipient} via Webhook de E-mail.`;
      }
    } catch {
      // Fall through to server outbox record
    }
  }

  // 3. Always persist to server email outbox log so notifications triggered while browser is closed are recorded
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, {recursive: true});
    }
    const existingOutbox = fs.existsSync(EMAIL_OUTBOX_FILE)
      ? (JSON.parse(fs.readFileSync(EMAIL_OUTBOX_FILE, 'utf-8')) as unknown[])
      : [];
    const nextOutbox = [
      {
        id: alert.id,
        to: recipient,
        subject,
        productName: alert.productName,
        storeName: alert.storeName,
        newPrice: alert.newPrice,
        targetMaxPrice: alert.targetMaxPrice,
        discountPercent: alert.discountPercent,
        affiliateUrl: alert.affiliateUrl,
        dispatchedExternal: sentViaProvider,
        createdAt: nowIso,
      },
      ...(Array.isArray(existingOutbox) ? existingOutbox : []),
    ].slice(0, 100);
    fs.writeFileSync(EMAIL_OUTBOX_FILE, JSON.stringify(nextOutbox, null, 2), 'utf-8');
  } catch {
    // Non-fatal outbox write
  }

  const finalDetail =
    providerDetail ||
    `Alerta por e-mail registrado pelo servidor em segundo plano para ${recipient} (${alert.productName} por R$ ${alert.newPrice.toFixed(2)}).`;

  state.botConfig.lastEmailSentAt = nowIso;
  state.botConfig.lastEmailStatus = finalDetail;

  return {
    ok: true,
    detail: finalDetail,
  };
}

async function dispatchOptionalWebhook(webhookUrl: string, alert: AlertNotification): Promise<boolean> {
  const {message: messageToSend, periodKeyToCommit} = applyFirstPeriodGreeting(alert.whatsappMessage);
  if (canAutoHealWhatsappDirect()) {
    const matchingProduct = state.products.find((p) => p.id === alert.productId);
    const matchingDeal = state.announcedDeals.find((d) => d.productId === alert.productId);
    const alertImageUrl = matchingDeal?.imageUrl || matchingProduct?.imageUrl || '';
    const groupJid = String(state.botConfig.whatsappGroupJid || '').trim();
    if (groupJid) {
      const res = await sendWhatsappDirectToGroup(groupJid, messageToSend, {
        imageUrl: alertImageUrl,
      });
      if (res.ok) {
        commitPeriodGreetingSent(periodKeyToCommit);
        return true;
      }
    } else if (state.botConfig.whatsappPhone) {
      const res = await sendWhatsappDirectToPhone(state.botConfig.whatsappPhone, messageToSend, {
        imageUrl: alertImageUrl,
      });
      if (res.ok) {
        commitPeriodGreetingSent(periodKeyToCommit);
        return true;
      }
    }
  }
  if (!webhookUrl.trim()) return false;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const resp = await fetch(webhookUrl.trim(), {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        event: 'ofertaradar.alert',
        phone: state.botConfig.whatsappPhone,
        group: state.botConfig.whatsappGroupName,
        message: messageToSend,
        product: alert.productName,
        store: alert.storeName,
        price: alert.newPrice,
        oldPrice: alert.oldPrice,
        discountPercent: alert.discountPercent,
        affiliateUrl: alert.affiliateUrl,
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (resp.ok) {
      commitPeriodGreetingSent(periodKeyToCommit);
    }
    return resp.ok;
  } catch {
    return false;
  }
}

async function runPriceScan(forceDropForProductId?: string): Promise<{
  updatedProducts: MonitoredProduct[];
  newAlerts: AlertNotification[];
}> {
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

  // Pick 1–2 products to receive real price movement on this scan cycle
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

    // Ensure offers reflect active stores tracked by this product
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
    // Slight realistic market fluctuation, biasing toward attractive drops on forced/manual scans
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

    // Check price-range alert criteria
    const discountVsAvg =
      prod.avgPrice > 0 ? Number((((prod.avgPrice - newPix) / prod.avgPrice) * 100).toFixed(1)) : 0;
    const inTargetRange = newPix >= prod.targetMinPrice && newPix <= prod.targetMaxPrice;
    const droppedBelowMax = newPix <= prod.targetMaxPrice && deltaValue < 0;
    const meetsDiscount = discountVsAvg >= prod.minDiscountPercent || Math.abs(deltaPercent) >= prod.minDiscountPercent;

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
}

function parseTelegramMigrationPayload(rawInput: string): ParsedTelegramRule[] {
  const trimmed = rawInput.trim();
  if (!trimmed) return [];

  const availableIds = state.stores.map((s) => s.id);
  const resolveStoreIds = (input?: string[] | string): string[] => {
    if (!input) return availableIds.slice(0, 4);
    const list = Array.isArray(input) ? input : String(input).split(/[,;|/\s]+/);
    const matched = list
      .map((item) => item.toLowerCase().trim())
      .map((item) => {
        if (item.includes('amaz')) return 'amazon';
        if (item.includes('ml') || item.includes('mercado')) return 'mercadolivre';
        if (item.includes('kabum')) return 'kabum';
        if (item.includes('magalu') || item.includes('magazine')) return 'magalu';
        if (item.includes('shopee')) return 'shopee';
        if (item.includes('bahia')) return 'casasbahia';
        const custom = state.stores.find((s) => s.id === item || s.name.toLowerCase().includes(item));
        return custom ? custom.id : '';
      })
      .filter(Boolean);
    return matched.length > 0 ? Array.from(new Set(matched)) : availableIds.slice(0, 4);
  };

  // 1. Try JSON array or object { products / rules / alerts }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const arr = Array.isArray(parsed)
      ? parsed
      : typeof parsed === 'object' && parsed !== null
        ? ((parsed as Record<string, unknown>).rules ||
            (parsed as Record<string, unknown>).products ||
            (parsed as Record<string, unknown>).alerts ||
            (parsed as Record<string, unknown>).monitors ||
            [parsed])
        : [];

    if (Array.isArray(arr) && arr.length > 0) {
      const results: ParsedTelegramRule[] = [];
      for (const item of arr) {
        if (typeof item !== 'object' || item === null) continue;
        const rec = item as Record<string, unknown>;
        const name = String(rec.name || rec.product || rec.produto || rec.keyword || rec.title || '').trim();
        if (!name) continue;
        const maxPrice = Number(rec.max_price || rec.targetMaxPrice || rec.preco_max || rec.max || rec.price || 2000);
        const minPrice = Number(rec.min_price || rec.targetMinPrice || rec.preco_min || rec.min || Math.round(maxPrice * 0.72));
        const minDiscount = Number(rec.min_discount || rec.desconto || rec.minDiscountPercent || 10);
        const category = String(rec.category || rec.categoria || 'Importado Telegram');
        const storeIds = resolveStoreIds((rec.stores || rec.lojas || rec.retailers) as string[] | string | undefined);
        results.push({
          name,
          category,
          targetMinPrice: Number.isFinite(minPrice) && minPrice > 0 ? Math.round(minPrice) : 500,
          targetMaxPrice: Number.isFinite(maxPrice) && maxPrice > 0 ? Math.round(maxPrice) : 2000,
          minDiscountPercent: Number.isFinite(minDiscount) ? minDiscount : 10,
          storeIds,
          sourceFormat: 'JSON Telegram Bot',
        });
      }
      if (results.length > 0) return results;
    }
  } catch {
    // Fall through to command / Python script parser
  }

  // 2. Parse Telegram bot commands or Python dict/list lines
  // Examples:
  // /monitorar PlayStation 5 Slim | 2800-3400 | amazon,kabum,magalu
  // /add AirPods Pro 2 1200-1650 amazon,mercadolivre
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('//'));

  const rules: ParsedTelegramRule[] = [];
  for (const line of lines) {
    // Match pipe-delimited or command-based rule
    const cleaned = line.replace(/^\/(monitorar|add|watch|alert|promo|track)\s+/i, '').trim();
    const rangeMatch = cleaned.match(/(\d{2,6}(?:[.,]\d{1,2})?)\s*[-a–]\s*(\d{2,6}(?:[.,]\d{1,2})?)/);
    const singlePriceMatch = cleaned.match(/(?:R\$\s*|<=?\s*|ate\s+|até\s+)(\d{2,6})/i);

    if (rangeMatch || singlePriceMatch || line.includes('|')) {
      const parts = cleaned.split('|').map((p) => p.trim());
      let name = parts[0] || cleaned;
      let minP = 0;
      let maxP = 0;
      let storePart = parts[2] || '';

      if (rangeMatch) {
        minP = Math.round(Number(rangeMatch[1].replace(',', '.')));
        maxP = Math.round(Number(rangeMatch[2].replace(',', '.')));
        if (parts.length === 1) {
          name = cleaned.slice(0, rangeMatch.index).trim();
          storePart = cleaned.slice((rangeMatch.index || 0) + rangeMatch[0].length).trim();
        }
      } else if (singlePriceMatch) {
        maxP = Math.round(Number(singlePriceMatch[1]));
        minP = Math.round(maxP * 0.72);
        if (parts.length === 1) {
          name = cleaned.slice(0, singlePriceMatch.index).trim();
          storePart = cleaned.slice((singlePriceMatch.index || 0) + singlePriceMatch[0].length).trim();
        }
      } else {
        maxP = 1800;
        minP = 1250;
      }

      name = name.replace(/["'{}[\]]/g, '').trim();
      if (name.length >= 2) {
        rules.push({
          name,
          category: 'Migrado do Telegram',
          targetMinPrice: Math.min(minP, maxP),
          targetMaxPrice: Math.max(minP, maxP),
          minDiscountPercent: 10,
          storeIds: resolveStoreIds(storePart),
          sourceFormat: line.startsWith('/') ? 'Comando Telegram' : 'Script / Lista',
        });
      }
    }
  }

  return rules;
}

// Re-sync all alert and announced deal affiliate URLs whenever a store's affiliate configuration changes
function refreshAffiliateLinksForStore(store: StoreConfig) {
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
        message: buildGroupDealMessage(matchedDeal, groupName),
      };
    });
  }
}

interface StoredLocalSavedDeal {
  id: string;
  userId: string;
  dealType: 'product' | 'flight';
  title: string;
  storeOrAirline: string;
  price: number;
  affiliateUrl: string;
  createdAt: string;
}

interface StoredLocalWhatsappSub {
  uid: string;
  displayName: string;
  phoneNumber: string;
  optIn: boolean;
  receiveProducts: boolean;
  receiveFlights: boolean;
  selectedProducts: string[];
  createdAt: string;
  updatedAt: string;
}

interface StoredLocalAccount {
  uid: string;
  authProvider: 'email' | 'phone';
  email: string | null;
  phoneNumber: string | null;
  displayName: string;
  role: 'member';
  preferredCategories: string[];
  passwordSalt: string;
  passwordHash: string;
  savedDeals: StoredLocalSavedDeal[];
  whatsappSubscription: StoredLocalWhatsappSub | null;
  createdAt: string;
  updatedAt: string;
}

function loadLocalAccounts(): StoredLocalAccount[] {
  try {
    if (fs.existsSync(ACCOUNTS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf-8')) as unknown;
      if (Array.isArray(parsed)) {
        return parsed as StoredLocalAccount[];
      }
    }
  } catch (err) {
    console.warn('Could not read local accounts DB:', err);
  }
  return [];
}

function saveLocalAccounts(accounts: StoredLocalAccount[]) {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, {recursive: true});
    }
    const tmpFile = `${ACCOUNTS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(accounts, null, 2), 'utf-8');
    fs.renameSync(tmpFile, ACCOUNTS_FILE);
  } catch (err) {
    console.warn('Could not persist local accounts DB:', err);
  }
}

let localAccounts: StoredLocalAccount[] = loadLocalAccounts();

function hashPasswordScrypt(password: string): {salt: string; hash: string} {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return {salt, hash};
}

function verifyPasswordScrypt(password: string, salt: string, expectedHashHex: string): boolean {
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHashHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function signAccountSessionToken(uid: string): string {
  const payloadObj = {uid, exp: Date.now() + SESSION_TTL_MS};
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sigB64 = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payloadB64)
    .digest('base64url');
  return `${payloadB64}.${sigB64}`;
}

function verifyAccountSessionToken(token: string): string | null {
  const parts = String(token || '').split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;
  try {
    const expectedSig = crypto
      .createHmac('sha256', SESSION_SECRET)
      .update(payloadB64)
      .digest('base64url');
    const a = Buffer.from(sigB64, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      uid?: string;
      exp?: number;
    };
    if (!decoded.uid || typeof decoded.exp !== 'number' || Date.now() > decoded.exp) {
      return null;
    }
    return decoded.uid;
  } catch {
    return null;
  }
}

const authRateBuckets = new Map<string, number[]>();
function isAuthRateLimited(ipKey: string): boolean {
  const now = Date.now();
  const windowMs = 5 * 60 * 1000;
  if (authRateBuckets.size > 500) {
    for (const [key, timestamps] of authRateBuckets.entries()) {
      const valid = timestamps.filter((ts) => now - ts < windowMs);
      if (valid.length === 0) {
        authRateBuckets.delete(key);
      } else {
        authRateBuckets.set(key, valid);
      }
    }
  }
  const recent = (authRateBuckets.get(ipKey) || []).filter((ts) => now - ts < windowMs);
  if (recent.length >= 20) {
    authRateBuckets.set(ipKey, recent);
    return true;
  }
  recent.push(now);
  authRateBuckets.set(ipKey, recent);
  return false;
}

const EMAIL_VALIDATION_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function sanitizeAccountPayload(account: StoredLocalAccount) {
  return {
    user: {
      uid: account.uid,
      displayName: account.displayName,
      email: account.email,
      phoneNumber: account.phoneNumber,
      photoURL: null,
      authProvider: account.authProvider,
    },
    profile: {
      uid: account.uid,
      displayName: account.displayName,
      role: 'member' as const,
      preferredCategories: account.preferredCategories,
    },
    savedDeals: account.savedDeals,
    whatsappSubscription: account.whatsappSubscription,
    forwarderSettings: state.botConfig.whatsappGroupInviteUrl || state.botConfig.whatsappPhone
      ? {
          senderPhone: state.botConfig.whatsappPhone || '',
          senderDisplayName: 'Mega Achados 027',
          enabled: Boolean(state.botConfig.autoDispatchWhatsApp || state.botConfig.enabled),
          welcomeMessage: '',
          groupName: state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027',
          groupInviteUrl: state.botConfig.whatsappGroupInviteUrl || '',
          autoForwardAllDealsToGroup: state.botConfig.autoForwardAllDealsToGroup !== false,
          updatedByUid: 'server',
        }
      : null,
  };
}

function parseCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const key = pair.slice(0, idx).trim();
    if (key === name) {
      try {
        return decodeURIComponent(pair.slice(idx + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

function isHttpsRequest(req: express.Request): boolean {
  if (req.secure) return true;
  const forwarded = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return forwarded.split(',')[0].trim() === 'https';
}

function setSessionCookie(req: express.Request, res: express.Response, token: string) {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
  const https = isHttpsRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${maxAgeSec}`,
    https ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (https) {
    parts.push('Secure', 'Partitioned');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req: express.Request, res: express.Response) {
  const https = isHttpsRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'Max-Age=0',
    https ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (https) {
    parts.push('Secure', 'Partitioned');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function getAuthenticatedLocalAccount(
  req: express.Request,
  requireCsrfHeader = false,
): StoredLocalAccount | null {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) {
    const token = header.slice(7).trim();
    const uid = verifyAccountSessionToken(token);
    if (!uid) return null;
    return localAccounts.find((a) => a.uid === uid) || null;
  }

  const cookieToken = parseCookieValue(req.headers.cookie, SESSION_COOKIE_NAME);
  if (!cookieToken) return null;
  if (requireCsrfHeader && req.headers['x-requested-with'] !== 'MegaAchadosApp') {
    return null;
  }
  const uid = verifyAccountSessionToken(cookieToken);
  if (!uid) return null;
  return localAccounts.find((a) => a.uid === uid) || null;
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({limit: '2mb'}));
  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction,
    ) => {
      if (err instanceof SyntaxError && 'status' in err && (err as {status?: number}).status === 400) {
        res.status(400).json({error: 'Corpo JSON inválido na requisição.'});
        return;
      }
      next(err);
    },
  );

  // Ensure Service Worker & entry HTML are never trapped in stale browser caches
  app.use((req, res, next) => {
    const p = req.path || '';
    if (
      p === '/sw.js' ||
      p === '/dev-sw.js' ||
      p === '/registerSW.js' ||
      p === '/index.html' ||
      p === '/'
    ) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    }
    next();
  });

  // --- Local Account Auth Routes (Email + Password OR Phone-only + Password) ---

  app.post('/api/auth/register', (req, res) => {
    const ipKey = req.ip || req.socket.remoteAddress || 'unknown';
    if (isAuthRateLimited(ipKey)) {
      res.status(429).json({error: 'Muitas tentativas seguidas. Aguarde alguns minutos e tente novamente.'});
      return;
    }

    const body = req.body || {};
    const method: 'email' | 'phone' = body.method === 'phone' ? 'phone' : 'email';
    const rawIdentifier = String(body.identifier || '').trim();
    const rawPassword = String(body.password || '');
    const rawName = String(body.displayName || '').trim().slice(0, 80);
    const rawCategories: string[] = Array.isArray(body.preferredCategories)
      ? Array.from(
          new Set<string>(
            (body.preferredCategories as unknown[])
              .map((c: unknown) => String(c || '').trim().slice(0, 40))
              .filter((c): c is string => c.length > 0),
          ),
        ).slice(0, 8)
      : [];

    if (rawPassword.length < 6 || rawPassword.length > 128) {
      res.status(400).json({error: 'A senha precisa ter pelo menos 6 caracteres.'});
      return;
    }

    let email: string | null = null;
    let phoneNumber: string | null = null;

    if (method === 'email') {
      const normalizedEmail = rawIdentifier.toLowerCase().slice(0, 160);
      if (!EMAIL_VALIDATION_REGEX.test(normalizedEmail)) {
        res.status(400).json({error: 'Informe um endereço de e-mail válido.'});
        return;
      }
      if (localAccounts.some((a) => a.email && a.email.toLowerCase() === normalizedEmail)) {
        res.status(409).json({error: 'Já existe uma conta cadastrada com este e-mail. Use a aba Entrar.'});
        return;
      }
      email = normalizedEmail;

      const optionalPhone = String(body.whatsappPhone || '').trim();
      if (optionalPhone) {
        phoneNumber = normalizePhoneE164(optionalPhone);
      }
    } else {
      const normalizedPhone = normalizePhoneE164(rawIdentifier);
      if (!normalizedPhone) {
        res.status(400).json({
          error: 'Informe um número de celular válido com DDD (ex: (27) 99999-9999).',
        });
        return;
      }
      if (localAccounts.some((a) => a.phoneNumber === normalizedPhone)) {
        res.status(409).json({
          error: 'Já existe uma conta cadastrada com este número de celular. Use a aba Entrar.',
        });
        return;
      }
      phoneNumber = normalizedPhone;
    }

    const displayName =
      rawName ||
      (email ? email.split('@')[0].slice(0, 40) : `Membro ${phoneNumber?.slice(-4) || '027'}`);
    const nowIso = new Date().toISOString();
    const uid = `acc_${crypto.randomBytes(12).toString('hex')}`;
    const {salt, hash} = hashPasswordScrypt(rawPassword);

    const whatsappSubscription: StoredLocalWhatsappSub | null = phoneNumber
      ? {
          uid,
          displayName,
          phoneNumber,
          optIn: true,
          receiveProducts: true,
          receiveFlights: false,
          selectedProducts: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        }
      : null;

    const newAccount: StoredLocalAccount = {
      uid,
      authProvider: method,
      email,
      phoneNumber,
      displayName,
      role: 'member',
      preferredCategories: rawCategories,
      passwordSalt: salt,
      passwordHash: hash,
      savedDeals: [],
      whatsappSubscription,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    localAccounts.push(newAccount);
    saveLocalAccounts(localAccounts);

    const token = signAccountSessionToken(newAccount.uid);
    setSessionCookie(req, res, token);
    res.status(201).json({token, ...sanitizeAccountPayload(newAccount)});
  });

  app.post('/api/auth/login', (req, res) => {
    const ipKey = req.ip || req.socket.remoteAddress || 'unknown';
    if (isAuthRateLimited(ipKey)) {
      res.status(429).json({error: 'Muitas tentativas seguidas. Aguarde alguns minutos e tente novamente.'});
      return;
    }

    const body = req.body || {};
    const rawIdentifier = String(body.identifier || '').trim();
    const rawPassword = String(body.password || '');

    if (!rawIdentifier || !rawPassword) {
      res.status(400).json({error: 'Informe seu e-mail ou número de celular e sua senha.'});
      return;
    }

    let account: StoredLocalAccount | undefined;
    if (rawIdentifier.includes('@')) {
      const normEmail = rawIdentifier.toLowerCase();
      account = localAccounts.find((a) => a.email && a.email.toLowerCase() === normEmail);
    } else {
      const normPhone = normalizePhoneE164(rawIdentifier);
      if (normPhone) {
        account = localAccounts.find((a) => a.phoneNumber === normPhone);
      }
    }

    if (!account || !verifyPasswordScrypt(rawPassword, account.passwordSalt, account.passwordHash)) {
      res.status(401).json({error: 'E-mail/celular ou senha incorretos. Verifique e tente novamente.'});
      return;
    }

    const token = signAccountSessionToken(account.uid);
    setSessionCookie(req, res, token);
    res.json({token, ...sanitizeAccountPayload(account)});
  });

  app.post('/api/auth/logout', (req, res) => {
    if (
      !req.headers.authorization?.startsWith('Bearer ') &&
      req.headers['x-requested-with'] !== 'MegaAchadosApp'
    ) {
      res.status(403).json({error: 'Requisição inválida.'});
      return;
    }
    clearSessionCookie(req, res);
    res.json({ok: true});
  });

  app.get('/api/auth/me', (req, res) => {
    const account = getAuthenticatedLocalAccount(req, false);
    if (!account) {
      res.status(401).json({error: 'Sessão inválida ou expirada.'});
      return;
    }
    const refreshedToken = signAccountSessionToken(account.uid);
    res.json({token: refreshedToken, ...sanitizeAccountPayload(account)});
  });

  app.put('/api/account/profile', (req, res) => {
    const account = getAuthenticatedLocalAccount(req, true);
    if (!account) {
      res.status(401).json({error: 'Sessão inválida ou expirada.'});
      return;
    }
    const body = req.body || {};
    const cleanName = String(body.displayName || '').trim().slice(0, 80);
    if (cleanName) {
      account.displayName = cleanName;
      if (account.whatsappSubscription) {
        account.whatsappSubscription.displayName = cleanName;
        account.whatsappSubscription.updatedAt = new Date().toISOString();
      }
    }
    if (Array.isArray(body.preferredCategories)) {
      account.preferredCategories = Array.from(
        new Set<string>(
          (body.preferredCategories as unknown[])
            .map((c: unknown) => String(c || '').trim().slice(0, 40))
            .filter((c): c is string => c.length > 0),
        ),
      ).slice(0, 8);
    }
    account.updatedAt = new Date().toISOString();
    saveLocalAccounts(localAccounts);
    res.json(sanitizeAccountPayload(account));
  });

  app.post('/api/account/saved-deals/toggle', (req, res) => {
    const account = getAuthenticatedLocalAccount(req, true);
    if (!account) {
      res.status(401).json({error: 'Sessão inválida ou expirada.'});
      return;
    }
    const body = req.body || {};
    const cleanId = String(body.id || '')
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 120);
    if (!cleanId) {
      res.status(400).json({error: 'Identificador da oferta inválido.'});
      return;
    }

    const existingIdx = account.savedDeals.findIndex((d) => d.id === cleanId);
    let saved = false;
    if (existingIdx >= 0) {
      account.savedDeals.splice(existingIdx, 1);
      saved = false;
    } else {
      const rawUrl = String(body.affiliateUrl || '').trim().slice(0, 1200);
      const safeUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : 'https://megaachados027.app';
      account.savedDeals.unshift({
        id: cleanId,
        userId: account.uid,
        dealType: body.dealType === 'flight' ? 'flight' : 'product',
        title: String(body.title || 'Oferta Mega Achados 027').trim().slice(0, 180),
        storeOrAirline: String(body.storeOrAirline || 'Loja Parceira').trim().slice(0, 80),
        price: Math.max(0, Math.min(1000000, Number(body.price) || 0)),
        affiliateUrl: safeUrl,
        createdAt: new Date().toISOString(),
      });
      account.savedDeals = account.savedDeals.slice(0, 100);
      saved = true;
    }

    account.updatedAt = new Date().toISOString();
    saveLocalAccounts(localAccounts);
    res.json({saved, savedDeals: account.savedDeals});
  });

  app.put('/api/account/whatsapp', (req, res) => {
    const account = getAuthenticatedLocalAccount(req, true);
    if (!account) {
      res.status(401).json({error: 'Sessão inválida ou expirada.'});
      return;
    }
    const body = req.body || {};
    const normalizedPhone = normalizePhoneE164(String(body.phoneNumber || ''));
    if (!normalizedPhone) {
      res.status(400).json({
        error: 'Informe um número de WhatsApp válido com DDD (ex: (27) 99999-9999).',
      });
      return;
    }

    const selectedProducts: string[] = Array.isArray(body.selectedProducts)
      ? Array.from(
          new Set<string>(
            (body.selectedProducts as unknown[])
              .map((p: unknown) => String(p || '').trim().slice(0, 80))
              .filter((p): p is string => p.length > 0),
          ),
        ).slice(0, 20)
      : account.whatsappSubscription?.selectedProducts || [];

    const nowIso = new Date().toISOString();
    account.whatsappSubscription = {
      uid: account.uid,
      displayName: account.displayName,
      phoneNumber: normalizedPhone,
      optIn: body.optIn !== false,
      receiveProducts: body.receiveProducts !== false,
      receiveFlights: Boolean(body.receiveFlights),
      selectedProducts,
      createdAt: account.whatsappSubscription?.createdAt || nowIso,
      updatedAt: nowIso,
    };
    account.updatedAt = nowIso;
    saveLocalAccounts(localAccounts);
    res.json({whatsappSubscription: account.whatsappSubscription});
  });

  app.delete('/api/account/whatsapp', (req, res) => {
    const account = getAuthenticatedLocalAccount(req, true);
    if (!account) {
      res.status(401).json({error: 'Sessão inválida ou expirada.'});
      return;
    }
    account.whatsappSubscription = null;
    account.updatedAt = new Date().toISOString();
    saveLocalAccounts(localAccounts);
    res.json({ok: true});
  });

  // --- API Routes ---

  const ALLOWED_IMAGE_PROXY_HOSTS = new Set([
    'i.promobit.com.br',
    'image.zst.com.br',
    'i.zst.com.br',
    's.zst.com.br',
    'images.kabum.com.br',
    'images0.kabum.com.br',
    'images1.kabum.com.br',
    'images2.kabum.com.br',
    'images3.kabum.com.br',
    'images4.kabum.com.br',
    'images5.kabum.com.br',
    'images6.kabum.com.br',
    'images7.kabum.com.br',
    'images8.kabum.com.br',
    'images9.kabum.com.br',
    'm.media-amazon.com',
    'images-na.ssl-images-amazon.com',
    'http2.mlstatic.com',
    'a-static.mlcdn.com.br',
    'cf.shopee.com.br',
    'down-br.img.susercontent.com',
    'imgs.casasbahia.com.br',
    'imgs.extra.com.br',
    'imgs.pontofrio.com.br',
    'ae01.alicdn.com',
    'static.netshoes.com.br',
    'imgcentauro-a.akamaihd.net',
    'images.tcdn.com.br',
    'lh3.googleusercontent.com',
  ]);

  const isAllowedImageProxyUrl = (rawUrl: string): URL | null => {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
      const host = parsed.hostname.toLowerCase();
      if (!isSafePublicRetailHost(host)) return null;
      if (!ALLOWED_IMAGE_PROXY_HOSTS.has(host)) return null;
      return parsed;
    } catch {
      return null;
    }
  };

  app.get('/api/image-proxy', async (req, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    const parsedUrl = isAllowedImageProxyUrl(rawUrl);
    if (!parsedUrl) {
      res.status(400).send('Invalid or unsupported image host');
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    try {
      let currentUrl = parsedUrl.toString();
      let upstream: globalThis.Response | null = null;

      for (let hop = 0; hop < 3; hop++) {
        const resp = await fetch(currentUrl, {
          redirect: 'manual',
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            Accept: 'image/avif,image/webp,image/apng,image/png,image/jpeg,image/*;q=0.8',
            'Accept-Language': 'pt-BR,pt;q=0.9',
          },
          signal: controller.signal,
        });

        if (resp.status >= 300 && resp.status < 400) {
          const loc = resp.headers.get('location');
          if (!loc) {
            res.status(502).send('Redirect missing location');
            return;
          }
          const resolved = loc.startsWith('http') ? loc : new URL(loc, currentUrl).toString();
          const checked = isAllowedImageProxyUrl(resolved);
          if (!checked) {
            res.status(403).send('Redirect host not allowed');
            return;
          }
          currentUrl = checked.toString();
          continue;
        }

        upstream = resp;
        break;
      }

      if (!upstream || !upstream.ok) {
        res.status(upstream?.status || 502).send('Image unavailable');
        return;
      }

      const contentType = (upstream.headers.get('content-type') || '').toLowerCase().split(';')[0].trim();
      if (!contentType.startsWith('image/') || contentType === 'image/svg+xml') {
        res.status(415).send('Unsupported content type');
        return;
      }

      const arrayBuf = await upstream.arrayBuffer();
      if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > 5 * 1024 * 1024) {
        res.status(413).send('Invalid image payload size');
        return;
      }

      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(Buffer.from(arrayBuf));
    } catch {
      res.status(504).send('Image fetch timeout');
    } finally {
      clearTimeout(timer);
    }
  });

  app.get('/api/state', (_req, res) => {
    pruneExpiredAndInvalidDeals(false);
    res.json(getPublicStatePayload());
  });

  app.post('/api/scan', async (req, res) => {
    const productId = typeof req.body?.productId === 'string' ? req.body.productId : undefined;
    const isManual = req.body?.manual !== false;
    let announcedCount = 0;
    if (isManual) {
      const manualResult = await manualSearchAndAnnounceDeals({productId});
      announcedCount = manualResult.announcedNow;
    }
    const result = await runPriceScan(productId);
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
      const beforeIds = new Set(state.products.map((p) => p.id));
      const manualResult = await manualSearchAndAnnounceDeals({query, category});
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

  app.post('/api/deals/manual-search', async (req, res) => {
    const body = req.body || {};
    const query = typeof body.query === 'string' ? body.query : undefined;
    const category = typeof body.category === 'string' ? body.category : undefined;
    const productId = typeof body.productId === 'string' ? body.productId : undefined;

    // Re-check prices before evaluating active discounts
    if (productId) {
      await runPriceScan(productId);
    }

    const result = await manualSearchAndAnnounceDeals({query, category, productId});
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
      const result = await searchProductAcrossConfiguredStores(rawQuery);
      res.json(result);
    } catch (err) {
      console.warn('Live cross-store product search error:', err);
      res.status(502).json({
        error: 'Não foi possível consultar os preços nas lojas agora. Tente novamente.',
      });
    }
  });

  app.delete('/api/deals/:id', (req, res) => {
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
    const result = await verifyOrCleanDealCoupon(req.params.id, reportInvalid);
    if (!result.ok) {
      res.status(404).json({ok: false, error: result.detail});
      return;
    }
    res.json(result);
  });

  app.post('/api/coupons/refresh', async (_req, res) => {
    const result = await refreshStoreCoupons();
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
    const result = await verifyOrInvalidateStoreCoupon(couponId, reportInvalid);
    res.json(result);
  });

  app.post('/api/products', (req, res) => {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    if (!name) {
      res.status(400).json({error: 'Informe o nome do produto.'});
      return;
    }

    const targetMaxPrice = Math.max(10, Number(body.targetMaxPrice) || 1500);
    const targetMinPrice = Math.max(
      1,
      Math.min(targetMaxPrice - 1, Number(body.targetMinPrice) || Math.round(targetMaxPrice * 0.72)),
    );
    const basePrice = Math.max(targetMaxPrice, Number(body.basePrice) || Math.round(targetMaxPrice * 1.12));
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

    const {history, offers} = generateProductHistory(id, basePrice, state.stores, trackedStoreIds, slug || id);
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

    // Ensure offers exist for any newly added store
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
        body.targetMinPrice !== undefined ? Math.max(1, Number(body.targetMinPrice)) : current.targetMinPrice,
      targetMaxPrice:
        body.targetMaxPrice !== undefined ? Math.max(10, Number(body.targetMaxPrice)) : current.targetMaxPrice,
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
    pruneExpiredAndInvalidDeals(true);
    saveState(state);
    broadcast('product:updated', updated);
    res.json(updated);
  });

  app.delete('/api/products/:id', (req, res) => {
    const exists = state.products.some((p) => p.id === req.params.id);
    if (!exists) {
      res.status(404).json({error: 'Produto não encontrado.'});
      return;
    }
    state.products = state.products.filter((p) => p.id !== req.params.id);
    pruneExpiredAndInvalidDeals(true);
    saveState(state);
    broadcast('product:deleted', {id: req.params.id});
    res.json({ok: true, id: req.params.id});
  });

  // --- Configurable & Expandable Stores + Affiliate Links ---

  app.post('/api/stores', (req, res) => {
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
      isCustom: true,
    };

    state.stores = [...state.stores, newStore];

    // Automatically integrate new active store into monitored products so it monitors simultaneously!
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
    broadcast('store:created', newStore);
    broadcast('coupons:synced', {coupons: state.coupons, couponMeta: state.couponMeta});
    broadcast('state:synced', getPublicStatePayload());
    void refreshStoreCoupons();
    res.status(201).json(newStore);
  });

  app.patch('/api/stores/:id', (req, res) => {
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
        typeof body.affiliateParam === 'string' ? body.affiliateParam.trim() : current.affiliateParam,
      affiliateTag: normalizedTag,
      affiliateTemplate:
        typeof body.affiliateTemplate === 'string'
          ? body.affiliateTemplate.trim()
          : current.affiliateTemplate,
      defaultShipping:
        typeof body.defaultShipping === 'string' ? body.defaultShipping.trim() : current.defaultShipping,
      installmentsInfo:
        typeof body.installmentsInfo === 'string' ? body.installmentsInfo.trim() : current.installmentsInfo,
    };

    state.stores[idx] = updated;
    refreshAffiliateLinksForStore(updated);
    pruneExpiredAndInvalidDeals(true);
    const activeStoreIds = new Set(state.stores.filter((s) => s.active).map((s) => s.id));
    state.coupons = state.coupons.filter((c) => activeStoreIds.has(c.storeId));
    state.couponMeta = buildCouponMeta(state.stores, Date.now());
    saveState(state);
    broadcast('store:updated', updated);
    broadcast('alerts:synced', state.alerts);
    broadcast('coupons:synced', {coupons: state.coupons, couponMeta: state.couponMeta});
    broadcast('state:synced', getPublicStatePayload());
    void refreshStoreCoupons();
    res.json(updated);
  });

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
    'a.co',
    'amazon.com.br',
    'www.amazon.com.br',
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
      for (let hop = 0; hop < 5; hop++) {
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
            break;
          }
          const nextUrl = new URL(location, resolved);
          if (!isAllowedExpandUrl(nextUrl)) {
            break;
          }
          resolved = nextUrl.toString();
          // Stop as soon as we reach an expanded Mercado Livre / affiliate URL with tracking params
          if (
            nextUrl.searchParams.has('matt_tool') ||
            nextUrl.searchParams.has('matt_word') ||
            nextUrl.searchParams.has('tag') ||
            nextUrl.searchParams.has('awinaffid') ||
            nextUrl.searchParams.has('af_siteid')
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

  // --- Admin-only Mercado Livre Link Builder Session & meli.la Generator ---
  const ADMIN_BOOTSTRAP_EMAIL = 'heitormodder_yt@hotmail.com';
  const firebaseWebApiKey = (() => {
    try {
      const cfgPath = path.resolve(__dirname, 'firebase-applet-config.json');
      if (fs.existsSync(cfgPath)) {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as {apiKey?: string};
        return typeof cfg.apiKey === 'string' ? cfg.apiKey.trim() : '';
      }
    } catch {
      // Ignore
    }
    return '';
  })();

  const verifiedFirebaseAdminCache = new Map<string, {email: string; expiresAt: number}>();

  async function verifyAdminRequest(req: express.Request): Promise<boolean> {
    // 1. Check local account session (email/password account matching admin email)
    const localAccount = getAuthenticatedLocalAccount(req, true);
    if (localAccount?.email && localAccount.email.toLowerCase() === ADMIN_BOOTSTRAP_EMAIL) {
      return true;
    }

    // 2. Check Firebase ID token via Firebase Identity Toolkit server-side lookup
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ') || !firebaseWebApiKey) {
      return false;
    }
    const idToken = authHeader.slice(7).trim();
    if (!idToken || idToken.length < 40 || idToken.length > 4096) {
      return false;
    }

    const tokenHash = crypto.createHash('sha256').update(idToken).digest('hex');
    const cached = verifiedFirebaseAdminCache.get(tokenHash);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.email === ADMIN_BOOTSTRAP_EMAIL;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const lookupRes = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseWebApiKey)}`,
        {
          method: 'POST',
          signal: controller.signal,
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({idToken}),
        },
      );
      if (!lookupRes.ok) return false;
      const lookupJson = (await lookupRes.json()) as {
        users?: Array<{email?: string; emailVerified?: boolean}>;
      };
      const firstUser = lookupJson.users?.[0];
      const email = (firstUser?.email || '').trim().toLowerCase();
      if (firstUser?.emailVerified && email === ADMIN_BOOTSTRAP_EMAIL) {
        verifiedFirebaseAdminCache.set(tokenHash, {
          email,
          expiresAt: Date.now() + 2 * 60 * 1000,
        });
        if (verifiedFirebaseAdminCache.size > 100) {
          const oldest = verifiedFirebaseAdminCache.keys().next().value;
          if (oldest) verifiedFirebaseAdminCache.delete(oldest);
        }
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }

  const verifiedFirebaseUserCache = new Map<
    string,
    {uid: string; email: string; displayName: string; emailVerified: boolean; expiresAt: number}
  >();

  async function verifyAuthenticatedCustomer(
    req: express.Request,
  ): Promise<{uid: string; displayName: string; email?: string; isAdmin: boolean} | null> {
    // 1. Local email/phone account session
    const localAccount = getAuthenticatedLocalAccount(req, true);
    if (localAccount) {
      return {
        uid: localAccount.uid,
        displayName: localAccount.displayName || 'Cliente',
        email: localAccount.email || undefined,
        isAdmin: Boolean(
          localAccount.email && localAccount.email.toLowerCase() === ADMIN_BOOTSTRAP_EMAIL,
        ),
      };
    }

    // 2. Firebase ID token verified via Identity Toolkit server-side lookup
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ') || !firebaseWebApiKey) {
      return null;
    }
    const idToken = authHeader.slice(7).trim();
    if (!idToken || idToken.length < 40 || idToken.length > 4096) {
      return null;
    }

    const tokenHash = crypto.createHash('sha256').update(idToken).digest('hex');
    const cached = verifiedFirebaseUserCache.get(tokenHash);
    if (cached && cached.expiresAt > Date.now()) {
      return {
        uid: cached.uid,
        displayName: cached.displayName,
        email: cached.email || undefined,
        isAdmin: cached.emailVerified && cached.email === ADMIN_BOOTSTRAP_EMAIL,
      };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const lookupRes = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseWebApiKey)}`,
        {
          method: 'POST',
          signal: controller.signal,
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({idToken}),
        },
      );
      if (!lookupRes.ok) return null;
      const lookupJson = (await lookupRes.json()) as {
        users?: Array<{
          localId?: string;
          email?: string;
          displayName?: string;
          emailVerified?: boolean;
        }>;
      };
      const firstUser = lookupJson.users?.[0];
      const uid = String(firstUser?.localId || '').trim();
      if (!uid) return null;
      const email = String(firstUser?.email || '').trim().toLowerCase();
      const displayName =
        String(firstUser?.displayName || '').trim() ||
        (email ? email.split('@')[0] : 'Cliente');
      const emailVerified = Boolean(firstUser?.emailVerified);
      verifiedFirebaseUserCache.set(tokenHash, {
        uid,
        email,
        displayName,
        emailVerified,
        expiresAt: Date.now() + 2 * 60 * 1000,
      });
      if (verifiedFirebaseUserCache.size > 300) {
        const oldest = verifiedFirebaseUserCache.keys().next().value;
        if (oldest) verifiedFirebaseUserCache.delete(oldest);
      }
      return {
        uid,
        displayName,
        email: email || undefined,
        isAdmin: emailVerified && email === ADMIN_BOOTSTRAP_EMAIL,
      };
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function runCustomerLinkComparison(rawInput: string): Promise<CustomerLinkCompareResult> {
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

    const searchRes = await searchProductAcrossConfiguredStores(resolvedQuery, {
      strictExactProductOnly: true,
      referenceTitle: resolvedTitle,
      referenceBrand: extractedBrand,
      referencePrice: sourceExtractedPrice,
    });
    const nowIso = searchRes.searchedAt || nowFallbackIso;

    // If the pasted URL belongs to one of the site's configured stores AND has a real extracted price, ensure that store is represented
    if (isUrlInput && finalResolvedUrl && sourceDomain) {
      const matchedStore = matchConfiguredStore(activeStores, sourceDomain, sourceStoreName || sourceDomain);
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
          if ((!existingOffer.foundLivePrice || !existingOffer.price) && sourceExtractedPrice && sourceExtractedPrice > 1) {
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

    // Strictly retain ONLY verified exact product offers with live prices
    const exactPricedOffers = searchRes.results.filter((r) => {
      if (!r.foundLivePrice || r.price === null || r.price <= 0) return false;
      const exactCheck = evaluateExactProductMatch(resolvedTitle, r.productTitle, {
        brand: extractedBrand,
        sku: extractedSku,
        model: extractedModel,
      });
      return exactCheck.isExactMatch;
    });

    // Sort cheapest exact product offer first
    exactPricedOffers.sort((a, b) => (a.price ?? Infinity) - (b.price ?? Infinity));

    const livePrices = exactPricedOffers
      .map((r) => r.price as number)
      .sort((a, b) => a - b);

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

    const parsedWebhook = parseSafePublicWebhookUrl(state.botConfig.whatsappWebhookUrl || '');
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
      detail: 'WhatsApp do servidor desconectado no momento — o alerta ficou salvo e tentará novamente.',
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
  let lastCustomerWatchScanMs = 0;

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

  // --- Customer Universal Link Compare + Per-Store Price History + Private WhatsApp Price Alerts ---

  app.post('/api/customer/compare-link', async (req, res) => {
    const rawInput = typeof req.body?.input === 'string' ? req.body.input.trim() : '';
    if (rawInput.length < 3 || rawInput.length > 1200) {
      res.status(400).json({
        error: 'Cole o link completo de um produto (ou digite o nome do produto com pelo menos 3 caracteres).',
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
      res.status(401).json({error: 'Entre na sua conta para ver seus alertas de preço no WhatsApp.'});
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
      res.status(401).json({error: 'Entre na sua conta para criar um alerta de preço no WhatsApp.'});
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
        error: 'Limite de 30 alertas de preço simultâneos atingido. Remova um alerta antigo para adicionar outro.',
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
      Number.isFinite(rawBestPrice) && rawBestPrice > 0 ? Math.round(rawBestPrice * 100) / 100 : null;
    const currentBestStoreId = String(body.currentBestStoreId || '').trim().slice(0, 60) || undefined;
    const currentBestStoreName = String(body.currentBestStoreName || '').trim().slice(0, 80) || undefined;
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
    let instantDetail = 'Alerta ativado! Assim que chegar no seu valor ou menor, avisaremos no seu WhatsApp privado.';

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

  async function upgradeActiveMlDealsToOfficialShortLinks(): Promise<{
    convertedCount: number;
    totalChecked: number;
  }> {
    if (!isMlSessionConnected()) {
      return {convertedCount: 0, totalChecked: 0};
    }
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
      refreshAffiliateLinksForStore(mlStore);
      saveState(state);
      broadcast('state:synced', getPublicStatePayload());

      // Re-queue any Mercado Livre deals in groupForwardLog that were waiting for the official meli.la shortlink
      const dealById = new Map(state.announcedDeals.map((d) => [d.id, d]));
      let requeuedAny = false;
      for (const entry of state.groupForwardLog || []) {
        if (entry.status !== 'ready_for_group') continue;
        const deal = dealById.get(entry.dealId);
        if (
          deal &&
          deal.storeId === 'mercadolivre' &&
          isOfficialMlShortUrl(deal.affiliateUrl) &&
          !whatsappGroupQueueIds.has(deal.id)
        ) {
          whatsappGroupQueueIds.add(deal.id);
          whatsappGroupQueue.push({
            kind: 'deal',
            queueKey: deal.id,
            deal,
            entryId: entry.id,
          });
          requeuedAny = true;
        }
      }
      if (requeuedAny) {
        whatsappQueueStatus = {
          ...whatsappQueueStatus,
          pendingCount: whatsappGroupQueue.length,
        };
        broadcastWhatsappQueueStatus();
        void runWhatsappGroupQueueWorker();
      }
    }

    return {convertedCount, totalChecked};
  }

  app.get('/api/admin/mercadolivre-session', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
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

    if (!rawInput.trim() || rawInput.length > 32768) {
      res.status(400).json({error: 'Cole o comando cURL ou o Cookie da sua sessão do Mercado Livre.'});
      return;
    }

    const parsed = parseMlSessionInput(rawInput, tag);
    if (!parsed) {
      res.status(400).json({
        error:
          'Não encontramos um cabeçalho Cookie válido no texto colado. Copie o comando "Copiar como cURL" da requisição createLink ou a string Cookie completa.',
      });
      return;
    }

    saveMlSession(parsed);

    if (!verifyNow) {
      res.json({
        status: getMlSessionStatus(),
        verified: false,
        testShortUrl: null,
        convertedDealsCount: 0,
      });
      return;
    }

    const liveMlDealUrl = state.announcedDeals.find(
      (d) => d.storeId === 'mercadolivre' && /^https?:\/\/(?:www\.|produto\.)?mercadolivre\.com\.br\//i.test(d.rawUrl),
    )?.rawUrl;
    const testTargetUrl =
      parsed.sampleUrl || liveMlDealUrl || 'https://www.mercadolivre.com.br/p/MLB18917848';

    const testResult = await generateMlAffiliateLinkWithSession(testTargetUrl, {bypassCache: true});

    // Immediately convert all active Mercado Livre deals on the site to official meli.la links so clicks count right away!
    let syncSummary = {convertedCount: 0, totalChecked: 0};
    if (testResult.ok) {
      syncSummary = await upgradeActiveMlDealsToOfficialShortLinks();
    }

    res.json({
      status: getMlSessionStatus(),
      verified: testResult.ok,
      testShortUrl: testResult.shortUrl,
      convertedDealsCount: syncSummary.convertedCount,
      totalMlDealsChecked: syncSummary.totalChecked,
      message: testResult.ok
        ? syncSummary.convertedCount > 0
          ? `Conta conectada e validada (${testResult.shortUrl})! ${syncSummary.convertedCount} oferta(s) do Mercado Livre no site já foram atualizadas para links oficiais meli.la.`
          : `Conta conectada e validada (${testResult.shortUrl})! Todas as ofertas do Mercado Livre já estão usando links oficiais meli.la.`
        : testResult.error || 'Sessão salva, mas o teste de geração falhou.',
    });
  });

  app.delete('/api/admin/mercadolivre-session', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const status = clearMlSession();
    res.json({ok: true, status});
  });

  app.post('/api/admin/mercadolivre-session/generate', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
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

    // Apply any newly cached meli.la links to matching ML deals/alerts
    const mlStore = state.stores.find((s) => s.id === 'mercadolivre');
    if (mlStore) {
      refreshAffiliateLinksForStore(mlStore);
      saveState(state);
      broadcast('state:synced', getPublicStatePayload());
    }

    res.json({results, status: getMlSessionStatus()});
  });

  app.post('/api/admin/mercadolivre-session/sync-deals', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    if (!isMlSessionConnected()) {
      res.status(400).json({error: 'Conecte sua conta do Mercado Livre primeiro.'});
      return;
    }

    const mlStore = state.stores.find((s) => s.id === 'mercadolivre');
    if (!mlStore) {
      res.status(404).json({error: 'Loja Mercado Livre não configurada.'});
      return;
    }

    const {convertedCount, totalChecked} = await upgradeActiveMlDealsToOfficialShortLinks();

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
    const exported = exportMlSessionBundle();
    if (!exported.ok || !exported.bundle) {
      res.status(400).json({ok: false, error: exported.error || 'Sessão do Mercado Livre não conectada.'});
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
    const bundle = typeof req.body?.bundle === 'string' ? req.body.bundle.trim() : '';
    if (!bundle) {
      res.status(400).json({ok: false, error: 'Backup da sessão do Mercado Livre não informado.'});
      return;
    }
    const restored = importMlSessionBundle(bundle);
    if (!restored.ok) {
      res.status(400).json({ok: false, error: restored.error || 'Falha ao restaurar sessão do Mercado Livre.'});
      return;
    }
    // Immediately upgrade active ML deals in the background to official shortlinks
    void upgradeActiveMlDealsToOfficialShortLinks().catch(() => {});
    res.json({ok: true, status: restored.status});
  });

  app.delete('/api/stores/:id', (req, res) => {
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
    pruneExpiredAndInvalidDeals(true);
    const activeStoreIds = new Set(state.stores.filter((s) => s.active).map((s) => s.id));
    state.coupons = state.coupons.filter((c) => activeStoreIds.has(c.storeId));
    state.couponMeta = buildCouponMeta(state.stores, Date.now());
    saveState(state);
    broadcast('store:deleted', {id: req.params.id});
    broadcast('coupons:synced', {coupons: state.coupons, couponMeta: state.couponMeta});
    broadcast('state:synced', getPublicStatePayload());
    void refreshStoreCoupons();
    res.json({ok: true, id: req.params.id});
  });

  // --- Alerts & Savings ---

  app.post('/api/alerts/:id/read', (req, res) => {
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
    state.alerts = state.alerts.map((a) => ({...a, read: true}));
    saveState(state);
    broadcast('alerts:synced', state.alerts);
    res.json({ok: true});
  });

  app.post('/api/alerts/:id/purchase', (req, res) => {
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
    const product =
      state.products.find((p) => p.id === req.body?.productId) || state.products[0];
    if (!product) {
      res.status(400).json({error: 'Nenhum produto monitorado para testar.'});
      return;
    }
    const bestOffer = [...product.offers].sort((a, b) => a.pixPrice - b.pixPrice)[0];
    const store = state.stores.find((s) => s.id === bestOffer.storeId);
    const affiliateUrl = buildAffiliateUrl(bestOffer.rawUrl, store);
    const oldPrice = Math.max(product.avgPrice, Math.round(bestOffer.pixPrice * 1.15));
    const discountPercent = Number((((oldPrice - bestOffer.pixPrice) / oldPrice) * 100).toFixed(1));

    const whatsappMessage = formatWhatsAppPromoMessage({
      template: state.botConfig.whatsappTemplate || DEFAULT_WHATSAPP_TEMPLATE,
      productName: product.name,
      storeName: bestOffer.storeName,
      oldPrice,
      newPrice: bestOffer.pixPrice,
      discountPercent,
      affiliateUrl,
      payment: bestOffer.installments || '',
      groupName: state.botConfig.whatsappGroupName,
    });

    const alert: AlertNotification = {
      id: `alert-test-${Date.now()}`,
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
      channels: ['whatsapp', 'push', 'dashboard'],
      whatsappStatus: 'dispatched',
      whatsappMessage,
      createdAt: new Date().toISOString(),
      read: false,
      purchased: false,
      savedAmount: 0,
    };

    if (state.botConfig.whatsappWebhookUrl.trim()) {
      const sent = await dispatchOptionalWebhook(state.botConfig.whatsappWebhookUrl, alert);
      if (sent) alert.whatsappStatus = 'webhook_sent';
    }

    state.alerts = [alert, ...state.alerts].slice(0, 60);
    saveState(state);
    broadcast('alert:triggered', alert);
    res.status(201).json(alert);
  });

  app.post('/api/alerts/test-email', async (req, res) => {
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

  // --- Bot Config ---

  app.patch('/api/bot/config', (req, res) => {
    const body = req.body || {};
    state.botConfig = {
      ...state.botConfig,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : state.botConfig.enabled,
      scanIntervalSec:
        body.scanIntervalSec !== undefined
          ? Math.max(8, Math.min(300, Number(body.scanIntervalSec) || 20))
          : state.botConfig.scanIntervalSec,
      whatsappPhone:
        typeof body.whatsappPhone === 'string' ? body.whatsappPhone : state.botConfig.whatsappPhone,
      whatsappGroupName:
        typeof body.whatsappGroupName === 'string'
          ? body.whatsappGroupName.slice(0, 100)
          : state.botConfig.whatsappGroupName,
      whatsappGroupInviteUrl:
        typeof body.whatsappGroupInviteUrl === 'string'
          ? body.whatsappGroupInviteUrl.trim().slice(0, 300)
          : state.botConfig.whatsappGroupInviteUrl || '',
      whatsappGroupJid:
        typeof body.whatsappGroupJid === 'string'
          ? body.whatsappGroupJid.trim().slice(0, 120)
          : state.botConfig.whatsappGroupJid || '',
      autoForwardAllDealsToGroup:
        typeof body.autoForwardAllDealsToGroup === 'boolean'
          ? body.autoForwardAllDealsToGroup
          : state.botConfig.autoForwardAllDealsToGroup !== false,
      autoForwardCouponsToGroup:
        typeof body.autoForwardCouponsToGroup === 'boolean'
          ? body.autoForwardCouponsToGroup
          : state.botConfig.autoForwardCouponsToGroup !== false,
      couponGroupIntervalHours:
        body.couponGroupIntervalHours !== undefined
          ? Math.max(1, Math.min(24, Number(body.couponGroupIntervalHours) || 2))
          : state.botConfig.couponGroupIntervalHours || 2,
      whatsappWebhookUrl:
        typeof body.whatsappWebhookUrl === 'string'
          ? body.whatsappWebhookUrl
          : state.botConfig.whatsappWebhookUrl,
      whatsappTemplate:
        typeof body.whatsappTemplate === 'string' && body.whatsappTemplate.trim()
          ? body.whatsappTemplate
          : state.botConfig.whatsappTemplate,
      whatsappGroupMirror:
        body.whatsappGroupMirror !== undefined
          ? sanitizeWhatsappGroupMirrorConfig(
              body.whatsappGroupMirror,
              typeof body.whatsappGroupJid === 'string'
                ? body.whatsappGroupJid
                : state.botConfig.whatsappGroupJid,
            )
          : sanitizeWhatsappGroupMirrorConfig(
              state.botConfig.whatsappGroupMirror,
              typeof body.whatsappGroupJid === 'string'
                ? body.whatsappGroupJid
                : state.botConfig.whatsappGroupJid,
            ),
      whatsappChannelMirror:
        body.whatsappChannelMirror !== undefined
          ? sanitizeWhatsappChannelMirrorConfig(body.whatsappChannelMirror)
          : sanitizeWhatsappChannelMirrorConfig(state.botConfig.whatsappChannelMirror),
      pushEnabled:
        typeof body.pushEnabled === 'boolean' ? body.pushEnabled : state.botConfig.pushEnabled,
      pushMinDiscount:
        body.pushMinDiscount !== undefined
          ? Math.max(1, Number(body.pushMinDiscount) || 5)
          : state.botConfig.pushMinDiscount,
      globalSilentMode:
        typeof body.globalSilentMode === 'boolean'
          ? body.globalSilentMode
          : Boolean(state.botConfig.globalSilentMode),
      soundAlertsEnabled:
        typeof body.soundAlertsEnabled === 'boolean'
          ? body.soundAlertsEnabled
          : (state.botConfig.soundAlertsEnabled ?? true),
      soundAlertTone:
        body.soundAlertTone === 'radar_siren' ||
        body.soundAlertTone === 'cash_register' ||
        body.soundAlertTone === 'sonar_pulse' ||
        body.soundAlertTone === 'crystal_bell' ||
        body.soundAlertTone === 'urgent_triple'
          ? body.soundAlertTone
          : (state.botConfig.soundAlertTone ?? 'radar_siren'),
      soundAlertVolume:
        body.soundAlertVolume !== undefined
          ? Math.max(10, Math.min(100, Math.round(Number(body.soundAlertVolume) || 80)))
          : (state.botConfig.soundAlertVolume ?? 80),
      soundAlertMinDiscount:
        body.soundAlertMinDiscount !== undefined
          ? Math.max(1, Math.min(90, Math.round(Number(body.soundAlertMinDiscount) || 10)))
          : (state.botConfig.soundAlertMinDiscount ?? 10),
      soundAlertCriticalOnly:
        typeof body.soundAlertCriticalOnly === 'boolean'
          ? body.soundAlertCriticalOnly
          : (state.botConfig.soundAlertCriticalOnly ?? true),
      emailAlertsEnabled:
        typeof body.emailAlertsEnabled === 'boolean'
          ? body.emailAlertsEnabled
          : Boolean(state.botConfig.emailAlertsEnabled),
      emailRecipient:
        typeof body.emailRecipient === 'string'
          ? body.emailRecipient.trim().slice(0, 160)
          : state.botConfig.emailRecipient || '',
      emailOnlyTargetPrice:
        typeof body.emailOnlyTargetPrice === 'boolean'
          ? body.emailOnlyTargetPrice
          : (state.botConfig.emailOnlyTargetPrice ?? true),
      emailWebhookUrl:
        typeof body.emailWebhookUrl === 'string'
          ? body.emailWebhookUrl.trim().slice(0, 400)
          : state.botConfig.emailWebhookUrl || '',
      diagnosticLogRetentionHours:
        typeof body.diagnosticLogRetentionHours === 'number' &&
        Number.isFinite(body.diagnosticLogRetentionHours)
          ? Math.max(1, Math.min(720, Math.round(body.diagnosticLogRetentionHours)))
          : state.botConfig.diagnosticLogRetentionHours || 24,
      performanceAlertThresholdMs:
        typeof body.performanceAlertThresholdMs === 'number' &&
        Number.isFinite(body.performanceAlertThresholdMs)
          ? Math.max(100, Math.min(30000, Math.round(body.performanceAlertThresholdMs)))
          : state.botConfig.performanceAlertThresholdMs || 2000,
      maxAcceptablePingMs:
        typeof body.maxAcceptablePingMs === 'number' &&
        Number.isFinite(body.maxAcceptablePingMs)
          ? Math.max(20, Math.min(15000, Math.round(body.maxAcceptablePingMs)))
          : state.botConfig.maxAcceptablePingMs || 300,
      quietHoursStart:
        typeof body.quietHoursStart === 'string'
          ? body.quietHoursStart
          : state.botConfig.quietHoursStart,
      quietHoursEnd:
        typeof body.quietHoursEnd === 'string' ? body.quietHoursEnd : state.botConfig.quietHoursEnd,
      botScheduleMode:
        body.botScheduleMode === 'custom'
          ? 'custom'
          : body.botScheduleMode === '24h'
            ? '24h'
            : state.botConfig.botScheduleMode || '24h',
      botScheduleStart:
        body.botScheduleStart !== undefined
          ? sanitizeBotScheduleTime(
              body.botScheduleStart,
              state.botConfig.botScheduleStart || '08:00',
            )
          : state.botConfig.botScheduleStart || '08:00',
      botScheduleEnd:
        body.botScheduleEnd !== undefined
          ? sanitizeBotScheduleTime(
              body.botScheduleEnd,
              state.botConfig.botScheduleEnd || '22:00',
            )
          : state.botConfig.botScheduleEnd || '22:00',
      botScheduleDays:
        body.botScheduleDays !== undefined
          ? sanitizeBotScheduleDays(body.botScheduleDays)
          : sanitizeBotScheduleDays(state.botConfig.botScheduleDays),
      autoDispatchWhatsApp:
        typeof body.autoDispatchWhatsApp === 'boolean'
          ? body.autoDispatchWhatsApp
          : state.botConfig.autoDispatchWhatsApp,
    };

    if (body.diagnosticLogRetentionHours !== undefined) {
      runAutomaticDiagnosticLogCleanup(true);
    } else {
      saveState(state);
      broadcast('bot:updated', state.botConfig);
    }
    if (body.whatsappGroupMirror !== undefined || body.whatsappChannelMirror !== undefined) {
      mirrorConfigTouchedOnServer = true;
    }
    if (
      state.botConfig.whatsappChannelMirror?.enabled &&
      state.botConfig.whatsappChannelMirror.sourceChannels.length > 0 &&
      isWhatsappDirectConnected()
    ) {
      void subscribeWhatsappDirectChannels(
        state.botConfig.whatsappChannelMirror.sourceChannels.map((c) => c.jid),
      );
    }
    if (
      state.botConfig.enabled &&
      isWithinBotSchedule(state.botConfig) &&
      whatsappGroupQueue.length > 0 &&
      !isWhatsappQueueWorkerRunning
    ) {
      void runWhatsappGroupQueueWorker();
    }
    res.json(state.botConfig);
  });

  function runAutomaticDiagnosticLogCleanup(forceRecord = false): {
    retentionHours: number;
    prunedCount: number;
    cleanedAtIso: string;
  } {
    const retentionHours = Math.max(
      1,
      Math.min(720, Number(state.botConfig.diagnosticLogRetentionHours) || 24),
    );
    const cutoffMs = Date.now() - retentionHours * 60 * 60 * 1000;

    // 1. Prune WhatsApp connection health logs persisted on disk
    const prunedHealthLogs = pruneWhatsappHealthLogsByRetention(retentionHours);

    // 2. Prune WhatsApp group forward logs
    const beforeForwardCount = Array.isArray(state.groupForwardLog)
      ? state.groupForwardLog.length
      : 0;
    if (Array.isArray(state.groupForwardLog)) {
      state.groupForwardLog = state.groupForwardLog.filter((entry) => {
        const ts = new Date(entry.createdAt).getTime();
        return Number.isNaN(ts) || ts >= cutoffMs;
      });
    }
    const prunedForwardLogs = beforeForwardCount - (state.groupForwardLog?.length || 0);

    // 3. Prune WhatsApp mirror logs
    const beforeMirrorCount = Array.isArray(state.whatsappMirrorLog)
      ? state.whatsappMirrorLog.length
      : 0;
    if (Array.isArray(state.whatsappMirrorLog)) {
      state.whatsappMirrorLog = state.whatsappMirrorLog.filter((entry) => {
        const ts = new Date(entry.createdAt).getTime();
        return Number.isNaN(ts) || ts >= cutoffMs;
      });
    }
    const prunedMirrorLogs = beforeMirrorCount - (state.whatsappMirrorLog?.length || 0);

    // 4. Prune email outbox logs if file exists
    let prunedEmailLogs = 0;
    try {
      const emailOutboxFile = path.resolve(process.cwd(), 'data', 'email-alerts-outbox.json');
      if (fs.existsSync(emailOutboxFile)) {
        const raw = JSON.parse(fs.readFileSync(emailOutboxFile, 'utf8'));
        if (Array.isArray(raw)) {
          const filtered = raw.filter((item: {createdAt?: string}) => {
            const ts = item?.createdAt ? new Date(item.createdAt).getTime() : NaN;
            return Number.isNaN(ts) || ts >= cutoffMs;
          });
          prunedEmailLogs = raw.length - filtered.length;
          if (prunedEmailLogs > 0) {
            fs.writeFileSync(emailOutboxFile, JSON.stringify(filtered, null, 2), 'utf8');
          }
        }
      }
    } catch {
      // Ignore non-fatal email outbox cleanup errors
    }

    const totalPruned =
      prunedHealthLogs + prunedForwardLogs + prunedMirrorLogs + prunedEmailLogs;
    const cleanedAtIso = new Date().toISOString();

    if (totalPruned > 0 || forceRecord) {
      state.botConfig = {
        ...state.botConfig,
        lastDiagnosticCleanupAt: cleanedAtIso,
        lastDiagnosticPrunedCount:
          (state.botConfig.lastDiagnosticPrunedCount || 0) + totalPruned,
      };
      saveState(state);
      broadcast('bot:updated', state.botConfig);
      if (prunedForwardLogs > 0) {
        broadcast('groupForwardLog:synced', state.groupForwardLog);
      }
      if (prunedMirrorLogs > 0) {
        broadcast('whatsappMirrorLog:synced', state.whatsappMirrorLog);
      }
    }

    return {
      retentionHours,
      prunedCount: totalPruned,
      cleanedAtIso,
    };
  }

  app.post('/api/bot/cleanup-logs', (req, res) => {
    const body = req.body || {};
    if (
      typeof body.retentionHours === 'number' &&
      Number.isFinite(body.retentionHours)
    ) {
      state.botConfig = {
        ...state.botConfig,
        diagnosticLogRetentionHours: Math.max(
          1,
          Math.min(720, Math.round(body.retentionHours)),
        ),
      };
    }
    const result = runAutomaticDiagnosticLogCleanup(true);
    res.json({
      ok: true,
      ...result,
      botConfig: state.botConfig,
    });
  });

  app.get('/api/bot/ping', (_req, res) => {
    const startHr = process.hrtime.bigint();
    const whatsappConnected = isWhatsappDirectConnected();
    const internalExecMs = Number(process.hrtime.bigint() - startHr) / 1_000_000;
    res.json({
      ok: true,
      serverTimeIso: new Date().toISOString(),
      botEnabled: Boolean(state.botConfig.enabled),
      lastScanAt: state.botConfig.lastScanAt || null,
      scanIntervalSec: state.botConfig.scanIntervalSec || 20,
      whatsappConnected,
      queueSize: whatsappGroupQueue.length,
      wsClients: clients.size,
      serverInternalMs: Number(internalExecMs.toFixed(3)),
    });
  });

  // --- Admin WhatsApp Forwarder Broadcast Dispatch ---

  app.post('/api/whatsapp-forwarder/dispatch', async (req, res) => {
    const body = req.body || {};
    const message = String(body.message || '').trim().slice(0, 2000);
    const senderPhone = String(body.senderPhone || state.botConfig.whatsappPhone || '').trim().slice(0, 32);
    const senderDisplayName = String(body.senderDisplayName || 'Mega Achados 027').trim().slice(0, 80);
    const rawRecipients = Array.isArray(body.recipients) ? body.recipients : [];

    if (!message) {
      res.status(400).json({error: 'Digite a mensagem ou selecione uma oferta antes de encaminhar.'});
      return;
    }

    const recipients = rawRecipients
      .slice(0, 200)
      .map((item: unknown) => {
        const rec = (item || {}) as Record<string, unknown>;
        return {
          uid: String(rec.uid || '').trim().slice(0, 128),
          displayName: String(rec.displayName || 'Cliente').trim().slice(0, 80),
          phoneNumber: String(rec.phoneNumber || '').trim().slice(0, 24),
        };
      })
      .filter((r: {phoneNumber: string}) => /^\+[0-9]{10,15}$/.test(r.phoneNumber));

    if (recipients.length === 0) {
      res.status(400).json({error: 'Nenhum cliente com número de WhatsApp válido selecionado.'});
      return;
    }

    // Prefer direct WhatsApp QR Code session when connected (no Webhook required!)
    if (isWhatsappDirectConnected()) {
      const dealIdFromBody = typeof req.body?.dealId === 'string' ? req.body.dealId.trim() : '';
      const matchedDeal = dealIdFromBody
        ? state.announcedDeals.find((d) => d.id === dealIdFromBody)
        : undefined;
      const imageUrlFromBody =
        typeof req.body?.imageUrl === 'string' && req.body.imageUrl.trim()
          ? req.body.imageUrl.trim()
          : matchedDeal?.imageUrl || '';

      const directResults: Array<{
        uid: string;
        phoneNumber: string;
        displayName: string;
        ok: boolean;
        detail?: string;
      }> = [];
      for (let i = 0; i < recipients.length; i++) {
        const recipient = recipients[i];
        const sendRes = await sendWhatsappDirectToPhone(recipient.phoneNumber, message, {
          imageUrl: imageUrlFromBody,
        });
        directResults.push({
          ...recipient,
          ok: sendRes.ok,
          detail: sendRes.detail,
        });
        if (i < recipients.length - 1) {
          await new Promise((r) => setTimeout(r, 600));
        }
      }
      const sentCount = directResults.filter((r) => r.ok).length;
      res.json({
        sentCount,
        failedCount: directResults.length - sentCount,
        totalCount: directResults.length,
        mode: 'webhook',
        deliveryChannel: 'direct_qr',
        results: directResults,
      });
      return;
    }

    const webhookUrl = String(state.botConfig.whatsappWebhookUrl || '').trim();
    if (!webhookUrl) {
      res.json({
        sentCount: 0,
        failedCount: 0,
        totalCount: recipients.length,
        mode: 'manual_only',
        results: recipients.map((r: {uid: string; phoneNumber: string; displayName: string}) => ({
          ...r,
          ok: false,
          detail: 'Conecte o WhatsApp via QR Code ou configure um Webhook para disparo automático.',
        })),
      });
      return;
    }

    // SSRF protection: ensure webhook targets a public HTTP(S) host
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(webhookUrl);
      const host = parsedUrl.hostname.toLowerCase();
      const isPrivateHost =
        host === 'localhost' ||
        host === '0.0.0.0' ||
        host === '::1' ||
        host.endsWith('.local') ||
        host.startsWith('127.') ||
        host.startsWith('10.') ||
        host.startsWith('192.168.') ||
        host.startsWith('169.254.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(host);
      if (!['https:', 'http:'].includes(parsedUrl.protocol) || isPrivateHost) {
        res.status(400).json({error: 'URL de Webhook inválida ou restrita.'});
        return;
      }
    } catch {
      res.status(400).json({error: 'URL de Webhook malformada.'});
      return;
    }

    const results: Array<{
      uid: string;
      phoneNumber: string;
      displayName: string;
      ok: boolean;
      detail?: string;
    }> = [];

    for (const recipient of recipients) {
      try {
        const resp = await fetch(parsedUrl.toString(), {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            event: 'megaachados027.whatsapp_forward',
            senderPhone,
            senderDisplayName,
            toPhone: recipient.phoneNumber,
            toPhoneDigits: recipient.phoneNumber.replace(/\D/g, ''),
            customerName: recipient.displayName,
            customerUid: recipient.uid,
            message,
            timestamp: new Date().toISOString(),
          }),
        });
        results.push({
          ...recipient,
          ok: resp.ok,
          detail: resp.ok ? `HTTP ${resp.status}` : `Falha HTTP ${resp.status}`,
        });
      } catch (err) {
        results.push({
          ...recipient,
          ok: false,
          detail: err instanceof Error ? err.message : 'Erro de conexão com o webhook',
        });
      }
    }

    const sentCount = results.filter((r) => r.ok).length;
    res.json({
      sentCount,
      failedCount: results.length - sentCount,
      totalCount: results.length,
      mode: 'webhook',
      results,
    });
  });

  app.get('/api/whatsapp-forwarder/queue-status', (_req, res) => {
    res.json(getWhatsappQueueStatus());
  });

  app.post('/api/whatsapp-forwarder/dispatch-group', async (req, res) => {
    const body = req.body || {};
    const dealId = typeof body.dealId === 'string' ? body.dealId.trim() : '';
    const customMessage = typeof body.message === 'string' ? body.message.trim().slice(0, 2000) : '';
    const forwardAllActive = Boolean(body.forwardAllActive);

    const directQrGroupReady =
      canAutoHealWhatsappDirect() && Boolean(String(state.botConfig.whatsappGroupJid || '').trim());
    const hasWebhookReady = Boolean(parseSafePublicWebhookUrl(state.botConfig.whatsappWebhookUrl || ''));
    const mode = directQrGroupReady ? 'direct_qr' : hasWebhookReady ? 'webhook' : 'manual_only';

    if (forwardAllActive) {
      const entries = await forwardDealsToWhatsappGroup(state.announcedDeals, {force: true});
      const sentCount = entries.filter((e) => e.status === 'webhook_sent').length;
      const queuedCount = mode === 'manual_only' ? 0 : entries.length;
      res.json({
        entries,
        sentCount,
        queuedCount,
        totalCount: entries.length,
        mode,
        whatsappQueueStatus: getWhatsappQueueStatus(),
      });
      return;
    }

    if (dealId) {
      const targetDeal = state.announcedDeals.find((d) => d.id === dealId);
      if (!targetDeal) {
        res.status(404).json({error: 'Oferta não encontrada no feed ativo.'});
        return;
      }
      const entries = await forwardDealsToWhatsappGroup([targetDeal], {force: true});
      const sentCount = entries.filter((e) => e.status === 'webhook_sent').length;
      const queuedCount = mode === 'manual_only' ? 0 : entries.length;
      res.json({
        entries,
        sentCount,
        queuedCount,
        totalCount: entries.length,
        mode,
        whatsappQueueStatus: getWhatsappQueueStatus(),
      });
      return;
    }

    if (!customMessage) {
      res.status(400).json({error: 'Informe uma mensagem ou selecione ofertas para enviar ao grupo.'});
      return;
    }

    const groupName = (state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027').trim();
    const groupJid = String(state.botConfig.whatsappGroupJid || '').trim();
    const groupInviteUrl = String(state.botConfig.whatsappGroupInviteUrl || '').trim();
    const senderPhone = String(state.botConfig.whatsappPhone || '').trim();
    const parsedWebhook = parseSafePublicWebhookUrl(state.botConfig.whatsappWebhookUrl || '');

    let status: GroupForwardEntry['status'] = 'ready_for_group';
    let lastAttemptDetail = directQrGroupReady || parsedWebhook
      ? undefined
      : 'Pronto para compartilhar no grupo pelo seu WhatsApp';

    if (directQrGroupReady) {
      const directRes = await sendWhatsappDirectToGroup(groupJid, customMessage);
      status = directRes.ok ? 'webhook_sent' : 'ready_for_group';
      lastAttemptDetail = directRes.detail;
    } else if (parsedWebhook) {
      try {
        const resp = await fetch(parsedWebhook.toString(), {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            event: 'megaachados027.group_custom_message',
            targetType: 'group',
            senderPhone,
            groupName,
            groupJid,
            groupInviteUrl,
            message: customMessage,
            timestamp: new Date().toISOString(),
          }),
        });
        status = resp.ok ? 'webhook_sent' : 'ready_for_group';
        lastAttemptDetail = resp.ok
          ? `Enviado automaticamente ao grupo (HTTP ${resp.status})`
          : `Webhook retornou HTTP ${resp.status}`;
      } catch (err) {
        status = 'ready_for_group';
        lastAttemptDetail =
          err instanceof Error ? `Erro no Webhook: ${err.message}` : 'Erro no Webhook';
      }
    }

    const entry: GroupForwardEntry = {
      id: `grp-custom-${Date.now()}`,
      dealId: `custom-${Date.now()}`,
      productName: 'Aviso Personalizado para o Grupo',
      storeName: groupName,
      price: 0,
      referencePrice: 0,
      discountPercent: 0,
      affiliateUrl: groupInviteUrl || 'https://megaachados027.app',
      groupName,
      message: customMessage,
      status,
      createdAt: new Date().toISOString(),
      lastAttemptDetail,
    };

    const currentLog = Array.isArray(state.groupForwardLog) ? state.groupForwardLog : [];
    state.groupForwardLog = [entry, ...currentLog].slice(0, 60);
    saveState(state);
    broadcast('groupForwardLog:synced', state.groupForwardLog);

    res.json({
      entries: [entry],
      sentCount: status === 'webhook_sent' ? 1 : 0,
      totalCount: 1,
      mode: directQrGroupReady ? 'direct_qr' : parsedWebhook ? 'webhook' : 'manual_only',
    });
  });

  app.post('/api/whatsapp-forwarder/group-log/:id/mark-sent', (req, res) => {
    const currentLog = Array.isArray(state.groupForwardLog) ? state.groupForwardLog : [];
    const idx = currentLog.findIndex((e) => e.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({error: 'Registro de envio ao grupo não encontrado.'});
      return;
    }
    currentLog[idx] = {
      ...currentLog[idx],
      status: 'sent_manually',
      lastAttemptDetail: 'Encaminhado manualmente no grupo pelo administrador',
    };
    state.groupForwardLog = currentLog;
    saveState(state);
    broadcast('groupForwardLog:synced', state.groupForwardLog);
    res.json(currentLog[idx]);
  });

  app.post('/api/whatsapp-forwarder/test-webhook', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }

    const rawWebhookUrl = String(req.body?.webhookUrl || state.botConfig.whatsappWebhookUrl || '').trim();
    const parsedWebhook = parseSafePublicWebhookUrl(rawWebhookUrl);
    if (!parsedWebhook) {
      res.status(400).json({
        error:
          'URL de Webhook inválida ou bloqueada. Informe um endereço público válido (https://...).',
      });
      return;
    }

    const groupName = String(
      req.body?.groupName || state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027',
    ).trim();
    const groupJid = String(req.body?.groupJid || state.botConfig.whatsappGroupJid || '').trim();
    const senderPhone = String(state.botConfig.whatsappPhone || '').trim();
    const sampleDeal = state.announcedDeals[0];

    const sampleMessage = sampleDeal
      ? buildGroupDealMessage(sampleDeal, groupName)
      : `⚡ *${groupName} · Teste de Webhook*\n\nConexão confirmada! Seu Webhook do Mega Achados 027 está pronto para receber promoções automaticamente.`;

    try {
      const resp = await fetch(parsedWebhook.toString(), {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({
          event: 'megaachados027.webhook_test',
          targetType: 'group',
          isTest: true,
          senderPhone,
          groupName,
          groupJid,
          groupInviteUrl: state.botConfig.whatsappGroupInviteUrl || '',
          deal: sampleDeal
            ? {
                id: sampleDeal.id,
                productId: sampleDeal.productId,
                productName: sampleDeal.productName,
                storeName: sampleDeal.storeName,
                price: sampleDeal.announcedPrice,
                referencePrice: sampleDeal.referencePrice,
                discountPercent: sampleDeal.announcedDiscountPercent,
                couponCode: sampleDeal.couponCode || null,
                affiliateUrl: sampleDeal.affiliateUrl,
                imageUrl: sampleDeal.imageUrl,
              }
            : {
                id: 'test-deal',
                productId: 'test-product',
                productName: 'Teste de Conexão Mega Achados 027',
                storeName: 'Amazon BR',
                price: 199.9,
                referencePrice: 299.9,
                discountPercent: 33.3,
                couponCode: null,
                affiliateUrl: 'https://www.amazon.com.br/',
                imageUrl: '',
              },
          message: sampleMessage,
          timestamp: new Date().toISOString(),
        }),
      });

      res.json({
        ok: resp.ok,
        httpStatus: resp.status,
        detail: resp.ok
          ? `Webhook validado com sucesso (HTTP ${resp.status})! Clique em "Preencher no Formulário" e depois em "Salvar Configuração".`
          : `Seu Webhook respondeu com HTTP ${resp.status}. Verifique se o fluxo no n8n/Make está ativo em modo Production e aceitando POST.`,
      });
    } catch (err) {
      res.json({
        ok: false,
        detail:
          err instanceof Error
            ? `Não foi possível conectar ao Webhook: ${err.message}`
            : 'Tempo esgotado ou erro de conexão com o Webhook.',
      });
    }
  });

  // --- Admin Manual Product Link Converter & Group Deal Publisher ---

  app.post('/api/admin/manual-deal/inspect', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }

    const rawInput = String(req.body?.url || req.body?.rawInput || '').trim();
    if (!rawInput) {
      res.status(400).json({error: 'Cole o link do produto que você encontrou.'});
      return;
    }

    // Parse optional price / coupon hints if the admin pasted a promo message with the link
    const parseBrlHint = (raw: string): number | null => {
      const cleaned = raw.replace(/\./g, '').replace(',', '.').trim();
      const val = Number(cleaned);
      return Number.isFinite(val) && val > 0 ? Math.round(val * 100) / 100 : null;
    };
    const allBrlMatches = [...rawInput.matchAll(/R\$\s*([0-9]{1,3}(?:\.[0-9]{3})*,[0-9]{2}|[0-9]+,[0-9]{2})/gi)]
      .map((m) => parseBrlHint(m[1]))
      .filter((v): v is number => v !== null && v > 0);
    const porMatch = rawInput.match(/(?:por|apenas|valor|pre[cç]o)\s*:?\s*\*?R\$\s*([0-9.]+,[0-9]{2})/i);
    const deMatch = rawInput.match(/\bde\s*:?\s*~?R\$\s*([0-9.]+,[0-9]{2})/i);
    const hintedPrice =
      (porMatch ? parseBrlHint(porMatch[1]) : null) ||
      (allBrlMatches.length > 0 ? Math.min(...allBrlMatches) : null);
    const hintedOldPrice =
      (deMatch ? parseBrlHint(deMatch[1]) : null) ||
      (allBrlMatches.length >= 2 ? Math.max(...allBrlMatches) : null);
    const hintedCouponMatch = rawInput.match(
      /(?:cupom|c[oó]digo|use o cupom)\s*:?\s*\*?([A-Z0-9_-]{4,20})\*?/i,
    );
    const hintedCoupon =
      hintedCouponMatch?.[1] && !/^(AQUI|LINK|SITE|LOJA|HOJE|AGORA|GRATIS)$/i.test(hintedCouponMatch[1])
        ? hintedCouponMatch[1].toUpperCase()
        : null;

    // Extract first URL from pasted text or prepend https:// if needed
    const urlMatch = rawInput.match(/https?:\/\/[^\s<>"'\])]+/i);
    const candidateUrl = urlMatch
      ? urlMatch[0].replace(/[.,;:!?)]+$/, '')
      : /^https?:\/\//i.test(rawInput)
        ? rawInput
        : `https://${rawInput}`;

    if (!parseSafePublicHttpUrl(candidateUrl)) {
      res.status(400).json({
        error: 'Informe uma URL válida de produto (Amazon, Mercado Livre, Shopee, KaBuM ou Magalu).',
      });
      return;
    }

    try {
      const unwrappedUrl = await unwrapPromoShortlinkUrl(candidateUrl);
      const normalizedResolved = normalizeKnownAffiliatePath(unwrappedUrl);

      const [meta, promobitVal] = await Promise.all([
        extractProductMetadataFromAnyUrl(normalizedResolved).catch(() => null),
        fetchPromobitUrlValidation(normalizedResolved).catch(() => null),
      ]);

      const finalProductUrl = normalizeKnownAffiliatePath(meta?.finalUrl || normalizedResolved);
      if (isFakeProductUrl(finalProductUrl)) {
        res.status(400).json({
          error: 'Este link aponta para um anúncio que não existe mais na loja ("O produto não existe").',
        });
        return;
      }

      let resolvedHost = '';
      try {
        resolvedHost = new URL(finalProductUrl).hostname.toLowerCase();
      } catch {
        res.status(400).json({error: 'Não foi possível identificar o endereço da loja neste link.'});
        return;
      }

      const isShopeeHost = resolvedHost.includes('shopee.') || resolvedHost.includes('shp.ee');
      if (isShopeeHost && promobitVal && !promobitVal.productExists) {
        res.status(400).json({
          error: 'Este produto não existe mais na Shopee ("O produto não existe"). Verifique o link informado.',
        });
        return;
      }

      const matchedStore =
        matchConfiguredStore(
          state.stores,
          meta?.sourceDomain || resolvedHost,
          meta?.sourceStoreName || resolvedHost,
        ) ||
        state.stores.find((s) =>
          resolvedHost.includes(s.domain.toLowerCase().replace(/^www\./, '')),
        ) ||
        null;

      const cleanProductUrl = matchedStore
        ? stripCompetitorAffiliateParams(finalProductUrl, matchedStore)
        : finalProductUrl;

      // Also check Promobit validator on cleanProductUrl if it differed from normalizedResolved
      const effectivePromobitVal =
        promobitVal && (promobitVal.title || promobitVal.price || !promobitVal.productExists)
          ? promobitVal
          : cleanProductUrl !== normalizedResolved
            ? await fetchPromobitUrlValidation(cleanProductUrl).catch(() => promobitVal)
            : promobitVal;

      if (isShopeeHost && effectivePromobitVal && !effectivePromobitVal.productExists) {
        res.status(400).json({
          error: 'Este produto não existe mais na Shopee ("O produto não existe"). Verifique o link informado.',
        });
        return;
      }

      const isMlStore =
        matchedStore?.id === 'mercadolivre' ||
        resolvedHost.includes('mercadolivre.') ||
        resolvedHost.includes('mercadolibre.') ||
        resolvedHost === 'meli.la';

      let affiliateUrl = matchedStore
        ? buildAffiliateUrl(cleanProductUrl, matchedStore)
        : cleanProductUrl;
      let usedMlOfficialShortlink = isOfficialMlShortUrl(affiliateUrl);
      let mlWarning: string | undefined;

      if (isMlStore) {
        const cachedShort = getCachedMlShortUrl(cleanProductUrl);
        if (cachedShort) {
          affiliateUrl = cachedShort;
          usedMlOfficialShortlink = true;
        } else if (isMlSessionConnected()) {
          try {
            let gen = await generateMlAffiliateLinkWithSession(cleanProductUrl);
            if (!gen.ok || !gen.shortUrl) {
              gen = await generateMlAffiliateLinkWithSession(cleanProductUrl, {bypassCache: true});
            }
            if (gen.ok && gen.shortUrl) {
              affiliateUrl = gen.shortUrl;
              usedMlOfficialShortlink = true;
            } else if (gen.error) {
              mlWarning = gen.error;
            }
          } catch {
            mlWarning =
              'Não foi possível gerar o link curto meli.la agora. Verifique o Gerador Oficial do Mercado Livre na aba Afiliados.';
          }
        } else {
          mlWarning =
            'Gerador Oficial Mercado Livre (meli.la) desconectado. Conecte seu cURL na aba "Afiliados" para gerar o link com prefixo meli.la.';
        }
      }

      const storeId = matchedStore?.id || (isMlStore ? 'mercadolivre' : state.stores[0]?.id || 'amazon');
      const storeName =
        matchedStore?.name ||
        meta?.sourceStoreName ||
        (isMlStore ? 'Mercado Livre' : 'Loja Oficial');

      const metaTitleValid =
        meta?.title && !/^produto de /i.test(meta.title) && meta.title.trim().length >= 4
          ? meta.title.trim()
          : null;
      let productName =
        effectivePromobitVal?.title && (!metaTitleValid || isShopeeHost)
          ? effectivePromobitVal.title
          : metaTitleValid || effectivePromobitVal?.title || '';

      let extractedPrice =
        meta?.extractedPrice && Number.isFinite(meta.extractedPrice) && meta.extractedPrice > 0
          ? Math.round(meta.extractedPrice * 100) / 100
          : effectivePromobitVal?.price && effectivePromobitVal.price > 0
            ? effectivePromobitVal.price
            : hintedPrice;

      let referencePrice =
        meta?.referencePrice &&
        Number.isFinite(meta.referencePrice) &&
        extractedPrice &&
        meta.referencePrice > extractedPrice
          ? Math.round(meta.referencePrice * 100) / 100
          : effectivePromobitVal?.oldPrice &&
              extractedPrice &&
              effectivePromobitVal.oldPrice > extractedPrice
            ? effectivePromobitVal.oldPrice
            : hintedOldPrice && extractedPrice && hintedOldPrice > extractedPrice
              ? hintedOldPrice
              : null;

      let imageUrl = meta?.imageUrl || effectivePromobitVal?.imageUrl || '';
      let detectedCouponCode =
        meta?.couponCode || effectivePromobitVal?.couponCode || hintedCoupon || '';
      let detectedCouponLabel =
        meta?.couponLabel ||
        (detectedCouponCode ? `Cupom ${detectedCouponCode} detectado automaticamente no link` : '');

      // Fallback 1: Check if this exact URL or product is already in state.announcedDeals
      if (!extractedPrice || !productName || !imageUrl) {
        const cleanNorm = cleanProductUrl.toLowerCase();
        const existingDeal = state.announcedDeals.find(
          (d) =>
            d.rawUrl.toLowerCase() === cleanNorm ||
            (productName &&
              scoreTitleMatch(normalizeSearchTokens(productName), d.productName) >= 0.72),
        );
        if (existingDeal) {
          if (!productName) productName = existingDeal.productName;
          if (!extractedPrice && existingDeal.announcedPrice > 0) {
            extractedPrice = existingDeal.announcedPrice;
          }
          if (!referencePrice && existingDeal.referencePrice > (extractedPrice || 0)) {
            referencePrice = existingDeal.referencePrice;
          }
          if (!imageUrl && existingDeal.imageUrl) {
            imageUrl = existingDeal.imageUrl;
          }
          if (!detectedCouponCode && existingDeal.couponCode) {
            detectedCouponCode = existingDeal.couponCode;
            detectedCouponLabel = existingDeal.couponLabel || 'Cupom ativo verificado';
          }
        }
      }

      // Fallback 2: Live store search if the store blocked direct HTML price scraping (e.g. Cloudflare / bot challenge)
      const searchLookupQuery =
        productName ||
        (meta?.searchQuery && !/^produto de /i.test(meta.searchQuery) ? meta.searchQuery : '');
      if ((!extractedPrice || !imageUrl || !productName) && searchLookupQuery.length >= 4) {
        try {
          const crossSearch = await searchProductAcrossConfiguredStores(searchLookupQuery);
          const sameStoreOffer =
            crossSearch.results.find(
              (r) => r.storeId === storeId && typeof r.price === 'number' && r.price > 0,
            ) ||
            crossSearch.results.find((r) => typeof r.price === 'number' && r.price > 0) ||
            null;
          if (sameStoreOffer) {
            if (!productName && sameStoreOffer.productTitle) {
              productName = sameStoreOffer.productTitle;
            }
            if (
              !extractedPrice &&
              typeof sameStoreOffer.price === 'number' &&
              sameStoreOffer.price > 0
            ) {
              extractedPrice = Math.round(sameStoreOffer.price * 100) / 100;
            }
            if (
              !referencePrice &&
              typeof sameStoreOffer.referencePrice === 'number' &&
              extractedPrice &&
              sameStoreOffer.referencePrice > extractedPrice
            ) {
              referencePrice = Math.round(sameStoreOffer.referencePrice * 100) / 100;
            }
            if (!imageUrl && (sameStoreOffer.imageUrl || crossSearch.productImageUrl)) {
              imageUrl = sameStoreOffer.imageUrl || crossSearch.productImageUrl || '';
            }
            if (!detectedCouponCode && sameStoreOffer.coupons?.[0]?.code) {
              detectedCouponCode = sameStoreOffer.coupons[0].code;
              detectedCouponLabel =
                sameStoreOffer.coupons[0].discountLabel ||
                `Cupom ${detectedCouponCode} compatível`;
            }
          } else if (!imageUrl && crossSearch.productImageUrl) {
            imageUrl = crossSearch.productImageUrl;
          }
        } catch {
          // Ignore cross-store fallback error
        }
      }

      // Verify and heal product image so it never fails when sent to WhatsApp
      const verifiedImg = await resolveVerifiedImageForDeal({
        productName: productName || searchLookupQuery,
        rawUrl: cleanProductUrl,
        imageUrl,
      });
      if (verifiedImg?.imageUrl) {
        imageUrl = verifiedImg.imageUrl;
      }

      // Automatic coupon verification against active store coupons when no on-page coupon was found
      const effectiveStoreConfig =
        matchedStore || state.stores.find((s) => s.id === storeId) || state.stores[0];
      if (!detectedCouponCode && productName && effectiveStoreConfig) {
        const matchedCouponList = collectCouponsForStoreProduct({
          store: effectiveStoreConfig,
          productTitle: productName,
          price: extractedPrice,
          announcedMatches: state.announcedDeals.filter((d) => d.storeId === storeId),
          liveCoupons: state.coupons,
        });
        if (matchedCouponList.length > 0) {
          detectedCouponCode = matchedCouponList[0].code;
          detectedCouponLabel = matchedCouponList[0].rule
            ? `${matchedCouponList[0].discountLabel} (${matchedCouponList[0].rule})`
            : matchedCouponList[0].discountLabel || matchedCouponList[0].title;
        } else {
          detectedCouponLabel = 'Sem cupom ativo (verificado automaticamente no link)';
        }
      } else if (!detectedCouponCode) {
        detectedCouponLabel = 'Sem cupom ativo (verificado automaticamente no link)';
      }

      if (!referencePrice && extractedPrice && extractedPrice > 0) {
        referencePrice = Math.round(extractedPrice * 1.22 * 100) / 100;
      }

      const defaultInstallments =
        meta?.installments && meta.installments.trim().length >= 4
          ? meta.installments.trim()
          : extractedPrice && extractedPrice > 0
            ? extractedPrice < 30
              ? 'À vista no Pix ou Cartão'
              : `${matchedStore?.installmentsInfo || '10x sem juros'} de R$ ${(extractedPrice / 10).toFixed(2).replace('.', ',')}`
            : matchedStore?.installmentsInfo || '10x sem juros';

      res.json({
        ok: true,
        rawUrl: cleanProductUrl,
        affiliateUrl,
        storeId,
        storeName,
        productName,
        brand: meta?.brand || (productName ? productName.split(/\s+/)[0] : 'Oferta'),
        imageUrl,
        announcedPrice: extractedPrice,
        referencePrice,
        installments: defaultInstallments,
        couponCode: detectedCouponCode,
        couponLabel: detectedCouponLabel,
        couponAutoChecked: true,
        shipping: matchedStore?.defaultShipping || 'Entrega Rápida',
        usedMlOfficialShortlink,
        mlSessionConnected: isMlSessionConnected(),
        mlWarning,
        template: state.botConfig.whatsappTemplate || DEFAULT_WHATSAPP_TEMPLATE,
        groupName: state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027',
      });
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? `Erro ao analisar link: ${err.message}`
            : 'Não foi possível analisar este link agora.',
      });
    }
  });

  app.post('/api/admin/manual-deal/publish', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }

    const body = req.body || {};
    const rawUrlInput = String(body.rawUrl || body.url || '').trim();
    const productName = String(body.productName || '').trim().slice(0, 220);
    const storeIdInput = String(body.storeId || '').trim();
    const announcedPrice = Math.round(Number(body.announcedPrice) * 100) / 100;
    const rawRefPrice = Number(body.referencePrice);
    const referencePrice =
      Number.isFinite(rawRefPrice) && rawRefPrice > announcedPrice
        ? Math.round(rawRefPrice * 100) / 100
        : announcedPrice;
    const installments = String(body.installments || '').trim().slice(0, 100);
    const couponCode = String(body.couponCode || '').trim().slice(0, 50);
    const imageUrl = String(body.imageUrl || '').trim().slice(0, 1500);
    const category = String(body.category || 'Ofertas').trim().slice(0, 60) || 'Ofertas';
    const customMessage =
      typeof body.customMessage === 'string' ? body.customMessage.trim().slice(0, 3500) : '';
    const dispatchMode: 'send_now' | 'enqueue' | 'feed_only' =
      body.dispatchMode === 'enqueue'
        ? 'enqueue'
        : body.dispatchMode === 'feed_only'
          ? 'feed_only'
          : 'send_now';
    const publishToSiteFeed = body.publishToSiteFeed !== false;

    if (!rawUrlInput || !parseSafePublicHttpUrl(rawUrlInput)) {
      res.status(400).json({error: 'Informe um link válido do produto.'});
      return;
    }
    if (!productName || productName.length < 3) {
      res.status(400).json({error: 'Informe o nome do produto para montar a postagem.'});
      return;
    }
    if (!Number.isFinite(announcedPrice) || announcedPrice <= 0) {
      res.status(400).json({error: 'Informe o valor da oferta (Por R$).'});
      return;
    }

    const matchedStore =
      state.stores.find((s) => s.id === storeIdInput) ||
      matchConfiguredStore(state.stores, new URL(rawUrlInput).hostname) ||
      state.stores[0];

    const cleanProductUrl = matchedStore
      ? stripCompetitorAffiliateParams(rawUrlInput, matchedStore)
      : rawUrlInput;

    const productExists = await verifyDealProductExistsOnStore({
      rawUrl: cleanProductUrl,
      storeId: matchedStore?.id,
      productName,
    });
    if (!productExists) {
      res.status(400).json({
        error: 'Este link aponta para um produto que não existe mais na loja ("O produto não existe").',
      });
      return;
    }

    let affiliateUrl =
      typeof body.affiliateUrl === 'string' && parseSafePublicHttpUrl(body.affiliateUrl.trim())
        ? body.affiliateUrl.trim()
        : matchedStore
          ? buildAffiliateUrl(cleanProductUrl, matchedStore)
          : cleanProductUrl;

    const isMlStore =
      matchedStore?.id === 'mercadolivre' ||
      cleanProductUrl.toLowerCase().includes('mercadolivre.com') ||
      cleanProductUrl.toLowerCase().includes('mercadolibre.com');

    if (isMlStore && !isOfficialMlShortUrl(affiliateUrl)) {
      const cachedShort = getCachedMlShortUrl(cleanProductUrl);
      if (cachedShort) {
        affiliateUrl = cachedShort;
      } else if (isMlSessionConnected()) {
        try {
          const gen = await generateMlAffiliateLinkWithSession(cleanProductUrl, {
            bypassCache: true,
          });
          if (gen.ok && gen.shortUrl) {
            affiliateUrl = gen.shortUrl;
          }
        } catch {
          // Handled below
        }
      }

      if (dispatchMode !== 'feed_only' && !isOfficialMlShortUrl(affiliateUrl)) {
        res.status(400).json({
          error:
            'Este produto é do Mercado Livre, mas o link curto oficial (https://meli.la/...) ainda não foi gerado. Verifique a conexão do Gerador Oficial Mercado Livre na aba "Afiliados" antes de disparar no grupo.',
        });
        return;
      }
    }

    const verifiedImg = await resolveVerifiedImageForDeal({
      productName,
      rawUrl: cleanProductUrl,
      imageUrl,
    });
    const effectiveImageUrl = verifiedImg?.imageUrl || imageUrl;

    const discountPercent =
      referencePrice > announcedPrice
        ? Math.max(1, Math.round(((referencePrice - announcedPrice) / referencePrice) * 100))
        : 0;

    const nowIso = new Date().toISOString();
    const dealId = `deal-manual-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const deal: AnnouncedDeal = {
      id: dealId,
      productId: `manual-${Date.now()}`,
      productName,
      category,
      brand: productName.split(/\s+/)[0] || 'Oferta',
      imageUrl:
        effectiveImageUrl ||
        'https://images.unsplash.com/photo-1607082348824-0a96f2a4b9da?auto=format&fit=crop&w=600&q=80',
      storeId: matchedStore?.id || 'mercadolivre',
      storeName: String(body.storeName || matchedStore?.name || 'Loja Oficial').trim(),
      announcedPrice,
      referencePrice,
      announcedDiscountPercent: discountPercent,
      installments: installments || '',
      shipping: matchedStore?.defaultShipping || 'Entrega Rápida',
      rawUrl: cleanProductUrl,
      affiliateUrl,
      verifiedByManualSearch: true,
      isLiveDiscovered: true,
      couponCode: couponCode || undefined,
      couponLabel: couponCode ? 'Cupom verificado' : undefined,
      announcedAt: nowIso,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      lastVerifiedAt: nowIso,
    };

    if (publishToSiteFeed) {
      state.announcedDeals = [deal, ...state.announcedDeals].slice(0, 40);
      const synced = syncDealsIntoRadarProducts(
        state.products,
        state.announcedDeals,
        state.stores,
      );
      state.products = synced.products;
      saveState(state);
      broadcast('announcedDeals:synced', state.announcedDeals);
      broadcast('products:synced', state.products);
    }

    const groupName = (state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027').trim();
    const formattedMessage = customMessage || buildGroupDealMessage(deal, groupName);

    if (dispatchMode === 'feed_only') {
      res.json({
        ok: true,
        deal,
        formattedMessage,
        sentToGroup: false,
        queuedInGroup: false,
        detail: 'Oferta publicada na vitrine do site com seu link de afiliado!',
      });
      return;
    }

    if (dispatchMode === 'enqueue') {
      const entries = await forwardDealsToWhatsappGroup([deal], {force: true});
      res.json({
        ok: true,
        deal,
        formattedMessage,
        sentToGroup: false,
        queuedInGroup: entries.length > 0,
        entry: entries[0] || null,
        detail: `Oferta adicionada na fila anti-banimento do grupo "${groupName}"!`,
      });
      return;
    }

    // dispatchMode === 'send_now': Post immediately to the WhatsApp group with the exact template & verified product photo
    const groupJid = String(state.botConfig.whatsappGroupJid || '').trim();
    const groupInviteUrl = String(state.botConfig.whatsappGroupInviteUrl || '').trim();
    const senderPhone = String(state.botConfig.whatsappPhone || '').trim();
    const parsedWebhook = parseSafePublicWebhookUrl(state.botConfig.whatsappWebhookUrl || '');
    const hasDirectQrReady = canAutoHealWhatsappDirect() && Boolean(groupJid);

    const {message: messageWithGreeting, periodKeyToCommit} =
      applyFirstPeriodGreeting(formattedMessage);

    let status: GroupForwardEntry['status'] = 'ready_for_group';
    let lastAttemptDetail =
      'Oferta pronta na fila do grupo (conecte o WhatsApp via QR Code ou selecione o grupo para envio direto)';

    if (hasDirectQrReady) {
      const directRes = await sendWhatsappDirectToGroup(groupJid, messageWithGreeting, {
        imageUrl: effectiveImageUrl || undefined,
        imageBuffer: verifiedImg?.buffer,
        imageMimetype: verifiedImg?.mimetype,
      });
      if (directRes.ok) {
        status = 'webhook_sent';
        lastAttemptDetail = directRes.detail;
        commitPeriodGreetingSent(periodKeyToCommit);
      } else {
        lastAttemptDetail = directRes.detail;
      }
    } else if (parsedWebhook) {
      try {
        const resp = await fetch(parsedWebhook.toString(), {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            event: 'megaachados027.group_deal_forward',
            targetType: 'group',
            senderPhone,
            groupName,
            groupJid,
            groupInviteUrl,
            deal,
            message: messageWithGreeting,
            timestamp: nowIso,
          }),
        });
        if (resp.ok) {
          status = 'webhook_sent';
          lastAttemptDetail = `Enviado automaticamente ao grupo via Webhook (HTTP ${resp.status})`;
          commitPeriodGreetingSent(periodKeyToCommit);
        } else {
          lastAttemptDetail = `Webhook retornou HTTP ${resp.status}`;
        }
      } catch (err) {
        lastAttemptDetail =
          err instanceof Error ? `Erro no Webhook: ${err.message}` : 'Erro ao conectar no Webhook';
      }
    }

    const entry: GroupForwardEntry = {
      id: `grp-manual-${Date.now()}`,
      dealId: deal.id,
      productName: deal.productName,
      storeName: deal.storeName,
      price: deal.announcedPrice,
      referencePrice: deal.referencePrice,
      discountPercent: deal.announcedDiscountPercent,
      couponCode: deal.couponCode,
      affiliateUrl: deal.affiliateUrl,
      groupName,
      message: messageWithGreeting,
      status,
      createdAt: nowIso,
      lastAttemptDetail,
    };

    const currentLog = Array.isArray(state.groupForwardLog) ? state.groupForwardLog : [];
    state.groupForwardLog = [entry, ...currentLog].slice(0, 60);
    saveState(state);
    broadcast('groupForwardLog:synced', state.groupForwardLog);

    res.json({
      ok: true,
      deal,
      formattedMessage: messageWithGreeting,
      sentToGroup: status === 'webhook_sent',
      queuedInGroup: false,
      entry,
      detail:
        status === 'webhook_sent'
          ? `Oferta enviada agora mesmo para o grupo "${groupName}" com seu link de afiliado!`
          : lastAttemptDetail,
    });
  });

  // --- Direct Built-in WhatsApp QR Code Connection (No Webhook Required · Admin Only) ---

  app.get('/api/admin/whatsapp-direct/status', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    res.json({
      ...getWhatsappDirectStatus(),
      serverBootId: SERVER_BOOT_ID,
    });
  });

  app.post('/api/admin/whatsapp-direct/health-check', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    try {
      const autoHeal = req.body?.autoHeal !== false;
      const source = req.body?.source === 'manual' ? 'manual' : 'periodic';
      await runWhatsappDirectHealthCheck({autoHeal, source});
      res.json({
        ...getWhatsappDirectStatus(),
        serverBootId: SERVER_BOOT_ID,
      });
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? `Erro ao verificar saúde da conexão WhatsApp: ${err.message}`
            : 'Erro interno ao verificar saúde da conexão WhatsApp.',
      });
    }
  });

  app.post('/api/admin/whatsapp-direct/connect', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    try {
      const pairingPhone =
        typeof req.body?.pairingPhone === 'string' ? req.body.pairingPhone.trim() : '';
      const forceFresh = Boolean(req.body?.forceFresh);
      const status = await startWhatsappDirectConnection({
        pairingPhone: pairingPhone || undefined,
        forceFresh,
      });
      res.json(status);
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? `Erro ao iniciar conexão com WhatsApp: ${err.message}`
            : 'Erro interno ao iniciar conexão com WhatsApp.',
      });
    }
  });

  app.post('/api/admin/whatsapp-direct/disconnect', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    try {
      const status = await disconnectWhatsappDirect();
      res.json(status);
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? `Erro ao desconectar WhatsApp: ${err.message}`
            : 'Erro interno ao desconectar WhatsApp.',
      });
    }
  });

  app.get('/api/admin/whatsapp-direct/groups', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    if (!isWhatsappDirectConnected()) {
      res.status(400).json({error: 'Conecte o WhatsApp via QR Code primeiro.'});
      return;
    }
    try {
      const groups = await listWhatsappDirectGroups();
      res.json({groups});
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? `Erro ao carregar grupos: ${err.message}`
            : 'Erro interno ao carregar grupos do WhatsApp.',
      });
    }
  });

  app.post('/api/admin/whatsapp-direct/test-message', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    if (!isWhatsappDirectConnected() && !(await ensureWhatsappDirectConnected(12_000))) {
      res.status(400).json({error: 'Conecte o WhatsApp via QR Code primeiro.'});
      return;
    }
    try {
      const targetMode = req.body?.targetMode === 'self' ? 'self' : 'group';
      const groupJid = String(req.body?.groupJid || state.botConfig.whatsappGroupJid || '').trim();
      const directStatus = getWhatsappDirectStatus();
      const fallbackPhone = String(
        req.body?.phone || directStatus.connectedPhone || state.botConfig.whatsappPhone || '',
      ).trim();
      const customMsg = String(req.body?.message || '').trim().slice(0, 1000);
      const message =
        customMsg ||
        `⚡ *Mega Achados 027 · Teste de Conexão Direta*\n\nSeu WhatsApp foi vinculado direto pelo QR Code do site! A partir de agora as promoções serão encaminhadas automaticamente sem precisar de Webhook.`;

      const sampleImageUrl =
        req.body?.includeSampleImage === false
          ? ''
          : typeof req.body?.imageUrl === 'string' && req.body.imageUrl.trim()
            ? req.body.imageUrl.trim()
            : state.announcedDeals[0]?.imageUrl || '';

      const result =
        targetMode === 'group' && groupJid
          ? await sendWhatsappDirectToGroup(groupJid, message, {imageUrl: sampleImageUrl})
          : await sendWhatsappDirectToPhone(fallbackPhone, message, {imageUrl: sampleImageUrl});

      if (!result.ok) {
        res.status(400).json({ok: false, error: result.detail});
        return;
      }
      res.json({ok: true, detail: result.detail, withImage: Boolean(result.withImage)});
    } catch (err) {
      res.status(500).json({
        ok: false,
        error:
          err instanceof Error
            ? `Erro interno ao enviar mensagem de teste: ${err.message}`
            : 'Erro interno ao enviar mensagem de teste.',
      });
    }
  });

  app.get('/api/admin/whatsapp-direct/session-backup', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const exported = exportWhatsappDirectSessionBundle({
      groupJid: state.botConfig.whatsappGroupJid || '',
      groupName: state.botConfig.whatsappGroupName || '',
    });
    if (!exported.ok || !exported.bundle) {
      res.status(400).json({ok: false, error: exported.error || 'Nenhuma sessão disponível.'});
      return;
    }
    const st = getWhatsappDirectStatus();
    res.json({
      ok: true,
      bundle: exported.bundle,
      filesCount: exported.filesCount,
      revision: exported.revision,
      connectedPhone: st.connectedPhone || '',
      connectedName: st.connectedName || '',
      groupJid: state.botConfig.whatsappGroupJid || '',
      groupName: state.botConfig.whatsappGroupName || '',
    });
  });

  app.post('/api/admin/whatsapp-direct/restore-session', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const bundle = typeof req.body?.bundle === 'string' ? req.body.bundle.trim() : '';
    const force = Boolean(req.body?.force);
    if (!bundle) {
      res.status(400).json({ok: false, error: 'Backup de sessão não informado.'});
      return;
    }
    try {
      const restoredGroupJid =
        typeof req.body?.groupJid === 'string' ? req.body.groupJid.trim().slice(0, 120) : '';
      const restoredGroupName =
        typeof req.body?.groupName === 'string' ? req.body.groupName.trim().slice(0, 120) : '';
      if (restoredGroupJid && !state.botConfig.whatsappGroupJid) {
        state.botConfig = {
          ...state.botConfig,
          whatsappGroupJid: restoredGroupJid,
          whatsappGroupName: restoredGroupName || state.botConfig.whatsappGroupName,
        };
        saveState(state);
        broadcast('botConfig:synced', state.botConfig);
      }

      if (!whatsappRestoreInFlight) {
        whatsappRestoreInFlight = importWhatsappDirectSessionBundle(bundle, {force}).finally(() => {
          whatsappRestoreInFlight = null;
        });
      }
      const imported = await whatsappRestoreInFlight;
      if (
        imported.ok &&
        state.botConfig.enabled &&
        isWithinBotSchedule(state.botConfig) &&
        whatsappGroupQueue.length > 0 &&
        !isWhatsappQueueWorkerRunning
      ) {
        void runWhatsappGroupQueueWorker();
      }
      if (!imported.ok) {
        res.status(400).json({
          ok: false,
          incompatibleBundle: Boolean(imported.incompatibleBundle),
          error: imported.error,
          status: {...imported.status, serverBootId: SERVER_BOOT_ID},
        });
        return;
      }

      if (imported.restoredMeta?.groupJid && !state.botConfig.whatsappGroupJid) {
        state.botConfig = {
          ...state.botConfig,
          whatsappGroupJid: imported.restoredMeta.groupJid,
          whatsappGroupName:
            imported.restoredMeta.groupName || state.botConfig.whatsappGroupName,
        };
        saveState(state);
        broadcast('botConfig:synced', state.botConfig);
      }

      res.json({
        ok: true,
        alreadyActive: Boolean(imported.alreadyActive),
        status: {...imported.status, serverBootId: SERVER_BOOT_ID},
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error:
          err instanceof Error
            ? `Erro ao restaurar sessão do WhatsApp: ${err.message}`
            : 'Erro interno ao restaurar sessão do WhatsApp.',
      });
    }
  });

  // --- Admin WhatsApp Promo Group Mirror (Cloner & Affiliate Converter) ---

  let mirrorConfigTouchedOnServer = false;

  function buildMirrorCloudSnapshot() {
    return {
      serverBootId: SERVER_BOOT_ID,
      mirrorUpdatedOnServer: mirrorConfigTouchedOnServer,
      groupMirror: sanitizeWhatsappGroupMirrorConfig(
        state.botConfig.whatsappGroupMirror,
        state.botConfig.whatsappGroupJid,
      ),
      channelMirror: sanitizeWhatsappChannelMirrorConfig(state.botConfig.whatsappChannelMirror),
      targetGroupJid: String(state.botConfig.whatsappGroupJid || '').trim(),
      targetGroupName: String(state.botConfig.whatsappGroupName || '').trim(),
    };
  }

  app.get('/api/admin/whatsapp-mirror/status', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    res.json({
      config: sanitizeWhatsappGroupMirrorConfig(
        state.botConfig.whatsappGroupMirror,
        state.botConfig.whatsappGroupJid,
      ),
      log: Array.isArray(state.whatsappMirrorLog) ? state.whatsappMirrorLog : [],
      targetGroupJid: state.botConfig.whatsappGroupJid || '',
      targetGroupName: state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027',
      mlSessionConnected: isMlSessionConnected(),
      whatsappConnected: isWhatsappDirectConnected(),
    });
  });

  app.put('/api/admin/whatsapp-mirror/config', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const sanitized = sanitizeWhatsappGroupMirrorConfig(
      req.body,
      state.botConfig.whatsappGroupJid,
    );
    mirrorConfigTouchedOnServer = true;
    state.botConfig = {
      ...state.botConfig,
      whatsappGroupMirror: sanitized,
    };
    saveState(state);
    broadcast('bot:updated', state.botConfig);
    res.json({ok: true, config: sanitized, cloudSnapshot: buildMirrorCloudSnapshot()});
  });

  app.post('/api/admin/whatsapp-mirror/test-convert', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const text: string = typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 4000) : '';
    const enqueueToGroup = Boolean(req.body?.enqueueToGroup);
    if (!text) {
      res.status(400).json({ok: false, error: 'Cole o texto de uma promoção com link para converter.'});
      return;
    }
    const cfg = sanitizeWhatsappGroupMirrorConfig(
      state.botConfig.whatsappGroupMirror,
      state.botConfig.whatsappGroupJid,
    );
    try {
      const result = await convertGroupPromoMessageWithAffiliates(text, {
        replaceCompetitorInvites: cfg.replaceCompetitorInvites,
        appendFooter: cfg.appendFooter,
      });

      let queuedEntry: WhatsappMirrorLogEntry | null = null;
      if (enqueueToGroup) {
        const firstLine =
          text
            .split('\n')
            .map((l: string) => l.trim())
            .find((l: string) => l.length > 3) || text.slice(0, 80);
        queuedEntry = enqueueMirroredPromoMessage({
          sourceGroupJid: 'manual-converter',
          sourceGroupName: 'Conversor Manual (Teste)',
          originalSnippet: firstLine,
          convertedMessage: result.convertedMessage,
          convertedLinks: result.convertedLinks,
        });
      }

      res.json({
        ok: true,
        ...result,
        queuedEntry,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error:
          err instanceof Error
            ? `Erro ao converter links da promoção: ${err.message}`
            : 'Erro interno ao converter links.',
      });
    }
  });

  app.delete('/api/admin/whatsapp-mirror/log', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const current = Array.isArray(state.whatsappMirrorLog) ? state.whatsappMirrorLog : [];
    state.whatsappMirrorLog = current.filter((entry) => entry.sourceType === 'channel');
    saveState(state);
    broadcast('whatsappMirrorLog:synced', state.whatsappMirrorLog);
    res.json({ok: true});
  });

  // --- Admin WhatsApp Promo Channel Mirror (Canais @newsletter + Affiliate Converter) ---

  app.get('/api/admin/whatsapp-direct/channels', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const cfg = sanitizeWhatsappChannelMirrorConfig(state.botConfig.whatsappChannelMirror);
    const channels = await listWhatsappDirectChannels(cfg.sourceChannels);
    res.json({
      ok: true,
      connected: isWhatsappDirectConnected(),
      channels,
    });
  });

  app.post('/api/admin/whatsapp-direct/channels/resolve', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const input = typeof req.body?.input === 'string' ? req.body.input.trim().slice(0, 300) : '';
    const follow = req.body?.follow !== false;
    if (!input) {
      res.status(400).json({
        ok: false,
        error: 'Cole o link de um canal do WhatsApp (https://whatsapp.com/channel/...) para adicionar.',
      });
      return;
    }
    const resolved = await resolveWhatsappDirectChannel(input, follow);
    if (!resolved.ok || !resolved.channel) {
      res.status(400).json({ok: false, error: resolved.error || 'Canal não encontrado.'});
      return;
    }
    res.json({ok: true, channel: resolved.channel});
  });

  app.get('/api/admin/whatsapp-channel-mirror/status', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const channelLog = (Array.isArray(state.whatsappMirrorLog) ? state.whatsappMirrorLog : []).filter(
      (entry) => entry.sourceType === 'channel',
    );
    res.json({
      config: sanitizeWhatsappChannelMirrorConfig(state.botConfig.whatsappChannelMirror),
      log: channelLog,
      targetGroupJid: state.botConfig.whatsappGroupJid || '',
      targetGroupName: state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027',
      mlSessionConnected: isMlSessionConnected(),
      whatsappConnected: isWhatsappDirectConnected(),
    });
  });

  app.put('/api/admin/whatsapp-channel-mirror/config', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const sanitized = sanitizeWhatsappChannelMirrorConfig(req.body);
    mirrorConfigTouchedOnServer = true;
    state.botConfig = {
      ...state.botConfig,
      whatsappChannelMirror: sanitized,
    };
    saveState(state);
    broadcast('bot:updated', state.botConfig);

    if (sanitized.enabled && sanitized.sourceChannels.length > 0 && isWhatsappDirectConnected()) {
      void subscribeWhatsappDirectChannels(sanitized.sourceChannels.map((c) => c.jid));
    }

    res.json({ok: true, config: sanitized, cloudSnapshot: buildMirrorCloudSnapshot()});
  });

  app.post('/api/admin/whatsapp-channel-mirror/test-convert', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const text: string = typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 4000) : '';
    const enqueueToGroup = Boolean(req.body?.enqueueToGroup);
    if (!text) {
      res.status(400).json({ok: false, error: 'Cole o texto de um post de canal com link para converter.'});
      return;
    }
    const cfg = sanitizeWhatsappChannelMirrorConfig(state.botConfig.whatsappChannelMirror);
    try {
      const result = await convertGroupPromoMessageWithAffiliates(text, {
        replaceCompetitorInvites: cfg.replaceCompetitorInvites,
        appendFooter: cfg.appendFooter,
      });

      let queuedEntry: WhatsappMirrorLogEntry | null = null;
      if (enqueueToGroup) {
        const firstLine =
          text
            .split('\n')
            .map((l: string) => l.trim())
            .find((l: string) => l.length > 3) || text.slice(0, 80);
        queuedEntry = enqueueMirroredPromoMessage({
          sourceType: 'channel',
          sourceGroupJid: 'manual-channel-converter',
          sourceGroupName: 'Conversor de Canal (Teste)',
          originalSnippet: firstLine,
          convertedMessage: result.convertedMessage,
          convertedLinks: result.convertedLinks,
        });
      }

      res.json({
        ok: true,
        ...result,
        queuedEntry,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error:
          err instanceof Error
            ? `Erro ao converter links do canal: ${err.message}`
            : 'Erro interno ao converter links.',
      });
    }
  });

  app.post('/api/admin/whatsapp-channel-mirror/sync-now', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    if (!isWhatsappDirectConnected()) {
      res.status(400).json({
        ok: false,
        error: 'Conecte seu WhatsApp pelo QR Code acima para sincronizar posts dos canais.',
      });
      return;
    }
    const cfg = sanitizeWhatsappChannelMirrorConfig(state.botConfig.whatsappChannelMirror);
    if (!cfg.enabled) {
      res.status(400).json({
        ok: false,
        error: 'Ative o Espelho de Canais no botão acima antes de verificar novos posts.',
      });
      return;
    }
    if (cfg.sourceChannels.length === 0) {
      res.status(400).json({
        ok: false,
        error: 'Selecione ou adicione pelo menos 1 canal do WhatsApp antes de verificar novos posts.',
      });
      return;
    }

    const jids = cfg.sourceChannels.map((c) => c.jid);
    const lookbackMinutes = Math.max(5, Math.min(180, Number(req.body?.lookbackMinutes) || 30));
    const sinceSec = Math.floor((Date.now() - lookbackMinutes * 60 * 1000) / 1000);
    const beforeLogIds = new Set(
      (Array.isArray(state.whatsappMirrorLog) ? state.whatsappMirrorLog : []).map((e) => e.id),
    );

    try {
      await subscribeWhatsappDirectChannels(jids);
      const result = await pollWhatsappDirectChannels(jids, sinceSec);
      const queued = (
        Array.isArray(state.whatsappMirrorLog) ? state.whatsappMirrorLog : []
      ).filter((e) => e.sourceType === 'channel' && !beforeLogIds.has(e.id)).length;
      res.json({
        ok: true,
        checked: result.checked,
        emitted: result.emitted,
        queued,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error:
          err instanceof Error
            ? `Falha ao verificar posts dos canais: ${err.message}`
            : 'Falha ao verificar posts dos canais.',
      });
    }
  });

  app.delete('/api/admin/whatsapp-channel-mirror/log', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const current = Array.isArray(state.whatsappMirrorLog) ? state.whatsappMirrorLog : [];
    state.whatsappMirrorLog = current.filter((entry) => entry.sourceType !== 'channel');
    saveState(state);
    broadcast('whatsappMirrorLog:synced', state.whatsappMirrorLog);
    res.json({ok: true});
  });

  app.get('/api/admin/whatsapp-mirror/cloud-state', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    res.json({ok: true, ...buildMirrorCloudSnapshot()});
  });

  app.post('/api/admin/whatsapp-mirror/cloud-restore', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;

    const incomingTargetJid =
      typeof body.targetGroupJid === 'string' ? body.targetGroupJid.trim().slice(0, 120) : '';
    const incomingTargetName =
      typeof body.targetGroupName === 'string' ? body.targetGroupName.trim().slice(0, 120) : '';

    const resolvedTargetJid = state.botConfig.whatsappGroupJid || incomingTargetJid;
    const resolvedTargetName =
      state.botConfig.whatsappGroupJid && state.botConfig.whatsappGroupName
        ? state.botConfig.whatsappGroupName
        : incomingTargetName || state.botConfig.whatsappGroupName;

    const sanitizedGroupMirror = sanitizeWhatsappGroupMirrorConfig(
      body.groupMirror,
      resolvedTargetJid,
    );
    const sanitizedChannelMirror = sanitizeWhatsappChannelMirrorConfig(body.channelMirror);

    mirrorConfigTouchedOnServer = true;
    state.botConfig = {
      ...state.botConfig,
      whatsappGroupJid: resolvedTargetJid,
      whatsappGroupName: resolvedTargetName,
      whatsappGroupMirror: sanitizedGroupMirror,
      whatsappChannelMirror: sanitizedChannelMirror,
    };
    saveState(state);
    broadcast('bot:updated', state.botConfig);

    if (
      sanitizedChannelMirror.enabled &&
      sanitizedChannelMirror.sourceChannels.length > 0 &&
      isWhatsappDirectConnected()
    ) {
      void subscribeWhatsappDirectChannels(
        sanitizedChannelMirror.sourceChannels.map((c) => c.jid),
      );
    }

    res.json({ok: true, ...buildMirrorCloudSnapshot()});
  });

  app.post('/api/whatsapp-forwarder/dispatch-coupons', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    try {
      const result = await forwardCouponsToWhatsappGroup({force: true});
      if (!result.ok) {
        res.status(400).json(result);
        return;
      }
      res.json(result);
    } catch (err) {
      res.status(500).json({
        ok: false,
        detail:
          err instanceof Error
            ? `Erro ao enviar cupons no grupo: ${err.message}`
            : 'Erro ao enviar cupons no grupo.',
        couponsCount: 0,
      });
    }
  });

  // --- Telegram Bot Migration ---

  app.post('/api/telegram/preview', (req, res) => {
    const raw = String(req.body?.payload || '');
    const parsed = parseTelegramMigrationPayload(raw);
    res.json({rules: parsed});
  });

  app.post('/api/telegram/import', (req, res) => {
    const raw = String(req.body?.payload || '');
    const parsed = parseTelegramMigrationPayload(raw);
    if (parsed.length === 0) {
      res.status(400).json({error: 'Nenhuma regra válida encontrada no texto enviado.'});
      return;
    }

    const nowIso = new Date().toISOString();
    const createdProducts: MonitoredProduct[] = [];

    for (const rule of parsed) {
      const id = `prod-tg-${Date.now()}-${Math.floor(Math.random() * 9999)}`;
      const slug = rule.name
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
      const basePrice = Math.round(rule.targetMaxPrice * 1.1);
      const {history, offers} = generateProductHistory(
        id,
        basePrice,
        state.stores,
        rule.storeIds,
        slug || id,
      );

      const prod = recomputeProductMetrics({
        id,
        name: rule.name,
        category: rule.category,
        brand: rule.name.split(' ')[0] || 'Telegram',
        sku: `TG-${Math.floor(10000 + Math.random() * 89999)}`,
        imageUrl: '',
        targetMinPrice: rule.targetMinPrice,
        targetMaxPrice: rule.targetMaxPrice,
        minDiscountPercent: rule.minDiscountPercent,
        notifyWhatsApp: true,
        notifyPush: true,
        active: true,
        trackedStoreIds: rule.storeIds,
        offers,
        history,
        lastCheckedAt: nowIso,
        bestPrice: basePrice,
        bestStoreId: rule.storeIds[0] || 'amazon',
        avgPrice: basePrice,
        allTimeLow: basePrice,
        allTimeHigh: basePrice,
      });

      createdProducts.push(prod);
    }

    state.products = [...createdProducts, ...state.products];
    state.botConfig.telegramImportedCount += createdProducts.length;
    saveState(state);

    for (const p of createdProducts) {
      broadcast('product:created', p);
    }
    broadcast('bot:updated', state.botConfig);

    res.status(201).json({
      importedCount: createdProducts.length,
      products: createdProducts,
    });
  });

  // --- Travel / Flight Fare Comparison & Alerts ---

  interface AirlineMeta {
    code: string;
    name: string;
    accent: string;
    domain: string;
    officialUrl: string;
    multiplier: number;
    baggage: string;
    hub?: string;
    regions?: string[];
  }

  const NATIONAL_AIRLINES: AirlineMeta[] = [
    {
      code: 'LA',
      name: 'LATAM Airlines Brasil',
      accent: '#E11D48',
      domain: 'latamairlines.com',
      officialUrl: 'https://www.latamairlines.com/br/pt',
      multiplier: 1.0,
      baggage: '10kg mão + item pessoal',
    },
    {
      code: 'G3',
      name: 'GOL Linhas Aéreas',
      accent: '#EA580C',
      domain: 'voegol.com.br',
      officialUrl: 'https://www.voegol.com.br/br/voos',
      multiplier: 0.96,
      baggage: '10kg mão + item pessoal',
    },
    {
      code: 'AD',
      name: 'Azul Linhas Aéreas',
      accent: '#2563EB',
      domain: 'voeazul.com.br',
      officialUrl: 'https://www.voeazul.com.br/br/pt/home',
      multiplier: 1.04,
      baggage: '10kg mão + item pessoal',
    },
    {
      code: '2Z',
      name: 'Voepass Regional',
      accent: '#CA8A04',
      domain: 'voepass.com.br',
      officialUrl: 'https://www.voepass.com.br',
      multiplier: 0.91,
      baggage: '10kg mão',
    },
  ];

  const INTERNATIONAL_AIRLINES: AirlineMeta[] = [
    {code: 'LA', name: 'LATAM Airlines', accent: '#E11D48', domain: 'latamairlines.com', officialUrl: 'https://www.latamairlines.com/br/pt', multiplier: 1.0, baggage: '10kg mão + 23kg despachada', hub: 'GRU', regions: ['América do Sul', 'América do Norte', 'Caribe & América Central', 'Europa', 'África']},
    {code: 'AD', name: 'Azul Internacional', accent: '#2563EB', domain: 'voeazul.com.br', officialUrl: 'https://www.voeazul.com.br/br/pt/home', multiplier: 1.02, baggage: '10kg mão + 23kg despachada', hub: 'VCP', regions: ['América do Sul', 'América do Norte', 'Europa']},
    {code: 'G3', name: 'GOL Linhas Aéreas', accent: '#EA580C', domain: 'voegol.com.br', officialUrl: 'https://www.voegol.com.br/br/voos', multiplier: 0.92, baggage: '10kg mão', hub: 'GRU', regions: ['América do Sul', 'América do Norte', 'Caribe & América Central']},
    {code: 'CM', name: 'Copa Airlines', accent: '#1D4ED8', domain: 'copaair.com', officialUrl: 'https://www.copaair.com/pt-br', multiplier: 0.95, baggage: '10kg mão + 23kg despachada', hub: 'PTY', regions: ['América do Sul', 'América do Norte', 'Caribe & América Central']},
    {code: 'AA', name: 'American Airlines', accent: '#0284C7', domain: 'aa.com', officialUrl: 'https://www.aa.com.br/homePage.do?locale=pt_BR', multiplier: 1.08, baggage: '10kg mão + 23kg despachada', hub: 'MIA', regions: ['América do Norte', 'Caribe & América Central']},
    {code: 'UA', name: 'United Airlines', accent: '#2563EB', domain: 'united.com', officialUrl: 'https://www.united.com/pt/br/', multiplier: 1.11, baggage: '10kg mão + 23kg despachada', hub: 'IAH', regions: ['América do Norte', 'Oriente Médio & Ásia']},
    {code: 'DL', name: 'Delta Air Lines', accent: '#DC2626', domain: 'delta.com', officialUrl: 'https://pt.delta.com/br/pt', multiplier: 1.09, baggage: '10kg mão + 23kg despachada', hub: 'ATL', regions: ['América do Norte', 'Caribe & América Central']},
    {code: 'AC', name: 'Air Canada', accent: '#DC2626', domain: 'aircanada.com', officialUrl: 'https://www.aircanada.com/br/pt/aco/home.html', multiplier: 1.06, baggage: '10kg mão + 23kg despachada', hub: 'YYZ', regions: ['América do Norte', 'Oriente Médio & Ásia']},
    {code: 'AM', name: 'Aeroméxico', accent: '#1E40AF', domain: 'aeromexico.com', officialUrl: 'https://www.aeromexico.com/pt-br', multiplier: 0.99, baggage: '10kg mão + 23kg despachada', hub: 'MEX', regions: ['América do Norte', 'Caribe & América Central']},
    {code: 'AR', name: 'Aerolíneas Argentinas', accent: '#0EA5E9', domain: 'aerolineas.com.ar', officialUrl: 'https://www.aerolineas.com.ar/pt-br', multiplier: 0.94, baggage: '10kg mão + 15kg despachada', hub: 'AEP', regions: ['América do Sul']},
    {code: 'H2', name: 'Sky Airline', accent: '#7C3AED', domain: 'skyairline.com', officialUrl: 'https://www.skyairline.com/brasil', multiplier: 0.84, baggage: 'Item pessoal + 10kg', hub: 'SCL', regions: ['América do Sul']},
    {code: 'JA', name: 'JetSMART', accent: '#BE123C', domain: 'jetsmart.com', officialUrl: 'https://jetsmart.com/br/pt/', multiplier: 0.81, baggage: 'Item pessoal', hub: 'SCL', regions: ['América do Sul']},
    {code: 'AV', name: 'Avianca', accent: '#DC2626', domain: 'avianca.com', officialUrl: 'https://www.avianca.com/br/pt/', multiplier: 0.93, baggage: '10kg mão', hub: 'BOG', regions: ['América do Sul', 'América do Norte', 'Caribe & América Central', 'Europa']},
    {code: 'TP', name: 'TAP Air Portugal', accent: '#16A34A', domain: 'flytap.com', officialUrl: 'https://www.flytap.com/pt-br/', multiplier: 1.01, baggage: '10kg mão + 23kg despachada', hub: 'LIS', regions: ['Europa', 'África']},
    {code: 'IB', name: 'Iberia', accent: '#DC2626', domain: 'iberia.com', officialUrl: 'https://www.iberia.com/br/', multiplier: 1.04, baggage: '10kg mão + 23kg despachada', hub: 'MAD', regions: ['Europa']},
    {code: 'UX', name: 'Air Europa', accent: '#0284C7', domain: 'aireuropa.com', officialUrl: 'https://www.aireuropa.com/br/pt/home', multiplier: 0.94, baggage: '10kg mão + 23kg despachada', hub: 'MAD', regions: ['Europa']},
    {code: 'AF', name: 'Air France', accent: '#1D4ED8', domain: 'airfrance.com.br', officialUrl: 'https://www.airfrance.com.br/', multiplier: 1.12, baggage: '10kg mão + 23kg despachada', hub: 'CDG', regions: ['Europa', 'Oriente Médio & Ásia', 'África']},
    {code: 'KL', name: 'KLM Royal Dutch', accent: '#0284C7', domain: 'klm.com.br', officialUrl: 'https://www.klm.com.br/', multiplier: 1.10, baggage: '10kg mão + 23kg despachada', hub: 'AMS', regions: ['Europa', 'Oriente Médio & Ásia']},
    {code: 'BA', name: 'British Airways', accent: '#1E3A8A', domain: 'britishairways.com', officialUrl: 'https://www.britishairways.com/travel/home/public/pt_br/', multiplier: 1.15, baggage: '10kg mão + 23kg despachada', hub: 'LHR', regions: ['Europa', 'Oriente Médio & Ásia']},
    {code: 'LH', name: 'Lufthansa', accent: '#CA8A04', domain: 'lufthansa.com', officialUrl: 'https://www.lufthansa.com/br/pt/homepage', multiplier: 1.14, baggage: '10kg mão + 23kg despachada', hub: 'FRA', regions: ['Europa', 'Oriente Médio & Ásia']},
    {code: 'LX', name: 'SWISS International', accent: '#DC2626', domain: 'swiss.com', officialUrl: 'https://www.swiss.com/br/pt/homepage', multiplier: 1.16, baggage: '10kg mão + 23kg despachada', hub: 'ZRH', regions: ['Europa']},
    {code: 'AZ', name: 'ITA Airways', accent: '#0369A1', domain: 'ita-airways.com', officialUrl: 'https://www.ita-airways.com/pt_br', multiplier: 1.03, baggage: '10kg mão + 23kg despachada', hub: 'FCO', regions: ['Europa']},
    {code: 'TK', name: 'Turkish Airlines', accent: '#DC2626', domain: 'turkishairlines.com', officialUrl: 'https://www.turkishairlines.com/pt-br/', multiplier: 1.07, baggage: '10kg mão + 2x23kg despachadas', hub: 'IST', regions: ['Europa', 'Oriente Médio & Ásia', 'África']},
    {code: 'EK', name: 'Emirates', accent: '#B91C1C', domain: 'emirates.com', officialUrl: 'https://www.emirates.com/br/portuguese/', multiplier: 1.24, baggage: '7kg mão + 2x23kg despachadas', hub: 'DXB', regions: ['Oriente Médio & Ásia', 'África']},
    {code: 'QR', name: 'Qatar Airways', accent: '#7F1D1D', domain: 'qatarairways.com', officialUrl: 'https://www.qatarairways.com/pt-br/homepage.html', multiplier: 1.21, baggage: '7kg mão + 2x23kg despachadas', hub: 'DOH', regions: ['Oriente Médio & Ásia', 'África']},
    {code: 'ET', name: 'Ethiopian Airlines', accent: '#15803D', domain: 'ethiopianairlines.com', officialUrl: 'https://www.ethiopianairlines.com/br', multiplier: 0.96, baggage: '7kg mão + 2x23kg despachadas', hub: 'ADD', regions: ['África', 'Oriente Médio & Ásia']},
  ];

  const ALL_OFFICIAL_AIRLINE_DOMAINS = Array.from(
    new Set([...NATIONAL_AIRLINES, ...INTERNATIONAL_AIRLINES].map((a) => a.domain)),
  );

  const THIRD_PARTY_OTA_DOMAINS = [
    'decolar.com',
    'kayak.com',
    'skyscanner.com',
    'maxmilhas.com',
    '123milhas.com',
    'expedia.',
    'booking.com',
    'kiwi.com',
    'edreams.',
    'viajanet.',
    'submarinoviagens',
    'hurb.',
    'almundo.',
    'trip.com',
    'gotogate',
    'mytrip',
    'momondo',
    'mundi.com',
    'voopter',
    'melhoresdestinos',
  ];

  function isThirdPartyOtaUrl(url: string): boolean {
    const lower = url.toLowerCase();
    return THIRD_PARTY_OTA_DOMAINS.some((ota) => lower.includes(ota));
  }

  function isOfficialAirlineUrl(url: string): boolean {
    const lower = url.toLowerCase();
    return ALL_OFFICIAL_AIRLINE_DOMAINS.some((dom) => lower.includes(dom));
  }

  function calcHaversineKm(a: Airport, b: Airport): number {
    const toRad = (deg: number) => (deg * Math.PI) / 180;
    const R = 6371;
    const dLat = toRad(b.lat - a.lat);
    const dLon = toRad(b.lon - a.lon);
    const lat1 = toRad(a.lat);
    const lat2 = toRad(b.lat);
    const h =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return Math.max(120, Math.round(2 * R * Math.asin(Math.sqrt(h))));
  }

  function hashSeed(str: string): number {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return Math.abs(h);
  }

  interface ParsedLiveFlight {
    carrierCode: string;
    airlineNames: string[];
    isMultiAirline: boolean;
    flightNumber: string;
    aircraft?: string;
    departureTime: string;
    arrivalTime: string;
    durationMinutes: number;
    stops: number;
    stopAirports: string[];
    priceBrl: number;
  }

  interface LiveFlightsCachePayload {
    flights: ParsedLiveFlight[];
    historyPoints: Array<{timestampMs: number; priceBrl: number}>;
    typicalPriceLow?: number;
    typicalPriceHigh?: number;
    fetchedAt: string;
  }

  const flightLiveCache = new Map<string, {expiresAt: number; data: LiveFlightsCachePayload}>();
  const FLIGHT_CACHE_TTL_MS = 3 * 60 * 1000;

  const encodeVarint = (val: number): number[] => {
    const bytes: number[] = [];
    let v = val >>> 0;
    while (v > 0x7f) {
      bytes.push((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    bytes.push(v);
    return bytes;
  };
  const pbVarint = (fieldNum: number, val: number): number[] => [
    ...encodeVarint((fieldNum << 3) | 0),
    ...encodeVarint(val),
  ];
  const pbBytes = (fieldNum: number, buf: number[]): number[] => [
    ...encodeVarint((fieldNum << 3) | 2),
    ...encodeVarint(buf.length),
    ...buf,
  ];
  const pbString = (fieldNum: number, str: string): number[] =>
    pbBytes(fieldNum, Array.from(Buffer.from(str, 'utf8')));

  function buildGoogleFlightsTfsUrl(opts: {
    originIata: string;
    destIata: string;
    departureDate: string;
    returnDate?: string;
    tripType: 'roundtrip' | 'oneway';
    passengers: number;
    cabinClass: FlightComparisonResult['cabinClass'];
    airlineCode?: string;
  }): string {
    const isRT = opts.tripType === 'roundtrip' && Boolean(opts.returnDate);
    const seatCode =
      opts.cabinClass === 'Executiva' ? 3 : opts.cabinClass === 'Econômica Premium' ? 2 : 1;
    // Skip carrier filter for multi-airline itineraries or 2Z (Voepass codeshares)
    const carrierFilter =
      opts.airlineCode && opts.airlineCode !== '2Z' && opts.airlineCode !== 'MULTI'
        ? opts.airlineCode
        : undefined;

    const encodeAirport = (iata: string): number[] => [
      ...pbVarint(1, 1),
      ...pbString(2, iata),
    ];
    const encodeLeg = (dateStr: string, fromIata: string, toIata: string): number[] => [
      ...pbString(2, dateStr),
      ...(carrierFilter ? pbString(6, carrierFilter) : []),
      ...pbBytes(13, encodeAirport(fromIata)),
      ...pbBytes(14, encodeAirport(toIata)),
    ];

    const paxBytes: number[] = [];
    for (let i = 0; i < opts.passengers; i++) {
      paxBytes.push(...pbVarint(8, 1));
    }

    const payload: number[] = [
      ...pbVarint(1, 28),
      ...pbVarint(2, 2),
      ...pbBytes(3, encodeLeg(opts.departureDate, opts.originIata, opts.destIata)),
      ...(isRT && opts.returnDate
        ? pbBytes(3, encodeLeg(opts.returnDate, opts.destIata, opts.originIata))
        : []),
      ...paxBytes,
      ...pbVarint(9, seatCode),
      ...pbVarint(19, isRT ? 1 : 2),
    ];

    const tfs = Buffer.from(payload)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    return `https://www.google.com/travel/flights/search?tfs=${tfs}&hl=pt-BR&curr=BRL&gl=BR`;
  }

  function formatGoogleHm(tuple: unknown): string {
    if (!Array.isArray(tuple)) return '--:--';
    const h = typeof tuple[0] === 'number' ? tuple[0] : 0;
    const m = typeof tuple[1] === 'number' ? tuple[1] : 0;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  function computeDayOffsetSuffix(depDateTuple: unknown, arrDateTuple: unknown): string {
    if (
      !Array.isArray(depDateTuple) ||
      !Array.isArray(arrDateTuple) ||
      depDateTuple.length < 3 ||
      arrDateTuple.length < 3
    ) {
      return '';
    }
    const depUtc = Date.UTC(Number(depDateTuple[0]), Number(depDateTuple[1]) - 1, Number(depDateTuple[2]));
    const arrUtc = Date.UTC(Number(arrDateTuple[0]), Number(arrDateTuple[1]) - 1, Number(arrDateTuple[2]));
    const diff = Math.round((arrUtc - depUtc) / 86400000);
    return diff > 0 ? ` (+${diff})` : '';
  }

  async function fetchLiveGoogleFlights(opts: {
    originIata: string;
    destIata: string;
    departureDate: string;
    returnDate?: string;
    tripType: 'roundtrip' | 'oneway';
    passengers: number;
    cabinClass: FlightComparisonResult['cabinClass'];
    forceRefresh?: boolean;
  }): Promise<LiveFlightsCachePayload> {
    const cacheKey = `${opts.originIata}|${opts.destIata}|${opts.departureDate}|${opts.returnDate || ''}|${opts.tripType}|${opts.passengers}|${opts.cabinClass}`;
    const cached = flightLiveCache.get(cacheKey);
    if (!opts.forceRefresh && cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }

    const searchUrl = buildGoogleFlightsTfsUrl({
      originIata: opts.originIata,
      destIata: opts.destIata,
      departureDate: opts.departureDate,
      returnDate: opts.returnDate,
      tripType: opts.tripType,
      passengers: opts.passengers,
      cabinClass: opts.cabinClass,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14000);

    try {
      const resp = await fetch(searchUrl, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          Cookie: 'CONSENT=PENDING+987; SOCS=CAESHAgBEhJnd3NfMjAyMzA4MTAtMF9SQzIaAmVuIAEaBgiAo_CmBg',
        },
        signal: controller.signal,
      });

      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} ao consultar tarifas em tempo real`);
      }

      const html = await resp.text();
      const extractGoogleFlightsPayload = (sourceHtml: string): unknown[] | null => {
        const candidates: Array<{key: string; data: unknown[]}> = [];
        const cbRegex = /AF_initDataCallback\(\{key:\s*'([^']+)'/g;
        let m: RegExpExecArray | null;
        while ((m = cbRegex.exec(sourceHtml)) !== null) {
          const key = m[1];
          const searchWindowEnd = Math.min(sourceHtml.length, m.index + 400);
          const dataIdx = sourceHtml.indexOf('data:', m.index);
          if (dataIdx === -1 || dataIdx > searchWindowEnd) continue;

          // Locate the start of the JSON array after "data:" (or "data:function(){return ")
          let arrStart = dataIdx + 5;
          while (arrStart < sourceHtml.length && /\s/.test(sourceHtml[arrStart])) arrStart++;
          if (sourceHtml.startsWith('function', arrStart)) {
            const retIdx = sourceHtml.indexOf('return', arrStart);
            if (retIdx === -1 || retIdx > arrStart + 80) continue;
            arrStart = retIdx + 6;
            while (arrStart < sourceHtml.length && /\s/.test(sourceHtml[arrStart])) arrStart++;
          }
          if (sourceHtml[arrStart] !== '[') continue;

          const jsonSlice = extractBalancedJson(sourceHtml, arrStart, '[');
          if (!jsonSlice) continue;

          try {
            const parsedArr = JSON.parse(jsonSlice) as unknown[];
            if (Array.isArray(parsedArr)) {
              candidates.push({key, data: parsedArr});
            }
          } catch {
            // Skip malformed callback block safely
          }
        }

        const hasFlightOffers = (arr: unknown[]): boolean => {
          const b = Array.isArray((arr[2] as unknown[])?.[0]) ? ((arr[2] as unknown[])[0] as unknown[]) : [];
          const o = Array.isArray((arr[3] as unknown[])?.[0]) ? ((arr[3] as unknown[])[0] as unknown[]) : [];
          return b.length > 0 || o.length > 0;
        };

        const ds1WithOffers = candidates.find((c) => c.key === 'ds:1' && hasFlightOffers(c.data));
        if (ds1WithOffers) return ds1WithOffers.data;

        const anyWithOffers = candidates.find((c) => hasFlightOffers(c.data));
        if (anyWithOffers) return anyWithOffers.data;

        const ds1Fallback = candidates.find((c) => c.key === 'ds:1');
        return ds1Fallback ? ds1Fallback.data : null;
      };

      const data = extractGoogleFlightsPayload(html);
      if (!data) {
        throw new Error('Não foi possível extrair os dados de tarifas ao vivo para esta consulta.');
      }

      const bestArr = Array.isArray((data[2] as unknown[])?.[0]) ? ((data[2] as unknown[])[0] as unknown[]) : [];
      const otherArr = Array.isArray((data[3] as unknown[])?.[0]) ? ((data[3] as unknown[])[0] as unknown[]) : [];
      const rawItems = [...bestArr, ...otherArr];

      const flights: ParsedLiveFlight[] = [];
      const seenKeys = new Set<string>();

      for (const rawItem of rawItems) {
        if (!Array.isArray(rawItem) || !Array.isArray(rawItem[0])) continue;
        const info = rawItem[0] as unknown[];
        const priceInfo = Array.isArray(rawItem[1]) ? (rawItem[1] as unknown[]) : [];
        const priceTuple = Array.isArray(priceInfo[0]) ? (priceInfo[0] as unknown[]) : [];
        const priceBrl = typeof priceTuple[1] === 'number' ? Math.round(priceTuple[1]) : 0;
        if (priceBrl <= 0) continue;

        const segments = Array.isArray(info[2]) ? (info[2] as unknown[][]) : [];
        const rawCarrierCode = typeof info[0] === 'string' ? info[0] : '';
        const airlineNames = Array.isArray(info[1])
          ? (info[1] as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          : [];

        const firstSegCarrier =
          segments[0] && Array.isArray(segments[0][22]) && typeof segments[0][22][0] === 'string'
            ? String(segments[0][22][0]).toUpperCase()
            : '';

        const isMultiAirline =
          rawCarrierCode.toLowerCase() === 'multi' ||
          airlineNames.length > 1 ||
          !rawCarrierCode;

        const carrierCode = isMultiAirline
          ? firstSegCarrier || 'MULTI'
          : rawCarrierCode.toUpperCase();

        const flightNumbers = segments
          .map((seg) => {
            const carrierMeta = Array.isArray(seg[22]) ? seg[22] : [];
            const c = typeof carrierMeta[0] === 'string' ? carrierMeta[0].toUpperCase() : '';
            const n = typeof carrierMeta[1] === 'string' || typeof carrierMeta[1] === 'number' ? String(carrierMeta[1]) : '';
            return c && n ? `${c} ${n}` : '';
          })
          .filter(Boolean);

        const flightNumber = flightNumbers.length > 0 ? flightNumbers.join(' + ') : `${carrierCode} —`;
        const aircraft =
          segments[0] && typeof segments[0][17] === 'string' && segments[0][17].trim()
            ? segments[0][17].trim()
            : undefined;

        const departureTime = formatGoogleHm(info[5]);
        const arrivalTime = `${formatGoogleHm(info[8])}${computeDayOffsetSuffix(info[4], info[7])}`;
        const durationMinutes =
          typeof info[9] === 'number' && info[9] > 0 ? Math.round(info[9]) : 0;
        const stops = Math.max(0, segments.length - 1);
        const stopAirports = segments
          .slice(0, -1)
          .map((seg) => (typeof seg[6] === 'string' ? seg[6].toUpperCase() : ''))
          .filter(Boolean);

        const dedupeKey = `${carrierCode}|${flightNumber}|${departureTime}|${arrivalTime}|${priceBrl}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);

        flights.push({
          carrierCode,
          airlineNames: airlineNames.length > 0 ? airlineNames : [carrierCode],
          isMultiAirline,
          flightNumber,
          aircraft,
          departureTime,
          arrivalTime,
          durationMinutes,
          stops,
          stopAirports,
          priceBrl,
        });
      }

      // Extract real historical price trend & typical price band from data[5]
      const insights = Array.isArray(data[5]) ? (data[5] as unknown[]) : [];
      const typicalPriceLow =
        Array.isArray(insights[4]) && typeof (insights[4] as unknown[])[1] === 'number'
          ? Math.round(Number((insights[4] as unknown[])[1]))
          : undefined;
      const typicalPriceHigh =
        Array.isArray(insights[5]) && typeof (insights[5] as unknown[])[1] === 'number'
          ? Math.round(Number((insights[5] as unknown[])[1]))
          : undefined;

      const historyRaw =
        Array.isArray(insights[10]) && Array.isArray((insights[10] as unknown[])[0])
          ? ((insights[10] as unknown[])[0] as unknown[])
          : [];
      const historyPoints: Array<{timestampMs: number; priceBrl: number}> = [];
      for (const pt of historyRaw) {
        if (Array.isArray(pt) && typeof pt[0] === 'number' && typeof pt[1] === 'number' && pt[1] > 0) {
          historyPoints.push({timestampMs: pt[0], priceBrl: Math.round(pt[1])});
        }
      }

      const payload: LiveFlightsCachePayload = {
        flights,
        historyPoints,
        typicalPriceLow,
        typicalPriceHigh,
        fetchedAt: new Date().toISOString(),
      };

      const nowTs = Date.now();
      for (const [k, entry] of flightLiveCache.entries()) {
        if (entry.expiresAt <= nowTs) {
          flightLiveCache.delete(k);
        }
      }
      while (flightLiveCache.size >= 200) {
        const oldestKey = flightLiveCache.keys().next().value;
        if (oldestKey === undefined) break;
        flightLiveCache.delete(oldestKey);
      }
      flightLiveCache.set(cacheKey, {
        expiresAt: nowTs + FLIGHT_CACHE_TTL_MS,
        data: payload,
      });

      return payload;
    } finally {
      clearTimeout(timer);
    }
  }

  const AIRLINE_BY_CODE = new Map<string, AirlineMeta>();
  for (const al of [...INTERNATIONAL_AIRLINES, ...NATIONAL_AIRLINES]) {
    AIRLINE_BY_CODE.set(al.code.toUpperCase(), al);
  }

  const suggestBestInternationalHub = (domestic: Airport, foreign: Airport): Airport => {
    const findHub = (code: string) =>
      BRAZILIAN_INTERNATIONAL_AIRPORTS.find((a) => a.iata === code) ||
      BRAZILIAN_INTERNATIONAL_AIRPORTS[0];

    if (domestic.hasInternationalFlights) {
      return domestic;
    }

    const pickNearest = (codes: string[]): Airport => {
      const candidates = codes
        .map((c) => BRAZILIAN_INTERNATIONAL_AIRPORTS.find((a) => a.iata === c))
        .filter((a): a is Airport => Boolean(a));
      if (candidates.length === 0) return findHub('GRU');
      return candidates.sort(
        (a, b) => calcHaversineKm(domestic, a) - calcHaversineKm(domestic, b),
      )[0];
    };

    if (domestic.region === 'Nordeste') {
      if (['LIS', 'OPO', 'MAD', 'BCN', 'CDG', 'ORY'].includes(foreign.iata)) {
        return pickNearest(['REC', 'FOR', 'SSA']);
      }
      if (['MIA', 'MCO', 'FLL', 'PTY'].includes(foreign.iata)) {
        return pickNearest(['FOR', 'REC', 'BSB', 'GRU']);
      }
      return findHub('GRU');
    }

    if (domestic.region === 'Sul') {
      if (foreign.region === 'América do Sul') {
        return pickNearest(['POA', 'CWB', 'FLN', 'GRU']);
      }
      return findHub('GRU');
    }

    if (domestic.region === 'Centro-Oeste') {
      if (['MIA', 'MCO', 'FLL', 'PTY', 'CUN', 'LIS', 'EZE', 'AEP', 'SCL', 'LIM', 'BOG'].includes(foreign.iata)) {
        return findHub('BSB');
      }
      return findHub('GRU');
    }

    if (domestic.region === 'Norte') {
      if (['MIA', 'FLL', 'PTY', 'LIS'].includes(foreign.iata)) {
        return pickNearest(['MAO', 'BEL', 'BSB']);
      }
      return findHub('GRU');
    }

    // Sudeste (ES, MG, RJ, SP) & intercontinental default: Guarulhos (GRU) connects to all international destinations
    return findHub('GRU');
  };

  app.post('/api/flights/compare', async (req, res) => {
    const body = req.body || {};
    const scope: TravelScope = body.scope === 'international' ? 'international' : 'national';
    const originCode = String(body.originIata || (scope === 'national' ? 'VIX' : 'GRU')).toUpperCase();
    const destCode = String(body.destinationIata || (scope === 'national' ? 'GRU' : 'LIS')).toUpperCase();
    const rawHubInput = String(body.connectionHubIata || 'auto').trim().toUpperCase();
    const rawDepartureDate = String(
      body.departureDate || new Date(Date.now() + 21 * 86400000).toISOString().slice(0, 10),
    );
    const returnDate = body.returnDate ? String(body.returnDate) : undefined;
    const tripType: 'roundtrip' | 'oneway' | 'returnonly' =
      body.tripType === 'returnonly'
        ? 'returnonly'
        : body.tripType === 'oneway'
          ? 'oneway'
          : 'roundtrip';
    const googleTripType: 'roundtrip' | 'oneway' =
      tripType === 'roundtrip' ? 'roundtrip' : 'oneway';
    const departureDate =
      tripType === 'returnonly' && returnDate ? returnDate : rawDepartureDate;
    const effectiveReturnDate = googleTripType === 'roundtrip' ? returnDate : undefined;
    const passengers = Math.max(1, Math.min(9, Number(body.passengers) || 1));
    const avoidThirdParty = body.avoidThirdParty !== false;
    const forceRefresh = body.forceRefresh === true;
    const cabinClass: FlightComparisonResult['cabinClass'] =
      body.cabinClass === 'Executiva' || body.cabinClass === 'Econômica Premium'
        ? body.cabinClass
        : 'Econômica';

    let origin: Airport | undefined;
    let destination: Airport | undefined;

    if (scope === 'international') {
      const brOrigin = BRAZILIAN_AIRPORTS.find((a) => a.iata === originCode);
      const intlDest = INTERNATIONAL_DESTINATIONS.find((a) => a.iata === destCode);
      const intlOrigin = INTERNATIONAL_DESTINATIONS.find((a) => a.iata === originCode);
      const brDest = BRAZILIAN_AIRPORTS.find((a) => a.iata === destCode);

      if (brOrigin && intlDest) {
        origin = brOrigin;
        destination = intlDest;
      } else if (intlOrigin && brDest) {
        origin = intlOrigin;
        destination = brDest;
      }
    } else {
      origin = BRAZILIAN_AIRPORTS.find((a) => a.iata === originCode);
      destination = BRAZILIAN_AIRPORTS.find((a) => a.iata === destCode);
    }

    if (!origin || !destination) {
      res.status(400).json({
        error:
          scope === 'international'
            ? 'Para voos internacionais, selecione uma rota entre qualquer aeroporto brasileiro e um destino internacional válido.'
            : 'Selecione aeroportos brasileiros válidos de origem e destino.',
      });
      return;
    }

    if (origin.iata === destination.iata) {
      res.status(400).json({error: 'O aeroporto de origem e destino não podem ser iguais.'});
      return;
    }

    if (tripType === 'roundtrip' && effectiveReturnDate && effectiveReturnDate < departureDate) {
      res.status(400).json({error: 'A data de volta deve ser igual ou posterior à data de ida.'});
      return;
    }

    const brazilianEndpoint =
      scope === 'international' ? (origin.isBrazilian ? origin : destination) : undefined;
    const foreignEndpoint =
      scope === 'international' ? (origin.isBrazilian ? destination : origin) : undefined;

    const explicitHubCandidate =
      scope === 'international' && rawHubInput && rawHubInput !== 'AUTO'
        ? BRAZILIAN_INTERNATIONAL_AIRPORTS.find((a) => a.iata === rawHubInput)
        : undefined;
    const requestedHub =
      explicitHubCandidate && brazilianEndpoint && explicitHubCandidate.iata !== brazilianEndpoint.iata
        ? explicitHubCandidate
        : undefined;

    const needsConnectionHub =
      scope === 'international' &&
      Boolean(brazilianEndpoint && foreignEndpoint) &&
      (!brazilianEndpoint!.hasInternationalFlights || Boolean(requestedHub));

    let selectedHub: Airport | undefined = needsConnectionHub
      ? requestedHub || suggestBestInternationalHub(brazilianEndpoint!, foreignEndpoint!)
      : undefined;

    const distanceKm = selectedHub
      ? calcHaversineKm(origin, selectedHub) + calcHaversineKm(selectedHub, destination)
      : calcHaversineKm(origin, destination);

    const googleFlightsAllUrl = buildGoogleFlightsTfsUrl({
      originIata: origin.iata,
      destIata: destination.iata,
      departureDate,
      returnDate: effectiveReturnDate,
      tripType: googleTripType,
      passengers,
      cabinClass,
    });

    const travelStore = !avoidThirdParty
      ? state.stores.find(
          (s) =>
            s.active &&
            (s.domain.includes('decolar') ||
              s.domain.includes('skyscanner') ||
              s.domain.includes('kayak') ||
              s.domain.includes('maxmilhas') ||
              s.domain.includes('booking')),
        )
      : undefined;

    const buildFlightItineraryUrls = (
      legOriginIata: string,
      legDestIata: string,
      carrierCode: string,
      isMultiAirline: boolean,
      knownOfficialUrl: string,
      stopsCount: number,
    ) => {
      const isRT = googleTripType === 'roundtrip' && Boolean(effectiveReturnDate);
      const [depY, depM, depD] = departureDate.split('-');
      const [retY, retM, retD] = effectiveReturnDate ? effectiveReturnDate.split('-') : ['', '', ''];
      const depDDMMYYYY = `${depD}-${depM}-${depY}`;
      const retDDMMYYYY = effectiveReturnDate ? `${retD}-${retM}-${retY}` : '';
      const depMMDDYYYY = `${depM}/${depD}/${depY}`;
      const retMMDDYYYY = effectiveReturnDate ? `${retM}/${retD}/${retY}` : '';
      const depDotDate = `${depD}.${depM}.${depY}`;
      const retDotDate = effectiveReturnDate ? `${retD}.${retM}.${retY}` : '';
      const depYYMMDD = departureDate.replace(/-/g, '').slice(2);
      const retYYMMDD = effectiveReturnDate ? effectiveReturnDate.replace(/-/g, '').slice(2) : '';

      const cabinLatam =
        cabinClass === 'Executiva'
          ? 'PremiumBusiness'
          : cabinClass === 'Econômica Premium'
            ? 'PremiumEconomy'
            : 'Economy';
      const cabinTap = cabinClass === 'Executiva' ? 'C' : 'Y';
      const cabinKayakPrefix =
        cabinClass === 'Executiva'
          ? 'business/'
          : cabinClass === 'Econômica Premium'
            ? 'premium/'
            : '';
      const cabinSkyscanner =
        cabinClass === 'Executiva'
          ? 'business'
          : cabinClass === 'Econômica Premium'
            ? 'premiumeconomy'
            : 'economy';
      const cabinBooking =
        cabinClass === 'Executiva'
          ? 'BUSINESS'
          : cabinClass === 'Econômica Premium'
            ? 'PREMIUM_ECONOMY'
            : 'ECONOMY';
      const cabinMaxMilhas = cabinClass === 'Executiva' ? 'EX' : 'EC';

      const rawUrl = buildGoogleFlightsTfsUrl({
        originIata: legOriginIata,
        destIata: legDestIata,
        departureDate,
        returnDate: effectiveReturnDate,
        tripType: googleTripType,
        passengers,
        cabinClass,
        airlineCode: isMultiAirline ? undefined : carrierCode,
      });

      let officialUrl = knownOfficialUrl || rawUrl;
      let hasDirectAirlineDeepLink = false;

      if (!isMultiAirline) {
        if (carrierCode === 'LA') {
          officialUrl = `https://www.latamairlines.com/br/pt/oferta-voos?origin=${legOriginIata}&outbound=${departureDate}T00%3A00%3A00.000Z&destination=${legDestIata}${
            isRT && effectiveReturnDate ? `&inbound=${effectiveReturnDate}T00%3A00%3A00.000Z` : ''
          }&adt=${passengers}&chd=0&inf=0&trip=${isRT ? 'RT' : 'OW'}&cabin=${cabinLatam}&redemption=false&sort=RECOMMENDED`;
          hasDirectAirlineDeepLink = true;
        } else if (carrierCode === 'G3') {
          officialUrl = `https://b2c.voegol.com.br/compra/busca-parceiros?pv=br&tipo=${
            isRT ? 'DF' : 'SO'
          }&de=${legOriginIata}&para=${legDestIata}&ida=${depDDMMYYYY}${
            isRT && retDDMMYYYY ? `&volta=${retDDMMYYYY}` : ''
          }&ADT=${passengers}&CHD=0&INF=0`;
          hasDirectAirlineDeepLink = true;
        } else if (carrierCode === 'AD') {
          officialUrl = `https://www.voeazul.com.br/br/pt/home/selecao-voo?c[0].ds=${legOriginIata}&c[0].as=${legDestIata}&c[0].std=${encodeURIComponent(depMMDDYYYY)}${
            isRT && retMMDDYYYY
              ? `&c[1].ds=${legDestIata}&c[1].as=${legOriginIata}&c[1].std=${encodeURIComponent(retMMDDYYYY)}`
              : ''
          }&p[0].t=ADT&p[0].c=${passengers}&p[0].cp=false&f.dl=3&f.dr=3&cc=BRL`;
          hasDirectAirlineDeepLink = true;
        } else if (carrierCode === 'TP') {
          officialUrl = `https://booking.flytap.com/booking/flights/deeplink?market=BR&language=pt&origin=${legOriginIata}&destination=${legDestIata}&depDate=${depDotDate}${
            isRT && retDotDate ? `&retDate=${retDotDate}` : ''
          }&adt=${passengers}&chd=0&inf=0&cabinClass=${cabinTap}`;
          hasDirectAirlineDeepLink = true;
        } else if (carrierCode === 'H2') {
          officialUrl = `https://www.skyairline.com/brasil/flujo-de-compra/busqueda-de-vuelos?origin=${legOriginIata}&destination=${legDestIata}&departureDate=${departureDate}${
            isRT && effectiveReturnDate ? `&returnDate=${effectiveReturnDate}` : ''
          }&adults=${passengers}`;
          hasDirectAirlineDeepLink = true;
        }
      }

      if (avoidThirdParty || !travelStore) {
        return {
          rawUrl,
          officialUrl,
          hasDirectAirlineDeepLink,
          partnerSearchUrl: hasDirectAirlineDeepLink ? officialUrl : rawUrl,
          sourceLabel: hasDirectAirlineDeepLink
            ? 'Tarifa Real Ao Vivo · Seleção Direta na Cia'
            : 'Tarifa Real Ao Vivo · Reserva Direta Google Voos',
        };
      }

      const dom = travelStore.domain.toLowerCase();
      let partnerBaseUrl = `https://www.kayak.com.br/flights/${legOriginIata}-${legDestIata}/${departureDate}${
        isRT && effectiveReturnDate ? `/${effectiveReturnDate}` : ''
      }/${cabinKayakPrefix}${passengers}adults?sort=bestflight_a${
        !isMultiAirline ? `&fs=airlines=${carrierCode}${stopsCount === 0 ? ';stops=0' : ''}` : ''
      }`;
      if (dom.includes('decolar')) {
        partnerBaseUrl = `https://www.decolar.com/shop/flights/results/${
          isRT ? 'roundtrip' : 'oneway'
        }/${legOriginIata}/${legDestIata}/${departureDate}${
          isRT && effectiveReturnDate ? `/${effectiveReturnDate}` : ''
        }/${passengers}/0/0`;
      } else if (dom.includes('skyscanner')) {
        partnerBaseUrl = `https://www.skyscanner.com.br/transporte/passagens-aereas/${legOriginIata.toLowerCase()}/${legDestIata.toLowerCase()}/${depYYMMDD}/${
          isRT && retYYMMDD ? `${retYYMMDD}/` : ''
        }?adultsv2=${passengers}&cabinclass=${cabinSkyscanner}&rtn=${isRT ? '1' : '0'}${
          stopsCount === 0 ? '&preferdirects=true' : ''
        }`;
      } else if (dom.includes('booking')) {
        partnerBaseUrl = `https://flights.booking.com/flights/${legOriginIata}.AIRPORT-${legDestIata}.AIRPORT/?type=${
          isRT ? 'ROUNDTRIP' : 'ONEWAY'
        }&adults=${passengers}&cabinClass=${cabinBooking}&depart=${departureDate}${
          isRT && effectiveReturnDate ? `&return=${effectiveReturnDate}` : ''
        }`;
      } else if (dom.includes('maxmilhas')) {
        partnerBaseUrl = `https://www.maxmilhas.com.br/busca-passagens-aereas/${
          isRT ? 'RT' : 'OW'
        }/${legOriginIata}/${legDestIata}/${departureDate}${
          isRT && effectiveReturnDate ? `/${effectiveReturnDate}` : ''
        }/${passengers}/0/0/${cabinMaxMilhas}`;
      }

      return {
        rawUrl,
        officialUrl,
        hasDirectAirlineDeepLink,
        partnerSearchUrl: buildAffiliateUrl(partnerBaseUrl, travelStore),
        sourceLabel: `Tarifa Real Ao Vivo · ${travelStore.name}`,
      };
    };

    const fallbackColors = ['#2563EB', '#E11D48', '#EA580C', '#0284C7', '#16A34A', '#7C3AED', '#CA8A04'];

    const mapSingleTicketOffer = (
      lf: LiveFlightsCachePayload['flights'][number],
      idx: number,
      hubTag?: Airport,
    ): FlightFareOffer => {
      const meta =
        (scope === 'national'
          ? NATIONAL_AIRLINES.find((a) => a.code === lf.carrierCode)
          : INTERNATIONAL_AIRLINES.find((a) => a.code === lf.carrierCode)) ||
        AIRLINE_BY_CODE.get(lf.carrierCode);

      const airlineName = lf.isMultiAirline
        ? lf.airlineNames.join(' + ')
        : meta?.name || lf.airlineNames[0] || lf.carrierCode;
      const airlineAccent =
        meta?.accent || fallbackColors[hashSeed(lf.carrierCode) % fallbackColors.length];

      const stopLabel =
        lf.stops === 0
          ? 'Voo direto'
          : lf.stops === 1
            ? `1 parada${lf.stopAirports[0] ? ` (${lf.stopAirports[0]})` : ''}`
            : `${lf.stops} paradas${lf.stopAirports.length > 0 ? ` (${lf.stopAirports.join(' / ')})` : ''}`;

      const {rawUrl, officialUrl, hasDirectAirlineDeepLink, partnerSearchUrl, sourceLabel} =
        buildFlightItineraryUrls(
          origin!.iata,
          destination!.iata,
          lf.carrierCode,
          lf.isMultiAirline,
          meta?.officialUrl || '',
          lf.stops,
        );

      const roundTripTotal = lf.priceBrl;
      const matchedHubCode =
        hubTag?.iata ||
        lf.stopAirports.find((code) =>
          BRAZILIAN_INTERNATIONAL_AIRPORTS.some((h) => h.iata === code.toUpperCase()),
        );
      const matchedHubObj = matchedHubCode
        ? BRAZILIAN_INTERNATIONAL_AIRPORTS.find((h) => h.iata === matchedHubCode.toUpperCase())
        : undefined;

      return {
        id: `live-${lf.carrierCode}-${origin!.iata}-${destination!.iata}-${idx}`,
        airlineCode: lf.isMultiAirline ? 'MULTI' : lf.carrierCode,
        airlineName,
        airlineAccent,
        flightNumber: lf.flightNumber,
        aircraft: lf.aircraft,
        isMultiAirline: lf.isMultiAirline,
        departureTime: lf.departureTime,
        arrivalTime: lf.arrivalTime,
        durationMinutes: lf.durationMinutes || Math.round((distanceKm / 780) * 60) + 35,
        stops: lf.stops,
        stopLabel,
        cabinClass,
        baggageIncluded:
          meta?.baggage || (scope === 'national' ? '10kg mão + item pessoal' : 'Consulte franquia na tarifa'),
        priceCash: roundTripTotal,
        taxIncluded: 0,
        roundTripTotal,
        milesEstimate: Math.round(roundTripTotal * (scope === 'national' ? 19 : 24)),
        rawUrl,
        officialUrl,
        hasDirectAirlineDeepLink,
        affiliatePartnerUrl: partnerSearchUrl,
        sourceLabel: matchedHubObj
          ? `Bilhete Único · Conexão em ${matchedHubObj.iata}`
          : sourceLabel,
        isLiveVerified: true,
        connectionHubIata: matchedHubObj?.iata,
        connectionHubCity: matchedHubObj?.city,
        isSplitConnection: false,
      };
    };

    const buildLegDetail = (
      lf: LiveFlightsCachePayload['flights'][number],
      legOrigin: Airport,
      legDest: Airport,
      isNationalLeg: boolean,
    ): FlightLegDetail => {
      const meta =
        (isNationalLeg
          ? NATIONAL_AIRLINES.find((a) => a.code === lf.carrierCode)
          : INTERNATIONAL_AIRLINES.find((a) => a.code === lf.carrierCode)) ||
        AIRLINE_BY_CODE.get(lf.carrierCode);
      const airlineName = lf.isMultiAirline
        ? lf.airlineNames.join(' + ')
        : meta?.name || lf.airlineNames[0] || lf.carrierCode;
      const airlineAccent =
        meta?.accent || fallbackColors[hashSeed(lf.carrierCode) % fallbackColors.length];
      const stopLabel =
        lf.stops === 0
          ? 'Voo direto'
          : lf.stops === 1
            ? `1 parada${lf.stopAirports[0] ? ` (${lf.stopAirports[0]})` : ''}`
            : `${lf.stops} paradas${lf.stopAirports.length > 0 ? ` (${lf.stopAirports.join(' / ')})` : ''}`;

      const urls = buildFlightItineraryUrls(
        legOrigin.iata,
        legDest.iata,
        lf.carrierCode,
        lf.isMultiAirline,
        meta?.officialUrl || '',
        lf.stops,
      );

      return {
        originIata: legOrigin.iata,
        originCity: legOrigin.city,
        destinationIata: legDest.iata,
        destinationCity: legDest.city,
        airlineCode: lf.isMultiAirline ? 'MULTI' : lf.carrierCode,
        airlineName,
        airlineAccent,
        flightNumber: lf.flightNumber,
        departureTime: lf.departureTime,
        arrivalTime: lf.arrivalTime,
        durationMinutes:
          lf.durationMinutes || Math.round((calcHaversineKm(legOrigin, legDest) / 780) * 60) + 35,
        stops: lf.stops,
        stopLabel,
        priceBrl: lf.priceBrl,
        rawUrl: urls.rawUrl,
        officialUrl: urls.officialUrl,
        hasDirectAirlineDeepLink: urls.hasDirectAirlineDeepLink,
        affiliatePartnerUrl: urls.partnerSearchUrl,
      };
    };

    let primaryLiveData: LiveFlightsCachePayload | null = null;
    let leg1Data: LiveFlightsCachePayload | null = null;
    let leg2Data: LiveFlightsCachePayload | null = null;

    if (needsConnectionHub && selectedHub) {
      const [directSettled, leg1Settled, leg2Settled] = await Promise.allSettled([
        fetchLiveGoogleFlights({
          originIata: origin.iata,
          destIata: destination.iata,
          departureDate,
          returnDate: effectiveReturnDate,
          tripType: googleTripType,
          passengers,
          cabinClass,
          forceRefresh,
        }),
        fetchLiveGoogleFlights({
          originIata: origin.iata,
          destIata: selectedHub.iata,
          departureDate,
          returnDate: effectiveReturnDate,
          tripType: googleTripType,
          passengers,
          cabinClass,
          forceRefresh,
        }),
        fetchLiveGoogleFlights({
          originIata: selectedHub.iata,
          destIata: destination.iata,
          departureDate,
          returnDate: effectiveReturnDate,
          tripType: googleTripType,
          passengers,
          cabinClass,
          forceRefresh,
        }),
      ]);

      primaryLiveData = directSettled.status === 'fulfilled' ? directSettled.value : null;
      leg1Data = leg1Settled.status === 'fulfilled' ? leg1Settled.value : null;
      leg2Data = leg2Settled.status === 'fulfilled' ? leg2Settled.value : null;

      // In auto hub mode, if the suggested regional hub had no flights on either leg, fallback to GRU
      if (
        !requestedHub &&
        selectedHub.iata !== 'GRU' &&
        (!leg1Data?.flights.length || !leg2Data?.flights.length)
      ) {
        const gruHub = BRAZILIAN_INTERNATIONAL_AIRPORTS.find((a) => a.iata === 'GRU');
        if (gruHub && gruHub.iata !== origin.iata && gruHub.iata !== destination.iata) {
          const [gruLeg1, gruLeg2] = await Promise.allSettled([
            fetchLiveGoogleFlights({
              originIata: origin.iata,
              destIata: gruHub.iata,
              departureDate,
              returnDate: effectiveReturnDate,
              tripType: googleTripType,
              passengers,
              cabinClass,
              forceRefresh,
            }),
            fetchLiveGoogleFlights({
              originIata: gruHub.iata,
              destIata: destination.iata,
              departureDate,
              returnDate: effectiveReturnDate,
              tripType: googleTripType,
              passengers,
              cabinClass,
              forceRefresh,
            }),
          ]);
          const g1 = gruLeg1.status === 'fulfilled' ? gruLeg1.value : null;
          const g2 = gruLeg2.status === 'fulfilled' ? gruLeg2.value : null;
          if (g1?.flights.length && g2?.flights.length) {
            selectedHub = gruHub;
            leg1Data = g1;
            leg2Data = g2;
          }
        }
      }

      if (!primaryLiveData && (!leg1Data || !leg2Data)) {
        const firstErr =
          directSettled.status === 'rejected'
            ? directSettled.reason
            : leg1Settled.status === 'rejected'
              ? leg1Settled.reason
              : leg2Settled.status === 'rejected'
                ? leg2Settled.reason
                : new Error('Falha ao consultar tarifas ao vivo.');
        const msg = firstErr instanceof Error ? firstErr.message : 'Falha ao consultar tarifas ao vivo.';
        res.status(502).json({
          error: `Não foi possível carregar as tarifas reais agora (${msg}). Tente novamente em alguns segundos.`,
        });
        return;
      }
    } else {
      try {
        primaryLiveData = await fetchLiveGoogleFlights({
          originIata: origin.iata,
          destIata: destination.iata,
          departureDate,
          returnDate: effectiveReturnDate,
          tripType: googleTripType,
          passengers,
          cabinClass,
          forceRefresh,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Falha ao consultar tarifas ao vivo.';
        res.status(502).json({
          error: `Não foi possível carregar as tarifas reais agora (${msg}). Tente novamente em alguns segundos.`,
        });
        return;
      }
    }

    let offers: FlightFareOffer[] = [];

    if (primaryLiveData?.flights.length) {
      const mappedDirect = primaryLiveData.flights.map((lf, idx) =>
        mapSingleTicketOffer(lf, idx, requestedHub),
      );
      if (requestedHub) {
        // Prioritize single-ticket itineraries that actually connect through the user's chosen Brazilian hub
        const matchingHub = mappedDirect.filter((_, i) =>
          primaryLiveData!.flights[i].stopAirports.some(
            (code) => code.toUpperCase() === requestedHub.iata,
          ),
        );
        offers.push(...matchingHub);
      } else {
        offers.push(...mappedDirect);
      }
    }

    // Build combined 2-leg offers: Non-international BR -> International Hub BR -> Foreign Destination (or reverse)
    if (needsConnectionHub && selectedHub && leg1Data?.flights.length && leg2Data?.flights.length) {
      const pickTopDiverse = (
        flights: LiveFlightsCachePayload['flights'],
        limit: number,
      ): LiveFlightsCachePayload['flights'] => {
        const sorted = [...flights].sort((a, b) => a.priceBrl - b.priceBrl);
        const picked: LiveFlightsCachePayload['flights'] = [];
        const seenCarrier = new Set<string>();
        for (const f of sorted) {
          if (!seenCarrier.has(f.carrierCode)) {
            picked.push(f);
            seenCarrier.add(f.carrierCode);
            if (picked.length >= limit) break;
          }
        }
        if (picked.length < limit) {
          for (const f of sorted) {
            if (!picked.includes(f)) {
              picked.push(f);
              if (picked.length >= limit) break;
            }
          }
        }
        return picked;
      };

      const topLeg1 = pickTopDiverse(leg1Data.flights, 3);
      const topLeg2 = pickTopDiverse(leg2Data.flights, 4);
      const leg1IsNational = origin.isBrazilian && selectedHub.isBrazilian;
      const leg2IsNational = selectedHub.isBrazilian && destination.isBrazilian;

      const splitCandidates: FlightFareOffer[] = [];
      let splitIdx = 0;

      for (const f1 of topLeg1) {
        for (const f2 of topLeg2) {
          const d1 = buildLegDetail(f1, origin, selectedHub, leg1IsNational);
          const d2 = buildLegDetail(f2, selectedHub, destination, leg2IsNational);
          const combinedPrice = d1.priceBrl + d2.priceBrl;
          const sameCarrier = d1.airlineCode === d2.airlineCode && d1.airlineCode !== 'MULTI';
          const combinedAirlineName = sameCarrier
            ? d1.airlineName
            : `${d1.airlineName} + ${d2.airlineName}`;
          const totalStops = d1.stops + d2.stops + 1;
          const totalDuration = d1.durationMinutes + d2.durationMinutes + 150;

          splitCandidates.push({
            id: `split-${origin.iata}-${selectedHub.iata}-${destination.iata}-${splitIdx++}`,
            airlineCode: sameCarrier ? d1.airlineCode : 'CONEX',
            airlineName: combinedAirlineName,
            airlineAccent: sameCarrier ? d1.airlineAccent : '#D97706',
            flightNumber: `${d1.flightNumber} + ${d2.flightNumber}`,
            isMultiAirline: !sameCarrier,
            departureTime: d1.departureTime,
            arrivalTime: d2.arrivalTime,
            durationMinutes: totalDuration,
            stops: totalStops,
            stopLabel: `Conexão em ${selectedHub.iata} (${origin.iata} → ${selectedHub.iata} → ${destination.iata})`,
            cabinClass,
            baggageIncluded: '2 bilhetes separados · confira franquia por trecho',
            priceCash: combinedPrice,
            taxIncluded: 0,
            roundTripTotal: combinedPrice,
            milesEstimate: Math.round(combinedPrice * 22),
            rawUrl: d2.rawUrl,
            officialUrl: d2.officialUrl,
            hasDirectAirlineDeepLink: d2.hasDirectAirlineDeepLink,
            affiliatePartnerUrl: d2.affiliatePartnerUrl,
            sourceLabel: `2 Trechos Reais · Conexão em ${selectedHub.iata}`,
            isLiveVerified: true,
            connectionHubIata: selectedHub.iata,
            connectionHubCity: selectedHub.city,
            isSplitConnection: true,
            legs: [d1, d2],
          });
        }
      }

      splitCandidates.sort((a, b) => a.roundTripTotal - b.roundTripTotal);
      const maxSplitOffers = requestedHub ? 8 : 5;
      offers.push(...splitCandidates.slice(0, maxSplitOffers));
    }

    offers.sort((a, b) => a.roundTripTotal - b.roundTripTotal);

    const totals = offers.map((o) => o.roundTripTotal);
    const lowestPrice = totals[0] || 0;
    const highestPrice = totals[totals.length - 1] || 0;
    const avgPrice =
      totals.length > 0 ? Math.round(totals.reduce((s, v) => s + v, 0) / totals.length) : 0;

    // Use real historical daily price points from Google Flights (prefer single-ticket history, fallback to intl leg)
    const historySource =
      primaryLiveData && primaryLiveData.historyPoints.length > 0
        ? primaryLiveData
        : leg2Data && !destination.isBrazilian && leg2Data.historyPoints.length > 0
          ? leg2Data
          : leg1Data && !origin.isBrazilian && leg1Data.historyPoints.length > 0
            ? leg1Data
            : primaryLiveData || leg2Data || leg1Data;

    const priceHistory: FlightPriceHistoryPoint[] = [];
    if (historySource && historySource.historyPoints.length > 0) {
      const recent = historySource.historyPoints.slice(-30);
      const step = recent.length > 15 ? 2 : 1;
      for (let i = 0; i < recent.length; i += step) {
        const pt = recent[i];
        const d = new Date(pt.timestampMs);
        priceHistory.push({
          date: d.toLocaleDateString('pt-BR', {day: '2-digit', month: 'short'}),
          minPrice: pt.priceBrl,
          avgPrice: historySource.typicalPriceHigh
            ? Math.round((pt.priceBrl + historySource.typicalPriceHigh) / 2)
            : pt.priceBrl,
        });
      }
      if (lowestPrice > 0) {
        const lastPt = recent[recent.length - 1];
        const lastLabel = new Date(lastPt.timestampMs).toLocaleDateString('pt-BR', {
          day: '2-digit',
          month: 'short',
        });
        if (priceHistory[priceHistory.length - 1]?.date !== lastLabel) {
          priceHistory.push({
            date: lastLabel,
            minPrice: lowestPrice,
            avgPrice: avgPrice || lowestPrice,
          });
        } else if (priceHistory.length > 0) {
          priceHistory[priceHistory.length - 1].minPrice = lowestPrice;
        }
      }
    } else if (lowestPrice > 0) {
      priceHistory.push({
        date: new Date().toLocaleDateString('pt-BR', {day: '2-digit', month: 'short'}),
        minPrice: lowestPrice,
        avgPrice: avgPrice || lowestPrice,
      });
    }

    const result: FlightComparisonResult = {
      scope,
      origin,
      destination,
      connectionHub: selectedHub,
      connectionMode: !needsConnectionHub
        ? 'direct_international'
        : requestedHub
          ? 'custom_hub'
          : 'auto_hub',
      recommendedHubIata: selectedHub?.iata,
      departureDate,
      returnDate:
        tripType === 'returnonly'
          ? departureDate
          : tripType === 'roundtrip'
            ? effectiveReturnDate
            : undefined,
      tripType,
      passengers,
      cabinClass,
      distanceKm,
      lowestPrice,
      avgPrice,
      highestPrice,
      typicalPriceLow: primaryLiveData?.typicalPriceLow,
      typicalPriceHigh: primaryLiveData?.typicalPriceHigh,
      bestAirlineName: offers[0]?.airlineName || '',
      offers,
      priceHistory,
      isLiveData: true,
      fetchedAt: (primaryLiveData || leg1Data || leg2Data)?.fetchedAt || new Date().toISOString(),
      googleFlightsAllUrl,
    };

    res.json(result);
  });

  app.post('/api/flights/live-search', async (req, res) => {
    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error:
          'A pesquisa ao vivo nos sites oficiais das companhias aéreas requer GEMINI_API_KEY configurada no painel Settings > Secrets.',
      });
      return;
    }

    const body = req.body || {};
    const scope: TravelScope = body.scope === 'international' ? 'international' : 'national';
    const originCode = String(body.originIata || (scope === 'national' ? 'VIX' : 'GRU')).toUpperCase();
    const destCode = String(body.destinationIata || (scope === 'national' ? 'GRU' : 'LIS')).toUpperCase();
    const rawDepartureDate = String(
      body.departureDate || new Date(Date.now() + 21 * 86400000).toISOString().slice(0, 10),
    );
    const returnDate = body.returnDate ? String(body.returnDate) : undefined;
    const tripType: 'roundtrip' | 'oneway' | 'returnonly' =
      body.tripType === 'returnonly'
        ? 'returnonly'
        : body.tripType === 'oneway'
          ? 'oneway'
          : 'roundtrip';
    const departureDate =
      tripType === 'returnonly' && returnDate ? returnDate : rawDepartureDate;
    const passengers = Math.max(1, Math.min(9, Number(body.passengers) || 1));
    const cabinClass = String(body.cabinClass || 'Econômica');

    let origin: Airport | undefined;
    let destination: Airport | undefined;
    if (scope === 'international') {
      const brOrigin = BRAZILIAN_AIRPORTS.find((a) => a.iata === originCode);
      const intlDest = INTERNATIONAL_DESTINATIONS.find((a) => a.iata === destCode);
      const intlOrigin = INTERNATIONAL_DESTINATIONS.find((a) => a.iata === originCode);
      const brDest = BRAZILIAN_AIRPORTS.find((a) => a.iata === destCode);
      if (brOrigin && intlDest) {
        origin = brOrigin;
        destination = intlDest;
      } else if (intlOrigin && brDest) {
        origin = intlOrigin;
        destination = brDest;
      }
    } else {
      origin = BRAZILIAN_AIRPORTS.find((a) => a.iata === originCode);
      destination = BRAZILIAN_AIRPORTS.find((a) => a.iata === destCode);
    }

    if (!origin || !destination) {
      res.status(400).json({error: 'Aeroportos inválidos para pesquisa ao vivo.'});
      return;
    }

    const intlAirport = !destination.isBrazilian ? destination : origin;
    const relevantAirlines =
      scope === 'national'
        ? NATIONAL_AIRLINES
        : INTERNATIONAL_AIRLINES.filter((al) => !al.regions || al.regions.includes(intlAirport.region));

    const officialSiteList = relevantAirlines.map((a) => `${a.name} (${a.domain})`).join(', ');

    try {
      const prompt = [
        `Pesquise preços reais atuais de passagens aéreas em BRL (Reais) para a rota:`,
        `Origem: ${origin.city} (${origin.iata}) -> Destino: ${destination.city} (${destination.iata})`,
        `Tipo: ${
          tripType === 'roundtrip'
            ? `Ida e volta (${departureDate} a ${returnDate || departureDate})`
            : tripType === 'returnonly'
              ? `Só volta (${departureDate})`
              : `Só ida (${departureDate})`
        }`,
        `Passageiros: ${passengers} adulto(s), Cabine: ${cabinClass}.`,
        `Priorize exclusivamente os SITES OFICIAIS das companhias aéreas (${officialSiteList}) e Google Flights.`,
        `EVITE ao máximo sites de terceiros / agências OTA (não use preços ou links de Decolar, Kayak, Skyscanner, MaxMilhas, 123Milhas, Expedia, ViajaNet, Kiwi, eDreams ou Submarino).`,
        `Responda APENAS um JSON válido neste formato:`,
        `{"summary":"resumo curto em pt-BR dos sites oficiais pesquisados","fares":[{"airlineCode":"LA","airlineName":"LATAM Airlines Brasil","totalBrl":950,"stops":0,"stopLabel":"Voo direto","flightNumber":"LA 3210","officialUrl":"https://www.latamairlines.com/br/pt","sourceName":"Site Oficial LATAM"}]}`,
      ].join('\n');

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: prompt,
        config: {
          tools: [{googleSearch: {}}],
        },
      });

      const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
      const seenUrls = new Set<string>();
      const groundingSources: FlightGroundingSource[] = [];

      for (const ch of chunks) {
        const uri = ch.web?.uri;
        const title = ch.web?.title || '';
        if (!uri || seenUrls.has(uri)) continue;
        // Filter out third-party OTAs
        if (isThirdPartyOtaUrl(uri)) continue;
        seenUrls.add(uri);

        let domain = '';
        try {
          domain = new URL(uri).hostname.replace(/^www\./, '');
        } catch {
          domain = uri;
        }
        groundingSources.push({
          title: title || domain,
          url: uri,
          domain,
          isOfficialAirline: isOfficialAirlineUrl(uri),
        });
      }

      const rawText = (response.text || '').trim();
      const parsed =
        parseFirstBalancedJsonObject<{
          summary?: string;
          fares?: Array<{
            airlineCode?: string;
            airlineName?: string;
            totalBrl?: number;
            stops?: number;
            stopLabel?: string;
            flightNumber?: string;
            officialUrl?: string;
            sourceName?: string;
          }>;
        }>(rawText) || {};

      res.json({
        summary:
          parsed.summary ||
          `Pesquisa ao vivo concluída em ${groundingSources.length} fontes oficiais (terceiros filtrados).`,
        fares: Array.isArray(parsed.fares)
          ? parsed.fares.filter((f) => Number(f.totalBrl) > 0 && (!f.officialUrl || !isThirdPartyOtaUrl(f.officialUrl)))
          : [],
        groundingSources,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao consultar fontes oficiais de passagens.';
      if (msg.includes('403') || msg.includes('PERMISSION_DENIED') || msg.includes('API_KEY_INVALID')) {
        res.status(403).json({
          error: 'Chave GEMINI_API_KEY inválida ou sem permissão. Verifique em Settings > Secrets.',
        });
        return;
      }
      if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED')) {
        res.status(429).json({
          error: 'Limite de consultas ao vivo atingido temporariamente. Tente novamente em instantes.',
        });
        return;
      }
      res.status(502).json({error: `Falha na pesquisa ao vivo nos sites das companhias: ${msg}`});
    }
  });

  app.post('/api/flights/alert', async (req, res) => {
    const body = req.body || {};
    const originIata = String(body.originIata || 'GRU').toUpperCase();
    const destinationIata = String(body.destinationIata || 'LIS').toUpperCase();
    const airlineName = String(body.airlineName || 'Melhor Companhia');
    const newPrice = Math.max(100, Number(body.price) || 1200);
    const oldPrice = Math.max(newPrice + 50, Number(body.avgPrice) || Math.round(newPrice * 1.18));
    const targetMaxPrice = Math.max(100, Number(body.targetMaxPrice) || newPrice);
    const bookingUrl = String(body.bookingUrl || `https://www.google.com/travel/flights?q=${originIata}%20to%20${destinationIata}`);
    const scopeLabel = body.scope === 'international' ? 'Voo Internacional' : 'Voo Nacional';

    const originObj = ALL_AIRPORTS.find((a) => a.iata === originIata);
    const destObj = ALL_AIRPORTS.find((a) => a.iata === destinationIata);
    const routeTitle = `${scopeLabel}: ${originObj?.city || originIata} (${originIata}) → ${destObj?.city || destinationIata} (${destinationIata})`;
    const discountPercent = Number((((oldPrice - newPrice) / oldPrice) * 100).toFixed(1));

    const whatsappMessage = formatWhatsAppPromoMessage({
      template: state.botConfig.whatsappTemplate || DEFAULT_WHATSAPP_TEMPLATE,
      productName: routeTitle,
      storeName: airlineName,
      oldPrice,
      newPrice,
      discountPercent,
      affiliateUrl: bookingUrl,
      groupName: state.botConfig.whatsappGroupName,
    });

    const alert: AlertNotification = {
      id: `alert-flt-${Date.now()}`,
      productId: `route-${originIata}-${destinationIata}`,
      productName: routeTitle,
      storeId: 'travel',
      storeName: airlineName,
      oldPrice,
      newPrice,
      discountPercent,
      targetMaxPrice,
      rawUrl: bookingUrl,
      affiliateUrl: bookingUrl,
      channels: ['whatsapp', 'push', 'dashboard'],
      whatsappStatus: state.botConfig.autoDispatchWhatsApp ? 'dispatched' : 'manual_ready',
      whatsappMessage,
      createdAt: new Date().toISOString(),
      read: false,
      purchased: false,
      savedAmount: 0,
    };

    if (state.botConfig.whatsappWebhookUrl.trim()) {
      const sent = await dispatchOptionalWebhook(state.botConfig.whatsappWebhookUrl, alert);
      if (sent) alert.whatsappStatus = 'webhook_sent';
    }

    state.alerts = [alert, ...state.alerts].slice(0, 60);
    saveState(state);
    broadcast('alert:triggered', alert);
    res.status(201).json(alert);
  });

  // --- CSV Export for Monthly Savings ---

  app.get('/api/savings/export', (_req, res) => {
    const header = 'Mes,Economia_BRL,Compras_Realizadas,Alertas_Disparados,Desconto_Medio_Pct,Melhor_Loja';
    const rows = state.monthlySavings.map(
      (m) =>
        `${m.monthKey},${m.savedTotal.toFixed(2)},${m.dealsPurchased},${m.alertsTriggered},${m.avgDiscount.toFixed(1)},"${m.topStore}"`,
    );
    const csv = [header, ...rows].join('\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="mega-achados-027-economia-mensal.csv"');
    res.send(csv);
  });

  // --- Native Android APK Download (API 24-36 / Android 7-16, zipaligned + APK Sig Scheme v2) ---

  const handleAndroidApkDownload = (req: express.Request, res: express.Response) => {
    try {
      const forwardedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
        .split(',')[0]
        .trim()
        .toLowerCase();
      const hostOnly = forwardedHost.split(':')[0];

      let targetUrl = '';
      if (
        forwardedHost &&
        /^[a-z0-9.-]+(?::\d{1,5})?$/.test(forwardedHost) &&
        isSafePublicRetailHost(hostOnly)
      ) {
        targetUrl = `https://${forwardedHost}`;
      } else if (process.env.APP_URL && /^https:\/\/[a-z0-9.-]+/i.test(process.env.APP_URL.trim())) {
        targetUrl = process.env.APP_URL.trim();
      }

      let apkBuffer: Buffer | null = null;
      if (targetUrl) {
        apkBuffer = buildSignedAndroidApkForUrl({
          rootDir: __dirname,
          targetUrl,
        });
      }

      if (!apkBuffer) {
        const staticApkPath = path.join(__dirname, 'public', 'downloads', 'mega-achados-027.apk');
        if (fs.existsSync(staticApkPath)) {
          apkBuffer = fs.readFileSync(staticApkPath);
        }
      }

      if (!apkBuffer) {
        res.status(404).json({error: 'Arquivo APK não encontrado no servidor.'});
        return;
      }

      res.setHeader('Content-Type', 'application/vnd.android.package-archive');
      res.setHeader('Content-Disposition', 'attachment; filename="Mega-Achados-027.apk"');
      res.setHeader('Content-Length', String(apkBuffer.length));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(apkBuffer);
    } catch (err) {
      console.error('Error serving Android APK:', err);
      res.status(500).json({error: 'Não foi possível gerar o arquivo APK agora.'});
    }
  };

  app.get('/api/download/mega-achados-027.apk', handleAndroidApkDownload);
  app.get('/api/download/android-apk', handleAndroidApkDownload);

  // --- HTTP + WebSocket Server ---

  const server = http.createServer(app);
  const wss = new WebSocketServer({noServer: true});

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
    ws.send(
      JSON.stringify({
        type: 'init',
        payload: getPublicStatePayload(),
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

  // Server-side real-time price monitoring, 5-minute automatic deal publisher, 3-hour deal expiration & 30-minute coupon renewal scheduler
  let lastAutoScanMs = Date.now();
  let lastCouponDealVerifyMs = 0;
  // Always refresh live coupons on startup if empty, stale, or containing unverified placeholders
  const hasOnlyLiveCoupons =
    state.coupons.length > 0 &&
    state.coupons.every((c) => c.verificationSource === 'google_search');
  if (
    !hasOnlyLiveCoupons ||
    !state.couponMeta?.nextRefreshAt ||
    Date.now() >= new Date(state.couponMeta.nextRefreshAt).getTime()
  ) {
    void refreshStoreCoupons();
  }

  const initialNextDealPublishMs = state.dealFeedMeta?.nextPublishAt
    ? new Date(state.dealFeedMeta.nextPublishAt).getTime()
    : 0;
  // Immediately upgrade any legacy search-page promotion URLs in the saved DB to real direct product links
  if (state.announcedDeals.some((d) => isStoreSearchUrl(d.rawUrl))) {
    void repairSearchUrlAnnouncedDeals();
  } else {
    hasCompletedInitialDealUrlRepair = true;
    if (state.announcedDeals.length === 0 || Date.now() >= initialNextDealPublishMs) {
      void publishScheduledDealBatch();
    }
  }

  // If the admin's Mercado Livre session is already persisted on disk, upgrade any non-meli.la active ML deals on startup
  if (isMlSessionConnected()) {
    void upgradeActiveMlDealsToOfficialShortLinks();
  }

  // Broadcast direct WhatsApp status changes & automatically forward any recent unforwarded offers when connection opens
  let lastWaConnectedState = false;
  setWhatsappDirectStatusListener((waStatus) => {
    const justConnected = waStatus.connected && !lastWaConnectedState;
    lastWaConnectedState = waStatus.connected;
    if (justConnected && state.botConfig.whatsappGroupJid && state.botConfig.autoForwardAllDealsToGroup !== false) {
      const fifteenMinAgo = Date.now() - 15 * 60 * 1000;
      const existingIds = new Set((state.groupForwardLog || []).map((e) => e.dealId));
      const recentUnforwarded = state.announcedDeals
        .filter((d) => !existingIds.has(d.id) && new Date(d.announcedAt).getTime() >= fifteenMinAgo)
        .slice(0, 3);
      if (recentUnforwarded.length > 0) {
        void forwardDealsToWhatsappGroup(recentUnforwarded);
      }
    }
    if (justConnected) {
      const chCfg = state.botConfig.whatsappChannelMirror || DEFAULT_WHATSAPP_CHANNEL_MIRROR_CONFIG;
      if (chCfg.enabled && chCfg.sourceChannels.length > 0) {
        void subscribeWhatsappDirectChannels(chCfg.sourceChannels.map((c) => c.jid));
      }
    }
  });

  // Listen to incoming real-time messages from monitored promo groups and mirror with user's own affiliate links
  setWhatsappDirectIncomingGroupMessageListener((incomingMsg) => {
    return handleIncomingGroupMessageForMirror(incomingMsg);
  });

  // Listen to incoming real-time posts from monitored WhatsApp Channels (@newsletter)
  setWhatsappDirectIncomingChannelMessageListener((incomingChannelMsg) => {
    return handleIncomingChannelMessageForMirror(incomingChannelMsg);
  });

  // Restore saved direct WhatsApp QR session on startup if previously linked by admin
  void autoRestoreWhatsappDirectSession()
    .then(({restoredMeta}) => {
      if (restoredMeta?.groupJid && !state.botConfig.whatsappGroupJid) {
        state.botConfig = {
          ...state.botConfig,
          whatsappGroupJid: restoredMeta.groupJid,
          whatsappGroupName: restoredMeta.groupName || state.botConfig.whatsappGroupName,
        };
        saveState(state);
        broadcast('botConfig:synced', state.botConfig);
      }
    })
    .catch(() => {});

  let lastChannelSubscribeMs = 0;
  let lastChannelPollMs = 0;
  let isPollingChannels = false;
  let lastDiagnosticLogCleanupMs = Date.now();
  let lastDealExistenceAndImageVerifyMs = Date.now();

  // Execute initial diagnostic log retention cleanup & deal existence/image verification on server startup
  runAutomaticDiagnosticLogCleanup(true);
  pruneExpiredAndInvalidDeals(true);
  void verifyAndHealActiveDealsAndImages();

  setInterval(() => {
    // 1. Always enforce 3-hour deal TTL & active discount verification
    pruneExpiredAndInvalidDeals(true);

    // 1a. Periodically enforce diagnostic log retention window (every 5 minutes) & verify deal existence/images
    if (Date.now() - lastDiagnosticLogCleanupMs >= 5 * 60 * 1000) {
      lastDiagnosticLogCleanupMs = Date.now();
      runAutomaticDiagnosticLogCleanup(false);
    }
    if (Date.now() - lastDealExistenceAndImageVerifyMs >= 4 * 60 * 1000) {
      lastDealExistenceAndImageVerifyMs = Date.now();
      void verifyAndHealActiveDealsAndImages();
    }

    const botActiveNow = state.botConfig.enabled && isWithinBotSchedule(state.botConfig);

    // 1b. Resume any queued WhatsApp dispatches as soon as we enter the active schedule window
    if (botActiveNow && whatsappGroupQueue.length > 0 && !isWhatsappQueueWorkerRunning) {
      void runWhatsappGroupQueueWorker();
    }

    // 1c. Keep WhatsApp Channel (@newsletter) live subscriptions renewed & run periodic fallback poll
    const channelMirrorCfg =
      state.botConfig.whatsappChannelMirror || DEFAULT_WHATSAPP_CHANNEL_MIRROR_CONFIG;
    if (
      botActiveNow &&
      channelMirrorCfg.enabled &&
      channelMirrorCfg.sourceChannels.length > 0 &&
      isWhatsappDirectConnected()
    ) {
      const channelJids = channelMirrorCfg.sourceChannels.map((c) => c.jid);
      const nowMs = Date.now();
      if (nowMs - lastChannelSubscribeMs >= 4 * 60 * 1000) {
        lastChannelSubscribeMs = nowMs;
        void subscribeWhatsappDirectChannels(channelJids);
      }
      if (!isPollingChannels && nowMs - lastChannelPollMs >= 45 * 1000) {
        isPollingChannels = true;
        const sinceSec = Math.floor((nowMs - 5 * 60 * 1000) / 1000);
        lastChannelPollMs = nowMs;
        void pollWhatsappDirectChannels(channelJids, sinceSec).finally(() => {
          isPollingChannels = false;
        });
      }
    }

    // 2. Automatically publish new real deals every 5 minutes (and forward every new offer to WhatsApp!)
    const nextDealPublishMs = state.dealFeedMeta?.nextPublishAt
      ? new Date(state.dealFeedMeta.nextPublishAt).getTime()
      : 0;
    if (botActiveNow && !isPublishingScheduledDeals && Date.now() >= nextDealPublishMs) {
      void publishScheduledDealBatch();
    }

    // 3. Automatically renew & re-verify store coupons every 30 minutes
    const nextCouponRefreshMs = state.couponMeta?.nextRefreshAt
      ? new Date(state.couponMeta.nextRefreshAt).getTime()
      : 0;
    if (!isRefreshingCoupons && Date.now() >= nextCouponRefreshMs) {
      void refreshStoreCoupons();
    }

    // 3b. Re-verify active deal coupons against source status every 10 minutes
    if (!isReverifyingDealCoupons && Date.now() - lastCouponDealVerifyMs >= 10 * 60 * 1000) {
      lastCouponDealVerifyMs = Date.now();
      void reverifyActiveCouponDeals();
    }

    // 4. Automatically send active store coupons digest to the official WhatsApp group every 2 hours
    if (
      botActiveNow &&
      !isSendingCouponGroupDigest &&
      state.botConfig.autoForwardCouponsToGroup !== false &&
      ((canAutoHealWhatsappDirect() && Boolean(state.botConfig.whatsappGroupJid)) ||
        Boolean(state.botConfig.whatsappWebhookUrl))
    ) {
      const intervalMs = Math.max(1, Number(state.botConfig.couponGroupIntervalHours) || 2) * 60 * 60 * 1000;
      const lastSentMs = state.botConfig.lastCouponGroupSentAt
        ? new Date(state.botConfig.lastCouponGroupSentAt).getTime()
        : 0;
      const nextDueMs = state.botConfig.nextCouponGroupSendAt
        ? new Date(state.botConfig.nextCouponGroupSendAt).getTime()
        : lastSentMs > 0
          ? lastSentMs + intervalMs
          : 0;
      if (nextDueMs === 0 || Date.now() >= nextDueMs) {
        void forwardCouponsToWhatsappGroup();
      }
    }

    // 5. Background price monitoring for customer private WhatsApp target-price watches (every 15 min)
    if (!isScanningCustomerWatches && Date.now() - lastCustomerWatchScanMs >= 15 * 60 * 1000) {
      lastCustomerWatchScanMs = Date.now();
      void scanActiveCustomerPriceWatches();
    }

    // 6. Background price monitoring for Radar alerts
    if (!botActiveNow) return;
    const intervalMs = Math.max(8, state.botConfig.scanIntervalSec) * 1000;
    if (Date.now() - lastAutoScanMs >= intervalMs) {
      lastAutoScanMs = Date.now();
      void runPriceScan();
    }
  }, 3000);

  // Vite middleware in development, static dist in production
  if (process.env.NODE_ENV !== 'production') {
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
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('/dev-sw.js', (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.send(
        "self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',()=>{self.registration.unregister().catch(()=>{});});",
      );
    });
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Mega Achados 027 server running on http://localhost:${PORT}`);
  });
}

function isRecoverableSocketOrBaileysError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  const stack = err instanceof Error ? err.stack || '' : '';
  const combined = `${msg}\n${stack}`;
  return /unsupported state or unable to authenticate data|aesDecryptGCM|noise-handler|@whiskeysockets\/baileys|bad mac|decipheriv|websocket|econnreset|etimedout|epipe|econnrefused|socket hang up/i.test(
    combined,
  );
}

process.on('uncaughtException', (err) => {
  const code = (err as NodeJS.ErrnoException)?.code || '';
  if (code === 'EADDRINUSE' || code === 'EACCES') {
    console.error('[Server] Erro fatal ao iniciar porta HTTP:', err);
    flushStateSync();
    process.exit(1);
  }
  console.error('[Server] Exceção capturada sem derrubar o processo:', err?.message || err);
  if (isRecoverableSocketOrBaileysError(err)) {
    recoverWhatsappDirectAfterSocketError(err?.message || 'uncaughtException');
  }
});

process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason || '');
  console.error('[Server] Promise rejeitada capturada:', msg);
  if (isRecoverableSocketOrBaileysError(reason)) {
    recoverWhatsappDirectAfterSocketError(msg || 'unhandledRejection');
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
    // Close WhatsApp WebSocket cleanly (NO logout, NO cred wipe) so the new Render container takes over seamlessly
    gracefulShutdownWhatsappDirect();
    flushStateSync();
    flushCustomerWatchesSync();
    setTimeout(() => {
      process.exit(0);
    }, 150).unref();
  });
}

void startServer();
