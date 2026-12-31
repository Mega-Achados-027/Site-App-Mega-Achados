import type {AffiliateMode, BotConfig, StoreConfig} from '../src/types.ts';
import {
  isRealWhatsappChannelJid,
  mergeMirrorConfigPreservingRealSources,
  sanitizePersistentMirrorPayload,
  type PersistentWhatsappMirrorConfig,
} from './whatsappMirrorConfigStore.ts';

const STORES_REDIS_KEY = 'stores:config';
const BOT_PANEL_CONFIG_REDIS_KEY = 'bot:panel:config';
const TELEGRAM_CONFIG_REDIS_KEY = 'telegram:config';
const WHATSAPP_MIRROR_CONFIG_REDIS_KEY = 'whatsapp:mirror:config';
const RADAR_ROTATION_REDIS_KEY = 'radar:rotation:state';
const UPSTASH_TIMEOUT_MS = 5_000;

export interface PersistedTelegramConfig {
  enabled: boolean;
  botToken: string;
  chatId: string;
  chatName: string;
  updatedAt: string;
}

export interface StoreRotationPointer {
  termIndex: number;
  page: number;
  sortIndex: number;
  routeIndex: number;
  updatedAt: string;
}

export interface RadarRotationState {
  version: number;
  updatedAt: string;
  stores: Record<string, StoreRotationPointer>;
}

export interface PersistedBotPanelConfig {
  whatsappPhone?: string;
  whatsappGroupName?: string;
  whatsappGroupInviteUrl?: string;
  whatsappGroupJid?: string;
  whatsappWebhookUrl?: string;
  autoForwardAllDealsToGroup?: boolean;
  autoForwardCouponsToGroup?: boolean;
  couponGroupIntervalHours?: number;
  scanIntervalSec?: number;
  autoDispatchWhatsApp?: boolean;
  emailAlertsEnabled?: boolean;
  emailRecipient?: string;
  emailOnlyTargetPrice?: boolean;
  emailWebhookUrl?: string;
  updatedAt: string;
}

let storesHydratedFromRedis = false;
let botPanelConfigHydratedFromRedis = false;
let mirrorConfigHydratedFromRedis = false;

function cleanEnvValue(raw: string | undefined): string {
  let v = String(raw || '').trim();
  while (
    v.length >= 2 &&
    ((v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'")) ||
      (v.startsWith('`') && v.endsWith('`')))
  ) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

export function getUpstashConfigStoreCreds(): {url: string; token: string} | null {
  const url = cleanEnvValue(process.env.UPSTASH_REDIS_REST_URL).replace(/\/+$/, '');
  const token = cleanEnvValue(process.env.UPSTASH_REDIS_REST_TOKEN);
  if (!url || !token || !/^https?:\/\//i.test(url)) return null;
  return {url, token};
}

async function runUpstashConfigCmd(
  cmd: Array<string | number>,
): Promise<{ok: boolean; result?: unknown; error?: string}> {
  const cfg = getUpstashConfigStoreCreds();
  if (!cfg) return {ok: false, error: 'upstash-unconfigured'};
  try {
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(cmd),
      signal: AbortSignal.timeout(UPSTASH_TIMEOUT_MS),
    });
    if (!res.ok) {
      return {ok: false, error: `http-${res.status}`};
    }
    const data = (await res.json().catch(() => ({}))) as {result?: unknown; error?: string};
    if (data.error) {
      return {ok: false, error: String(data.error)};
    }
    return {ok: true, result: data.result};
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'upstash-network-error',
    };
  }
}

function normalizeAffiliateMode(raw: unknown): AffiliateMode {
  if (raw === 'path_prefix' || raw === 'template') return raw;
  return 'query';
}

