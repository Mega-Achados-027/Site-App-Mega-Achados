import {deleteDoc, doc, getDoc, serverTimestamp, setDoc} from 'firebase/firestore';
import {OperationType, auth, db, handleFirestoreError} from '../firebase.ts';

const WA_VAULT_PATH = 'whatsappSessionVault/primary';
const ML_VAULT_PATH = 'mlSessionVault/primary';
const WA_BUNDLE_RE = /^WA[ZE]1:[A-Za-z0-9+/=]+$/;
const ML_BUNDLE_RE = /^ML[ZE]1:[A-Za-z0-9+/=]+$/;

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

function getVerifiedAdminUid(): string | null {
  const user = auth.currentUser;
  if (!user || !user.emailVerified || !user.uid) return null;
  return user.uid;
}

export async function saveWhatsappSessionToCloud(
  authHeaders: Record<string, string>,
  overrides?: {groupJid?: string; groupName?: string},
): Promise<{ok: boolean; revision?: number; error?: string}> {
  const uid = getVerifiedAdminUid();
  if (!uid) return {ok: false, error: 'Sessão Firebase Admin não verificada.'};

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

    const payload = {
      sessionBundle: bundle,
      connectedPhone: String(data.connectedPhone || '').trim().slice(0, 24),
      connectedName: String(data.connectedName || '').trim().slice(0, 100),
      groupJid: String(overrides?.groupJid ?? data.groupJid ?? '').trim().slice(0, 120),
      groupName: String(overrides?.groupName ?? data.groupName ?? '').trim().slice(0, 120),
      revision: Math.max(1, Math.min(1_000_000_000, Number(data.revision) || 1)),
      updatedByUid: uid,
      updatedAt: serverTimestamp(),
    };

    try {
      await setDoc(doc(db, 'whatsappSessionVault', 'primary'), payload);
    } catch (err) {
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
  if (!uid) return null;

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
    handleFirestoreError(err, OperationType.GET, WA_VAULT_PATH);
    return null;
  }
}

export async function restoreWhatsappSessionFromCloud(
  authHeaders: Record<string, string>,
  options?: {force?: boolean},
): Promise<{restored: boolean; incompatiblePurged?: boolean; groupJid?: string; error?: string}> {
  const saved = await readWhatsappSessionFromCloud();
  if (!saved) return {restored: false};

  try {
    const res = await fetch('/api/admin/whatsapp-direct/restore-session', {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        bundle: saved.sessionBundle,
        groupJid: saved.groupJid,
        groupName: saved.groupName,
        force: Boolean(options?.force),
      }),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      incompatibleBundle?: boolean;
      error?: string;
    };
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
          error:
            'O backup antigo na nuvem estava com criptografia incompatível e foi limpo automaticamente. Um novo QR Code já está sendo preparado.',
        };
      }
      return {restored: false, error: errMsg};
    }
    return {restored: true, groupJid: saved.groupJid};
  } catch (err) {
    return {
      restored: false,
      error: err instanceof Error ? err.message : 'Erro ao restaurar WhatsApp da nuvem.',
    };
  }
}

export async function clearWhatsappSessionFromCloud(): Promise<void> {
  const uid = getVerifiedAdminUid();
  if (!uid) return;
  try {
    await deleteDoc(doc(db, 'whatsappSessionVault', 'primary'));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, WA_VAULT_PATH);
  }
}

export async function saveMlSessionToCloud(
  authHeaders: Record<string, string>,
): Promise<{ok: boolean; error?: string}> {
  const uid = getVerifiedAdminUid();
  if (!uid) return {ok: false, error: 'Sessão Firebase Admin não verificada.'};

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

export async function readMlSessionFromCloud(): Promise<CloudMlBackupRecord | null> {
  const uid = getVerifiedAdminUid();
  if (!uid) return null;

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
    handleFirestoreError(err, OperationType.GET, ML_VAULT_PATH);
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
  if (!uid) return;
  try {
    await deleteDoc(doc(db, 'mlSessionVault', 'primary'));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, ML_VAULT_PATH);
  }
}
