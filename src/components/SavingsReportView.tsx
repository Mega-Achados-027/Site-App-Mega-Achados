import React, {useMemo, useState} from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  ArrowDownRight,
  ArrowUpRight,
  BarChart3,
  Download,
  PieChart as PieChartIcon,
  TrendingUp,
} from 'lucide-react';
import type {
  AlertNotification,
  AnnouncedDeal,
  MonitoredProduct,
  MonthlySavingsEntry,
} from '../types.ts';
import {formatBRL, formatDateTime} from '../utils/format.ts';

interface SavingsReportViewProps {
  monthlySavings: MonthlySavingsEntry[];
  alerts: AlertNotification[];
  products?: MonitoredProduct[];
  announcedDeals?: AnnouncedDeal[];
}

type CategoryDiscountSource = 'all' | 'purchased';

interface CategoryDiscountSlice {
  category: string;
  totalDiscount: number;
  avgDiscountPercent: number;
  dealsCount: number;
  sharePercent: number;
  color: string;
}

const CATEGORY_DONUT_COLORS = [
  '#FACC15',
  '#10B981',
  '#EF4444',
  '#3B82F6',
  '#A855F7',
  '#F97316',
  '#06B6D4',
  '#EC4899',
];

function inferCategoryFromProductName(name: string): string {
  const lower = name.toLowerCase();
  if (
    /monster|energético|energetico|whey|creatina|café|chocolate|bebida|pack|latas|refrigerante|cerveja|vinho|mercado/i.test(
      lower,
    )
  ) {
    return 'Bebidas & Mercado';
  }
  if (/fone|headset|jbl|caixa de som|soundbar|airpods|buds|earphone|microfone|áudio|audio/i.test(lower)) {
    return 'Áudio';
  }
  if (/playstation|ps5|ps4|xbox|nintendo|switch|controle|gamer|gaming|cadeira gamer/i.test(lower)) {
    return 'Games';
  }
  if (/tablet|ipad|galaxy tab|kindle|leitor digital/i.test(lower)) {
    return 'Tablets';
  }
  if (
    /air fryer|airfryer|fritadeira|aspirador|cafeteira|liquidificador|panela|micro-ondas|geladeira|ventilador|ferro/i.test(
      lower,
    )
  ) {
    return 'Eletroportáteis';
  }
  if (/perfume|shampoo|creme|protetor|escova|secador|barbeador|hidratante|beleza|saúde/i.test(lower)) {
    return 'Beleza & Saúde';
  }
  if (/barraca|camping|bicicleta|tênis|tenis|academia|halter|esporte|garrafa térmica/i.test(lower)) {
    return 'Esporte & Lazer';
  }
  if (
    /iphone|galaxy|xiaomi|motorola|smart tv|monitor|ssd|nvme|notebook|carregador|cabo|fonte|mouse|teclado|echo|alexa|smartwatch|câmera|tv /i.test(
      lower,
    )
  ) {
    return 'Eletrônicos';
  }
  return 'Ofertas';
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
  products = [],
  announcedDeals = [],
}) => {
  const [periodFilter, setPeriodFilter] = useState<PeriodFilter>('year');
  const [selectedMonthKey, setSelectedMonthKey] = useState<string | null>(null);
  const [categorySource, setCategorySource] = useState<CategoryDiscountSource>(() =>
    alerts.some((a) => a.purchased) ? 'purchased' : 'all',
  );
  const [hoveredCategory, setHoveredCategory] = useState<string | null>(null);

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

  const categoryBreakdown = useMemo(() => {
    const productCategoryById = new Map<string, string>();
    const productCategoryByName = new Map<string, string>();
    for (const p of products) {
      if (p.id && p.category) productCategoryById.set(p.id, p.category);
      if (p.name && p.category) {
        productCategoryByName.set(p.name.trim().toLowerCase(), p.category);
      }
    }
    for (const d of announcedDeals) {
      if (d.productId && d.category && !productCategoryById.has(d.productId)) {
        productCategoryById.set(d.productId, d.category);
      }
      if (d.productName && d.category && !productCategoryByName.has(d.productName.trim().toLowerCase())) {
        productCategoryByName.set(d.productName.trim().toLowerCase(), d.category);
      }
    }

    const resolveCategory = (productId: string, productName: string): string => {
      return (
        productCategoryById.get(productId) ||
        productCategoryByName.get(productName.trim().toLowerCase()) ||
        inferCategoryFromProductName(productName)
      );
    };

    const effectiveSource: CategoryDiscountSource =
      categorySource === 'purchased' && purchasedAlerts.length > 0 ? 'purchased' : 'all';

    const sourceAlerts = effectiveSource === 'purchased' ? purchasedAlerts : alerts;
    const acc = new Map<
      string,
      {totalDiscount: number; discountPctSum: number; dealsCount: number}
    >();

    const addItem = (category: string, discountAmount: number, discountPercent: number) => {
      const safeAmount = Number.isFinite(discountAmount) && discountAmount > 0 ? discountAmount : 0;
      const safePct = Number.isFinite(discountPercent) && discountPercent > 0 ? discountPercent : 0;
      if (safeAmount <= 0 && safePct <= 0) return;
      const prev = acc.get(category) || {totalDiscount: 0, discountPctSum: 0, dealsCount: 0};
      acc.set(category, {
        totalDiscount: prev.totalDiscount + (safeAmount > 0 ? safeAmount : 1),
        discountPctSum: prev.discountPctSum + safePct,
        dealsCount: prev.dealsCount + 1,
      });
    };

    for (const alert of sourceAlerts) {
      const cat = resolveCategory(alert.productId, alert.productName);
      const rawDiscount =
        alert.savedAmount > 0
          ? alert.savedAmount
          : Math.max(0, (Number(alert.oldPrice) || 0) - (Number(alert.newPrice) || 0));
      addItem(cat, rawDiscount, Number(alert.discountPercent) || 0);
    }

    // If no alerts have measurable discounts yet, use active deals & radar products
    if (acc.size === 0 && effectiveSource === 'all') {
      for (const deal of announcedDeals) {
        const discountAmt = Math.max(
          0,
          (Number(deal.referencePrice) || 0) - (Number(deal.announcedPrice) || 0),
        );
        if (discountAmt > 0 || deal.announcedDiscountPercent > 0) {
          addItem(
            deal.category || inferCategoryFromProductName(deal.productName),
            discountAmt,
            Number(deal.announcedDiscountPercent) || 0,
          );
        }
      }
      if (acc.size === 0) {
        for (const prod of products) {
          const refPrice = Math.max(Number(prod.allTimeHigh) || 0, Number(prod.avgPrice) || 0);
          const discountAmt = Math.max(0, refPrice - (Number(prod.bestPrice) || 0));
          const discountPct =
            refPrice > 0 && discountAmt > 0 ? (discountAmt / refPrice) * 100 : 0;
          if (discountAmt > 0) {
            addItem(prod.category || 'Ofertas', discountAmt, discountPct);
          }
        }
      }
    }

    const sortedEntries = Array.from(acc.entries())
      .map(([category, stats]) => ({
        category,
        totalDiscount: Math.round(stats.totalDiscount * 100) / 100,
        discountPctSum: stats.discountPctSum,
        dealsCount: stats.dealsCount,
      }))
      .sort((a, b) => b.totalDiscount - a.totalDiscount);

    // Group smaller tail categories if there are more than 7 slices
    const MAX_SLICES = 7;
    const grouped =
      sortedEntries.length > MAX_SLICES
        ? [
            ...sortedEntries.slice(0, MAX_SLICES - 1),
            sortedEntries.slice(MAX_SLICES - 1).reduce(
              (other, cur) => ({
                category: 'Outras Categorias',
                totalDiscount: Math.round((other.totalDiscount + cur.totalDiscount) * 100) / 100,
                discountPctSum: other.discountPctSum + cur.discountPctSum,
                dealsCount: other.dealsCount + cur.dealsCount,
              }),
              {category: 'Outras Categorias', totalDiscount: 0, discountPctSum: 0, dealsCount: 0},
            ),
          ]
        : sortedEntries;

    const grandTotalDiscount = grouped.reduce((sum, item) => sum + item.totalDiscount, 0);
    const totalDeals = grouped.reduce((sum, item) => sum + item.dealsCount, 0);

    const slices: CategoryDiscountSlice[] = grouped.map((item, index) => ({
      category: item.category,
      totalDiscount: item.totalDiscount,
      avgDiscountPercent:
        item.dealsCount > 0 ? Math.round((item.discountPctSum / item.dealsCount) * 10) / 10 : 0,
      dealsCount: item.dealsCount,
      sharePercent:
        grandTotalDiscount > 0
          ? Math.round((item.totalDiscount / grandTotalDiscount) * 1000) / 10
          : 0,
      color: CATEGORY_DONUT_COLORS[index % CATEGORY_DONUT_COLORS.length],
    }));

    return {
      slices,
      grandTotalDiscount,
      totalDeals,
      effectiveSource,
    };
  }, [alerts, purchasedAlerts, products, announcedDeals, categorySource]);

  const activeCategorySlice = useMemo(() => {
    if (!hoveredCategory) return null;
    return (
      categoryBreakdown.slices.find((s) => s.category === hoveredCategory) || null
    );
  }, [hoveredCategory, categoryBreakdown.slices]);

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

      {/* Category Discounts Donut Chart */}
      <div className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-5 sm:p-6 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
              <span className="inline-flex items-center gap-1.5 font-medium text-zinc-900 dark:text-zinc-200">
                <PieChartIcon className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
                Descontos por Categoria
              </span>
              <span aria-hidden="true">·</span>
              <span>
                {categoryBreakdown.effectiveSource === 'purchased'
                  ? `${purchasedAlerts.length} compra(s) confirmada(s)`
                  : `${categoryBreakdown.totalDeals} desconto(s) capturado(s)`}
              </span>
            </div>
            <h2 className="mt-1 text-base sm:text-lg font-bold text-zinc-950 dark:text-white">
              Distribuição dos Descontos Obtidos por Categoria de Produto
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Passe o cursor nas fatias da rosca ou na legenda para inspecionar o peso de cada categoria na economia gerada.
            </p>
          </div>

          {purchasedAlerts.length > 0 && (
            <div className="flex items-center gap-1 p-1 rounded-xl bg-zinc-100 dark:bg-[#0B0C10] border border-zinc-200/80 dark:border-zinc-800 self-start lg:self-auto">
              {(
                [
                  {id: 'purchased', label: `Compras (${purchasedAlerts.length})`},
                  {id: 'all', label: `Todos os Alertas (${alerts.length})`},
                ] as Array<{id: CategoryDiscountSource; label: string}>
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setCategorySource(opt.id)}
                  className={`min-h-[34px] px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
                    categoryBreakdown.effectiveSource === opt.id
                      ? 'bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 shadow-sm'
                      : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-950 dark:hover:text-white'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}
        </div>

        {categoryBreakdown.slices.length === 0 ? (
          <div className="py-12 text-center text-xs text-zinc-500 dark:text-zinc-400 border border-dashed border-zinc-200 dark:border-zinc-800 rounded-xl">
            Ainda não há descontos registrados por categoria para exibir no gráfico de rosca.
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-center">
            <div className="lg:col-span-5 relative h-72 w-full min-w-0">
              <ResponsiveContainer width="100%" height="100%" minWidth={1} minHeight={1}>
                <PieChart>
                  <Pie
                    data={categoryBreakdown.slices}
                    dataKey="totalDiscount"
                    nameKey="category"
                    cx="50%"
                    cy="50%"
                    innerRadius="58%"
                    outerRadius="86%"
                    paddingAngle={3}
                    stroke="none"
                    onMouseEnter={(_, idx) => {
                      const target = categoryBreakdown.slices[idx];
                      if (target) setHoveredCategory(target.category);
                    }}
                    onMouseLeave={() => setHoveredCategory(null)}
                  >
                    {categoryBreakdown.slices.map((slice) => {
                      const isDimmed =
                        hoveredCategory !== null && hoveredCategory !== slice.category;
                      return (
                        <Cell
                          key={slice.category}
                          fill={slice.color}
                          opacity={isDimmed ? 0.35 : 1}
                          className="cursor-pointer transition-opacity"
                        />
                      );
                    })}
                  </Pie>
                  <Tooltip
                    content={({active, payload}) => {
                      if (!active || !payload || !payload[0]) return null;
                      const slice = payload[0].payload as CategoryDiscountSlice;
                      return (
                        <div className="rounded-xl bg-[#07070A] text-white px-4 py-3 shadow-xl border border-zinc-800 text-xs space-y-1">
                          <div className="flex items-center gap-2">
                            <span
                              className="w-2.5 h-2.5 rounded-sm shrink-0"
                              style={{backgroundColor: slice.color}}
                            />
                            <span className="font-semibold text-zinc-100">{slice.category}</span>
                          </div>
                          <p className="text-base font-bold font-mono-num text-yellow-400">
                            {formatBRL(slice.totalDiscount)}
                          </p>
                          <div className="pt-1 border-t border-zinc-800 text-zinc-400 space-y-0.5 font-mono-num">
                            <p>
                              Participação: {slice.sharePercent.toFixed(1).replace('.', ',')}% do total
                            </p>
                            <p>
                              {slice.dealsCount} oferta(s) · {slice.avgDiscountPercent.toFixed(1).replace('.', ',')}% desc. médio
                            </p>
                          </div>
                        </div>
                      );
                    }}
                  />
                </PieChart>
              </ResponsiveContainer>

              {/* Center Donut Metric Summary */}
              <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center px-6">
                <span className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400 truncate max-w-[140px]">
                  {activeCategorySlice ? activeCategorySlice.category : 'Total em Descontos'}
                </span>
                <span className="mt-0.5 text-lg sm:text-xl font-bold font-mono-num text-zinc-950 dark:text-white">
                  {formatBRL(
                    activeCategorySlice
                      ? activeCategorySlice.totalDiscount
                      : categoryBreakdown.grandTotalDiscount,
                  )}
                </span>
                <span className="text-[11px] font-mono-num text-amber-700 dark:text-yellow-400 font-semibold">
                  {activeCategorySlice
                    ? `${activeCategorySlice.sharePercent.toFixed(1).replace('.', ',')}% do total`
                    : `${categoryBreakdown.slices.length} categorias`}
                </span>
              </div>
            </div>

            {/* Category Breakdown List */}
            <div className="lg:col-span-7 divide-y divide-zinc-100 dark:divide-zinc-800 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/60 dark:bg-[#0B0C10] overflow-hidden">
              {categoryBreakdown.slices.map((slice) => {
                const isActive = hoveredCategory === slice.category;
                return (
                  <div
                    key={slice.category}
                    onMouseEnter={() => setHoveredCategory(slice.category)}
                    onMouseLeave={() => setHoveredCategory(null)}
                    className={`px-4 py-3 flex items-center justify-between gap-3 transition-colors cursor-default ${
                      isActive ? 'bg-amber-50/70 dark:bg-yellow-400/[0.08]' : ''
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span
                        className="w-3 h-3 rounded-sm shrink-0"
                        style={{backgroundColor: slice.color}}
                      />
                      <div className="min-w-0">
                        <p className="text-xs sm:text-sm font-semibold text-zinc-950 dark:text-white truncate">
                          {slice.category}
                        </p>
                        <p className="text-[11px] text-zinc-500 dark:text-zinc-400 font-mono-num">
                          {slice.dealsCount} oferta(s) · {slice.avgDiscountPercent.toFixed(1).replace('.', ',')}% desc. médio
                        </p>
                      </div>
                    </div>

                    <div className="text-right shrink-0">
                      <p className="text-xs sm:text-sm font-bold font-mono-num text-amber-700 dark:text-yellow-400">
                        {formatBRL(slice.totalDiscount)}
                      </p>
                      <p className="text-[11px] font-mono-num text-zinc-500 dark:text-zinc-400">
                        {slice.sharePercent.toFixed(1).replace('.', ',')}%
                      </p>
                    </div>
                  </div>
                );
              })}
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
