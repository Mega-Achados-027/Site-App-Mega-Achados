import {initializeApp} from 'firebase/app';
import {GoogleAuthProvider, getAuth} from 'firebase/auth';
import {doc, getDocFromServer, getFirestore} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({prompt: 'select_account'});

export const ADMIN_BOOTSTRAP_EMAIL = 'heitormodder_yt@hotmail.com';

export const ADMIN_BOOTSTRAP_UIDS = ['FkrKVdFyaQQTyDJBDezCPeZUypy1'] as const;

const ADMIN_UID_SET = new Set<string>(ADMIN_BOOTSTRAP_UIDS);

export function isTrustedAdminUid(uid?: string | null): boolean {
  const normalized = String(uid || '').trim();
  return normalized.length > 0 && ADMIN_UID_SET.has(normalized);
}

export const DEFAULT_ADMIN_EMAILS = [
  'heitormodder_yt@hotmail.com',
  'paulogabrielcm26@gmail.com',
  'heitor.cmonteiro1@gmail.com',
] as const;

const envAdminEmails = String(import.meta.env.VITE_ADMIN_EMAILS || '')
  .split(/[,;\s]+/)
  .map((email) => email.trim().toLowerCase())
  .filter((email) => email.length >= 3 && email.includes('@'));

export const ADMIN_EMAILS: readonly string[] = Array.from(
  new Set<string>([...DEFAULT_ADMIN_EMAILS, ...envAdminEmails]),
);

const ADMIN_EMAIL_SET = new Set<string>(ADMIN_EMAILS);

export function isAdminEmail(email?: string | null): boolean {
  const normalized = String(email || '').trim().toLowerCase();
  return normalized.length >= 3 && ADMIN_EMAIL_SET.has(normalized);
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function isFirestorePermissionDeniedError(error: unknown): boolean {
  if (!error) return false;
  const code =
    typeof (error as {code?: unknown})?.code === 'string'
      ? (error as {code: string}).code.toLowerCase()
      : '';
  if (code === 'permission-denied' || code === 'firestore/permission-denied') {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return /missing or insufficient permissions|permission-denied|permission_denied/i.test(msg);
}

const warnedPermissionKeys = new Set<string>();

export function buildFirestoreErrorInfo(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): FirestoreErrorInfo {
  return {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
}

export function logFirestorePermissionWarningOnce(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): void {
  const uid = auth.currentUser?.uid || 'anon';
  const key = `${uid}:${operationType}:${path || 'unknown'}`;
  if (warnedPermissionKeys.has(key)) return;
  warnedPermissionKeys.add(key);
  const errInfo = buildFirestoreErrorInfo(error, operationType, path);
  console.warn(
    `[Firestore] Permissão insuficiente em ${path || 'coleção'} (${operationType}) — usando fallback do servidor sem repetir tentativas:`,
    JSON.stringify(errInfo),
  );
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const errInfo = buildFirestoreErrorInfo(error, operationType, path);
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

void testConnection();
