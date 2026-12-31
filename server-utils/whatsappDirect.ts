import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import path from 'path';
import zlib from 'zlib';
import pino from 'pino';
import QRCode from 'qrcode';
import {resolveSafeDataDir, resolveSafeWhatsappAuthDir} from './dataDir.ts';
import {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  getBinaryNodeChild,
  getBinaryNodeChildren,
  isJidBroadcast,
  makeCacheableSignalKeyStore,
  makeWASocket,
  proto,
  useMultiFileAuthState,
  type BinaryNode,
  type CacheStore,
  type GroupMetadata,
  type NewsletterMetadata,
  type WASocket,
} from '@whiskeysockets/baileys';
import {
  buildShopeeImageFallbackUrls,
  normalizeShopeeImageUrl,
} from './mirrorUrlUtils.ts';
import {isRealWhatsappChannelJid} from './whatsappMirrorConfigStore.ts';

export type WhatsappDirectStatus =
  | 'disconnected'
  | 'connecting'
  | 'qr_ready'
  | 'connected'
  | 'error';

export interface WhatsappDirectGroup {
  id: string;
  subject: string;
  size: number;
  announce?: boolean;
  isCommunityAnnounce?: boolean;
}

export interface WhatsappDirectChannel {
  id: string;
  name: string;
  inviteCode?: string;
  subscribers?: number;
  verified?: boolean;
}

export interface WhatsappSessionBundleMeta {
  groupJid?: string;
  groupName?: string;
}

export interface WhatsappConnectionHealthLogEntry {
  id: string;
  timestamp: string;
  type: 'connected' | 'health_check_ok' | 'reconnecting' | 'auto_healed' | 'disconnected';
  summary: string;
  detail?: string;
}

export interface WhatsappConnectionHealthSummary {
  healthy: boolean;
  status: WhatsappDirectStatus;
  wsReadyState: number | null;
  requiresQrPairing?: boolean;
  lastSuccessfulConnectionAt: string | null;
  lastHealthCheckAt: string | null;
  lastHealthyConfirmAt: string | null;
  consecutiveHealthyChecks: number;
  autoHealCount: number;
  uptimeSeconds: number | null;
  lastInboundFrameAt?: string | null;
  lastActivePingOkAt?: string | null;
  lastSuccessfulSendAt?: string | null;
  consecutiveSendFailures?: number;
  consecutiveRecoveryFailures?: number;
  isZombieSuspected?: boolean;
  logs: WhatsappConnectionHealthLogEntry[];
}

export interface WhatsappDirectPublicStatus {
  status: WhatsappDirectStatus;
  connected: boolean;
  qrDataUrl: string | null;
  pairingCode: string | null;
  connectedPhone: string | null;
  connectedName: string | null;
  connectedAt: string | null;
  lastError: string | null;
  groupsCount: number;
  hasLocalSession: boolean;
  requiresQrPairing?: boolean;
  autoConnectPaused?: boolean;
  sessionRevision: number;
  envBackupConfigured?: boolean;
  persistentAuthDirConfigured?: boolean;
  redisPersistenceConfigured?: boolean;
  health?: WhatsappConnectionHealthSummary;
}

export interface WhatsappSendMediaOptions {
  imageUrl?: string | null;
  imageBuffer?: Buffer | null;
  imageMimetype?: string | null;
}

export interface IncomingWhatsappMediaBuffer {
  buffer: Buffer;
  mimetype: string;
  ownerMessageId: string;
}

export interface IncomingWhatsappGroupMessage {
  messageId: string;
  groupJid: string;
  remoteJidAlt?: string;
  senderJid?: string;
  fromMe?: boolean;
  upsertType?: string;
  staleAgeSec?: number;
  text: string;
  timestampMs: number;
  hasImage: boolean;
  downloadImage: () => Promise<IncomingWhatsappMediaBuffer | null>;
}

export interface IncomingWhatsappChannelMessage {
  messageId: string;
  channelJid: string;
  remoteJidAlt?: string;
  channelName?: string;
  fromMe?: boolean;
  upsertType?: string;
  staleAgeSec?: number;
  text: string;
  timestampMs: number;
  hasImage: boolean;
  downloadImage: () => Promise<IncomingWhatsappMediaBuffer | null>;
}

const DATA_DIR = resolveSafeDataDir();
const PUBLIC_DIR = path.resolve(process.cwd(), 'public');
const AUTH_DIR = resolveSafeWhatsappAuthDir();
const LAST_GOOD_BUNDLE_FILE = path.join(DATA_DIR, 'whatsapp-last-good-bundle.txt');
const GROUPS_CACHE_FILE = path.join(DATA_DIR, 'whatsapp-groups-cache.json');
const GROUPS_DISK_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const SILENT_LOGGER = pino({level: 'silent'});
const GROUP_METADATA_TTL_MS = 30 * 60 * 1000;
const MAX_STORED_SENT_MESSAGES = 150;
const MAX_BACKUP_BUNDLE_CHARS = 860_000;
const MAX_BACKUP_RAW_BYTES = 1_800_000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const SAFE_AUTH_FILENAME_RE = /^[a-zA-Z0-9._-]+\.json$/;

class SimpleMemoryCacheStore implements CacheStore {
  private readonly store = new Map<string, unknown>();

  get<T>(key: string): T | undefined {
    return this.store.get(key) as T | undefined;
  }

  set<T>(key: string, value: T): void {
    if (this.store.size > 2000) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, value);
  }

  del(key: string): void {
    this.store.delete(key);
  }

  flushAll(): void {
    this.store.clear();
  }
}

const msgRetryCounterCache = new SimpleMemoryCacheStore();
const userDevicesCache = new SimpleMemoryCacheStore();
const groupMetadataCache = new Map<string, {data: GroupMetadata; updatedAt: number}>();
const discoveredChannelsMap = new Map<string, WhatsappDirectChannel>();
const sentMessageStore = new Map<string, proto.IMessage>();

let activeSock: WASocket | null = null;
let currentStatus: WhatsappDirectStatus = 'disconnected';
let currentQrDataUrl: string | null = null;
let currentPairingCode: string | null = null;
let connectedPhone: string | null = null;
let connectedName: string | null = null;
let connectedAt: string | null = null;
let lastError: string | null = null;
let cachedGroups: WhatsappDirectGroup[] = [];
let cachedGroupsUpdatedAtMs = 0;

function loadGroupsCacheFromDisk(): void {
  try {
    if (!fs.existsSync(GROUPS_CACHE_FILE)) return;
    const raw = fs.readFileSync(GROUPS_CACHE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as {
      updatedAtMs?: number;
      groups?: WhatsappDirectGroup[];
    };
    if (!Array.isArray(parsed?.groups) || parsed.groups.length === 0) return;
    const valid = parsed.groups.filter(
      (g) => g && typeof g.id === 'string' && g.id.endsWith('@g.us') && typeof g.subject === 'string',
    );
    if (valid.length === 0) return;
    cachedGroups = valid;
    cachedGroupsUpdatedAtMs =
      typeof parsed.updatedAtMs === 'number' && Number.isFinite(parsed.updatedAtMs)
        ? parsed.updatedAtMs
        : Date.now();
  } catch {
    // Non-fatal: ignore unreadable or corrupt cache
  }
}

function saveGroupsCacheToDisk(groups: WhatsappDirectGroup[]): void {
  try {
    fs.mkdirSync(path.dirname(GROUPS_CACHE_FILE), {recursive: true});
    const payload = JSON.stringify({
      updatedAtMs: Date.now(),
      groups,
    });
    fs.writeFileSync(GROUPS_CACHE_FILE, payload, 'utf8');
  } catch {
    // Non-fatal disk cache write failure
  }
}

function clearGroupsCacheOnDisk(): void {
  cachedGroups = [];
  cachedGroupsUpdatedAtMs = 0;
  try {
    if (fs.existsSync(GROUPS_CACHE_FILE)) {
      fs.unlinkSync(GROUPS_CACHE_FILE);
    }
  } catch {
    // Non-fatal
  }
}

loadGroupsCacheFromDisk();
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let connectingWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
let revisionBumpTimer: ReturnType<typeof setTimeout> | null = null;
let redisHealthSyncTimer: ReturnType<typeof setTimeout> | null = null;
let selfHealWatchdogInterval: ReturnType<typeof setInterval> | null = null;
let isStartingSocket = false;
let isReconnecting = false;
let requiresQrPairing = false;
let isFreshQrPairingInFlight = false;
let reconnectPausedUntilMs = 0;
let manualDisconnectFlag = false;
let qrGenerationCount = 0;
let consecutiveReconnectFailures = 0;
let socketGeneration = 0;
let sessionRevision = 0;
let lastNoiseRecoveryMs = 0;
let lastKnownGoodBundle: string | null = null;
let lastBundleSnapshotMs = 0;
let lastSuccessfulConnectionAt: string | null = null;
let lastHealthCheckAt: string | null = null;
let lastHealthyConfirmAt: string | null = null;
let consecutiveHealthyChecks = 0;
let autoHealCount = 0;
let lastInboundFrameAtMs = 0;
let lastActivePingOkAtMs = 0;
let lastSuccessfulSendAtMs = 0;
let consecutivePingFailures = 0;
let consecutiveSendFailures = 0;
let consecutiveRecoveryFailures = 0;
let firstUnhealthyAtMs = 0;
let connectingSinceMs = 0;
let connectionOpenedAtMs = 0;
let stabilityResetTimer: ReturnType<typeof setTimeout> | null = null;
let consecutiveConflict440Count = 0;
let lastConflict440AtMs = 0;
let conflictPaused = false;
let isHealthCheckInFlight = false;
let hasTriggeredFatalExit = false;
const HEALTH_LOG_FILE = path.join(DATA_DIR, 'whatsapp-health-log.json');
const MAX_HEALTH_LOG_ENTRIES = 24;
const WA_REDIS_SESSION_KEY = 'wa:session:bundle:primary';
const WA_REDIS_HEALTH_KEY = 'wa:health:meta:primary';
const WA_REDIS_LOCK_KEY = 'wa:lock:instance:primary';
const WA_REDIS_LOCK_TTL_SEC = 35;
const WA_INSTANCE_ID = crypto.randomUUID();
const WA_BOOT_CONNECT_DELAY_MS = Math.max(
  0,
  Math.min(30_000, Number(process.env.WA_BOOT_CONNECT_DELAY_MS) || 8_000),
);
const WA_REDIS_SESSION_TTL_SEC = 90 * 24 * 60 * 60; // 90 dias
let lastDisconnectStatusCode: number | null = null;
let redisLockRenewTimer: ReturnType<typeof setInterval> | null = null;
let connectionHealthLogs: WhatsappConnectionHealthLogEntry[] = [];
export const RECONNECT_BACKOFF_STEPS_MS = [5_000, 15_000, 30_000, 60_000] as const;
const MAX_AUTO_RECONNECT_ATTEMPTS = 6;
const MAX_RESTART_REQUIRED_RETRIES = 6;
const MAX_CONNECTION_REPLACED_RETRIES = 1;
const MIN_STABLE_OPEN_DURATION_MS = 90_000;
const CONFLICT_440_WINDOW_MS = 5 * 60_000;
const MAX_RECONNECT_CYCLES_BEFORE_COOLDOWN = 6;
const RECONNECT_COOLDOWN_PAUSE_MS = 5 * 60_000;
const CONNECTING_WATCHDOG_MS = 35_000;
const STUCK_CONNECTING_MAX_MS = 60_000;
const SELF_HEAL_WATCHDOG_INTERVAL_MS = 20_000;
const CONSECUTIVE_SEND_FAILURES_FOR_RECONNECT = 3;
const CONSECUTIVE_SEND_FAILURES_FOR_FATAL_EXIT = 6;
const CONSECUTIVE_RECOVERY_CYCLES_FOR_FATAL_EXIT = 6;
const MIN_UNHEALTHY_DURATION_FOR_FATAL_EXIT_MS = 4 * 60_000;
const FALLBACK_WA_WEB_VERSION: [number, number, number] = [2, 3000, 1023223821];
const WA_VERSION_CACHE_TTL_MS = 30 * 60 * 1000;

export function getReconnectBackoffMs(attemptNumber: number): number {
  const safeIdx = Math.min(
    Math.max(0, Math.floor(attemptNumber) - 1),
    RECONNECT_BACKOFF_STEPS_MS.length - 1,
  );
  return RECONNECT_BACKOFF_STEPS_MS[safeIdx];
}

export function isWhatsappDirectReconnecting(): boolean {
  return isReconnecting || isStartingSocket || Boolean(reconnectTimer);
}

export function describeWhatsappDisconnectReason(
  statusCode: number | undefined,
  errMessage?: string,
): string {
  const cleanMsg = String(errMessage || '').trim();
  let label = 'Desconexão de transporte / rede';
  switch (statusCode) {
    case DisconnectReason.loggedOut:
    case 401:
      label = 'Logout definitivo no aparelho (401 — loggedOut)';
      break;
    case DisconnectReason.connectionReplaced:
      label = 'Conexão substituída por outra instância (440 — connectionReplaced)';
      break;
    case DisconnectReason.timedOut:
      label = 'Tempo limite esgotado (408 — timedOut)';
      break;
    case DisconnectReason.connectionClosed:
      label = 'Conexão fechada pelo servidor (428 — connectionClosed)';
      break;
    case DisconnectReason.connectionLost:
      label = 'Conexão perdida (408 — connectionLost)';
      break;
    case DisconnectReason.restartRequired:
    case 515:
      label = 'Reinício de stream solicitado pelo WhatsApp (515 — restartRequired)';
      break;
    case DisconnectReason.badSession:
      label = 'Dessincronização temporária de sessão (500 — badSession)';
      break;
    case DisconnectReason.multideviceMismatch:
      label = 'Incompatibilidade multi-dispositivo (411 — multideviceMismatch)';
      break;
    case DisconnectReason.unavailableService:
      label = 'Serviço do WhatsApp temporariamente indisponível (503)';
      break;
    case DisconnectReason.forbidden:
      label = 'Acesso temporariamente recusado pelo servidor (403 — forbidden)';
      break;
    case 405:
      label = 'Versão do cliente WhatsApp Web recusada (405)';
      break;
    default:
      if (typeof statusCode === 'number') {
        label = `Queda de conexão (código ${statusCode})`;
      }
      break;
  }
  return cleanMsg ? `${label} · ${cleanMsg}` : label;
}

function getUpstashWaConfig(): {url: string; token: string} | null {
  const rawUrl = String(process.env.UPSTASH_REDIS_REST_URL || '')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .trim()
    .replace(/\/+$/, '');
  const rawToken = String(process.env.UPSTASH_REDIS_REST_TOKEN || '')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .trim();
  if (!rawUrl || !rawToken) return null;
  return {url: rawUrl, token: rawToken};
}

async function runUpstashWaCmd(cmd: Array<string | number>): Promise<{ok: boolean; result?: unknown}> {
  const cfg = getUpstashWaConfig();
  if (!cfg) return {ok: false};
  try {
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(cmd),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return {ok: false};
    const json = (await res.json()) as {result?: unknown; error?: string};
    if (json?.error) return {ok: false};
    return {ok: true, result: json?.result};
  } catch {
    return {ok: false};
  }
}

export async function saveWhatsappSessionToRedis(bundleOverride?: string | null): Promise<boolean> {
  const cfg = getUpstashWaConfig();
  if (!cfg) return false;
  let candidate = bundleOverride ? bundleOverride.trim() : null;
  if (!candidate) {
    if (!hasSavedWhatsappAuthCreds()) return false;
    const exported = exportWhatsappDirectSessionBundle();
    if (!exported.ok || !exported.bundle) return false;
    candidate = exported.bundle;
  }
  if (!candidate || candidate.length < 20) return false;
  const res = await runUpstashWaCmd([
    'SET',
    WA_REDIS_SESSION_KEY,
    candidate,
    'EX',
    WA_REDIS_SESSION_TTL_SEC,
  ]);
  return res.ok;
}

export async function loadWhatsappSessionFromRedis(): Promise<string | null> {
  const res = await runUpstashWaCmd(['GET', WA_REDIS_SESSION_KEY]);
  if (!res.ok || typeof res.result !== 'string') return null;
  const trimmed = res.result.trim();
  return trimmed.length >= 20 ? trimmed : null;
}

async function acquireWhatsappInstanceLock(waitUpToMs = 0): Promise<boolean> {
  if (!getUpstashWaConfig()) return true;
  const deadline = Date.now() + Math.max(0, waitUpToMs);
  while (true) {
    const existing = await runUpstashWaCmd(['GET', WA_REDIS_LOCK_KEY]);
    const holder = typeof existing.result === 'string' ? existing.result.trim() : '';
    if (!holder || holder === WA_INSTANCE_ID) {
      const setRes = await runUpstashWaCmd([
        'SET',
        WA_REDIS_LOCK_KEY,
        WA_INSTANCE_ID,
        'EX',
        WA_REDIS_LOCK_TTL_SEC,
      ]);
      return setRes.ok;
    }
    if (Date.now() >= deadline) {
      // Take over lock cleanly after grace wait so a crashed container never deadlocks boot
      const takeoverRes = await runUpstashWaCmd([
        'SET',
        WA_REDIS_LOCK_KEY,
        WA_INSTANCE_ID,
        'EX',
        WA_REDIS_LOCK_TTL_SEC,
      ]);
      return takeoverRes.ok;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
}

function stopRedisLockRenewal(): void {
  if (redisLockRenewTimer) {
    clearInterval(redisLockRenewTimer);
    redisLockRenewTimer = null;
  }
}

function startRedisLockRenewal(): void {
  stopRedisLockRenewal();
  if (!getUpstashWaConfig()) return;
  redisLockRenewTimer = setInterval(() => {
    if (currentStatus === 'connected' && activeSock && !manualDisconnectFlag) {
      void runUpstashWaCmd([
        'SET',
        WA_REDIS_LOCK_KEY,
        WA_INSTANCE_ID,
        'EX',
        WA_REDIS_LOCK_TTL_SEC,
      ]);
    } else {
      stopRedisLockRenewal();
    }
  }, 15_000);
  if (typeof redisLockRenewTimer.unref === 'function') {
    redisLockRenewTimer.unref();
  }
}

async function releaseWhatsappInstanceLock(): Promise<void> {
  stopRedisLockRenewal();
  if (!getUpstashWaConfig()) return;
  try {
    const existing = await runUpstashWaCmd(['GET', WA_REDIS_LOCK_KEY]);
    const holder = typeof existing.result === 'string' ? existing.result.trim() : '';
    if (!holder || holder === WA_INSTANCE_ID) {
      await runUpstashWaCmd(['DEL', WA_REDIS_LOCK_KEY]);
    }
  } catch {
    // Non-fatal on shutdown
  }
}

export async function purgeAllWhatsappSessionKeysFromRedis(): Promise<{
  ok: boolean;
  deletedCount: number;
}> {
  if (!getUpstashWaConfig()) return {ok: false, deletedCount: 0};
  const keysToDelete = new Set<string>([WA_REDIS_SESSION_KEY, WA_REDIS_LOCK_KEY]);
  const scanPatterns = [
    'wa:session:*',
    'wa:auth:*',
    'wa:creds:*',
    'wa:keys:*',
    'whatsapp:session:*',
    'whatsapp:auth:*',
    'baileys:*',
  ];

  for (const pattern of scanPatterns) {
    let cursor = '0';
    for (let step = 0; step < 8; step++) {
      const scanRes = await runUpstashWaCmd(['SCAN', cursor, 'MATCH', pattern, 'COUNT', 100]);
      if (!scanRes.ok || !Array.isArray(scanRes.result) || scanRes.result.length < 2) {
        break;
      }
      const nextCursor = String(scanRes.result[0] ?? '0');
      const batch = scanRes.result[1];
      if (Array.isArray(batch)) {
        for (const key of batch) {
          if (typeof key === 'string' && key.trim()) {
            keysToDelete.add(key.trim());
          }
        }
      }
      cursor = nextCursor;
      if (cursor === '0') break;
    }
  }

  const allKeys = Array.from(keysToDelete);
  let deletedCount = 0;
  let allOk = true;
  for (let i = 0; i < allKeys.length; i += 50) {
    const chunk = allKeys.slice(i, i + 50);
    if (chunk.length === 0) continue;
    const delRes = await runUpstashWaCmd(['DEL', ...chunk]);
    if (delRes.ok) {
      deletedCount += Number(delRes.result) || 0;
    } else {
      allOk = false;
    }
  }

  logWa(
    'info',
    'redis-session-purged',
    `Limpeza de sessão WhatsApp no Upstash Redis concluída (${deletedCount} chave(s) removida(s) de ${allKeys.length} verificada(s)).`,
  );
  return {ok: allOk, deletedCount};
}

export async function deleteWhatsappSessionFromRedis(): Promise<boolean> {
  const res = await purgeAllWhatsappSessionKeysFromRedis();
  return res.ok;
}

function scheduleRedisHealthMetaSync(): void {
  if (!getUpstashWaConfig()) return;
  if (redisHealthSyncTimer) return;
  redisHealthSyncTimer = setTimeout(() => {
    redisHealthSyncTimer = null;
    const payload = JSON.stringify({
      lastSuccessfulConnectionAt,
      lastHealthCheckAt,
      lastHealthyConfirmAt,
      consecutiveHealthyChecks,
      autoHealCount,
      logs: connectionHealthLogs.slice(0, MAX_HEALTH_LOG_ENTRIES),
    });
    void runUpstashWaCmd(['SET', WA_REDIS_HEALTH_KEY, payload, 'EX', WA_REDIS_SESSION_TTL_SEC]);
  }, 2_000);
  if (typeof redisHealthSyncTimer.unref === 'function') {
    redisHealthSyncTimer.unref();
  }
}

async function hydrateHealthLogsFromRedis(): Promise<void> {
  const res = await runUpstashWaCmd(['GET', WA_REDIS_HEALTH_KEY]);
  if (!res.ok || typeof res.result !== 'string') return;
  try {
    const raw = JSON.parse(res.result) as {
      lastSuccessfulConnectionAt?: string | null;
      lastHealthCheckAt?: string | null;
      lastHealthyConfirmAt?: string | null;
      consecutiveHealthyChecks?: number;
      autoHealCount?: number;
      logs?: WhatsappConnectionHealthLogEntry[];
    };
    if (!lastSuccessfulConnectionAt && typeof raw?.lastSuccessfulConnectionAt === 'string') {
      lastSuccessfulConnectionAt = raw.lastSuccessfulConnectionAt;
    }
    if (!lastHealthCheckAt && typeof raw?.lastHealthCheckAt === 'string') {
      lastHealthCheckAt = raw.lastHealthCheckAt;
    }
    if (!lastHealthyConfirmAt && typeof raw?.lastHealthyConfirmAt === 'string') {
      lastHealthyConfirmAt = raw.lastHealthyConfirmAt;
    }
    if (consecutiveHealthyChecks === 0 && typeof raw?.consecutiveHealthyChecks === 'number') {
      consecutiveHealthyChecks = raw.consecutiveHealthyChecks;
    }
    if (autoHealCount === 0 && typeof raw?.autoHealCount === 'number') {
      autoHealCount = raw.autoHealCount;
    }
    if (connectionHealthLogs.length === 0 && Array.isArray(raw?.logs)) {
      connectionHealthLogs = raw.logs.slice(0, MAX_HEALTH_LOG_ENTRIES);
    }
  } catch {
    // Non-fatal Redis metadata parse error
  }
}
let cachedWaWebVersion: {version: [number, number, number]; fetchedAt: number} | null = null;
let onStatusChangeCallback: ((status: WhatsappDirectPublicStatus) => void) | null = null;
let onFatalRecoveryFailureCallback: ((reason: string) => void | Promise<void>) | null = null;
let onIncomingGroupMessageCallback:
  | ((msg: IncomingWhatsappGroupMessage) => void | Promise<void>)
  | null = null;
let onIncomingChannelMessageCallback:
  | ((msg: IncomingWhatsappChannelMessage) => void | Promise<void>)
  | null = null;
let onChannelDiscoveredCallback: ((channel: WhatsappDirectChannel) => void) | null = null;

const BRASILIA_LOG_FORMATTER = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export function formatBrasiliaTimestamp(date: Date = new Date()): string {
  return `${BRASILIA_LOG_FORMATTER.format(date).replace(',', '')} BRT`;
}

function logWa(level: 'info' | 'warn' | 'error', event: string, detail: string): void {
  const line = `[${formatBrasiliaTimestamp()}] [WhatsApp:${event}] ${detail}`;
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export function setWhatsappFatalExitHandler(
  callback: ((reason: string) => void | Promise<void>) | null,
): void {
  onFatalRecoveryFailureCallback = callback;
}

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
  return /\b(bad-request|item-not-found|not-acceptable|not-authorized|forbidden|gone|conflict|connectionReplaced|resource-constraint|feature-not-implemented)\b|stream errored \(conflict\)/i.test(
    msg,
  );
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(timeoutMessage));
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function isNewerOrEqualWaVersion(
  candidate: [number, number, number],
  floor: [number, number, number],
): boolean {
  if (candidate[0] !== floor[0]) return candidate[0] > floor[0];
  if (candidate[1] !== floor[1]) return candidate[1] > floor[1];
  return candidate[2] >= floor[2];
}

function parseWaVersionTuple(raw: string | undefined | null): [number, number, number] | null {
  if (!raw) return null;
  const match = String(raw).match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  const tuple: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (tuple.some((n) => !Number.isFinite(n) || n < 0)) return null;
  return tuple;
}

async function resolveLatestWhatsappWebVersion(
  forceRefresh = false,
): Promise<[number, number, number]> {
  if (
    !forceRefresh &&
    cachedWaWebVersion &&
    Date.now() - cachedWaWebVersion.fetchedAt < WA_VERSION_CACHE_TTL_MS
  ) {
    return cachedWaWebVersion.version;
  }

  // 1) Primary: official fetchLatestBaileysVersion() so protocol version matches Baileys
  try {
    const baileysLatest = await withTimeout(
      fetchLatestBaileysVersion({timeout: 5_000}),
      5_500,
      'Timeout fetching Baileys version',
    );
    if (
      Array.isArray(baileysLatest?.version) &&
      baileysLatest.version.length === 3 &&
      baileysLatest.version.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0) &&
      baileysLatest.version[0] >= 2
    ) {
      const tuple: [number, number, number] = [
        baileysLatest.version[0],
        baileysLatest.version[1],
        baileysLatest.version[2],
      ];
      cachedWaWebVersion = {version: tuple, fetchedAt: Date.now()};
      logWa(
        'info',
        'wa-version-resolved',
        `Versão WhatsApp Web via fetchLatestBaileysVersion(): ${tuple.join('.')} (isLatest=${Boolean(baileysLatest.isLatest)}).`,
      );
      return tuple;
    }
  } catch (err) {
    logWa(
      'warn',
      'wa-version-baileys-fallback',
      `fetchLatestBaileysVersion() falhou (${err instanceof Error ? err.message : String(err)}); usando fallback seguro.`,
    );
  }

  // 2) Secondary fallback: fetchLatestWaWebVersion() & wppconnect versions.json
  const candidates: [number, number, number][] = [];
  const [waWebResult, wppResult] = await Promise.allSettled([
    withTimeout(
      fetchLatestWaWebVersion({timeout: 5_000}),
      5_500,
      'Timeout fetching live WA Web version',
    ),
    withTimeout(
      (async () => {
        const res = await fetch(
          'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/versions.json',
          {
            headers: {Accept: 'application/json'},
            signal: AbortSignal.timeout(5_000),
          },
        );
        if (!res.ok) return null;
        const json = (await res.json()) as {
          currentVersion?: string;
          versions?: Array<{version?: string}>;
        };
        const latestStr =
          json.currentVersion ||
          (Array.isArray(json.versions) && json.versions.length > 0
            ? json.versions[json.versions.length - 1]?.version
            : null);
        return parseWaVersionTuple(latestStr);
      })(),
      5_500,
      'Timeout fetching wppconnect WA version list',
    ),
  ]);

  if (
    waWebResult.status === 'fulfilled' &&
    Array.isArray(waWebResult.value?.version) &&
    waWebResult.value.version.length === 3 &&
    waWebResult.value.version[0] >= 2
  ) {
    candidates.push([
      waWebResult.value.version[0],
      waWebResult.value.version[1],
      waWebResult.value.version[2],
    ]);
  }

  if (wppResult.status === 'fulfilled' && wppResult.value && wppResult.value[0] >= 2) {
    candidates.push(wppResult.value);
  }

  let best: [number, number, number] = candidates[0] || FALLBACK_WA_WEB_VERSION;
  for (const candidate of candidates) {
    if (isNewerOrEqualWaVersion(candidate, best)) {
      best = candidate;
    }
  }

  cachedWaWebVersion = {version: best, fetchedAt: Date.now()};
  logWa(
    'info',
    'wa-version-resolved',
    `Versão WhatsApp Web resolvida via fallback seguro: ${best.join('.')}.`,
  );
  return best;
}

const SESSION_SECRET_FILE = path.join(DATA_DIR, '.session-secret');

function cleanEnvSecretCandidate(raw: string | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/[\r\n\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .replace(/^(?:WHATSAPP_SESSION_SECRET|ML_SESSION_SECRET|SESSION_SECRET)\s*=\s*/i, '')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .trim();
}

function getCandidateSessionCipherKeys(): Buffer[] {
  const secrets = new Set<string>();
  const addCandidate = (val: string | undefined) => {
    if (!val) return;
    const trimmed = val.trim();
    if (trimmed) secrets.add(trimmed);
    const cleaned = cleanEnvSecretCandidate(val);
    if (cleaned) secrets.add(cleaned);
  };

  addCandidate(process.env.WHATSAPP_SESSION_SECRET);
  addCandidate(process.env.SESSION_SECRET);
  addCandidate(process.env.ML_SESSION_SECRET);
  try {
    if (fs.existsSync(SESSION_SECRET_FILE)) {
      addCandidate(fs.readFileSync(SESSION_SECRET_FILE, 'utf8'));
    }
  } catch {
    // Ignore file read error
  }

  const keys: Buffer[] = [];
  for (const secret of secrets) {
    try {
      keys.push(crypto.scryptSync(secret, 'megaachados027-wa-vault-v1', 32));
    } catch {
      // Ignore scrypt error
    }
  }
  return keys;
}

function decryptWae1BundlePayload(base64Payload: string): Buffer | null {
  const raw = Buffer.from(base64Payload, 'base64');
  if (raw.length < 29) return null;
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const ciphertext = raw.subarray(28);
  const candidateKeys = getCandidateSessionCipherKeys();
  for (const key of candidateKeys) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      // Try next candidate key
    }
  }
  return null;
}

function bumpSessionRevisionDebounced(immediate = false) {
  if (!hasSavedWhatsappAuthCreds()) return;
  if (immediate) {
    if (revisionBumpTimer) {
      clearTimeout(revisionBumpTimer);
      revisionBumpTimer = null;
    }
    sessionRevision += 1;
    saveLastKnownGoodBundleSnapshot(undefined, {force: true, syncRedis: true});
    notifyStatusChange();
    return;
  }
  if (revisionBumpTimer) return;
  revisionBumpTimer = setTimeout(() => {
    revisionBumpTimer = null;
    if (!hasSavedWhatsappAuthCreds()) return;
    sessionRevision += 1;
    saveLastKnownGoodBundleSnapshot(undefined, {syncRedis: true});
    notifyStatusChange();
  }, 1500);
}

function storeSentMessage(
  remoteJid: string | null | undefined,
  id: string | null | undefined,
  msg: proto.IMessage | null | undefined,
) {
  if (!remoteJid || !id || !msg) return;
  const cacheKey = `${remoteJid}:${id}`;
  if (sentMessageStore.size >= MAX_STORED_SENT_MESSAGES) {
    const oldestKey = sentMessageStore.keys().next().value;
    if (oldestKey !== undefined) {
      sentMessageStore.delete(oldestKey);
    }
  }
  sentMessageStore.set(cacheKey, msg);
}

function getStoredSentMessage(key: proto.IMessageKey): proto.IMessage | undefined {
  if (!key.remoteJid || !key.id) return undefined;
  return sentMessageStore.get(`${key.remoteJid}:${key.id}`);
}

function setGroupMetadataCache(jid: string, metadata: GroupMetadata) {
  groupMetadataCache.set(jid, {data: metadata, updatedAt: Date.now()});
}

async function getCachedGroupMetadata(jid: string): Promise<GroupMetadata | undefined> {
  const entry = groupMetadataCache.get(jid);
  if (entry && Date.now() - entry.updatedAt < GROUP_METADATA_TTL_MS) {
    return entry.data;
  }
  if (!activeSock || currentStatus !== 'connected') {
    return entry?.data;
  }
  try {
    const fresh = await withTimeout(
      activeSock.groupMetadata(jid),
      9_000,
      'Tempo esgotado ao carregar metadados do grupo.',
    );
    if (fresh) {
      setGroupMetadataCache(jid, fresh);
      return fresh;
    }
  } catch {
    // Return stale metadata if available
  }
  return entry?.data;
}

function notifyStatusChange() {
  if (onStatusChangeCallback) {
    try {
      onStatusChangeCallback(getWhatsappDirectStatus());
    } catch {
      // Ignore callback error
    }
  }
}

export function setWhatsappDirectStatusListener(
  cb: (status: WhatsappDirectPublicStatus) => void,
) {
  onStatusChangeCallback = cb;
}

export function setWhatsappDirectIncomingGroupMessageListener(
  cb: (msg: IncomingWhatsappGroupMessage) => void | Promise<void>,
) {
  onIncomingGroupMessageCallback = cb;
}

export function setWhatsappDirectIncomingChannelMessageListener(
  cb: (msg: IncomingWhatsappChannelMessage) => void | Promise<void>,
) {
  onIncomingChannelMessageCallback = cb;
}

export function setWhatsappDirectChannelDiscoveredListener(
  cb: (channel: WhatsappDirectChannel) => void,
) {
  onChannelDiscoveredCallback = cb;
}

export function getWhatsappGroupSubjectFromCache(jid: string): string | null {
  const clean = String(jid || '').trim();
  if (!clean) return null;
  const cachedMeta = groupMetadataCache.get(clean)?.data;
  if (cachedMeta?.subject && cachedMeta.subject.trim()) {
    return cachedMeta.subject.trim();
  }
  const fromList = cachedGroups.find((g) => g.id === clean);
  return fromList?.subject?.trim() || null;
}

function recordDiscoveredChannel(candidate: Partial<WhatsappDirectChannel> & {id: string}) {
  const jid = String(candidate.id || '').trim();
  if (!isRealWhatsappChannelJid(jid)) return;
  const existing = discoveredChannelsMap.get(jid);
  const nextName =
    (typeof candidate.name === 'string' && candidate.name.trim() && candidate.name.trim() !== jid
      ? candidate.name.trim()
      : existing?.name) || jid;
  const nextEntry: WhatsappDirectChannel = {
    id: jid,
    name: nextName.slice(0, 120),
    inviteCode: candidate.inviteCode || existing?.inviteCode,
    subscribers:
      typeof candidate.subscribers === 'number' && Number.isFinite(candidate.subscribers)
        ? candidate.subscribers
        : existing?.subscribers,
    verified:
      typeof candidate.verified === 'boolean' ? candidate.verified : existing?.verified,
  };
  discoveredChannelsMap.set(jid, nextEntry);
  const nameNewlyResolved =
    nextEntry.name !== jid && (!existing || existing.name === jid || existing.name !== nextEntry.name);
  if (nameNewlyResolved && onChannelDiscoveredCallback) {
    try {
      onChannelDiscoveredCallback(nextEntry);
    } catch {
      // Non-fatal listener error
    }
  }
}

function normalizeNewsletterMetadata(
  raw: NewsletterMetadata | Record<string, unknown> | null | undefined,
  fallbackJid?: string,
): WhatsappDirectChannel | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const thread = (
    rec.thread_metadata && typeof rec.thread_metadata === 'object'
      ? rec.thread_metadata
      : null
  ) as Record<string, unknown> | null;

  const rawId = String(rec.id || fallbackJid || '').trim();
  if (!rawId || !rawId.endsWith('@newsletter')) return null;

  const threadNameObj =
    thread?.name && typeof thread.name === 'object'
      ? (thread.name as Record<string, unknown>)
      : null;
  const name = String(
    (typeof rec.name === 'string' && rec.name.trim()) ||
      (typeof threadNameObj?.text === 'string' && threadNameObj.text.trim()) ||
      (typeof thread?.name === 'string' && thread.name.trim()) ||
      rawId,
  )
    .trim()
    .slice(0, 120);

  const inviteRaw =
    (typeof rec.invite === 'string' && rec.invite.trim()) ||
    (typeof thread?.invite === 'string' && thread.invite.trim()) ||
    undefined;

  const subsRaw =
    rec.subscribers ?? thread?.subscribers_count ?? (thread as {subscribers?: unknown} | null)?.subscribers;
  const parsedSubs =
    typeof subsRaw === 'number'
      ? subsRaw
      : typeof subsRaw === 'string' && /^\d+$/.test(subsRaw.trim())
        ? Number(subsRaw.trim())
        : undefined;

  const verRaw = String(rec.verification || thread?.verification || '').toUpperCase();
  const verified = verRaw === 'VERIFIED' ? true : verRaw ? false : undefined;

  const channel: WhatsappDirectChannel = {
    id: rawId,
    name: name || rawId,
    inviteCode: inviteRaw,
    subscribers: parsedSubs !== undefined && Number.isFinite(parsedSubs) ? parsedSubs : undefined,
    verified,
  };
  recordDiscoveredChannel(channel);
  return channel;
}