function sanitizeStoredStoreConfig(raw: unknown): StoreConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  const domain = typeof obj.domain === 'string' ? obj.domain.trim() : '';
  if (!id || !name || !domain) return null;

  return {
    id,
    name,
    domain,
    active: typeof obj.active === 'boolean' ? obj.active : true,
    accentHex: typeof obj.accentHex === 'string' && obj.accentHex.trim() ? obj.accentHex.trim() : '#FACC15',
    affiliateMode: normalizeAffiliateMode(obj.affiliateMode),
    affiliateParam: typeof obj.affiliateParam === 'string' ? obj.affiliateParam.trim() : 'ref',
    affiliateTag: typeof obj.affiliateTag === 'string' ? obj.affiliateTag.trim() : '',
    affiliateTemplate: typeof obj.affiliateTemplate === 'string' ? obj.affiliateTemplate.trim() : '{raw_url}?ref={id}',
    defaultShipping: typeof obj.defaultShipping === 'string' ? obj.defaultShipping.trim() : 'Frete padrão',
    installmentsInfo: typeof obj.installmentsInfo === 'string' ? obj.installmentsInfo.trim() : '10x sem juros',
    isFavorite: Boolean(obj.isFavorite),
    isCustom: Boolean(obj.isCustom),
  };
}

export function isStoresConfigHydratedFromRedis(): boolean {
  return storesHydratedFromRedis;
}

export function isBotPanelConfigHydratedFromRedis(): boolean {
  return botPanelConfigHydratedFromRedis;
}

export function isMirrorConfigHydratedFromRedis(): boolean {
  return mirrorConfigHydratedFromRedis;
}

export async function saveStoresConfigToRedis(stores: StoreConfig[]): Promise<boolean> {
  if (!getUpstashConfigStoreCreds()) return false;
  const sanitized = stores
    .map((s) => sanitizeStoredStoreConfig(s))
    .filter((s): s is StoreConfig => Boolean(s));
  const payload = JSON.stringify({
    version: 1,
    updatedAt: new Date().toISOString(),
    stores: sanitized,
  });
  const res = await runUpstashConfigCmd(['SET', STORES_REDIS_KEY, payload]);
  if (!res.ok) {
    console.warn(`[RedisConfig] Falha ao salvar ${STORES_REDIS_KEY} no Upstash Redis: ${res.error || 'erro'}`);
    return false;
  }
  storesHydratedFromRedis = true;
  return true;
}

