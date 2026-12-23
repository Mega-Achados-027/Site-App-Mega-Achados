import {deleteDoc, doc, getDoc, serverTimestamp, setDoc} from 'firebase/firestore';
import {
  OperationType,
  auth,
  db,
  handleFirestoreError,
  isFirestorePermissionDeniedError,
  isTrustedAdminUid,
  logFirestorePermissionWarningOnce,
} from '../firebase.ts';

import type {
  WhatsappChannelMirrorConfig,
  WhatsappChannelMirrorSource,
  WhatsappGroupMirrorConfig,
  WhatsappGroupMirrorSource,
} from '../types.ts';
import {
  DEFAULT_WHATSAPP_GROUP_NAME,
  DEFAULT_WHATSAPP_PHONE,
  DEFAULT_WHATSAPP_SCAN_INTERVAL_SEC,
  DEFAULT_WHATSAPP_TEMPLATE,
  resolveSafeWhatsAppTemplate,
} from './affiliate.ts';

const WA_VAULT_PATH = 'whatsappSessionVault/primary';
const ML_VAULT_PATH = 'mlSessionVault/primary';
const MIRROR_VAULT_PATH = 'whatsappMirrorVault/primary';
const BOT_INTEGRATION_VAULT_PATH = 'botIntegrationVault/primary';
const WA_BUNDLE_RE = /^WA[ZE]1:[A-Za-z0-9+/=]+$/;
const ML_BUNDLE_RE = /^ML[ZE]1:[A-Za-z0-9+/=]+$/;
const GROUP_JID_RE = /^.+@g\.us$/;
const CHANNEL_JID_RE = /^.+@newsletter$/;

const permissionDeniedVaults = new Set<string>();

function getVaultDenialKey(vaultPath: string, uid?: string | null): string {
  return `${uid || auth.currentUser?.uid || 'anon'}:${vaultPath}`;
}

export function isCloudVaultPermissionDenied(vaultPath: string, uid?: string | null): boolean {
  return permissionDeniedVaults.has(getVaultDenialKey(vaultPath, uid));
}

function markCloudVaultPermissionDenied(vaultPath: string, uid?: string | null): void {
  permissionDeniedVaults.add(getVaultDenialKey(vaultPath, uid));
}

export interface CloudWhatsappBackupRecord {
  sessionBundle: string;
  connectedPhone: string;
  connectedName: string;
  groupJid: string;
  groupName: string;
  revision: number;
}

export interface CloudMlBackupRecord {
  sessionBundle: string;
  tag: string;
  verified: boolean;
}

export interface CloudMirrorSnapshotInput {
  groupMirror: WhatsappGroupMirrorConfig;
  channelMirror: WhatsappChannelMirrorConfig;
  targetGroupJid?: string;
  targetGroupName?: string;
}

export interface CloudWhatsappMirrorRecord {
  groupMirror: WhatsappGroupMirrorConfig;
  channelMirror: WhatsappChannelMirrorConfig;
  targetGroupJid: string;
  targetGroupName: string;
  revision: number;
}

function getVerifiedAdminUid(): string | null {
  const user = auth.currentUser;
  if (!user || !user.uid) return null;
  if (!user.emailVerified && !isTrustedAdminUid(user.uid)) return null;
  return user.uid;
}

export async function saveWhatsappSessionToCloud(
  authHeaders: Record<string, string>,
  overrides?: {groupJid?: string; groupName?: string},
): Promise<{ok: boolean; revision?: number; permissionDenied?: boolean; error?: string}> {
  const uid = getVerifiedAdminUid();
  if (!uid) return {ok: false, error: 'Sessão Firebase Admin não verificada.'};
  if (isCloudVaultPermissionDenied(WA_VAULT_PATH, uid)) {
    return {ok: false, permissionDenied: true, error: 'Permissão Firestore indisponível para sessão WhatsApp.'};
  }

  try {
    const res = await fetch('/api/admin/whatsapp-direct/session-backup', {
      headers: authHeaders,
    });
    if (!res.ok) {
      return {ok: false, error: `Servidor retornou HTTP ${res.status}`};
    }
    const data = (await res.json()) as {
      ok?: boolean;
      bundle?: string;
      revision?: number;
      connectedPhone?: string;
      connectedName?: string;
      groupJid?: string;
      groupName?: string;
      error?: string;
    };
    const bundle = String(data.bundle || '').trim();
    if (!data.ok || !bundle || bundle.length < 20 || bundle.length > 900_000 || !WA_BUNDLE_RE.test(bundle)) {
      return {ok: false, error: data.error || 'Backup da sessão WhatsApp inválido.'};
    }

    let finalGroupJid = String(overrides?.groupJid ?? data.groupJid ?? '')
      .trim()
      .slice(0, 120);
    let finalGroupName = String(overrides?.groupName ?? data.groupName ?? '')
      .trim()
      .slice(0, 120);
    if (!finalGroupJid) {
      const existingCloud = await readWhatsappSessionFromCloud().catch(() => null);
      if (existingCloud?.groupJid) {
        finalGroupJid = existingCloud.groupJid.trim().slice(0, 120);
        if (!finalGroupName && existingCloud.groupName) {
          finalGroupName = existingCloud.groupName.trim().slice(0, 120);
        }
      }
    }

    const payload = {
      sessionBundle: bundle,
      connectedPhone: String(data.connectedPhone || '').trim().slice(0, 24),
      connectedName: String(data.connectedName || '').trim().slice(0, 100),
      groupJid: finalGroupJid,
      groupName: finalGroupName,
      revision: Math.max(1, Math.min(1_000_000_000, Number(data.revision) || 1)),
      updatedByUid: uid,
      updatedAt: serverTimestamp(),
    };

    try {
      await setDoc(doc(db, 'whatsappSessionVault', 'primary'), payload);
    } catch (err) {
      if (isFirestorePermissionDeniedError(err)) {
        markCloudVaultPermissionDenied(WA_VAULT_PATH, uid);
        logFirestorePermissionWarningOnce(err, OperationType.WRITE, WA_VAULT_PATH);
        return {
          ok: false,
          permissionDenied: true,
          error: 'Permissão Firestore indisponível — usando sessão local do servidor.',
        };
      }
      handleFirestoreError(err, OperationType.WRITE, WA_VAULT_PATH);
    }
    return {ok: true, revision: payload.revision};
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Falha ao salvar sessão do WhatsApp na nuvem.',
    };
  }
}