function unwrapIncomingMessageContent(
  raw: proto.IMessage | null | undefined,
): proto.IMessage | null {
  let current = raw || null;
  for (let depth = 0; depth < 6 && current; depth++) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
      continue;
    }
    if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message;
      continue;
    }
    if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message;
      continue;
    }
    if (current.viewOnceMessageV2Extension?.message) {
      current = current.viewOnceMessageV2Extension.message;
      continue;
    }
    if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
      continue;
    }
    if (current.editedMessage?.message) {
      current = current.editedMessage.message;
      continue;
    }
    const associatedChild = (current as Record<string, {message?: proto.IMessage | null}>)
      .associatedChildMessage?.message;
    if (associatedChild) {
      current = associatedChild;
      continue;
    }
    break;
  }
  return current;
}

function extractTextFromIncomingMessage(content: proto.IMessage | null): string {
  if (!content) return '';
  if (typeof content.conversation === 'string' && content.conversation.trim()) {
    return content.conversation.trim();
  }
  if (typeof content.extendedTextMessage?.text === 'string' && content.extendedTextMessage.text.trim()) {
    return content.extendedTextMessage.text.trim();
  }
  if (typeof content.imageMessage?.caption === 'string' && content.imageMessage.caption.trim()) {
    return content.imageMessage.caption.trim();
  }
  if (typeof content.videoMessage?.caption === 'string' && content.videoMessage.caption.trim()) {
    return content.videoMessage.caption.trim();
  }
  if (typeof content.documentMessage?.caption === 'string' && content.documentMessage.caption.trim()) {
    return content.documentMessage.caption.trim();
  }
  return '';
}

function ensureAuthDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, {recursive: true});
  }
  if (!fs.existsSync(AUTH_DIR)) {
    fs.mkdirSync(AUTH_DIR, {recursive: true, mode: 0o700});
  }
}

function clearAuthDir() {
  try {
    if (fs.existsSync(AUTH_DIR)) {
      fs.rmSync(AUTH_DIR, {recursive: true, force: true});
    }
  } catch {
    // Ignore cleanup error
  }
}

export function isSignalOrSenderKeyError(message: string | null | undefined): boolean {
  const lower = String(message || '').toLowerCase();
  if (!lower) return false;
  return (
    lower.includes('no sessions') ||
    lower.includes('no session') ||
    lower.includes('no matching sessions') ||
    lower.includes('sender-key') ||
    lower.includes('sender key') ||
    lower.includes('senderkey') ||
    lower.includes('bad mac') ||
    lower.includes('invalid prekey') ||
    lower.includes('session error') ||
    lower.includes('failed to decrypt') ||
    lower.includes('signal protocol')
  );
}

/**
 * Deletes ONLY `sender-key-*` and `sender-key-memory-*` files belonging to the target group JID.
 * NEVER touches `creds.json`, `pre-key-*`, `app-state-*`, `lid-mapping-*`, or other groups' keys.
 */
export function pruneGroupSenderKeyFiles(groupJid: string, authDirOverride?: string): number {
  const targetDir = authDirOverride ? path.resolve(authDirOverride) : AUTH_DIR;
  const cleanJid = String(groupJid || '').trim().toLowerCase();
  if (!cleanJid) return 0;
  const groupIdPart = cleanJid.split('@')[0] || '';
  const groupDigits = groupIdPart.replace(/[^0-9-]/g, '');
  let removed = 0;

  try {
    if (fs.existsSync(targetDir)) {
      const entries = fs.readdirSync(targetDir, {withFileTypes: true});
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const lowerName = entry.name.toLowerCase();
        if (!lowerName.startsWith('sender-key-') && !lowerName.startsWith('sender-key-memory-')) {
          continue;
        }
        const matchesGroup =
          lowerName.includes(cleanJid) ||
          (groupIdPart.length >= 6 && lowerName.includes(groupIdPart)) ||
          (groupDigits.length >= 6 && lowerName.includes(groupDigits));
        if (!matchesGroup) continue;

        const targetPath = path.resolve(targetDir, entry.name);
        if (targetPath.startsWith(targetDir + path.sep)) {
          fs.rmSync(targetPath, {force: true});
          removed += 1;
        }
      }
    }
  } catch {
    // Non-fatal cleanup
  }

  if (!authDirOverride) {
    groupMetadataCache.delete(groupJid.trim());
    msgRetryCounterCache.flushAll();
  }
  return removed;
}

/**
 * Removes ephemeral Signal double-ratchet files (session-*, sender-key-*, sender-key-memory-*)
 * while keeping creds.json, pre-key-*, app-state-sync-key-*, and lid-mapping-* intact.
 * This resolves DisconnectReason.badSession (500) and Bad MAC desyncs without losing the linked device.
 */
function pruneEphemeralSignalRatchetFiles(): void {
  try {
    if (!fs.existsSync(AUTH_DIR)) return;
    const entries = fs.readdirSync(AUTH_DIR, {withFileTypes: true});
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (isEphemeralSignalRatchetFile(entry.name)) {
        const target = path.resolve(AUTH_DIR, entry.name);
        if (target.startsWith(AUTH_DIR + path.sep)) {
          fs.rmSync(target, {force: true});
        }
      }
    }
  } catch {
    // Non-fatal cleanup
  }
}

/**
 * Reads the static WHATSAPP_SESSION_BACKUP environment variable.
 * MUST ONLY be used during server startup when the local auth directory is completely empty.
 */
function loadEnvSessionBackup(): string | null {
  const envBackup = (process.env.WHATSAPP_SESSION_BACKUP || '').trim();
  return envBackup.length >= 20 ? envBackup : null;
}

function loadLastKnownGoodBundle(options?: {allowEnvFallback?: boolean}): string | null {
  if (lastKnownGoodBundle && lastKnownGoodBundle.length >= 20) {
    return lastKnownGoodBundle;
  }
  try {
    if (fs.existsSync(LAST_GOOD_BUNDLE_FILE)) {
      const diskBundle = fs.readFileSync(LAST_GOOD_BUNDLE_FILE, 'utf8').trim();
      if (diskBundle.length >= 20) {
        lastKnownGoodBundle = diskBundle;
        return diskBundle;
      }
    }
  } catch {
    // Ignore disk read error
  }
  if (options?.allowEnvFallback) {
    return loadEnvSessionBackup();
  }
  return null;
}

function isRegisteredCredsPayload(rawJson: string): boolean {
  try {
    const parsed = JSON.parse(rawJson) as {
      registered?: boolean;
      me?: {id?: string; lid?: string};
    };
    if (!parsed || typeof parsed !== 'object') return false;
    return Boolean(
      parsed.registered === true ||
        (parsed.me && typeof parsed.me.id === 'string' && parsed.me.id.trim().length > 0),
    );
  } catch {
    return false;
  }
}

function saveLastKnownGoodBundleSnapshot(
  bundleOverride?: string | null,
  options?: {force?: boolean; syncRedis?: boolean},
): void {
  try {
    const now = Date.now();
    if (!bundleOverride && !options?.force && now - lastBundleSnapshotMs < 2000) return;
    let candidate = bundleOverride ? bundleOverride.trim() : null;
    if (!candidate) {
      if (!hasSavedWhatsappAuthCreds()) return;
      const exported = exportWhatsappDirectSessionBundle();
      if (!exported.ok || !exported.bundle) return;
      candidate = exported.bundle;
    }
    if (!candidate || candidate.length < 20) return;
    lastKnownGoodBundle = candidate;
    lastBundleSnapshotMs = now;
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, {recursive: true});
    }
    fs.writeFileSync(LAST_GOOD_BUNDLE_FILE, candidate, {encoding: 'utf8', mode: 0o600});
    if (options?.syncRedis !== false) {
      void saveWhatsappSessionToRedis(candidate);
    }
  } catch {
    // Non-fatal snapshot save
  }
}

function clearLastKnownGoodBundleSnapshot(): void {
  lastKnownGoodBundle = null;
  try {
    if (fs.existsSync(LAST_GOOD_BUNDLE_FILE)) {
      fs.rmSync(LAST_GOOD_BUNDLE_FILE, {force: true});
    }
  } catch {
    // Ignore cleanup error
  }
}

