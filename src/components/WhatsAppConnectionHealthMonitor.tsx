import React, {useCallback, useEffect, useRef, useState} from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  RefreshCw,
  ShieldCheck,
  Wifi,
  WifiOff,
} from 'lucide-react';
import {useAuth} from '../contexts/AuthContext.tsx';
import {formatRelativeTime} from '../utils/format.ts';
import {restoreWhatsappSessionFromCloud} from '../utils/cloudSessionVault.ts';

export interface WhatsappConnectionHealthLogEntry {
  id: string;
  timestamp: string;
  type: 'connected' | 'health_check_ok' | 'reconnecting' | 'auto_healed' | 'disconnected';
  summary: string;
  detail?: string;
}

export interface WhatsappConnectionHealthSummary {
  healthy: boolean;
  status: 'disconnected' | 'connecting' | 'qr_ready' | 'connected' | 'error';
  wsReadyState: number | null;
  requiresQrPairing?: boolean;
  lastSuccessfulConnectionAt: string | null;
  lastHealthCheckAt: string | null;
  lastHealthyConfirmAt: string | null;
  consecutiveHealthyChecks: number;
  autoHealCount: number;
  uptimeSeconds: number | null;
  logs: WhatsappConnectionHealthLogEntry[];
}

interface WhatsappStatusWithHealth {
  status: 'disconnected' | 'connecting' | 'qr_ready' | 'connected' | 'error';
  connected: boolean;
  connectedPhone: string | null;
  connectedName: string | null;
  connectedAt: string | null;
  lastError: string | null;
  hasLocalSession: boolean;
  requiresQrPairing?: boolean;
  sessionRevision: number;
  health?: WhatsappConnectionHealthSummary;
}

const CHECK_INTERVAL_SEC = 60;

function formatExactDateTime(iso: string | null | undefined): string {
  if (!iso) return 'Ainda não registrado';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Ainda não registrado';
  return date.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatUptime(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || seconds < 0) return '—';
  if (seconds < 60) return `${seconds}s online`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins} min online`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${remMins}m online`;
}