export async function readWhatsappSessionFromCloud(): Promise<CloudWhatsappBackupRecord | null> {
  const uid = getVerifiedAdminUid();
  if (!uid || isCloudVaultPermissionDenied(WA_VAULT_PATH, uid)) return null;

  try {
    const snap = await getDoc(doc(db, 'whatsappSessionVault', 'primary'));
    if (!snap.exists()) return null;
    const data = snap.data();
    const sessionBundle = String(data.sessionBundle || '').trim();
    if (!sessionBundle || !WA_BUNDLE_RE.test(sessionBundle)) return null;
    return {
      sessionBundle,
      connectedPhone: String(data.connectedPhone || ''),
      connectedName: String(data.connectedName || ''),
      groupJid: String(data.groupJid || ''),
      groupName: String(data.groupName || ''),
      revision: Number(data.revision) || 1,
    };
  } catch (err) {
    if (isFirestorePermissionDeniedError(err)) {
      markCloudVaultPermissionDenied(WA_VAULT_PATH, uid);
      logFirestorePermissionWarningOnce(err, OperationType.GET, WA_VAULT_PATH);
      return null;
    }
    console.warn(`[Firestore] Falha ao ler ${WA_VAULT_PATH} — usando fallback do servidor:`, err);
    return null;
  }
}

