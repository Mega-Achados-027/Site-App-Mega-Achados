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
  const lastWaAutoHealMsRef = useRef<number>(0);
  const localHealAttemptsRef = useRef<number>(0);
  const noCloudBackupBootIdRef = useRef<string | null>(null);
  const lastMlRestoredBootIdRef = useRef<string | null>(null);
  const lastBackedUpWaRevisionRef = useRef<number>(0);
  const lastBackedUpWaBootIdRef = useRef<string | null>(null);
  const backedUpMlBootIdRef = useRef<string | null>(null);
  const syncInFlightRef = useRef(false);
  const lastSyncStartRef = useRef(0);

  useEffect(() => {
    if (!authReady || !isAdmin || !auth.currentUser?.emailVerified) {
      lastWaAutoHealMsRef.current = 0;
      localHealAttemptsRef.current = 0;
      noCloudBackupBootIdRef.current = null;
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
      if (!forceCheck && now - lastSyncStartRef.current < 3_500) return;
      syncInFlightRef.current = true;
      lastSyncStartRef.current = now;

      try {
        const headers = await getAdminAuthHeaders();
        if (cancelled || !headers.Authorization) return;

        // 1. Check WhatsApp status first to obtain the current serverBootId & auto-heal any unexpected drop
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

            if (waStatus.connected) {
              localHealAttemptsRef.current = 0;
              noCloudBackupBootIdRef.current = null;
              try {
                sessionStorage.removeItem('megaachados:wa-manual-disconnect');
              } catch {
                // Ignore storage error
              }

              if (
                lastBackedUpWaBootIdRef.current !== currentBootId ||
                (waStatus.sessionRevision || 1) > lastBackedUpWaRevisionRef.current
              ) {
                const saved = await saveWhatsappSessionToCloud(headers);
                if (!cancelled && saved.ok) {
                  lastBackedUpWaBootIdRef.current = currentBootId;
                  lastBackedUpWaRevisionRef.current =
                    saved.revision || waStatus.sessionRevision || 1;
                }
              }
            } else {
              let isManualDisconnect = false;
              try {
                isManualDisconnect =
                  sessionStorage.getItem('megaachados:wa-manual-disconnect') === '1';
              } catch {
                // Ignore storage error
              }

              const isIdleDisconnected =
                !isManualDisconnect &&
                !waStatus.connected &&
                waStatus.status !== 'connecting' &&
                waStatus.status !== 'qr_ready';

              const canAttemptHealNow =
                isIdleDisconnected && Date.now() - lastWaAutoHealMsRef.current >= 15_000;

              if (canAttemptHealNow) {
                lastWaAutoHealMsRef.current = Date.now();
                let healedViaLocal = false;

                // Step A: If the server already has a saved local session on disk, trigger automatic reconnect first
                if (waStatus.hasLocalSession && localHealAttemptsRef.current < 1) {
                  localHealAttemptsRef.current += 1;
                  try {
                    const connectRes = await fetch('/api/admin/whatsapp-direct/connect', {
                      method: 'POST',
                      headers: {
                        ...headers,
                        'Content-Type': 'application/json',
                      },
                      body: JSON.stringify({forceFresh: false}),
                    });
                    if (connectRes.ok) {
                      const connectData = (await connectRes.json()) as {
                        connected?: boolean;
                        status?: string;
                      };
                      if (connectData.connected || connectData.status === 'connecting') {
                        healedViaLocal = true;
                        window.dispatchEvent(
                          new CustomEvent('megaachados:whatsapp-session-restored'),
                        );
                      }
                    }
                  } catch {
                    // Fall through to cloud backup restore
                  }
                }

                // Step B: If local session was missing or failed to reconnect, automatically restore the last synchronized cloud session!
                if (
                  !healedViaLocal &&
                  noCloudBackupBootIdRef.current !== currentBootId
                ) {
                  localHealAttemptsRef.current = 0;
                  const restored = await restoreWhatsappSessionFromCloud(headers, {force: true});
                  if (!cancelled) {
                    if (restored.restored) {
                      window.dispatchEvent(
                        new CustomEvent('megaachados:whatsapp-session-restored'),
                      );
                    } else if (!restored.error && !waStatus.hasLocalSession) {
                      // No cloud backup exists in Firestore yet
                      noCloudBackupBootIdRef.current = currentBootId;
                    }
                  }
                }
              }
            }
          }
        } catch {
          // Transient error (e.g. Render still booting / 502) — next tick will retry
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
                if (restoredMl.restored) {
                  void fetch('/api/admin/mercadolivre-session/sync-deals', {
                    method: 'POST',
                    headers,
                  }).catch(() => {});
                }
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

    // Periodic sync every 20s while admin has the site open so rotated Signal keys stay saved & any drop auto-recovers fast
    const interval = window.setInterval(() => {
      void runSync(false);
    }, 20_000);

    return () => {
      cancelled = true;
      window.removeEventListener('focus', handleVisibilityOrOnline);
      window.removeEventListener('online', handleVisibilityOrOnline);
      document.removeEventListener('visibilitychange', handleVisibilityOrOnline);
      window.clearInterval(interval);
    };
  }, [authReady, isAdmin, getAdminAuthHeaders]);
}