export const WhatsAppConnectionHealthMonitor: React.FC = () => {
  const {isAdmin, getAdminAuthHeaders} = useAuth();
  const [payload, setPayload] = useState<WhatsappStatusWithHealth | null>(null);
  const payloadRef = useRef<WhatsappStatusWithHealth | null>(null);
  const [checkingNow, setCheckingNow] = useState(false);
  const [recoveringNow, setRecoveringNow] = useState(false);
  const [nextCheckInSec, setNextCheckInSec] = useState<number>(CHECK_INTERVAL_SEC);
  const [feedback, setFeedback] = useState<string | null>(null);

  const runHealthProbe = useCallback(
    async (source: 'periodic' | 'manual' = 'periodic') => {
      if (!isAdmin) return;
      if (source === 'manual') {
        setCheckingNow(true);
        setFeedback(null);
      }
      try {
        const headers = await getAdminAuthHeaders();
        if (!headers.Authorization) return;
        const current = payloadRef.current;
        const canAutoHealCurrent =
          current === null
            ? true
            : Boolean(current.hasLocalSession) &&
              !current.requiresQrPairing &&
              current.status !== 'qr_ready';
        const res = await fetch('/api/admin/whatsapp-direct/health-check', {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({autoHeal: canAutoHealCurrent, source}),
        });
        if (!res.ok) return;
        const data = (await res.json()) as WhatsappStatusWithHealth;
        payloadRef.current = data;
        setPayload(data);
        setNextCheckInSec(CHECK_INTERVAL_SEC);

        if (source === 'manual') {
          const validSession = Boolean(data.hasLocalSession) && !data.requiresQrPairing;
          if (data.connected) {
            setFeedback('Saúde da conexão verificada: sessão ativa e sincronizada.');
          } else if (data.status === 'qr_ready' || !validSession) {
            setFeedback('Aguardando pareamento via QR Code. Escaneie o QR Code no painel do WhatsApp.');
          } else if (data.status === 'connecting') {
            setFeedback('Auto-recuperação em andamento a partir da última sincronização...');
          } else {
            setFeedback('Conexão offline no momento. Acione a restauração abaixo ou gere um QR Code.');
          }
        }
      } catch {
        if (source === 'manual') {
          setFeedback('Oscilação ao consultar o servidor. Nova verificação automática em instantes.');
        }
      } finally {
        if (source === 'manual') {
          setCheckingNow(false);
        }
      }
    },
    [isAdmin, getAdminAuthHeaders],
  );

  const handleForceRecoverSession = async () => {
    if (!isAdmin || recoveringNow) return;
    setRecoveringNow(true);
    setFeedback('Restaurando última sincronização salva e reconectando...');
    try {
      sessionStorage.removeItem('megaachados:wa-manual-disconnect');
    } catch {
      // Ignore storage error
    }
    try {
      const headers = await getAdminAuthHeaders();
      const connectRes = await fetch('/api/admin/whatsapp-direct/connect', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({forceFresh: false}),
      });
      if (connectRes.status === 401) {
        const errData = (await connectRes.json().catch(() => ({}))) as WhatsappStatusWithHealth & {
          error?: string;
        };
        if (errData && typeof errData.status === 'string') {
          setPayload(errData);
        }
        setFeedback(
          errData?.error ||
            'Sessão expirada no WhatsApp (401). Gere um novo QR Code para reconectar.',
        );
        return;
      }
      if (connectRes.ok) {
        const connectData = (await connectRes.json()) as WhatsappStatusWithHealth;
        setPayload(connectData);
        if (connectData.connected) {
          setFeedback('Conexão restabelecida com sucesso a partir da sessão salva!');
          window.dispatchEvent(new CustomEvent('megaachados:whatsapp-session-restored'));
          return;
        }
      }

      const cloudRestored = await restoreWhatsappSessionFromCloud(headers, {
        force: true,
        allowRedisFallback: true,
      });
      if (cloudRestored.restored) {
        await runHealthProbe('periodic');
        setFeedback('Última sincronização da nuvem restaurada com sucesso!');
        window.dispatchEvent(new CustomEvent('megaachados:whatsapp-session-restored'));
      } else if (cloudRestored.expired401) {
        await runHealthProbe('periodic');
        setFeedback('Sessão expirada no WhatsApp (401). Gere um novo QR Code para reconectar.');
      } else {
        await runHealthProbe('periodic');
        setFeedback(
          cloudRestored.error ||
            'Nenhuma sessão válida encontrada. Gere um novo QR Code para reconectar.',
        );
      }
    } catch {
      setFeedback('Erro ao acionar reconexão imediata. O watchdog continuará tentando em segundo plano.');
    } finally {
      setRecoveringNow(false);
    }
  };

  useEffect(() => {
    if (!isAdmin) return;
    void runHealthProbe('periodic');

    const handleSessionRestored = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void runHealthProbe('periodic');
    };
    window.addEventListener('megaachados:whatsapp-session-restored', handleSessionRestored);

    const countdownTimer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      setNextCheckInSec((prev) => {
        if (prev <= 1) {
          void runHealthProbe('periodic');
          return CHECK_INTERVAL_SEC;
        }
        return prev - 1;
      });
    }, 1000);

    return () => {
      window.removeEventListener('megaachados:whatsapp-session-restored', handleSessionRestored);
      window.clearInterval(countdownTimer);
    };
  }, [isAdmin, runHealthProbe]);

  if (!isAdmin) return null;

  const health = payload?.health;
  const isConnected = Boolean(payload?.connected && health?.healthy !== false);
  const hasValidSession = Boolean(payload?.hasLocalSession) && !payload?.requiresQrPairing;
  const isAwaitingQr =
    !isConnected &&
    (payload?.status === 'qr_ready' || Boolean(payload?.requiresQrPairing) || !hasValidSession);
  const isReconnecting = !isConnected && hasValidSession && payload?.status === 'connecting';
  const lastSuccessIso =
    health?.lastSuccessfulConnectionAt || payload?.connectedAt || health?.lastHealthyConfirmAt || null;
  const lastCheckIso = health?.lastHealthCheckAt || null;
  const logs = health?.logs || [];

  return (
    <section
      aria-label="Monitor de Saúde da Conexão WhatsApp"
      className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-5 sm:p-6 space-y-4"
    >
      {/* Top Header & Actions */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-500 dark:text-zinc-400">
            <span className="inline-flex items-center gap-1.5 font-semibold text-zinc-900 dark:text-zinc-100">
              <span
                className={`w-2.5 h-2.5 rounded-full ${
                  isConnected
                    ? 'bg-emerald-500'
                    : isReconnecting
                      ? 'bg-amber-400 animate-pulse'
                      : isAwaitingQr
                        ? 'bg-zinc-400'
                        : 'bg-red-500'
                }`}
              />
              {isConnected
                ? 'Conexão Saudável e Sincronizada'
                : isReconnecting
                  ? 'Auto-Recuperando Sessão...'
                  : isAwaitingQr
                    ? 'Aguardando Pareamento via QR Code'
                    : 'Alerta: Conexão WhatsApp Offline'}
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono-num">
              Próxima verificação automática em {nextCheckInSec}s
            </span>
            {payload?.connectedPhone && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono-num text-zinc-700 dark:text-zinc-300">
                  {payload.connectedPhone}
                </span>
              </>
            )}
          </div>
          <h2 className="mt-1 text-base sm:text-lg font-bold text-zinc-950 dark:text-white flex items-center gap-2">
            <Activity className="w-4 h-4 text-emerald-600 dark:text-yellow-400 shrink-0" />
            <span>Monitor de Saúde e Última Conexão Bem-Sucedida</span>
          </h2>
          <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
            Verifica a integridade do WebSocket a cada {CHECK_INTERVAL_SEC} segundos, registra a última conexão bem-sucedida e aciona a auto-recuperação antes que oscilações interrompam os disparos.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {!isConnected && hasValidSession && (
            <button
              type="button"
              onClick={() => void handleForceRecoverSession()}
              disabled={recoveringNow}
              className="min-h-[38px] px-3.5 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-zinc-950 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${recoveringNow ? 'animate-spin' : ''}`} />
              <span>
                {recoveringNow ? 'Recuperando...' : 'Voltar à Última Sincronização'}
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void runHealthProbe('manual')}
            disabled={checkingNow}
            className="min-h-[38px] px-3.5 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] hover:bg-zinc-100 dark:hover:bg-zinc-800 text-xs font-semibold text-zinc-800 dark:text-zinc-200 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${checkingNow ? 'animate-spin' : ''}`} />
            <span>{checkingNow ? 'Verificando...' : 'Verificar Saúde Agora'}</span>
          </button>
        </div>
      </div>

      {/* Early Warning Banner if Disconnected or Oscillating */}
      {!isConnected && (
        <div className="rounded-xl border border-amber-400/50 bg-amber-50/80 dark:bg-amber-500/10 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-yellow-400 shrink-0 mt-0.5" />
            <div className="text-xs text-zinc-800 dark:text-zinc-200">
              <p className="font-semibold">
                {isReconnecting
                  ? 'Oscilação detectada — o watchdog já está reconectando sua última sincronização automaticamente.'
                  : isAwaitingQr
                    ? 'Nenhuma sessão ativa salva — auto-recuperação pausada para liberar o pareamento via QR Code.'
                    : 'Queda de conexão detectada pelo monitor preventivo.'}
              </p>
              <p className="mt-0.5 text-zinc-600 dark:text-zinc-400">
                {lastSuccessIso
                  ? `Última conexão bem-sucedida registrada em ${formatExactDateTime(lastSuccessIso)} (${formatRelativeTime(lastSuccessIso)}).`
                  : 'Escaneie o QR Code no painel acima para conectar o WhatsApp.'}
              </p>
            </div>
          </div>
        </div>
      )}

      {feedback && (
        <p className="text-xs font-medium text-emerald-700 dark:text-yellow-400">{feedback}</p>
      )}

      {/* 4 Health Metric Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-[#0B0C10] p-3.5">
          <p className="text-[11px] text-zinc-500 dark:text-zinc-400 flex items-center gap-1.5">
            {isConnected ? (
              <Wifi className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
            ) : (
              <WifiOff className="w-3.5 h-3.5 text-red-500" />
            )}
            <span>Estado do Socket</span>
          </p>
          <p className="mt-1 text-sm font-bold text-zinc-950 dark:text-white">
            {isConnected
              ? 'Online · WebSocket Aberto'
              : isReconnecting
                ? 'Reconectando Sessão...'
                : payload?.status === 'qr_ready'
                  ? 'QR Code Pronto'
                  : 'Desconectado'}
          </p>
          <p className="mt-0.5 text-[11px] font-mono-num text-zinc-500 dark:text-zinc-400">
            {isConnected
              ? formatUptime(health?.uptimeSeconds)
              : hasValidSession
                ? 'Sessão salva pronta p/ auto-cura'
                : 'Aguardando pareamento QR'}
          </p>
        </div>

        <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-[#0B0C10] p-3.5">
          <p className="text-[11px] text-zinc-500 dark:text-zinc-400 flex items-center gap-1.5">
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-yellow-400" />
            <span>Última Conexão Bem-Sucedida</span>
          </p>
          <p className="mt-1 text-sm font-bold font-mono-num text-zinc-950 dark:text-white">
            {lastSuccessIso ? formatExactDateTime(lastSuccessIso) : 'Sem registro'}
          </p>
          <p className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
            {lastSuccessIso ? `Confirmada ${formatRelativeTime(lastSuccessIso)}` : 'Conecte via QR Code'}
          </p>
        </div>

        <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-[#0B0C10] p-3.5">
          <p className="text-[11px] text-zinc-500 dark:text-zinc-400 flex items-center gap-1.5">
            <Clock className="w-3.5 h-3.5 text-zinc-400" />
            <span>Última Verificação de Saúde</span>
          </p>
          <p className="mt-1 text-sm font-bold font-mono-num text-zinc-950 dark:text-white">
            {lastCheckIso ? formatExactDateTime(lastCheckIso) : 'Verificando...'}
          </p>
          <p className="mt-0.5 text-[11px] font-mono-num text-zinc-500 dark:text-zinc-400">
            {health?.consecutiveHealthyChecks
              ? `${health.consecutiveHealthyChecks} checagem(ns) seguida(s) OK`
              : 'Monitoramento contínuo ativo'}
          </p>
        </div>

        <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-[#0B0C10] p-3.5">
          <p className="text-[11px] text-zinc-500 dark:text-zinc-400 flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
            <span>Auto-Recuperações (Watchdog)</span>
          </p>
          <p className="mt-1 text-sm font-bold font-mono-num text-zinc-950 dark:text-white">
            {health?.autoHealCount ?? 0} recuperação(ões)
          </p>
          <p className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
            Quedas curadas sem intervenção manual
          </p>
        </div>
      </div>

      {/* Simple Connection & Health Logs */}
      <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/50 dark:bg-[#0B0C10] overflow-hidden">
        <div className="px-4 py-2.5 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-2">
          <p className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
            Logs Simples de Saúde · Última Conexão Bem-Sucedida
          </p>
          <span className="text-[11px] font-mono-num text-zinc-500 dark:text-zinc-400">
            {logs.length} evento(s) recente(s)
          </span>
        </div>

        {logs.length === 0 ? (
          <div className="p-4 text-xs text-zinc-500 dark:text-zinc-400">
            Nenhum evento registrado ainda. Assim que o WhatsApp estiver conectado, os logs de última conexão bem-sucedida aparecerão aqui.
          </div>
        ) : (
          <div className="divide-y divide-zinc-200/70 dark:divide-zinc-800/80 max-h-52 overflow-y-auto">
            {logs.slice(0, 8).map((entry) => {
              const isOk = entry.type === 'connected' || entry.type === 'health_check_ok';
              const isWarn = entry.type === 'reconnecting' || entry.type === 'auto_healed';
              return (
                <div
                  key={entry.id}
                  className="px-4 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-1 text-xs"
                >
                  <div className="flex items-start gap-2 min-w-0">
                    <span
                      className={`w-2 h-2 rounded-full mt-1.5 shrink-0 ${
                        isOk
                          ? 'bg-emerald-500'
                          : isWarn
                            ? 'bg-amber-400'
                            : 'bg-red-500'
                      }`}
                    />
                    <div className="min-w-0">
                      <p className="font-medium text-zinc-900 dark:text-zinc-100 break-words">
                        {entry.summary}
                      </p>
                      {entry.detail && (
                        <p className="text-[11px] text-zinc-500 dark:text-zinc-400 break-words">
                          {entry.detail}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 text-[11px] font-mono-num text-zinc-500 dark:text-zinc-400 shrink-0 pl-4 sm:pl-0">
                    <span>{formatExactDateTime(entry.timestamp)}</span>
                    <span aria-hidden="true">·</span>
                    <span>{formatRelativeTime(entry.timestamp)}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
};
