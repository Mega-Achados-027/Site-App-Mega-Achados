import React, {useEffect, useMemo, useRef, useState} from 'react';
import {
  Calendar,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  RefreshCw,
  Sparkles,
  TrendingDown,
} from 'lucide-react';
import type {
  FlightCalendarDayPrice,
  FlightComparisonResult,
  FlightMonthlyCalendarResult,
  TravelScope,
  TripType,
} from '../types.ts';
import {formatBRL} from '../utils/format.ts';

interface FlightFareCalendarProps {
  scope: TravelScope;
  originIata: string;
  destinationIata: string;
  tripType: TripType;
  departureDate: string;
  returnDate: string;
  passengers: number;
  cabinClass: FlightComparisonResult['cabinClass'];
  onSelectDate: (nextDepartureDate: string, nextReturnDate?: string) => void;
}

const WEEKDAYS_PT = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const MONTHS_PT = [
  'Janeiro',
  'Fevereiro',
  'Março',
  'Abril',
  'Maio',
  'Junho',
  'Julho',
  'Agosto',
  'Setembro',
  'Outubro',
  'Novembro',
  'Dezembro',
];

function computeStayDays(depIso: string, retIso: string): number {
  const d1 = Date.parse(`${depIso}T00:00:00Z`);
  const d2 = Date.parse(`${retIso}T00:00:00Z`);
  if (!Number.isFinite(d1) || !Number.isFinite(d2)) return 5;
  const diff = Math.round((d2 - d1) / 86_400_000);
  return Math.max(1, Math.min(30, diff > 0 ? diff : 5));
}

function shiftYearMonth(ym: string, deltaMonths: number): string {
  const m = ym.match(/^(\d{4})-(\d{2})$/);
  if (!m) return ym;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + deltaMonths, 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
}

function formatYearMonthPt(ym: string): string {
  const m = ym.match(/^(\d{4})-(\d{2})$/);
  if (!m) return ym;
  const monthIdx = Number(m[2]) - 1;
  return `${MONTHS_PT[monthIdx] || m[2]} de ${m[1]}`;
}