function extractBundleToAuthDir(bundle: string): boolean {
  try {
    let gzBuffer: Buffer;
    if (bundle.startsWith('WAE1:')) {
      const decrypted = decryptWae1BundlePayload(bundle.slice(5));
      if (!decrypted) return false;
      gzBuffer = decrypted;
    } else if (bundle.startsWith('WAZ1:')) {
      gzBuffer = Buffer.from(bundle.slice(5), 'base64');
    } else {
      return false;
    }
    const decompressed = zlib.gunzipSync(gzBuffer, {maxOutputLength: 4 * 1024 * 1024});
    const parsed = JSON.parse(decompressed.toString('utf8')) as {
      files?: Record<string, unknown>;
    };
    if (!parsed?.files || typeof parsed.files['creds.json'] !== 'string') return false;
    if (!isRegisteredCredsPayload(parsed.files['creds.json'])) {
      logWa(
        'warn',
        'restore-unregistered-skipped',
        'Ignorando snapshot/backup com creds.json não registrado (sem pareamento concluído).',
      );
      return false;
    }

    clearAuthDir();
    ensureAuthDir();
    for (const [name, content] of Object.entries(parsed.files)) {
      if (!SAFE_AUTH_FILENAME_RE.test(name) || typeof content !== 'string') continue;
      if (isEphemeralSignalRatchetFile(name)) continue;
      const targetPath = path.resolve(AUTH_DIR, name);
      if (!targetPath.startsWith(AUTH_DIR + path.sep)) continue;
      fs.writeFileSync(targetPath, content, {encoding: 'utf8', mode: 0o600});
    }
    return hasSavedWhatsappAuthCreds();
  } catch {
    return false;
  }
}

/**
 * Restores auth files from the runtime disk/memory snapshot ONLY when local creds.json is absent.
 * NEVER overwrites an active local session and NEVER loads static WHATSAPP_SESSION_BACKUP at runtime.
 */
function restoreAuthFilesFromLastKnownGoodBundle(): boolean {
  if (requiresQrPairing) return false;
  if (hasSavedWhatsappAuthCreds()) {
    logWa(
      'info',
      'restore-skipped',
      'Credenciais locais (creds.json) já existem em disco — ignorando sobrescrita por snapshot/backup para preservar chaves Signal ativas.',
    );
    return false;
  }
  const bundle = loadLastKnownGoodBundle({allowEnvFallback: false});
  if (!bundle) return false;
  const restored = extractBundleToAuthDir(bundle);
  if (!restored) {
    clearLastKnownGoodBundleSnapshot();
  }
  return restored;
}

async function restoreAuthFilesFromRedisIfMissing(): Promise<boolean> {
  if (requiresQrPairing || manualDisconnectFlag) return false;
  if (hasSavedWhatsappAuthCreds()) return true;
  const redisBundle = await loadWhatsappSessionFromRedis();
  if (!redisBundle) return false;
  const restored = extractBundleToAuthDir(redisBundle);
  if (restored) {
    saveLastKnownGoodBundleSnapshot(redisBundle, {force: true, syncRedis: false});
    logWa(
      'info',
      'redis-session-restored',
      'Credenciais do WhatsApp restauradas com sucesso do Upstash Redis.',
    );
  }
  return restored;
}

export function hasSavedWhatsappAuthCreds(): boolean {
  try {
    const credsPath = path.join(AUTH_DIR, 'creds.json');
    if (!fs.existsSync(credsPath)) return false;
    const raw = fs.readFileSync(credsPath, 'utf8');
    return isRegisteredCredsPayload(raw);
  } catch {
    return false;
  }
}

export function hasRecoverableWhatsappSession(): boolean {
  if (requiresQrPairing || manualDisconnectFlag) return false;
  return hasSavedWhatsappAuthCreds() || Boolean(loadLastKnownGoodBundle({allowEnvFallback: false}));
}

function getUnderlyingWsReadyState(sock: WASocket | null): number | null {
  if (!sock) return null;
  const wsAny = sock.ws as unknown as {
    readyState?: number;
    socket?: {readyState?: number};
    isClosed?: boolean;
    isClosing?: boolean;
  } | null;
  if (!wsAny) return null;
  if (wsAny.isClosed) return 3;
  if (wsAny.isClosing) return 2;
  if (typeof wsAny.readyState === 'number') return wsAny.readyState;
  if (typeof wsAny.socket?.readyState === 'number') return wsAny.socket.readyState;
  return null;
}

function extractPhoneFromJid(jid: string | undefined): string | null {
  if (!jid) return null;
  const digits = jid.split('@')[0].split(':')[0].replace(/\D/g, '');
  if (!digits) return null;
  return `+${digits}`;
}

function loadPersistedHealthLogs(): void {
  try {
    if (!fs.existsSync(HEALTH_LOG_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(HEALTH_LOG_FILE, 'utf8')) as {
      lastSuccessfulConnectionAt?: string | null;
      lastHealthCheckAt?: string | null;
      lastHealthyConfirmAt?: string | null;
      consecutiveHealthyChecks?: number;
      autoHealCount?: number;
      logs?: WhatsappConnectionHealthLogEntry[];
    };
    if (typeof raw?.lastSuccessfulConnectionAt === 'string') {
      lastSuccessfulConnectionAt = raw.lastSuccessfulConnectionAt;
    }
    if (typeof raw?.lastHealthCheckAt === 'string') {
      lastHealthCheckAt = raw.lastHealthCheckAt;
    }
    if (typeof raw?.lastHealthyConfirmAt === 'string') {
      lastHealthyConfirmAt = raw.lastHealthyConfirmAt;
    }
    if (typeof raw?.consecutiveHealthyChecks === 'number') {
      consecutiveHealthyChecks = raw.consecutiveHealthyChecks;
    }
    if (typeof raw?.autoHealCount === 'number') {
      autoHealCount = raw.autoHealCount;
    }
    if (Array.isArray(raw?.logs)) {
      connectionHealthLogs = raw.logs.slice(0, MAX_HEALTH_LOG_ENTRIES);
    }
  } catch {
    // Ignore read error
  }
}

function persistHealthLogs(): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, {recursive: true});
    }
    fs.writeFileSync(
      HEALTH_LOG_FILE,
      JSON.stringify(
        {
          lastSuccessfulConnectionAt,
          lastHealthCheckAt,
          lastHealthyConfirmAt,
          consecutiveHealthyChecks,
          autoHealCount,
          logs: connectionHealthLogs.slice(0, MAX_HEALTH_LOG_ENTRIES),
        },
        null,
        2,
      ),
      {encoding: 'utf8', mode: 0o600},
    );
  } catch {
    // Non-fatal persistence
  }
  scheduleRedisHealthMetaSync();
}

loadPersistedHealthLogs();

function recordWhatsappHealthLog(
  type: WhatsappConnectionHealthLogEntry['type'],
  summary: string,
  detail?: string,
): void {
  const nowIso = new Date().toISOString();
  // Avoid spamming identical consecutive health_check_ok entries — refresh the top entry timestamp if it's already health_check_ok
  if (
    type === 'health_check_ok' &&
    connectionHealthLogs.length > 0 &&
    connectionHealthLogs[0].type === 'health_check_ok'
  ) {
    connectionHealthLogs[0] = {
      ...connectionHealthLogs[0],
      timestamp: nowIso,
      summary,
      detail,
    };
    persistHealthLogs();
    return;
  }

  const entry: WhatsappConnectionHealthLogEntry = {
    id: `whl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: nowIso,
    type,
    summary,
    detail,
  };
  connectionHealthLogs = [entry, ...connectionHealthLogs].slice(0, MAX_HEALTH_LOG_ENTRIES);
  persistHealthLogs();
}

function isRequiringQrPairingNow(): boolean {
  if (isWhatsappDirectConnected()) return false;
  if (requiresQrPairing || currentStatus === 'qr_ready') return true;
  return !hasSavedWhatsappAuthCreds() && !loadLastKnownGoodBundle({allowEnvFallback: false});
}

export function getWhatsappConnectionHealth(): WhatsappConnectionHealthSummary {
  const connected = isWhatsappDirectConnected();
  const wsReadyState = getUnderlyingWsReadyState(activeSock);
  const inboundStaleMs =
    lastInboundFrameAtMs > 0 ? Date.now() - lastInboundFrameAtMs : Infinity;
  const isZombieSuspected =
    connected &&
    (consecutivePingFailures > 0 ||
      consecutiveSendFailures >= 2 ||
      (lastInboundFrameAtMs > 0 && inboundStaleMs > 90_000));
  const healthy = connected && !isZombieSuspected;
  const effectiveConnectedAt = connectedAt || (connected ? lastSuccessfulConnectionAt : null);
  const uptimeSeconds =
    connected && effectiveConnectedAt
      ? Math.max(0, Math.floor((Date.now() - new Date(effectiveConnectedAt).getTime()) / 1000))
      : null;

  return {
    healthy,
    status: currentStatus,
    wsReadyState,
    requiresQrPairing: isRequiringQrPairingNow(),
    lastSuccessfulConnectionAt:
      lastSuccessfulConnectionAt || connectedAt || lastHealthyConfirmAt || null,
    lastHealthCheckAt,
    lastHealthyConfirmAt,
    consecutiveHealthyChecks,
    autoHealCount,
    uptimeSeconds,
    lastInboundFrameAt: lastInboundFrameAtMs > 0 ? new Date(lastInboundFrameAtMs).toISOString() : null,
    lastActivePingOkAt: lastActivePingOkAtMs > 0 ? new Date(lastActivePingOkAtMs).toISOString() : null,
    lastSuccessfulSendAt:
      lastSuccessfulSendAtMs > 0 ? new Date(lastSuccessfulSendAtMs).toISOString() : null,
    consecutiveSendFailures,
    consecutiveRecoveryFailures,
    isZombieSuspected,
    logs: connectionHealthLogs,
  };
}

export function pruneWhatsappHealthLogsByRetention(retentionHours: number): number {
  const safeHours = Math.max(1, Number(retentionHours) || 24);
  const cutoffMs = Date.now() - safeHours * 60 * 60 * 1000;
  const beforeCount = connectionHealthLogs.length;
  connectionHealthLogs = connectionHealthLogs.filter((entry) => {
    const ts = new Date(entry.timestamp).getTime();
    return Number.isNaN(ts) || ts >= cutoffMs;
  });
  const removedHealthLogs = beforeCount - connectionHealthLogs.length;
  if (removedHealthLogs > 0) {
    persistHealthLogs();
  }
  return removedHealthLogs;
}

export function getWhatsappDirectStatus(): WhatsappDirectPublicStatus {
  const hasValidLocal =
    !requiresQrPairing &&
    (hasSavedWhatsappAuthCreds() || Boolean(loadLastKnownGoodBundle({allowEnvFallback: false})));
  return {
    status: currentStatus,
    connected: isWhatsappDirectConnected(),
    qrDataUrl: currentQrDataUrl,
    pairingCode: currentPairingCode,
    connectedPhone,
    connectedName,
    connectedAt,
    lastError,
    groupsCount: cachedGroups.length,
    hasLocalSession: hasValidLocal,
    requiresQrPairing: isRequiringQrPairingNow(),
    autoConnectPaused: conflictPaused,
    sessionRevision,
    envBackupConfigured: Boolean((process.env.WHATSAPP_SESSION_BACKUP || '').trim()),
    persistentAuthDirConfigured: Boolean((process.env.WHATSAPP_AUTH_DIR || '').trim()),
    redisPersistenceConfigured: Boolean(getUpstashWaConfig()),
    health: getWhatsappConnectionHealth(),
  };
}

export function isWhatsappDirectConnected(): boolean {
  if (currentStatus !== 'connected' || !activeSock) return false;
  const wsState = getUnderlyingWsReadyState(activeSock);
  if (wsState !== null && wsState !== 1) {
    return false;
  }
  return true;
}

export function canAutoHealWhatsappDirect(): boolean {
  if (isWhatsappDirectConnected()) return true;
  if (manualDisconnectFlag || requiresQrPairing || conflictPaused || currentStatus === 'qr_ready') {
    return false;
  }
  return hasRecoverableWhatsappSession();
}

function clearStabilityResetTimer() {
  if (stabilityResetTimer) {
    clearTimeout(stabilityResetTimer);
    stabilityResetTimer = null;
  }
}

function clearConnectingWatchdog() {
  if (connectingWatchdogTimer) {
    clearTimeout(connectingWatchdogTimer);
    connectingWatchdogTimer = null;
  }
}

function detachAllSocketListeners(sockToClean: WASocket | null): void {
  if (!sockToClean) return;
  try {
    sockToClean.ev.removeAllListeners('connection.update');
    sockToClean.ev.removeAllListeners('creds.update');
    sockToClean.ev.removeAllListeners('groups.update');
    sockToClean.ev.removeAllListeners('group-participants.update');
    sockToClean.ev.removeAllListeners('chats.upsert');
    sockToClean.ev.removeAllListeners('messaging-history.set');
    sockToClean.ev.removeAllListeners('messages.upsert');
  } catch {
    // Ignore Baileys ev listener cleanup error
  }
  try {
    const wsAny = sockToClean.ws as unknown as {
      removeAllListeners?: (event?: string) => unknown;
      on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
      socket?: {
        removeAllListeners?: (event?: string) => unknown;
        on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
      };
    } | null;
    if (wsAny) {
      if (typeof wsAny.removeAllListeners === 'function') {
        wsAny.removeAllListeners('error');
        wsAny.removeAllListeners('close');
        wsAny.removeAllListeners('message');
        wsAny.removeAllListeners('open');
        wsAny.removeAllListeners('unexpected-response');
        wsAny.removeAllListeners('CB:success');
        wsAny.removeAllListeners('CB:iq,type:set,pair-device');
        wsAny.removeAllListeners('CB:iq,,pair-success');
      }
      // Attach silent no-op error listener so late async socket errors during teardown never crash Node
      if (typeof wsAny.on === 'function') {
        wsAny.on('error', () => {});
      }
      if (wsAny.socket) {
        if (typeof wsAny.socket.removeAllListeners === 'function') {
          wsAny.socket.removeAllListeners('error');
          wsAny.socket.removeAllListeners('close');
          wsAny.socket.removeAllListeners('message');
          wsAny.socket.removeAllListeners('open');
        }
        if (typeof wsAny.socket.on === 'function') {
          wsAny.socket.on('error', () => {});
        }
      }
    }
  } catch {
    // Ignore raw ws listener cleanup error
  }
}

function closeSocketSilently() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  clearConnectingWatchdog();
  clearStabilityResetTimer();
  connectionOpenedAtMs = 0;
  if (activeSock) {
    const sockToClose = activeSock;
    activeSock = null;
    detachAllSocketListeners(sockToClose);
    try {
      sockToClose.end(undefined);
    } catch {
      // Ignore end error
    }
    // Also terminate the underlying raw WebSocket so half-open / zombie TCP sockets never linger
    try {
      const wsAny = sockToClose.ws as unknown as {
        close?: () => void;
        terminate?: () => void;
        socket?: {close?: () => void; terminate?: () => void};
      } | null;
      if (wsAny) {
        if (typeof wsAny.terminate === 'function') {
          wsAny.terminate();
        } else if (typeof wsAny.close === 'function') {
          wsAny.close();
        }
        if (typeof wsAny.socket?.terminate === 'function') {
          wsAny.socket.terminate();
        } else if (typeof wsAny.socket?.close === 'function') {
          wsAny.socket.close();
        }
      }
    } catch {
      // Ignore raw socket teardown error
    }
  }
}

/**
 * Closes the active WhatsApp WebSocket cleanly on SIGTERM/SIGINT WITHOUT calling logout()
 * and WITHOUT wiping local or Redis credentials, so a rolling restart on Render releases
 * the session and temporary Redis lock immediately for the new container.
 */
export async function gracefulShutdownWhatsappDirect(): Promise<void> {
  manualDisconnectFlag = true;
  socketGeneration += 1;
  isStartingSocket = false;
  isReconnecting = false;
  reconnectPausedUntilMs = 0;
  if (selfHealWatchdogInterval) {
    clearInterval(selfHealWatchdogInterval);
    selfHealWatchdogInterval = null;
  }
  if (revisionBumpTimer) {
    clearTimeout(revisionBumpTimer);
    revisionBumpTimer = null;
  }
  stopRedisLockRenewal();
  closeSocketSilently();
  await releaseWhatsappInstanceLock();
}

function enterReconnectCooldownPause(reason: string): void {
  const pauseMinutes = Math.round(RECONNECT_COOLDOWN_PAUSE_MS / 60_000);
  reconnectPausedUntilMs = Date.now() + RECONNECT_COOLDOWN_PAUSE_MS;
  consecutiveReconnectFailures = 0;
  consecutiveRecoveryFailures = 0;
  consecutiveSendFailures = 0;
  firstUnhealthyAtMs = 0;
  connectingSinceMs = 0;
  isStartingSocket = false;
  isReconnecting = false;
  socketGeneration += 1;
  closeSocketSilently();
  currentStatus = 'disconnected';
  lastError = `Reconexão automática pausada por ${pauseMinutes} min após atingir limite de tentativas (${reason}). O servidor segue online; clique em "Reconectar" quando desejar tentar imediatamente.`;
  logWa(
    'error',
    'reconnect-cooldown-pause',
    `Limite de ${MAX_RECONNECT_CYCLES_BEFORE_COOLDOWN} tentativas consecutivas atingido (${reason}). Pausando reconexão automática por ${pauseMinutes} minutos sem derrubar o servidor HTTP (proteção anti-loop/OOM/502).`,
  );
  recordWhatsappHealthLog(
    'disconnected',
    `Reconexão pausada por ${pauseMinutes} min (limite de tentativas)`,
    reason,
  );
  notifyStatusChange();
  if (onFatalRecoveryFailureCallback) {
    try {
      void Promise.resolve(onFatalRecoveryFailureCallback(reason));
    } catch {
      // Non-fatal state flush notification
    }
  }
}

function maybeEscalateFatalRecovery(reason: string): boolean {
  if (manualDisconnectFlag || hasTriggeredFatalExit) return false;
  if (!hasRecoverableWhatsappSession()) return false;

  const unhealthyDurationMs = firstUnhealthyAtMs > 0 ? Date.now() - firstUnhealthyAtMs : 0;
  const exceededSendFailures = consecutiveSendFailures >= CONSECUTIVE_SEND_FAILURES_FOR_FATAL_EXIT;
  const exceededRecoveryCycles =
    consecutiveRecoveryFailures >= CONSECUTIVE_RECOVERY_CYCLES_FOR_FATAL_EXIT &&
    (unhealthyDurationMs >= MIN_UNHEALTHY_DURATION_FOR_FATAL_EXIT_MS ||
      consecutiveRecoveryFailures >= MAX_RECONNECT_CYCLES_BEFORE_COOLDOWN);

  if (!exceededSendFailures && !exceededRecoveryCycles) {
    return false;
  }

  const summaryReason = exceededSendFailures
    ? `${reason} (${consecutiveSendFailures} falhas consecutivas de envio)`
    : `${reason} (${consecutiveRecoveryFailures} ciclos de recuperação falhos em ${Math.round(unhealthyDurationMs / 1000)}s)`;

  // Never call process.exit(1) on Render — pausing reconnects preserves Express HTTP (no 502) and avoids OOM crash loops.
  enterReconnectCooldownPause(summaryReason);
  return true;
}

/**
 * Recovers gracefully when Baileys' Noise/AES-GCM frame decoder throws synchronously
 * (e.g. "Unsupported state or unable to authenticate data" on Node.js v24 / network desync)
 * or when a half-open / zombie WebSocket is detected, without wiping saved WhatsApp credentials.
 */
export function recoverWhatsappDirectAfterSocketError(
  reason?: string,
  options?: {force?: boolean},
): void {
  if (manualDisconnectFlag || hasTriggeredFatalExit || requiresQrPairing || conflictPaused) return;
  if (currentStatus === 'qr_ready' || isFreshQrPairingInFlight) {
    logWa(
      'info',
      'recover-skipped-qr',
      `Ignorando auto-recuperação (${reason || 'socket-sync'}) porque o socket está aguardando pareamento via QR Code.`,
    );
    return;
  }
  const cleanReason = reason || 'socket-sync';

  // Signal / sender-key errors and 4xx IQ protocol errors (e.g. bad-request, conflict) are NEVER socket teardown triggers.
  if (isSignalOrSenderKeyError(cleanReason) || isNonFatalBaileysProtocolError(cleanReason)) {
    logWa(
      'info',
      'recover-ignored-nonfatal',
      `Ignorando pedido de reconexão para erro não-fatal de protocolo/Signal (${cleanReason}) — mantendo WebSocket e creds.json intactos.`,
    );
    return;
  }

  // Abort immediately if there is no valid registered session to recover
  if (!hasRecoverableWhatsappSession()) {
    isReconnecting = false;
    isStartingSocket = false;
    connectingSinceMs = 0;
    if (currentStatus === 'connecting') {
      closeSocketSilently();
      currentStatus = 'disconnected';
      notifyStatusChange();
    }
    logWa(
      'info',
      'recover-aborted-no-session',
      `Auto-recuperação abortada (${cleanReason}): nenhuma sessão registrada encontrada. Aguardando pareamento QR Code.`,
    );
    return;
  }

  const now = Date.now();
  // Strict mutex: never overlap multiple simultaneous reconnects
  if (isReconnecting || isStartingSocket || Boolean(reconnectTimer)) {
    logWa(
      'info',
      'recover-mutex-skip',
      `Reconexão já em andamento (isReconnecting=${isReconnecting}, isStartingSocket=${isStartingSocket}, timer=${Boolean(reconnectTimer)}). Ignorando gatilho paralelo (${cleanReason}).`,
    );
    return;
  }

  if (reconnectPausedUntilMs > now) {
    const remainingSec = Math.ceil((reconnectPausedUntilMs - now) / 1000);
    logWa(
      'info',
      'recover-cooldown-active',
      `Reconexão automática em pausa de segurança (${remainingSec}s restantes). Ignorando gatilho (${cleanReason}).`,
    );
    return;
  }

  const minCooldownMs = options?.force ? 2000 : 3500;
  if (now - lastNoiseRecoveryMs < minCooldownMs) return;
  lastNoiseRecoveryMs = now;

  if (!firstUnhealthyAtMs) {
    firstUnhealthyAtMs = now;
  }
  consecutiveRecoveryFailures += 1;

  logWa(
    'warn',
    'recover',
    `Auto-recuperando conexão (${cleanReason}) · ciclo #${consecutiveRecoveryFailures}/${MAX_RECONNECT_CYCLES_BEFORE_COOLDOWN} · falhas envio=${consecutiveSendFailures} · status anterior=${currentStatus}`,
  );

  if (maybeEscalateFatalRecovery(`recover:${cleanReason}`)) {
    return;
  }

  isReconnecting = true;
  autoHealCount += 1;
  consecutiveHealthyChecks = 0;
  consecutivePingFailures = 0;
  recordWhatsappHealthLog(
    'auto_healed',
    `Oscilação detectada (${cleanReason}) — reconectando sessão local`,
    `Reconectando sessão ativa preservando credenciais locais (ciclo #${consecutiveRecoveryFailures}/${MAX_RECONNECT_CYCLES_BEFORE_COOLDOWN}).`,
  );
  socketGeneration += 1;
  isStartingSocket = false;
  closeSocketSilently();
  if (!hasSavedWhatsappAuthCreds()) {
    restoreAuthFilesFromLastKnownGoodBundle();
  }
  if (!hasSavedWhatsappAuthCreds()) {
    isReconnecting = false;
    connectingSinceMs = 0;
    currentStatus = 'disconnected';
    notifyStatusChange();
    return;
  }
  currentStatus = 'connecting';
  connectingSinceMs = Date.now();
  lastError = null;
  notifyStatusChange();

  const backoffDelayMs = getReconnectBackoffMs(consecutiveRecoveryFailures);
  logWa(
    'info',
    'recover-backoff',
    `Agendando reconexão em ${Math.round(backoffDelayMs / 1000)}s (backoff exponencial ciclo #${consecutiveRecoveryFailures}).`,
  );
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (
      manualDisconnectFlag ||
      hasTriggeredFatalExit ||
      requiresQrPairing ||
      conflictPaused ||
      !hasRecoverableWhatsappSession()
    ) {
      isReconnecting = false;
      connectingSinceMs = 0;
      if (currentStatus === 'connecting') {
        currentStatus = 'disconnected';
        notifyStatusChange();
      }
      return;
    }
    logWa('info', 'reconnect-attempt', `Iniciando nova conexão após recuperação (${cleanReason})`);
    void startWhatsappDirectConnection({
      forceFresh: false,
      requireExistingSession: true,
      forceRefreshVersion: consecutiveRecoveryFailures >= 3,
    }).finally(() => {
      if (!reconnectTimer && currentStatus !== 'connecting') {
        isReconnecting = false;
      }
    });
  }, backoffDelayMs);
}

