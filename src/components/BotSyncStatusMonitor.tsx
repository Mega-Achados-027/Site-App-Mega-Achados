import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {
  Activity,
  AlertOctagon,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Radio,
  RefreshCw,
  Server,
  Zap,
} from 'lucide-react';
import {
  BOTTLENECK_THRESHOLD_MS,
  subscribeSocketDiagnostics,
  type SocketDiagnosticsSummary,
} from '../hooks/useBotSocket.ts';

interface PingSample {
  id: number;
  timestampIso: string;
  rttMs: number;
  serverInternalMs: number;
  ok: boolean;
  botEnabled: boolean;
  whatsappConnected: boolean;
  lastScanAt: string | null;
}

interface BotPingResponse {
  ok: boolean;
  serverTimeIso: string;
  botEnabled: boolean;
  lastScanAt: string | null;
  scanIntervalSec: number;
  whatsappConnected: boolean;
  queueSize: number;
  wsClients: number;
  serverInternalMs: number;
}

const PING_INTERVAL_MS = 60_000;
const MAX_SAMPLES = 16;

interface BotSyncStatusMonitorProps {
  maxAcceptablePingMs?: number;
  onUpdateMaxAcceptablePingMs?: (nextMs: number) => Promise<void> | void;
}

export const BotSyncStatusMonitor: React.FC<BotSyncStatusMonitorProps> = ({
  maxAcceptablePingMs = 300,
  onUpdateMaxAcceptablePingMs,
}) => {
  const [samples, setSamples] = useState<PingSample[]>([]);
  const [expectedThresholdMs, setExpectedThresholdMs] = useState<number>(maxAcceptablePingMs || 300);
  const [inputPingMs, setInputPingMs] = useState<string>(String(maxAcceptablePingMs || 300));
  const [isPinging, setIsPinging] = useState(false);
  const [socketSummary, setSocketSummary] = useState<SocketDiagnosticsSummary | null>(null);

  useEffect(() => {
    if (typeof maxAcceptablePingMs === 'number' && maxAcceptablePingMs >= 20) {
      setExpectedThresholdMs(maxAcceptablePingMs);
      setInputPingMs(String(maxAcceptablePingMs));
    }
  }, [maxAcceptablePingMs]);

  useEffect(() => {
    return subscribeSocketDiagnostics((summary) => {
      setSocketSummary({...summary});
    });
  }, []);

  const executePing = useCallback(async (simulatedExtraDelayMs = 0) => {
    setIsPinging(true);
    const startPerf = performance.now();
    try {
      const resp = await fetch('/api/bot/ping', {
        method: 'GET',
        cache: 'no-store',
      });
      const rttRaw = performance.now() - startPerf + simulatedExtraDelayMs;
      const rttMs = Number(Math.max(1, rttRaw).toFixed(1));
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const data = (await resp.json()) as BotPingResponse;
      setSamples((prev) =>
        [
          ...prev.slice(-(MAX_SAMPLES - 1)),
          {
            id: Date.now(),
            timestampIso: new Date().toISOString(),
            rttMs,
            serverInternalMs: data.serverInternalMs ?? 0.5,
            ok: true,
            botEnabled: data.botEnabled,
            whatsappConnected: data.whatsappConnected,
            lastScanAt: data.lastScanAt,
          },
        ],
      );
    } catch {
      const rttMs = Number((performance.now() - startPerf + simulatedExtraDelayMs).toFixed(1));
      setSamples((prev) =>
        [
          ...prev.slice(-(MAX_SAMPLES - 1)),
          {
            id: Date.now(),
            timestampIso: new Date().toISOString(),
            rttMs,
            serverInternalMs: 0,
            ok: false,
            botEnabled: false,
            whatsappConnected: false,
            lastScanAt: null,
          },
        ],
      );
    } finally {
      setIsPinging(false);
    }
  }, []);

  useEffect(() => {
    void executePing();
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void executePing();
    }, PING_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [executePing]);

  const metrics = useMemo(() => {
    if (samples.length === 0) {
      return {
        avgPingMs: 0,
        lastPingMs: 0,
        maxPingMs: 0,
        jitterMs: 0,
        lastSample: null as PingSample | null,
      };
    }
    const validSamples = samples;
    const sum = validSamples.reduce((acc, s) => acc + s.rttMs, 0);
    const avgPingMs = Number((sum / validSamples.length).toFixed(1));
    const lastSample = validSamples[validSamples.length - 1];
    const maxPingMs = Number(Math.max(...validSamples.map((s) => s.rttMs)).toFixed(1));

    // Jitter (mean absolute difference between consecutive samples)
    let diffSum = 0;
    for (let i = 1; i < validSamples.length; i++) {
      diffSum += Math.abs(validSamples[i].rttMs - validSamples[i - 1].rttMs);
    }
    const jitterMs =
      validSamples.length > 1 ? Number((diffSum / (validSamples.length - 1)).toFixed(1)) : 0;

    return {
      avgPingMs,
      lastPingMs: lastSample.rttMs,
      maxPingMs,
      jitterMs,
      lastSample,
    };
  }, [samples]);

  const avgProcessingMs = socketSummary?.avgDisplayMs ?? 0;
  const isSlowConnectionPing =
    metrics.avgPingMs > expectedThresholdMs || metrics.lastPingMs > expectedThresholdMs;
  const hasCriticalBottleneck =
    (socketSummary?.bottleneckTwoSecFrames ?? 0) > 0 ||
    metrics.lastPingMs > expectedThresholdMs * 2.5 ||
    (metrics.lastSample !== null && !metrics.lastSample.ok);

  const isAboveExpectedLimit =
    hasCriticalBottleneck || isSlowConnectionPing || avgProcessingMs > expectedThresholdMs;

  const statusLevel: 'normal' | 'warning' | 'critical' = hasCriticalBottleneck
    ? 'critical'
    : isAboveExpectedLimit
      ? 'warning'
      : 'normal';

  const handleCommitPingThreshold = async (rawValue: string) => {
    const parsed = Number(rawValue);
    const safeMs = Number.isFinite(parsed)
      ? Math.max(20, Math.min(15000, Math.round(parsed)))
      : 300;
    setExpectedThresholdMs(safeMs);
    setInputPingMs(String(safeMs));
    await onUpdateMaxAcceptablePingMs?.(safeMs);
  };

  return (
    <section
      className={`rounded-2xl bg-white dark:bg-[#13141A] border transition-colors p-5 sm:p-6 space-y-4 ${
        statusLevel === 'critical'
          ? 'border-red-500/70 dark:border-red-500/70 shadow-sm shadow-red-500/10'
          : statusLevel === 'warning'
            ? 'border-amber-500/60 dark:border-yellow-500/50 shadow-sm shadow-amber-500/5'
            : 'border-zinc-200 dark:border-zinc-800'
      }`}
    >
      {/* Top Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`w-8 h-8 rounded-xl inline-flex items-center justify-center shrink-0 ${
                statusLevel === 'critical'
                  ? 'bg-red-500/15 text-red-600 dark:text-red-400'
                  : statusLevel === 'warning'
                    ? 'bg-amber-500/15 text-amber-600 dark:text-yellow-400'
                    : 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
              }`}
            >
              {statusLevel === 'critical' ? (
                <AlertOctagon className="w-4 h-4 animate-pulse" />
              ) : statusLevel === 'warning' ? (
                <AlertTriangle className="w-4 h-4" />
              ) : (
                <Radio className="w-4 h-4" />
              )}
            </span>

            <h2 className="text-base font-semibold text-zinc-950 dark:text-white">
              Status de Sincronização (Servidor ↔ Bot)
            </h2>

            {isSlowConnectionPing && (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md text-[11px] font-bold bg-red-600 text-white animate-pulse">
                <AlertTriangle className="w-3.5 h-3.5" />
                Conexão Lenta ({metrics.lastPingMs}ms &gt; {expectedThresholdMs}ms)
              </span>
            )}

            {!isSlowConnectionPing && statusLevel === 'critical' && (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md text-[11px] font-bold bg-red-600 text-white">
                <AlertOctagon className="w-3.5 h-3.5" />
                Alerta Crítico: Latência Acima do Limite
              </span>
            )}

            {!isSlowConnectionPing && statusLevel === 'warning' && (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md text-[11px] font-bold bg-amber-500 text-zinc-950">
                <AlertTriangle className="w-3.5 h-3.5" />
                Atenção: Acima do Limite Esperado ({expectedThresholdMs}ms)
              </span>
            )}

            {statusLevel === 'normal' && (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md text-[11px] font-semibold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Sincronizado dentro do limite ({expectedThresholdMs}ms)
              </span>
            )}
          </div>

          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            Monitora continuamente o tempo médio de resposta (ping RTT) entre o servidor e o motor do bot, disparando uma notificação visual de <strong>Conexão Lenta</strong> sempre que o ping ultrapassar o limite configurado.
          </p>
        </div>

        {/* Controls */}
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-xs">
            <label
              htmlFor="sync-max-ping-input"
              className="text-zinc-500 dark:text-zinc-400 font-medium whitespace-nowrap"
            >
              Ping máx. aceitável (ms):
            </label>
            <input
              id="sync-max-ping-input"
              type="number"
              min={20}
              max={15000}
              step={10}
              value={inputPingMs}
              onChange={(e) => {
                setInputPingMs(e.target.value);
                const val = Number(e.target.value);
                if (Number.isFinite(val) && val >= 20) {
                  setExpectedThresholdMs(Math.min(15000, Math.round(val)));
                }
              }}
              onBlur={(e) => void handleCommitPingThreshold(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleCommitPingThreshold(inputPingMs);
                }
              }}
              className="w-20 px-2 py-0.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] font-mono-num font-semibold text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
            />
          </div>

          <button
            type="button"
            disabled={isPinging}
            onClick={() => void executePing(0)}
            className="min-h-[34px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isPinging ? 'animate-spin' : ''}`} />
            <span>Medir Ping Agora</span>
          </button>

          <button
            type="button"
            disabled={isPinging}
            onClick={() => void executePing(expectedThresholdMs + 420)}
            className="min-h-[34px] px-3 rounded-xl border border-amber-500/40 bg-amber-500/10 text-xs font-semibold text-amber-700 dark:text-yellow-300 hover:bg-amber-500/20 transition-colors inline-flex items-center gap-1.5 disabled:opacity-50"
            title="Simula um pico de ping acima do limite aceitável para testar a notificação de Conexão Lenta"
          >
            <AlertTriangle className="w-3.5 h-3.5 text-amber-500" />
            <span>Simular Conexão Lenta</span>
          </button>
        </div>
      </div>

      {/* Visual Alert Notification when Slow Connection or Above Limit */}
      {isAboveExpectedLimit && (
        <div
          className={`p-3.5 rounded-xl border flex items-start gap-3 ${
            statusLevel === 'critical' || isSlowConnectionPing
              ? 'bg-red-500/12 border-red-500/60 text-red-900 dark:text-red-200'
              : 'bg-amber-500/12 border-amber-500/50 text-amber-900 dark:text-yellow-200'
          }`}
        >
          {statusLevel === 'critical' || isSlowConnectionPing ? (
            <AlertOctagon className="w-5 h-5 text-red-600 dark:text-red-400 shrink-0 mt-0.5 animate-pulse" />
          ) : (
            <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-yellow-400 shrink-0 mt-0.5" />
          )}
          <div className="text-xs space-y-0.5">
            <div className="font-bold flex flex-wrap items-center gap-2">
              <span>
                {isSlowConnectionPing
                  ? `Notificação de Conexão Lenta: Latência do servidor acima de ${expectedThresholdMs} ms!`
                  : statusLevel === 'critical'
                    ? 'Tempo de resposta/processamento em nível crítico!'
                    : `Tempo de sincronização acima do limite configurado (${expectedThresholdMs}ms)`}
              </span>
              {isSlowConnectionPing && (
                <span className="px-2 py-0.5 rounded bg-red-600 text-white text-[10px] font-bold uppercase tracking-wider">
                  Conexão Lenta
                </span>
              )}
            </div>
            <p className="opacity-90">
              Ping médio atual: <strong className="font-mono-num">{metrics.avgPingMs}ms</strong> (último:{' '}
              <strong className="font-mono-num">{metrics.lastPingMs}ms</strong> · limite máximo aceitável:{' '}
              <strong className="font-mono-num">{expectedThresholdMs}ms</strong>) · Processamento médio no painel:{' '}
              <strong className="font-mono-num">{avgProcessingMs.toFixed(1)}ms</strong>.
            </p>
          </div>
        </div>
      )}

      {/* Metrics Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {/* Average Ping */}
        <div
          className={`p-3.5 rounded-xl border ${
            metrics.avgPingMs > expectedThresholdMs
              ? 'bg-amber-500/10 border-amber-500/40'
              : 'bg-zinc-50 dark:bg-[#0B0C10] border-zinc-200/80 dark:border-zinc-800'
          }`}
        >
          <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400 flex items-center justify-between">
            <span>Ping Médio (Servidor ↔ Bot)</span>
            {metrics.avgPingMs > expectedThresholdMs ? (
              <AlertTriangle className="w-3.5 h-3.5 text-amber-500" />
            ) : (
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500" />
            )}
          </div>
          <div
            className={`mt-1 text-lg font-bold font-mono-num flex items-center gap-1.5 ${
              metrics.avgPingMs > expectedThresholdMs
                ? 'text-amber-600 dark:text-yellow-400'
                : 'text-zinc-900 dark:text-white'
            }`}
          >
            <span>{metrics.avgPingMs} ms</span>
          </div>
          <div className="text-[10px] text-zinc-500 dark:text-zinc-400 mt-0.5">
            Último ping: {metrics.lastPingMs} ms · Jitter: ±{metrics.jitterMs} ms
          </div>
        </div>

        {/* Internal Server Processing */}
        <div className="p-3.5 rounded-xl bg-zinc-50 dark:bg-[#0B0C10] border border-zinc-200/80 dark:border-zinc-800">
          <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400 flex items-center justify-between">
            <span>Resposta Interna do Motor</span>
            <Server className="w-3.5 h-3.5 text-zinc-400" />
          </div>
          <div className="mt-1 text-lg font-bold font-mono-num text-zinc-900 dark:text-white">
            {metrics.lastSample ? `${metrics.lastSample.serverInternalMs.toFixed(2)} ms` : '—'}
          </div>
          <div className="text-[10px] text-zinc-500 dark:text-zinc-400 mt-0.5">
            Pico RTT registrado: {metrics.maxPingMs} ms
          </div>
        </div>

        {/* Message Pipeline Processing */}
        <div
          className={`p-3.5 rounded-xl border ${
            avgProcessingMs > (socketSummary?.thresholdMs || BOTTLENECK_THRESHOLD_MS)
              ? 'bg-red-500/10 border-red-500/50'
              : avgProcessingMs > expectedThresholdMs
                ? 'bg-amber-500/10 border-amber-500/40'
                : 'bg-zinc-50 dark:bg-[#0B0C10] border-zinc-200/80 dark:border-zinc-800'
          }`}
        >
          <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400 flex items-center justify-between">
            <span>Processamento Médio (Bot)</span>
            {avgProcessingMs > (socketSummary?.thresholdMs || BOTTLENECK_THRESHOLD_MS) ? (
              <AlertOctagon className="w-3.5 h-3.5 text-red-500" />
            ) : avgProcessingMs > expectedThresholdMs ? (
              <AlertTriangle className="w-3.5 h-3.5 text-amber-500" />
            ) : (
              <Zap className="w-3.5 h-3.5 text-emerald-500" />
            )}
          </div>
          <div
            className={`mt-1 text-lg font-bold font-mono-num ${
              avgProcessingMs > (socketSummary?.thresholdMs || BOTTLENECK_THRESHOLD_MS)
                ? 'text-red-600 dark:text-red-400'
                : avgProcessingMs > expectedThresholdMs
                  ? 'text-amber-600 dark:text-yellow-400'
                  : 'text-zinc-900 dark:text-white'
            }`}
          >
            {avgProcessingMs.toFixed(1)} ms
          </div>
          <div className="text-[10px] text-zinc-500 dark:text-zinc-400 mt-0.5">
            Alerta vermelho: &gt; {socketSummary?.thresholdMs || BOTTLENECK_THRESHOLD_MS} ms
          </div>
        </div>

        {/* Synchronization Health */}
        <div className="p-3.5 rounded-xl bg-zinc-50 dark:bg-[#0B0C10] border border-zinc-200/80 dark:border-zinc-800">
          <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400 flex items-center justify-between">
            <span>Ciclo de Varredura do Bot</span>
            <Clock className="w-3.5 h-3.5 text-amber-500" />
          </div>
          <div className="mt-1 text-sm font-bold text-zinc-900 dark:text-white truncate">
            {metrics.lastSample?.lastScanAt
              ? `Sincronizado às ${new Date(metrics.lastSample.lastScanAt).toLocaleTimeString('pt-BR')}`
              : 'Sincronização ativa'}
          </div>
          <div className="text-[10px] text-zinc-500 dark:text-zinc-400 mt-0.5 flex items-center gap-1">
            <Activity className="w-3 h-3 text-emerald-500" />
            <span>{samples.length} amostras de ping coletadas</span>
          </div>
        </div>
      </div>

      {/* Live Ping History Bars */}
      {samples.length > 0 && (
        <div className="pt-1">
          <div className="flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400 mb-1.5">
            <span>Histórico recente de resposta (Ping Servidor ↔ Bot)</span>
            <span className="font-mono-num">
              Verde &le; {expectedThresholdMs}ms · Amarelo &gt; {expectedThresholdMs}ms · Vermelho &gt;{' '}
              {expectedThresholdMs * 2}ms
            </span>
          </div>
          <div className="h-10 rounded-xl bg-zinc-50 dark:bg-[#0B0C10] border border-zinc-200/70 dark:border-zinc-800 px-3 py-1.5 flex items-end gap-1.5">
            {samples.map((s) => {
              const ratio = s.rttMs / (expectedThresholdMs * 2.2);
              const isCritical = !s.ok || s.rttMs > expectedThresholdMs * 2;
              const isWarn = !isCritical && s.rttMs > expectedThresholdMs;
              const heightClass =
                ratio >= 0.85
                  ? 'h-full'
                  : ratio >= 0.65
                    ? 'h-5/6'
                    : ratio >= 0.45
                      ? 'h-4/6'
                      : ratio >= 0.25
                        ? 'h-3/6'
                        : 'h-2/6';
              return (
                <div
                  key={s.id}
                  className="flex-1 h-full flex items-end"
                  title={`${new Date(s.timestampIso).toLocaleTimeString('pt-BR')} — Ping: ${s.rttMs}ms`}
                >
                  <div
                    className={`w-full rounded-sm transition-all ${heightClass} ${
                      isCritical
                        ? 'bg-red-500'
                        : isWarn
                          ? 'bg-amber-500'
                          : 'bg-emerald-500'
                    }`}
                  />
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
};