export async function restoreWhatsappSessionFromCloud(
  authHeaders: Record<string, string>,
  options?: {force?: boolean; allowRedisFallback?: boolean},
): Promise<{
  restored: boolean;
  incompatiblePurged?: boolean;
  expired401?: boolean;
  noSession?: boolean;
  groupJid?: string;
  status?: {
    status?: string;
    connected?: boolean;
    requiresQrPairing?: boolean;
    lastError?: string | null;
  };
  error?: string;
}> {
  const saved = await readWhatsappSessionFromCloud();
  if (!saved && !options?.allowRedisFallback) return {restored: false, noSession: true};

  try {
    const res = await fetch('/api/admin/whatsapp-direct/restore-session', {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(
        saved
          ? {
              bundle: saved.sessionBundle,
              groupJid: saved.groupJid,
              groupName: saved.groupName,
              force: Boolean(options?.force),
            }
          : {
              fromRedis: true,
              force: Boolean(options?.force),
            },
      ),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      incompatibleBundle?: boolean;
      expired401?: boolean;
      noSession?: boolean;
      error?: string;
      status?: {
        status?: string;
        connected?: boolean;
        requiresQrPairing?: boolean;
        lastError?: string | null;
      };
    };

    const statusLooks401 =
      Boolean(data.expired401) ||
      res.status === 401 ||
      Boolean(data.status?.requiresQrPairing) ||
      /\b401\b|loggedOut|expirada no WhatsApp/i.test(
        `${data.error || ''} ${data.status?.lastError || ''}`,
      );

    if (statusLooks401) {
      await clearWhatsappSessionFromCloud().catch(() => {});
      return {
        restored: false,
        expired401: true,
        status: data.status,
        error: 'Sessão expirada no WhatsApp (401). Gere um novo QR Code para reconectar.',
      };
    }

    if (!res.ok || !data.ok) {
      const errMsg = String(data.error || `HTTP ${res.status}`);
      const isIncompatibleCipher =
        Boolean(data.incompatibleBundle) ||
        /Unsupported state or unable to authenticate data|chave anterior incompat[ií]vel|requer WHATSAPP_SESSION_SECRET/i.test(
          errMsg,
        );
      if (isIncompatibleCipher) {
        await clearWhatsappSessionFromCloud().catch(() => {});
        return {
          restored: false,
          incompatiblePurged: true,
          status: data.status,
          error:
            'O backup antigo na nuvem estava com criptografia incompatível e foi limpo automaticamente. Um novo QR Code já está sendo preparado.',
        };
      }
      return {
        restored: false,
        noSession: Boolean(data.noSession) || res.status === 404,
        status: data.status,
        error: errMsg,
      };
    }

    if (data.status && !data.status.connected && data.status.status === 'disconnected') {
      return {
        restored: false,
        status: data.status,
        error:
          data.status.lastError ||
          'Não foi possível reconectar com a sessão salva. Gere um novo QR Code para reconectar.',
      };
    }

    return {restored: true, groupJid: saved?.groupJid, status: data.status};
  } catch (err) {
    return {
      restored: false,
      error: err instanceof Error ? err.message : 'Erro ao restaurar WhatsApp da nuvem.',
    };
  }
}

export async function clearWhatsappSessionFromCloud(): Promise<void> {
  const uid = getVerifiedAdminUid();
  if (!uid || isCloudVaultPermissionDenied(WA_VAULT_PATH, uid)) return;
  try {
    await deleteDoc(doc(db, 'whatsappSessionVault', 'primary'));
  } catch (err) {
    if (isFirestorePermissionDeniedError(err)) {
      markCloudVaultPermissionDenied(WA_VAULT_PATH, uid);
      logFirestorePermissionWarningOnce(err, OperationType.DELETE, WA_VAULT_PATH);
      return;
    }
    console.warn(`[Firestore] Falha ao limpar ${WA_VAULT_PATH}:`, err);
  }
}

export async function saveMlSessionToCloud(
  authHeaders: Record<string, string>,
): Promise<{ok: boolean; permissionDenied?: boolean; error?: string}> {
  const uid = getVerifiedAdminUid();
  if (!uid) return {ok: false, error: 'Sessão Firebase Admin não verificada.'};
  if (isCloudVaultPermissionDenied(ML_VAULT_PATH, uid)) {
    return {ok: false, permissionDenied: true, error: 'Permissão Firestore indisponível para sessão ML.'};
  }

  try {
    const res = await fetch('/api/admin/mercadolivre-session/backup', {
      headers: authHeaders,
    });
    if (!res.ok) {
      return {ok: false, error: `Servidor retornou HTTP ${res.status}`};
    }
    const data = (await res.json()) as {
      ok?: boolean;
      bundle?: string;
      tag?: string;
      verified?: boolean;
      error?: string;
    };
    const bundle = String(data.bundle || '').trim();
    if (!data.ok || !bundle || bundle.length < 20 || bundle.length > 700_000 || !ML_BUNDLE_RE.test(bundle)) {
      return {ok: false, error: data.error || 'Backup da sessão Mercado Livre inválido.'};
    }

    const payload = {
      sessionBundle: bundle,
      tag: String(data.tag || 'mh20241004134402').trim().slice(0, 80),
      verified: Boolean(data.verified),
      updatedByUid: uid,
      updatedAt: serverTimestamp(),
    };

    try {
      await setDoc(doc(db, 'mlSessionVault', 'primary'), payload);
    } catch (err) {
      if (isFirestorePermissionDeniedError(err)) {
        markCloudVaultPermissionDenied(ML_VAULT_PATH, uid);
        logFirestorePermissionWarningOnce(err, OperationType.WRITE, ML_VAULT_PATH);
        return {
          ok: false,
          permissionDenied: true,
          error: 'Permissão Firestore indisponível — usando sessão ML local do servidor.',
        };
      }
      handleFirestoreError(err, OperationType.WRITE, ML_VAULT_PATH);
    }
    return {ok: true};
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Falha ao salvar sessão do Mercado Livre na nuvem.',
    };
  }
}

async function readMlSessionFromCloud(): Promise<CloudMlBackupRecord | null> {
  const uid = getVerifiedAdminUid();
  if (!uid || isCloudVaultPermissionDenied(ML_VAULT_PATH, uid)) return null;

  try {
    const snap = await getDoc(doc(db, 'mlSessionVault', 'primary'));
    if (!snap.exists()) return null;
    const data = snap.data();
    const sessionBundle = String(data.sessionBundle || '').trim();
    if (!sessionBundle || !ML_BUNDLE_RE.test(sessionBundle)) return null;
    return {
      sessionBundle,
      tag: String(data.tag || 'mh20241004134402'),
      verified: Boolean(data.verified),
    };
  } catch (err) {
    if (isFirestorePermissionDeniedError(err)) {
      markCloudVaultPermissionDenied(ML_VAULT_PATH, uid);
      logFirestorePermissionWarningOnce(err, OperationType.GET, ML_VAULT_PATH);
      return null;
    }
    console.warn(`[Firestore] Falha ao ler ${ML_VAULT_PATH} — usando fallback do servidor:`, err);
    return null;
  }
}