/**
 * Forces immediate termination of the current WhatsApp socket and starts a clean reconnection
 * without wiping saved credentials or restarting the server.
 */
export async function forceReconnectWhatsappDirect(
  reason = 'manual-force-reconnect',
): Promise<WhatsappDirectPublicStatus> {
  if (isWhatsappDirectReconnecting()) {
    logWa(
      'info',
      'force-reconnect-mutex-skip',
      `Reconexão já em andamento — ignorando chamada duplicada (motivo: ${reason}).`,
    );
    return getWhatsappDirectStatus();
  }

  isReconnecting = true;
  reconnectPausedUntilMs = 0;
  conflictPaused = false;
  consecutiveConflict440Count = 0;
  lastConflict440AtMs = 0;
  manualDisconnectFlag = false;
  hasTriggeredFatalExit = false;
  lastNoiseRecoveryMs = 0;
  consecutiveReconnectFailures = 0;
  consecutiveRecoveryFailures = 0;
  consecutiveSendFailures = 0;
  consecutivePingFailures = 0;
  firstUnhealthyAtMs = 0;

  try {
    logWa(
      'warn',
      'force-reconnect',
      `Forçando encerramento do socket atual e reconexão limpa do WhatsApp (motivo: ${reason}).`,
    );
    recordWhatsappHealthLog(
      'reconnecting',
      'Reconexão forçada acionada',
      `Encerrando socket atual e reconectando automaticamente (${reason}).`,
    );

    socketGeneration += 1;
    isStartingSocket = false;
    closeSocketSilently();

    if (!hasSavedWhatsappAuthCreds() && loadLastKnownGoodBundle({allowEnvFallback: false})) {
      restoreAuthFilesFromLastKnownGoodBundle();
    }
    if (!hasSavedWhatsappAuthCreds()) {
      await restoreAuthFilesFromRedisIfMissing();
    }

    if (!hasSavedWhatsappAuthCreds()) {
      requiresQrPairing = true;
      currentStatus = 'disconnected';
      connectingSinceMs = 0;
      lastError =
        'Nenhuma sessão registrada do WhatsApp salva no servidor. Escaneie o QR Code para conectar novamente.';
      notifyStatusChange();
      return getWhatsappDirectStatus();
    }

    requiresQrPairing = false;
    currentStatus = 'connecting';
    connectingSinceMs = Date.now();
    lastError = null;
    notifyStatusChange();

    return await startWhatsappDirectConnection({
      forceFresh: false,
      requireExistingSession: true,
      forceRefreshVersion: true,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err || 'erro ao reconectar');
    logWa('error', 'force-reconnect-failed', `Erro na reconexão forçada (${reason}): ${errMsg}`);
    return getWhatsappDirectStatus();
  } finally {
    if (!reconnectTimer && currentStatus !== 'connecting') {
      isReconnecting = false;
    }
  }
}

export async function runWhatsappDirectHealthCheck(options?: {
  autoHeal?: boolean;
  source?: 'watchdog' | 'manual' | 'periodic';
}): Promise<WhatsappConnectionHealthSummary> {
  if (isHealthCheckInFlight) {
    return getWhatsappConnectionHealth();
  }
  isHealthCheckInFlight = true;
  try {
    const nowIso = new Date().toISOString();
    lastHealthCheckAt = nowIso;

    if (isWhatsappDirectConnected()) {
      const sock = activeSock;
      const nowMs = Date.now();
      const inboundStaleMs =
        lastInboundFrameAtMs > 0 ? nowMs - lastInboundFrameAtMs : Infinity;
      const pingStaleMs =
        lastActivePingOkAtMs > 0 ? nowMs - lastActivePingOkAtMs : Infinity;
      const needsLivePing =
        Boolean(sock) &&
        (options?.source === 'manual' ||
          inboundStaleMs > 30_000 ||
          pingStaleMs > 60_000 ||
          consecutiveSendFailures > 0);

      if (needsLivePing && sock) {
        try {
          await withTimeout(
            sock.query({
              tag: 'iq',
              attrs: {
                to: '@s.whatsapp.net',
                type: 'get',
                xmlns: 'w:p',
              },
              content: [{tag: 'ping', attrs: {}}],
            }),
            8_000,
            'Timeout no ping ativo do WhatsApp (8s)',
          );
          const pingNow = Date.now();
          lastInboundFrameAtMs = pingNow;
          lastActivePingOkAtMs = pingNow;
          consecutivePingFailures = 0;
          if (consecutiveSendFailures === 0) {
            consecutiveRecoveryFailures = 0;
            firstUnhealthyAtMs = 0;
          }
        } catch (pingErr) {
          consecutivePingFailures += 1;
          const pingMsg = pingErr instanceof Error ? pingErr.message : String(pingErr || 'ping-err');
          logWa(
            'warn',
            'watchdog-ping-fail',
            `Falha #${consecutivePingFailures} no ping ativo IQ (w:p): ${pingMsg} · último frame há ${
              Number.isFinite(inboundStaleMs) ? `${Math.round(inboundStaleMs / 1000)}s` : 'desconhecido'
            } · falhas de envio=${consecutiveSendFailures}`,
          );
          if (
            consecutivePingFailures >= 2 ||
            inboundStaleMs > 50_000 ||
            consecutiveSendFailures > 0
          ) {
            logWa(
              'error',
              'watchdog-zombie',
              `Conexão zumbi detectada (socket aparentemente aberto, mas sem resposta real ao WhatsApp). Forçando reconexão limpa.`,
            );
            recordWhatsappHealthLog(
              'disconnected',
              'Conexão zumbi detectada no ping ativo (timeout IQ w:p)',
              `Socket sem resposta (${pingMsg}) · reconectando sessão salva.`,
            );
            consecutivePingFailures = 0;
            recoverWhatsappDirectAfterSocketError('zombie-ping-timeout', {force: true});
            return getWhatsappConnectionHealth();
          }
        }
      }

      consecutiveHealthyChecks += 1;
      lastHealthyConfirmAt = nowIso;
      if (!lastSuccessfulConnectionAt) {
        lastSuccessfulConnectionAt = connectedAt || nowIso;
      }
      recordWhatsappHealthLog(
        'health_check_ok',
        'Última conexão bem-sucedida confirmada',
        connectedPhone
          ? `Socket WebSocket íntegro · ${connectedPhone} (${consecutiveHealthyChecks}ª verificação seguida OK)`
          : `Socket WebSocket íntegro (${consecutiveHealthyChecks}ª verificação seguida OK)`,
      );
      return getWhatsappConnectionHealth();
    }

    // If status claims connected but underlying WebSocket is dead/closed
    if (currentStatus === 'connected' && (!activeSock || !isWhatsappDirectConnected())) {
      logWa(
        'warn',
        'watchdog-ws-closed',
        'Status marcava connected, porém WebSocket subjacente está fechado. Forçando recuperação.',
      );
      recordWhatsappHealthLog(
        'disconnected',
        'Queda silenciosa detectada (WebSocket fechado)',
        'Status constava conectado mas o socket subjacente fechou. Acionando reconexão limpa.',
      );
      recoverWhatsappDirectAfterSocketError('health-check-ws-closed', {force: true});
      return getWhatsappConnectionHealth();
    }

    consecutiveHealthyChecks = 0;

    // Never interfere while waiting for user to scan an active QR Code
    if (currentStatus === 'qr_ready') {
      isReconnecting = false;
      connectingSinceMs = 0;
      persistHealthLogs();
      return getWhatsappConnectionHealth();
    }

    // If stuck in 'connecting' / 'Recuperando...' WITHOUT a valid registered session (and not a user-initiated fresh QR generation),
    // immediately abort recovery and release the UI for QR pairing!
    if (
      currentStatus === 'connecting' &&
      !isFreshQrPairingInFlight &&
      !hasRecoverableWhatsappSession()
    ) {
      logWa(
        'info',
        'watchdog-abort-no-session',
        'Watchdog detectou estado "connecting" sem sessão registrada válida. Abortando recuperação e liberando pareamento via QR Code.',
      );
      isReconnecting = false;
      isStartingSocket = false;
      connectingSinceMs = 0;
      closeSocketSilently();
      currentStatus = 'disconnected';
      notifyStatusChange();
      recordWhatsappHealthLog(
        'disconnected',
        'Recuperação encerrada — aguardando pareamento via QR Code',
        'Nenhuma credencial registrada válida encontrada no servidor.',
      );
      return getWhatsappConnectionHealth();
    }

    // If session requires new QR pairing, was manually disconnected, or is paused due to 440 conflict with another live instance, do NOT attempt auto-recovery
    if (requiresQrPairing || manualDisconnectFlag || conflictPaused) {
      if (!isFreshQrPairingInFlight) {
        isReconnecting = false;
      }
      if (options?.source === 'manual') {
        recordWhatsappHealthLog(
          'disconnected',
          conflictPaused
            ? 'Verificação concluída — auto-reconexão pausada por conflito (440)'
            : 'Verificação concluída — aguardando leitura de QR Code',
          conflictPaused
            ? 'A sessão está ativa em outra instância/servidor. Clique em "Reconectar" apenas se desejar assumir a conexão nesta instância.'
            : requiresQrPairing
              ? 'Sessão encerrada anteriormente. Escaneie um novo QR Code para reconectar.'
              : 'Desconectado manualmente. Clique em "Gerar QR Code" quando desejar conectar.',
        );
      }
      persistHealthLogs();
      return getWhatsappConnectionHealth();
    }

    // Detect stuck 'connecting' state (> 60s without opening or generating QR) ONLY when a valid session exists
    if (
      options?.autoHeal !== false &&
      currentStatus === 'connecting' &&
      !isFreshQrPairingInFlight &&
      connectingSinceMs > 0 &&
      Date.now() - connectingSinceMs > STUCK_CONNECTING_MAX_MS &&
      hasRecoverableWhatsappSession()
    ) {
      const stuckSec = Math.round((Date.now() - connectingSinceMs) / 1000);
      logWa(
        'warn',
        'watchdog-stuck-connecting',
        `Estado 'connecting' travado há ${stuckSec}s. Encerrando socket preso e forçando reconexão.`,
      );
      recordWhatsappHealthLog(
        'disconnected',
        `Handshake travado há ${stuckSec}s — reiniciando socket`,
        'Watchdog liberou o socket preso e iniciou uma nova tentativa limpa.',
      );
      // Release stuck flags so recoverWhatsappDirectAfterSocketError can acquire mutex cleanly
      isReconnecting = false;
      isStartingSocket = false;
      recoverWhatsappDirectAfterSocketError('watchdog-stuck-connecting', {force: true});
      return getWhatsappConnectionHealth();
    }

    if (
      options?.autoHeal !== false &&
      (currentStatus === 'disconnected' || currentStatus === 'error') &&
      !isWhatsappDirectReconnecting() &&
      Date.now() >= reconnectPausedUntilMs
    ) {
      if (!hasSavedWhatsappAuthCreds() && loadLastKnownGoodBundle({allowEnvFallback: false})) {
        restoreAuthFilesFromLastKnownGoodBundle();
      }
      if (!hasSavedWhatsappAuthCreds()) {
        await restoreAuthFilesFromRedisIfMissing();
      }
      if (hasSavedWhatsappAuthCreds()) {
        if (!firstUnhealthyAtMs) {
          firstUnhealthyAtMs = Date.now();
        }
        consecutiveRecoveryFailures += 1;
        if (maybeEscalateFatalRecovery(`watchdog-${currentStatus}`)) {
          return getWhatsappConnectionHealth();
        }
        if (currentStatus === 'error') {
          pruneEphemeralSignalRatchetFiles();
        }
        autoHealCount += 1;
        isReconnecting = true;
        logWa(
          'warn',
          'watchdog-reconnect',
          `Watchdog detectou status '${currentStatus}' com sessão salva — reconectando (ciclo #${consecutiveRecoveryFailures}/${MAX_RECONNECT_CYCLES_BEFORE_COOLDOWN}).`,
        );
        recordWhatsappHealthLog(
          'auto_healed',
          'Queda detectada no monitor — reconectando sessão salva',
          `Watchdog acionou reconexão automática (ciclo #${consecutiveRecoveryFailures}/${MAX_RECONNECT_CYCLES_BEFORE_COOLDOWN}).`,
        );
        void startWhatsappDirectConnection({
          forceFresh: false,
          requireExistingSession: true,
        }).finally(() => {
          if (!reconnectTimer && currentStatus !== 'connecting') {
            isReconnecting = false;
          }
        });
      } else if (options?.source === 'manual') {
        recordWhatsappHealthLog(
          'disconnected',
          'Verificação concluída — aguardando leitura de QR Code',
          'Nenhuma sessão registrada salva encontrada no servidor.',
        );
      }
    }

    persistHealthLogs();
    return getWhatsappConnectionHealth();
  } finally {
    isHealthCheckInFlight = false;
  }
}

function startWhatsappSelfHealWatchdog(): void {
  if (selfHealWatchdogInterval) return;
  selfHealWatchdogInterval = setInterval(() => {
    if (manualDisconnectFlag) return;
    void runWhatsappDirectHealthCheck({autoHeal: true, source: 'watchdog'}).then(() => {
      if (isWhatsappDirectConnected() && !lastKnownGoodBundle && hasSavedWhatsappAuthCreds()) {
        saveLastKnownGoodBundleSnapshot(undefined, {syncRedis: true});
      }
    });
  }, SELF_HEAL_WATCHDOG_INTERVAL_MS);
  if (typeof selfHealWatchdogInterval.unref === 'function') {
    selfHealWatchdogInterval.unref();
  }
}

startWhatsappSelfHealWatchdog();

/**
 * Ensures the WhatsApp direct connection is live before sending a message.
 * If the socket dropped or is reconnecting, triggers immediate self-healing from local creds
 * without overlapping concurrent reconnects and waits up to waitMs for connection === 'open'.
 */
export async function ensureWhatsappDirectConnected(waitMs = 15_000): Promise<boolean> {
  if (isWhatsappDirectConnected()) return true;
  if (manualDisconnectFlag || requiresQrPairing || conflictPaused || currentStatus === 'qr_ready') {
    return false;
  }
  if (reconnectPausedUntilMs > Date.now()) return false;

  // If status says 'connected' but underlying ws died, trigger immediate recovery
  if (currentStatus === 'connected' && (!activeSock || !isWhatsappDirectConnected())) {
    recoverWhatsappDirectAfterSocketError('pre-send-ws-dead');
  } else if (currentStatus !== 'connecting' && !isWhatsappDirectReconnecting()) {
    if (!hasSavedWhatsappAuthCreds() && loadLastKnownGoodBundle({allowEnvFallback: false})) {
      restoreAuthFilesFromLastKnownGoodBundle();
    }
    if (!hasSavedWhatsappAuthCreds()) {
      await restoreAuthFilesFromRedisIfMissing();
    }
    if (!hasSavedWhatsappAuthCreds()) {
      return false;
    }
    isReconnecting = true;
    void startWhatsappDirectConnection({
      forceFresh: false,
      requireExistingSession: true,
    }).finally(() => {
      if (!reconnectTimer && currentStatus !== 'connecting') {
        isReconnecting = false;
      }
    });
  }

  const deadline = Date.now() + Math.max(1000, waitMs);
  while (Date.now() < deadline) {
    if (isWhatsappDirectConnected()) return true;
    if (manualDisconnectFlag || requiresQrPairing || reconnectPausedUntilMs > Date.now()) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return isWhatsappDirectConnected();
}

function guardBaileysSocketAgainstDecodeCrash(sock: WASocket): void {
  const wsEmitter = sock.ws as unknown as {
    rawListeners?: (event: string) => Array<(...args: unknown[]) => unknown>;
    removeAllListeners?: (event: string) => unknown;
    on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  };
  if (!wsEmitter || typeof wsEmitter.on !== 'function') return;

  // Prevent unhandled EventEmitter 'error' crashes on the underlying socket and catch silent drops
  wsEmitter.on('error', (err: unknown) => {
    if (activeSock !== sock) return;
    const msg = err instanceof Error ? err.message : String(err || 'ws-error');
    logWa('warn', 'ws-error', `Erro no WebSocket subjacente do WhatsApp: ${msg}`);
    recordWhatsappHealthLog(
      'disconnected',
      'Erro no WebSocket do WhatsApp',
      `Detalhe do transporte: ${msg}`,
    );
    if (
      /unsupported state|unable to authenticate|aesDecryptGCM|noise|econnreset|etimedout|epipe|socket hang up|enotfound|econnrefused|closed|broken pipe/i.test(
        msg,
      )
    ) {
      recoverWhatsappDirectAfterSocketError(`ws-error:${msg}`, {force: true});
    }
  });

  // Catch silent WebSocket closes where Baileys fails to emit connection.update -> 'close'
  wsEmitter.on('close', (code?: unknown) => {
    if (activeSock !== sock || manualDisconnectFlag) return;
    const codeLabel = String(code ?? 'n/a');
    logWa('warn', 'ws-close', `WebSocket fechado (código=${codeLabel}) · status=${currentStatus}`);
    setTimeout(() => {
      if (activeSock === sock && currentStatus === 'connected' && !manualDisconnectFlag) {
        logWa(
          'error',
          'ws-silent-close',
          'Baileys permaneceu em status connected após fechamento do WebSocket. Forçando recuperação.',
        );
        recordWhatsappHealthLog(
          'disconnected',
          `Queda silenciosa do WebSocket (código ${codeLabel})`,
          'Socket fechou sem disparar connection.close. Reconectando sessão salva.',
        );
        recoverWhatsappDirectAfterSocketError(`ws-silent-close:${codeLabel}`, {
          force: true,
        });
      }
    }, 3_000).unref();
  });

  if (
    typeof wsEmitter.rawListeners !== 'function' ||
    typeof wsEmitter.removeAllListeners !== 'function'
  ) {
    return;
  }

  const wsOn = wsEmitter.on.bind(wsEmitter);
  const wsRawListeners = wsEmitter.rawListeners.bind(wsEmitter);
  const wsRemoveAllListeners = wsEmitter.removeAllListeners.bind(wsEmitter);

  const wrapAsyncWsEventListeners = (eventName: string, triggerRecoveryOnTransportErr: boolean) => {
    const existingListeners = wsRawListeners(eventName);
    if (!Array.isArray(existingListeners) || existingListeners.length === 0) {
      return false;
    }
    wsRemoveAllListeners(eventName);
    if (eventName === 'message') {
      wsOn('message', () => {
        if (activeSock !== sock) return;
        lastInboundFrameAtMs = Date.now();
        consecutivePingFailures = 0;
      });
    }
    for (const listener of existingListeners) {
      wsOn(eventName, (...args: unknown[]) => {
        try {
          const result = listener.apply(wsEmitter, args);
          if (result && typeof (result as Promise<unknown>).catch === 'function') {
            (result as Promise<unknown>).catch((asyncErr: unknown) => {
              if (activeSock !== sock) return;
              const msg = asyncErr instanceof Error ? asyncErr.message : String(asyncErr || '');
              if (isNonFatalBaileysProtocolError(asyncErr) || isSignalOrSenderKeyError(msg)) {
                logWa(
                  'warn',
                  'baileys-cb-nonfatal',
                  `Rejeição não-fatal ignorada em ws.${eventName}: ${msg || 'erro de protocolo'}`,
                );
                return;
              }
              if (triggerRecoveryOnTransportErr) {
                recoverWhatsappDirectAfterSocketError(msg);
              } else {
                logWa(
                  'warn',
                  'baileys-cb-error',
                  `Erro assíncrono capturado em ws.${eventName}: ${msg || 'erro interno'}`,
                );
              }
            });
          }
        } catch (syncErr: unknown) {
          if (activeSock !== sock) return;
          const msg = syncErr instanceof Error ? syncErr.message : String(syncErr || '');
          if (isNonFatalBaileysProtocolError(syncErr) || isSignalOrSenderKeyError(msg)) {
            logWa(
              'warn',
              'baileys-cb-nonfatal',
              `Exceção não-fatal ignorada em ws.${eventName}: ${msg || 'erro de protocolo'}`,
            );
            return;
          }
          if (triggerRecoveryOnTransportErr) {
            recoverWhatsappDirectAfterSocketError(msg);
          } else {
            logWa(
              'warn',
              'baileys-cb-error',
              `Exceção síncrona capturada em ws.${eventName}: ${msg || 'erro interno'}`,
            );
          }
        }
      });
    }
    return true;
  };

  const wrappedMessage = wrapAsyncWsEventListeners('message', true);
  if (!wrappedMessage) {
    wsEmitter.on('message', () => {
      if (activeSock !== sock) return;
      lastInboundFrameAtMs = Date.now();
      consecutivePingFailures = 0;
    });
  }
  // Guard Baileys internal async CB:* listeners (e.g. CB:success -> uploadPreKeysToServerIfRequired / sendPassiveIq)
  // so 400 bad-request or race rejections never surface as process unhandledRejection crashes.
  for (const cbEvent of [
    'CB:success',
    'CB:iq,type:set,pair-device',
    'CB:iq,,pair-success',
    'CB:notification',
    'CB:message',
    'CB:receipt',
    'CB:call',
  ]) {
    wrapAsyncWsEventListeners(cbEvent, false);
  }
}

// Signal double-ratchet session/sender-key files advance on every message and go stale in static backups
// (causing libsignal "Error: Bad MAC" right after a Render restart). Omitting them lets WhatsApp cleanly
// negotiate fresh prekey sessions automatically while preserving creds.json + pre-keys + app-state keys.
function isEphemeralSignalRatchetFile(filename: string): boolean {
  return (
    filename.startsWith('session-') ||
    filename.startsWith('sender-key-') ||
    filename.startsWith('sender-key-memory-')
  );
}

let libsignalFilterInstalled = false;
const badMacHitTracker = new Map<string, {count: number; lastAt: number}>();

function pruneCorruptedSessionFileByAddress(addressId: string): void {
  const cleanDigits = addressId.replace(/[^0-9]/g, '');
  if (cleanDigits.length < 7) return;
  try {
    if (!fs.existsSync(AUTH_DIR)) return;
    const entries = fs.readdirSync(AUTH_DIR);
    for (const name of entries) {
      if (name.startsWith('session-') && name.includes(cleanDigits)) {
        const target = path.resolve(AUTH_DIR, name);
        if (target.startsWith(AUTH_DIR + path.sep)) {
          fs.rmSync(target, {force: true});
        }
      }
    }
  } catch {
    // Non-fatal cleanup
  }
}

function installLibsignalNoiseFilterAndSelfHealer(): void {
  if (libsignalFilterInstalled) return;
  libsignalFilterInstalled = true;

  const origError = console.error.bind(console);
  const origInfo = console.info.bind(console);
  const origLog = console.log.bind(console);
  const origWarn = console.warn.bind(console);

  const isLibsignalSessionChatter = (args: unknown[]): boolean => {
    const first = typeof args[0] === 'string' ? args[0] : '';
    if (!first) return false;
    return (
      first.startsWith('Closing session:') ||
      first.startsWith('Closing open session in favor of incoming prekey bundle') ||
      first.startsWith('Removing old closed session:') ||
      first.startsWith('Migrating session to:') ||
      first.startsWith('Decrypted message with closed session') ||
      first.startsWith('Failed to decrypt message with any known session') ||
      first.startsWith('Session error:')
    );
  };

  console.error = (...args: unknown[]) => {
    const first = typeof args[0] === 'string' ? args[0] : '';
    if (first.startsWith('Session error:') || first.startsWith('Failed to decrypt message with any known session')) {
      const combined = args.map((a) => (typeof a === 'string' ? a : String(a || ''))).join(' ');
      if (/Bad MAC|Invalid PreKey|No matching sessions/i.test(combined)) {
        const addrMatch = combined.match(/\b(\d{8,20})\.\d+\b/);
        if (addrMatch?.[1]) {
          const addr = addrMatch[1];
          const now = Date.now();
          const prev = badMacHitTracker.get(addr);
          const nextCount = prev && now - prev.lastAt < 120_000 ? prev.count + 1 : 1;
          badMacHitTracker.set(addr, {count: nextCount, lastAt: now});
          if (nextCount >= 2) {
            pruneCorruptedSessionFileByAddress(addr);
            badMacHitTracker.delete(addr);
          }
        }
        return;
      }
    }
    origError(...args);
  };

  console.info = (...args: unknown[]) => {
    if (isLibsignalSessionChatter(args)) return;
    origInfo(...args);
  };

  console.log = (...args: unknown[]) => {
    if (isLibsignalSessionChatter(args)) return;
    origLog(...args);
  };

  console.warn = (...args: unknown[]) => {
    if (isLibsignalSessionChatter(args)) return;
    origWarn(...args);
  };
}

installLibsignalNoiseFilterAndSelfHealer();

function getAuthFilePriority(filename: string): number {
  if (filename === 'creds.json') return 0;
  if (filename.startsWith('pre-key-')) return 1;
  if (filename.startsWith('app-state-sync-key-')) return 2;
  if (filename.startsWith('lid-mapping-')) return 3;
  if (filename.startsWith('app-state-sync-version-')) return 4;
  return 5;
}

export function exportWhatsappDirectSessionBundle(
  meta?: WhatsappSessionBundleMeta,
): {
  ok: boolean;
  bundle: string | null;
  filesCount: number;
  revision: number;
  error?: string;
} {
  if (!hasSavedWhatsappAuthCreds()) {
    return {
      ok: false,
      bundle: null,
      filesCount: 0,
      revision: sessionRevision,
      error: 'Nenhuma sessão local do WhatsApp disponível para backup.',
    };
  }

  try {
    const cleanMeta: WhatsappSessionBundleMeta | undefined =
      meta && (meta.groupJid || meta.groupName)
        ? {
            groupJid: String(meta.groupJid || '').trim().slice(0, 120) || undefined,
            groupName: String(meta.groupName || '').trim().slice(0, 120) || undefined,
          }
        : undefined;

    const entries = fs
      .readdirSync(AUTH_DIR, {withFileTypes: true})
      .filter(
        (entry) =>
          entry.isFile() &&
          SAFE_AUTH_FILENAME_RE.test(entry.name) &&
          !isEphemeralSignalRatchetFile(entry.name),
      )
      .map((entry) => {
        const resolved = path.resolve(AUTH_DIR, entry.name);
        const stat = fs.statSync(resolved);
        return {
          name: entry.name,
          resolved,
          priority: getAuthFilePriority(entry.name),
          mtimeMs: stat.mtimeMs,
          size: stat.size,
        };
      })
      .filter((item) => item.resolved.startsWith(AUTH_DIR + path.sep))
      .sort((a, b) => a.priority - b.priority || b.mtimeMs - a.mtimeMs);

    const files: Record<string, string> = {};
    let totalBytes = 0;

    for (const item of entries) {
      if (item.name !== 'creds.json' && totalBytes + item.size > MAX_BACKUP_RAW_BYTES) {
        continue;
      }
      const content = fs.readFileSync(item.resolved, 'utf8');
      files[item.name] = content;
      totalBytes += Buffer.byteLength(content, 'utf8');
    }

    if (!files['creds.json']) {
      return {
        ok: false,
        bundle: null,
        filesCount: 0,
        revision: sessionRevision,
        error: 'Arquivo creds.json ausente na sessão do WhatsApp.',
      };
    }

    const payloadObj = cleanMeta ? {v: 1, files, meta: cleanMeta} : {v: 1, files};
    const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(payloadObj), 'utf8'), {
      level: 9,
    });
    // Always export in portable WAZ1 format so sessions synced to Firestore work across
    // both AI Studio and Render regardless of environment-specific WHATSAPP_SESSION_SECRET values.
    let bundle = `WAZ1:${compressed.toString('base64')}`;

    if (bundle.length > MAX_BACKUP_BUNDLE_CHARS) {
      // Fallback: pack only creds.json + pre-keys + app-state-sync-key + lid-mapping to stay strictly under 1MB cap
      const essentialFiles: Record<string, string> = {'creds.json': files['creds.json']};
      for (const [name, content] of Object.entries(files)) {
        if (
          name !== 'creds.json' &&
          (name.startsWith('pre-key-') ||
            name.startsWith('app-state-sync-key-') ||
            name.startsWith('lid-mapping-'))
        ) {
          essentialFiles[name] = content;
        }
      }
      const compactPayload = cleanMeta
        ? {v: 1, files: essentialFiles, meta: cleanMeta}
        : {v: 1, files: essentialFiles};
      const compactCompressed = zlib.gzipSync(
        Buffer.from(JSON.stringify(compactPayload), 'utf8'),
        {level: 9},
      );
      bundle = `WAZ1:${compactCompressed.toString('base64')}`;
    }

    return {
      ok: true,
      bundle,
      filesCount: Object.keys(files).length,
      revision: Math.max(1, sessionRevision),
    };
  } catch (err) {
    return {
      ok: false,
      bundle: null,
      filesCount: 0,
      revision: sessionRevision,
      error:
        err instanceof Error
          ? `Falha ao gerar backup da sessão: ${err.message}`
          : 'Falha ao gerar backup da sessão.',
    };
  }
}

