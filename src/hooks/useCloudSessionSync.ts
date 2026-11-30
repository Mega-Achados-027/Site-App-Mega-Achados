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
  const attemptedInitialRestoreRef = useRef(false);
  const lastBackedUpWaRevisionRef = useRef<number>(0);
  const backedUpMlSessionRef = useRef(false);

  useEffect(() => {
    if (!authReady || !isAdmin || !auth.currentUser?.emailVerified) {
      attemptedInitialRestoreRef.current = false;
      lastBackedUpWaRevisionRef.current = 0;
      backedUpMlSessionRef.current = false;
      return;
    }

    let cancelled = false;

    const runSync = async () => {
      try {
        const headers = await getAdminAuthHeaders();
        if (cancelled || !headers.Authorization) return;

        // 1. Mercado Livre Link Builder session (restore first so official shortlinks are ready before WhatsApp dispatches!)
        try {
          const mlRes = await fetch('/api/admin/mercadolivre-session', {headers});
          if (mlRes.ok && !cancelled) {
            const mlStatus = (await mlRes.json()) as {connected?: boolean};
            if (!mlStatus.connected && !attemptedInitialRestoreRef.current) {
              await restoreMlSessionFromCloud(headers);
            } else if (mlStatus.connected && !backedUpMlSessionRef.current) {
              const saved = await saveMlSessionToCloud(headers);
              if (saved.ok) {
                backedUpMlSessionRef.current = true;
              }
            }
          }
        } catch {
          // Non-fatal ML sync check
        }

        // 2. Direct WhatsApp QR session
        try {
          const waRes = await fetch('/api/admin/whatsapp-direct/status', {headers});
          if (waRes.ok && !cancelled) {
            const waStatus = (await waRes.json()) as {
              status?: string;
              connected?: boolean;
              hasLocalSession?: boolean;
              sessionRevision?: number;
            };

            if (
              !waStatus.connected &&
              waStatus.status !== 'connecting' &&
              !waStatus.hasLocalSession &&
              !attemptedInitialRestoreRef.current
            ) {
              await restoreWhatsappSessionFromCloud(headers);
            } else if (
              waStatus.connected &&
              (waStatus.sessionRevision || 1) > lastBackedUpWaRevisionRef.current
            ) {
              const saved = await saveWhatsappSessionToCloud(headers);
              if (saved.ok && saved.revision) {
                lastBackedUpWaRevisionRef.current = saved.revision;
              }
            }
          }
        } catch {
          // Non-fatal WhatsApp sync check
        }

        attemptedInitialRestoreRef.current = true;
      } catch {
        // Ignore transient sync error
      }
    };

    void runSync();

    // Gentle periodic sync every 90s while admin has the site open so rotated Signal keys stay saved in Firestore
    const interval = window.setInterval(() => {
      void runSync();
    }, 90_000);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [authReady, isAdmin, getAdminAuthHeaders]);
}