export async function restoreMlSessionFromCloud(
  authHeaders: Record<string, string>,
): Promise<{restored: boolean; incompatiblePurged?: boolean; error?: string}> {
  const saved = await readMlSessionFromCloud();
  if (!saved) return {restored: false};

  try {
    const res = await fetch('/api/admin/mercadolivre-session/restore', {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        bundle: saved.sessionBundle,
      }),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      incompatibleBundle?: boolean;
      error?: string;
    };
    if (!res.ok || !data.ok) {
      const errMsg = String(data.error || `HTTP ${res.status}`);
      if (
        data.incompatibleBundle ||
        /Unsupported state or unable to authenticate data|chave incompat[ií]vel|requer ML_SESSION_SECRET/i.test(
          errMsg,
        )
      ) {
        await clearMlSessionFromCloud().catch(() => {});
        return {restored: false, incompatiblePurged: true, error: errMsg};
      }
      return {restored: false, error: errMsg};
    }
    return {restored: true};
  } catch (err) {
    return {
      restored: false,
      error: err instanceof Error ? err.message : 'Erro ao restaurar Mercado Livre da nuvem.',
    };
  }
}

export async function clearMlSessionFromCloud(): Promise<void> {
  const uid = getVerifiedAdminUid();
  if (!uid || isCloudVaultPermissionDenied(ML_VAULT_PATH, uid)) return;
  try {
    await deleteDoc(doc(db, 'mlSessionVault', 'primary'));
  } catch (err) {
    if (isFirestorePermissionDeniedError(err)) {
      markCloudVaultPermissionDenied(ML_VAULT_PATH, uid);
      logFirestorePermissionWarningOnce(err, OperationType.DELETE, ML_VAULT_PATH);
      return;
    }
    console.warn(`[Firestore] Falha ao limpar ${ML_VAULT_PATH}:`, err);
  }
}

function sanitizeGroupMirrorForCloud(
  raw?: Partial<WhatsappGroupMirrorConfig> | null,
): WhatsappGroupMirrorConfig {
  const seen = new Set<string>();
  const sourceGroups: WhatsappGroupMirrorSource[] = [];
  if (Array.isArray(raw?.sourceGroups)) {
    for (const item of raw.sourceGroups) {
      if (!item || typeof item !== 'object') continue;
      const jid = String(item.jid || '').trim().slice(0, 120);
      if (jid.length < 6 || !GROUP_JID_RE.test(jid) || seen.has(jid)) continue;
      seen.add(jid);
      const subject = String(item.subject || jid).trim().slice(0, 120) || jid;
      sourceGroups.push({jid, subject});
      if (sourceGroups.length >= 15) break;
    }
  }
  return {
    enabled: Boolean(raw?.enabled),
    sourceGroups,
    onlyWithConvertedAffiliateLink:
      typeof raw?.onlyWithConvertedAffiliateLink === 'boolean'
        ? raw.onlyWithConvertedAffiliateLink
        : true,
    replaceCompetitorInvites:
      typeof raw?.replaceCompetitorInvites === 'boolean' ? raw.replaceCompetitorInvites : true,
    appendFooter: typeof raw?.appendFooter === 'boolean' ? raw.appendFooter : true,
    preserveImage: typeof raw?.preserveImage === 'boolean' ? raw.preserveImage : true,
  };
}

function sanitizeChannelMirrorForCloud(
  raw?: Partial<WhatsappChannelMirrorConfig> | null,
): WhatsappChannelMirrorConfig {
  const seen = new Set<string>();
  const sourceChannels: WhatsappChannelMirrorSource[] = [];
  if (Array.isArray(raw?.sourceChannels)) {
    for (const item of raw.sourceChannels) {
      if (!item || typeof item !== 'object') continue;
      const jid = String(item.jid || '').trim().slice(0, 120);
      if (jid.length < 12 || !CHANNEL_JID_RE.test(jid) || seen.has(jid)) continue;
      seen.add(jid);
      const name = String(item.name || jid).trim().slice(0, 120) || jid;
      const inviteCode =
        typeof item.inviteCode === 'string' && item.inviteCode.trim()
          ? item.inviteCode.trim().slice(0, 80)
          : undefined;
      const subscribers =
        typeof item.subscribers === 'number' &&
        Number.isFinite(item.subscribers) &&
        item.subscribers >= 0
          ? Math.min(1_000_000_000, Math.floor(item.subscribers))
          : undefined;
      const verified = typeof item.verified === 'boolean' ? item.verified : undefined;
      sourceChannels.push({
        jid,
        name,
        ...(inviteCode ? {inviteCode} : {}),
        ...(subscribers !== undefined ? {subscribers} : {}),
        ...(verified !== undefined ? {verified} : {}),
      });
      if (sourceChannels.length >= 15) break;
    }
  }
  return {
    enabled: Boolean(raw?.enabled),
    sourceChannels,
    onlyWithConvertedAffiliateLink:
      typeof raw?.onlyWithConvertedAffiliateLink === 'boolean'
        ? raw.onlyWithConvertedAffiliateLink
        : true,
    replaceCompetitorInvites:
      typeof raw?.replaceCompetitorInvites === 'boolean' ? raw.replaceCompetitorInvites : true,
    appendFooter: typeof raw?.appendFooter === 'boolean' ? raw.appendFooter : true,
    preserveImage: typeof raw?.preserveImage === 'boolean' ? raw.preserveImage : true,
  };
}