export async function importWhatsappDirectSessionBundle(
  bundle: string,
  options?: {force?: boolean},
): Promise<{
  ok: boolean;
  status: WhatsappDirectPublicStatus;
  alreadyActive?: boolean;
  incompatibleBundle?: boolean;
  expired401?: boolean;
  noSession?: boolean;
  restoredMeta?: WhatsappSessionBundleMeta;
  error?: string;
}> {
  if (isWhatsappDirectConnected()) {
    return {
      ok: true,
      alreadyActive: true,
      status: getWhatsappDirectStatus(),
    };
  }
  if (conflictPaused && isWhatsappAutoConnectBlockedInDevPreview()) {
    return {
      ok: true,
      alreadyActive: true,
      status: getWhatsappDirectStatus(),
    };
  }
  if (currentStatus === 'connecting' && hasSavedWhatsappAuthCreds()) {
    // Wait up to 6s if an active connection handshake is already in flight before overwriting AUTH_DIR
    const waitDeadline = Date.now() + 6_000;
    while (currentStatus === 'connecting' && Date.now() < waitDeadline) {
      if (isWhatsappDirectConnected()) {
        return {
          ok: true,
          alreadyActive: true,
          status: getWhatsappDirectStatus(),
        };
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    if (!options?.force && (isWhatsappDirectConnected() || currentStatus === 'connecting')) {
      return {
        ok: true,
        alreadyActive: true,
        status: getWhatsappDirectStatus(),
      };
    }
  }

  const trimmed = String(bundle || '').trim();
  if (!trimmed || trimmed.length < 20 || trimmed.length > 900_000) {
    return {
      ok: false,
      status: getWhatsappDirectStatus(),
      error: 'Backup de sessão do WhatsApp inválido ou fora do tamanho permitido.',
    };
  }

  let gzBuffer: Buffer;
  try {
    if (trimmed.startsWith('WAE1:')) {
      const decrypted = decryptWae1BundlePayload(trimmed.slice(5));
      if (!decrypted) {
        if (hasSavedWhatsappAuthCreds() || restoreAuthFilesFromLastKnownGoodBundle()) {
          const status = await startWhatsappDirectConnection({forceFresh: false});
          return {
            ok: true,
            status,
          };
        }
        clearLastKnownGoodBundleSnapshot();
        await purgeAllWhatsappSessionKeysFromRedis();
        const status = await startWhatsappDirectConnection({forceFresh: true});
        return {
          ok: false,
          incompatibleBundle: true,
          status,
          error:
            'A sessão antiga na nuvem foi criptografada com uma chave anterior incompatível e foi limpa automaticamente. Escaneie o novo QR Code gerado ao lado para sincronizar no formato universal.',
        };
      }
      gzBuffer = decrypted;
    } else if (trimmed.startsWith('WAZ1:')) {
      gzBuffer = Buffer.from(trimmed.slice(5), 'base64');
    } else {
      return {
        ok: false,
        incompatibleBundle: true,
        status: getWhatsappDirectStatus(),
        error: 'Formato de backup da sessão do WhatsApp não reconhecido.',
      };
    }

    const decompressed = zlib.gunzipSync(gzBuffer, {maxOutputLength: 4 * 1024 * 1024});
    const parsed = JSON.parse(decompressed.toString('utf8')) as {
      v?: number;
      files?: Record<string, unknown>;
      meta?: {groupJid?: unknown; groupName?: unknown};
    };
    if (!parsed || typeof parsed !== 'object' || !parsed.files || typeof parsed.files !== 'object') {
      throw new Error('Estrutura do backup inválida.');
    }
    if (typeof parsed.files['creds.json'] !== 'string' || !parsed.files['creds.json'].trim()) {
      throw new Error('Credenciais creds.json ausentes no backup.');
    }

    // Validate JSON syntax & registered session status before touching disk
    if (!isRegisteredCredsPayload(parsed.files['creds.json'])) {
      throw new Error('O backup contém credenciais ainda não pareadas (registered=false).');
    }

    const restoredMeta: WhatsappSessionBundleMeta | undefined =
      parsed.meta && typeof parsed.meta === 'object'
        ? {
            groupJid:
              typeof parsed.meta.groupJid === 'string'
                ? parsed.meta.groupJid.trim().slice(0, 120) || undefined
                : undefined,
            groupName:
              typeof parsed.meta.groupName === 'string'
                ? parsed.meta.groupName.trim().slice(0, 120) || undefined
                : undefined,
          }
        : undefined;

    closeSocketSilently();
    clearAuthDir();
    ensureAuthDir();

    for (const [name, content] of Object.entries(parsed.files)) {
      if (!SAFE_AUTH_FILENAME_RE.test(name) || typeof content !== 'string') continue;
      // Never write stale Signal ratchet sessions/sender-keys from an older static backup — avoids Bad MAC on restart!
      if (isEphemeralSignalRatchetFile(name)) continue;
      const targetPath = path.resolve(AUTH_DIR, name);
      if (!targetPath.startsWith(AUTH_DIR + path.sep)) continue;
      fs.writeFileSync(targetPath, content, {encoding: 'utf8', mode: 0o600});
    }

    manualDisconnectFlag = false;
    requiresQrPairing = false;
    consecutiveReconnectFailures = 0;
    lastDisconnectStatusCode = null;
    groupMetadataCache.clear();
    // Do NOT re-upload to Redis before WhatsApp confirms connection === 'open' (avoids persisting dead 401 sessions)
    const status = await startWhatsappDirectConnection({
      forceFresh: false,
      requireExistingSession: true,
    });

    const failedWith401 =
      Boolean(status.requiresQrPairing) ||
      lastDisconnectStatusCode === DisconnectReason.loggedOut ||
      lastDisconnectStatusCode === 401 ||
      /\b401\b|loggedOut|expirada no WhatsApp/i.test(String(status.lastError || ''));

    if (failedWith401) {
      clearAuthDir();
      clearLastKnownGoodBundleSnapshot();
      await purgeAllWhatsappSessionKeysFromRedis();
      return {
        ok: false,
        expired401: true,
        status: getWhatsappDirectStatus(),
        error: 'Sessão expirada no WhatsApp (401). Gere um novo QR Code para reconectar.',
      };
    }

    if (!status.connected && status.status !== 'connecting') {
      return {
        ok: false,
        status,
        error:
          status.lastError ||
          'Não foi possível reconectar com a sessão salva. Gere um novo QR Code para reconectar.',
      };
    }

    return {ok: true, status, restoredMeta};
  } catch (err) {
    return {
      ok: false,
      incompatibleBundle: true,
      status: getWhatsappDirectStatus(),
      error:
        err instanceof Error
          ? `Não foi possível restaurar a sessão salva: ${err.message}`
          : 'Não foi possível restaurar a sessão salva do WhatsApp.',
    };
  }
}

export async function restoreWhatsappDirectSessionFromRedis(options?: {
  force?: boolean;
}): Promise<{
  ok: boolean;
  status: WhatsappDirectPublicStatus;
  alreadyActive?: boolean;
  incompatibleBundle?: boolean;
  expired401?: boolean;
  noSession?: boolean;
  restoredMeta?: WhatsappSessionBundleMeta;
  error?: string;
}> {
  if (isWhatsappDirectConnected()) {
    return {
      ok: true,
      alreadyActive: true,
      status: getWhatsappDirectStatus(),
    };
  }
  const redisBundle = await loadWhatsappSessionFromRedis();
  if (!redisBundle) {
    return {
      ok: false,
      noSession: true,
      status: getWhatsappDirectStatus(),
      error: 'Nenhuma sessão válida encontrada no Redis. Gere um novo QR Code para reconectar.',
    };
  }
  return importWhatsappDirectSessionBundle(redisBundle, options);
}

export async function startWhatsappDirectConnection(options?: {
  pairingPhone?: string;
  forceFresh?: boolean;
  requireExistingSession?: boolean;
  forceRefreshVersion?: boolean;
  useAlternateBrowser?: boolean;
}): Promise<WhatsappDirectPublicStatus> {
  const pairingDigits = options?.pairingPhone
    ? options.pairingPhone.replace(/\D/g, '')
    : '';

  if (isWhatsappDirectConnected() && !options?.forceFresh) {
    return getWhatsappDirectStatus();
  }

  // Strict mutex: never open a second socket while another handshake is already in flight
  if (
    !options?.forceFresh &&
    (isStartingSocket || (currentStatus === 'connecting' && Boolean(activeSock)))
  ) {
    return getWhatsappDirectStatus();
  }

  // Manual connect/reconnect (requireExistingSession is falsy) or forceFresh explicitly clears conflict-440 pause
  if (options?.forceFresh || !options?.requireExistingSession) {
    requiresQrPairing = false;
    reconnectPausedUntilMs = 0;
    conflictPaused = false;
    consecutiveConflict440Count = 0;
    lastConflict440AtMs = 0;
  } else if (conflictPaused) {
    isReconnecting = false;
    isStartingSocket = false;
    connectingSinceMs = 0;
    return getWhatsappDirectStatus();
  }

  if (!options?.forceFresh && !hasSavedWhatsappAuthCreds() && !requiresQrPairing) {
    if (loadLastKnownGoodBundle({allowEnvFallback: false})) {
      restoreAuthFilesFromLastKnownGoodBundle();
    }
    if (!hasSavedWhatsappAuthCreds()) {
      await restoreAuthFilesFromRedisIfMissing();
    }
  }

  // If called by Watchdog / auto-heal (requireExistingSession), abort immediately when no valid registered session exists!
  if (options?.requireExistingSession && (!hasSavedWhatsappAuthCreds() || requiresQrPairing)) {
    isReconnecting = false;
    isStartingSocket = false;
    isFreshQrPairingInFlight = false;
    connectingSinceMs = 0;
    if (currentStatus === 'connecting') {
      closeSocketSilently();
      currentStatus = 'disconnected';
      notifyStatusChange();
    }
    return getWhatsappDirectStatus();
  }

  manualDisconnectFlag = false;
  lastDisconnectStatusCode = null;
  const myGeneration = ++socketGeneration;
  isStartingSocket = true;
  lastError = null;
  currentPairingCode = null;
  qrGenerationCount = 0;

  const isFreshAttempt = Boolean(options?.forceFresh) || !hasSavedWhatsappAuthCreds();
  isFreshQrPairingInFlight = isFreshAttempt;

  if (isFreshAttempt) {
    requiresQrPairing = false;
    consecutiveReconnectFailures = 0;
    closeSocketSilently();
    clearAuthDir();
    groupMetadataCache.clear();
    msgRetryCounterCache.flushAll();
    userDevicesCache.flushAll();
  } else {
    closeSocketSilently();
  }

  currentStatus = 'connecting';
  connectingSinceMs = Date.now();
  currentQrDataUrl = null;
  notifyStatusChange();

  try {
    ensureAuthDir();
    const {state: authState, saveCreds} = await useMultiFileAuthState(AUTH_DIR);
    const version = await resolveLatestWhatsappWebVersion(
      Boolean(options?.forceRefreshVersion || options?.forceFresh),
    );

    if (myGeneration !== socketGeneration || manualDisconnectFlag) {
      isStartingSocket = false;
      return getWhatsappDirectStatus();
    }

    const sock = makeWASocket({
      version,
      auth: {
        creds: authState.creds,
        keys: makeCacheableSignalKeyStore(authState.keys, SILENT_LOGGER),
      },
      logger: SILENT_LOGGER,
      browser: options?.useAlternateBrowser
        ? Browsers.macOS('Chrome')
        : Browsers.ubuntu('Chrome'),
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 25_000,
      defaultQueryTimeoutMs: 20_000,
      keepAliveIntervalMs: 25_000,
      msgRetryCounterCache,
      userDevicesCache,
      shouldIgnoreJid: (jid) => isJidBroadcast(jid),
      cachedGroupMetadata: async (jid) => getCachedGroupMetadata(jid),
      getMessage: async (key) => getStoredSentMessage(key),
    });

    activeSock = sock;
    guardBaileysSocketAgainstDecodeCrash(sock);

    // Watchdog: never let the UI stay stuck on "Conectando aos servidores do WhatsApp..." forever
    clearConnectingWatchdog();
    connectingWatchdogTimer = setTimeout(() => {
      connectingWatchdogTimer = null;
      if (activeSock === sock && currentStatus === 'connecting') {
        logWa(
          'warn',
          'connecting-timeout',
          `Handshake inicial excedeu ${Math.round(CONNECTING_WATCHDOG_MS / 1000)}s (falhas=${consecutiveReconnectFailures + 1}, freshQr=${isFreshAttempt}).`,
        );
        closeSocketSilently();
        // If this was a fresh QR pairing attempt (no registered session), do NOT enter recovery loop!
        if (isFreshAttempt || !hasRecoverableWhatsappSession()) {
          isReconnecting = false;
          isFreshQrPairingInFlight = false;
          connectingSinceMs = 0;
          if (!hasSavedWhatsappAuthCreds()) {
            clearAuthDir();
          }
          currentStatus = 'disconnected';
          currentQrDataUrl = null;
          currentPairingCode = null;
          lastError =
            'Tempo esgotado ao gerar o QR Code no servidor do WhatsApp. Clique em "Gerar QR Code Agora" para tentar novamente.';
          recordWhatsappHealthLog(
            'disconnected',
            'Tempo esgotado ao gerar QR Code (timeout 35s)',
            'Nenhuma sessão salva para auto-recuperar. Aguardando novo clique em Gerar QR Code.',
          );
          notifyStatusChange();
          return;
        }
        if (!firstUnhealthyAtMs) {
          firstUnhealthyAtMs = Date.now();
        }
        consecutiveRecoveryFailures += 1;
        if (maybeEscalateFatalRecovery('connecting-watchdog-timeout')) {
          return;
        }
        if (
          !manualDisconnectFlag &&
          !requiresQrPairing &&
          hasRecoverableWhatsappSession() &&
          consecutiveReconnectFailures < MAX_AUTO_RECONNECT_ATTEMPTS
        ) {
          consecutiveReconnectFailures += 1;
          if (!hasSavedWhatsappAuthCreds()) {
            restoreAuthFilesFromLastKnownGoodBundle();
          }
          isReconnecting = true;
          currentStatus = 'connecting';
          connectingSinceMs = Date.now();
          recordWhatsappHealthLog(
            'reconnecting',
            `Timeout no handshake (35s) — nova tentativa #${consecutiveReconnectFailures}/${MAX_AUTO_RECONNECT_ATTEMPTS}`,
            'Sessão salva preservada. Reconectando após backoff.',
          );
          notifyStatusChange();
          const retryDelayMs = getReconnectBackoffMs(consecutiveReconnectFailures);
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (!manualDisconnectFlag && !hasTriggeredFatalExit && hasRecoverableWhatsappSession()) {
              void startWhatsappDirectConnection({
                forceFresh: false,
                requireExistingSession: true,
              }).finally(() => {
                if (!reconnectTimer && currentStatus !== 'connecting') {
                  isReconnecting = false;
                }
              });
            } else {
              isReconnecting = false;
            }
          }, retryDelayMs);
          return;
        }
        isReconnecting = false;
        connectingSinceMs = 0;
        currentStatus = 'disconnected';
        currentQrDataUrl = null;
        currentPairingCode = null;
        lastError =
          'Tempo esgotado ao conectar aos servidores do WhatsApp. Clique em "Reconectar" para tentar novamente.';
        notifyStatusChange();
      }
    }, CONNECTING_WATCHDOG_MS);

    sock.ev.on('creds.update', async () => {
      try {
        await saveCreds();
        // Immediately persist any registered credential/key rotation to local snapshot AND Upstash Redis
        if (hasSavedWhatsappAuthCreds()) {
          requiresQrPairing = false;
          bumpSessionRevisionDebounced(false);
        }
      } catch (saveErr) {
        logWa(
          'warn',
          'creds-save-failed',
          `Falha ao salvar creds.update: ${saveErr instanceof Error ? saveErr.message : String(saveErr)}`,
        );
      }
    });

    sock.ev.on('groups.update', (updates) => {
      for (const update of updates) {
        if (!update.id) continue;
        const existing = groupMetadataCache.get(update.id);
        if (existing) {
          setGroupMetadataCache(update.id, {...existing.data, ...update} as GroupMetadata);
        }
      }
    });

    sock.ev.on('group-participants.update', ({id}) => {
      if (id) {
        groupMetadataCache.delete(id);
      }
    });

    sock.ev.on('chats.upsert', (chats) => {
      if (activeSock !== sock || !Array.isArray(chats)) return;
      for (const chat of chats) {
        const jid = String(chat?.id || '').trim();
        if (jid.endsWith('@newsletter')) {
          recordDiscoveredChannel({
            id: jid,
            name: String(chat?.name || jid),
          });
        }
      }
    });

    sock.ev.on('messaging-history.set', ({chats}) => {
      if (activeSock !== sock || !Array.isArray(chats)) return;
      for (const chat of chats) {
        const jid = String(chat?.id || '').trim();
        if (jid.endsWith('@newsletter')) {
          recordDiscoveredChannel({
            id: jid,
            name: String(chat?.name || jid),
          });
        }
      }
    });

    sock.ev.on('messages.upsert', ({messages, type}) => {
      if (activeSock !== sock) return;
      if (type !== 'notify' && type !== 'append') return;

      for (const webMsg of messages) {
        try {
          const rawRemoteJid = String(webMsg.key?.remoteJid || '').trim();
          const remoteJidAlt = String(
            (webMsg.key as {remoteJidAlt?: string} | undefined)?.remoteJidAlt || '',
          ).trim();
          const messageId = String(webMsg.key?.id || '').trim();
          if ((!rawRemoteJid && !remoteJidAlt) || !messageId) continue;

          const effectiveRemoteJid =
            rawRemoteJid.endsWith('@g.us') || rawRemoteJid.endsWith('@newsletter')
              ? rawRemoteJid
              : remoteJidAlt.endsWith('@g.us') || remoteJidAlt.endsWith('@newsletter')
                ? remoteJidAlt
                : rawRemoteJid;

          const isGroupMsg = effectiveRemoteJid.endsWith('@g.us');
          const isChannelMsg = effectiveRemoteJid.endsWith('@newsletter');
          if (!isGroupMsg && !isChannelMsg) continue;

          if (isChannelMsg) {
            recordDiscoveredChannel({id: effectiveRemoteJid});
          }

          const rawTs = Number(webMsg.messageTimestamp || 0);
          const timestampMs = rawTs > 0 ? (rawTs > 1e12 ? rawTs : rawTs * 1000) : Date.now();
          const staleAgeSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
          const isFromMe = Boolean(webMsg.key?.fromMe);

          // Avoid log storms from old history-sync dumps during reconnect ('append' older than 5 min)
          if (type === 'append' && staleAgeSec > 5 * 60) {
            continue;
          }

          const unwrapped = unwrapIncomingMessageContent(webMsg.message);
          const text = extractTextFromIncomingMessage(unwrapped);

          const capturedMessageId = messageId;
          const capturedWebMsg = webMsg;
          const capturedUnwrapped = unwrapped;
          const hasImage = Boolean(
            capturedUnwrapped?.imageMessage ||
              (capturedUnwrapped?.extendedTextMessage?.jpegThumbnail &&
                Buffer.from(capturedUnwrapped.extendedTextMessage.jpegThumbnail as Uint8Array)
                  .length >= 300),
          );
          const downloadImage = async (): Promise<IncomingWhatsappMediaBuffer | null> => {
            if (!hasImage) return null;
            return downloadIncomingWhatsappImage(
              capturedWebMsg,
              capturedUnwrapped,
              sock,
              capturedMessageId,
              isChannelMsg
                ? 'Timeout ao baixar imagem da mensagem do canal.'
                : 'Timeout ao baixar imagem da mensagem do grupo.',
            );
          };

          if (isGroupMsg) {
            const listener = onIncomingGroupMessageCallback;
            if (!listener) continue;
            const payload: IncomingWhatsappGroupMessage = {
              messageId,
              groupJid: effectiveRemoteJid,
              ...(remoteJidAlt && remoteJidAlt !== effectiveRemoteJid ? {remoteJidAlt} : {}),
              senderJid: webMsg.key?.participant || undefined,
              fromMe: isFromMe,
              upsertType: type,
              staleAgeSec,
              text,
              timestampMs,
              hasImage,
              downloadImage,
            };
            void Promise.resolve(listener(payload)).catch((err) => {
              console.error(
                `[${formatBrasiliaTimestamp()}] [Mirror] Erro não tratado no listener de grupo (${effectiveRemoteJid}, msg=${messageId}):`,
                err instanceof Error ? err.message : String(err),
              );
            });
          } else if (isChannelMsg) {
            const channelListener = onIncomingChannelMessageCallback;
            if (!channelListener) continue;
            const emitChannelMessage = async () => {
              let knownChannel = discoveredChannelsMap.get(effectiveRemoteJid);
              if (!knownChannel || !knownChannel.name || knownChannel.name === effectiveRemoteJid) {
                try {
                  const meta = await withTimeout(
                    sock.newsletterMetadata('jid', effectiveRemoteJid),
                    3_500,
                    'Channel metadata timeout',
                  );
                  const normalized = normalizeNewsletterMetadata(meta, effectiveRemoteJid);
                  if (normalized) knownChannel = normalized;
                } catch {
                  // Keep fallback
                }
              }
              const payload: IncomingWhatsappChannelMessage = {
                messageId,
                channelJid: effectiveRemoteJid,
                ...(remoteJidAlt && remoteJidAlt !== effectiveRemoteJid ? {remoteJidAlt} : {}),
                channelName: knownChannel?.name,
                fromMe: isFromMe,
                upsertType: type,
                staleAgeSec,
                text,
                timestampMs,
                hasImage,
                downloadImage,
              };
              await Promise.resolve(channelListener(payload));
            };
            void emitChannelMessage().catch((err) => {
              console.error(
                `[${formatBrasiliaTimestamp()}] [Mirror] Erro não tratado no listener de canal @newsletter (${effectiveRemoteJid}, msg=${messageId}):`,
                err instanceof Error ? err.message : String(err),
              );
            });
          }
        } catch (err) {
          console.warn(
            `[${formatBrasiliaTimestamp()}] [Mirror] Erro ao decodificar mensagem recebida em messages.upsert:`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    });

    let resolveInitialWait: (() => void) | null = null;
    const initialReadyPromise = new Promise<void>((resolve) => {
      resolveInitialWait = resolve;
      setTimeout(resolve, 11_000);
    });
    const signalReady = () => {
      if (resolveInitialWait) {
        const fn = resolveInitialWait;
        resolveInitialWait = null;
        fn();
      }
    };

    sock.ev.on('connection.update', async (update) => {
      if (activeSock !== sock) return;
      const {connection, lastDisconnect, qr} = update;

      if (qr && !pairingDigits) {
        clearConnectingWatchdog();
        isReconnecting = false;
        isFreshQrPairingInFlight = false;
        connectingSinceMs = 0;
        consecutiveReconnectFailures = 0;
        qrGenerationCount += 1;
        if (qrGenerationCount > 4) {
          closeSocketSilently();
          if (!hasSavedWhatsappAuthCreds()) {
            clearAuthDir();
          }
          currentStatus = 'disconnected';
          currentQrDataUrl = null;
          lastError = 'QR Code expirou sem leitura. Clique em "Gerar QR Code" novamente.';
          notifyStatusChange();
          signalReady();
          return;
        }
        try {
          currentQrDataUrl = await QRCode.toDataURL(qr, {
            width: 300,
            margin: 2,
            color: {dark: '#09090B', light: '#FFFFFF'},
          });
          currentStatus = 'qr_ready';
          lastError = null;
          notifyStatusChange();
          signalReady();
        } catch {
          lastError = 'Erro ao renderizar imagem do QR Code.';
          notifyStatusChange();
        }
      }

      if (connection === 'open') {
        clearConnectingWatchdog();
        clearStabilityResetTimer();
        const openNowMs = Date.now();
        connectionOpenedAtMs = openNowMs;
        isReconnecting = false;
        isFreshQrPairingInFlight = false;
        requiresQrPairing = false;
        lastDisconnectStatusCode = null;
        reconnectPausedUntilMs = 0;
        consecutiveSendFailures = 0;
        connectingSinceMs = 0;
        lastInboundFrameAtMs = openNowMs;
        lastActivePingOkAtMs = openNowMs;
        consecutivePingFailures = 0;
        void acquireWhatsappInstanceLock(0).catch(() => {});
        startRedisLockRenewal();
        // Only reset reconnect/conflict failure counters once the socket stays stably open for 90s
        // (prevents infinite 440 connectionReplaced ping-pong loops where open briefly fires every 30s).
        stabilityResetTimer = setTimeout(() => {
          stabilityResetTimer = null;
          if (activeSock === sock && currentStatus === 'connected') {
            consecutiveReconnectFailures = 0;
            consecutiveRecoveryFailures = 0;
            consecutiveConflict440Count = 0;
            lastConflict440AtMs = 0;
            firstUnhealthyAtMs = 0;
          }
        }, MIN_STABLE_OPEN_DURATION_MS);
        if (typeof stabilityResetTimer.unref === 'function') {
          stabilityResetTimer.unref();
        }
        currentStatus = 'connected';
        currentQrDataUrl = null;
        currentPairingCode = null;
        lastError = null;
        qrGenerationCount = 0;
        connectedPhone = extractPhoneFromJid(sock.user?.id);
        connectedName = sock.user?.name || 'WhatsApp Conectado';
        const nowIso = new Date().toISOString();
        connectedAt = nowIso;
        lastSuccessfulConnectionAt = nowIso;
        lastHealthCheckAt = nowIso;
        lastHealthyConfirmAt = nowIso;
        consecutiveHealthyChecks += 1;
        logWa(
          'info',
          'connected',
          `Sessão conectada e pronta (${connectedName}${connectedPhone ? ` · ${connectedPhone}` : ''}).`,
        );
        recordWhatsappHealthLog(
          'connected',
          'Última conexão bem-sucedida estabelecida',
          connectedPhone
            ? `Sessão sincronizada e pronta (${connectedName} · ${connectedPhone})`
            : `Sessão sincronizada e pronta (${connectedName})`,
        );
        try {
          await saveCreds();
        } catch {
          // Non-fatal
        }
        bumpSessionRevisionDebounced(true);
        signalReady();
        // Reuse disk-cached groups on reconnect to save bandwidth; only fetch live if cache is empty/stale
        const isGroupCacheFresh =
          cachedGroups.length > 0 && Date.now() - cachedGroupsUpdatedAtMs < GROUPS_DISK_CACHE_TTL_MS;
        if (isGroupCacheFresh) {
          logWa(
            'info',
            'groups-cache-hit',
            `Reutilizando ${cachedGroups.length} grupo(s) do cache local em disco na reconexão (economizando banda).`,
          );
          notifyStatusChange();
        } else {
          void listWhatsappDirectGroups({forceRefresh: false}).catch(() => {});
        }
      }

      if (connection === 'close') {
        clearConnectingWatchdog();
        clearStabilityResetTimer();
        connectingSinceMs = 0;
        isFreshQrPairingInFlight = false;
        const errObj = lastDisconnect?.error as
          | {output?: {statusCode?: number}; message?: string}
          | undefined;
        const statusCode = errObj?.output?.statusCode;
        const errMessage = errObj?.message || '';
        const wasConnected = currentStatus === 'connected';
        const openDurationMs =
          wasConnected && connectionOpenedAtMs > 0 ? Date.now() - connectionOpenedAtMs : 0;
        connectionOpenedAtMs = 0;
        const reasonDescription = describeWhatsappDisconnectReason(statusCode, errMessage);

        // Cleanly detach ALL listeners (ev + ws) from the closing socket before clearing activeSock
        detachAllSocketListeners(sock);
        activeSock = null;

        const isConflict440Close =
          statusCode === DisconnectReason.connectionReplaced ||
          statusCode === 440 ||
          /conflict/i.test(errMessage);
        logWa(
          isConflict440Close ? 'info' : 'warn',
          'disconnected',
          `Evento connection.close recebido (código=${statusCode ?? 'desconhecido'}, conectadoAntes=${wasConnected}, motivo="${reasonDescription}").`,
        );

        if (manualDisconnectFlag) {
          isReconnecting = false;
          consecutiveReconnectFailures = 0;
          currentStatus = 'disconnected';
          currentQrDataUrl = null;
          currentPairingCode = null;
          connectedPhone = null;
          connectedName = null;
          connectedAt = null;
          clearGroupsCacheOnDisk();
          groupMetadataCache.clear();
          notifyStatusChange();
          signalReady();
          return;
        }

        // Definitive logout ONLY on explicit 401 / DisconnectReason.loggedOut — NEVER wipe creds on temporary network/socket errors!
        lastDisconnectStatusCode = typeof statusCode === 'number' ? statusCode : null;
        const isDefinitiveLogout =
          statusCode === DisconnectReason.loggedOut || statusCode === 401;
        const isBadSession = statusCode === DisconnectReason.badSession;

        if (isDefinitiveLogout) {
          const reasonCode = statusCode ?? 401;
          logWa(
            'error',
            'logged-out-401',
            `Sessão do WhatsApp deslogada definitivamente (código ${reasonCode}${errMessage ? ` — ${errMessage}` : ''}). Apagando TODAS as chaves da sessão locais e no Upstash Redis e liberando novo pareamento QR.`,
          );
          if (revisionBumpTimer) {
            clearTimeout(revisionBumpTimer);
            revisionBumpTimer = null;
          }
          if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
          }
          stopRedisLockRenewal();
          isReconnecting = false;
          requiresQrPairing = true;
          reconnectPausedUntilMs = 0;
          consecutiveReconnectFailures = 0;
          consecutiveRecoveryFailures = 0;
          consecutiveSendFailures = 0;
          consecutiveHealthyChecks = 0;
          firstUnhealthyAtMs = 0;
          clearAuthDir();
          clearLastKnownGoodBundleSnapshot();
          await purgeAllWhatsappSessionKeysFromRedis().catch(() => {});
          currentStatus = 'disconnected';
          currentQrDataUrl = null;
          currentPairingCode = null;
          connectedPhone = null;
          connectedName = null;
          connectedAt = null;
          clearGroupsCacheOnDisk();
          groupMetadataCache.clear();
          lastError = 'Sessão expirada no WhatsApp (401). Gere um novo QR Code para reconectar.';
          recordWhatsappHealthLog(
            'disconnected',
            `Logout definitivo detectado (código ${reasonCode} — loggedOut)`,
            'Sessão expirada no WhatsApp (401). Todas as chaves locais e do Redis foram removidas; gere um novo QR Code para reconectar.',
          );
          notifyStatusChange();
          signalReady();
          return;
        }

        // Release initial wait BEFORE scheduling reconnect so reconnectTimer never hits an isStartingSocket deadlock
        signalReady();

        const isRestartRequired =
          statusCode === DisconnectReason.restartRequired || statusCode === 515;
        const isSilentDropCode =
          statusCode === DisconnectReason.timedOut ||
          statusCode === DisconnectReason.connectionClosed ||
          statusCode === DisconnectReason.connectionLost ||
          statusCode === 408 ||
          statusCode === 428 ||
          statusCode === 515 ||
          /connection closed|timed out|408|428|515/i.test(errMessage);
        if (isSilentDropCode) {
          logWa(
            'warn',
            'silent-drop-reconnect',
            `Queda temporária / transporte detectada (código=${statusCode ?? 'n/a'}, motivo="${reasonDescription}"). Preservando credenciais salvas e reconectando.`,
          );
        }
        const isClientRejected405 = statusCode === 405;
        const isConnectionReplaced =
          statusCode === DisconnectReason.connectionReplaced ||
          statusCode === 440 ||
          /conflict/i.test(errMessage);
        if (isClientRejected405) {
          cachedWaWebVersion = null;
        }

        // Handle 440 connectionReplaced (Stream Errored conflict) cleanly without ping-ponging another live instance
        if (isConnectionReplaced) {
          const nowMs = Date.now();
          if (nowMs - lastConflict440AtMs <= CONFLICT_440_WINDOW_MS) {
            consecutiveConflict440Count += 1;
          } else {
            consecutiveConflict440Count = 1;
          }
          lastConflict440AtMs = nowMs;

          const droppedQuicklyAfterOpen =
            wasConnected && openDurationMs > 0 && openDurationMs < MIN_STABLE_OPEN_DURATION_MS;
          if (consecutiveConflict440Count >= 2 || droppedQuicklyAfterOpen) {
            conflictPaused = true;
            isReconnecting = false;
            isStartingSocket = false;
            connectingSinceMs = 0;
            consecutiveReconnectFailures = 0;
            consecutiveRecoveryFailures = 0;
            consecutiveHealthyChecks = 0;
            firstUnhealthyAtMs = 0;
            currentStatus = 'disconnected';
            currentQrDataUrl = null;
            currentPairingCode = null;
            lastError =
              'Sessão do WhatsApp já está ativa em outra instância/servidor (erro 440 — conflict). Reconexão automática pausada para evitar quedas em loop; clique em "Reconectar" apenas se desejar assumir a sessão aqui.';
            logWa(
              'info',
              'conflict-440-paused',
              `Conflito de sessão ativo detectado (440 #${consecutiveConflict440Count}, conectadoPor=${Math.round(openDurationMs / 1000)}s). Pausando reconexão automática sem apagar creds.json para evitar loop com outra instância.`,
            );
            recordWhatsappHealthLog(
              'disconnected',
              'Conflito de sessão (440) — auto-reconexão pausada',
              'Outra instância está usando a mesma sessão do WhatsApp. Credenciais preservadas; clique em "Reconectar" se desejar assumir nesta instância.',
            );
            notifyStatusChange();
            return;
          }
        }

        consecutiveReconnectFailures += 1;

        if (isBadSession || consecutiveReconnectFailures >= 3) {
          // Prune ONLY ephemeral Signal ratchet files; NEVER erase creds.json or lastSuccessfulConnectionAt!
          pruneEphemeralSignalRatchetFiles();
        } else if (!hasSavedWhatsappAuthCreds() && loadLastKnownGoodBundle({allowEnvFallback: false})) {
          restoreAuthFilesFromLastKnownGoodBundle();
        }

        const maxAttempts = isRestartRequired
          ? MAX_RESTART_REQUIRED_RETRIES
          : isClientRejected405
            ? 2
            : isConnectionReplaced
              ? MAX_CONNECTION_REPLACED_RETRIES
              : MAX_AUTO_RECONNECT_ATTEMPTS;

        const hasRecoverable =
          hasSavedWhatsappAuthCreds() || Boolean(loadLastKnownGoodBundle({allowEnvFallback: false}));

        // Allow 515 restartRequired right after scanning QR code (even if creds.json is mid-write),
        // otherwise ONLY auto-retry when a valid registered session exists!
        const canRetry =
          (isRestartRequired || (hasRecoverable && !isFreshAttempt)) &&
          consecutiveReconnectFailures <= maxAttempts;

        if (canRetry) {
          isReconnecting = true;
          currentStatus = 'connecting';
          connectingSinceMs = Date.now();
          if (!firstUnhealthyAtMs) {
            firstUnhealthyAtMs = Date.now();
          }
          consecutiveHealthyChecks = 0;
          // Record EVERY drop with its exact statusCode and reason in Logs Simples de Saúde!
          recordWhatsappHealthLog(
            'reconnecting',
            `Queda temporária (${statusCode ?? 'rede'}) — reconectando #${consecutiveReconnectFailures}/${maxAttempts}`,
            reasonDescription,
          );
          notifyStatusChange();
          const backoffMs = isRestartRequired
            ? 2_000
            : isConnectionReplaced
              ? 20_000 + Math.floor(Math.random() * 5_000)
              : isClientRejected405
                ? 5_000
                : getReconnectBackoffMs(consecutiveReconnectFailures);
          logWa(
            'info',
            'reconnect-scheduled',
            `Tentativa #${consecutiveReconnectFailures}/${maxAttempts} agendada em ${Math.round(backoffMs / 1000)}s (código=${statusCode ?? 'n/a'}).`,
          );
          if (reconnectTimer) {
            clearTimeout(reconnectTimer);
          }
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (
              manualDisconnectFlag ||
              hasTriggeredFatalExit ||
              requiresQrPairing ||
              conflictPaused ||
              (!isRestartRequired && !hasRecoverableWhatsappSession())
            ) {
              isReconnecting = false;
              connectingSinceMs = 0;
              if (currentStatus === 'connecting') {
                currentStatus = 'disconnected';
                notifyStatusChange();
              }
              return;
            }
            void startWhatsappDirectConnection({
              pairingPhone: pairingDigits || undefined,
              forceFresh: false,
              requireExistingSession: !isRestartRequired,
              forceRefreshVersion: isClientRejected405,
              useAlternateBrowser: isClientRejected405 && !options?.useAlternateBrowser,
            }).finally(() => {
              if (!reconnectTimer && currentStatus !== 'connecting') {
                isReconnecting = false;
              }
            });
          }, backoffMs);
        } else if (hasRecoverable && !isFreshAttempt) {
          // Pause safely after hitting the retry cap instead of overwriting active creds.json or looping infinitely
          consecutiveReconnectFailures = 0;
          if (!firstUnhealthyAtMs) {
            firstUnhealthyAtMs = Date.now();
          }
          consecutiveRecoveryFailures += 1;
          logWa(
            'warn',
            'reconnect-cycle-exhausted',
            `Ciclo de reconexão esgotado (ciclo global #${consecutiveRecoveryFailures}/${MAX_RECONNECT_CYCLES_BEFORE_COOLDOWN}, código=${statusCode ?? 'n/a'}). Pausando tentativas sem apagar creds.json.`,
          );
          enterReconnectCooldownPause(reasonDescription);
        } else {
          // No valid registered session (e.g. QR code pairing failed or closed before scanning) — stop recovery immediately!
          isReconnecting = false;
          consecutiveReconnectFailures = 0;
          if (!hasSavedWhatsappAuthCreds()) {
            clearAuthDir();
          }
          currentStatus = 'disconnected';
          currentQrDataUrl = null;
          currentPairingCode = null;
          lastError = isFreshAttempt
            ? `O servidor do WhatsApp encerrou o pareamento do QR Code (${reasonDescription}). Clique em "Gerar QR Code Agora" para tentar novamente.`
            : `Conexão encerrada (${reasonDescription}). Clique em "Reconectar" ou escaneie o QR Code.`;
          recordWhatsappHealthLog(
            'disconnected',
            `Conexão encerrada (${statusCode ?? 'sem código'})`,
            `${reasonDescription} · Sem sessão salva para auto-recuperação.`,
          );
          notifyStatusChange();
        }
      }
    });

    // Optional 8-digit pairing code mode (for connecting on the same phone without camera!)
    if (pairingDigits && !authState.creds.registered) {
      setTimeout(async () => {
        if (activeSock !== sock) return;
        try {
          const normalized = pairingDigits.length <= 11 ? `55${pairingDigits}` : pairingDigits;
          const code = await sock.requestPairingCode(normalized);
          const formatted =
            code && code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
          clearConnectingWatchdog();
          isReconnecting = false;
          isFreshQrPairingInFlight = false;
          connectingSinceMs = 0;
          currentPairingCode = formatted;
          currentStatus = 'qr_ready';
          lastError = null;
          notifyStatusChange();
          signalReady();
        } catch (err) {
          clearConnectingWatchdog();
          isReconnecting = false;
          isFreshQrPairingInFlight = false;
          connectingSinceMs = 0;
          lastError =
            err instanceof Error
              ? `Não foi possível gerar código de pareamento: ${err.message}`
              : 'Não foi possível gerar código de pareamento para este número.';
          currentStatus = 'error';
          notifyStatusChange();
          signalReady();
        }
      }, 2200);
    }

    // Release startup lock now that socket & listeners are live (before awaiting initialReadyPromise!)
    isStartingSocket = false;

    await initialReadyPromise;
    return getWhatsappDirectStatus();
  } catch (err) {
    isStartingSocket = false;
    isReconnecting = false;
    isFreshQrPairingInFlight = false;
    connectingSinceMs = 0;
    clearConnectingWatchdog();
    currentStatus = 'error';
    currentQrDataUrl = null;
    currentPairingCode = null;
    lastError =
      err instanceof Error
        ? `Falha ao iniciar conexão direta com WhatsApp: ${err.message}`
        : 'Falha ao iniciar conexão direta com WhatsApp.';
    recordWhatsappHealthLog('disconnected', 'Erro ao iniciar socket do WhatsApp', lastError);
    notifyStatusChange();
    return getWhatsappDirectStatus();
  }
}

