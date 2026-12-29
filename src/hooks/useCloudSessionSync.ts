import {useEffect, useRef} from 'react';
import {useAuth} from '../contexts/AuthContext.tsx';
import {auth, isTrustedAdminUid} from '../firebase.ts';
import type {
  WhatsappChannelMirrorConfig,
  WhatsappGroupMirrorConfig,
} from '../types.ts';
import type {CloudBotIntegrationSnapshot} from '../utils/cloudSessionVault.ts';

/**
 * Automatically keeps the admin's WhatsApp QR session, Mercado Livre Link Builder
 * session, and Group/Channel Mirror configs backed up in Firestore and silently
 * restored whenever an ephemeral server container restarts or wakes from sleep.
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
  const syncedMirrorBootIdRef = useRef<string | null>(null);
  const restoredGroupJidBootIdRef = useRef<string | null>(null);
  const lastMirrorSignatureRef = useRef<string | null>(null);
  const syncedIntegrationBootIdRef = useRef<string | null>(null);
  const lastIntegrationSignatureRef = useRef<string | null>(null);
  const lastBootIdRef = useRef<string>('default-boot');
  const syncInFlightRef = useRef(false);
  const lastSyncStartRef = useRef(0);

  useEffect(() => {
    const canUseCloudVault = Boolean(
      authReady &&
        isAdmin &&
        auth.currentUser &&
        (auth.currentUser.emailVerified || isTrustedAdminUid(auth.currentUser.uid)),
    );
    if (!canUseCloudVault) {
      lastWaAutoHealMsRef.current = 0;
      localHealAttemptsRef.current = 0;
      noCloudBackupBootIdRef.current = null;
      lastMlRestoredBootIdRef.current = null;
      lastBackedUpWaRevisionRef.current = 0;
      lastBackedUpWaBootIdRef.current = null;
      backedUpMlBootIdRef.current = null;
      syncedMirrorBootIdRef.current = null;
      restoredGroupJidBootIdRef.current = null;
      lastMirrorSignatureRef.current = null;
      syncedIntegrationBootIdRef.current = null;
      lastIntegrationSignatureRef.current = null;
      return;
    }

    let cancelled = false;

    const handleMirrorSyncedEvent = (event: Event) => {
      const detail = (event as CustomEvent<{signature?: string}>).detail;
      if (detail?.signature) {
        lastMirrorSignatureRef.current = detail.signature;
      }
      syncedMirrorBootIdRef.current = lastBootIdRef.current;
    };

    const handleIntegrationSyncedEvent = (event: Event) => {
      const detail = (event as CustomEvent<{signature?: string}>).detail;
      if (detail?.signature) {
        lastIntegrationSignatureRef.current = detail.signature;
      }
      syncedIntegrationBootIdRef.current = lastBootIdRef.current;
    };

    window.addEventListener('megaachados:mirror-cloud-synced', handleMirrorSyncedEvent);
    window.addEventListener(
      'megaachados:bot-integration-cloud-synced',
      handleIntegrationSyncedEvent,
    );

    const runSync = async (forceCheck = false) => {
      if (cancelled || syncInFlightRef.current) return;
      const now = Date.now();
      if (!forceCheck && now - lastSyncStartRef.current < 3_500) return;
      syncInFlightRef.current = true;
      lastSyncStartRef.current = now;

      try {
        const headers = await getAdminAuthHeaders();
        if (cancelled || !headers.Authorization) return;

        const {
          computeBotIntegrationSignature,
          computeMirrorConfigSignature,
          countResolvedMirrorJids,
          isBotIntegrationDefault,
          isCloudVaultPermissionDenied,
          isMirrorConfigDefault,
          readBotIntegrationFromCloud,
          readWhatsappMirrorFromCloud,
          readWhatsappSessionFromCloud,
          restoreBotIntegrationFromCloud,
          restoreMlSessionFromCloud,
          restoreWhatsappMirrorFromCloud,
          restoreWhatsappSessionFromCloud,
          saveBotIntegrationToCloud,
          saveMlSessionToCloud,
          saveWhatsappMirrorToCloud,
          saveWhatsappSessionToCloud,
        } = await import('../utils/cloudSessionVault.ts');
        if (cancelled) return;

        // 1. Check WhatsApp status first to obtain the current serverBootId & auto-heal any unexpected drop
        let currentBootId = 'default-boot';
        try {
          const waRes = await fetch('/api/admin/whatsapp-direct/status', {headers});
          if (waRes.ok && !cancelled) {
            const waStatus = (await waRes.json()) as {
              status?: string;
              connected?: boolean;
              hasLocalSession?: boolean;
              requiresQrPairing?: boolean;
              autoConnectPaused?: boolean;
              sessionRevision?: number;
              groupJid?: string;
              groupName?: string;
              serverBootId?: string;
              lastError?: string | null;
            };
            if (waStatus.serverBootId) {
              currentBootId = waStatus.serverBootId;
            }
            lastBootIdRef.current = currentBootId;

            if (waStatus.connected) {
              localHealAttemptsRef.current = 0;
              noCloudBackupBootIdRef.current = null;
              try {
                sessionStorage.removeItem('megaachados:wa-manual-disconnect');
              } catch {
                // Ignore storage error
              }

              // Even when WhatsApp auto-reconnected on boot, the server state may have an empty whatsappGroupJid
              if (
                !String(waStatus.groupJid || '').trim() &&
                restoredGroupJidBootIdRef.current !== currentBootId
              ) {
                restoredGroupJidBootIdRef.current = currentBootId;
                const [cloudWa, cloudMirror] = await Promise.all([
                  readWhatsappSessionFromCloud().catch(() => null),
                  readWhatsappMirrorFromCloud().catch(() => null),
                ]);
                const recoveredGroupJid = String(
                  cloudWa?.groupJid || cloudMirror?.targetGroupJid || '',
                ).trim();
                const recoveredGroupName = String(
                  cloudWa?.groupName || cloudMirror?.targetGroupName || '',
                ).trim();
                if (!cancelled && recoveredGroupJid) {
                  try {
                    const putRes = await fetch('/api/bot', {
                      method: 'PUT',
                      headers: {
                        ...headers,
                        'Content-Type': 'application/json',
                      },
                      body: JSON.stringify({
                        whatsappGroupJid: recoveredGroupJid,
                        ...(recoveredGroupName ? {whatsappGroupName: recoveredGroupName} : {}),
                      }),
                    });
                    if (putRes.ok && !cancelled) {
                      window.dispatchEvent(
                        new CustomEvent('megaachados:whatsapp-session-restored'),
                      );
                    }
                  } catch {
                    // Will retry on next tick if transient
                    restoredGroupJidBootIdRef.current = null;
                  }
                }
              }

              if (
                !isCloudVaultPermissionDenied('whatsappSessionVault/primary') &&
                (lastBackedUpWaBootIdRef.current !== currentBootId ||
                  (waStatus.sessionRevision || 1) > lastBackedUpWaRevisionRef.current)
              ) {
                const saved = await saveWhatsappSessionToCloud(headers);
                if (!cancelled && (saved.ok || saved.permissionDenied)) {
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

              if (
                waStatus.requiresQrPairing ||
                /\b401\b|loggedOut/i.test(String(waStatus.lastError || ''))
              ) {
                noCloudBackupBootIdRef.current = currentBootId;
              }

              const isIdleDisconnected =
                !isManualDisconnect &&
                !waStatus.requiresQrPairing &&
                !waStatus.autoConnectPaused &&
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
                    if (connectRes.status === 401) {
                      noCloudBackupBootIdRef.current = currentBootId;
                      healedViaLocal = true;
                    } else if (connectRes.ok) {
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
                    } else if (
                      restored.expired401 ||
                      restored.noSession ||
                      (!restored.error && !waStatus.hasLocalSession)
                    ) {
                      // No valid cloud backup exists (or expired with 401 and purged)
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
        if (!isCloudVaultPermissionDenied('mlSessionVault/primary')) {
          try {
            const mlRes = await fetch('/api/admin/mercadolivre-session', {headers});
            if (mlRes.ok && !cancelled) {
              const mlStatus = (await mlRes.json()) as {connected?: boolean};
              if (!mlStatus.connected && lastMlRestoredBootIdRef.current !== currentBootId) {
                const restoredMl = await restoreMlSessionFromCloud(headers);
                if (
                  !cancelled &&
                  (restoredMl.restored ||
                    !restoredMl.error ||
                    isCloudVaultPermissionDenied('mlSessionVault/primary'))
                ) {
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
                if (!cancelled && (saved.ok || saved.permissionDenied)) {
                  backedUpMlBootIdRef.current = currentBootId;
                }
              }
            }
          } catch {
            // Non-fatal ML sync check
          }
        }

        // 3. WhatsApp Group & Channel Mirror Configs (once per serverBootId, never looping on permission-denied)
        if (
          !cancelled &&
          syncedMirrorBootIdRef.current !== currentBootId &&
          !isCloudVaultPermissionDenied('whatsappMirrorVault/primary')
        ) {
          try {
            const mirrorStateRes = await fetch('/api/admin/whatsapp-mirror/cloud-state', {headers});
            if (mirrorStateRes.ok && !cancelled) {
              const serverState = (await mirrorStateRes.json()) as {
                serverBootId?: string;
                mirrorUpdatedOnServer?: boolean;
                hasPendingMatches?: boolean;
                groupMirror?: WhatsappGroupMirrorConfig;
                channelMirror?: WhatsappChannelMirrorConfig;
                targetGroupJid?: string;
                targetGroupName?: string;
              };
              const effectiveBootId = serverState.serverBootId || currentBootId;
              lastBootIdRef.current = effectiveBootId;

              if (serverState.groupMirror && serverState.channelMirror) {
                const serverSnapshot = {
                  groupMirror: serverState.groupMirror,
                  channelMirror: serverState.channelMirror,
                  targetGroupJid: serverState.targetGroupJid || '',
                  targetGroupName: serverState.targetGroupName || '',
                };
                const serverIsDefault = isMirrorConfigDefault(
                  serverSnapshot.groupMirror,
                  serverSnapshot.channelMirror,
                );
                const serverResolvedCount = countResolvedMirrorJids(
                  serverSnapshot.groupMirror,
                  serverSnapshot.channelMirror,
                );
                const serverSig = computeMirrorConfigSignature(serverSnapshot);

                const cloudRecord = await readWhatsappMirrorFromCloud();
                if (!cancelled) {
                  if (isCloudVaultPermissionDenied('whatsappMirrorVault/primary')) {
                    syncedMirrorBootIdRef.current = effectiveBootId;
                    lastMirrorSignatureRef.current = serverSig;
                  } else if (cloudRecord) {
                    const cloudIsDefault = isMirrorConfigDefault(
                      cloudRecord.groupMirror,
                      cloudRecord.channelMirror,
                    );
                    const cloudResolvedCount = countResolvedMirrorJids(
                      cloudRecord.groupMirror,
                      cloudRecord.channelMirror,
                    );
                    const cloudSig = computeMirrorConfigSignature(cloudRecord);

                    const missingServerTargetGroup =
                      !serverSnapshot.targetGroupJid && Boolean(cloudRecord.targetGroupJid);
                    const cloudHasMoreResolvedJids =
                      !serverState.mirrorUpdatedOnServer &&
                      cloudResolvedCount > serverResolvedCount;

                    if (
                      !serverState.mirrorUpdatedOnServer &&
                      ((serverIsDefault && !cloudIsDefault) ||
                        cloudHasMoreResolvedJids ||
                        missingServerTargetGroup)
                    ) {
                      const restored = await restoreWhatsappMirrorFromCloud(headers, cloudRecord);
                      if (!cancelled && restored.restored) {
                        syncedMirrorBootIdRef.current = effectiveBootId;
                        lastMirrorSignatureRef.current = restored.signature || cloudSig;
                      }
                    } else if (!serverState.mirrorUpdatedOnServer && missingServerTargetGroup) {
                      const restored = await restoreWhatsappMirrorFromCloud(headers, {
                        ...cloudRecord,
                        groupMirror: serverSnapshot.groupMirror,
                        channelMirror: serverSnapshot.channelMirror,
                        targetGroupJid: cloudRecord.targetGroupJid,
                        targetGroupName:
                          cloudRecord.targetGroupName || serverSnapshot.targetGroupName,
                      });
                      if (!cancelled && restored.restored) {
                        syncedMirrorBootIdRef.current = effectiveBootId;
                        lastMirrorSignatureRef.current = restored.signature || cloudSig;
                      }
                    } else if (
                      (serverState.mirrorUpdatedOnServer ||
                        serverResolvedCount > cloudResolvedCount ||
                        (Boolean(serverSnapshot.targetGroupJid) && !cloudRecord.targetGroupJid)) &&
                      cloudSig !== serverSig &&
                      lastMirrorSignatureRef.current !== serverSig
                    ) {
                      const saved = await saveWhatsappMirrorToCloud(headers, serverSnapshot);
                      if (!cancelled && (saved.ok || saved.permissionDenied)) {
                        syncedMirrorBootIdRef.current = effectiveBootId;
                        lastMirrorSignatureRef.current = saved.signature || serverSig;
                      }
                    } else {
                      syncedMirrorBootIdRef.current = effectiveBootId;
                      lastMirrorSignatureRef.current = cloudSig;
                    }
                  } else if (
                    !serverIsDefault ||
                    serverResolvedCount > 0 ||
                    Boolean(serverSnapshot.targetGroupJid)
                  ) {
                    const saved = await saveWhatsappMirrorToCloud(headers, serverSnapshot);
                    if (!cancelled && (saved.ok || saved.permissionDenied)) {
                      syncedMirrorBootIdRef.current = effectiveBootId;
                      lastMirrorSignatureRef.current = saved.signature || serverSig;
                    }
                  } else {
                    syncedMirrorBootIdRef.current = effectiveBootId;
                    lastMirrorSignatureRef.current = serverSig;
                  }
                }
              }
            }
          } catch {
            // Non-fatal mirror sync check — keep server fallback state
            if (isCloudVaultPermissionDenied('whatsappMirrorVault/primary')) {
              syncedMirrorBootIdRef.current = currentBootId;
            }
          }
        }

        // 4. WhatsApp Exclusive & Telegram Integration Configs (once per serverBootId, never looping on permission-denied)
        if (
          !cancelled &&
          syncedIntegrationBootIdRef.current !== currentBootId &&
          !isCloudVaultPermissionDenied('botIntegrationVault/primary')
        ) {
          try {
            const integrationRes = await fetch('/api/admin/bot-integration/cloud-state', {
              headers,
            });
            if (integrationRes.ok && !cancelled) {
              const serverData = (await integrationRes.json()) as {
                ok?: boolean;
                serverBootId?: string;
                integrationUpdatedOnServer?: boolean;
                integration?: CloudBotIntegrationSnapshot;
              };
              const effectiveBootId = serverData.serverBootId || currentBootId;
              lastBootIdRef.current = effectiveBootId;

              if (serverData.integration) {
                const serverSnap = serverData.integration;
                const serverIsDefault = isBotIntegrationDefault(serverSnap);
                const serverSig = computeBotIntegrationSignature(serverSnap);
                const cloudRecord = await readBotIntegrationFromCloud();

                if (!cancelled) {
                  if (isCloudVaultPermissionDenied('botIntegrationVault/primary')) {
                    syncedIntegrationBootIdRef.current = effectiveBootId;
                    lastIntegrationSignatureRef.current = serverSig;
                  } else if (cloudRecord) {
                    const cloudIsDefault = isBotIntegrationDefault(cloudRecord);
                    const cloudSig = computeBotIntegrationSignature(cloudRecord);
                    const serverMissingTelegram =
                      !serverSnap.telegramBotToken && Boolean(cloudRecord.telegramBotToken);
                    const serverMissingTelegramChat =
                      !serverSnap.telegramChatId && Boolean(cloudRecord.telegramChatId);

                    if (
                      !serverData.integrationUpdatedOnServer &&
                      ((serverIsDefault && !cloudIsDefault) ||
                        serverMissingTelegram ||
                        serverMissingTelegramChat)
                    ) {
                      const restored = await restoreBotIntegrationFromCloud(headers, cloudRecord);
                      if (!cancelled && restored.restored) {
                        syncedIntegrationBootIdRef.current = effectiveBootId;
                        lastIntegrationSignatureRef.current = restored.signature || cloudSig;
                      }
                    } else if (
                      (serverData.integrationUpdatedOnServer ||
                        (!serverIsDefault && cloudIsDefault) ||
                        (Boolean(serverSnap.telegramBotToken) && !cloudRecord.telegramBotToken)) &&
                      cloudSig !== serverSig &&
                      lastIntegrationSignatureRef.current !== serverSig
                    ) {
                      const saved = await saveBotIntegrationToCloud(headers, serverSnap);
                      if (!cancelled && (saved.ok || saved.permissionDenied)) {
                        syncedIntegrationBootIdRef.current = effectiveBootId;
                        lastIntegrationSignatureRef.current = saved.signature || serverSig;
                      }
                    } else {
                      syncedIntegrationBootIdRef.current = effectiveBootId;
                      lastIntegrationSignatureRef.current = cloudSig;
                    }
                  } else if (!serverIsDefault) {
                    const saved = await saveBotIntegrationToCloud(headers, serverSnap);
                    if (!cancelled && (saved.ok || saved.permissionDenied)) {
                      syncedIntegrationBootIdRef.current = effectiveBootId;
                      lastIntegrationSignatureRef.current = saved.signature || serverSig;
                    }
                  } else {
                    syncedIntegrationBootIdRef.current = effectiveBootId;
                    lastIntegrationSignatureRef.current = serverSig;
                  }
                }
              }
            }
          } catch {
            // Non-fatal integration sync check — keep server fallback state
            if (isCloudVaultPermissionDenied('botIntegrationVault/primary')) {
              syncedIntegrationBootIdRef.current = currentBootId;
            }
          }
        }
      } catch {
        // Ignore transient sync error
      } finally {
        syncInFlightRef.current = false;
      }
    };

    // Defer initial cloud-state sync until after first paint / browser idle so it
    // never blocks or competes with initial layout rendering.
    let initialTimerId: number | null = null;
    let initialIdleId: number | null = null;
    const triggerInitialSync = () => {
      if (cancelled) return;
      void runSync(true);
    };

    const winWithIdle =
      typeof window !== 'undefined'
        ? (window as Window & {
            requestIdleCallback?: (cb: () => void, opts?: {timeout: number}) => number;
            cancelIdleCallback?: (id: number) => void;
          })
        : null;

    if (winWithIdle && typeof winWithIdle.requestIdleCallback === 'function') {
      initialIdleId = winWithIdle.requestIdleCallback(triggerInitialSync, {timeout: 1800});
    } else if (typeof window !== 'undefined') {
      initialTimerId = window.setTimeout(triggerInitialSync, 1200);
    }

    const handleVisibilityOrOnline = () => {
      if (document.visibilityState === 'hidden') return;
      void runSync(false);
    };

    window.addEventListener('focus', handleVisibilityOrOnline);
    window.addEventListener('online', handleVisibilityOrOnline);
    document.addEventListener('visibilitychange', handleVisibilityOrOnline);

    // Periodic sync every 3 minutes ONLY while tab is visible to conserve Render bandwidth
    const interval = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void runSync(false);
    }, 180_000);

    return () => {
      cancelled = true;
      if (initialTimerId !== null) {
        window.clearTimeout(initialTimerId);
      }
      if (initialIdleId !== null && winWithIdle && typeof winWithIdle.cancelIdleCallback === 'function') {
        winWithIdle.cancelIdleCallback(initialIdleId);
      }
      window.removeEventListener('megaachados:mirror-cloud-synced', handleMirrorSyncedEvent);
      window.removeEventListener(
        'megaachados:bot-integration-cloud-synced',
        handleIntegrationSyncedEvent,
      );
      window.removeEventListener('focus', handleVisibilityOrOnline);
      window.removeEventListener('online', handleVisibilityOrOnline);
      document.removeEventListener('visibilitychange', handleVisibilityOrOnline);
      window.clearInterval(interval);
    };
  }, [authReady, isAdmin, getAdminAuthHeaders]);
}