export function isPendingMirrorJid(jid: string | null | undefined): boolean {
  return String(jid || '')
    .trim()
    .toLowerCase()
    .startsWith('pending-match:');
}

export function countResolvedMirrorJids(
  groupMirror: WhatsappGroupMirrorConfig,
  channelMirror: WhatsappChannelMirrorConfig,
): number {
  const realGroups = (groupMirror.sourceGroups || []).filter(
    (g) => g.jid.endsWith('@g.us') && !isPendingMirrorJid(g.jid),
  ).length;
  const realChannels = (channelMirror.sourceChannels || []).filter(
    (c) => c.jid.endsWith('@newsletter') && !isPendingMirrorJid(c.jid),
  ).length;
  return realGroups + realChannels;
}

export function isMirrorConfigDefault(
  groupMirror: WhatsappGroupMirrorConfig,
  channelMirror: WhatsappChannelMirrorConfig,
): boolean {
  const legacyGroupDefault =
    !groupMirror.enabled &&
    groupMirror.sourceGroups.length === 0 &&
    groupMirror.onlyWithConvertedAffiliateLink &&
    groupMirror.replaceCompetitorInvites &&
    groupMirror.appendFooter &&
    groupMirror.preserveImage;
  const legacyChannelDefault =
    !channelMirror.enabled &&
    channelMirror.sourceChannels.length === 0 &&
    channelMirror.onlyWithConvertedAffiliateLink &&
    channelMirror.replaceCompetitorInvites &&
    channelMirror.appendFooter &&
    channelMirror.preserveImage;
  if (legacyGroupDefault && legacyChannelDefault) return true;

  // Built-in active fallback default before any real WhatsApp JIDs have been resolved
  const allGroupsPending =
    groupMirror.sourceGroups.length > 0 &&
    groupMirror.sourceGroups.every((g) => isPendingMirrorJid(g.jid));
  const allChannelsPending =
    channelMirror.sourceChannels.length > 0 &&
    channelMirror.sourceChannels.every((c) => isPendingMirrorJid(c.jid));
  return (
    groupMirror.enabled &&
    channelMirror.enabled &&
    allGroupsPending &&
    allChannelsPending &&
    groupMirror.onlyWithConvertedAffiliateLink &&
    groupMirror.replaceCompetitorInvites &&
    groupMirror.appendFooter &&
    groupMirror.preserveImage &&
    channelMirror.onlyWithConvertedAffiliateLink &&
    channelMirror.replaceCompetitorInvites &&
    channelMirror.appendFooter &&
    channelMirror.preserveImage
  );
}

export function computeMirrorConfigSignature(snapshot: CloudMirrorSnapshotInput): string {
  const gm = sanitizeGroupMirrorForCloud(snapshot.groupMirror);
  const cm = sanitizeChannelMirrorForCloud(snapshot.channelMirror);
  return JSON.stringify({
    gm,
    cm,
    targetGroupJid: String(snapshot.targetGroupJid || '').trim().slice(0, 120),
    targetGroupName: String(snapshot.targetGroupName || '').trim().slice(0, 120),
  });
}

let lastMirrorSavedSignature: string | null = null;
let lastMirrorRevisionCounter = 0;

function computeNextMirrorRevision(): number {
  const tsBased = Math.max(1, Math.min(999_999_999, Math.floor((Date.now() - 1_700_000_000_000) / 1000)));
  lastMirrorRevisionCounter = Math.max(tsBased, lastMirrorRevisionCounter + 1);
  return Math.min(1_000_000_000, lastMirrorRevisionCounter);
}

