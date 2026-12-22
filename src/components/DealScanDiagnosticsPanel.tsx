import React, {useState} from 'react';
import {
  Activity,
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  RefreshCw,
  Server,
} from 'lucide-react';
import type {DealFeedMeta} from '../types.ts';

interface DealScanDiagnosticsPanelProps {
  dealFeedMeta?: DealFeedMeta;
  onTriggerFullScan?: () => Promise<void>;
}

function formatBrtTime(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(d);
  } catch {
    return d.toLocaleTimeString('pt-BR');
  }
}

function formatTriggerLabel(trigger?: 'scheduler' | 'cron' | 'manual'): string {
  if (trigger === 'cron') return 'Cron Externo';
  if (trigger === 'manual') return 'Busca Manual';
  return 'Agendador Automático';
}

export const DealScanDiagnosticsPanel: React.FC<DealScanDiagnosticsPanelProps> = ({
  dealFeedMeta,
  onTriggerFullScan,
}) => {
  const [isTriggering, setIsTriggering] = useState(false);
  const [copiedCronUrl, setCopiedCronUrl] = useState(false);
  const [showHistory, setShowHistory] = useState(false);

  const report = dealFeedMeta?.lastCycleReport;
  const recentReports = dealFeedMeta?.recentCycleReports || [];
  const isPublishing = Boolean(dealFeedMeta?.isPublishing) || isTriggering;

  const cronUrlTemplate =
    typeof window !== 'undefined'
      ? `${window.location.origin}/api/cron/scan?secret=SEU_CRON_SECRET`
      : 'https://seu-dominio.onrender.com/api/cron/scan?secret=SEU_CRON_SECRET';

  const handleCopyCronUrl = async () => {
    try {
      await navigator.clipboard.writeText(cronUrlTemplate);
      setCopiedCronUrl(true);
      window.setTimeout(() => setCopiedCronUrl(false), 2000);
    } catch {
      // Ignore clipboard failures in restricted iframes
    }
  };

  const handleTrigger = async () => {
    if (!onTriggerFullScan || isPublishing) return;
    setIsTriggering(true);
    try {
      await onTriggerFullScan();
    } finally {
      setIsTriggering(false);
    }
  };

  return (
    <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-4 sm:p-5 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <Activity className="w-5 h-5 text-amber-500 shrink-0" />
            <h3 className="text-base font-bold text-zinc-900 dark:text-zinc-100">
              Diagnóstico do Motor Multi-Loja (Último Ciclo)
            </h3>
            {isPublishing ? (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-300/60 dark:border-amber-700/60">
                <RefreshCw className="w-3 h-3 animate-spin" />
                Buscando em paralelo...
              </span>
            ) : report ? (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border border-emerald-300/50 dark:border-emerald-700/50">
                {formatTriggerLabel(report.trigger)}
              </span>
            ) : null}
          </div>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
            Execução paralela com timeout de 48s por loja (salvando parciais), rotação de páginas/termos salva no Redis e auto-expiração de lock após 3 min.
          </p>
        </div>

        {onTriggerFullScan && (
          <button
            type="button"
            disabled={isPublishing}
            onClick={() => void handleTrigger()}
            className="min-h-[38px] px-3.5 py-2 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-2 bg-amber-500 hover:bg-amber-600 disabled:opacity-60 text-zinc-950 transition-colors shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isPublishing ? 'animate-spin' : ''}`} />
            <span>{isPublishing ? 'Buscando lojas...' : 'Executar Ciclo Multi-Loja'}</span>
          </button>
        )}
      </div>

      {report ? (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <div className="rounded-xl bg-zinc-50 dark:bg-zinc-950/70 border border-zinc-200/80 dark:border-zinc-800 px-3 py-2.5">
              <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                Encontradas Brutas
              </div>
              <div className="text-lg font-bold text-zinc-900 dark:text-zinc-100 tabular-nums mt-0.5">
                {report.totalRaw}
              </div>
            </div>
            <div className="rounded-xl bg-zinc-50 dark:bg-zinc-950/70 border border-zinc-200/80 dark:border-zinc-800 px-3 py-2.5">
              <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                Duplicadas (Redis)
              </div>
              <div className="text-lg font-bold text-amber-600 dark:text-amber-400 tabular-nums mt-0.5">
                {report.totalDuplicate}
              </div>
            </div>
            <div className="rounded-xl bg-zinc-50 dark:bg-zinc-950/70 border border-zinc-200/80 dark:border-zinc-800 px-3 py-2.5">
              <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                Descartadas (Filtro)
              </div>
              <div className="text-lg font-bold text-zinc-700 dark:text-zinc-300 tabular-nums mt-0.5">
                {report.totalFiltered}
              </div>
            </div>
            <div className="rounded-xl bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/70 px-3 py-2.5">
              <div className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                Novas Salvas
              </div>
              <div className="text-lg font-bold text-emerald-700 dark:text-emerald-300 tabular-nums mt-0.5">
                {report.totalSaved}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-zinc-500 dark:text-zinc-400">
            <span className="inline-flex items-center gap-1">
              <Clock className="w-3.5 h-3.5" />
              Finalizado: <strong className="text-zinc-700 dark:text-zinc-200">{formatBrtTime(report.finishedAt)}</strong>
            </span>
            <span>
              Duração total:{' '}
              <strong className="text-zinc-700 dark:text-zinc-200">
                {(report.durationMs / 1000).toFixed(1)}s
              </strong>
            </span>
            <span>
              Lojas consultadas:{' '}
              <strong className="text-zinc-700 dark:text-zinc-200">{report.activeStoresCount}</strong>
            </span>
          </div>

          <div className="overflow-x-auto rounded-xl border border-zinc-200 dark:border-zinc-800">
            <table className="w-full text-left text-xs">
              <thead className="bg-zinc-50 dark:bg-zinc-950/80 text-zinc-500 dark:text-zinc-400 border-b border-zinc-200 dark:border-zinc-800">
                <tr>
                  <th className="py-2.5 px-3 font-semibold">Loja</th>
                  <th className="py-2.5 px-2.5 font-semibold text-right">Brutas</th>
                  <th className="py-2.5 px-2.5 font-semibold text-right">Duplicadas</th>
                  <th className="py-2.5 px-2.5 font-semibold text-right">Filtro</th>
                  <th className="py-2.5 px-2.5 font-semibold text-right">Novas Salvas</th>
                  <th className="py-2.5 px-2.5 font-semibold text-right">Págs / Tempo</th>
                  <th className="py-2.5 px-3 font-semibold">Status / Erro</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200/70 dark:divide-zinc-800/80">
                {report.perStore.map((st) => (
                  <tr key={st.storeId} className="hover:bg-zinc-50/70 dark:hover:bg-zinc-800/30">
                    <td className="py-2.5 px-3">
                      <div className="font-semibold text-zinc-900 dark:text-zinc-100">
                        {st.storeName}
                      </div>
                      {st.sourceLabel && (
                        <div className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate max-w-[220px]">
                          {st.sourceLabel}
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-2.5 text-right tabular-nums text-zinc-700 dark:text-zinc-300">
                      {st.encontradas_brutas}
                    </td>
                    <td className="py-2.5 px-2.5 text-right tabular-nums text-amber-600 dark:text-amber-400">
                      {st.descartadas_por_duplicidade}
                    </td>
                    <td className="py-2.5 px-2.5 text-right tabular-nums text-zinc-500 dark:text-zinc-400">
                      {st.descartadas_por_filtro}
                    </td>
                    <td className="py-2.5 px-2.5 text-right tabular-nums">
                      <span
                        className={`inline-flex items-center justify-center min-w-[28px] px-1.5 py-0.5 rounded-md font-bold ${
                          st.novas_salvas > 0
                            ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                            : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400'
                        }`}
                      >
                        {st.novas_salvas}
                      </span>
                    </td>
                    <td className="py-2.5 px-2.5 text-right tabular-nums text-zinc-500 dark:text-zinc-400 whitespace-nowrap">
                      {st.pagesTried}x · {(st.durationMs / 1000).toFixed(1)}s
                    </td>
                    <td className="py-2.5 px-3">
                      {st.erro ? (
                        <span className="inline-flex items-center gap-1 text-red-600 dark:text-red-400 font-medium">
                          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                          <span className="truncate max-w-[200px]" title={st.erro}>
                            {st.erro}
                          </span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-medium">
                          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                          OK
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <div className="rounded-xl bg-zinc-50 dark:bg-zinc-950/60 border border-dashed border-zinc-300 dark:border-zinc-700 p-4 text-xs text-zinc-600 dark:text-zinc-400">
          Nenhum ciclo multi-loja concluído desde o último boot. Clique em{' '}
          <strong>Executar Ciclo Multi-Loja</strong> ou aguarde o próximo disparo automático para
          visualizar o resumo detalhado por loja.
        </div>
      )}

      <div className="rounded-xl bg-zinc-50 dark:bg-zinc-950/70 border border-zinc-200/80 dark:border-zinc-800 p-3 space-y-2">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-800 dark:text-zinc-200">
            <Server className="w-3.5 h-3.5 text-amber-500" />
            <span>Rota de Cron Externo (anti-hibernação no Render / cron-job.org)</span>
          </div>
          {recentReports.length > 1 && (
            <button
              type="button"
              onClick={() => setShowHistory((v) => !v)}
              className="text-[11px] font-semibold text-amber-600 dark:text-amber-400 hover:underline"
            >
              {showHistory
                ? 'Ocultar histórico'
                : `Ver últimos ${recentReports.length} ciclos`}
            </button>
          )}
        </div>
        <div className="flex items-center gap-2">
          <code className="flex-1 min-w-0 truncate px-2.5 py-1.5 rounded-lg bg-zinc-900 text-amber-300 text-[11px] font-mono">
            GET {cronUrlTemplate}
          </code>
          <button
            type="button"
            onClick={() => void handleCopyCronUrl()}
            className="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-zinc-200 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200 hover:opacity-90 inline-flex items-center gap-1 shrink-0"
          >
            {copiedCronUrl ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copiedCronUrl ? 'Copiado' : 'Copiar'}</span>
          </button>
        </div>
        <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
          Defina a variável <code className="font-mono">CRON_SECRET</code> no Render e agende esta
          URL a cada 5 ou 10 minutos no cron-job.org (também aceita header{' '}
          <code className="font-mono">x-cron-secret</code>).
        </p>
      </div>

      {showHistory && recentReports.length > 1 && (
        <div className="space-y-1.5 pt-1">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
            Histórico Recente de Ciclos
          </div>
          <div className="space-y-1">
            {recentReports.slice(1).map((item) => (
              <div
                key={item.cycleId}
                className="flex flex-wrap items-center justify-between gap-2 text-xs px-3 py-2 rounded-lg bg-zinc-50 dark:bg-zinc-950/60 border border-zinc-200/70 dark:border-zinc-800/70"
              >
                <span className="font-medium text-zinc-700 dark:text-zinc-300">
                  {formatBrtTime(item.finishedAt)} · {formatTriggerLabel(item.trigger)}
                </span>
                <span className="text-zinc-500 dark:text-zinc-400 tabular-nums">
                  Brutas: {item.totalRaw} · Dup: {item.totalDuplicate} · Filtro: {item.totalFiltered}{' '}
                  · <strong className="text-emerald-600 dark:text-emerald-400">Novas: {item.totalSaved}</strong> (
                  {(item.durationMs / 1000).toFixed(1)}s)
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
