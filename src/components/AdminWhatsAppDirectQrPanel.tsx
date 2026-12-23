import React, {useCallback, useEffect, useState} from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  CloudDownload,
  Copy,
  Loader2,
  Phone,
  QrCode,
  RefreshCw,
  Send,
  ShieldCheck,
  Smartphone,
  Ticket,
  Unlink,
  Users,
} from 'lucide-react';
import {useAuth} from '../contexts/AuthContext.tsx';
import {
  useWhatsappAdmin,
  type WhatsappDirectStatusPayload,
} from '../contexts/WhatsappAdminContext.tsx';
import {
  clearWhatsappSessionFromCloud,
  readWhatsappSessionFromCloud,
  restoreWhatsappSessionFromCloud,
  saveWhatsappSessionToCloud,
} from '../utils/cloudSessionVault.ts';

export type {WhatsappDirectStatusPayload};

async function parseSafeJson<T>(res: Response): Promise<{data: T | null; rawText: string}> {
  const rawText = await res.text();
  if (!rawText) return {data: null, rawText: ''};
  try {
    return {data: JSON.parse(rawText) as T, rawText};
  } catch {
    return {data: null, rawText};
  }
}

interface AdminWhatsAppDirectQrPanelProps {
  currentGroupJid: string;
  currentSenderPhone: string;
  onSelectGroup: (group: {id: string; subject: string}) => Promise<void>;
  onConnectionChange?: (connected: boolean, connectedPhone?: string | null) => void;
}