export async function saveWhatsappMirrorToCloud(
  authHeaders: Record<string, string>,
  snapshotOverride?: CloudMirrorSnapshotInput,
): Promise<{ok: boolean; signature?: string; permissionDenied?: boolean; error?: string}> {
  const uid = getVerifiedAdminUid();
  if (!uid) return {ok: false, error: 'Sessão Firebase Admin não verificada.'};
  if (isCloudVaultPermissionDenied(MIRROR_VAULT_PATH, uid)) {
    return {
      ok: false,
      permissionDenied: true,
      error: 'Permissão Firestore indisponível — usando configuração de espelho do servidor.',
    };
  }

  try {
    let source = snapshotOverride;
    if (!source) {
      const res = await fetch('/api/admin/whatsapp-mirror/cloud-state', {headers: authHeaders});
      if (!res.ok) {
        return {ok: false, error: `Servidor retornou HTTP ${res.status}`};
      }
      const data = (await res.json()) as {
        ok?: boolean;
        groupMirror?: WhatsappGroupMirrorConfig;
        channelMirror?: WhatsappChannelMirrorConfig;
        targetGroupJid?: string;
        targetGroupName?: string;
      };
      if (!data.groupMirror || !data.channelMirror) {
        return {ok: false, error: 'Configuração de espelho indisponível no servidor.'};
      }
      source = {
        groupMirror: data.groupMirror,
        channelMirror: data.channelMirror,
        targetGroupJid: data.targetGroupJid || '',
        targetGroupName: data.targetGroupName || '',
      };
    }

    const groupMirror = sanitizeGroupMirrorForCloud(source.groupMirror);
    const channelMirror = sanitizeChannelMirrorForCloud(source.channelMirror);
    const targetGroupJid = String(source.targetGroupJid || '').trim().slice(0, 120);
    const targetGroupName = String(source.targetGroupName || '').trim().slice(0, 120);
    const signature = computeMirrorConfigSignature({
      groupMirror,
      channelMirror,
      targetGroupJid,
      targetGroupName,
    });

    if (signature === lastMirrorSavedSignature) {
      return {ok: true, signature};
    }

    const payload = {
      groupMirror,
      channelMirror,
      targetGroupJid,
      targetGroupName,
      revision: computeNextMirrorRevision(),
      updatedByUid: uid,
      updatedAt: serverTimestamp(),
    };

    try {
      await setDoc(doc(db, 'whatsappMirrorVault', 'primary'), payload);
    } catch (err) {
      if (isFirestorePermissionDeniedError(err)) {
        markCloudVaultPermissionDenied(MIRROR_VAULT_PATH, uid);
        logFirestorePermissionWarningOnce(err, OperationType.WRITE, MIRROR_VAULT_PATH);
        return {
          ok: false,
          permissionDenied: true,
          error: 'Permissão Firestore indisponível — usando configuração de espelho do servidor.',
        };
      }
      handleFirestoreError(err, OperationType.WRITE, MIRROR_VAULT_PATH);
    }

    lastMirrorSavedSignature = signature;
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('megaachados:mirror-cloud-synced', {detail: {signature}}),
      );
    }
    return {ok: true, signature};
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Falha ao salvar espelho na nuvem.',
    };
  }
}

export async function readWhatsappMirrorFromCloud(): Promise<CloudWhatsappMirrorRecord | null> {
  const uid = getVerifiedAdminUid();
  if (!uid || isCloudVaultPermissionDenied(MIRROR_VAULT_PATH, uid)) return null;

  try {
    const snap = await getDoc(doc(db, 'whatsappMirrorVault', 'primary'));
    if (!snap.exists()) return null;
    const data = snap.data();
    const record: CloudWhatsappMirrorRecord = {
      groupMirror: sanitizeGroupMirrorForCloud(
        data.groupMirror as Partial<WhatsappGroupMirrorConfig> | undefined,
      ),
      channelMirror: sanitizeChannelMirrorForCloud(
        data.channelMirror as Partial<WhatsappChannelMirrorConfig> | undefined,
      ),
      targetGroupJid: String(data.targetGroupJid || '').trim().slice(0, 120),
      targetGroupName: String(data.targetGroupName || '').trim().slice(0, 120),
      revision: Math.max(0, Math.min(1_000_000_000, Number(data.revision) || 1)),
    };
    lastMirrorSavedSignature = computeMirrorConfigSignature(record);
    lastMirrorRevisionCounter = Math.max(lastMirrorRevisionCounter, record.revision);
    return record;
  } catch (err) {
    if (isFirestorePermissionDeniedError(err)) {
      markCloudVaultPermissionDenied(MIRROR_VAULT_PATH, uid);
      logFirestorePermissionWarningOnce(err, OperationType.GET, MIRROR_VAULT_PATH);
      return null;
    }
    console.warn(`[Firestore] Falha ao ler ${MIRROR_VAULT_PATH} — usando fallback do servidor:`, err);
    return null;
  }
}

export async function restoreWhatsappMirrorFromCloud(
  authHeaders: Record<string, string>,
  cloudRecord?: CloudWhatsappMirrorRecord,
): Promise<{restored: boolean; signature?: string; error?: string}> {
  const saved = cloudRecord || (await readWhatsappMirrorFromCloud());
  if (!saved) return {restored: false};

  try {
    const res = await fetch('/api/admin/whatsapp-mirror/cloud-restore', {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        groupMirror: saved.groupMirror,
        channelMirror: saved.channelMirror,
        targetGroupJid: saved.targetGroupJid,
        targetGroupName: saved.targetGroupName,
      }),
    });
    const data = (await res.json()) as {ok?: boolean; error?: string};
    if (!res.ok || !data.ok) {
      return {restored: false, error: data.error || `HTTP ${res.status}`};
    }
    const signature = computeMirrorConfigSignature(saved);
    lastMirrorSavedSignature = signature;
    return {restored: true, signature};
  } catch (err) {
    return {
      restored: false,
      error: err instanceof Error ? err.message : 'Erro ao restaurar espelho da nuvem.',
    };
  }
}

