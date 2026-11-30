import fs from 'fs';
import path from 'path';
import pino from 'pino';
import QRCode from 'qrcode';
import {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  isJidBroadcast,
  makeCacheableSignalKeyStore,
  makeWASocket,
  useMultiFileAuthState,
  type CacheStore,
  type GroupMetadata,
  type proto,
  type WASocket,
} from '@whiskeysockets/baileys';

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
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const AUTH_DIR = path.join(DATA_DIR, 'whatsapp-auth');
const SILENT_LOGGER = pino({level: 'silent'});
const GROUP_METADATA_TTL_MS = 5 * 60 * 1000;
const MAX_STORED_SENT_MESSAGES = 150;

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
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let isStartingSocket = false;
let manualDisconnectFlag = false;
let qrGenerationCount = 0;
let onStatusChangeCallback: ((status: WhatsappDirectPublicStatus) => void) | null = null;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(timeoutMessage));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function storeSentMessage(remoteJid: string | null | undefined, id: string | null | undefined, msg: proto.IMessage | null | undefined) {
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

function hasSavedAuthCreds(): boolean {
  try {
    return fs.existsSync(path.join(AUTH_DIR, 'creds.json'));
  } catch {
    return false;
  }
}

function extractPhoneFromJid(jid: string | undefined): string | null {
  if (!jid) return null;
  const digits = jid.split('@')[0].split(':')[0].replace(/\D/g, '');
  if (!digits) return null;
  return `+${digits}`;
}

export function getWhatsappDirectStatus(): WhatsappDirectPublicStatus {
  return {
    status: currentStatus,
    connected: currentStatus === 'connected' && Boolean(activeSock),
    qrDataUrl: currentQrDataUrl,
    pairingCode: currentPairingCode,
    connectedPhone,
    connectedName,
    connectedAt,
    lastError,
    groupsCount: cachedGroups.length,
  };
}

export function isWhatsappDirectConnected(): boolean {
  return currentStatus === 'connected' && Boolean(activeSock);
}

function closeSocketSilently() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (activeSock) {
    try {
      activeSock.ev.removeAllListeners('connection.update');
      activeSock.ev.removeAllListeners('creds.update');
      activeSock.ev.removeAllListeners('groups.update');
      activeSock.ev.removeAllListeners('group-participants.update');
      activeSock.end(undefined);
    } catch {
      // Ignore close error
    }
    activeSock = null;
  }
}