export async function loadStoresConfigFromRedis(): Promise<StoreConfig[] | null> {
  if (!getUpstashConfigStoreCreds()) return null;
  const res = await runUpstashConfigCmd(['GET', STORES_REDIS_KEY]);
  if (!res.ok) {
    console.warn(`[RedisConfig] Falha ao ler ${STORES_REDIS_KEY} do Upstash Redis: ${res.error || 'erro'}`);
    return null;
  }
  if (typeof res.result !== 'string' || !res.result.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(res.result) as unknown;
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as {stores?: unknown[]}).stores)
        ? (parsed as {stores: unknown[]}).stores
        : null;
    if (!rawList) return null;
    const stores = rawList
      .map((item) => sanitizeStoredStoreConfig(item))
      .filter((item): item is StoreConfig => Boolean(item));
    if (stores.length === 0) return null;
    storesHydratedFromRedis = true;
    return stores;
  } catch (err) {
    console.warn(
      `[RedisConfig] JSON inválido em ${STORES_REDIS_KEY}:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

/**
 * Merges Redis-persisted stores with current defaults/state, strictly prioritizing
 * Redis values (active/inactive, isFavorite, affiliateTag, affiliateMode, affiliateTemplate, etc.).
 */
export function mergeStoresWithRedisPriority(
  currentStores: StoreConfig[],
  redisStores: StoreConfig[],
): StoreConfig[] {
  const redisById = new Map(redisStores.map((s) => [s.id, s]));
  const result: StoreConfig[] = [];
  const addedIds = new Set<string>();

  // 1. Keep exact Redis order and values for all stores saved in Redis
  for (const rStore of redisStores) {
    result.push({...rStore});
    addedIds.add(rStore.id);
  }

  // 2. Append any newly introduced built-in default store not yet present in Redis
  for (const defStore of currentStores) {
    if (!defStore.isCustom && !addedIds.has(defStore.id) && !redisById.has(defStore.id)) {
      result.push({...defStore});
      addedIds.add(defStore.id);
    }
  }

  return result;
}

export async function saveBotPanelConfigToRedis(botConfig: BotConfig): Promise<boolean> {
  if (!getUpstashConfigStoreCreds()) return false;
  const payload: PersistedBotPanelConfig = {
    whatsappPhone: typeof botConfig.whatsappPhone === 'string' ? botConfig.whatsappPhone.trim() : '',
    whatsappGroupName:
      typeof botConfig.whatsappGroupName === 'string' ? botConfig.whatsappGroupName.trim() : '',
    whatsappGroupInviteUrl:
      typeof botConfig.whatsappGroupInviteUrl === 'string'
        ? botConfig.whatsappGroupInviteUrl.trim()
        : '',
    whatsappGroupJid:
      typeof botConfig.whatsappGroupJid === 'string' ? botConfig.whatsappGroupJid.trim() : '',
    whatsappWebhookUrl:
      typeof botConfig.whatsappWebhookUrl === 'string' ? botConfig.whatsappWebhookUrl.trim() : '',
    autoForwardAllDealsToGroup: botConfig.autoForwardAllDealsToGroup !== false,
    autoForwardCouponsToGroup: botConfig.autoForwardCouponsToGroup !== false,
    couponGroupIntervalHours: Math.max(1, Math.min(24, Number(botConfig.couponGroupIntervalHours) || 2)),
    scanIntervalSec: Math.max(8, Math.min(300, Math.round(Number(botConfig.scanIntervalSec) || 20))),
    autoDispatchWhatsApp: botConfig.autoDispatchWhatsApp !== false,
    emailAlertsEnabled: Boolean(botConfig.emailAlertsEnabled),
    emailRecipient:
      typeof botConfig.emailRecipient === 'string' ? botConfig.emailRecipient.trim().slice(0, 160) : '',
    emailOnlyTargetPrice: botConfig.emailOnlyTargetPrice !== false,
    emailWebhookUrl:
      typeof botConfig.emailWebhookUrl === 'string'
        ? botConfig.emailWebhookUrl.trim().slice(0, 400)
        : '',
    updatedAt: new Date().toISOString(),
  };

  const res = await runUpstashConfigCmd(['SET', BOT_PANEL_CONFIG_REDIS_KEY, JSON.stringify(payload)]);
  if (!res.ok) {
    console.warn(
      `[RedisConfig] Falha ao salvar ${BOT_PANEL_CONFIG_REDIS_KEY} no Upstash Redis: ${res.error || 'erro'}`,
    );
    return false;
  }
  botPanelConfigHydratedFromRedis = true;
  return true;
}

export async function loadBotPanelConfigFromRedis(): Promise<PersistedBotPanelConfig | null> {
  if (!getUpstashConfigStoreCreds()) return null;
  const res = await runUpstashConfigCmd(['GET', BOT_PANEL_CONFIG_REDIS_KEY]);
  if (!res.ok) {
    console.warn(
      `[RedisConfig] Falha ao ler ${BOT_PANEL_CONFIG_REDIS_KEY} do Upstash Redis: ${res.error || 'erro'}`,
    );
    return null;
  }
  if (typeof res.result !== 'string' || !res.result.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(res.result) as Partial<PersistedBotPanelConfig>;
    if (!parsed || typeof parsed !== 'object') return null;
    botPanelConfigHydratedFromRedis = true;
    return {
      ...(typeof parsed.whatsappPhone === 'string' ? {whatsappPhone: parsed.whatsappPhone.trim()} : {}),
      ...(typeof parsed.whatsappGroupName === 'string'
        ? {whatsappGroupName: parsed.whatsappGroupName.trim()}
        : {}),
      ...(typeof parsed.whatsappGroupInviteUrl === 'string'
        ? {whatsappGroupInviteUrl: parsed.whatsappGroupInviteUrl.trim()}
        : {}),
      ...(typeof parsed.whatsappGroupJid === 'string'
        ? {whatsappGroupJid: parsed.whatsappGroupJid.trim()}
        : {}),
      ...(typeof parsed.whatsappWebhookUrl === 'string'
        ? {whatsappWebhookUrl: parsed.whatsappWebhookUrl.trim()}
        : {}),
      ...(typeof parsed.autoForwardAllDealsToGroup === 'boolean'
        ? {autoForwardAllDealsToGroup: parsed.autoForwardAllDealsToGroup}
        : {}),
      ...(typeof parsed.autoForwardCouponsToGroup === 'boolean'
        ? {autoForwardCouponsToGroup: parsed.autoForwardCouponsToGroup}
        : {}),
      ...(typeof parsed.couponGroupIntervalHours === 'number' && Number.isFinite(parsed.couponGroupIntervalHours)
        ? {couponGroupIntervalHours: Math.max(1, Math.min(24, parsed.couponGroupIntervalHours))}
        : {}),
      ...(typeof parsed.scanIntervalSec === 'number' && Number.isFinite(parsed.scanIntervalSec)
        ? {scanIntervalSec: Math.max(8, Math.min(300, Math.round(parsed.scanIntervalSec)))}
        : {}),
      ...(typeof parsed.autoDispatchWhatsApp === 'boolean'
        ? {autoDispatchWhatsApp: parsed.autoDispatchWhatsApp}
        : {}),
      ...(typeof parsed.emailAlertsEnabled === 'boolean'
        ? {emailAlertsEnabled: parsed.emailAlertsEnabled}
        : {}),
      ...(typeof parsed.emailRecipient === 'string'
        ? {emailRecipient: parsed.emailRecipient.trim().slice(0, 160)}
        : {}),
      ...(typeof parsed.emailOnlyTargetPrice === 'boolean'
        ? {emailOnlyTargetPrice: parsed.emailOnlyTargetPrice}
        : {}),
      ...(typeof parsed.emailWebhookUrl === 'string'
        ? {emailWebhookUrl: parsed.emailWebhookUrl.trim().slice(0, 400)}
        : {}),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch (err) {
    console.warn(
      `[RedisConfig] JSON inválido em ${BOT_PANEL_CONFIG_REDIS_KEY}:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

export function applyPersistedBotPanelConfig(
  current: BotConfig,
  persisted: PersistedBotPanelConfig,
): BotConfig {
  return {
    ...current,
    ...(typeof persisted.whatsappPhone === 'string' ? {whatsappPhone: persisted.whatsappPhone} : {}),
    ...(typeof persisted.whatsappGroupName === 'string' && persisted.whatsappGroupName
      ? {whatsappGroupName: persisted.whatsappGroupName}
      : {}),
    ...(typeof persisted.whatsappGroupInviteUrl === 'string'
      ? {whatsappGroupInviteUrl: persisted.whatsappGroupInviteUrl}
      : {}),
    ...(typeof persisted.whatsappGroupJid === 'string'
      ? {whatsappGroupJid: persisted.whatsappGroupJid}
      : {}),
    ...(typeof persisted.whatsappWebhookUrl === 'string'
      ? {whatsappWebhookUrl: persisted.whatsappWebhookUrl}
      : {}),
    ...(typeof persisted.autoForwardAllDealsToGroup === 'boolean'
      ? {autoForwardAllDealsToGroup: persisted.autoForwardAllDealsToGroup}
      : {}),
    ...(typeof persisted.autoForwardCouponsToGroup === 'boolean'
      ? {autoForwardCouponsToGroup: persisted.autoForwardCouponsToGroup}
      : {}),
    ...(typeof persisted.couponGroupIntervalHours === 'number'
      ? {couponGroupIntervalHours: persisted.couponGroupIntervalHours}
      : {}),
    ...(typeof persisted.scanIntervalSec === 'number'
      ? {scanIntervalSec: persisted.scanIntervalSec}
      : {}),
    ...(typeof persisted.autoDispatchWhatsApp === 'boolean'
      ? {autoDispatchWhatsApp: persisted.autoDispatchWhatsApp}
      : {}),
    ...(typeof persisted.emailAlertsEnabled === 'boolean'
      ? {emailAlertsEnabled: persisted.emailAlertsEnabled}
      : {}),
    ...(typeof persisted.emailRecipient === 'string'
      ? {emailRecipient: persisted.emailRecipient}
      : {}),
    ...(typeof persisted.emailOnlyTargetPrice === 'boolean'
      ? {emailOnlyTargetPrice: persisted.emailOnlyTargetPrice}
      : {}),
    ...(typeof persisted.emailWebhookUrl === 'string'
      ? {emailWebhookUrl: persisted.emailWebhookUrl}
      : {}),
  };
}

function sanitizeRotationPointer(raw: unknown): StoreRotationPointer | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const termIndex = Math.max(0, Math.floor(Number(obj.termIndex) || 0));
  const page = Math.max(1, Math.min(20, Math.floor(Number(obj.page) || 1)));
  const sortIndex = Math.max(0, Math.floor(Number(obj.sortIndex) || 0));
  const routeIndex = Math.max(0, Math.floor(Number(obj.routeIndex) || 0));
  return {
    termIndex,
    page,
    sortIndex,
    routeIndex,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
  };
}

export async function loadRadarRotationStateFromRedis(): Promise<RadarRotationState | null> {
  if (!getUpstashConfigStoreCreds()) return null;
  const res = await runUpstashConfigCmd(['GET', RADAR_ROTATION_REDIS_KEY]);
  if (!res.ok || typeof res.result !== 'string' || !res.result.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(res.result) as {
      version?: number;
      updatedAt?: string;
      stores?: Record<string, unknown>;
    };
    if (!parsed || typeof parsed !== 'object' || !parsed.stores || typeof parsed.stores !== 'object') {
      return null;
    }
    const stores: Record<string, StoreRotationPointer> = {};
    for (const [storeId, rawPtr] of Object.entries(parsed.stores)) {
      const cleanId = storeId.trim();
      if (!cleanId) continue;
      const sanitized = sanitizeRotationPointer(rawPtr);
      if (sanitized) stores[cleanId] = sanitized;
    }
    return {
      version: 1,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      stores,
    };
  } catch {
    return null;
  }
}

export async function saveRadarRotationStateToRedis(
  stores: Record<string, StoreRotationPointer>,
): Promise<boolean> {
  if (!getUpstashConfigStoreCreds()) return false;
  const cleanStores: Record<string, StoreRotationPointer> = {};
  for (const [storeId, ptr] of Object.entries(stores)) {
    const sanitized = sanitizeRotationPointer(ptr);
    if (sanitized) cleanStores[storeId] = sanitized;
  }
  const payload: RadarRotationState = {
    version: 1,
    updatedAt: new Date().toISOString(),
    stores: cleanStores,
  };
  const res = await runUpstashConfigCmd(['SET', RADAR_ROTATION_REDIS_KEY, JSON.stringify(payload)]);
  return res.ok;
}

function cleanTelegramConfigSecret(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u200B-\u200D\uFEFF\r\n\t]/g, '')
    .trim()
    .slice(0, maxLen);
}