export async function disconnectWhatsappDirect(): Promise<WhatsappDirectPublicStatus> {
  manualDisconnectFlag = true;
  requiresQrPairing = true;
  conflictPaused = false;
  consecutiveConflict440Count = 0;
  lastConflict440AtMs = 0;
  isFreshQrPairingInFlight = false;
  socketGeneration += 1;
  isStartingSocket = false;
  isReconnecting = false;
  connectingSinceMs = 0;
  reconnectPausedUntilMs = 0;
  consecutiveReconnectFailures = 0;
  clearConnectingWatchdog();
  clearStabilityResetTimer();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (revisionBumpTimer) {
    clearTimeout(revisionBumpTimer);
    revisionBumpTimer = null;
  }
  const sock = activeSock;
  activeSock = null;
  if (sock) {
    detachAllSocketListeners(sock);
    try {
      await withTimeout(sock.logout(), 5_000, 'Logout timeout');
    } catch {
      try {
        sock.end(undefined);
      } catch {
        // Ignore
      }
    }
  }
  clearAuthDir();
  clearLastKnownGoodBundleSnapshot();
  await deleteWhatsappSessionFromRedis();
  groupMetadataCache.clear();
  discoveredChannelsMap.clear();
  msgRetryCounterCache.flushAll();
  userDevicesCache.flushAll();
  sentMessageStore.clear();
  currentStatus = 'disconnected';
  currentQrDataUrl = null;
  currentPairingCode = null;
  connectedPhone = null;
  connectedName = null;
  connectedAt = null;
  lastError = null;
  cachedGroups = [];
  recordWhatsappHealthLog(
    'disconnected',
    'Sessão desconectada manualmente pelo administrador',
    'Credenciais locais e na nuvem foram removidas. Escaneie um novo QR Code para reconectar.',
  );
  notifyStatusChange();
  return getWhatsappDirectStatus();
}

