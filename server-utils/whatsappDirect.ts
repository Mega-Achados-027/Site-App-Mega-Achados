import fs from 'fs';
import path from 'path';
import pino from 'pino';
import QRCode from 'qrcode';
import {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeWASocket,
  useMultiFileAuthState,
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
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch {
      // Fallback to Baileys default bundled version
    }

    const sock = makeWASocket({
      ...(version ? {version} : {}),
      auth: authState,
      logger: SILENT_LOGGER,
      browser: Browsers.ubuntu('Mega Achados 027'),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 25_000,
      defaultQueryTimeoutMs: 20_000,
    });

    activeSock = sock;

    sock.ev.on('creds.update', () => {
      void saveCreds();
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
        // Preload groups right after connecting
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
      await sock.logout();
    } catch {
      try {
        sock.end(undefined);
      } catch {
        // Ignore
      }
    }
  }
  clearAuthDir();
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
    const participating = await activeSock.groupFetchAllParticipating();
    const list: WhatsappDirectGroup[] = Object.values(participating)
      .map((g) => ({
        id: g.id,
        subject: g.subject || g.id,
        size: Array.isArray(g.participants) ? g.participants.length : 0,
      }))
      .sort((a, b) => a.subject.localeCompare(b.subject, 'pt-BR'));
    cachedGroups = list;
    notifyStatusChange();
    return list;
  } catch {
    return cachedGroups;
  }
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
  try {
    await activeSock.sendMessage(targetJid, {text: message});
    return {ok: true, detail: 'Enviado direto pelo WhatsApp conectado (QR Code)'};
  } catch (err) {
    return {
      ok: false,
      detail:
        err instanceof Error
          ? `Falha no envio direto: ${err.message}`
          : 'Falha ao enviar mensagem pelo WhatsApp conectado.',
    };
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

  try {
    let targetJid = `${normalizedDigits}@s.whatsapp.net`;
    try {
      const lookup = await activeSock.onWhatsApp(normalizedDigits);
      if (Array.isArray(lookup) && lookup[0]?.exists && lookup[0]?.jid) {
        targetJid = lookup[0].jid;
      }
    } catch {
      // Proceed with standard JID
    }
    await activeSock.sendMessage(targetJid, {text: message});
    return {ok: true, detail: 'Enviado direto pelo WhatsApp (QR Code)'};
  } catch (err) {
    return {
      ok: false,
      detail:
        err instanceof Error
          ? `Falha no envio direto: ${err.message}`
          : 'Falha ao enviar mensagem no privado.',
    };
  }
}
