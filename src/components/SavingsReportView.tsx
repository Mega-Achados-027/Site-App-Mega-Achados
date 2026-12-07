import React, {useMemo, useState} from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {ArrowDownRight, ArrowUpRight, BarChart3, Download, TrendingUp} from 'lucide-react';
import type {AlertNotification, MonthlySavingsEntry} from '../types.ts';
import {formatBRL, formatDateTime} from '../utils/format.ts';

interface SavingsReportViewProps {
  monthlySavings: MonthlySavingsEntry[];
  alerts: AlertNotification[];
}

type PeriodFilter = 'year' | 'last6' | 'h1' | 'h2';

interface EnrichedMonthlyEntry extends MonthlySavingsEntry {
  momDiff: number;
  momPercent: number | null;
  avgSavedPerDeal: number;
  isBestMonth: boolean;
  isLatestMonth: boolean;
}

export const SavingsReportView: React.FC<SavingsReportViewProps> = ({
  monthlySavings,
  alerts,
}) => {
  const [periodFilter, setPeriodFilter] = useState<PeriodFilter>('year');
  const [selectedMonthKey, setSelectedMonthKey] = useState<string | null>(null);

  const enrichedAllMonths = useMemo<EnrichedMonthlyEntry[]>(() => {
    const sorted = [...monthlySavings].sort((a, b) => a.monthKey.localeCompare(b.monthKey));
    const maxSaved = sorted.reduce((max, m) => Math.max(max, m.savedTotal), 0);
    const latestKey = sorted.length > 0 ? sorted[sorted.length - 1].monthKey : '';

    return sorted.map((entry, idx) => {
      const prev = idx > 0 ? sorted[idx - 1] : null;
      const momDiff = prev ? entry.savedTotal - prev.savedTotal : 0;
      const momPercent =
        prev && prev.savedTotal > 0 ? ((entry.savedTotal - prev.savedTotal) / prev.savedTotal) * 100 : null;
      const avgSavedPerDeal =
        entry.dealsPurchased > 0 ? entry.savedTotal / entry.dealsPurchased : 0;

      return {
        ...entry,
        momDiff,
        momPercent,
        avgSavedPerDeal,
        isBestMonth: maxSaved > 0 && entry.savedTotal === maxSaved,
        isLatestMonth: entry.monthKey === latestKey,
      };
    });
  }, [monthlySavings]);

  const filteredMonths = useMemo<EnrichedMonthlyEntry[]>(() => {
    if (periodFilter === 'last6') {
      return enrichedAllMonths.slice(-6);
    }
    if (periodFilter === 'h1') {
      return enrichedAllMonths.filter((m) => {
        const monthNum = Number(m.monthKey.split('-')[1] || 0);
        return monthNum >= 1 && monthNum <= 6;
      });
    }
    if (periodFilter === 'h2') {
      return enrichedAllMonths.filter((m) => {
        const monthNum = Number(m.monthKey.split('-')[1] || 0);
        return monthNum >= 7 && monthNum <= 12;
      });
    }
    return enrichedAllMonths;
  }, [enrichedAllMonths, periodFilter]);

  const totals = useMemo(() => {
    const source = filteredMonths.length > 0 ? filteredMonths : enrichedAllMonths;
    const totalSaved = source.reduce((s, m) => s + m.savedTotal, 0);
    const totalDeals = source.reduce((s, m) => s + m.dealsPurchased, 0);
    const totalAlerts = source.reduce((s, m) => s + m.alertsTriggered, 0);
    const avgDiscount =
      source.length > 0 ? source.reduce((s, m) => s + m.avgDiscount, 0) / source.length : 0;
    const avgMonthlySaved = source.length > 0 ? totalSaved / source.length : 0;
    const latestMonth = enrichedAllMonths[enrichedAllMonths.length - 1];
    const bestMonth = source.reduce<EnrichedMonthlyEntry | null>(
      (best, cur) => (!best || cur.savedTotal > best.savedTotal ? cur : best),
      null,
    );
    return {
      totalSaved,
      totalDeals,
      totalAlerts,
      avgDiscount,
      avgMonthlySaved,
      latestMonth,
      bestMonth,
      monthsCount: source.length,
    };
  }, [filteredMonths, enrichedAllMonths]);

  const focusedMonth = useMemo(() => {
    if (selectedMonthKey) {
      const found = enrichedAllMonths.find((m) => m.monthKey === selectedMonthKey);
      if (found) return found;
    }
    return totals.latestMonth || null;
  }, [selectedMonthKey, enrichedAllMonths, totals.latestMonth]);

  const purchasedAlerts = useMemo(() => alerts.filter((a) => a.purchased), [alerts]);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-zinc-950 dark:text-white tracking-tight">
            Relatórios Mensais de Economia
          </h1>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            Compare visualmente o total economizado mês a mês e acompanhe a evolução do desempenho do bot ao longo do ano.
          </p>
        </div>

        <a
          href="/api/savings/export"
          download="mega-achados-027-economia-mensal.csv"
          className="min-h-[42px] px-4 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0"
        >
          <Download className="w-4 h-4" />
          <span>Baixar Relatório CSV</span>
        </a>
      </div>

      {/* 4-Column KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-5">
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            Economia Acumulada ({totals.monthsCount} meses)
          </p>
          <p className="mt-1.5 text-2xl font-bold font-mono-num text-amber-700 dark:text-yellow-400">
            {formatBRL(totals.totalSaved)}
          </p>
          <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400 font-mono-num">
            Média de {formatBRL(totals.avgMonthlySaved)}/mês
          </p>
        </div>

        <div className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-5">
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            Mês Atual ({totals.latestMonth?.label || '—'})
          </p>
          <p className="mt-1.5 text-2xl font-bold font-mono-num text-zinc-950 dark:text-white">
            {formatBRL(totals.latestMonth?.savedTotal || 0)}
          </p>
          {totals.latestMonth?.momPercent !== null && totals.latestMonth?.momPercent !== undefined && (
            <p
              className={`mt-0.5 text-xs font-mono-num inline-flex items-center gap-0.5 ${
                totals.latestMonth.momPercent >= 0
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-red-600 dark:text-red-400'
              }`}
            >
              {totals.latestMonth.momPercent >= 0 ? (
                <ArrowUpRight className="w-3.5 h-3.5" />
              ) : (
                <ArrowDownRight className="w-3.5 h-3.5" />
              )}
              <span>
                {totals.latestMonth.momPercent >= 0 ? '+' : ''}
                {totals.latestMonth.momPercent.toFixed(1).replace('.', ',')}% vs. mês anterior
              </span>
            </p>
          )}
        </div>

        <div className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-5">
          <p className="text-xs text-zinc-500 dark:text-zinc-400">Melhor Mês do Período</p>
          <p className="mt-1.5 text-2xl font-bold font-mono-num text-emerald-600 dark:text-emerald-400">
            {totals.bestMonth ? formatBRL(totals.bestMonth.savedTotal) : '—'}
          </p>
          <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
            {totals.bestMonth
              ? `${totals.bestMonth.label} (${totals.bestMonth.monthKey}) · ${totals.bestMonth.topStore}`
              : 'Sem dados'}
          </p>
        </div>

        <div className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-5">
          <p className="text-xs text-zinc-500 dark:text-zinc-400">Desempenho Geral do Bot</p>
          <p className="mt-1.5 text-2xl font-bold font-mono-num text-red-600 dark:text-red-400">
            {totals.avgDiscount.toFixed(1).replace('.', ',')}% desc.
          </p>
          <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400 font-mono-num">
            {totals.totalDeals} compras · {totals.totalAlerts} alertas
          </p>
        </div>
      </div>

      {/* Annual Month-by-Month Recharts BarChart */}
      <div className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-5 sm:p-6 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
              <span className="inline-flex items-center gap-1.5 font-medium text-zinc-900 dark:text-zinc-200">
                <BarChart3 className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
                Comparativo Anual do Bot
              </span>
              <span aria-hidden="true">·</span>
              <span>Clique em qualquer barra para inspecionar o mês</span>
            </div>
            <h2 className="mt-1 text-base sm:text-lg font-bold text-zinc-950 dark:text-white">
              Total Economizado Mês a Mês ao Longo do Ano (R$)
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Comparação visual direta do desempenho mensal do robô com linha de média anual ({formatBRL(totals.avgMonthlySaved)}/mês).
            </p>
          </div>

          {/* Interactive Period Filter Buttons */}
          <div className="flex flex-wrap items-center gap-1 p-1 rounded-xl bg-zinc-100 dark:bg-[#0B0C10] border border-zinc-200/80 dark:border-zinc-800 self-start lg:self-auto">
            {(
              [
                {id: 'year', label: 'Ano Completo (12m)'},
                {id: 'last6', label: 'Últimos 6 Meses'},
                {id: 'h1', label: '1º Semestre'},
                {id: 'h2', label: '2º Semestre'},
              ] as Array<{id: PeriodFilter; label: string}>
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setPeriodFilter(tab.id)}
                className={`min-h-[34px] px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
                  periodFilter === tab.id
                    ? 'bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 shadow-sm'
                    : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-950 dark:hover:text-white'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {/* Chart Legend Strip */}
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-zinc-500 dark:text-zinc-400">
          <div className="flex flex-wrap items-center gap-4">
            <span className="inline-flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-sm bg-emerald-500 inline-block" />
              <span>Recorde / Melhor Mês</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-sm bg-yellow-400 inline-block" />
              <span>Acima da Média Mensal</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-3 h-3 rounded-sm bg-amber-600/70 inline-block" />
              <span>Abaixo da Média Mensal</span>
            </span>
          </div>
          <span className="font-mono-num">
            Linha tracejada: média de {formatBRL(totals.avgMonthlySaved)}/mês
          </span>
        </div>

        <div className="h-80 w-full min-w-0">
          <ResponsiveContainer width="100%" height="100%" minWidth={1} minHeight={1}>
            <BarChart
              data={filteredMonths}
              margin={{top: 14, right: 16, left: 4, bottom: 4}}
              onClick={(state) => {
                if (state && state.activeLabel) {
                  const clicked = filteredMonths.find((m) => m.label === state.activeLabel);
                  if (clicked) {
                    setSelectedMonthKey(clicked.monthKey);
                  }
                }
              }}
            >
              <CartesianGrid
                strokeDasharray="3 3"
                stroke="rgba(161, 161, 170, 0.16)"
                vertical={false}
              />
              <XAxis
                dataKey="label"
                tick={{fontSize: 12, fill: '#A1A1AA', fontWeight: 600}}
                axisLine={false}
                tickLine={false}
              />
              <YAxis
                tick={{fontSize: 11, fill: '#71717A'}}
                axisLine={false}
                tickLine={false}
                width={74}
                tickFormatter={(v: number) => `R$ ${v.toLocaleString('pt-BR')}`}
              />
              {totals.avgMonthlySaved > 0 && (
                <ReferenceLine
                  y={totals.avgMonthlySaved}
                  stroke="#EF4444"
                  strokeDasharray="4 4"
                  strokeWidth={1.5}
                />
              )}
              <Tooltip
                cursor={{fill: 'rgba(250, 204, 21, 0.08)'}}
                content={({active, payload}) => {
                  if (!active || !payload || !payload[0]) return null;
                  const entry = payload[0].payload as EnrichedMonthlyEntry;
                  return (
                    <div className="rounded-xl bg-[#07070A] text-white px-4 py-3 shadow-xl border border-zinc-800 text-xs space-y-1">
                      <div className="flex items-center justify-between gap-4">
                        <p className="font-semibold text-zinc-100">
                          {entry.label} · {entry.monthKey}
                        </p>
                        {entry.isBestMonth && (
                          <span className="text-[11px] font-semibold text-emerald-400">
                            Recorde do Ano
                          </span>
                        )}
                      </div>
                      <p className="text-lg font-bold font-mono-num text-yellow-400">
                        {formatBRL(entry.savedTotal)}
                      </p>
                      {entry.momPercent !== null && (
                        <p
                          className={`font-mono-num text-[11px] ${
                            entry.momPercent >= 0 ? 'text-emerald-400' : 'text-red-400'
                          }`}
                        >
                          {entry.momPercent >= 0 ? '+' : ''}
                          {entry.momPercent.toFixed(1).replace('.', ',')}% em relação ao mês anterior (
                          {entry.momDiff >= 0 ? '+' : ''}
                          {formatBRL(entry.momDiff)})
                        </p>
                      )}
                      <div className="pt-1 border-t border-zinc-800 text-zinc-400 space-y-0.5">
                        <p>
                          {entry.dealsPurchased} compras · {entry.alertsTriggered} alertas disparados
                        </p>
                        <p>
                          Economia média por compra: {formatBRL(entry.avgSavedPerDeal)} ({entry.avgDiscount.toFixed(1).replace('.', ',')}% desc.)
                        </p>
                        <p>Loja destaque: {entry.topStore}</p>
                      </div>
                    </div>
                  );
                }}
              />
              <Bar
                dataKey="savedTotal"
                name="Total Economizado"
                radius={[8, 8, 0, 0]}
                maxBarSize={48}
                className="cursor-pointer"
              >
                {filteredMonths.map((entry) => {
                  const isSelected = focusedMonth?.monthKey === entry.monthKey;
                  const fill = entry.isBestMonth
                    ? '#10B981'
                    : entry.savedTotal >= totals.avgMonthlySaved
                      ? '#FACC15'
                      : '#D97706';
                  return (
                    <Cell
                      key={entry.monthKey}
                      fill={fill}
                      stroke={isSelected ? '#FFFFFF' : 'none'}
                      strokeWidth={isSelected ? 2 : 0}
                    />
                  );
                })}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>

        {/* Focused Month Inspection Bar */}
        {focusedMonth && (
          <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/80 dark:bg-[#0B0C10] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                <span className="font-semibold text-zinc-900 dark:text-white">
                  Resumo de {focusedMonth.label} ({focusedMonth.monthKey})
                </span>
                <span aria-hidden="true">·</span>
                <span>Loja líder: {focusedMonth.topStore}</span>
                {focusedMonth.isBestMonth && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                      Melhor desempenho do ano
                    </span>
                  </>
                )}
              </div>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                {focusedMonth.dealsPurchased} ofertas aproveitadas de {focusedMonth.alertsTriggered} alertas monitorados pelo bot (média de {formatBRL(focusedMonth.avgSavedPerDeal)} economizados por compra).
              </p>
            </div>
            <div className="flex items-center gap-4 shrink-0">
              <div className="text-right">
                <p className="text-[11px] text-zinc-500 dark:text-zinc-400">Economia no mês</p>
                <p className="text-base font-bold font-mono-num text-amber-700 dark:text-yellow-400">
                  {formatBRL(focusedMonth.savedTotal)}
                </p>
              </div>
              <TrendingUp className="w-5 h-5 text-amber-600 dark:text-yellow-400 shrink-0" />
            </div>
          </div>
        )}
      </div>

      {/* Monthly Table + Realized Purchases */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
        <div className="xl:col-span-7 rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 overflow-hidden">
          <div className="p-5 border-b border-zinc-100 dark:border-zinc-800 flex items-center justify-between gap-2">
            <h2 className="text-base font-semibold text-zinc-950 dark:text-white">
              Detalhamento Mensal ({filteredMonths.length} meses)
            </h2>
            <span className="text-xs text-zinc-500 dark:text-zinc-400">
              Clique em uma linha para destacar no gráfico
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-left border-collapse">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-[#0B0C10] text-xs font-medium text-zinc-500 dark:text-zinc-400">
                  <th className="py-3 pl-5 pr-3">Mês</th>
                  <th className="py-3 px-3 text-right">Economia</th>
                  <th className="py-3 px-3 text-right">Var. Mensal</th>
                  <th className="py-3 px-3 text-right">Compras</th>
                  <th className="py-3 px-3 text-right">Alertas</th>
                  <th className="py-3 px-3 text-right">Desc. Médio</th>
                  <th className="py-3 pl-3 pr-5">Destaque</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800 text-xs">
                {[...filteredMonths].reverse().map((m) => {
                  const isFocused = focusedMonth?.monthKey === m.monthKey;
                  return (
                    <tr
                      key={m.monthKey}
                      onClick={() => setSelectedMonthKey(m.monthKey)}
                      className={`cursor-pointer transition-colors ${
                        isFocused
                          ? 'bg-amber-50/70 dark:bg-yellow-400/[0.08]'
                          : 'hover:bg-zinc-50 dark:hover:bg-zinc-900/50'
                      }`}
                    >
                      <td className="py-3 pl-5 pr-3 font-medium text-zinc-950 dark:text-white">
                        {m.label} · {m.monthKey}
                      </td>
                      <td className="py-3 px-3 text-right font-mono-num font-semibold text-amber-700 dark:text-yellow-400">
                        {formatBRL(m.savedTotal)}
                      </td>
                      <td className="py-3 px-3 text-right font-mono-num">
                        {m.momPercent !== null ? (
                          <span
                            className={
                              m.momPercent >= 0
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-red-600 dark:text-red-400'
                            }
                          >
                            {m.momPercent >= 0 ? '+' : ''}
                            {m.momPercent.toFixed(1).replace('.', ',')}%
                          </span>
                        ) : (
                          <span className="text-zinc-400">—</span>
                        )}
                      </td>
                      <td className="py-3 px-3 text-right font-mono-num text-zinc-700 dark:text-zinc-300">
                        {m.dealsPurchased}
                      </td>
                      <td className="py-3 px-3 text-right font-mono-num text-zinc-500 dark:text-zinc-400">
                        {m.alertsTriggered}
                      </td>
                      <td className="py-3 px-3 text-right font-mono-num text-zinc-700 dark:text-zinc-300">
                        {m.avgDiscount.toFixed(1).replace('.', ',')}%
                      </td>
                      <td className="py-3 pl-3 pr-5 text-zinc-600 dark:text-zinc-300">
                        {m.topStore}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        <div className="xl:col-span-5 rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 overflow-hidden">
          <div className="p-5 border-b border-zinc-100 dark:border-zinc-800">
            <h2 className="text-base font-semibold text-zinc-950 dark:text-white">
              Compras Recentes Registradas
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              Marque ofertas como compradas na aba Alertas para atualizar estes valores.
            </p>
          </div>
          {purchasedAlerts.length === 0 ? (
            <div className="p-8 text-center text-xs text-zinc-500 dark:text-zinc-400">
              Nenhuma compra marcada nesta sessão ainda.
            </div>
          ) : (
            <div className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {purchasedAlerts.map((item) => (
                <div key={item.id} className="p-4 flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-zinc-950 dark:text-white truncate">
                      {item.productName}
                    </p>
                    <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                      {item.storeName} · {formatDateTime(item.createdAt)}
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    <p className="text-sm font-bold font-mono-num text-amber-700 dark:text-yellow-400">
                      +{formatBRL(item.savedAmount)}
                    </p>
                    <p className="text-[11px] font-mono-num text-zinc-500 dark:text-zinc-400">
                      Pago {formatBRL(item.newPrice)}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