function isWhatsappAutoConnectBlockedInDevPreview(): boolean {
  if (process.env.WHATSAPP_ENABLE_DEV_AUTOCONNECT === 'true') {
    return false;
  }
  if (process.env.RENDER || process.env.NODE_ENV === 'production') {
    return false;
  }
  const appUrl = String(process.env.APP_URL || '').toLowerCase();
  const isAiStudioPreview =
    appUrl.includes('ais-dev-') ||
    appUrl.includes('ais-pre-') ||
    Boolean(process.env.K_SERVICE);
  return process.env.NODE_ENV === 'development' || isAiStudioPreview;
}

export async function autoRestoreWhatsappDirectSession(): Promise<{
  restoredMeta?: WhatsappSessionBundleMeta;
}> {
  if (isWhatsappAutoConnectBlockedInDevPreview()) {
    conflictPaused = true;
    isReconnecting = false;
    isStartingSocket = false;
    connectingSinceMs = 0;
    await hydrateHealthLogsFromRedis();
    logWa(
      'info',
      'dev-preview-standby',
      'Ambiente de desenvolvimento/preview detectado — auto-conexão do WhatsApp em standby para não derrubar a instância em produção (Render). Clique em "Reconectar" se desejar assumir a sessão manualmente.',
    );
    notifyStatusChange();
    return {};
  }

  // Grace delay + temporary Redis instance lock on cloud rolling deploys (e.g. Render)
  // so the previous container finishes SIGTERM sock.end() before the new container connects.
  if (process.env.RENDER || process.env.NODE_ENV === 'production') {
    if (WA_BOOT_CONNECT_DELAY_MS > 0) {
      logWa(
        'info',
        'boot-grace-delay',
        `Aguardando ${Math.round(WA_BOOT_CONNECT_DELAY_MS / 1000)}s antes de conectar o WhatsApp no boot (proteção anti-conflito de redeploy no Render).`,
      );
      await new Promise((resolve) => setTimeout(resolve, WA_BOOT_CONNECT_DELAY_MS));
    }
    await acquireWhatsappInstanceLock(8_000);
  }

  // Hydrate persisted health metadata & lastSuccessfulConnectionAt from Upstash Redis (survives Render restarts)
  await hydrateHealthLogsFromRedis();

  if (hasSavedWhatsappAuthCreds()) {
    logWa(
      'info',
      'startup-local-creds',
      'Credenciais locais registradas encontradas em disco (AUTH_DIR) — iniciando sessão local sem sobrescrever com WHATSAPP_SESSION_BACKUP.',
    );
    try {
      await startWhatsappDirectConnection({forceFresh: false, requireExistingSession: true});
    } catch {
      // Non-fatal startup restore
    }
    return {};
  }

  // Priority on empty AUTH_DIR (e.g. fresh Render container): 1) Upstash Redis -> 2) Disk snapshot -> 3) WHATSAPP_SESSION_BACKUP env
  const redisBundle = await loadWhatsappSessionFromRedis();
  const diskSnapshot = redisBundle ? null : loadLastKnownGoodBundle({allowEnvFallback: false});
  const envBackup = redisBundle || diskSnapshot ? null : loadEnvSessionBackup();
  const savedBundle = redisBundle || diskSnapshot || envBackup;
  if (savedBundle) {
    logWa(
      'info',
      'startup-empty-auth-restore',
      redisBundle
        ? 'AUTH_DIR vazio na inicialização — restaurando credenciais persistidas no Upstash Redis.'
        : diskSnapshot
          ? 'AUTH_DIR vazio na inicialização — restaurando snapshot salvo em disco.'
          : 'AUTH_DIR vazio na inicialização — carregando WHATSAPP_SESSION_BACKUP da variável de ambiente (uso único no boot).',
    );
    try {
      const imported = await importWhatsappDirectSessionBundle(savedBundle);
      return {restoredMeta: imported.restoredMeta};
    } catch {
      // Non-fatal bundle restore
    }
  }
  return {};
}

export function getCachedWhatsappDirectGroups(): WhatsappDirectGroup[] {
  return [...cachedGroups];
}

export async function listWhatsappDirectGroups(options?: {
  forceRefresh?: boolean;
}): Promise<WhatsappDirectGroup[]> {
  if (!isWhatsappDirectConnected() || !activeSock) {
    return [...cachedGroups];
  }
  const forceRefresh = Boolean(options?.forceRefresh);
  const cacheFresh =
    cachedGroups.length > 0 && Date.now() - cachedGroupsUpdatedAtMs < GROUPS_DISK_CACHE_TTL_MS;
  if (!forceRefresh && cacheFresh) {
    return [...cachedGroups];
  }
  const maxAttempts = forceRefresh ? 2 : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (!isWhatsappDirectConnected() || !activeSock) {
      return [...cachedGroups];
    }
    try {
      const participating = await withTimeout(
        activeSock.groupFetchAllParticipating(),
        15_000,
        'Tempo esgotado ao listar grupos do WhatsApp.',
      );
      const values = Object.values(participating || {});
      for (const meta of values) {
        if (meta?.id) {
          setGroupMetadataCache(meta.id, meta);
        }
      }
      const list: WhatsappDirectGroup[] = values
        .filter((g) => Boolean(g?.id && String(g.id).endsWith('@g.us')))
        .map((g) => ({
          id: g.id,
          subject: g.subject || g.id,
          size: Array.isArray(g.participants) ? g.participants.length : 0,
          announce: Boolean(g.announce),
          isCommunityAnnounce: Boolean(g.isCommunityAnnounce),
        }))
        .sort((a, b) => a.subject.localeCompare(b.subject, 'pt-BR'));

      if (list.length === 0 && attempt < maxAttempts) {
        logWa(
          'warn',
          'groups-sync',
          `groupFetchAllParticipating retornou 0 grupos na tentativa ${attempt}/${maxAttempts}; tentando novamente em 1.5s...`,
        );
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        continue;
      }

      if (list.length > 0) {
        cachedGroups = list;
        cachedGroupsUpdatedAtMs = Date.now();
        saveGroupsCacheToDisk(list);
      }
      logWa(
        'info',
        'groups-sync',
        `${list.length} grupo(s) carregado(s) diretamente do WhatsApp conectado e salvo(s) em cache local.`,
      );
      notifyStatusChange();
      return list.length > 0 ? list : [...cachedGroups];
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logWa(
        'warn',
        'groups-sync',
        `Falha ao consultar grupos no WhatsApp (tentativa ${attempt}/${maxAttempts}): ${msg}`,
      );
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        continue;
      }
      return [...cachedGroups];
    }
  }
  return [...cachedGroups];
}

export function extractChannelInviteCode(
  rawInput: string,
): {type: 'jid' | 'invite'; key: string} | null {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed || trimmed.length > 300) return null;

  if (/^[0-9A-Za-z._-]+@newsletter$/i.test(trimmed)) {
    return {type: 'jid', key: trimmed};
  }

  const urlMatch = trimmed.match(/whatsapp\.com\/channel\/([A-Za-z0-9_-]{8,64})/i);
  if (urlMatch && urlMatch[1]) {
    return {type: 'invite', key: urlMatch[1]};
  }

  // Allow pasting bare invite code (e.g. 0029Va...)
  if (/^[A-Za-z0-9_-]{12,64}$/.test(trimmed)) {
    return {type: 'invite', key: trimmed};
  }

  return null;
}

export async function resolveWhatsappDirectChannel(
  rawInput: string,
  followChannel = true,
): Promise<{ok: boolean; channel?: WhatsappDirectChannel; error?: string}> {
  if (!isWhatsappDirectConnected() || !activeSock) {
    return {
      ok: false,
      error: 'Conecte o WhatsApp pelo QR Code acima antes de adicionar ou resolver canais.',
    };
  }

  const parsed = extractChannelInviteCode(rawInput);
  if (!parsed) {
    return {
      ok: false,
      error:
        'Link ou código de canal inválido. Cole um link como https://whatsapp.com/channel/0029Va... ou um JID @newsletter.',
    };
  }

  try {
    const rawMeta = await withTimeout(
      activeSock.newsletterMetadata(parsed.type, parsed.key),
      12_000,
      'Tempo esgotado ao buscar informações do canal no WhatsApp.',
    );
    const channel = normalizeNewsletterMetadata(
      rawMeta,
      parsed.type === 'jid' ? parsed.key : undefined,
    );
    if (!channel) {
      return {
        ok: false,
        error: 'Não foi possível localizar esse canal do WhatsApp. Verifique se o link está correto e público.',
      };
    }

    if (parsed.type === 'invite' && !channel.inviteCode) {
      channel.inviteCode = parsed.key;
      recordDiscoveredChannel(channel);
    }

    if (followChannel) {
      try {
        await withTimeout(activeSock.newsletterFollow(channel.id), 8_000, 'Follow timeout');
      } catch {
        // Non-fatal if already following or restricted
      }
      try {
        await withTimeout(
          activeSock.subscribeNewsletterUpdates(channel.id),
          8_000,
          'Subscribe timeout',
        );
      } catch {
        // Non-fatal; fallback polling still covers this channel
      }
    }

    return {ok: true, channel};
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? `Falha ao localizar canal no WhatsApp: ${err.message}`
          : 'Falha ao localizar canal no WhatsApp.',
    };
  }
}

export async function listWhatsappDirectChannels(
  knownChannels: Array<{
    jid: string;
    name?: string;
    inviteCode?: string;
    subscribers?: number;
    verified?: boolean;
  }> = [],
): Promise<WhatsappDirectChannel[]> {
  for (const item of knownChannels) {
    if (item?.jid && isRealWhatsappChannelJid(item.jid)) {
      recordDiscoveredChannel({
        id: item.jid,
        name: item.name,
        inviteCode: item.inviteCode,
        subscribers: item.subscribers,
        verified: item.verified,
      });
    }
  }

  const sock = activeSock;
  if (isWhatsappDirectConnected() && sock) {
    const toEnrich = Array.from(discoveredChannelsMap.values())
      .filter((ch) => ch.name === ch.id || ch.subscribers === undefined)
      .slice(0, 10);

    await Promise.allSettled(
      toEnrich.map(async (ch) => {
        try {
          const meta = await withTimeout(
            sock.newsletterMetadata('jid', ch.id),
            7_000,
            'Channel metadata timeout',
          );
          normalizeNewsletterMetadata(meta, ch.id);
        } catch {
          // Keep existing cached entry
        }
      }),
    );
  }

  return Array.from(discoveredChannelsMap.values()).sort((a, b) =>
    a.name.localeCompare(b.name, 'pt-BR'),
  );
}

export async function subscribeWhatsappDirectChannels(jids: string[]): Promise<number> {
  const sock = activeSock;
  if (!isWhatsappDirectConnected() || !sock) return 0;

  const uniqueJids = Array.from(
    new Set(jids.map((j) => String(j || '').trim()).filter((j) => isRealWhatsappChannelJid(j))),
  ).slice(0, 15);

  let subscribedCount = 0;
  for (const jid of uniqueJids) {
    try {
      await withTimeout(sock.subscribeNewsletterUpdates(jid), 8_000, 'Subscribe timeout');
      subscribedCount += 1;
    } catch {
      // Non-fatal; polling covers channels where live subscribe fails
    }
  }
  return subscribedCount;
}

function extractNewsletterMessageNodes(node: BinaryNode | undefined | null): BinaryNode[] {
  if (!node) return [];
  const messagesContainer =
    getBinaryNodeChild(node, 'messages') || getBinaryNodeChild(node, 'message_updates');
  if (messagesContainer) {
    return getBinaryNodeChildren(messagesContainer, 'message');
  }
  return getBinaryNodeChildren(node, 'message');
}

export async function pollWhatsappDirectChannels(
  jids: string[],
  sinceSec: number,
): Promise<{checked: number; emitted: number}> {
  const sock = activeSock;
  const listener = onIncomingChannelMessageCallback;
  if (!isWhatsappDirectConnected() || !sock || !listener) {
    return {checked: 0, emitted: 0};
  }

  const uniqueJids = Array.from(
    new Set(jids.map((j) => String(j || '').trim()).filter((j) => isRealWhatsappChannelJid(j))),
  ).slice(0, 15);

  let checked = 0;
  let emitted = 0;
  const safeSinceSec = Math.max(0, Math.floor(sinceSec));

  for (const jid of uniqueJids) {
    checked += 1;
    try {
      const responseNode = await withTimeout(
        sock.newsletterFetchMessages(jid, 6, safeSinceSec, 0),
        10_000,
        'Timeout ao buscar posts recentes do canal.',
      );
      const messageNodes = extractNewsletterMessageNodes(responseNode);
      const knownChannel = discoveredChannelsMap.get(jid);

      for (const msgNode of messageNodes) {
        try {
          const plaintextNode = getBinaryNodeChild(msgNode, 'plaintext');
          const rawBytes = plaintextNode?.content;
          if (!(rawBytes instanceof Uint8Array) || rawBytes.length === 0) continue;

          const decodedMessage = proto.Message.decode(rawBytes);
          const unwrapped = unwrapIncomingMessageContent(decodedMessage);
          const text = extractTextFromIncomingMessage(unwrapped);
          if (!text) continue;

          const messageId = String(
            msgNode.attrs?.server_id || msgNode.attrs?.id || '',
          ).trim();
          if (!messageId) continue;

          const rawTs = Number(msgNode.attrs?.t || 0);
          const timestampMs = rawTs > 0 ? (rawTs > 1e12 ? rawTs : rawTs * 1000) : Date.now();
          if (safeSinceSec > 0 && timestampMs < safeSinceSec * 1000) continue;

          const hasImage = Boolean(
            unwrapped?.imageMessage ||
              (unwrapped?.extendedTextMessage?.jpegThumbnail &&
                Buffer.from(unwrapped.extendedTextMessage.jpegThumbnail as Uint8Array).length >= 300),
          );
          const syntheticWebMsg = proto.WebMessageInfo.fromObject({
            key: {
              remoteJid: jid,
              id: messageId,
              fromMe: false,
            },
            message: decodedMessage,
            messageTimestamp: Math.floor(timestampMs / 1000),
          });

          const capturedChannelMessageId = messageId;
          const capturedSyntheticWebMsg = syntheticWebMsg;
          const capturedChannelUnwrapped = unwrapped;
          const payload: IncomingWhatsappChannelMessage = {
            messageId: capturedChannelMessageId,
            channelJid: jid,
            channelName: knownChannel?.name,
            text,
            timestampMs,
            hasImage,
            downloadImage: async () => {
              if (!hasImage) return null;
              return downloadIncomingWhatsappImage(
                capturedSyntheticWebMsg,
                capturedChannelUnwrapped,
                sock,
                capturedChannelMessageId,
                'Timeout ao baixar imagem do post do canal.',
              );
            },
          };

          emitted += 1;
          await Promise.resolve(listener(payload));
        } catch (decodeErr) {
          console.warn(
            `[${formatBrasiliaTimestamp()}] [Mirror] Falha ao decodificar post do canal ${jid}:`,
            decodeErr instanceof Error ? decodeErr.message : String(decodeErr),
          );
        }
      }
    } catch (pollErr) {
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Mirror] Erro no polling do canal @newsletter (${jid}):`,
        pollErr instanceof Error ? pollErr.message : String(pollErr),
      );
    }
  }

  if (emitted > 0) {
    console.log(
      `[${formatBrasiliaTimestamp()}] [Mirror] Polling de canais @newsletter: ${emitted} post(s) enviado(s) ao pipeline (canais verificados=${checked}).`,
    );
  }

  return {checked, emitted};
}

function isPrivateOrBlockedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    lower === 'localhost' ||
    lower === '0.0.0.0' ||
    lower === '::1' ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.localhost')
  ) {
    return true;
  }
  const ipVersion = net.isIP(lower);
  if (ipVersion === 4) {
    const parts = lower.split('.').map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  }
  if (ipVersion === 6) {
    if (
      lower === '::1' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe80') ||
      lower.startsWith('::ffff:127.') ||
      lower.startsWith('::ffff:10.') ||
      lower.startsWith('::ffff:192.168.') ||
      lower.startsWith('::ffff:169.254.')
    ) {
      return true;
    }
  }
  return false;
}

function detectImageMimeFromBuffer(buf: Buffer, headerType: string): string | null {
  if (buf.length < 300) return null;
  // JPEG magic: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  // PNG magic: 89 50 4E 47
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  // WebP magic: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  const cleanHeader = headerType.split(';')[0].trim().toLowerCase();
  if (cleanHeader === 'image/jpeg' || cleanHeader === 'image/png' || cleanHeader === 'image/webp') {
    return cleanHeader;
  }
  return null;
}

async function downloadIncomingWhatsappImage(
  webMsg: proto.IWebMessageInfo,
  unwrapped: proto.IMessage | null | undefined,
  sock: ReturnType<typeof makeWASocket>,
  ownerMessageId: string,
  timeoutLabel: string,
): Promise<IncomingWhatsappMediaBuffer | null> {
  const imgMsg = unwrapped?.imageMessage;

  // 1. Standard Baileys decrypted media download in memory (never uses a shared temp file on disk)
  if (imgMsg) {
    try {
      const rawBuf = (await withTimeout(
        downloadMediaMessage(
          webMsg as Parameters<typeof downloadMediaMessage>[0],
          'buffer',
          {},
          {
            logger: SILENT_LOGGER,
            reuploadRequest: sock.updateMediaMessage,
          },
        ),
        12_000,
        timeoutLabel,
      )) as Buffer;
      if (Buffer.isBuffer(rawBuf) && rawBuf.length >= 300 && rawBuf.length <= MAX_IMAGE_BYTES) {
        const declaredMime = String(imgMsg.mimetype || '');
        const detectedMime = detectImageMimeFromBuffer(rawBuf, declaredMime) || 'image/jpeg';
        return {
          buffer: Buffer.from(rawBuf),
          mimetype: detectedMime,
          ownerMessageId,
        };
      }
    } catch {
      // Fall through to plaintext newsletter directPath / URL fallback
    }

    // 2. WhatsApp Channels (@newsletter) frequently deliver unencrypted media via directPath/url without mediaKey!
    const directCandidates: string[] = [];
    if (typeof imgMsg.url === 'string' && /^https?:\/\//i.test(imgMsg.url)) {
      directCandidates.push(imgMsg.url);
    }
    if (typeof imgMsg.directPath === 'string' && imgMsg.directPath.startsWith('/')) {
      directCandidates.push(`https://mmg.whatsapp.net${imgMsg.directPath}`);
    }
    for (const candidateUrl of directCandidates) {
      const fetched = await fetchSafeWhatsappImage(candidateUrl);
      if (fetched) {
        return {
          buffer: Buffer.from(fetched.buffer),
          mimetype: fetched.mimetype,
          ownerMessageId,
        };
      }
    }

    // 3. Fallback to embedded jpegThumbnail on imageMessage if substantial enough
    if (imgMsg.jpegThumbnail) {
      const thumbBuf = Buffer.from(imgMsg.jpegThumbnail as Uint8Array);
      if (thumbBuf.length >= 1_500 && thumbBuf.length <= MAX_IMAGE_BYTES) {
        const mime = detectImageMimeFromBuffer(thumbBuf, 'image/jpeg') || 'image/jpeg';
        return {buffer: thumbBuf, mimetype: mime, ownerMessageId};
      }
    }
  }

  // 4. Fallback for link-preview messages (extendedTextMessage.jpegThumbnail, common on Shopee links!)
  const extThumb = unwrapped?.extendedTextMessage?.jpegThumbnail;
  if (extThumb) {
    const thumbBuf = Buffer.from(extThumb as Uint8Array);
    if (thumbBuf.length >= 2_000 && thumbBuf.length <= MAX_IMAGE_BYTES) {
      const mime = detectImageMimeFromBuffer(thumbBuf, 'image/jpeg') || 'image/jpeg';
      return {buffer: thumbBuf, mimetype: mime, ownerMessageId};
    }
  }

  return null;
}