function formatShortBr(iso?: string | null): string {
  if (!iso) return '';
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}` : iso;
}

function formatCompactBrl(value: number): string {
  if (value >= 10_000) {
    return `R$ ${(value / 1000).toFixed(1).replace('.', ',')}k`;
  }
  return `R$ ${Math.round(value).toLocaleString('pt-BR')}`;
}

export const FlightFareCalendar: React.FC<FlightFareCalendarProps> = ({
  scope,
  originIata,
  destinationIata,
  tripType,
  departureDate,
  returnDate,
  passengers,
  cabinClass,
  onSelectDate,
}) => {
  const effectiveSelectedIso = tripType === 'returnonly' ? returnDate : departureDate;
  const todayYm = useMemo(() => {
    const now = new Date();
    return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  }, []);
  const maxYm = useMemo(() => shiftYearMonth(todayYm, 10), [todayYm]);

  const [expanded, setExpanded] = useState<boolean>(true);
  const [activeYearMonth, setActiveYearMonth] = useState<string>(() =>
    /^\d{4}-\d{2}/.test(effectiveSelectedIso) ? effectiveSelectedIso.slice(0, 7) : todayYm,
  );
  const [calendarData, setCalendarData] = useState<FlightMonthlyCalendarResult | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const stayDays = useMemo(
    () => (tripType === 'roundtrip' ? computeStayDays(departureDate, returnDate) : 0),
    [tripType, departureDate, returnDate],
  );

  useEffect(() => {
    if (/^\d{4}-\d{2}/.test(effectiveSelectedIso)) {
      const nextYm = effectiveSelectedIso.slice(0, 7);
      setActiveYearMonth((prev) => (prev === nextYm ? prev : nextYm));
    }
  }, [effectiveSelectedIso]);

  const fetchCalendar = async (forceRefresh = false) => {
    if (!originIata || !destinationIata || originIata === destinationIata) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setError(null);
    try {
      const resp = await fetch('/api/flights/calendar', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        signal: controller.signal,
        body: JSON.stringify({
          scope,
          originIata,
          destinationIata,
          yearMonth: activeYearMonth,
          tripType,
          stayDays: tripType === 'roundtrip' ? stayDays : 1,
          passengers,
          cabinClass,
          forceRefresh,
        }),
      });
      if (!resp.ok) {
        const errJson = (await resp.json().catch(() => ({}))) as {error?: string};
        setError(errJson.error || 'Não foi possível carregar o calendário de tarifas agora.');
        return;
      }
      const data = (await resp.json()) as FlightMonthlyCalendarResult;
      setCalendarData(data);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      setError('Falha de conexão ao carregar o calendário mensal.');
    } finally {
      if (abortRef.current === controller) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    if (!expanded) return;
    void fetchCalendar(false);
    return () => {
      abortRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    expanded,
    scope,
    originIata,
    destinationIata,
    activeYearMonth,
    tripType,
    stayDays,
    passengers,
    cabinClass,
  ]);

  const calendarCells = useMemo(() => {
    const m = activeYearMonth.match(/^(\d{4})-(\d{2})$/);
    if (!m) return [] as Array<FlightCalendarDayPrice | null>;
    const year = Number(m[1]);
    const monthNum = Number(m[2]);
    const firstWeekday = new Date(Date.UTC(year, monthNum - 1, 1)).getUTCDay();
    const daysInMonth = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
    const todayIso = new Date().toISOString().slice(0, 10);

    const byDate = new Map<string, FlightCalendarDayPrice>();
    if (calendarData && calendarData.yearMonth === activeYearMonth) {
      for (const d of calendarData.days) {
        byDate.set(d.date, d);
      }
    }

    const cells: Array<FlightCalendarDayPrice | null> = [];
    for (let i = 0; i < firstWeekday; i++) {
      cells.push(null);
    }
    for (let day = 1; day <= daysInMonth; day++) {
      const iso = `${activeYearMonth}-${String(day).padStart(2, '0')}`;
      const existing = byDate.get(iso);
      cells.push(
        existing || {
          date: iso,
          lowestPrice: null,
          isPast: iso < todayIso,
        },
      );
    }
    return cells;
  }, [activeYearMonth, calendarData]);

  const canGoPrev = activeYearMonth > todayYm;
  const canGoNext = activeYearMonth < maxYm;

  return (
    <section className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 overflow-hidden">
      {/* Header Bar */}
      <div className="px-5 py-4 flex flex-wrap items-center justify-between gap-3 border-b border-zinc-100 dark:border-zinc-800/80">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
            <Calendar className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-zinc-950 dark:text-white flex flex-wrap items-center gap-2">
              <span>Calendário Mensal de Menor Tarifa</span>
              <span className="font-mono-num text-xs font-bold text-amber-700 dark:text-yellow-400">
                {originIata} → {destinationIata}
              </span>
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              {tripType === 'roundtrip'
                ? `Menor preço real por dia de ida (estadia aprox. de ${stayDays} ${stayDays === 1 ? 'dia' : 'dias'}) · clique em qualquer dia para comparar.`
                : 'Menor preço real por dia de embarque · clique em qualquer dia para comparar na hora.'}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="min-h-[34px] px-3 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800 inline-flex items-center gap-1.5 shrink-0"
        >
          <span>{expanded ? 'Ocultar calendário' : 'Abrir calendário mensal'}</span>
          {expanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </button>
      </div>

      {expanded && (
        <div className="p-4 sm:p-5 space-y-4">
          {/* Month Switcher + Summary Highlight Bar */}
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div className="inline-flex items-center gap-1.5">
              <button
                type="button"
                disabled={!canGoPrev || loading}
                onClick={() => setActiveYearMonth((ym) => shiftYearMonth(ym, -1))}
                aria-label="Mês anterior"
                className="min-h-[36px] min-w-[36px] rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-zinc-700 dark:text-zinc-200 flex items-center justify-center hover:border-zinc-400 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <span className="min-w-[165px] text-center text-sm font-semibold text-zinc-950 dark:text-white px-2">
                {formatYearMonthPt(activeYearMonth)}
              </span>
              <button
                type="button"
                disabled={!canGoNext || loading}
                onClick={() => setActiveYearMonth((ym) => shiftYearMonth(ym, 1))}
                aria-label="Próximo mês"
                className="min-h-[36px] min-w-[36px] rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-zinc-700 dark:text-zinc-200 flex items-center justify-center hover:border-zinc-400 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
              <button
                type="button"
                disabled={loading}
                onClick={() => void fetchCalendar(true)}
                title="Atualizar tarifas deste mês"
                className="min-h-[36px] px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs font-medium text-zinc-600 dark:text-zinc-300 hover:text-zinc-950 dark:hover:text-white inline-flex items-center gap-1.5 disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                <span className="hidden sm:inline">Atualizar</span>
              </button>
            </div>

            {calendarData && calendarData.lowestMonthPrice !== null && calendarData.cheapestDate ? (
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="px-3 py-1.5 rounded-xl bg-emerald-500/12 border border-emerald-500/35 text-xs flex items-center gap-2">
                  <TrendingDown className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span className="text-zinc-700 dark:text-zinc-200">
                    Menor do mês:{' '}
                    <strong className="font-mono-num text-emerald-700 dark:text-emerald-300">
                      {formatBRL(calendarData.lowestMonthPrice)}
                    </strong>{' '}
                    em <strong className="font-mono-num">{formatShortBr(calendarData.cheapestDate)}</strong>
                    {calendarData.avgMonthPrice ? (
                      <span className="text-zinc-500 dark:text-zinc-400 ml-1.5">
                        (média {formatBRL(calendarData.avgMonthPrice)})
                      </span>
                    ) : null}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    onSelectDate(
                      calendarData.cheapestDate!,
                      calendarData.cheapestReturnDate || undefined,
                    )
                  }
                  className="min-h-[34px] px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>Ir para o dia mais barato</span>
                </button>
              </div>
            ) : loading ? (
              <span className="text-xs text-zinc-500 dark:text-zinc-400 inline-flex items-center gap-1.5">
                <RefreshCw className="w-3.5 h-3.5 animate-spin text-amber-600 dark:text-yellow-400" />
                <span>Consultando tarifas reais do mês...</span>
              </span>
            ) : null}
          </div>

          {error && (
            <p className="text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/30 rounded-xl px-3.5 py-2.5">
              {error}
            </p>
          )}

          {/* Weekday Labels */}
          <div className="grid grid-cols-7 gap-1.5 text-center">
            {WEEKDAYS_PT.map((wd) => (
              <div
                key={wd}
                className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400 py-1"
              >
                {wd}
              </div>
            ))}
          </div>

          {/* Monthly Grid */}
          <div className="grid grid-cols-7 gap-1.5">
            {calendarCells.map((cell, index) => {
              if (!cell) {
                return <div key={`empty-${index}`} className="min-h-[60px] sm:min-h-[68px]" />;
              }

              const dayNumber = Number(cell.date.slice(8, 10));
              const isSelected = cell.date === effectiveSelectedIso;
              const isDisabled = Boolean(cell.isPast);

              let cellStyle =
                'bg-zinc-50/90 dark:bg-[#0B0C10] border-zinc-200/80 dark:border-zinc-800 hover:border-zinc-400 dark:hover:border-zinc-600';
              if (isDisabled) {
                cellStyle =
                  'bg-zinc-100/50 dark:bg-[#0B0C10]/40 border-zinc-200/40 dark:border-zinc-800/40 opacity-40 cursor-not-allowed';
              } else if (cell.isCheapest && cell.lowestPrice !== null) {
                cellStyle =
                  'bg-emerald-50 dark:bg-emerald-500/15 border-emerald-400/70 dark:border-emerald-500/50 hover:border-emerald-500';
              } else if (cell.isBelowAverage && cell.lowestPrice !== null) {
                cellStyle =
                  'bg-amber-50/70 dark:bg-yellow-400/10 border-amber-300/70 dark:border-yellow-400/35 hover:border-yellow-400';
              }

              return (
                <button
                  key={cell.date}
                  type="button"
                  disabled={isDisabled}
                  onClick={() => onSelectDate(cell.date, cell.returnDate)}
                  title={
                    cell.lowestPrice !== null
                      ? `${formatShortBr(cell.date)}${cell.returnDate && tripType === 'roundtrip' ? ` → ${formatShortBr(cell.returnDate)}` : ''}: a partir de ${formatBRL(cell.lowestPrice)}${cell.airlineCode ? ` (${cell.airlineCode})` : ''}`
                      : `Pesquisar voos em ${formatShortBr(cell.date)}`
                  }
                  className={`min-h-[60px] sm:min-h-[68px] p-1.5 sm:p-2 rounded-xl border text-left flex flex-col justify-between transition-all ${cellStyle} ${
                    isSelected
                      ? 'ring-2 ring-red-600 dark:ring-yellow-400 border-transparent shadow-sm'
                      : ''
                  }`}
                >
                  <div className="flex items-center justify-between gap-1 w-full">
                    <span
                      className={`text-xs font-mono-num font-bold leading-none ${
                        isSelected
                          ? 'text-red-600 dark:text-yellow-400'
                          : cell.isCheapest && cell.lowestPrice !== null
                            ? 'text-emerald-700 dark:text-emerald-300'
                            : 'text-zinc-800 dark:text-zinc-200'
                      }`}
                    >
                      {dayNumber}
                    </span>
                    {cell.airlineCode && cell.lowestPrice !== null && (
                      <span className="hidden sm:inline text-[9px] font-mono-num font-semibold text-zinc-500 dark:text-zinc-400">
                        {cell.airlineCode}
                      </span>
                    )}
                  </div>

                  <div className="mt-1">
                    {loading && !calendarData ? (
                      <div className="h-3.5 w-10 rounded bg-zinc-200 dark:bg-zinc-800 animate-pulse" />
                    ) : cell.lowestPrice !== null ? (
                      <p
                        className={`text-[10px] sm:text-[11px] font-mono-num font-bold leading-tight truncate ${
                          cell.isCheapest
                            ? 'text-emerald-700 dark:text-emerald-300'
                            : cell.isBelowAverage
                              ? 'text-amber-700 dark:text-yellow-400'
                              : 'text-zinc-700 dark:text-zinc-300'
                        }`}
                      >
                        {formatCompactBrl(cell.lowestPrice)}
                      </p>
                    ) : (
                      <p className="text-[10px] font-mono-num text-zinc-400 dark:text-zinc-600">—</p>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Legend & Data Transparency Footer */}
          <div className="pt-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500 dark:text-zinc-400">
            <div className="flex flex-wrap items-center gap-3">
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-sm bg-emerald-500/70 border border-emerald-400" />
                <span>Mais baratos do mês</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-sm bg-yellow-400/50 border border-yellow-400/70" />
                <span>Abaixo da média</span>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-sm border-2 border-red-600 dark:border-yellow-400" />
                <span>Data selecionada</span>
              </span>
            </div>
            {calendarData && (
              <span className="font-mono-num">
                {calendarData.pricedDaysCount} dias com tarifas reais carregadas
              </span>
            )}
          </div>
        </div>
      )}
    </section>
  );
};
