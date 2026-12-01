import {useEffect, useRef} from 'react';
import {useAuth} from '../contexts/AuthContext.tsx';
import {auth} from '../firebase.ts';
import {
  restoreMlSessionFromCloud,
  restoreWhatsappSessionFromCloud,
  saveMlSessionToCloud,
  saveWhatsappSessionToCloud,
} from '../utils/cloudSessionVault.ts';

/**
 * Automatically keeps the admin's WhatsApp QR session and Mercado Livre Link Builder
 * session permanently backed up in Firestore and silently restored whenever an
 * ephemeral server container (like Render Free Tier) restarts or wakes from sleep.
 */
export function useCloudSessionSync() {
  const {isAdmin, authReady, getAdminAuthHeaders} = useAuth();
  const lastWaRestoredBootIdRef = useRef<string | null>(null);
  const lastMlRestoredBootIdRef = useRef<string | null>(null);
  const lastBackedUpWaRevisionRef = useRef<number>(0);
  const lastBackedUpWaBootIdRef = useRef<string | null>(null);
  const backedUpMlBootIdRef = useRef<string | null>(null);
  const syncInFlightRef = useRef(false);
  const lastSyncStartRef = useRef(0);

  useEffect(() => {
    if (!authReady || !isAdmin || !auth.currentUser?.emailVerified) {
      lastWaRestoredBootIdRef.current = null;
      lastMlRestoredBootIdRef.current = null;
      lastBackedUpWaRevisionRef.current = 0;
      lastBackedUpWaBootIdRef.current = null;
      backedUpMlBootIdRef.current = null;
      return;
    }

    let cancelled = false;

    const runSync = async (forceCheck = false) => {
      if (cancelled || syncInFlightRef.current) return;
      const now = Date.now();
      if (!forceCheck && now - lastSyncStartRef.current < 4_000) return;
      syncInFlightRef.current = true;
      lastSyncStartRef.current = now;

      try {
        const headers = await getAdminAuthHeaders();
        if (cancelled || !headers.Authorization) return;

        // 1. Check WhatsApp status first to obtain the current serverBootId (changes on every Render restart)
        let currentBootId = 'default-boot';
        try {
          const waRes = await fetch('/api/admin/whatsapp-direct/status', {headers});
          if (waRes.ok && !cancelled) {
            const waStatus = (await waRes.json()) as {
              status?: string;
              connected?: boolean;
              hasLocalSession?: boolean;
              sessionRevision?: number;
              serverBootId?: string;
            };
            if (waStatus.serverBootId) {
              currentBootId = waStatus.serverBootId;
            }

            const needsCloudRestore =
              !waStatus.connected &&
              waStatus.status !== 'connecting' &&
              waStatus.status !== 'qr_ready' &&
              !waStatus.hasLocalSession;

            if (needsCloudRestore && lastWaRestoredBootIdRef.current !== currentBootId) {
              const restored = await restoreWhatsappSessionFromCloud(headers);
              if (!cancelled) {
                if (restored.restored) {
                  lastWaRestoredBootIdRef.current = currentBootId;
                  window.dispatchEvent(new CustomEvent('megaachados:whatsapp-session-restored'));
                } else if (!restored.error) {
                  // No cloud backup exists in Firestore for this boot
                  lastWaRestoredBootIdRef.current = currentBootId;
                }
              }
            } else if (
              waStatus.connected &&
              (lastBackedUpWaBootIdRef.current !== currentBootId ||
                (waStatus.sessionRevision || 1) > lastBackedUpWaRevisionRef.current)
            ) {
              const saved = await saveWhatsappSessionToCloud(headers);
              if (!cancelled && saved.ok) {
                lastBackedUpWaBootIdRef.current = currentBootId;
                lastBackedUpWaRevisionRef.current = saved.revision || waStatus.sessionRevision || 1;
              }
            }
          }
        } catch {
          // Transient error (e.g. Render still booting / 502) — do NOT lock out restore so next tick retries!
        }

        // 2. Mercado Livre Link Builder session
        try {
          const mlRes = await fetch('/api/admin/mercadolivre-session', {headers});
          if (mlRes.ok && !cancelled) {
            const mlStatus = (await mlRes.json()) as {connected?: boolean};
            if (!mlStatus.connected && lastMlRestoredBootIdRef.current !== currentBootId) {
              const restoredMl = await restoreMlSessionFromCloud(headers);
              if (!cancelled && (restoredMl.restored || !restoredMl.error)) {
                lastMlRestoredBootIdRef.current = currentBootId;
              }
            } else if (mlStatus.connected && backedUpMlBootIdRef.current !== currentBootId) {
              const saved = await saveMlSessionToCloud(headers);
              if (!cancelled && saved.ok) {
                backedUpMlBootIdRef.current = currentBootId;
              }
            }
          }
        } catch {
          // Non-fatal ML sync check
        }
      } catch {
        // Ignore transient sync error
      } finally {
        syncInFlightRef.current = false;
      }
    };

    void runSync(true);

    const handleVisibilityOrOnline = () => {
      if (document.visibilityState === 'hidden') return;
      void runSync(false);
    };

    window.addEventListener('focus', handleVisibilityOrOnline);
    window.addEventListener('online', handleVisibilityOrOnline);
    document.addEventListener('visibilitychange', handleVisibilityOrOnline);

    // Periodic sync every 45s while admin has the site open so rotated Signal keys stay saved & Render restarts auto-recover
    const interval = window.setInterval(() => {
      void runSync(false);
    }, 45_000);

    return () => {
      cancelled = true;
      window.removeEventListener('focus', handleVisibilityOrOnline);
      window.removeEventListener('online', handleVisibilityOrOnline);
      document.removeEventListener('visibilitychange', handleVisibilityOrOnline);
      window.clearInterval(interval);
    };
  }, [authReady, isAdmin, getAdminAuthHeaders]);
}