export async function fetchSafeWhatsappImage(
  rawImageUrl?: string | null,
): Promise<{buffer: Buffer; mimetype: string} | null> {
  const input = String(rawImageUrl || '').trim();
  if (!input || input.length > 1500) return null;

  // Support local app assets inside /public/assets/... safely
  if (input.startsWith('/assets/')) {
    try {
      const cleanRel = input.replace(/^\/+/, '');
      const resolved = path.resolve(PUBLIC_DIR, cleanRel);
      if (!resolved.startsWith(PUBLIC_DIR + path.sep)) return null;
      if (!fs.existsSync(resolved)) return null;
      const stat = fs.statSync(resolved);
      if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES || stat.size < 300) return null;
      const buf = fs.readFileSync(resolved);
      const mime = detectImageMimeFromBuffer(buf, '');
      if (!mime) return null;
      return {buffer: buf, mimetype: mime};
    } catch {
      return null;
    }
  }

  // Normalize bare Shopee image hashes (e.g. "br-11134207-...") and protocol-relative URLs
  const effectiveInput = normalizeShopeeImageUrl(input) || input;

  // Build candidate URLs (ML .webp -> .jpg, Shopee multi-CDN fallbacks: down-br / cf.shopee / down-ws-br)
  const candidateUrls: string[] = [];
  const pushUnique = (u: string) => {
    const clean = String(u || '').trim();
    if (clean && !candidateUrls.includes(clean)) candidateUrls.push(clean);
  };

  if (/mlstatic\.com\/.+\.webp(\?|$)/i.test(effectiveInput)) {
    pushUnique(effectiveInput.replace(/\.webp(\?|$)/i, '.jpg$1'));
  }
  if (/susercontent\.com|cf\.shopee\.|shopee\.com\.br\/file\//i.test(effectiveInput)) {
    for (const shopeeCand of buildShopeeImageFallbackUrls(effectiveInput)) {
      pushUnique(shopeeCand);
    }
  }
  pushUnique(effectiveInput);

  for (const candidate of candidateUrls) {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue;
      if (parsed.username || parsed.password) continue;
      if (isPrivateOrBlockedHost(parsed.hostname)) continue;

      const hostLower = parsed.hostname.toLowerCase();
      const extraHeaders: Record<string, string> = {};
      if (hostLower.includes('susercontent.com') || hostLower.includes('shopee.')) {
        extraHeaders.Referer = 'https://shopee.com.br/';
        extraHeaders.Origin = 'https://shopee.com.br';
      } else if (hostLower.includes('promobit.com.br')) {
        extraHeaders.Referer = 'https://www.promobit.com.br/';
      }

      const resp = await fetch(parsed.toString(), {
        method: 'GET',
        redirect: 'follow',
        signal: AbortSignal.timeout(7_000),
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: 'image/avif,image/webp,image/apng,image/jpeg,image/png,*/*;q=0.8',
          'Accept-Language': 'pt-BR,pt;q=0.9',
          ...extraHeaders,
        },
      });
      if (!resp.ok) continue;

      // Re-check final redirected host against SSRF blocklist
      if (resp.url) {
        try {
          const finalParsed = new URL(resp.url);
          if (
            (finalParsed.protocol !== 'https:' && finalParsed.protocol !== 'http:') ||
            isPrivateOrBlockedHost(finalParsed.hostname)
          ) {
            continue;
          }
        } catch {
          continue;
        }
      }

      const contentLength = Number(resp.headers.get('content-length') || 0);
      if (contentLength > MAX_IMAGE_BYTES) continue;

      const contentType = resp.headers.get('content-type') || '';
      if (contentType.toLowerCase().includes('svg') || contentType.toLowerCase().includes('html')) {
        continue;
      }

      const arrayBuffer = await resp.arrayBuffer();
      if (arrayBuffer.byteLength < 300 || arrayBuffer.byteLength > MAX_IMAGE_BYTES) continue;

      const buffer = Buffer.from(arrayBuffer);
      const mimetype = detectImageMimeFromBuffer(buffer, contentType);
      if (!mimetype) continue;

      return {buffer, mimetype};
    } catch {
      // Try next candidate URL
    }
  }

  return null;
}

function formatWhatsappSendError(err: unknown, meta?: GroupMetadata): string {
  const rawMessage = err instanceof Error ? err.message : String(err || 'Erro desconhecido');
  const lower = rawMessage.toLowerCase();

  if (lower.includes('not-authorized') || lower.includes('forbidden') || lower.includes('403')) {
    return 'Sem permissão para enviar neste grupo (HTTP 403). Confirme se o número vinculado é administrador do grupo.';
  }
  if (lower.includes('item-not-found') || lower.includes('not-acceptable') || lower.includes('404')) {
    return 'Grupo não encontrado ou este número foi removido do grupo. Clique em "Atualizar grupos" e selecione novamente.';
  }
  if (lower.includes('tempo esgotado') || lower.includes('timed out') || lower.includes('timeout')) {
    return meta?.announce
      ? `Tempo esgotado ao enviar para o grupo (${rawMessage}). Como este grupo é restrito a admins, confirme se o número conectado é administrador e tente novamente.`
      : `Tempo esgotado ao aguardar resposta do WhatsApp (${rawMessage}). Tente clicar novamente em alguns segundos.`;
  }
  if (lower.includes('connection closed') || lower.includes('not open') || lower.includes('closed')) {
    return 'A conexão com o WhatsApp oscilou no momento do envio. Aguarde 5 segundos para reconectar e tente novamente.';
  }
  if (meta?.announce) {
    return `Falha ao enviar para o grupo (${rawMessage}). Confirme se o número vinculado tem permissão de administrador neste grupo.`;
  }
  return `Falha no envio direto: ${rawMessage}`;
}

function extractWhatsappErrorCode(err: unknown): number | null {
  if (!err || typeof err !== 'object') {
    const m = String(err || '').match(/\b(401|403|404|408|428|515)\b/);
    return m ? Number(m[1]) : null;
  }
  const rec = err as {
    output?: {statusCode?: unknown};
    data?: {statusCode?: unknown};
    statusCode?: unknown;
    message?: unknown;
  };
  const direct = Number(rec.output?.statusCode ?? rec.data?.statusCode ?? rec.statusCode);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const msg = String(rec.message || '');
  const m = msg.match(/\b(401|403|404|408|428|515)\b/);
  return m ? Number(m[1]) : null;
}

function handleLoggedOut401Error(context: string, detailMsg: string): void {
  logWa(
    'error',
    'logged-out-401',
    `Erro 401 detectado em ${context} (${detailMsg}). Encerrando socket e marcando painel como Desconectado.`,
  );
  closeSocketSilently();
  clearAuthDir();
  clearLastKnownGoodBundleSnapshot();
  consecutiveReconnectFailures = 0;
  consecutiveRecoveryFailures = 0;
  consecutiveSendFailures = 0;
  consecutiveHealthyChecks = 0;
  firstUnhealthyAtMs = 0;
  currentStatus = 'disconnected';
  currentQrDataUrl = null;
  currentPairingCode = null;
  connectedPhone = null;
  connectedName = null;
  connectedAt = null;
  cachedGroups = [];
  groupMetadataCache.clear();
  lastError =
    'Sessão deslogada no celular (erro 401). Escaneie um novo QR Code para reconectar o WhatsApp.';
  recordWhatsappHealthLog(
    'disconnected',
    'Sessão deslogada no celular (erro 401)',
    `Detectado durante ${context}. Escaneie um novo QR Code para reconectar.`,
  );
  notifyStatusChange();
}

const WHATSAPP_SEND_MESSAGE_TIMEOUT_MS = 25_000;

export async function sendWhatsappDirectToGroup(
  groupJid: string,
  message: string,
  options?: WhatsappSendMediaOptions,
): Promise<{
  ok: boolean;
  detail: string;
  withImage?: boolean;
  errorCode?: number | null;
  isCryptoGroupError?: boolean;
}> {
  if (!isWhatsappDirectConnected() || !activeSock) {
    const healed = await ensureWhatsappDirectConnected(12_000);
    if (!healed || !activeSock) {
      const reason = lastError || 'WhatsApp direto (QR Code) não está conectado.';
      logWa('error', 'send-group-offline', `Envio abortado para ${groupJid}: ${reason}`);
      return {ok: false, detail: reason, errorCode: null};
    }
  }
  const cleanJid = groupJid.trim();
  if (!cleanJid) {
    return {
      ok: false,
      detail: 'Selecione o seu Grupo do WhatsApp no painel de conexão QR Code primeiro.',
      errorCode: null,
    };
  }
  const targetJid = cleanJid.includes('@') ? cleanJid : `${cleanJid}@g.us`;
  if (!targetJid.endsWith('@g.us')) {
    return {ok: false, detail: 'ID de grupo inválido (deve terminar em @g.us).', errorCode: null};
  }

  let meta: GroupMetadata | undefined;
  let media: {buffer: Buffer; mimetype: string} | null = null;
  try {
    meta = await getCachedGroupMetadata(targetJid);
    const directBuf =
      options?.imageBuffer && Buffer.isBuffer(options.imageBuffer) && options.imageBuffer.length >= 300
        ? {
            buffer: options.imageBuffer,
            mimetype:
              detectImageMimeFromBuffer(options.imageBuffer, options.imageMimetype || '') ||
              options.imageMimetype ||
              'image/jpeg',
          }
        : null;
    media = directBuf || (options?.imageUrl ? await fetchSafeWhatsappImage(options.imageUrl) : null);
  } catch (prepErr) {
    const prepMsg = prepErr instanceof Error ? prepErr.message : String(prepErr || 'prep-error');
    logWa(
      'warn',
      'send-group-media-prep',
      `Falha ao preparar imagem/metadados para ${targetJid} (prosseguindo com texto): ${prepMsg}`,
    );
    media = null;
  }

  const sendPayload = async (useMedia: boolean, timeoutMs: number) => {
    const currentSock = activeSock;
    if (!currentSock || !isWhatsappDirectConnected()) {
      throw new Error('Connection Closed');
    }
    const content =
      useMedia && media
        ? {image: media.buffer, caption: message, mimetype: media.mimetype}
        : {text: message};
    const sent = await withTimeout(
      currentSock.sendMessage(targetJid, content),
      timeoutMs,
      `Tempo esgotado (${Math.round(timeoutMs / 1000)}s) ao enviar mensagem para o grupo.`,
    );
    storeSentMessage(sent?.key?.remoteJid || targetJid, sent?.key?.id, sent?.message);
  };

  const isSocketOrZombieSendError = (errMsgLower: string, code: number | null): boolean =>
    !isWhatsappDirectConnected() ||
    code === 408 ||
    code === 428 ||
    code === 515 ||
    errMsgLower.includes('408') ||
    errMsgLower.includes('428') ||
    errMsgLower.includes('515') ||
    errMsgLower.includes('connection closed') ||
    errMsgLower.includes('connection lost') ||
    errMsgLower.includes('restart required') ||
    errMsgLower.includes('not open') ||
    errMsgLower.includes('closed') ||
    errMsgLower.includes('timed out') ||
    errMsgLower.includes('tempo esgotado') ||
    errMsgLower.includes('timeout') ||
    errMsgLower.includes('stream errored') ||
    errMsgLower.includes('socket') ||
    errMsgLower.includes('econnreset') ||
    errMsgLower.includes('epipe');

  const markSendSuccess = () => {
    const okNow = Date.now();
    consecutiveSendFailures = 0;
    consecutiveRecoveryFailures = 0;
    firstUnhealthyAtMs = 0;
    lastSuccessfulSendAtMs = okNow;
    lastInboundFrameAtMs = okNow;
  };

  try {
    await sendPayload(Boolean(media), WHATSAPP_SEND_MESSAGE_TIMEOUT_MS);
    markSendSuccess();
    return {
      ok: true,
      withImage: Boolean(media),
      detail: media
        ? 'Enviado com imagem direto pelo WhatsApp conectado (QR Code)'
        : 'Enviado direto pelo WhatsApp conectado (QR Code)',
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err || 'send-error');
    const errMsgLower = errMsg.toLowerCase();
    const errCode = extractWhatsappErrorCode(err);

    // Specific handling for `No sessions` / Signal / sender-key group crypto errors:
    // 1. Delete ONLY sender-key-* / sender-key-memory-* for this group (NEVER touch creds.json or disconnect!).
    // 2. Refresh groupMetadata(groupJid).
    // 3. Wait 3 seconds and attempt 1 single retry.
    // 4. If it still fails, return isCryptoGroupError: true so the queue marks the item as error and moves on!
    if (isSignalOrSenderKeyError(errMsg)) {
      const removedKeys = pruneGroupSenderKeyFiles(targetJid);
      logWa(
        'warn',
        'send-group-signal-heal',
        `Erro de criptografia Signal/sender-key ("${errMsg}") ao enviar para ${targetJid}. Removido(s) ${removedKeys} arquivo(s) sender-key-* do grupo (creds.json e WebSocket preservados). Recarregando groupMetadata e aguardando 3s para 1 retry único.`,
      );
      groupMetadataCache.delete(targetJid);
      if (activeSock && isWhatsappDirectConnected()) {
        try {
          const freshMeta = await withTimeout(
            activeSock.groupMetadata(targetJid),
            8_000,
            'Timeout ao recarregar groupMetadata após erro No sessions.',
          );
          if (freshMeta) {
            meta = freshMeta;
            setGroupMetadataCache(targetJid, freshMeta);
          }
        } catch (metaErr) {
          logWa(
            'warn',
            'send-group-signal-meta',
            `Aviso ao atualizar groupMetadata de ${targetJid}: ${
              metaErr instanceof Error ? metaErr.message : String(metaErr)
            }`,
          );
        }
      }

      await new Promise((resolve) => setTimeout(resolve, 3_000));

      try {
        await sendPayload(Boolean(media), WHATSAPP_SEND_MESSAGE_TIMEOUT_MS);
        markSendSuccess();
        logWa(
          'info',
          'send-group-signal-recovered',
          `Envio para ${targetJid} recuperado no retry único após renovar sender-key do grupo.`,
        );
        return {
          ok: true,
          withImage: Boolean(media),
          detail: media
            ? 'Enviado com imagem direto pelo WhatsApp conectado (chaves Signal do grupo renovadas)'
            : 'Enviado direto pelo WhatsApp conectado (chaves Signal do grupo renovadas)',
        };
      } catch (retryErr) {
        const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr || 'retry-error');
        const retryCode = extractWhatsappErrorCode(retryErr);
        logWa(
          'error',
          'send-group-signal-failed',
          `Retry único falhou para ${targetJid} (${retryMsg}). Marcando item com erro e avançando fila sem desconectar WhatsApp e sem restaurar WHATSAPP_SESSION_BACKUP.`,
        );
        return {
          ok: false,
          detail: `Erro Signal/sender-key no grupo (${retryMsg}). Item marcado com erro para não travar a fila.`,
          errorCode: retryCode,
          isCryptoGroupError: true,
        };
      }
    }

    // If media upload specifically failed while socket is still open, attempt 1 fast text-only fallback
    if (
      media &&
      isWhatsappDirectConnected() &&
      errCode !== 401 &&
      errCode !== 403 &&
      (errMsgLower.includes('upload') ||
        errMsgLower.includes('media') ||
        errMsgLower.includes('mime'))
    ) {
      logWa(
        'warn',
        'send-group-media-fallback',
        `Falha ao enviar imagem para ${targetJid} (${errMsg}); tentando envio somente texto (timeout 25s).`,
      );
      try {
        await sendPayload(false, WHATSAPP_SEND_MESSAGE_TIMEOUT_MS);
        markSendSuccess();
        return {
          ok: true,
          withImage: false,
          detail: 'Enviado direto pelo WhatsApp conectado (QR Code · fallback texto)',
        };
      } catch (fallbackErr) {
        const fbMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr || 'fallback-error');
        const fbCode = extractWhatsappErrorCode(fallbackErr);
        logWa(
          'error',
          'send-group-fail',
          `Falha no fallback texto para grupo ${targetJid} (código=${fbCode ?? 'n/a'}): ${fbMsg}`,
        );
        if (fbCode === 401) {
          handleLoggedOut401Error('send-group-fallback', fbMsg);
          return {ok: false, detail: lastError || fbMsg, errorCode: 401};
        }
        if (isSignalOrSenderKeyError(fbMsg)) {
          pruneGroupSenderKeyFiles(targetJid);
          return {
            ok: false,
            detail: `Erro Signal/sender-key no grupo (${fbMsg}).`,
            errorCode: fbCode,
            isCryptoGroupError: true,
          };
        }
        if (isSocketOrZombieSendError(fbMsg.toLowerCase(), fbCode)) {
          recoverWhatsappDirectAfterSocketError(
            `send-group-fallback:${fbCode ?? fbMsg.slice(0, 80)}`,
            {force: true},
          );
        }
        return {ok: false, detail: formatWhatsappSendError(fallbackErr, meta), errorCode: fbCode};
      }
    }

    if (errCode === 401) {
      handleLoggedOut401Error('send-group', errMsg);
      return {ok: false, detail: lastError || errMsg, errorCode: 401};
    }

    const isPermissionError =
      errCode === 403 ||
      errCode === 404 ||
      errMsgLower.includes('not-authorized') ||
      errMsgLower.includes('forbidden') ||
      errMsgLower.includes('item-not-found');

    if (isPermissionError) {
      logWa(
        'error',
        'send-group-permission',
        `Sem permissão/grupo inválido ao enviar para ${targetJid} (código=${errCode ?? 'n/a'}): ${errMsg}`,
      );
      return {ok: false, detail: formatWhatsappSendError(err, meta), errorCode: errCode};
    }

    consecutiveSendFailures += 1;
    if (!firstUnhealthyAtMs) {
      firstUnhealthyAtMs = Date.now();
    }
    const isZombieOrDrop =
      isSocketOrZombieSendError(errMsgLower, errCode) ||
      consecutiveSendFailures >= CONSECUTIVE_SEND_FAILURES_FOR_RECONNECT;

    logWa(
      'error',
      'send-group-fail',
      `Falha ao enviar para grupo ${targetJid} (código=${errCode ?? 'n/a'}, falhas consecutivas=${consecutiveSendFailures}, zombie/queda=${isZombieOrDrop}): ${errMsg}`,
    );

    if (isZombieOrDrop) {
      recoverWhatsappDirectAfterSocketError(
        `send-group:${errCode ?? errMsg.slice(0, 80)}`,
        {force: true},
      );
    }

    maybeEscalateFatalRecovery('send-group-consecutive-failures');
    return {ok: false, detail: formatWhatsappSendError(err, meta), errorCode: errCode};
  }
}

export async function sendWhatsappDirectToPhone(
  phoneInput: string,
  message: string,
  options?: WhatsappSendMediaOptions,
): Promise<{ok: boolean; detail: string; withImage?: boolean}> {
  if (!isWhatsappDirectConnected() || !activeSock) {
    const healed = await ensureWhatsappDirectConnected(15_000);
    if (!healed || !activeSock) {
      return {ok: false, detail: 'WhatsApp direto (QR Code) não está conectado.'};
    }
  }
  const rawDigits = phoneInput.replace(/\D/g, '');
  if (rawDigits.length < 10) {
    return {ok: false, detail: 'Número de telefone inválido.'};
  }
  const normalizedDigits = rawDigits.length <= 11 ? `55${rawDigits}` : rawDigits;
  let sock = activeSock;

  try {
    let targetJid = `${normalizedDigits}@s.whatsapp.net`;
    const ownDigits = connectedPhone ? connectedPhone.replace(/\D/g, '') : '';
    if (ownDigits && ownDigits === normalizedDigits && sock.user?.id) {
      targetJid = `${ownDigits}@s.whatsapp.net`;
    } else {
      try {
        const lookup = await withTimeout(
          sock.onWhatsApp(normalizedDigits),
          6_000,
          'Timeout onWhatsApp',
        );
        if (Array.isArray(lookup) && lookup[0]?.exists && lookup[0]?.jid) {
          targetJid = lookup[0].jid;
        }
      } catch {
        // Proceed with standard JID
      }
    }

    const media = options?.imageUrl ? await fetchSafeWhatsappImage(options.imageUrl) : null;
    const MAX_PHONE_ATTEMPTS = 3;
    const PHONE_BACKOFFS_MS = [1_500, 3_500];
    let lastPhoneErr: unknown = null;

    for (let attempt = 1; attempt <= MAX_PHONE_ATTEMPTS; attempt += 1) {
      const useMedia = Boolean(media) && attempt === 1;
      try {
        const currentSock = activeSock;
        if (!currentSock || !isWhatsappDirectConnected()) {
          throw new Error('Connection Closed');
        }
        const content =
          useMedia && media
            ? {image: media.buffer, caption: message, mimetype: media.mimetype}
            : {text: message};
        const sent = await withTimeout(
          currentSock.sendMessage(targetJid, content),
          WHATSAPP_SEND_MESSAGE_TIMEOUT_MS,
          'Tempo esgotado (25s) ao enviar mensagem no privado.',
        );
        storeSentMessage(sent?.key?.remoteJid || targetJid, sent?.key?.id, sent?.message);
        const okNow = Date.now();
        consecutiveSendFailures = 0;
        consecutiveRecoveryFailures = 0;
        firstUnhealthyAtMs = 0;
        lastSuccessfulSendAtMs = okNow;
        lastInboundFrameAtMs = okNow;
        return {
          ok: true,
          withImage: useMedia,
          detail: useMedia
            ? 'Enviado com imagem direto pelo WhatsApp (QR Code)'
            : 'Enviado direto pelo WhatsApp (QR Code)',
        };
      } catch (err) {
        lastPhoneErr = err;
        const errMsg = err instanceof Error ? err.message : String(err || 'send-phone-error');
        const errLower = errMsg.toLowerCase();
        const errCode = extractWhatsappErrorCode(err);
        if (errCode === 401) {
          handleLoggedOut401Error('send-phone', errMsg);
          return {ok: false, detail: lastError || errMsg};
        }
        consecutiveSendFailures += 1;
        if (!firstUnhealthyAtMs) {
          firstUnhealthyAtMs = Date.now();
        }
        const isZombieOrDrop =
          !isWhatsappDirectConnected() ||
          errCode === 408 ||
          errCode === 428 ||
          errCode === 515 ||
          errLower.includes('408') ||
          errLower.includes('428') ||
          errLower.includes('515') ||
          errLower.includes('connection closed') ||
          errLower.includes('not open') ||
          errLower.includes('closed') ||
          errLower.includes('timed out') ||
          errLower.includes('tempo esgotado') ||
          consecutiveSendFailures >= CONSECUTIVE_SEND_FAILURES_FOR_RECONNECT;

        logWa(
          'error',
          'send-phone-fail',
          `Falha ao enviar privado para ${normalizedDigits} (tentativa ${attempt}/${MAX_PHONE_ATTEMPTS}, código=${errCode ?? 'n/a'}, falhas consecutivas=${consecutiveSendFailures}): ${errMsg}`,
        );

        if (isZombieOrDrop) {
          recoverWhatsappDirectAfterSocketError(
            `send-phone-attempt-${attempt}:${errCode ?? errMsg.slice(0, 60)}`,
            {force: true},
          );
        }
        if (maybeEscalateFatalRecovery('send-phone-consecutive-failures')) {
          break;
        }
        if (attempt >= MAX_PHONE_ATTEMPTS) {
          break;
        }
        const backoffMs = PHONE_BACKOFFS_MS[Math.min(attempt - 1, PHONE_BACKOFFS_MS.length - 1)];
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        await ensureWhatsappDirectConnected(15_000);
      }
    }
    throw lastPhoneErr;
  } catch (err) {
    return {
      ok: false,
      detail: formatWhatsappSendError(err),
    };
  }
}