export const AdminWhatsAppDirectQrPanel: React.FC<AdminWhatsAppDirectQrPanelProps> = ({
  currentGroupJid,
  currentSenderPhone,
  onSelectGroup,
  onConnectionChange,
}) => {
  const {isAdmin, getAdminAuthHeaders} = useAuth();
  const {
    status,
    groups,
    activeGroupJid,
    loadingInitial,
    refreshingStatus,
    loadingGroups,
    groupsError,
    refreshBootstrap,
    refreshGroups,
    applyStatusUpdate,
    setActiveGroupLocal,
  } = useWhatsappAdmin();

  const [busyConnect, setBusyConnect] = useState(false);
  const [busyDisconnect, setBusyDisconnect] = useState(false);

  const [mode, setMode] = useState<'qr' | 'code'>('qr');
  const [pairingPhone, setPairingPhone] = useState(currentSenderPhone || '');

  const effectiveActiveGroupJid = currentGroupJid || activeGroupJid || '';
  const [selectedGroupId, setSelectedGroupId] = useState(effectiveActiveGroupJid);
  const [savingGroup, setSavingGroup] = useState(false);

  const [sendingTestMode, setSendingTestMode] = useState<'group' | 'self' | null>(null);
  const [sendingCoupons, setSendingCoupons] = useState(false);
  const [cloudSavedRev, setCloudSavedRev] = useState<number>(0);
  const [hasCloudBackup, setHasCloudBackup] = useState(false);
  const [restoringFromCloud, setRestoringFromCloud] = useState(false);
  const localHealAttemptedRef = React.useRef(false);
  const cloudHealAttemptsRef = React.useRef(0);
  const [copyingRenderBackup, setCopyingRenderBackup] = useState(false);
  const [copiedRenderBackup, setCopiedRenderBackup] = useState(false);
  const [feedback, setFeedback] = useState<{type: 'success' | 'error'; text: string} | null>(null);

  useEffect(() => {
    if (effectiveActiveGroupJid) setSelectedGroupId(effectiveActiveGroupJid);
  }, [effectiveActiveGroupJid]);

  useEffect(() => {
    if (currentSenderPhone && !pairingPhone) {
      setPairingPhone(currentSenderPhone);
    }
  }, [currentSenderPhone, pairingPhone]);

  useEffect(() => {
    if (status) {
      onConnectionChange?.(status.connected, status.connectedPhone);
    }
  }, [status?.connected, status?.connectedPhone, onConnectionChange]);

  const fetchStatus = useCallback(async () => {
    await refreshBootstrap();
  }, [refreshBootstrap]);

  const handleManualRefreshStatus = useCallback(async () => {
    if (!isAdmin || refreshingStatus) return;
    await refreshBootstrap({forceRefreshGroups: Boolean(status?.connected)});
  }, [isAdmin, refreshingStatus, refreshBootstrap, status?.connected]);

  const loadGroups = useCallback(async () => {
    if (!isAdmin) return;
    await refreshGroups();
  }, [isAdmin, refreshGroups]);

  // Check if a cloud backup exists in Firestore when disconnected so we can offer 1-click recovery
  useEffect(() => {
    if (!isAdmin || status?.connected) return;
    let active = true;
    void readWhatsappSessionFromCloud()
      .then((rec) => {
        if (active) setHasCloudBackup(Boolean(rec?.sessionBundle));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [isAdmin, status?.connected]);

  // Auto-poll while connecting/waiting for QR scan, pausing whenever the browser tab is hidden
  useEffect(() => {
    if (!status) return;
    const isBusyConnecting = status.status === 'connecting' || status.status === 'qr_ready';
    const hasRecoverable = !status.connected && (status.hasLocalSession || hasCloudBackup);
    if (!isBusyConnecting && !hasRecoverable) return;
    const intervalMs = isBusyConnecting ? 3500 : 12000;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void fetchStatus();
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [status?.status, status?.connected, status?.hasLocalSession, hasCloudBackup, fetchStatus]);

  // Reset auto-heal attempt counters whenever connected
  useEffect(() => {
    if (status?.connected) {
      localHealAttemptedRef.current = false;
      cloudHealAttemptsRef.current = 0;
    }
  }, [status?.connected]);

  // Immediately revoke stale green success banner & purge dead cloud backup whenever backend drops with 401
  useEffect(() => {
    if (!status || status.connected) return;
    const is401Expired =
      Boolean(status.requiresQrPairing) ||
      /\b401\b|loggedOut|expirada no WhatsApp/i.test(String(status.lastError || ''));
    if (!is401Expired) return;
    setHasCloudBackup(false);
    void clearWhatsappSessionFromCloud().catch(() => {});
    setFeedback((prev) => {
      if (prev?.type === 'success') {
        return {
          type: 'error',
          text: 'Sessão expirada no WhatsApp (401). Gere um novo QR Code para reconectar.',
        };
      }
      return prev;
    });
  }, [status?.connected, status?.requiresQrPairing, status?.lastError]);

  // Automatically trigger reconnection from local session or cloud backup if disconnected unexpectedly
  useEffect(() => {
    if (!isAdmin || !status) return;
    if (
      status.connected ||
      status.requiresQrPairing ||
      status.status === 'connecting' ||
      status.status === 'qr_ready' ||
      busyConnect ||
      busyDisconnect ||
      restoringFromCloud
    ) {
      return;
    }
    const canTryLocal = Boolean(status.hasLocalSession) && !localHealAttemptedRef.current && !status.lastError;
    const canTryCloud = hasCloudBackup && !status.requiresQrPairing && cloudHealAttemptsRef.current < 2;
    if (!canTryLocal && !canTryCloud) return;
    try {
      if (sessionStorage.getItem('megaachados:wa-manual-disconnect') === '1') {
        return;
      }
    } catch {
      // Ignore storage error
    }

    const autoHealTimer = window.setTimeout(() => {
      void (async () => {
        try {
          const headers = await getAdminAuthHeaders();
          if (status.hasLocalSession && !localHealAttemptedRef.current && !status.lastError) {
            localHealAttemptedRef.current = true;
            const res = await fetch('/api/admin/whatsapp-direct/connect', {
              method: 'POST',
              headers: {
                ...headers,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({forceFresh: false}),
            });
            const {data} = await parseSafeJson<WhatsappDirectStatusPayload>(res);
            if (res.ok && data) {
              applyStatusUpdate(data);
              onConnectionChange?.(data.connected, data.connectedPhone);
              if (data.connected || data.status === 'connecting') {
                return;
              }
            }
          }
          if (hasCloudBackup && cloudHealAttemptsRef.current < 2) {
            cloudHealAttemptsRef.current += 1;
            setRestoringFromCloud(true);
            try {
              const restored = await restoreWhatsappSessionFromCloud(headers, {force: true});
              if (restored.restored) {
                setFeedback({
                  type: 'success',
                  text: 'Sessão do WhatsApp restaurada automaticamente a partir da última sincronização na nuvem!',
                });
                await fetchStatus();
              } else if (restored.expired401) {
                setHasCloudBackup(false);
                await fetchStatus();
                setFeedback({
                  type: 'error',
                  text: 'Sessão expirada no WhatsApp (401). Gere um novo QR Code para reconectar.',
                });
              } else if (restored.incompatiblePurged) {
                setHasCloudBackup(false);
                await fetchStatus();
                setFeedback({
                  type: 'error',
                  text: 'Um backup antigo com chave incompatível foi limpo automaticamente da nuvem. Escaneie o novo QR Code abaixo uma vez para sincronizar.',
                });
              }
            } finally {
              setRestoringFromCloud(false);
            }
          }
        } catch {
          setRestoringFromCloud(false);
        }
      })();
    }, 1500);

    return () => window.clearTimeout(autoHealTimer);
  }, [
    isAdmin,
    status?.connected,
    status?.requiresQrPairing,
    status?.status,
    status?.hasLocalSession,
    status?.lastError,
    hasCloudBackup,
    busyConnect,
    busyDisconnect,
    restoringFromCloud,
    getAdminAuthHeaders,
    fetchStatus,
    applyStatusUpdate,
    onConnectionChange,
  ]);

  // Ensure groups are loaded if connected and still empty (shared across all tabs via WhatsappAdminContext)
  useEffect(() => {
    if (status?.connected && groups.length === 0 && !loadingGroups) {
      void loadGroups();
    }
  }, [status?.connected, groups.length, loadingGroups, loadGroups]);

  // Immediately save session to Firestore cloud vault whenever connected or revision advances
  useEffect(() => {
    if (!isAdmin || !status?.connected) return;
    const rev = status.sessionRevision || 1;
    if (rev <= cloudSavedRev) return;
    let active = true;
    void (async () => {
      try {
        const headers = await getAdminAuthHeaders();
        const saved = await saveWhatsappSessionToCloud(headers);
        if (active && saved.ok) {
          setCloudSavedRev(saved.revision || rev);
          setHasCloudBackup(true);
        }
      } catch {
        // Non-fatal background save
      }
    })();
    return () => {
      active = false;
    };
  }, [isAdmin, status?.connected, status?.sessionRevision, cloudSavedRev, getAdminAuthHeaders]);

  if (!isAdmin) return null;

  const handleStartConnect = async (forceFresh = false) => {
    setBusyConnect(true);
    setFeedback(null);
    try {
      sessionStorage.removeItem('megaachados:wa-manual-disconnect');
    } catch {
      // Ignore storage error
    }
    if (status) {
      applyStatusUpdate({
        ...status,
        status: 'connecting',
        connected: false,
        qrDataUrl: null,
        pairingCode: null,
        lastError: null,
      });
    }
    try {
      if (forceFresh) {
        setCloudSavedRev(0);
      }
      const headers = await getAdminAuthHeaders();
      const res = await fetch('/api/admin/whatsapp-direct/connect', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          pairingPhone: mode === 'code' ? pairingPhone.trim() : undefined,
          forceFresh,
        }),
      });
      const {data} = await parseSafeJson<
        WhatsappDirectStatusPayload & {error?: string; expired401?: boolean}
      >(res);
      if (!res.ok || !data) {
        if (data && typeof data.status === 'string') {
          applyStatusUpdate(data);
        }
        if (res.status === 401 || data?.expired401) {
          setHasCloudBackup(false);
          void clearWhatsappSessionFromCloud().catch(() => {});
          setFeedback({
            type: 'error',
            text:
              data?.error ||
              'Sessão expirada no WhatsApp (401). Gere um novo QR Code para reconectar.',
          });
          return;
        }
        setFeedback({
          type: 'error',
          text:
            data?.error ||
            `Não foi possível gerar o QR Code agora (HTTP ${res.status}). Tente novamente.`,
        });
        return;
      }
      applyStatusUpdate(data);
      onConnectionChange?.(data.connected, data.connectedPhone);
      if (data.lastError) {
        setFeedback({type: 'error', text: data.lastError});
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text:
          err instanceof Error
            ? `Erro de conexão com o servidor ao iniciar o pareamento: ${err.message}`
            : 'Erro de conexão com o servidor ao iniciar o pareamento do WhatsApp.',
      });
    } finally {
      setBusyConnect(false);
    }
  };

  const handleDisconnect = async () => {
    setBusyDisconnect(true);
    setFeedback(null);
    try {
      sessionStorage.setItem('megaachados:wa-manual-disconnect', '1');
    } catch {
      // Ignore storage error
    }
    try {
      const headers = await getAdminAuthHeaders();
      const res = await fetch('/api/admin/whatsapp-direct/disconnect', {
        method: 'POST',
        headers,
      });
      const {data} = await parseSafeJson<WhatsappDirectStatusPayload & {error?: string}>(res);
      if (res.ok && data) {
        applyStatusUpdate(data);
        setCloudSavedRev(0);
        setHasCloudBackup(false);
        onConnectionChange?.(false, null);
        await clearWhatsappSessionFromCloud().catch(() => {});
        setFeedback({
          type: 'success',
          text: 'WhatsApp desconectado e sessão removida do servidor e da nuvem.',
        });
      } else {
        setFeedback({
          type: 'error',
          text: data?.error || `Falha ao desconectar (HTTP ${res.status}).`,
        });
      }
    } finally {
      setBusyDisconnect(false);
    }
  };

  const handleRestoreFromCloud = async () => {
    setRestoringFromCloud(true);
    setFeedback(null);
    try {
      sessionStorage.removeItem('megaachados:wa-manual-disconnect');
    } catch {
      // Ignore storage error
    }
    try {
      const headers = await getAdminAuthHeaders();
      const result = await restoreWhatsappSessionFromCloud(headers, {
        force: true,
        allowRedisFallback: true,
      });
      if (!result.restored) {
        if (result.expired401) {
          setHasCloudBackup(false);
          await fetchStatus();
          setFeedback({
            type: 'error',
            text: 'Sessão expirada no WhatsApp (401). Gere um novo QR Code para reconectar.',
          });
          return;
        }
        if (result.incompatiblePurged) {
          setHasCloudBackup(false);
          await fetchStatus();
          setFeedback({
            type: 'error',
            text: 'O backup antigo na nuvem estava com criptografia incompatível e foi limpo automaticamente. Gere um novo QR Code para reconectar.',
          });
          return;
        }
        if (result.noSession) {
          setHasCloudBackup(false);
        }
        await fetchStatus();
        setFeedback({
          type: 'error',
          text:
            result.error ||
            'Nenhuma sessão válida encontrada no Redis ou na nuvem. Gere um novo QR Code para reconectar.',
        });
        return;
      }
      await fetchStatus();
      if (
        result.status?.requiresQrPairing ||
        /\b401\b|loggedOut/i.test(String(result.status?.lastError || ''))
      ) {
        setHasCloudBackup(false);
        void clearWhatsappSessionFromCloud().catch(() => {});
        setFeedback({
          type: 'error',
          text: 'Sessão expirada no WhatsApp (401). Gere um novo QR Code para reconectar.',
        });
        return;
      }
      setFeedback({
        type: 'success',
        text: result.status?.connected
          ? 'Sessão restaurada com sucesso! WhatsApp conectado.'
          : 'Sessão restaurada da nuvem! Validando conexão com o WhatsApp...',
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text:
          err instanceof Error
            ? `Erro ao restaurar sessão da nuvem: ${err.message}`
            : 'Erro ao restaurar sessão da nuvem.',
      });
    } finally {
      setRestoringFromCloud(false);
    }
  };

  const handleCopyRenderBackupKey = async () => {
    setCopyingRenderBackup(true);
    setCopiedRenderBackup(false);
    setFeedback(null);
    try {
      const headers = await getAdminAuthHeaders();
      const res = await fetch('/api/admin/whatsapp-direct/session-backup', {headers});
      const {data} = await parseSafeJson<{ok?: boolean; bundle?: string; error?: string}>(res);
      if (!res.ok || !data?.ok || !data.bundle) {
        setFeedback({
          type: 'error',
          text: data?.error || 'Não foi possível gerar a chave de backup da sessão agora.',
        });
        return;
      }
      await navigator.clipboard.writeText(data.bundle);
      setCopiedRenderBackup(true);
      setFeedback({
        type: 'success',
        text: 'Chave WHATSAPP_SESSION_BACKUP copiada! No Render, vá em Environment → Add Environment Variable, nomeie como WHATSAPP_SESSION_BACKUP, cole o valor e salve. Assim o WhatsApp reconecta sozinho em qualquer restart, mesmo com o site fechado.',
      });
      window.setTimeout(() => setCopiedRenderBackup(false), 5000);
    } catch {
      setFeedback({
        type: 'error',
        text: 'Não foi possível copiar para a área de transferência. Verifique a permissão do navegador.',
      });
    } finally {
      setCopyingRenderBackup(false);
    }
  };

  const handleApplySelectedGroup = async () => {
    const picked = groups.find((g) => g.id === selectedGroupId);
    if (!picked) return;
    setSavingGroup(true);
    setFeedback(null);
    try {
      await onSelectGroup({id: picked.id, subject: picked.subject});
      setActiveGroupLocal(picked.id, picked.subject);
      const headers = await getAdminAuthHeaders();
      const cloudSaved = await saveWhatsappSessionToCloud(headers, {
        groupJid: picked.id,
        groupName: picked.subject,
      }).catch(() => ({ok: false}));
      setFeedback({
        type: 'success',
        text: `Grupo "${picked.subject}" vinculado${cloudSaved.ok ? ' e salvo na nuvem' : ''}! Todas as novas promoções (com imagem) e cupons a cada 2h serão enviados automaticamente.`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text:
          err instanceof Error && err.message
            ? err.message
            : 'Erro ao salvar o grupo selecionado.',
      });
    } finally {
      setSavingGroup(false);
    }
  };

  const handleSendCouponsNow = async () => {
    setSendingCoupons(true);
    setFeedback(null);
    try {
      const headers = await getAdminAuthHeaders();
      const res = await fetch('/api/whatsapp-forwarder/dispatch-coupons', {
        method: 'POST',
        headers,
      });
      const {data} = await parseSafeJson<{ok?: boolean; detail?: string; error?: string; couponsCount?: number}>(res);
      if (!res.ok || !data?.ok) {
        setFeedback({
          type: 'error',
          text: data?.error || data?.detail || `Falha ao enviar cupons no grupo (HTTP ${res.status}).`,
        });
        return;
      }
      setFeedback({
        type: 'success',
        text: `Resumo com ${data.couponsCount || 'os'} cupons ativos enviado no grupo! Próximo envio automático em 2 horas.`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text:
          err instanceof Error
            ? `Erro de rede ao enviar cupons: ${err.message}`
            : 'Erro de rede ao enviar cupons no grupo.',
      });
    } finally {
      setSendingCoupons(false);
    }
  };

  const handleSendTestMessage = async (targetMode: 'group' | 'self' = 'group') => {
    setSendingTestMode(targetMode);
    setFeedback(null);
    try {
      const headers = await getAdminAuthHeaders();
      const effectiveGroupJid = selectedGroupId || currentGroupJid;
      const res = await fetch('/api/admin/whatsapp-direct/test-message', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          targetMode,
          groupJid: targetMode === 'group' ? effectiveGroupJid : '',
          phone: status?.connectedPhone || currentSenderPhone,
        }),
      });
      const {data} = await parseSafeJson<{ok?: boolean; detail?: string; error?: string}>(res);
      if (!res.ok || !data?.ok) {
        const fallbackHttpMsg =
          res.status === 502 || res.status === 504
            ? `O servidor demorou para receber confirmação do WhatsApp (HTTP ${res.status}). Tente clicar novamente em alguns segundos.`
            : `Não foi possível enviar a mensagem de teste (HTTP ${res.status}).`;
        setFeedback({
          type: 'error',
          text: data?.error || data?.detail || fallbackHttpMsg,
        });
        return;
      }
      setFeedback({
        type: 'success',
        text:
          targetMode === 'group' && effectiveGroupJid
            ? 'Mensagem de teste enviada direto no seu Grupo do WhatsApp! Confira no celular.'
            : 'Mensagem de teste enviada no seu próprio WhatsApp! Confira no celular.',
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text:
          err instanceof Error
            ? `Falha de rede ao enviar mensagem de teste: ${err.message}`
            : 'Falha de rede ao enviar mensagem de teste. Verifique se o servidor está online.',
      });
    } finally {
      setSendingTestMode(null);
    }
  };

  const isConnected = Boolean(status?.connected);
  const isQrReady = status?.status === 'qr_ready';
  const isConnecting = status?.status === 'connecting';
  const isWaitingScan = isQrReady || isConnecting;

  return (
    <section className="rounded-2xl bg-white dark:bg-[#13141A] border border-emerald-500/40 dark:border-emerald-500/35 overflow-hidden">
      {/* Header */}
      <div className="px-5 sm:px-6 py-4 bg-emerald-50/60 dark:bg-emerald-500/5 border-b border-emerald-200/70 dark:border-emerald-500/20 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0">
            <QrCode className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
              <h2 className="text-base font-bold text-zinc-950 dark:text-white">
                Vincular WhatsApp Direto pelo QR Code (Sem Webhook)
              </h2>
              <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                {loadingInitial
                  ? '· Verificando...'
                  : isConnected
                    ? `· Conectado (${status?.connectedPhone || status?.connectedName || 'Ativo'})`
                    : isQrReady
                      ? '· Aguardando leitura no celular'
                      : isConnecting
                        ? '· Conectando aos servidores...'
                        : '· Desconectado'}
              </span>
              <button
                type="button"
                disabled={refreshingStatus || loadingInitial}
                onClick={() => void handleManualRefreshStatus()}
                title="Verificar status da conexão no servidor agora"
                className="min-h-[26px] px-2.5 py-0.5 rounded-lg border border-emerald-500/35 bg-white/80 dark:bg-[#0B0C10] hover:bg-emerald-50 dark:hover:bg-zinc-900 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 inline-flex items-center gap-1 transition-colors disabled:opacity-50"
              >
                <RefreshCw
                  className={`w-3 h-3 ${refreshingStatus || loadingInitial ? 'animate-spin' : ''}`}
                />
                <span>{refreshingStatus ? 'Verificando...' : 'Atualizar Status'}</span>
              </button>
            </div>
            <p className="mt-0.5 text-xs text-zinc-600 dark:text-zinc-400">
              Conecte seu WhatsApp escaneando o QR Code aqui no site — o servidor envia todas as promoções direto no grupo e no privado automaticamente, sem precisar de n8n, Evolution API ou Webhook.
            </p>
          </div>
        </div>

        {isConnected && (
          <button
            type="button"
            disabled={busyDisconnect}
            onClick={() => void handleDisconnect()}
            className="min-h-[38px] px-3.5 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-[#0B0C10] text-xs font-semibold text-zinc-700 dark:text-zinc-300 hover:text-red-600 hover:border-red-400 inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition-colors"
          >
            <Unlink className="w-3.5 h-3.5" />
            <span>{busyDisconnect ? 'Desconectando...' : 'Desconectar WhatsApp'}</span>
          </button>
        )}
      </div>

      <div className="p-5 sm:p-6">
        {isConnected ? (
          /* Connected State: 1-Click Group Picker & Live Test */
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            <div className="lg:col-span-7 space-y-4">
              <div className="flex items-start gap-3">
                <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm font-bold text-zinc-950 dark:text-white">
                    WhatsApp vinculado e pronto para disparo automático
                  </p>
                  <p className="mt-0.5 text-xs text-zinc-600 dark:text-zinc-400">
                    Número ativo:{' '}
                    <strong className="font-mono-num text-zinc-900 dark:text-zinc-100">
                      {status?.connectedPhone || 'Sessão ativa'}
                    </strong>
                    {status?.connectedName ? ` · ${status.connectedName}` : ''}.{' '}
                    Sessão salva na nuvem (reconexão automática ao reabrir o site) · ofertas novas vão com imagem + cupons a cada 2h.
                  </p>
                </div>
              </div>

              <div className="space-y-2.5 pt-3 border-t border-zinc-100 dark:border-zinc-800">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-semibold text-zinc-900 dark:text-white flex items-center gap-1.5">
                    <Users className="w-3.5 h-3.5 text-emerald-600 dark:text-yellow-400" />
                    <span>Escolha seu Grupo do WhatsApp para envio automático</span>
                  </label>
                  <button
                    type="button"
                    disabled={loadingGroups}
                    onClick={() => void loadGroups()}
                    className="text-[11px] font-medium text-emerald-700 dark:text-yellow-400 hover:underline inline-flex items-center gap-1"
                  >
                    <RefreshCw className={`w-3 h-3 ${loadingGroups ? 'animate-spin' : ''}`} />
                    <span>{loadingGroups ? 'Carregando...' : 'Atualizar grupos'}</span>
                  </button>
                </div>

                <div className="flex flex-col sm:flex-row gap-2">
                  <select
                    value={selectedGroupId}
                    onChange={(e) => setSelectedGroupId(e.target.value)}
                    className="flex-1 min-h-[42px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs sm:text-sm text-zinc-950 dark:text-white focus:outline-none focus:ring-2 focus:ring-emerald-600 dark:focus:ring-yellow-400"
                  >
                    <option value="">
                      {loadingGroups
                        ? 'Buscando seus grupos no WhatsApp...'
                        : groups.length === 0
                          ? 'Nenhum grupo carregado (clique em Atualizar grupos)'
                          : `Selecione um dos seus ${groups.length} grupo(s)...`}
                    </option>
                    {groups.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.subject} ({g.size} participantes)
                      </option>
                    ))}
                  </select>

                  <button
                    type="button"
                    disabled={!selectedGroupId || savingGroup}
                    onClick={() => void handleApplySelectedGroup()}
                    className="min-h-[42px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 whitespace-nowrap transition-colors"
                  >
                    {savingGroup ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Check className="w-3.5 h-3.5" />
                    )}
                    <span>Usar Este Grupo</span>
                  </button>
                </div>

                {groupsError && (
                  <p className="text-[11px] font-medium text-red-600 dark:text-red-400">
                    {groupsError}
                  </p>
                )}

                {effectiveActiveGroupJid && (
                  <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                    Grupo ativo no servidor:{' '}
                    <span className="font-mono text-zinc-800 dark:text-zinc-200">
                      {effectiveActiveGroupJid}
                    </span>
                  </p>
                )}
              </div>

              {/* Render restart permanence strip */}
              <div className="pt-3 border-t border-zinc-100 dark:border-zinc-800 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-900 dark:text-white">
                    <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    <span>Manter conectado após restart no Render</span>
                  </div>
                  <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                    {status?.envBackupConfigured || status?.persistentAuthDirConfigured
                      ? 'Backup permanente ativo no servidor'
                      : 'Nuvem ativa · opcional fixar no Render'}
                  </span>
                </div>
                <p className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-relaxed">
                  {status?.envBackupConfigured || status?.persistentAuthDirConfigured
                    ? 'A variável WHATSAPP_SESSION_BACKUP (ou disco persistente) está ativa no servidor. Se você trocar de número ou reconectar por novo QR, atualize a variável no Render.'
                    : 'A nuvem restaura sozinha quando você abre o site. Para reconectar automaticamente em restarts do Render mesmo com o site fechado, copie a chave abaixo e salve como WHATSAPP_SESSION_BACKUP nas variáveis de ambiente do Render.'}
                </p>
                <button
                  type="button"
                  disabled={copyingRenderBackup}
                  onClick={() => void handleCopyRenderBackupKey()}
                  className="min-h-[34px] px-3 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] hover:border-emerald-500/60 text-xs font-medium text-zinc-800 dark:text-zinc-200 inline-flex items-center gap-1.5 disabled:opacity-50 transition-colors"
                >
                  {copyingRenderBackup ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : copiedRenderBackup ? (
                    <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {copiedRenderBackup
                      ? 'WHATSAPP_SESSION_BACKUP copiada!'
                      : 'Copiar WHATSAPP_SESSION_BACKUP para o Render'}
                  </span>
                </button>
              </div>
            </div>

            <div className="lg:col-span-5 rounded-xl bg-zinc-50 dark:bg-[#0B0C10] border border-zinc-200 dark:border-zinc-800 p-4 space-y-3">
              <p className="text-xs font-semibold text-zinc-950 dark:text-white">
                Testar disparo real agora
              </p>
              <p className="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
                Envia uma mensagem de confirmação direto pelo seu WhatsApp vinculado para{' '}
                {selectedGroupId || currentGroupJid
                  ? 'o grupo selecionado.'
                  : 'o seu próprio número.'}
              </p>
              {groups.find((g) => g.id === (selectedGroupId || currentGroupJid))?.announce && (
                <p className="text-[11px] text-amber-700 dark:text-amber-300 leading-relaxed">
                  Este grupo permite envio apenas por administradores — confirme se{' '}
                  <span className="font-mono-num">{status?.connectedPhone || 'seu número'}</span> é
                  admin dele.
                </p>
              )}
              <button
                type="button"
                disabled={sendingTestMode !== null}
                onClick={() => void handleSendTestMessage('group')}
                className="w-full min-h-[42px] px-4 rounded-xl bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 text-xs font-semibold inline-flex items-center justify-center gap-2 hover:opacity-90 disabled:opacity-50 transition-opacity"
              >
                {sendingTestMode === 'group' ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Enviando teste...</span>
                  </>
                ) : (
                  <>
                    <Send className="w-3.5 h-3.5" />
                    <span>
                      {selectedGroupId || currentGroupJid
                        ? 'Enviar Mensagem de Teste no Grupo'
                        : 'Enviar Mensagem de Teste Agora'}
                    </span>
                  </>
                )}
              </button>
              {Boolean(selectedGroupId || currentGroupJid) && (
                <>
                  <button
                    type="button"
                    disabled={sendingCoupons || sendingTestMode !== null}
                    onClick={() => void handleSendCouponsNow()}
                    className="w-full min-h-[38px] px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-50 transition-colors"
                  >
                    {sendingCoupons ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        <span>Enviando cupons no grupo...</span>
                      </>
                    ) : (
                      <>
                        <Ticket className="w-3.5 h-3.5" />
                        <span>Enviar Cupons no Grupo Agora (Auto 2h)</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    disabled={sendingTestMode !== null || sendingCoupons}
                    onClick={() => void handleSendTestMessage('self')}
                    className="w-full min-h-[38px] px-3 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-zinc-700 dark:text-zinc-300 text-xs font-medium inline-flex items-center justify-center gap-2 hover:border-zinc-400 dark:hover:border-zinc-500 disabled:opacity-50 transition-colors"
                  >
                    {sendingTestMode === 'self' ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        <span>Enviando no privado...</span>
                      </>
                    ) : (
                      <>
                        <Phone className="w-3.5 h-3.5" />
                        <span>Testar no Meu Próprio WhatsApp</span>
                      </>
                    )}
                  </button>
                </>
              )}
            </div>
          </div>
        ) : (
          /* Disconnected / Waiting QR State */
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-center">
            {/* Left: Mode Toggle + Steps + Action */}
            <div className="lg:col-span-7 space-y-4">
              <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-zinc-100 dark:bg-[#0B0C10]">
                <button
                  type="button"
                  onClick={() => setMode('qr')}
                  className={`min-h-[34px] px-3 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 transition-colors ${
                    mode === 'qr'
                      ? 'bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 font-semibold'
                      : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-950 dark:hover:text-white'
                  }`}
                >
                  <QrCode className="w-3.5 h-3.5" />
                  <span>Ler QR Code</span>
                </button>
                <button
                  type="button"
                  onClick={() => setMode('code')}
                  className={`min-h-[34px] px-3 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 transition-colors ${
                    mode === 'code'
                      ? 'bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 font-semibold'
                      : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-950 dark:hover:text-white'
                  }`}
                >
                  <Smartphone className="w-3.5 h-3.5" />
                  <span>Código de 8 dígitos (no mesmo celular)</span>
                </button>
              </div>

              {mode === 'qr' ? (
                <ol className="space-y-2 text-xs sm:text-sm text-zinc-700 dark:text-zinc-300 leading-relaxed">
                  <li className="flex items-start gap-2.5">
                    <span className="font-mono-num font-bold text-emerald-600 dark:text-yellow-400 w-6 shrink-0">
                      01.
                    </span>
                    <span>
                      Clique em <strong>Gerar QR Code</strong> abaixo e aguarde a imagem aparecer ao lado.
                    </span>
                  </li>
                  <li className="flex items-start gap-2.5">
                    <span className="font-mono-num font-bold text-emerald-600 dark:text-yellow-400 w-6 shrink-0">
                      02.
                    </span>
                    <span>
                      Abra o WhatsApp no celular → toque nos 3 pontinhos (ou Ajustes) →{' '}
                      <strong>Aparelhos conectados → Conectar aparelho</strong>.
                    </span>
                  </li>
                  <li className="flex items-start gap-2.5">
                    <span className="font-mono-num font-bold text-emerald-600 dark:text-yellow-400 w-6 shrink-0">
                      03.
                    </span>
                    <span>
                      Aponte a câmera para o QR Code. Assim que conectar, você escolhe o seu Grupo aqui em 1 clique!
                    </span>
                  </li>
                </ol>
              ) : (
                <div className="space-y-3">
                  <p className="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
                    Se você está abrindo o site no mesmo celular do WhatsApp, digite seu número com DDD para gerar um <strong>código de 8 dígitos</strong> e digitar em <em>Aparelhos conectados → Conectar com número de telefone</em>.
                  </p>
                  <div className="max-w-sm">
                    <label className="block text-[11px] font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                      Número do seu WhatsApp (DDD + número)
                    </label>
                    <div className="relative">
                      <Phone className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="tel"
                        name="whatsapp_pairing_phone_custom"
                        autoComplete="off"
                        data-lpignore="true"
                        data-1p-ignore="true"
                        data-bwignore="true"
                        data-form-type="other"
                        value={pairingPhone}
                        onChange={(e) => setPairingPhone(e.target.value)}
                        placeholder="(27) 99842-7710"
                        className="w-full min-h-[40px] pl-9 pr-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs font-mono-num text-zinc-950 dark:text-white focus:outline-none focus:ring-2 focus:ring-emerald-600 dark:focus:ring-yellow-400"
                      />
                    </div>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                {status?.hasLocalSession && !isWaitingScan && (
                  <button
                    type="button"
                    disabled={busyConnect || restoringFromCloud}
                    onClick={() => void handleStartConnect(false)}
                    className="min-h-[42px] px-4 rounded-xl bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 text-xs font-semibold inline-flex items-center gap-2 hover:opacity-90 disabled:opacity-50 transition-opacity"
                  >
                    <RefreshCw className={`w-4 h-4 ${busyConnect ? 'animate-spin' : ''}`} />
                    <span>Reconectar Sessão Salva</span>
                  </button>
                )}

                {hasCloudBackup && !isWaitingScan && (
                  <button
                    type="button"
                    disabled={restoringFromCloud || busyConnect}
                    onClick={() => void handleRestoreFromCloud()}
                    className="min-h-[42px] px-4 rounded-xl border border-emerald-500/50 bg-emerald-50 dark:bg-emerald-500/10 text-emerald-800 dark:text-emerald-300 text-xs font-semibold inline-flex items-center gap-2 hover:bg-emerald-100 dark:hover:bg-emerald-500/20 disabled:opacity-50 transition-colors"
                  >
                    {restoringFromCloud ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <CloudDownload className="w-4 h-4" />
                    )}
                    <span>
                      {restoringFromCloud ? 'Restaurando da Nuvem...' : 'Restaurar Sessão da Nuvem'}
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  disabled={
                    busyConnect ||
                    restoringFromCloud ||
                    (mode === 'code' && pairingPhone.replace(/\D/g, '').length < 10)
                  }
                  onClick={() => void handleStartConnect(true)}
                  className="min-h-[42px] px-5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center gap-2 transition-colors"
                >
                  {busyConnect ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>{mode === 'qr' ? 'Gerando QR Code...' : 'Gerando código...'}</span>
                    </>
                  ) : (
                    <>
                      <QrCode className="w-4 h-4" />
                      <span>
                        {status?.qrDataUrl || status?.pairingCode
                          ? mode === 'qr'
                            ? 'Gerar Novo QR Code'
                            : 'Gerar Novo Código'
                          : mode === 'qr'
                            ? 'Gerar QR Code Agora'
                            : 'Gerar Código de 8 Dígitos'}
                      </span>
                    </>
                  )}
                </button>

                {isWaitingScan && (
                  <button
                    type="button"
                    disabled={busyDisconnect}
                    onClick={() => void handleDisconnect()}
                    className="min-h-[42px] px-3.5 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium text-zinc-700 dark:text-zinc-300 hover:text-red-600 transition-colors"
                  >
                    Cancelar
                  </button>
                )}
              </div>
            </div>

            {/* Right: QR Code / Pairing Code Display Box */}
            <div className="lg:col-span-5 flex flex-col items-center justify-center rounded-xl bg-zinc-50 dark:bg-[#0B0C10] border border-zinc-200 dark:border-zinc-800 p-5 min-h-[250px] text-center">
              {status?.pairingCode ? (
                <div className="space-y-3">
                  <p className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                    Digite este código no WhatsApp:
                  </p>
                  <div className="px-5 py-3 rounded-xl bg-white dark:bg-[#13141A] border border-emerald-500/40 text-2xl sm:text-3xl font-extrabold font-mono-num tracking-widest text-zinc-950 dark:text-yellow-400">
                    {status.pairingCode}
                  </div>
                  <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                    Atualizando status automaticamente assim que você confirmar no celular...
                  </p>
                </div>
              ) : status?.qrDataUrl ? (
                <div className="space-y-2.5">
                  <div className="p-3 bg-white rounded-xl inline-block shadow-sm border border-zinc-200">
                    <img
                      src={status.qrDataUrl}
                      alt="QR Code para vincular WhatsApp no Mega Achados 027"
                      decoding="async"
                      className="w-48 h-48 sm:w-52 sm:h-52 object-contain"
                    />
                  </div>
                  <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                    Escaneie com o WhatsApp. Atualiza sozinho ao conectar.
                  </p>
                </div>
              ) : busyConnect || restoringFromCloud || status?.status === 'connecting' ? (
                <div className="space-y-2.5">
                  <Loader2 className="w-8 h-8 text-emerald-600 dark:text-yellow-400 animate-spin mx-auto" />
                  <p className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                    {restoringFromCloud
                      ? 'Restaurando automaticamente a última sincronização salva na nuvem...'
                      : 'Conectando aos servidores do WhatsApp...'}
                  </p>
                </div>
              ) : (
                <div className="space-y-2 max-w-[240px]">
                  <QrCode className="w-10 h-10 text-zinc-400 dark:text-zinc-600 mx-auto" />
                  <p className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                    QR Code pronto para gerar
                  </p>
                  <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                    Clique em &ldquo;Gerar QR Code Agora&rdquo; para vincular seu WhatsApp sem Webhook.
                  </p>
                </div>
              )}
            </div>
          </div>
        )}

        {(feedback ||
          (status?.lastError &&
            !isConnected &&
            !restoringFromCloud &&
            (Boolean(status.requiresQrPairing) || !(hasCloudBackup && cloudHealAttemptsRef.current < 2)))) && (
          <div
            className={`mt-4 p-3 rounded-xl border text-xs leading-relaxed flex items-start gap-2 ${
              feedback?.type === 'success'
                ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300'
                : 'bg-red-50 dark:bg-red-500/10 border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-300'
            }`}
          >
            {feedback?.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            )}
            <span>{feedback?.text || status?.lastError}</span>
          </div>
        )}
      </div>
    </section>
  );
};