export async function loadTelegramConfigFromRedis(): Promise<PersistedTelegramConfig | null> {
  if (!getUpstashConfigStoreCreds()) return null;
  const res = await runUpstashConfigCmd(['GET', TELEGRAM_CONFIG_REDIS_KEY]);
  if (!res.ok) {
    console.warn(
      `[RedisConfig] Falha ao ler ${TELEGRAM_CONFIG_REDIS_KEY} do Upstash Redis: ${res.error || 'erro'}`,
    );
    return null;
  }
  if (typeof res.result !== 'string' || !res.result.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(res.result) as Partial<PersistedTelegramConfig>;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      enabled: Boolean(parsed.enabled),
      botToken: cleanTelegramConfigSecret(parsed.botToken, 200),
      chatId: cleanTelegramConfigSecret(parsed.chatId, 120),
      chatName: typeof parsed.chatName === 'string' ? parsed.chatName.trim().slice(0, 100) : '',
      updatedAt:
        typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch (err) {
    console.warn(
      `[RedisConfig] JSON inválido em ${TELEGRAM_CONFIG_REDIS_KEY}:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

export async function saveTelegramConfigToRedis(input: {
  enabled: boolean;
  botToken?: string;
  chatId?: string;
  chatName?: string;
  clearBotToken?: boolean;
}): Promise<{ok: boolean; config: PersistedTelegramConfig}> {
  let effectiveBotToken = input.clearBotToken
    ? ''
    : cleanTelegramConfigSecret(input.botToken, 200);

  // If saving only chatId/chatName with blank botToken, preserve botToken already saved in Redis
  if (!input.clearBotToken && !effectiveBotToken) {
    const existingRedis = await loadTelegramConfigFromRedis().catch(() => null);
    if (existingRedis?.botToken) {
      effectiveBotToken = existingRedis.botToken;
    }
  }

  const payload: PersistedTelegramConfig = {
    enabled: Boolean(input.enabled),
    botToken: effectiveBotToken,
    chatId: cleanTelegramConfigSecret(input.chatId, 120),
    chatName: typeof input.chatName === 'string' ? input.chatName.trim().slice(0, 100) : '',
    updatedAt: new Date().toISOString(),
  };

  if (!getUpstashConfigStoreCreds()) {
    return {ok: false, config: payload};
  }

  const res = await runUpstashConfigCmd([
    'SET',
    TELEGRAM_CONFIG_REDIS_KEY,
    JSON.stringify(payload),
  ]);
  if (!res.ok) {
    console.warn(
      `[RedisConfig] Falha ao salvar ${TELEGRAM_CONFIG_REDIS_KEY} no Upstash Redis: ${res.error || 'erro'}`,
    );
    return {ok: false, config: payload};
  }
  return {ok: true, config: payload};
}

export function applyPersistedTelegramConfig(
  current: BotConfig,
  persisted: PersistedTelegramConfig | null,
  envDefaults: {
    telegramBotToken: string;
    telegramChatId: string;
    telegramGroupName: string;
    telegramGroupEnabled: boolean;
    hasEnvTelegramEnabled: boolean;
  },
): BotConfig {
  if (persisted) {
    const resolvedToken = persisted.botToken || envDefaults.telegramBotToken;
    const resolvedChatId = persisted.chatId || envDefaults.telegramChatId;
    const resolvedChatName = persisted.chatName || envDefaults.telegramGroupName;
    return {
      ...current,
      telegramGroupEnabled: persisted.enabled,
      telegramBotToken: resolvedToken,
      telegramBotTokenConfigured: resolvedToken.length > 0,
      telegramChatId: resolvedChatId,
      telegramGroupName: resolvedChatName,
    };
  }

  // Redis empty or unavailable: fall back to local value or TELEGRAM_* environment variables
  const existingToken = cleanTelegramConfigSecret(current.telegramBotToken, 200);
  const existingChatId = cleanTelegramConfigSecret(current.telegramChatId, 120);
  const existingChatName = String(current.telegramGroupName || '').trim().slice(0, 100);

  const resolvedToken = existingToken || envDefaults.telegramBotToken;
  const resolvedChatId = existingChatId || envDefaults.telegramChatId;
  const resolvedChatName = existingChatName || envDefaults.telegramGroupName;
  const resolvedEnabled =
    typeof current.telegramGroupEnabled === 'boolean' &&
    (existingToken || existingChatId)
      ? current.telegramGroupEnabled
      : envDefaults.hasEnvTelegramEnabled
        ? envDefaults.telegramGroupEnabled
        : Boolean(resolvedToken && resolvedChatId) || Boolean(current.telegramGroupEnabled);

  return {
    ...current,
    telegramGroupEnabled: resolvedEnabled,
    telegramBotToken: resolvedToken,
    telegramBotTokenConfigured: resolvedToken.length > 0,
    telegramChatId: resolvedChatId,
    telegramGroupName: resolvedChatName,
  };
}

export async function getJsonCacheFromRedis<T>(key: string): Promise<T | null> {
  const safeKey = String(key || '').trim();
  if (!safeKey) return null;
  const res = await runUpstashConfigCmd(['GET', safeKey]);
  if (!res.ok || typeof res.result !== 'string' || !res.result.trim()) {
    return null;
  }
  try {
    return JSON.parse(res.result) as T;
  } catch {
    return null;
  }
}

export async function setJsonCacheInRedis(
  key: string,
  value: unknown,
  ttlSec: number,
): Promise<boolean> {
  const safeKey = String(key || '').trim();
  const safeTtl = Math.max(10, Math.min(86_400, Math.round(ttlSec || 60)));
  if (!safeKey) return false;
  try {
    const serialized = JSON.stringify(value);
    if (serialized.length > 512_000) return false;
    const res = await runUpstashConfigCmd(['SET', safeKey, serialized, 'EX', safeTtl]);
    return res.ok;
  } catch {
    return false;
  }
}

export async function loadWhatsappMirrorConfigFromRedis(): Promise<PersistentWhatsappMirrorConfig | null> {
  if (!getUpstashConfigStoreCreds()) return null;
  const res = await runUpstashConfigCmd(['GET', WHATSAPP_MIRROR_CONFIG_REDIS_KEY]);
  if (!res.ok) {
    console.warn(
      `[RedisConfig] Falha ao ler ${WHATSAPP_MIRROR_CONFIG_REDIS_KEY} do Upstash Redis: ${res.error || 'erro'}`,
    );
    return null;
  }
  if (typeof res.result !== 'string' || !res.result.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(res.result) as unknown;
    const sanitized = sanitizePersistentMirrorPayload(parsed);
    if (!sanitized) return null;
    mirrorConfigHydratedFromRedis = true;
    return sanitized;
  } catch (err) {
    console.warn(
      `[RedisConfig] JSON inválido em ${WHATSAPP_MIRROR_CONFIG_REDIS_KEY}:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

export async function saveWhatsappMirrorConfigToRedis(
  config: PersistentWhatsappMirrorConfig,
  options?: {explicitUserEdit?: boolean},
): Promise<boolean> {
  if (!getUpstashConfigStoreCreds()) return false;
  const sanitizedIncoming = sanitizePersistentMirrorPayload(config);
  if (!sanitizedIncoming) return false;

  let payloadToSave = sanitizedIncoming;

  // Safeguard: automatic startup/reconciliation saves must NEVER wipe real @newsletter channels already saved in Redis
  if (!options?.explicitUserEdit) {
    const incomingRealChannels = sanitizedIncoming.channelMirror.sourceChannels.filter((c) =>
      isRealWhatsappChannelJid(c.jid),
    );
    if (incomingRealChannels.length === 0) {
      const existingRedis = await loadWhatsappMirrorConfigFromRedis().catch(() => null);
      if (existingRedis) {
        const existingRealChannels = existingRedis.channelMirror.sourceChannels.filter((c) =>
          isRealWhatsappChannelJid(c.jid),
        );
        if (existingRealChannels.length > 0) {
          payloadToSave = mergeMirrorConfigPreservingRealSources(existingRedis, sanitizedIncoming);
        }
      }
    }
  }

  payloadToSave = {
    ...payloadToSave,
    updatedAt: new Date().toISOString(),
  };

  const res = await runUpstashConfigCmd([
    'SET',
    WHATSAPP_MIRROR_CONFIG_REDIS_KEY,
    JSON.stringify(payloadToSave),
  ]);
  if (!res.ok) {
    console.warn(
      `[RedisConfig] Falha ao salvar ${WHATSAPP_MIRROR_CONFIG_REDIS_KEY} no Upstash Redis: ${res.error || 'erro'}`,
    );
    return false;
  }
  mirrorConfigHydratedFromRedis = true;
  return true;
}