export interface CloudBotIntegrationSnapshot {
  whatsappPhone: string;
  whatsappGroupName: string;
  whatsappWebhookUrl: string;
  scanIntervalSec: number;
  whatsappTemplate: string;
  autoDispatchWhatsApp: boolean;
  telegramGroupEnabled: boolean;
  telegramBotToken: string;
  telegramChatId: string;
  telegramGroupName: string;
}

export interface CloudBotIntegrationRecord extends CloudBotIntegrationSnapshot {
  revision: number;
}

function sanitizeBotIntegrationForCloud(
  raw?: Partial<CloudBotIntegrationSnapshot> | null,
): CloudBotIntegrationSnapshot {
  const cleanSecret = (val: unknown, maxLen: number) =>
    String(val ?? '')
      .replace(/[\u200B-\u200D\uFEFF\r\n\t]/g, '')
      .trim()
      .slice(0, maxLen);

  const whatsappPhone =
    String(raw?.whatsappPhone || '').trim().slice(0, 40) || DEFAULT_WHATSAPP_PHONE;
  const whatsappGroupName =
    String(raw?.whatsappGroupName || '').trim().slice(0, 120) || DEFAULT_WHATSAPP_GROUP_NAME;
  const whatsappWebhookUrl = String(raw?.whatsappWebhookUrl || '').trim().slice(0, 500);
  const parsedInterval = Number(raw?.scanIntervalSec);
  const scanIntervalSec = Number.isFinite(parsedInterval)
    ? Math.max(8, Math.min(300, Math.round(parsedInterval)))
    : DEFAULT_WHATSAPP_SCAN_INTERVAL_SEC;
  const whatsappTemplate = resolveSafeWhatsAppTemplate(
    raw?.whatsappTemplate,
    'cloudSessionVault.botIntegration',
  ).slice(0, 4000);
  const autoDispatchWhatsApp =
    typeof raw?.autoDispatchWhatsApp === 'boolean' ? raw.autoDispatchWhatsApp : true;
  const telegramBotToken = cleanSecret(raw?.telegramBotToken, 200);
  const telegramChatId = cleanSecret(raw?.telegramChatId, 120);
  const telegramGroupName = String(raw?.telegramGroupName || '').trim().slice(0, 120);
  const telegramGroupEnabled = Boolean(raw?.telegramGroupEnabled);

  return {
    whatsappPhone,
    whatsappGroupName,
    whatsappWebhookUrl,
    scanIntervalSec,
    whatsappTemplate,
    autoDispatchWhatsApp,
    telegramGroupEnabled,
    telegramBotToken,
    telegramChatId,
    telegramGroupName,
  };
}

export function isBotIntegrationDefault(snapshot: CloudBotIntegrationSnapshot): boolean {
  const s = sanitizeBotIntegrationForCloud(snapshot);
  return (
    s.whatsappPhone === DEFAULT_WHATSAPP_PHONE &&
    s.whatsappGroupName === DEFAULT_WHATSAPP_GROUP_NAME &&
    s.whatsappWebhookUrl === '' &&
    s.scanIntervalSec === DEFAULT_WHATSAPP_SCAN_INTERVAL_SEC &&
    s.whatsappTemplate.trim() === DEFAULT_WHATSAPP_TEMPLATE.trim() &&
    s.autoDispatchWhatsApp === true &&
    s.telegramGroupEnabled === false &&
    s.telegramBotToken === '' &&
    s.telegramChatId === '' &&
    s.telegramGroupName === ''
  );
}

export function computeBotIntegrationSignature(snapshot: CloudBotIntegrationSnapshot): string {
  return JSON.stringify(sanitizeBotIntegrationForCloud(snapshot));
}

let lastBotIntegrationSavedSignature: string | null = null;
let lastBotIntegrationRevisionCounter = 0;

function computeNextBotIntegrationRevision(): number {
  const tsBased = Math.max(
    1,
    Math.min(999_999_999, Math.floor((Date.now() - 1_700_000_000_000) / 1000)),
  );
  lastBotIntegrationRevisionCounter = Math.max(tsBased, lastBotIntegrationRevisionCounter + 1);
  return Math.min(1_000_000_000, lastBotIntegrationRevisionCounter);
}