export async function startWhatsappDirectConnection(options?: {
  pairingPhone?: string;
  forceFresh?: boolean;
}): Promise<WhatsappDirectPublicStatus> {
  const pairingDigits = options?.pairingPhone
    ? options.pairingPhone.replace(/\D/g, '')
    : '';

  if (currentStatus === 'connected' && activeSock && !options?.forceFresh) {
    return getWhatsappDirectStatus();
  }

  if (isStartingSocket && !options?.forceFresh) {
    return getWhatsappDirectStatus();
  }

  manualDisconnectFlag = false;
  isStartingSocket = true;
  lastError = null;
  currentPairingCode = null;
  qrGenerationCount = 0;

  if (options?.forceFresh) {
    closeSocketSilently();
    clearAuthDir();
    groupMetadataCache.clear();
    msgRetryCounterCache.flushAll();
    userDevicesCache.flushAll();
  } else {
    closeSocketSilently();
  }

  currentStatus = 'connecting';
  currentQrDataUrl = null;
  notifyStatusChange();

  try {
    ensureAuthDir();
    const {state: authState, saveCreds} = await useMultiFileAuthState(AUTH_DIR);

    let version: [number, number, number] | undefined;
    try {
      const latest = await withTimeout(
        fetchLatestBaileysVersion(),
        6_000,
        'Timeout fetching WA version',
      );
      version = latest.version;
    } catch {
      // Fallback to Baileys default bundled version
    }

    const sock = makeWASocket({
      ...(version ? {version} : {}),
      auth: {
        creds: authState.creds,
        keys: makeCacheableSignalKeyStore(authState.keys, SILENT_LOGGER),
      },
      logger: SILENT_LOGGER,
      browser: Browsers.ubuntu('Mega Achados 027'),
      syncFullHistory: false,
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

    sock.ev.on('creds.update', () => {
      void saveCreds();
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
        qrGenerationCount += 1;
        if (qrGenerationCount > 4) {
          closeSocketSilently();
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
        currentStatus = 'connected';
        currentQrDataUrl = null;
        currentPairingCode = null;
        lastError = null;
        qrGenerationCount = 0;
        connectedPhone = extractPhoneFromJid(sock.user?.id);
        connectedName = sock.user?.name || 'WhatsApp Conectado';
        connectedAt = new Date().toISOString();
        notifyStatusChange();
        signalReady();
        // Preload groups & group metadata cache right after connecting
        void listWhatsappDirectGroups().catch(() => {});
      }

      if (connection === 'close') {
        const errObj = lastDisconnect?.error as
          | {output?: {statusCode?: number}; message?: string}
          | undefined;
        const statusCode = errObj?.output?.statusCode;
        const wasConnected = currentStatus === 'connected';
        activeSock = null;

        if (manualDisconnectFlag) {
          currentStatus = 'disconnected';
          currentQrDataUrl = null;
          currentPairingCode = null;
          connectedPhone = null;
          connectedName = null;
          connectedAt = null;
          cachedGroups = [];
          groupMetadataCache.clear();
          notifyStatusChange();
          signalReady();
          return;
        }

        const isLoggedOut =
          statusCode === DisconnectReason.loggedOut ||
          statusCode === DisconnectReason.badSession ||
          statusCode === DisconnectReason.forbidden ||
          statusCode === 401;

        if (isLoggedOut) {
          clearAuthDir();
          currentStatus = 'disconnected';
          currentQrDataUrl = null;
          currentPairingCode = null;
          connectedPhone = null;
          connectedName = null;
          connectedAt = null;
          cachedGroups = [];
          groupMetadataCache.clear();
          lastError =
            'Sessão do WhatsApp desconectada no celular. Gere um novo QR Code para vincular novamente.';
          notifyStatusChange();
          signalReady();
          return;
        }

        const shouldAutoReconnect =
          statusCode === DisconnectReason.restartRequired ||
          wasConnected ||
          hasSavedAuthCreds();

        if (shouldAutoReconnect) {
          currentStatus = 'connecting';
          notifyStatusChange();
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            void startWhatsappDirectConnection();
          }, 2500);
        } else {
          currentStatus = 'disconnected';
          currentQrDataUrl = null;
          currentPairingCode = null;
          lastError =
            statusCode === DisconnectReason.timedOut
              ? 'Tempo limite ao conectar ao WhatsApp. Clique em "Gerar QR Code" novamente.'
              : 'Conexão encerrada antes de ler o QR Code. Tente novamente.';
          notifyStatusChange();
          signalReady();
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
          currentPairingCode = formatted;
          currentStatus = 'qr_ready';
          lastError = null;
          notifyStatusChange();
          signalReady();
        } catch (err) {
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

    await initialReadyPromise;
    return getWhatsappDirectStatus();
  } catch (err) {
    currentStatus = 'error';
    currentQrDataUrl = null;
    currentPairingCode = null;
    lastError =
      err instanceof Error
        ? `Falha ao iniciar conexão direta com WhatsApp: ${err.message}`
        : 'Falha ao iniciar conexão direta com WhatsApp.';
    notifyStatusChange();
    return getWhatsappDirectStatus();
  } finally {
    isStartingSocket = false;
  }
}

export async function disconnectWhatsappDirect(): Promise<WhatsappDirectPublicStatus> {
  manualDisconnectFlag = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const sock = activeSock;
  activeSock = null;
  if (sock) {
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
  groupMetadataCache.clear();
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
  notifyStatusChange();
  return getWhatsappDirectStatus();
}

export async function autoRestoreWhatsappDirectSession(): Promise<void> {
  if (!hasSavedAuthCreds()) return;
  try {
    await startWhatsappDirectConnection();
  } catch {
    // Non-fatal startup restore
  }
}

export async function listWhatsappDirectGroups(): Promise<WhatsappDirectGroup[]> {
  if (!isWhatsappDirectConnected() || !activeSock) {
    return [];
  }
  try {
    const participating = await withTimeout(
      activeSock.groupFetchAllParticipating(),
      15_000,
      'Tempo esgotado ao listar grupos do WhatsApp.',
    );
    const values = Object.values(participating);
    for (const meta of values) {
      if (meta?.id) {
        setGroupMetadataCache(meta.id, meta);
      }
    }
    const list: WhatsappDirectGroup[] = values
      .map((g) => ({
        id: g.id,
        subject: g.subject || g.id,
        size: Array.isArray(g.participants) ? g.participants.length : 0,
        announce: Boolean(g.announce),
        isCommunityAnnounce: Boolean(g.isCommunityAnnounce),
      }))
      .sort((a, b) => a.subject.localeCompare(b.subject, 'pt-BR'));
    cachedGroups = list;
    notifyStatusChange();
    return list;
  } catch {
    return cachedGroups;
  }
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

export async function sendWhatsappDirectToGroup(
  groupJid: string,
  message: string,
): Promise<{ok: boolean; detail: string}> {
  if (!isWhatsappDirectConnected() || !activeSock) {
    return {ok: false, detail: 'WhatsApp direto (QR Code) não está conectado.'};
  }
  const cleanJid = groupJid.trim();
  if (!cleanJid) {
    return {
      ok: false,
      detail: 'Selecione o seu Grupo do WhatsApp no painel de conexão QR Code primeiro.',
    };
  }
  const targetJid = cleanJid.includes('@') ? cleanJid : `${cleanJid}@g.us`;
  if (!targetJid.endsWith('@g.us')) {
    return {ok: false, detail: 'ID de grupo inválido (deve terminar em @g.us).'};
  }

  const sock = activeSock;
  let meta = await getCachedGroupMetadata(targetJid);

  try {
    const sent = await withTimeout(
      sock.sendMessage(targetJid, {text: message}),
      14_000,
      'Tempo esgotado (14s) ao enviar mensagem para o grupo.',
    );
    storeSentMessage(sent?.key?.remoteJid || targetJid, sent?.key?.id, sent?.message);
    return {ok: true, detail: 'Enviado direto pelo WhatsApp conectado (QR Code)'};
  } catch (firstErr) {
    const firstMsg = firstErr instanceof Error ? firstErr.message.toLowerCase() : '';
    const isPermissionError =
      firstMsg.includes('not-authorized') ||
      firstMsg.includes('forbidden') ||
      firstMsg.includes('403') ||
      firstMsg.includes('item-not-found');

    if (isPermissionError || !isWhatsappDirectConnected() || activeSock !== sock) {
      return {ok: false, detail: formatWhatsappSendError(firstErr, meta)};
    }

    // Retry once after forcing a fresh groupMetadata sync (resolves stale LID / SenderKey sessions)
    try {
      groupMetadataCache.delete(targetJid);
      try {
        const refreshed = await withTimeout(
          sock.groupMetadata(targetJid),
          7_000,
          'Tempo esgotado ao atualizar participantes do grupo.',
        );
        if (refreshed) {
          setGroupMetadataCache(targetJid, refreshed);
          meta = refreshed;
        }
      } catch {
        // Proceed with retry even if metadata refresh failed
      }

      await new Promise((resolve) => setTimeout(resolve, 600));
      const sentRetry = await withTimeout(
        sock.sendMessage(targetJid, {text: message}),
        11_000,
        'Tempo esgotado na segunda tentativa de envio para o grupo.',
      );
      storeSentMessage(sentRetry?.key?.remoteJid || targetJid, sentRetry?.key?.id, sentRetry?.message);
      return {ok: true, detail: 'Enviado direto pelo WhatsApp conectado (QR Code)'};
    } catch (retryErr) {
      return {ok: false, detail: formatWhatsappSendError(retryErr, meta)};
    }
  }
}

export async function sendWhatsappDirectToPhone(
  phoneInput: string,
  message: string,
): Promise<{ok: boolean; detail: string}> {
  if (!isWhatsappDirectConnected() || !activeSock) {
    return {ok: false, detail: 'WhatsApp direto (QR Code) não está conectado.'};
  }
  const rawDigits = phoneInput.replace(/\D/g, '');
  if (rawDigits.length < 10) {
    return {ok: false, detail: 'Número de telefone inválido.'};
  }
  const normalizedDigits = rawDigits.length <= 11 ? `55${rawDigits}` : rawDigits;
  const sock = activeSock;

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
    const sent = await withTimeout(
      sock.sendMessage(targetJid, {text: message}),
      16_000,
      'Tempo esgotado (16s) ao enviar mensagem no privado.',
    );
    storeSentMessage(sent?.key?.remoteJid || targetJid, sent?.key?.id, sent?.message);
    return {ok: true, detail: 'Enviado direto pelo WhatsApp (QR Code)'};
  } catch (err) {
    return {
      ok: false,
      detail: formatWhatsappSendError(err),
    };
  }
}
