import React, {useEffect, useMemo, useState} from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  Flame,
  Gauge,
  Trash2,
  Zap,
} from 'lucide-react';
import {
  BOTTLENECK_THRESHOLD_MS,
  subscribeSocketDiagnostics,
  type SocketDiagnosticEntry,
  type SocketDiagnosticsSummary,
} from '../hooks/useBotSocket.ts';
import {exportDiagnosticLogsAsTxt} from '../utils/diagnosticReport.ts';

type FilterMode = 'all' | 'bottlenecks' | 'errors';

function formatDurationLabel(ms: number): string {
  if (ms >= 1000) {
    return `${(ms / 1000).toFixed(2)}s (${Math.round(ms)}ms)`;
  }
  return `${ms.toFixed(1)}ms`;
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${bytes} B`;
}

export function MessagePerformanceMonitor() {
  const [summary, setSummary] = useState<SocketDiagnosticsSummary>({
    totalFrames: 0,
    deserializationErrors: 0,
    schemaWarnings: 0,
    delayedFrames: 0,
    bottleneckTwoSecFrames: 0,
    avgDisplayMs: 0,
    maxDisplayMs: 0,
    thresholdMs: BOTTLENECK_THRESHOLD_MS,
    estimatedClockOffsetMs: null,
    lastFrameAt: null,
    recentLogs: [],
  });
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [expandedSeq, setExpandedSeq] = useState<number | null>(null);
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [exportingTxt, setExportingTxt] = useState(false);
  const [exportedFeedback, setExportedFeedback] = useState<string | null>(null);

  useEffect(() => {
    return subscribeSocketDiagnostics((nextSummary) => {
      setSummary({
        ...nextSummary,
        recentLogs: [...nextSummary.recentLogs],
      });
    });
  }, []);

  const activeThresholdMs = summary.thresholdMs || BOTTLENECK_THRESHOLD_MS;

  const filteredLogs = useMemo(() => {
    return summary.recentLogs.filter((entry) => {
      const isOverThreshold =
        entry.exceedsTwoSeconds || entry.totalDisplayMs > activeThresholdMs;
      if (filterMode === 'bottlenecks') {
        return isOverThreshold;
      }
      if (filterMode === 'errors') {
        return (
          isOverThreshold ||
          entry.status === 'deserialization_error' ||
          entry.status === 'schema_warning' ||
          entry.status === 'unhandled_type' ||
          entry.status === 'delayed'
        );
      }
      return true;
    });
  }, [summary.recentLogs, filterMode, activeThresholdMs]);

  const handleSimulateBottleneck = () => {
    window.__BOT_SOCKET_DIAGNOSTICS__?.simulateMessage({
      simulatedDelayMs: Math.round(activeThresholdMs * 1.25),
      type: 'price:updated',
    });
  };

  const handleSimulateFast = () => {
    window.__BOT_SOCKET_DIAGNOSTICS__?.simulateMessage({
      simulatedDelayMs: Math.max(15, Math.min(80, Math.round(activeThresholdMs * 0.15))),
      type: 'alert:triggered',
    });
  };

  const handleClearLogs = () => {
    window.__BOT_SOCKET_DIAGNOSTICS__?.clear();
    setExpandedSeq(null);
  };

  const handleExportTxt = async () => {
    if (exportingTxt) return;
    setExportingTxt(true);
    try {
      const result = await exportDiagnosticLogsAsTxt();
      setExportedFeedback(`Exportado (${result.totalEntries} logs)`);
      window.setTimeout(() => setExportedFeedback(null), 3500);
    } finally {
      setExportingTxt(false);
    }
  };

  const hasActiveBottlenecks = summary.bottleneckTwoSecFrames > 0;

  return (
    <section
      className={`rounded-2xl bg-white dark:bg-[#13141A] border transition-colors p-5 sm:p-6 space-y-4 ${
        hasActiveBottlenecks
          ? 'border-red-500/60 dark:border-red-500/60 shadow-sm shadow-red-500/5'
          : 'border-zinc-200 dark:border-zinc-800'
      }`}
    >
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`w-8 h-8 rounded-xl inline-flex items-center justify-center shrink-0 ${
                hasActiveBottlenecks
                  ? 'bg-red-500/15 text-red-600 dark:text-red-400'
                  : 'bg-amber-500/15 text-amber-600 dark:text-yellow-400'
              }`}
            >
              <Gauge className="w-4 h-4" />
            </span>
            <h2 className="text-base font-semibold text-zinc-950 dark:text-white">
              Monitor de Performance em Tempo Real (Recepção → Exibição no Painel)
            </h2>
            {hasActiveBottlenecks ? (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md text-[11px] font-bold bg-red-600 text-white">
                <Flame className="w-3 h-3" />
                {summary.bottleneckTwoSecFrames}{' '}
                {summary.bottleneckTwoSecFrames === 1
                  ? `Gargalo > ${activeThresholdMs}ms`
                  : `Gargalos > ${activeThresholdMs}ms`}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md text-[11px] font-semibold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                <CheckCircle2 className="w-3 h-3" />
                Latência Normal (&le; {activeThresholdMs}ms)
              </span>
            )}
          </div>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            Mede o tempo completo de cada mensagem WebSocket desde a recepção, desserialização JSON, aplicação no estado até a renderização no painel. Mensagens acima do limiar configurado de{' '}
            <strong className="text-red-600 dark:text-red-400">
              {activeThresholdMs} ms ({(activeThresholdMs / 1000).toFixed(2)}s)
            </strong>{' '}
            são destacadas em vermelho para depuração imediata.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleSimulateFast}
            className="min-h-[34px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors inline-flex items-center gap-1.5"
            title="Registra uma mensagem rápida abaixo do limiar configurado"
          >
            <Zap className="w-3.5 h-3.5 text-emerald-500" />
            <span>Testar Rápida</span>
          </button>

          <button
            type="button"
            onClick={handleSimulateBottleneck}
            className="min-h-[34px] px-3 rounded-xl border border-red-500/40 bg-red-500/10 text-xs font-semibold text-red-700 dark:text-red-300 hover:bg-red-500/20 transition-colors inline-flex items-center gap-1.5"
            title={`Simula uma mensagem com latência > ${activeThresholdMs}ms para testar o alerta vermelho`}
          >
            <AlertTriangle className="w-3.5 h-3.5 text-red-500" />
            <span>Simular Gargalo (&gt; {activeThresholdMs}ms)</span>
          </button>

          <button
            type="button"
            onClick={() => void handleExportTxt()}
            disabled={exportingTxt}
            className="min-h-[34px] px-3 rounded-xl border border-amber-500/40 dark:border-yellow-400/40 bg-amber-500/10 dark:bg-yellow-400/10 text-xs font-semibold text-amber-800 dark:text-yellow-300 hover:bg-amber-500/20 dark:hover:bg-yellow-400/20 transition-colors inline-flex items-center gap-1.5 disabled:opacity-50"
            title="Exporta o relatório completo de diagnóstico atual como um arquivo .txt para suporte técnico ou análise externa"
          >
            <Download className="w-3.5 h-3.5" />
            <span>{exportingTxt ? 'Exportando...' : exportedFeedback || 'Exportar Log (.txt)'}</span>
          </button>

          <button
            type="button"
            onClick={handleClearLogs}
            className="min-h-[34px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-medium text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors inline-flex items-center gap-1"
            title="Limpar histórico de performance"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Limpar</span>
          </button>

          <button
            type="button"
            onClick={() => setIsCollapsed((prev) => !prev)}
            className="min-h-[34px] px-2.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-medium text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors inline-flex items-center gap-1"
          >
            {isCollapsed ? <ChevronDown className="w-4 h-4" /> : <ChevronUp className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {/* KPI Metrics Row */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="p-3.5 rounded-xl bg-zinc-50 dark:bg-[#0B0C10] border border-zinc-200/80 dark:border-zinc-800">
          <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400 flex items-center justify-between">
            <span>Mensagens Capturadas</span>
            <Activity className="w-3.5 h-3.5 text-zinc-400" />
          </div>
          <div className="mt-1 text-lg font-bold font-mono-num text-zinc-900 dark:text-white">
            {summary.totalFrames}
          </div>
          <div className="text-[10px] text-zinc-500 dark:text-zinc-400 mt-0.5">
            {summary.lastFrameAt
              ? `Última às ${new Date(summary.lastFrameAt).toLocaleTimeString('pt-BR')}`
              : 'Aguardando tráfego'}
          </div>
        </div>

        <div className="p-3.5 rounded-xl bg-zinc-50 dark:bg-[#0B0C10] border border-zinc-200/80 dark:border-zinc-800">
          <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400 flex items-center justify-between">
            <span>Tempo Médio (Painel)</span>
            <Clock className="w-3.5 h-3.5 text-amber-500" />
          </div>
          <div
            className={`mt-1 text-lg font-bold font-mono-num ${
              summary.avgDisplayMs > activeThresholdMs
                ? 'text-red-600 dark:text-red-400'
                : 'text-zinc-900 dark:text-white'
            }`}
          >
            {formatDurationLabel(summary.avgDisplayMs)}
          </div>
          <div className="text-[10px] text-zinc-500 dark:text-zinc-400 mt-0.5">
            Recepção + Parse + Render
          </div>
        </div>

        <div
          className={`p-3.5 rounded-xl border ${
            summary.maxDisplayMs > activeThresholdMs
              ? 'bg-red-500/10 border-red-500/40'
              : 'bg-zinc-50 dark:bg-[#0B0C10] border-zinc-200/80 dark:border-zinc-800'
          }`}
        >
          <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400 flex items-center justify-between">
            <span>Pico de Processamento</span>
            <Gauge
              className={`w-3.5 h-3.5 ${
                summary.maxDisplayMs > activeThresholdMs ? 'text-red-500' : 'text-zinc-400'
              }`}
            />
          </div>
          <div
            className={`mt-1 text-lg font-bold font-mono-num ${
              summary.maxDisplayMs > activeThresholdMs
                ? 'text-red-600 dark:text-red-400'
                : 'text-zinc-900 dark:text-white'
            }`}
          >
            {formatDurationLabel(summary.maxDisplayMs)}
          </div>
          <div className="text-[10px] text-zinc-500 dark:text-zinc-400 mt-0.5">
            Limiar vermelho: {activeThresholdMs} ms ({(activeThresholdMs / 1000).toFixed(2)}s)
          </div>
        </div>

        <div
          className={`p-3.5 rounded-xl border ${
            hasActiveBottlenecks
              ? 'bg-red-500/15 border-red-500/60'
              : 'bg-zinc-50 dark:bg-[#0B0C10] border-zinc-200/80 dark:border-zinc-800'
          }`}
        >
          <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400 flex items-center justify-between">
            <span>Gargalos (&gt; {activeThresholdMs}ms)</span>
            <AlertTriangle
              className={`w-3.5 h-3.5 ${
                hasActiveBottlenecks ? 'text-red-500' : 'text-emerald-500'
              }`}
            />
          </div>
          <div
            className={`mt-1 text-lg font-bold font-mono-num ${
              hasActiveBottlenecks
                ? 'text-red-600 dark:text-red-300'
                : 'text-emerald-600 dark:text-emerald-400'
            }`}
          >
            {summary.bottleneckTwoSecFrames}
          </div>
          <div className="text-[10px] text-zinc-500 dark:text-zinc-400 mt-0.5">
            {summary.deserializationErrors > 0
              ? `${summary.deserializationErrors} erro(s) de desserialização`
              : '0 erros de desserialização'}
          </div>
        </div>
      </div>

      {!isCollapsed && (
        <div className="space-y-3">
          {/* Filter Tabs */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setFilterMode('all')}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                  filterMode === 'all'
                    ? 'bg-zinc-900 dark:bg-yellow-400 text-white dark:text-zinc-950'
                    : 'bg-zinc-100 dark:bg-zinc-800/80 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-800'
                }`}
              >
                Todos os Logs ({summary.recentLogs.length})
              </button>
              <button
                type="button"
                onClick={() => setFilterMode('bottlenecks')}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors inline-flex items-center gap-1.5 ${
                  filterMode === 'bottlenecks'
                    ? 'bg-red-600 text-white'
                    : hasActiveBottlenecks
                      ? 'bg-red-500/15 text-red-700 dark:text-red-300 border border-red-500/30 hover:bg-red-500/25'
                      : 'bg-zinc-100 dark:bg-zinc-800/80 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-800'
                }`}
              >
                <Flame className="w-3.5 h-3.5" />
                <span>Acima de {activeThresholdMs}ms ({summary.bottleneckTwoSecFrames})</span>
              </button>
              <button
                type="button"
                onClick={() => setFilterMode('errors')}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                  filterMode === 'errors'
                    ? 'bg-amber-600 text-white'
                    : 'bg-zinc-100 dark:bg-zinc-800/80 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-800'
                }`}
              >
                Alertas &amp; Lentidão ({summary.delayedFrames + summary.deserializationErrors + summary.schemaWarnings})
              </button>
            </div>

            <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
              Clique em qualquer registro para inspecionar o payload completo
            </span>
          </div>

          {/* Log List */}
          <div className="max-h-[360px] overflow-y-auto space-y-2 pr-1">
            {filteredLogs.length === 0 ? (
              <div className="p-6 rounded-xl border border-dashed border-zinc-200 dark:border-zinc-800 text-center text-xs text-zinc-500 dark:text-zinc-400">
                {filterMode === 'bottlenecks'
                  ? `Nenhum log ultrapassou o limiar configurado de ${activeThresholdMs}ms até o momento. Clique em "Simular Gargalo (> ${activeThresholdMs}ms)" acima para testar o destaque vermelho.`
                  : 'Nenhuma mensagem registrada neste filtro.'}
              </div>
            ) : (
              filteredLogs.map((entry: SocketDiagnosticEntry) => {
                const isOverTwoSec =
                  entry.exceedsTwoSeconds || entry.totalDisplayMs > activeThresholdMs;
                const isError =
                  entry.status === 'deserialization_error' ||
                  entry.status === 'schema_warning' ||
                  entry.status === 'unhandled_type';
                const isExpanded = expandedSeq === entry.seq;

                return (
                  <div
                    key={entry.seq}
                    className={`rounded-xl border transition-all ${
                      isOverTwoSec
                        ? 'bg-red-500/12 dark:bg-red-950/35 border-red-500/70 dark:border-red-500/70 text-red-950 dark:text-red-100 shadow-sm shadow-red-500/10'
                        : isError
                          ? 'bg-amber-500/10 border-amber-500/40 text-zinc-900 dark:text-zinc-100'
                          : 'bg-zinc-50/80 dark:bg-[#0B0C10] border-zinc-200/80 dark:border-zinc-800/90 text-zinc-900 dark:text-zinc-100'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedSeq((prev) => (prev === entry.seq ? null : entry.seq))
                      }
                      className="w-full text-left px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                    >
                      <div className="flex flex-wrap items-center gap-2 min-w-0">
                        <span
                          className={`font-mono-num text-[11px] font-bold px-2 py-0.5 rounded ${
                            isOverTwoSec
                              ? 'bg-red-600 text-white'
                              : 'bg-zinc-200/80 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300'
                          }`}
                        >
                          #{entry.seq}
                        </span>

                        <span className="font-mono text-xs font-semibold truncate">
                          {entry.type}
                        </span>

                        {isOverTwoSec && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-red-600 text-white text-[10px] font-bold uppercase tracking-wider">
                            <AlertTriangle className="w-3 h-3" />
                            Gargalo &gt; {activeThresholdMs}ms
                          </span>
                        )}

                        {entry.status === 'deserialization_error' && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-red-700 text-white text-[10px] font-bold uppercase">
                            Erro de Desserialização
                          </span>
                        )}

                        <span
                          className={`text-xs truncate ${
                            isOverTwoSec
                              ? 'text-red-800 dark:text-red-200 font-medium'
                              : 'text-zinc-500 dark:text-zinc-400'
                          }`}
                        >
                          {entry.payloadSummary} · {formatByteSize(entry.rawByteSize)}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-3 shrink-0">
                        <div className="text-[11px] font-mono-num text-zinc-500 dark:text-zinc-400 hidden md:flex items-center gap-2">
                          <span>
                            Trânsito:{' '}
                            <strong className="text-zinc-700 dark:text-zinc-200">
                              {(entry.estimatedTransitLagMs ?? 0).toFixed(1)}ms
                            </strong>
                          </span>
                          <span>·</span>
                          <span>
                            Parse:{' '}
                            <strong className="text-zinc-700 dark:text-zinc-200">
                              {entry.parseDurationMs.toFixed(1)}ms
                            </strong>
                          </span>
                          <span>·</span>
                          <span>
                            State:{' '}
                            <strong className="text-zinc-700 dark:text-zinc-200">
                              {entry.handlerDurationMs.toFixed(1)}ms
                            </strong>
                          </span>
                          <span>·</span>
                          <span>
                            Painel:{' '}
                            <strong className="text-zinc-700 dark:text-zinc-200">
                              {entry.renderCommitMs.toFixed(1)}ms
                            </strong>
                          </span>
                        </div>

                        <span
                          className={`font-mono-num text-xs font-bold px-2.5 py-1 rounded-lg ${
                            isOverTwoSec
                              ? 'bg-red-600 text-white'
                              : entry.totalDisplayMs > 500
                                ? 'bg-amber-500/20 text-amber-700 dark:text-yellow-300'
                                : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          }`}
                        >
                          Total: {formatDurationLabel(entry.totalDisplayMs)}
                        </span>

                        <span className="text-[11px] font-mono-num text-zinc-400">
                          {new Date(entry.receivedAtIso).toLocaleTimeString('pt-BR')}
                        </span>
                      </div>
                    </button>

                    {isExpanded && (
                      <div
                        className={`px-3.5 pb-3 pt-2 border-t text-xs space-y-2 ${
                          isOverTwoSec
                            ? 'border-red-500/40 bg-red-950/20'
                            : 'border-zinc-200/70 dark:border-zinc-800'
                        }`}
                      >
                        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-[11px] font-mono-num">
                          <div className="p-2 rounded-lg bg-white/70 dark:bg-zinc-900/80 border border-zinc-200/60 dark:border-zinc-800">
                            <span className="text-zinc-500 dark:text-zinc-400 block">
                              1. Trânsito Rede
                            </span>
                            <strong className="text-zinc-900 dark:text-white">
                              {(entry.estimatedTransitLagMs ?? 0).toFixed(2)} ms
                            </strong>
                          </div>
                          <div className="p-2 rounded-lg bg-white/70 dark:bg-zinc-900/80 border border-zinc-200/60 dark:border-zinc-800">
                            <span className="text-zinc-500 dark:text-zinc-400 block">
                              2. JSON.parse
                            </span>
                            <strong className="text-zinc-900 dark:text-white">
                              {entry.parseDurationMs.toFixed(2)} ms
                            </strong>
                          </div>
                          <div className="p-2 rounded-lg bg-white/70 dark:bg-zinc-900/80 border border-zinc-200/60 dark:border-zinc-800">
                            <span className="text-zinc-500 dark:text-zinc-400 block">
                              3. Handler Estado
                            </span>
                            <strong className="text-zinc-900 dark:text-white">
                              {entry.handlerDurationMs.toFixed(2)} ms
                            </strong>
                          </div>
                          <div className="p-2 rounded-lg bg-white/70 dark:bg-zinc-900/80 border border-zinc-200/60 dark:border-zinc-800">
                            <span className="text-zinc-500 dark:text-zinc-400 block">
                              4. Commit Painel
                            </span>
                            <strong className="text-zinc-900 dark:text-white">
                              {entry.renderCommitMs.toFixed(2)} ms
                            </strong>
                          </div>
                          <div
                            className={`p-2 rounded-lg border ${
                              isOverTwoSec
                                ? 'bg-red-600 text-white border-red-500'
                                : 'bg-white/70 dark:bg-zinc-900/80 border-zinc-200/60 dark:border-zinc-800'
                            }`}
                          >
                            <span
                              className={`block ${
                                isOverTwoSec ? 'text-red-100' : 'text-zinc-500 dark:text-zinc-400'
                              }`}
                            >
                              Tempo Total (Fim-a-Fim)
                            </span>
                            <strong>{formatDurationLabel(entry.totalDisplayMs)}</strong>
                          </div>
                        </div>

                        {entry.errorDetail && (
                          <div className="p-2.5 rounded-lg bg-red-600/15 border border-red-500/40 text-red-700 dark:text-red-300 font-medium">
                            Detalhe do erro: {entry.errorDetail}
                          </div>
                        )}

                        <div>
                          <div className="text-[11px] font-semibold text-zinc-600 dark:text-zinc-300 mb-1">
                            Payload Completo Capturado:
                          </div>
                          <pre className="p-3 rounded-lg bg-zinc-950 text-zinc-100 font-mono text-[11px] overflow-x-auto max-h-48">
                            {JSON.stringify(entry.payload, null, 2)}
                          </pre>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </section>
  );
}