export async function saveBotIntegrationToCloud(
  authHeaders: Record<string, string>,
  snapshotOverride?: Partial<CloudBotIntegrationSnapshot>,
): Promise<{ok: boolean; signature?: string; permissionDenied?: boolean; error?: string}> {
  const uid = getVerifiedAdminUid();
  if (!uid) return {ok: false, error: 'Sessão Firebase Admin não verificada.'};
  if (isCloudVaultPermissionDenied(BOT_INTEGRATION_VAULT_PATH, uid)) {
    return {
      ok: false,
      permissionDenied: true,
      error: 'Permissão Firestore indisponível — usando configurações do servidor.',
    };
  }

  try {
    let source: Partial<CloudBotIntegrationSnapshot> | undefined = snapshotOverride;
    if (!source) {
      const res = await fetch('/api/admin/bot-integration/cloud-state', {headers: authHeaders});
      if (!res.ok) {
        return {ok: false, error: `Servidor retornou HTTP ${res.status}`};
      }
      const data = (await res.json()) as {
        ok?: boolean;
        integration?: Partial<CloudBotIntegrationSnapshot>;
      };
      if (!data.ok || !data.integration) {
        return {ok: false, error: 'Configurações de WhatsApp/Telegram indisponíveis no servidor.'};
      }
      source = data.integration;
    }

    const sanitized = sanitizeBotIntegrationForCloud(source);
    const signature = computeBotIntegrationSignature(sanitized);

    if (signature === lastBotIntegrationSavedSignature) {
      return {ok: true, signature};
    }

    const payload = {
      ...sanitized,
      revision: computeNextBotIntegrationRevision(),
      updatedByUid: uid,
      updatedAt: serverTimestamp(),
    };

    try {
      await setDoc(doc(db, 'botIntegrationVault', 'primary'), payload);
    } catch (err) {
      if (isFirestorePermissionDeniedError(err)) {
        markCloudVaultPermissionDenied(BOT_INTEGRATION_VAULT_PATH, uid);
        logFirestorePermissionWarningOnce(err, OperationType.WRITE, BOT_INTEGRATION_VAULT_PATH);
        return {
          ok: false,
          permissionDenied: true,
          error: 'Permissão Firestore indisponível — usando configurações do servidor.',
        };
      }
      handleFirestoreError(err, OperationType.WRITE, BOT_INTEGRATION_VAULT_PATH);
    }

    lastBotIntegrationSavedSignature = signature;
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('megaachados:bot-integration-cloud-synced', {detail: {signature}}),
      );
    }
    return {ok: true, signature};
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? err.message
          : 'Falha ao salvar configurações de WhatsApp/Telegram na nuvem.',
    };
  }
}

export async function readBotIntegrationFromCloud(): Promise<CloudBotIntegrationRecord | null> {
  const uid = getVerifiedAdminUid();
  if (!uid || isCloudVaultPermissionDenied(BOT_INTEGRATION_VAULT_PATH, uid)) return null;

  try {
    const snap = await getDoc(doc(db, 'botIntegrationVault', 'primary'));
    if (!snap.exists()) return null;
    const data = snap.data();
    const sanitized = sanitizeBotIntegrationForCloud(
      data as Partial<CloudBotIntegrationSnapshot>,
    );
    const record: CloudBotIntegrationRecord = {
      ...sanitized,
      revision: Math.max(0, Math.min(1_000_000_000, Number(data.revision) || 1)),
    };
    lastBotIntegrationSavedSignature = computeBotIntegrationSignature(record);
    lastBotIntegrationRevisionCounter = Math.max(
      lastBotIntegrationRevisionCounter,
      record.revision,
    );
    return record;
  } catch (err) {
    if (isFirestorePermissionDeniedError(err)) {
      markCloudVaultPermissionDenied(BOT_INTEGRATION_VAULT_PATH, uid);
      logFirestorePermissionWarningOnce(err, OperationType.GET, BOT_INTEGRATION_VAULT_PATH);
      return null;
    }
    console.warn(
      `[Firestore] Falha ao ler ${BOT_INTEGRATION_VAULT_PATH} — usando fallback do servidor:`,
      err,
    );
    return null;
  }
}

export async function restoreBotIntegrationFromCloud(
  authHeaders: Record<string, string>,
  cloudRecord?: CloudBotIntegrationRecord,
): Promise<{restored: boolean; signature?: string; error?: string}> {
  const saved = cloudRecord || (await readBotIntegrationFromCloud());
  if (!saved) return {restored: false};

  try {
    const res = await fetch('/api/admin/bot-integration/cloud-restore', {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        whatsappPhone: saved.whatsappPhone,
        whatsappGroupName: saved.whatsappGroupName,
        whatsappWebhookUrl: saved.whatsappWebhookUrl,
        scanIntervalSec: saved.scanIntervalSec,
        whatsappTemplate: saved.whatsappTemplate,
        autoDispatchWhatsApp: saved.autoDispatchWhatsApp,
        telegramGroupEnabled: saved.telegramGroupEnabled,
        telegramBotToken: saved.telegramBotToken,
        telegramChatId: saved.telegramChatId,
        telegramGroupName: saved.telegramGroupName,
      }),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      integration?: CloudBotIntegrationSnapshot;
      error?: string;
    };
    if (!res.ok || !data.ok) {
      return {restored: false, error: data.error || `HTTP ${res.status}`};
    }
    const signature = computeBotIntegrationSignature(data.integration || saved);
    lastBotIntegrationSavedSignature = signature;
    return {restored: true, signature};
  } catch (err) {
    return {
      restored: false,
      error:
        err instanceof Error
          ? err.message
          : 'Erro ao restaurar configurações de WhatsApp/Telegram da nuvem.',
    };
  }
}
