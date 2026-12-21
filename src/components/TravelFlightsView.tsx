import React, {useEffect, useMemo, useRef, useState} from 'react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  AlertCircle,
  ArrowLeftRight,
  Bell,
  BellRing,
  Bookmark,
  BookmarkCheck,
  Check,
  ChevronDown,
  Clock,
  ExternalLink,
  Globe,
  Lock,
  Luggage,
  MapPin,
  MessageCircle,
  Plane,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type {
  Airport,
  BotConfig,
  FlightComparisonResult,
  FlightFareOffer,
  MemberFlightAlert,
  TravelScope,
  TripType,
} from '../types.ts';
import {
  BRAZILIAN_AIRPORTS,
  BRAZILIAN_INTERNATIONAL_AIRPORTS,
  INTERNATIONAL_DESTINATIONS,
} from '../data/airports.ts';
import {useAuth} from '../contexts/AuthContext.tsx';
import {formatBRL} from '../utils/format.ts';
import {FlightFareCalendar} from './FlightFareCalendar.tsx';
import {ShareFlightModal} from './ShareFlightModal.tsx';

interface TravelFlightsViewProps {
  botConfig: BotConfig;
  memberMode?: boolean;
  onRequireAuth?: (mode?: 'login' | 'signup') => void;
  controlledScope?: TravelScope;
  onScopeChange?: (scope: TravelScope) => void;
}

interface AirportComboboxProps {
  label: string;
  airports: Airport[];
  selectedIata: string;
  onSelect: (iata: string) => void;
  helperText?: string;
  showInternationalTag?: boolean;
}

const AirportCombobox: React.FC<AirportComboboxProps> = ({
  label,
  airports,
  selectedIata,
  onSelect,
  helperText,
  showInternationalTag = false,
}) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const wrapperRef = useRef<HTMLDivElement>(null);

  const selected = airports.find((a) => a.iata === selectedIata) || airports[0];

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return airports;
    return airports.filter(
      (a) =>
        a.iata.toLowerCase().includes(q) ||
        a.city.toLowerCase().includes(q) ||
        a.name.toLowerCase().includes(q) ||
        a.stateOrCountry.toLowerCase().includes(q) ||
        a.region.toLowerCase().includes(q),
    );
  }, [airports, query]);

  return (
    <div ref={wrapperRef} className="relative">
      <div className="flex items-center justify-between mb-1">
        <label className="text-xs font-medium text-zinc-700 dark:text-zinc-300">{label}</label>
        {helperText && (
          <span className="text-[11px] text-zinc-500 dark:text-zinc-400">{helperText}</span>
        )}
      </div>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="w-full min-h-[46px] px-3.5 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-left flex items-center justify-between gap-2 hover:border-zinc-300 dark:hover:border-zinc-600 transition-colors"
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="font-mono-num text-xs font-bold px-2 py-0.5 rounded-md bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 shrink-0">
            {selected?.iata}
          </span>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-zinc-950 dark:text-white truncate">
              {selected?.city} ({selected?.stateOrCountry})
            </p>
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate">
              {selected?.name}
            </p>
          </div>
        </div>
        <ChevronDown className="w-4 h-4 text-zinc-400 shrink-0" />
      </button>

      {open && (
        <div className="absolute left-0 right-0 mt-1.5 z-40 rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-700 shadow-2xl overflow-hidden">
          <div className="p-2.5 border-b border-zinc-100 dark:border-zinc-800">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Buscar cidade, estado, país ou sigla IATA..."
                className="w-full min-h-[36px] pl-8 pr-3 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs text-zinc-900 dark:text-white placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
              />
            </div>
          </div>

          <div className="max-h-64 overflow-y-auto divide-y divide-zinc-100 dark:divide-zinc-800/70">
            {filtered.length === 0 ? (
              <p className="p-4 text-xs text-center text-zinc-500 dark:text-zinc-400">
                Nenhum aeroporto encontrado para &ldquo;{query}&rdquo;.
              </p>
            ) : (
              filtered.map((airport) => {
                const isSelected = airport.iata === selected?.iata;
                return (
                  <button
                    key={airport.iata}
                    type="button"
                    onClick={() => {
                      onSelect(airport.iata);
                      setOpen(false);
                      setQuery('');
                    }}
                    className={`w-full px-3.5 py-2.5 text-left flex items-center justify-between gap-2 transition-colors ${
                      isSelected
                        ? 'bg-amber-50 dark:bg-yellow-400/10'
                        : 'hover:bg-zinc-50 dark:hover:bg-zinc-900'
                    }`}
                  >
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-zinc-950 dark:text-white truncate">
                        {airport.city} · {airport.stateOrCountry}
                      </p>
                      <p className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate">
                        {airport.name}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {showInternationalTag && airport.isBrazilian && (
                        <span
                          className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-md ${
                            airport.hasInternationalFlights
                              ? 'bg-amber-500/15 text-amber-700 dark:text-yellow-400'
                              : 'bg-zinc-200/80 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300'
                          }`}
                        >
                          {airport.hasInternationalFlights ? 'Internacional' : 'Via conexão BR'}
                        </span>
                      )}
                      <span className="font-mono-num text-xs font-bold text-amber-700 dark:text-yellow-400">
                        {airport.iata}
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
};

function formatDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h}h ${String(m).padStart(2, '0')}m`;
}

function formatShortBrDate(iso?: string): string {
  if (!iso) return '';
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}` : iso;
}

function formatFareUpdatedAt(iso?: string): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  try {
    const dayMonth = dt.toLocaleDateString('pt-BR', {day: '2-digit', month: '2-digit'});
    const hm = dt.toLocaleTimeString('pt-BR', {hour: '2-digit', minute: '2-digit'});
    return `${dayMonth} às ${hm}`;
  } catch {
    return '';
  }
}

function normalizeIsoDateInput(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  const isoMatch = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2].padStart(2, '0')}-${isoMatch[3].padStart(2, '0')}`;
  }
  const brMatch = trimmed.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (brMatch) {
    return `${brMatch[3]}-${brMatch[2].padStart(2, '0')}-${brMatch[1].padStart(2, '0')}`;
  }
  return trimmed;
}

const FRIENDLY_AVAILABILITY_ERROR_CODES = new Set([
  'GOOGLE_DATE_UNAVAILABLE',
  'GOOGLE_DATE_OUT_OF_HORIZON',
  'GOOGLE_DATE_IN_PAST',
  'GOOGLE_ERROR_RESPONSE_13',
  'GOOGLE_BOT_CHALLENGE',
  'GOOGLE_CONSENT_WALL',
  'HTTP_429',
  'HTTP_403',
]);

const RATE_LIMIT_ERROR_CODES = new Set([
  'GOOGLE_BOT_CHALLENGE',
  'GOOGLE_CONSENT_WALL',
  'HTTP_429',
  'HTTP_403',
]);

function formatCachedAgeMinutes(cachedAt?: string, nowMs = Date.now()): string {
  if (!cachedAt) return 'alguns min';
  const parsed = Date.parse(cachedAt);
  if (!Number.isFinite(parsed)) return 'alguns min';
  const diffMin = Math.max(0, Math.floor((nowMs - parsed) / 60_000));
  if (diffMin < 1) return 'menos de 1 min';
  if (diffMin < 60) return `${diffMin} min`;
  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  return mins > 0 ? `${hours}h ${mins} min` : `${hours}h`;
}

function formatCooldownCountdown(remainingSec: number): string {
  const safe = Math.max(0, Math.ceil(remainingSec));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  if (mins <= 0) return `${secs}s`;
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}

export const TravelFlightsView: React.FC<TravelFlightsViewProps> = ({
  botConfig,
  memberMode = false,
  onRequireAuth,
  controlledScope,
  onScopeChange,
}) => {
  const {
    user,
    isDealSaved,
    toggleSaveDeal,
    flightAlerts,
    saveFlightAlert,
    updateFlightAlertPrice,
    deleteFlightAlert,
  } = useAuth();
  const initialScope: TravelScope = controlledScope ?? 'national';
  const [scope, setScope] = useState<TravelScope>(initialScope);
  const [intlDirection, setIntlDirection] = useState<'br_to_intl' | 'intl_to_br'>('br_to_intl');
  const [originIata, setOriginIata] = useState<string>(
    initialScope === 'international' ? 'VIX' : 'VIX',
  );
  const [destIata, setDestIata] = useState<string>(
    initialScope === 'international' ? 'LIS' : 'GRU',
  );
  const [connectionHubIata, setConnectionHubIata] = useState<string>('auto');
  const [regionFilter, setRegionFilter] = useState<string>('all');

  const [tripType, setTripType] = useState<TripType>('roundtrip');
  const [departureDate, setDepartureDate] = useState<string>(() =>
    new Date(Date.now() + 21 * 86400000).toISOString().slice(0, 10),
  );
  const [returnDate, setReturnDate] = useState<string>(() =>
    new Date(Date.now() + 28 * 86400000).toISOString().slice(0, 10),
  );
  const [passengers, setPassengers] = useState<number>(1);
  const [cabinClass, setCabinClass] = useState<'Econômica' | 'Econômica Premium' | 'Executiva'>(
    'Econômica',
  );

  const [sortBy, setSortBy] = useState<'price' | 'duration' | 'stops'>('price');
  const [directOnly, setDirectOnly] = useState<boolean>(false);
  const [ticketModeFilter, setTicketModeFilter] = useState<'all' | 'single' | 'split'>('all');
  const [airlineFilter, setAirlineFilter] = useState<string>('all');
  const [avoidThirdParty, setAvoidThirdParty] = useState<boolean>(true);

  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [isAvailabilityNotice, setIsAvailabilityNotice] = useState<boolean>(false);
  const [cooldownUntilMs, setCooldownUntilMs] = useState<number>(0);
  const [cooldownFallbackUrl, setCooldownFallbackUrl] = useState<string | null>(null);
  const [clockNowMs, setClockNowMs] = useState<number>(() => Date.now());
  const [result, setResult] = useState<FlightComparisonResult | null>(null);
  const [alertTargetPrice, setAlertTargetPrice] = useState<string>('');
  const [creatingAlert, setCreatingAlert] = useState<boolean>(false);
  const [alertSavedMsg, setAlertSavedMsg] = useState<string | null>(null);
  const [alertErrorMsg, setAlertErrorMsg] = useState<string | null>(null);
  const [checkingAlertId, setCheckingAlertId] = useState<string | null>(null);
  const [shareOffer, setShareOffer] = useState<FlightFareOffer | null>(null);
  const searchRequestIdRef = useRef<number>(0);

  const cooldownRemainingSec =
    cooldownUntilMs > clockNowMs ? Math.ceil((cooldownUntilMs - clockNowMs) / 1000) : 0;

  useEffect(() => {
    const needsCooldownTicker = cooldownUntilMs > Date.now();
    const needsStaleTicker = Boolean(result?.stale);
    if (!needsCooldownTicker && !needsStaleTicker) return;
    setClockNowMs(Date.now());
    const intervalMs = needsCooldownTicker ? 1000 : 30_000;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setClockNowMs(now);
      if (cooldownUntilMs > 0 && now >= cooldownUntilMs) {
        setCooldownUntilMs(0);
      }
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [cooldownUntilMs, result?.stale]);

  const filteredIntlAirports = useMemo(() => {
    if (regionFilter === 'all') return INTERNATIONAL_DESTINATIONS;
    return INTERNATIONAL_DESTINATIONS.filter((d) => d.region === regionFilter);
  }, [regionFilter]);

  const originPool = useMemo(() => {
    if (scope === 'national') return BRAZILIAN_AIRPORTS;
    return intlDirection === 'br_to_intl' ? BRAZILIAN_AIRPORTS : filteredIntlAirports;
  }, [scope, intlDirection, filteredIntlAirports]);

  const destPool = useMemo(() => {
    if (scope === 'national') return BRAZILIAN_AIRPORTS;
    return intlDirection === 'br_to_intl' ? filteredIntlAirports : BRAZILIAN_AIRPORTS;
  }, [scope, intlDirection, filteredIntlAirports]);

  const selectedBrazilianAirport = useMemo(() => {
    if (scope !== 'international') return null;
    const code = intlDirection === 'br_to_intl' ? originIata : destIata;
    return BRAZILIAN_AIRPORTS.find((a) => a.iata === code) || null;
  }, [scope, intlDirection, originIata, destIata]);

  const isNonInternationalOrigin = Boolean(
    scope === 'international' &&
      selectedBrazilianAirport &&
      !selectedBrazilianAirport.hasInternationalFlights,
  );

  const availableConnectionHubs = useMemo(() => {
    return BRAZILIAN_INTERNATIONAL_AIRPORTS.filter(
      (h) => h.iata !== selectedBrazilianAirport?.iata,
    );
  }, [selectedBrazilianAirport]);

  const internationalRegions = useMemo(() => {
    const set = new Set<string>();
    INTERNATIONAL_DESTINATIONS.forEach((d) => set.add(d.region));
    return Array.from(set);
  }, []);

  const runSearch = async (params?: {
    nextScope?: TravelScope;
    nextOrigin?: string;
    nextDest?: string;
    nextConnectionHub?: string;
    nextTripType?: TripType;
    nextDepartureDate?: string;
    nextReturnDate?: string;
    nextAvoidThirdParty?: boolean;
    forceRefresh?: boolean;
  }) => {
    const s = params?.nextScope ?? scope;
    const orig = String(params?.nextOrigin ?? originIata).trim().toUpperCase();
    const dest = String(params?.nextDest ?? destIata).trim().toUpperCase();
    const hub = params?.nextConnectionHub ?? connectionHubIata;
    const tType = params?.nextTripType ?? tripType;
    const depInput = params?.nextDepartureDate ?? departureDate;
    const retInput = params?.nextReturnDate ?? returnDate;
    const avoid = params?.nextAvoidThirdParty ?? avoidThirdParty;
    const forceRefresh = params?.forceRefresh === true;

    const isoDep = normalizeIsoDateInput(tType === 'returnonly' ? retInput : depInput);
    const isoRet =
      tType === 'roundtrip' || tType === 'returnonly'
        ? normalizeIsoDateInput(retInput)
        : undefined;

    if (!/^[A-Z]{3}$/.test(orig) || !/^[A-Z]{3}$/.test(dest)) {
      setError('Selecione aeroportos válidos de origem e destino (sigla IATA de 3 letras).');
      setErrorCode('INVALID_IATA');
      setResult(null);
      return;
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDep)) {
      setError('Informe uma data de ida válida (YYYY-MM-DD ou DD/MM/AAAA).');
      setErrorCode('INVALID_DEPARTURE_DATE');
      setResult(null);
      return;
    }

    if (tType === 'roundtrip' && (!isoRet || !/^\d{4}-\d{2}-\d{2}$/.test(isoRet))) {
      setError('Informe uma data de volta válida (YYYY-MM-DD ou DD/MM/AAAA).');
      setErrorCode('INVALID_RETURN_DATE');
      setResult(null);
      return;
    }

    if (forceRefresh && cooldownUntilMs > Date.now()) {
      setClockNowMs(Date.now());
      return;
    }

    const currentRequestId = ++searchRequestIdRef.current;

    setLoading(true);
    setError(null);
    setErrorCode(null);
    setIsAvailabilityNotice(false);
    setCooldownFallbackUrl(null);
    setAlertSavedMsg(null);
    setAirlineFilter('all');
    setTicketModeFilter('all');

    const MAX_SILENT_RETRIES = 2;
    const RETRY_DELAY_MS = 1500;
    const RETRYABLE_HTTP_STATUSES = new Set([502, 503, 504]);
    const payloadBody = JSON.stringify({
      scope: s,
      originIata: orig,
      destinationIata: dest,
      connectionHubIata: s === 'international' ? hub : undefined,
      departureDate: isoDep,
      returnDate: isoRet,
      tripType: tType,
      passengers,
      cabinClass,
      avoidThirdParty: avoid,
      forceRefresh,
    });

    try {
      for (let attempt = 0; attempt <= MAX_SILENT_RETRIES; attempt++) {
        if (searchRequestIdRef.current !== currentRequestId) return;
        if (attempt > 0) {
          await new Promise((resolve) => window.setTimeout(resolve, RETRY_DELAY_MS));
          if (searchRequestIdRef.current !== currentRequestId) return;
        }

        let resp: Response;
        try {
          resp = await fetch('/api/flights/compare', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: payloadBody,
          });
        } catch (err) {
          if (searchRequestIdRef.current !== currentRequestId) return;
          if (attempt < MAX_SILENT_RETRIES) {
            continue;
          }
          setResult(null);
          setIsAvailabilityNotice(false);
          setError(
            `Erro de comunicação ao buscar tarifas aéreas ao vivo${err instanceof Error && err.message ? ` (${err.message})` : ''}.`,
          );
          setErrorCode('NETWORK_ERROR');
          return;
        }

        if (searchRequestIdRef.current !== currentRequestId) return;

        if (!resp.ok && RETRYABLE_HTTP_STATUSES.has(resp.status) && attempt < MAX_SILENT_RETRIES) {
          continue;
        }

        const data = (await resp.json().catch(() => ({}))) as Partial<FlightComparisonResult> & {
          error?: string;
          errorCode?: string;
          isAvailabilityNotice?: boolean;
          cooldownUntil?: string;
          retryAfterSec?: number;
          googleFlightsAllUrl?: string;
        };

        if (searchRequestIdRef.current !== currentRequestId) return;

        if (!resp.ok) {
          const nextCode = data.errorCode || `HTTP_${resp.status}`;
          const friendlyNotice =
            Boolean(data.isAvailabilityNotice) || FRIENDLY_AVAILABILITY_ERROR_CODES.has(nextCode);
          const isRateLimit = RATE_LIMIT_ERROR_CODES.has(nextCode);
          const parsedCooldownMs = data.cooldownUntil ? Date.parse(data.cooldownUntil) : Number.NaN;
          if (Number.isFinite(parsedCooldownMs) && parsedCooldownMs > Date.now()) {
            setCooldownUntilMs(parsedCooldownMs);
            setClockNowMs(Date.now());
          } else if (typeof data.retryAfterSec === 'number' && data.retryAfterSec > 0) {
            setCooldownUntilMs(Date.now() + data.retryAfterSec * 1000);
            setClockNowMs(Date.now());
          }
          if (data.googleFlightsAllUrl) {
            setCooldownFallbackUrl(data.googleFlightsAllUrl);
          }
          // Keep existing results visible if a manual forceRefresh was rate-limited
          if (!(forceRefresh && isRateLimit && result && result.offers.length > 0)) {
            setResult(null);
          }
          setIsAvailabilityNotice(friendlyNotice);
          setError(
            nextCode === 'GOOGLE_ERROR_RESPONSE_13'
              ? 'As tarifas ao vivo para esta data ainda não estão disponíveis ou excedem o limite de consulta ao vivo do Google Voos (~11 meses de antecedência). Experimente uma data mais próxima.'
              : data.error ||
                  `Falha ao consultar tarifas ao vivo (HTTP ${resp.status}). Tente novamente em instantes.`,
          );
          setErrorCode(nextCode);
          return;
        }

        const typed = data as FlightComparisonResult;
        const parsedCooldownMs = typed.cooldownUntil ? Date.parse(typed.cooldownUntil) : Number.NaN;
        if (Number.isFinite(parsedCooldownMs) && parsedCooldownMs > Date.now()) {
          setCooldownUntilMs(parsedCooldownMs);
          setClockNowMs(Date.now());
        } else if (typeof typed.cooldownRemainingSec === 'number' && typed.cooldownRemainingSec > 0) {
          setCooldownUntilMs(Date.now() + typed.cooldownRemainingSec * 1000);
          setClockNowMs(Date.now());
        } else if (!typed.stale) {
          setCooldownUntilMs(0);
        }
        setResult(typed);
        setAlertTargetPrice(
          typed.lowestPrice > 0 ? String(Math.round(typed.lowestPrice * 0.95)) : '',
        );
        return;
      }
    } finally {
      if (searchRequestIdRef.current === currentRequestId) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    void runSearch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleScopeSwitch = (nextScope: TravelScope, fromExternal = false) => {
    setScope(nextScope);
    if (!fromExternal) {
      onScopeChange?.(nextScope);
    }
    setDirectOnly(false);
    setTicketModeFilter('all');
    setRegionFilter('all');
    setConnectionHubIata('auto');
    const isReturnOnly = tripType === 'returnonly';

    if (nextScope === 'international') {
      if (isReturnOnly) {
        setIntlDirection('intl_to_br');
        const nextOrigin = 'LIS';
        const nextDest = BRAZILIAN_AIRPORTS.some((a) => a.iata === originIata) ? originIata : 'VIX';
        setOriginIata(nextOrigin);
        setDestIata(nextDest);
        void runSearch({
          nextScope,
          nextOrigin,
          nextDest,
          nextConnectionHub: 'auto',
          nextTripType: tripType,
        });
      } else {
        setIntlDirection('br_to_intl');
        const validBrOrigin = BRAZILIAN_AIRPORTS.some((a) => a.iata === originIata)
          ? originIata
          : 'VIX';
        const defaultDest = 'LIS';
        setOriginIata(validBrOrigin);
        setDestIata(defaultDest);
        void runSearch({
          nextScope,
          nextOrigin: validBrOrigin,
          nextDest: defaultDest,
          nextConnectionHub: 'auto',
          nextTripType: tripType,
        });
      }
    } else {
      const nextOrigin = isReturnOnly ? 'GRU' : 'VIX';
      const nextDest = isReturnOnly ? 'VIX' : 'GRU';
      setOriginIata(nextOrigin);
      setDestIata(nextDest);
      void runSearch({
        nextScope,
        nextOrigin,
        nextDest,
        nextConnectionHub: 'auto',
        nextTripType: tripType,
      });
    }
  };

  useEffect(() => {
    if (controlledScope && controlledScope !== scope) {
      handleScopeSwitch(controlledScope, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controlledScope]);

  const handleTripTypeChange = (nextTripType: TripType) => {
    if (nextTripType === tripType) return;
    const wasReturnOnly = tripType === 'returnonly';
    const willBeReturnOnly = nextTripType === 'returnonly';
    setTripType(nextTripType);

    if (wasReturnOnly !== willBeReturnOnly) {
      const nextOrigin = destIata;
      const nextDest = originIata;
      if (scope === 'international') {
        setIntlDirection((prev) => (prev === 'br_to_intl' ? 'intl_to_br' : 'br_to_intl'));
      }
      setOriginIata(nextOrigin);
      setDestIata(nextDest);
      void runSearch({nextOrigin, nextDest, nextTripType});
    } else {
      void runSearch({nextTripType});
    }
  };

  const handleSwapAirports = () => {
    const prevO = originIata;
    const prevD = destIata;
    if (scope === 'international') {
      setIntlDirection((prev) => (prev === 'br_to_intl' ? 'intl_to_br' : 'br_to_intl'));
    }
    setOriginIata(prevD);
    setDestIata(prevO);
    void runSearch({nextOrigin: prevD, nextDest: prevO});
  };

  const uniqueAirlines = useMemo(() => {
    if (!result) return [];
    const map = new Map<string, string>();
    for (const o of result.offers) {
      if (!map.has(o.airlineName)) {
        map.set(o.airlineName, o.airlineCode);
      }
    }
    return Array.from(map.entries()).map(([name, code]) => ({name, code}));
  }, [result]);

  const hasSplitOffers = useMemo(
    () => Boolean(result?.offers.some((o) => o.isSplitConnection)),
    [result],
  );
  const hasSingleTicketOffers = useMemo(
    () => Boolean(result?.offers.some((o) => !o.isSplitConnection)),
    [result],
  );

  const displayedOffers = useMemo(() => {
    if (!result) return [];
    let list = [...result.offers];
    if (directOnly) {
      list = list.filter((o) => o.stops === 0 && (!o.returnLeg || o.returnLeg.stops === 0));
    }
    if (ticketModeFilter === 'single') {
      list = list.filter((o) => !o.isSplitConnection);
    } else if (ticketModeFilter === 'split') {
      list = list.filter((o) => Boolean(o.isSplitConnection));
    }
    if (airlineFilter !== 'all') {
      list = list.filter((o) => o.airlineName === airlineFilter);
    }
    list.sort((a, b) => {
      if (sortBy === 'duration') return a.durationMinutes - b.durationMinutes;
      if (sortBy === 'stops') return a.stops - b.stops || a.roundTripTotal - b.roundTripTotal;
      return a.roundTripTotal - b.roundTripTotal;
    });
    return list;
  }, [result, directOnly, ticketModeFilter, airlineFilter, sortBy]);

  const getBestDirectBookingUrl = (offer: FlightFareOffer) => {
    if (!avoidThirdParty && offer.affiliatePartnerUrl) {
      return offer.affiliatePartnerUrl;
    }
    return offer.hasDirectAirlineDeepLink ? offer.officialUrl : offer.rawUrl;
  };

  const handleCreateRouteAlert = async () => {
    if (!result || result.offers.length === 0) return;
    const best = result.offers[0];
    setCreatingAlert(true);
    setAlertSavedMsg(null);
    setAlertErrorMsg(null);
    try {
      const resp = await fetch('/api/flights/alert', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          scope: result.scope,
          originIata: result.origin.iata,
          destinationIata: result.destination.iata,
          airlineName: best.airlineName,
          price: best.roundTripTotal,
          avgPrice: result.avgPrice,
          targetMaxPrice: Number(alertTargetPrice) || best.roundTripTotal,
          bookingUrl: getBestDirectBookingUrl(best),
        }),
      });
      if (resp.ok) {
        setAlertSavedMsg(
          `Alerta de passagem ${result.origin.iata} → ${result.destination.iata} salvo e enviado para Central de Alertas / WhatsApp.`,
        );
      }
    } finally {
      setCreatingAlert(false);
    }
  };

  const handleSaveMemberFlightAlert = async () => {
    if (!user) {
      onRequireAuth?.('login');
      return;
    }
    if (!result || result.offers.length === 0) return;
    const best = result.offers[0];
    const parsedTarget = Math.max(
      50,
      Math.round(Number(alertTargetPrice) || Math.round(best.roundTripTotal * 0.95)),
    );
    setCreatingAlert(true);
    setAlertSavedMsg(null);
    setAlertErrorMsg(null);
    try {
      const saved = await saveFlightAlert({
        scope: result.scope,
        originIata: result.origin.iata,
        originCity: result.origin.city,
        destinationIata: result.destination.iata,
        destinationCity: result.destination.city,
        departureDate: result.departureDate,
        returnDate: result.tripType === 'roundtrip' ? result.returnDate : undefined,
        tripType: result.tripType,
        passengers: result.passengers,
        cabinClass: result.cabinClass,
        targetMaxPrice: parsedTarget,
        lastKnownPrice: best.roundTripTotal,
        lastKnownAirline: best.airlineName,
        bookingUrl: getBestDirectBookingUrl(best),
      });
      if (saved) {
        setAlertSavedMsg(
          `Alerta pessoal salvo na sua conta: ${result.origin.iata} → ${result.destination.iata} com meta de ${formatBRL(parsedTarget)}.`,
        );
      } else {
        setAlertErrorMsg(
          'Não foi possível salvar o alerta agora. Verifique sua conexão ou tente novamente.',
        );
      }
    } catch {
      setAlertErrorMsg(
        'Não foi possível salvar o alerta na sua conta agora. Tente novamente em instantes.',
      );
    } finally {
      setCreatingAlert(false);
    }
  };

  const handleCheckMemberAlertPrice = async (alertItem: MemberFlightAlert) => {
    setCheckingAlertId(alertItem.id);
    setAlertErrorMsg(null);
    try {
      const resp = await fetch('/api/flights/alerts/check-price', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          scope: alertItem.scope,
          originIata: alertItem.originIata,
          destinationIata: alertItem.destinationIata,
          departureDate: alertItem.departureDate,
          returnDate: alertItem.returnDate,
          tripType: alertItem.tripType,
          passengers: alertItem.passengers,
          cabinClass: alertItem.cabinClass,
          targetMaxPrice: alertItem.targetMaxPrice,
        }),
      });
      if (!resp.ok) {
        const errJson = (await resp.json().catch(() => ({}))) as {error?: string};
        setAlertErrorMsg(errJson.error || 'Não foi possível verificar o preço atualizado agora.');
        return;
      }
      const data = (await resp.json()) as {
        lowestPrice?: number;
        airlineName?: string;
        bookingUrl?: string;
        checkedAt?: string;
      };
      if (typeof data.lowestPrice === 'number' && data.lowestPrice > 0) {
        await updateFlightAlertPrice(alertItem.id, {
          lastKnownPrice: data.lowestPrice,
          lastKnownAirline: data.airlineName || alertItem.lastKnownAirline,
          bookingUrl: data.bookingUrl || alertItem.bookingUrl,
          lastCheckedAt: data.checkedAt || new Date().toISOString(),
        });
      }
    } catch {
      setAlertErrorMsg('Falha ao consultar a tarifa atualizada deste alerta.');
    } finally {
      setCheckingAlertId(null);
    }
  };

  const handleLoadAlertSearch = (alertItem: MemberFlightAlert) => {
    setScope(alertItem.scope);
    onScopeChange?.(alertItem.scope);
    setOriginIata(alertItem.originIata);
    setDestIata(alertItem.destinationIata);
    setTripType(alertItem.tripType);
    setDepartureDate(alertItem.departureDate);
    if (alertItem.returnDate) {
      setReturnDate(alertItem.returnDate);
    }
    setPassengers(alertItem.passengers);
    setCabinClass(alertItem.cabinClass);
    void runSearch({
      nextScope: alertItem.scope,
      nextOrigin: alertItem.originIata,
      nextDest: alertItem.destinationIata,
      nextTripType: alertItem.tripType,
      nextDepartureDate: alertItem.departureDate,
      nextReturnDate: alertItem.returnDate,
    });
  };

  const handleCalendarSelectDate = (nextDep: string, nextRet?: string) => {
    if (tripType === 'returnonly') {
      setReturnDate(nextDep);
      void runSearch({nextReturnDate: nextDep, nextDepartureDate: nextDep});
      return;
    }
    setDepartureDate(nextDep);
    let computedRet = nextRet;
    if (tripType === 'roundtrip' && !computedRet) {
      const oldD1 = Date.parse(`${departureDate}T00:00:00Z`);
      const oldD2 = Date.parse(`${returnDate}T00:00:00Z`);
      const stay = Number.isFinite(oldD1) && Number.isFinite(oldD2) && oldD2 > oldD1
        ? Math.round((oldD2 - oldD1) / 86_400_000)
        : 5;
      const dt = new Date(Date.parse(`${nextDep}T00:00:00Z`) + stay * 86_400_000);
      computedRet = dt.toISOString().slice(0, 10);
    }
    if (tripType === 'roundtrip' && computedRet) {
      setReturnDate(computedRet);
    }
    void runSearch({
      nextDepartureDate: nextDep,
      nextReturnDate: tripType === 'roundtrip' ? computedRet : undefined,
    });
  };

  return (
    <div className="space-y-6">
      {/* Header & 2 Sub-tabs (Voos Nacionais | Voos Internacionais) */}
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div className="space-y-1.5">
          <h1 className="text-2xl font-bold text-zinc-950 dark:text-white tracking-normal">
            {memberMode ? (
              <>
                Promoções de <span className="text-red-600 dark:text-yellow-400">Viagens</span>
              </>
            ) : (
              'Comparador de Passagens Aéreas'
            )}
          </h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400 leading-relaxed">
            {memberMode
              ? 'Compare tarifas reais de companhias aéreas nacionais e internacionais, acompanhe o histórico de preços da rota e salve suas passagens favoritas.'
              : 'Compare tarifas de todas as companhias aéreas entre origem e destino, acompanhe o histórico de preços da rota e dispare alertas no WhatsApp.'}
          </p>
        </div>

        {/* 2 Dedicated Tabs requested by user */}
        <div
          role="tablist"
          aria-label="Tipo de voo"
          className="flex flex-wrap sm:inline-flex items-center gap-1 p-1 rounded-xl bg-zinc-200/80 dark:bg-[#13141A] border border-transparent dark:border-zinc-800 shrink-0 self-start lg:self-auto"
        >
          <button
            type="button"
            role="tab"
            aria-selected={scope === 'national'}
            onClick={() => handleScopeSwitch('national')}
            className={`min-h-[40px] px-4 rounded-lg text-xs font-semibold inline-flex items-center gap-2 transition-colors whitespace-nowrap ${
              scope === 'national'
                ? 'bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950'
                : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-950 dark:hover:text-white'
            }`}
          >
            <MapPin className="w-3.5 h-3.5 shrink-0" />
            <span>Voos Nacionais ({BRAZILIAN_AIRPORTS.length})</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={scope === 'international'}
            onClick={() => handleScopeSwitch('international')}
            className={`min-h-[40px] px-4 rounded-lg text-xs font-semibold inline-flex items-center gap-2 transition-colors whitespace-nowrap ${
              scope === 'international'
                ? 'bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950'
                : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-950 dark:hover:text-white'
            }`}
          >
            <Globe className="w-3.5 h-3.5 shrink-0" />
            <span>
              Voos Internacionais ({BRAZILIAN_AIRPORTS.length} BR)
            </span>
          </button>
        </div>
      </div>

      {/* Flight Search Card */}
      <section className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-5 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center p-0.5 rounded-lg bg-zinc-100 dark:bg-[#0B0C10]">
              {(
                [
                  {id: 'roundtrip', label: 'Ida e volta'},
                  {id: 'oneway', label: 'Só ida'},
                  {id: 'returnonly', label: 'Só volta'},
                ] as const
              ).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => handleTripTypeChange(t.id)}
                  className={`min-h-[32px] px-3 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    tripType === t.id
                      ? 'bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 font-semibold'
                      : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-950 dark:hover:text-white'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {scope === 'international' && (
              <select
                aria-label="Filtrar continente internacional"
                value={regionFilter}
                onChange={(e) => {
                  const nextReg = e.target.value;
                  setRegionFilter(nextReg);
                  const pool =
                    nextReg === 'all'
                      ? INTERNATIONAL_DESTINATIONS
                      : INTERNATIONAL_DESTINATIONS.filter((d) => d.region === nextReg);
                  if (pool.length > 0) {
                    if (intlDirection === 'br_to_intl' && !pool.some((d) => d.iata === destIata)) {
                      setDestIata(pool[0].iata);
                    } else if (
                      intlDirection === 'intl_to_br' &&
                      !pool.some((d) => d.iata === originIata)
                    ) {
                      setOriginIata(pool[0].iata);
                    }
                  }
                }}
                className="min-h-[34px] px-3 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs text-zinc-700 dark:text-zinc-200"
              >
                <option value="all">
                  Todos os aeroportos internacionais ({INTERNATIONAL_DESTINATIONS.length})
                </option>
                {internationalRegions.map((reg) => (
                  <option key={reg} value={reg}>
                    {reg}
                  </option>
                ))}
              </select>
            )}
          </div>

          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            {scope === 'national'
              ? tripType === 'returnonly'
                ? 'Modo Só volta: escolha de onde está voltando, para onde retorna e a data de volta.'
                : `Cobertura completa: todos os ${BRAZILIAN_AIRPORTS.length} aeroportos comerciais do Brasil (26 estados + DF).`
              : intlDirection === 'intl_to_br'
                ? 'Retorno internacional para qualquer aeroporto brasileiro (com conexão automática em hub internacional do Brasil quando necessário).'
                : 'Saia de qualquer aeroporto do Brasil — aeroportos nacionais conectam automaticamente via um aeroporto internacional brasileiro até o destino final.'}
          </p>
        </div>

        {/* Origin -> Destination Row */}
        <div className="grid grid-cols-1 lg:grid-cols-11 gap-3 items-end">
          <div className="lg:col-span-5">
            <AirportCombobox
              label={
                scope === 'international'
                  ? intlDirection === 'br_to_intl'
                    ? 'Aeroporto de Origem (Brasil)'
                    : tripType === 'returnonly'
                      ? 'Saindo de · Volta (Exterior)'
                      : 'Aeroporto de Origem (Exterior)'
                  : tripType === 'returnonly'
                    ? 'Saindo de · Volta (Brasil)'
                    : 'Aeroporto de Origem (Brasil)'
              }
              helperText={
                scope === 'international'
                  ? intlDirection === 'br_to_intl'
                    ? 'Nacionais e Internacionais'
                    : 'Aeroportos no exterior'
                  : 'Todos os aeroportos do BR'
              }
              showInternationalTag={scope === 'international' && intlDirection === 'br_to_intl'}
              airports={originPool}
              selectedIata={originIata}
              onSelect={(iata) => {
                setOriginIata(iata);
                const nextHub = connectionHubIata === iata ? 'auto' : connectionHubIata;
                if (nextHub !== connectionHubIata) setConnectionHubIata(nextHub);
                setDirectOnly(false);
                void runSearch({nextOrigin: iata, nextConnectionHub: nextHub});
              }}
            />
          </div>

          <div className="lg:col-span-1 flex justify-center">
            <button
              type="button"
              onClick={handleSwapAirports}
              title="Inverter origem e destino (Brasil ↔ Exterior ou trecho nacional)"
              aria-label="Inverter aeroportos"
              className="min-h-[44px] min-w-[44px] rounded-xl border border-zinc-200 dark:border-zinc-700 flex items-center justify-center transition-colors text-zinc-700 dark:text-yellow-400 hover:bg-zinc-50 dark:hover:bg-zinc-800"
            >
              <ArrowLeftRight className="w-4 h-4" />
            </button>
          </div>

          <div className="lg:col-span-5">
            <AirportCombobox
              label={
                scope === 'international'
                  ? intlDirection === 'br_to_intl'
                    ? 'Aeroporto de Chegada (Exterior)'
                    : tripType === 'returnonly'
                      ? 'Retornando para (Brasil)'
                      : 'Aeroporto de Chegada (Brasil)'
                  : tripType === 'returnonly'
                    ? 'Retornando para (Brasil)'
                    : 'Aeroporto de Chegada (Brasil)'
              }
              helperText={
                scope === 'international'
                  ? intlDirection === 'br_to_intl'
                    ? 'Destinos globais'
                    : 'Nacionais e Internacionais'
                  : 'Todos os aeroportos do BR'
              }
              showInternationalTag={scope === 'international' && intlDirection === 'intl_to_br'}
              airports={destPool}
              selectedIata={destIata}
              onSelect={(iata) => {
                setDestIata(iata);
                const nextHub = connectionHubIata === iata ? 'auto' : connectionHubIata;
                if (nextHub !== connectionHubIata) setConnectionHubIata(nextHub);
                setDirectOnly(false);
                void runSearch({nextDest: iata, nextConnectionHub: nextHub});
              }}
            />
          </div>
        </div>

        {/* Brazilian International Hub Connection Selector (Non-international -> International BR -> Final Destination) */}
        {scope === 'international' && (
          <div
            className={`rounded-xl border p-3.5 space-y-2.5 ${
              isNonInternationalOrigin
                ? 'border-amber-400/50 bg-amber-50/60 dark:bg-yellow-400/[0.06]'
                : 'border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-[#0B0C10]'
            }`}
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="space-y-0.5">
                <p className="text-xs font-semibold text-zinc-950 dark:text-white flex items-center gap-1.5">
                  <Plane className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400 shrink-0" />
                  <span>
                    {isNonInternationalOrigin
                      ? `Conexão em Aeroporto Internacional do Brasil (${
                          intlDirection === 'br_to_intl'
                            ? `${originIata} → Hub BR → ${destIata}`
                            : `${originIata} → Hub BR → ${destIata}`
                        })`
                      : 'Conexão opcional em outro Aeroporto Internacional do Brasil'}
                  </span>
                </p>
                <p className="text-[11px] text-zinc-600 dark:text-zinc-400">
                  {isNonInternationalOrigin && selectedBrazilianAirport
                    ? `${selectedBrazilianAirport.city} (${selectedBrazilianAirport.iata}) não opera voos internacionais diretos. Escolha abaixo qual aeroporto internacional do Brasil usar como ponte (comparamos bilhete único + 2 trechos combinados).`
                    : 'Por padrão buscamos direto do aeroporto escolhido, mas você pode forçar conexão por outro hub internacional brasileiro (ex: GRU, GIG, VCP, CNF).'}
                </p>
              </div>

              <select
                aria-label="Escolher aeroporto internacional de conexão no Brasil"
                value={connectionHubIata}
                onChange={(e) => {
                  const nextHub = e.target.value;
                  setConnectionHubIata(nextHub);
                  void runSearch({nextConnectionHub: nextHub});
                }}
                className="min-h-[36px] px-3 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-xs font-medium text-zinc-800 dark:text-zinc-100 shrink-0"
              >
                <option value="auto">
                  {isNonInternationalOrigin
                    ? 'Automático (melhor hub internacional)'
                    : 'Sem conexão obrigatória (padrão)'}
                </option>
                {availableConnectionHubs.map((hub) => (
                  <option key={hub.iata} value={hub.iata}>
                    Via {hub.iata} · {hub.city} ({hub.stateOrCountry})
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setConnectionHubIata('auto');
                  void runSearch({nextConnectionHub: 'auto'});
                }}
                className={`min-h-[30px] px-2.5 rounded-lg text-[11px] font-semibold border transition-colors ${
                  connectionHubIata === 'auto'
                    ? 'bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 border-transparent'
                    : 'border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-zinc-600 dark:text-zinc-300 hover:border-zinc-400'
                }`}
              >
                {isNonInternationalOrigin ? 'Automático' : 'Padrão'}
              </button>
              {['GRU', 'GIG', 'VCP', 'CNF', 'BSB', 'REC', 'POA']
                .filter((code) => code !== selectedBrazilianAirport?.iata)
                .map((code) => {
                  const hubObj = BRAZILIAN_INTERNATIONAL_AIRPORTS.find((h) => h.iata === code);
                  if (!hubObj) return null;
                  const active = connectionHubIata === code;
                  return (
                    <button
                      key={code}
                      type="button"
                      onClick={() => {
                        setConnectionHubIata(code);
                        void runSearch({nextConnectionHub: code});
                      }}
                      className={`min-h-[30px] px-2.5 rounded-lg text-[11px] font-semibold border transition-colors ${
                        active
                          ? 'bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 border-transparent'
                          : 'border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-zinc-600 dark:text-zinc-300 hover:border-zinc-400'
                      }`}
                    >
                      Via {hubObj.iata} ({hubObj.city.split(' ')[0]})
                    </button>
                  );
                })}
            </div>
          </div>
        )}

        {/* Dates, Passengers, Cabin & Search Button */}
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-12 gap-3 items-end">
          {tripType !== 'returnonly' && (
            <div className={tripType === 'roundtrip' ? 'lg:col-span-3' : 'lg:col-span-4'}>
              <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                Data de Ida
              </label>
              <input
                type="date"
                value={departureDate}
                onChange={(e) => {
                  const nextDep = e.target.value;
                  setDepartureDate(nextDep);
                  if (returnDate && nextDep > returnDate) {
                    setReturnDate(nextDep);
                  }
                }}
                className="w-full min-h-[42px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-sm font-mono-num text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
              />
            </div>
          )}

          {(tripType === 'roundtrip' || tripType === 'returnonly') && (
            <div className={tripType === 'roundtrip' ? 'lg:col-span-3' : 'lg:col-span-4'}>
              <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                {tripType === 'returnonly' ? 'Data de Volta (Apenas retorno)' : 'Data de Volta'}
              </label>
              <input
                type="date"
                min={tripType === 'roundtrip' ? departureDate : undefined}
                value={returnDate}
                onChange={(e) => setReturnDate(e.target.value)}
                className="w-full min-h-[42px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-sm font-mono-num text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
              />
            </div>
          )}

          <div className={tripType === 'roundtrip' ? 'lg:col-span-2' : 'lg:col-span-3'}>
            <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
              Passageiros
            </label>
            <select
              value={passengers}
              onChange={(e) => setPassengers(Number(e.target.value))}
              className="w-full min-h-[42px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-sm text-zinc-900 dark:text-white"
            >
              {[1, 2, 3, 4, 5, 6].map((n) => (
                <option key={n} value={n}>
                  {n} {n === 1 ? 'adulto' : 'adultos'}
                </option>
              ))}
            </select>
          </div>

          <div className={tripType === 'roundtrip' ? 'lg:col-span-2' : 'lg:col-span-3'}>
            <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
              Cabine
            </label>
            <select
              value={cabinClass}
              onChange={(e) =>
                setCabinClass(e.target.value as 'Econômica' | 'Econômica Premium' | 'Executiva')
              }
              className="w-full min-h-[42px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-sm text-zinc-900 dark:text-white"
            >
              <option value="Econômica">Econômica</option>
              <option value="Econômica Premium">Econômica Premium</option>
              <option value="Executiva">Executiva</option>
            </select>
          </div>

          <div className="col-span-2 sm:col-span-4 lg:col-span-2">
            <button
              type="button"
              disabled={loading}
              onClick={() => void runSearch()}
              className="w-full min-h-[42px] px-4 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
            >
              <Plane className="w-4 h-4" />
              <span>{loading ? 'Buscando...' : 'Comparar Voos'}</span>
            </button>
          </div>
        </div>

        {/* Direct Airline Priority + Force Live Refresh */}
        <div className="pt-2 border-t border-zinc-100 dark:border-zinc-800/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <label className="inline-flex items-center gap-2 text-xs text-zinc-700 dark:text-zinc-300 cursor-pointer">
            <input
              type="checkbox"
              checked={avoidThirdParty}
              onChange={(e) => {
                const next = e.target.checked;
                setAvoidThirdParty(next);
                void runSearch({nextAvoidThirdParty: next});
              }}
              className="rounded border-zinc-300 text-red-600 focus:ring-red-600"
            />
            <ShieldCheck className="w-4 h-4 text-amber-600 dark:text-yellow-400 shrink-0" />
            <span>
              Evitar sites de terceiros (tarifas reais ao vivo + reserva direta nas companhias aéreas)
            </span>
          </label>

          <button
            type="button"
            disabled={loading || cooldownRemainingSec > 0}
            onClick={() => void runSearch({forceRefresh: true})}
            className="min-h-[38px] px-4 rounded-xl bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 text-xs font-semibold inline-flex items-center justify-center gap-2 hover:opacity-90 disabled:opacity-55 disabled:cursor-not-allowed transition-opacity whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>
              {loading
                ? 'Buscando melhores tarifas...'
                : cooldownRemainingSec > 0
                  ? `Aguarde ${formatCooldownCountdown(cooldownRemainingSec)}`
                  : 'Atualizar Tarifas Ao Vivo'}
            </span>
          </button>
        </div>

        {loading && !result && !error && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/80 dark:bg-[#0B0C10] px-4 py-3 flex items-center gap-2.5 text-xs text-zinc-700 dark:text-zinc-300"
          >
            <RefreshCw className="w-3.5 h-3.5 animate-spin text-amber-600 dark:text-yellow-400 shrink-0" />
            <span>Buscando melhores tarifas...</span>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className={`rounded-xl border p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
              isAvailabilityNotice
                ? 'border-amber-300 dark:border-amber-500/40 bg-amber-50 dark:bg-amber-500/10'
                : 'border-red-300 dark:border-red-500/40 bg-red-50 dark:bg-red-500/10'
            }`}
          >
            <div className="flex items-start gap-2.5">
              <AlertCircle
                className={`w-4 h-4 shrink-0 mt-0.5 ${
                  isAvailabilityNotice
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-red-600 dark:text-red-400'
                }`}
              />
              <div className="space-y-0.5">
                <p
                  className={`text-xs font-semibold ${
                    isAvailabilityNotice
                      ? 'text-amber-900 dark:text-amber-200'
                      : 'text-red-800 dark:text-red-300'
                  }`}
                >
                  {errorCode && RATE_LIMIT_ERROR_CODES.has(errorCode)
                    ? 'Google Voos limitou novas consultas temporariamente'
                    : isAvailabilityNotice
                      ? 'Tarifas ainda não disponíveis para estas datas'
                      : 'Não foi possível consultar as tarifas ao vivo'}
                  {!isAvailabilityNotice &&
                  errorCode &&
                  !errorCode.startsWith('GOOGLE_ERROR_RESPONSE_')
                    ? ` (${errorCode})`
                    : ''}
                </p>
                <p
                  className={`text-xs leading-relaxed ${
                    isAvailabilityNotice
                      ? 'text-amber-800 dark:text-amber-100/90'
                      : 'text-red-700 dark:text-red-200'
                  }`}
                >
                  {error}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {cooldownFallbackUrl && (
                <a
                  href={cooldownFallbackUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="min-h-[34px] px-3 rounded-lg border border-amber-400/60 bg-white/80 dark:bg-zinc-900/80 text-amber-900 dark:text-amber-200 text-xs font-semibold inline-flex items-center justify-center gap-1.5 hover:opacity-90 transition-opacity"
                >
                  <span>Abrir no Google Voos</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              )}
              <button
                type="button"
                disabled={loading || cooldownRemainingSec > 0}
                onClick={() => void runSearch({forceRefresh: true})}
                className={`min-h-[34px] px-3.5 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 shrink-0 disabled:opacity-55 disabled:cursor-not-allowed transition-colors ${
                  isAvailabilityNotice
                    ? 'bg-amber-600 hover:bg-amber-700 text-white'
                    : 'bg-red-600 hover:bg-red-700 text-white'
                }`}
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                <span>
                  {cooldownRemainingSec > 0
                    ? `Aguarde ${formatCooldownCountdown(cooldownRemainingSec)}`
                    : 'Tentar novamente'}
                </span>
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Full Monthly Lowest-Fare Calendar */}
      <FlightFareCalendar
        scope={scope}
        originIata={originIata}
        destinationIata={destIata}
        tripType={tripType}
        departureDate={departureDate}
        returnDate={returnDate}
        passengers={passengers}
        cabinClass={cabinClass}
        onSelectDate={handleCalendarSelectDate}
      />

      {/* Logged-in Member Personal Flight Price Alerts */}
      {user ? (
        flightAlerts.length > 0 && (
          <section className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-4 sm:p-5 space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-amber-500/15 text-amber-600 dark:text-yellow-400 flex items-center justify-center shrink-0">
                  <BellRing className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold text-zinc-950 dark:text-white">
                    Meus Alertas de Queda de Preço ({flightAlerts.length})
                  </h2>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400">
                    Rotas salvas na sua conta — clique em verificar para checar a menor tarifa ao vivo agora.
                  </p>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
              {flightAlerts.map((al) => {
                const isChecking = checkingAlertId === al.id;
                const hitTarget = al.triggered || (al.lastKnownPrice > 0 && al.lastKnownPrice <= al.targetMaxPrice);
                return (
                  <div
                    key={al.id}
                    className={`rounded-xl border p-3.5 space-y-2.5 transition-colors ${
                      hitTarget
                        ? 'border-emerald-500/50 bg-emerald-500/[0.06]'
                        : 'border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-[#0B0C10]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono-num text-sm font-bold text-zinc-950 dark:text-white">
                            {al.originIata} → {al.destinationIata}
                          </span>
                          {hitTarget && (
                            <span className="text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-700 dark:text-emerald-300">
                              Meta atingida!
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate">
                          {al.originCity} → {al.destinationCity}
                        </p>
                        <p className="text-[11px] font-mono-num text-zinc-600 dark:text-zinc-300 mt-0.5">
                          {formatShortBrDate(al.departureDate)}
                          {al.tripType === 'roundtrip' && al.returnDate
                            ? ` → ${formatShortBrDate(al.returnDate)}`
                            : al.tripType === 'returnonly'
                              ? ' · Só volta'
                              : ' · Só ida'}{' '}
                          · {al.passengers} pax
                        </p>
                      </div>

                      <button
                        type="button"
                        onClick={() => void deleteFlightAlert(al.id)}
                        title="Remover alerta"
                        aria-label={`Remover alerta ${al.originIata} para ${al.destinationIata}`}
                        className="min-h-[30px] min-w-[30px] rounded-lg text-zinc-400 hover:text-red-500 hover:bg-red-500/10 flex items-center justify-center shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    <div className="flex items-baseline justify-between gap-2 pt-1 border-t border-zinc-200/70 dark:border-zinc-800/80">
                      <div>
                        <p className="text-[10px] uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                          Última tarifa
                        </p>
                        <p
                          className={`text-sm font-bold font-mono-num ${
                            hitTarget
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : 'text-amber-700 dark:text-yellow-400'
                          }`}
                        >
                          {al.lastKnownPrice > 0 ? formatBRL(al.lastKnownPrice) : '—'}
                        </p>
                        {al.lastKnownAirline && (
                          <p className="text-[10px] text-zinc-500 dark:text-zinc-400 truncate max-w-[130px]">
                            {al.lastKnownAirline}
                          </p>
                        )}
                      </div>
                      <div className="text-right">
                        <p className="text-[10px] uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                          Sua meta
                        </p>
                        <p className="text-sm font-bold font-mono-num text-zinc-900 dark:text-zinc-100">
                          {formatBRL(al.targetMaxPrice)}
                        </p>
                        {al.lastCheckedAt && (
                          <p className="text-[10px] font-mono-num text-zinc-500 dark:text-zinc-400">
                            {formatFareUpdatedAt(al.lastCheckedAt)}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 pt-1">
                      <button
                        type="button"
                        disabled={isChecking}
                        onClick={() => void handleCheckMemberAlertPrice(al)}
                        className="flex-1 min-h-[32px] px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-[11px] font-semibold text-zinc-700 dark:text-zinc-200 hover:border-yellow-400 inline-flex items-center justify-center gap-1.5 disabled:opacity-55"
                      >
                        <RefreshCw className={`w-3 h-3 ${isChecking ? 'animate-spin' : ''}`} />
                        <span>{isChecking ? 'Verificando...' : 'Verificar agora'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleLoadAlertSearch(al)}
                        className="min-h-[32px] px-2.5 rounded-lg bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 text-[11px] font-semibold inline-flex items-center gap-1 hover:opacity-90"
                      >
                        <Search className="w-3 h-3" />
                        <span>Buscar</span>
                      </button>
                      <a
                        href={al.bookingUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        title="Abrir oferta no Google Voos"
                        className="min-h-[32px] px-2.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-[11px] font-semibold inline-flex items-center gap-1"
                      >
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )
      ) : (
        memberMode && (
          <div className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-9 h-9 rounded-xl bg-amber-500/15 text-amber-600 dark:text-yellow-400 flex items-center justify-center shrink-0">
                <Bell className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <p className="text-xs sm:text-sm font-semibold text-zinc-950 dark:text-white">
                  Salve alertas de queda de preço na sua conta
                </p>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  Membros logados monitoram rotas favoritas e conferem em 1 clique quando a tarifa atinge a meta desejada.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => onRequireAuth?.('login')}
              className="min-h-[38px] px-4 rounded-xl bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 text-xs font-semibold inline-flex items-center justify-center gap-1.5 hover:opacity-90 whitespace-nowrap shrink-0"
            >
              <Lock className="w-3.5 h-3.5" />
              <span>Entrar para criar alertas</span>
            </button>
          </div>
        )
      )}

      {/* Comparison Results & 30-day Fare Chart */}
      {result && (
        <>
          {result.stale && (
            <div
              role="status"
              aria-live="polite"
              className="rounded-xl border border-amber-300/70 dark:border-amber-500/30 bg-amber-50/80 dark:bg-amber-500/10 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900 dark:text-amber-200"
            >
              <div className="flex items-center gap-2 min-w-0">
                <Clock className="w-3.5 h-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                <span>
                  Mostrando tarifas atualizadas há{' '}
                  <strong className="font-semibold">
                    {formatCachedAgeMinutes(result.cachedAt || result.fetchedAt, clockNowMs)}
                  </strong>{' '}
                  — Google Voos limitou novas consultas temporariamente
                </span>
              </div>
              {cooldownRemainingSec > 0 && (
                <span className="font-mono-num text-[11px] text-amber-800/80 dark:text-amber-300/80 whitespace-nowrap">
                  Novas consultas em {formatCooldownCountdown(cooldownRemainingSec)}
                </span>
              )}
            </div>
          )}

          {!result.stale && result.isAlternativeProvider && (
            <div
              role="status"
              aria-live="polite"
              className="rounded-xl border border-sky-300/60 dark:border-sky-500/25 bg-sky-50/70 dark:bg-sky-500/10 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-sky-900 dark:text-sky-200"
            >
              <div className="flex items-center gap-2 min-w-0">
                <Globe className="w-3.5 h-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
                <span>
                  Tarifas em tempo real via fonte alternativa (
                  <strong className="font-semibold">
                    {result.providerName || 'Kiwi / Skypicker'}
                  </strong>
                  ) — Google Voos limitou consultas temporariamente
                </span>
              </div>
            </div>
          )}

          {/* Route Summary KPIs + WhatsApp Route Alert Creator */}
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
            <div className="xl:col-span-8 rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  {result.origin.city} ({result.origin.iata})
                  {result.connectionHub ? (
                    <>
                      {' '}
                      →{' '}
                      <span className="font-semibold text-amber-700 dark:text-yellow-400">
                        {result.connectionHub.city} ({result.connectionHub.iata})
                      </span>
                    </>
                  ) : null}{' '}
                  → {result.destination.city} ({result.destination.iata}) ·{' '}
                  {result.distanceKm.toLocaleString('pt-BR')} km · {result.offers.length} voos reais em{' '}
                  {uniqueAirlines.length} {uniqueAirlines.length === 1 ? 'opção' : 'opções'}
                </p>
                {result.lowestPrice > 0 ? (
                  <div className="mt-1.5 flex flex-wrap items-baseline gap-x-4 gap-y-1">
                    <span className="text-2xl font-bold font-mono-num text-amber-700 dark:text-yellow-400">
                      {formatBRL(result.lowestPrice)}
                    </span>
                    <span className="text-xs text-zinc-600 dark:text-zinc-300">
                      Menor preço total real c/ taxas via{' '}
                      <strong className="text-zinc-950 dark:text-white">
                        {result.bestAirlineName}
                      </strong>
                    </span>
                    {result.typicalPriceLow && result.typicalPriceHigh ? (
                      <span className="text-xs font-mono-num text-zinc-500 dark:text-zinc-400">
                        Faixa típica: {formatBRL(result.typicalPriceLow)} –{' '}
                        {formatBRL(result.typicalPriceHigh)}
                      </span>
                    ) : (
                      <span className="text-xs font-mono-num text-zinc-500 dark:text-zinc-400">
                        Média da rota: {formatBRL(result.avgPrice)}
                      </span>
                    )}
                  </div>
                ) : (
                  <div className="mt-1.5 space-y-1">
                    <p className="text-sm font-medium text-zinc-700 dark:text-zinc-300">
                      Nenhum voo publicado para estas datas exatas.
                    </p>
                    {result.providerWarning && (
                      <p className="text-xs text-zinc-500 dark:text-zinc-400">
                        {result.providerWarning}
                      </p>
                    )}
                  </div>
                )}
              </div>

              {result.offers.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {memberMode ? (
                    user ? (
                      <>
                        <div className="flex items-center gap-1.5">
                          <span className="text-xs text-zinc-500 dark:text-zinc-400">Meta até R$</span>
                          <input
                            type="number"
                            min={50}
                            value={alertTargetPrice}
                            onChange={(e) => setAlertTargetPrice(e.target.value)}
                            className="w-24 min-h-[38px] px-2.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs font-mono-num text-zinc-900 dark:text-white"
                          />
                        </div>
                        <button
                          type="button"
                          disabled={creatingAlert}
                          onClick={() => void handleSaveMemberFlightAlert()}
                          className="min-h-[38px] px-3.5 rounded-xl bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 text-xs font-semibold inline-flex items-center gap-1.5 hover:opacity-90 whitespace-nowrap"
                        >
                          <BellRing className="w-3.5 h-3.5" />
                          <span>{creatingAlert ? 'Salvando...' : 'Salvar Alerta na Conta'}</span>
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onRequireAuth?.('login')}
                        className="min-h-[38px] px-3.5 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-zinc-800 dark:text-zinc-100 text-xs font-semibold inline-flex items-center gap-1.5 hover:border-yellow-400 whitespace-nowrap"
                      >
                        <Lock className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
                        <span>Entrar para alertar preço</span>
                      </button>
                    )
                  ) : (
                    <>
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs text-zinc-500 dark:text-zinc-400">Alertar até R$</span>
                        <input
                          type="number"
                          min={100}
                          value={alertTargetPrice}
                          onChange={(e) => setAlertTargetPrice(e.target.value)}
                          className="w-24 min-h-[38px] px-2.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs font-mono-num text-zinc-900 dark:text-white"
                        />
                      </div>
                      <button
                        type="button"
                        disabled={creatingAlert}
                        onClick={() => void handleCreateRouteAlert()}
                        className="min-h-[38px] px-3.5 rounded-xl bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 text-xs font-semibold inline-flex items-center gap-1.5 hover:opacity-90 whitespace-nowrap"
                      >
                        <Bell className="w-3.5 h-3.5" />
                        <span>{creatingAlert ? 'Criando...' : 'Criar Alerta WhatsApp'}</span>
                      </button>
                      {user && (
                        <button
                          type="button"
                          disabled={creatingAlert}
                          onClick={() => void handleSaveMemberFlightAlert()}
                          title="Salvar alerta pessoal na sua conta"
                          className="min-h-[38px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-semibold text-zinc-700 dark:text-zinc-200 hover:border-yellow-400 inline-flex items-center gap-1.5 whitespace-nowrap"
                        >
                          <BellRing className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
                          <span>Salvar na conta</span>
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>

            <div className="xl:col-span-4 rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-4">
              <p className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400 mb-1">
                Tendência de preços da rota (últimos 30 dias)
              </p>
              <div className="h-24 w-full min-w-0">
                <ResponsiveContainer width="100%" height="100%" minWidth={1} minHeight={1}>
                  <AreaChart data={result.priceHistory} margin={{top: 4, right: 4, left: 0, bottom: 0}}>
                    <defs>
                      <linearGradient id="flightTrendFill" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#FACC15" stopOpacity={0.3} />
                        <stop offset="95%" stopColor="#FACC15" stopOpacity={0.02} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="rgba(161,161,170,0.12)" vertical={false} />
                    <XAxis dataKey="date" hide />
                    <YAxis hide domain={['auto', 'auto']} />
                    <Tooltip
                      content={({active, payload}) => {
                        if (!active || !payload || !payload[0]) return null;
                        const pt = payload[0].payload as {date: string; minPrice: number; avgPrice: number};
                        return (
                          <div className="rounded-lg bg-[#07070A] text-white px-2.5 py-1.5 border border-zinc-800 text-[11px]">
                            <p className="text-zinc-400">{pt.date}</p>
                            <p className="font-mono-num font-bold text-yellow-400">
                              Mín: {formatBRL(pt.minPrice)}
                            </p>
                          </div>
                        );
                      }}
                    />
                    <Area
                      type="monotone"
                      dataKey="minPrice"
                      stroke="#EAB308"
                      strokeWidth={2}
                      fill="url(#flightTrendFill)"
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </div>
          </div>

          {alertSavedMsg && (
            <div className="rounded-xl bg-amber-50 dark:bg-yellow-400/10 border border-amber-300 dark:border-yellow-400/40 px-4 py-3 text-xs font-medium text-amber-900 dark:text-yellow-300 flex items-center gap-2">
              <Sparkles className="w-4 h-4 shrink-0" />
              <span>{alertSavedMsg}</span>
            </div>
          )}

          {alertErrorMsg && (
            <div className="rounded-xl bg-red-50 dark:bg-red-500/10 border border-red-300 dark:border-red-500/40 px-4 py-3 text-xs font-medium text-red-800 dark:text-red-300 flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{alertErrorMsg}</span>
            </div>
          )}

          {result.groundingSources && result.groundingSources.length > 0 && (
            <section className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-4 sm:p-5 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-semibold text-zinc-950 dark:text-white flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-amber-600 dark:text-yellow-400" />
                  <span>Fontes Oficiais Pesquisadas (Sites de terceiros filtrados)</span>
                </p>
                {result.liveSearchSummary && (
                  <p className="text-xs text-zinc-500 dark:text-zinc-400">{result.liveSearchSummary}</p>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                {result.groundingSources.slice(0, 8).map((src) => (
                  <a
                    key={src.url}
                    href={src.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-h-[32px] px-3 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs text-zinc-700 dark:text-zinc-200 hover:border-yellow-400 inline-flex items-center gap-1.5 transition-colors"
                  >
                    <span>
                      {src.isOfficialAirline ? 'Site Oficial · ' : ''}
                      {src.domain}
                    </span>
                    <ExternalLink className="w-3 h-3 text-zinc-400" />
                  </a>
                ))}
              </div>
            </section>
          )}

          {/* Filter & Sort Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex items-center p-1 rounded-xl bg-zinc-200/80 dark:bg-[#13141A] border border-transparent dark:border-zinc-800">
                {(
                  [
                    {id: 'price', label: 'Menor Preço'},
                    {id: 'duration', label: 'Menor Duração'},
                    {id: 'stops', label: 'Menos Paradas'},
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setSortBy(opt.id)}
                    className={`min-h-[34px] px-3 text-xs font-medium rounded-lg transition-colors whitespace-nowrap ${
                      sortBy === opt.id
                        ? 'bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 font-semibold'
                        : 'text-zinc-600 dark:text-zinc-400'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              {hasSplitOffers && hasSingleTicketOffers && (
                <div className="inline-flex items-center p-1 rounded-xl bg-zinc-200/80 dark:bg-[#13141A] border border-transparent dark:border-zinc-800">
                  {(
                    [
                      {id: 'all', label: 'Todos'},
                      {id: 'single', label: 'Bilhete Único'},
                      {id: 'split', label: '2 Trechos via Hub'},
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setTicketModeFilter(opt.id)}
                      className={`min-h-[34px] px-3 text-xs font-medium rounded-lg transition-colors whitespace-nowrap ${
                        ticketModeFilter === opt.id
                          ? 'bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 font-semibold'
                          : 'text-zinc-600 dark:text-zinc-400'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}

              {!isNonInternationalOrigin && (
                <label className="min-h-[38px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#13141A] text-xs font-medium text-zinc-700 dark:text-zinc-300 inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={directOnly}
                    onChange={(e) => setDirectOnly(e.target.checked)}
                    className="rounded border-zinc-300 text-red-600 focus:ring-red-600"
                  />
                  <span>Somente voos diretos</span>
                </label>
              )}

              {uniqueAirlines.length > 1 && (
                <select
                  aria-label="Filtrar companhia aérea"
                  value={airlineFilter}
                  onChange={(e) => setAirlineFilter(e.target.value)}
                  className="min-h-[38px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#13141A] text-xs font-medium text-zinc-700 dark:text-zinc-200"
                >
                  <option value="all">Todas as companhias ({uniqueAirlines.length})</option>
                  {uniqueAirlines.map((al) => (
                    <option key={al.name} value={al.name}>
                      {al.name}
                    </option>
                  ))}
                </select>
              )}
            </div>

            <span className="text-xs text-zinc-500 dark:text-zinc-400 font-mono-num">
              Exibindo {displayedOffers.length} de {result.offers.length} voos reais
            </span>
          </div>

          {/* Airlines Comparison List */}
          <div className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-100 dark:divide-zinc-800 overflow-hidden">
            {displayedOffers.length === 0 ? (
              <div className="p-10 text-center space-y-3">
                <p className="text-sm font-medium text-zinc-700 dark:text-zinc-200">
                  {result.offers.length === 0
                    ? result.filteredOutByThirdPartyCount && result.filteredOutByThirdPartyCount > 0 && avoidThirdParty
                      ? `Existem ${result.filteredOutByThirdPartyCount} voos disponíveis para ${result.origin.iata} → ${result.destination.iata}, mas foram ocultados pelo filtro "Evitar sites de terceiros".`
                      : result.providerWarning ||
                        `Nenhum voo publicado encontrado para ${result.origin.iata} → ${result.destination.iata} nessas datas exatas.`
                    : `Existem ${result.offers.length} voos disponíveis para ${result.origin.iata} → ${result.destination.iata}, mas nenhum corresponde aos filtros atuais.`}
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {result.offers.length === 0 &&
                    result.filteredOutByThirdPartyCount &&
                    result.filteredOutByThirdPartyCount > 0 &&
                    avoidThirdParty && (
                      <button
                        type="button"
                        onClick={() => {
                          setAvoidThirdParty(false);
                          void runSearch({nextAvoidThirdParty: false});
                        }}
                        className="min-h-[38px] px-4 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                      >
                        <span>Desmarcar "Evitar sites de terceiros" e ver voos</span>
                      </button>
                    )}
                  {result.offers.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setDirectOnly(false);
                        setAirlineFilter('all');
                        setTicketModeFilter('all');
                      }}
                      className="min-h-[38px] px-4 rounded-xl bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 text-xs font-semibold inline-flex items-center gap-1.5"
                    >
                      <span>Limpar filtros ({result.offers.length} voos disponíveis)</span>
                    </button>
                  )}
                  {result.offers.length === 0 && result.googleFlightsAllUrl && (
                    <a
                      href={result.googleFlightsAllUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="min-h-[38px] px-4 rounded-xl bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 text-xs font-semibold inline-flex items-center gap-1.5"
                    >
                      <span>Ver datas próximas no Google Voos</span>
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                  )}
                </div>
              </div>
            ) : (
              displayedOffers.map((offer, idx) => {
                const isBest = idx === 0 && sortBy === 'price';
                const diffFromLowest = offer.roundTripTotal - result.lowestPrice;

                return (
                  <div
                    key={offer.id}
                    className={`p-5 sm:p-6 transition-colors ${
                      isBest
                        ? 'bg-amber-50/45 dark:bg-yellow-400/[0.05]'
                        : 'hover:bg-zinc-50 dark:hover:bg-zinc-900/40'
                    }`}
                  >
                    {/* Top Section: Outbound (+ Return leg for round-trip) & Total Fare */}
                    <div className="grid grid-cols-1 md:grid-cols-12 gap-x-6 gap-y-4 items-center">
                      <div className="md:col-span-9 space-y-3.5">
                        {/* Outbound Row (Ida) */}
                        <div className="grid grid-cols-1 md:grid-cols-9 gap-x-6 gap-y-3 items-center">
                          {/* Airline Identity */}
                          <div className="md:col-span-4 flex items-center gap-3.5 min-w-0">
                            <div
                              className="w-11 h-11 rounded-xl flex items-center justify-center font-mono-num text-xs font-bold text-white shrink-0"
                              style={{backgroundColor: offer.airlineAccent}}
                            >
                              {offer.airlineCode}
                            </div>
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                <p className="text-sm font-semibold text-zinc-950 dark:text-white leading-snug">
                                  {offer.airlineName}
                                </p>
                                {isBest && (
                                  <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-700 dark:text-yellow-400 shrink-0">
                                    <Check className="w-3.5 h-3.5" />
                                    <span>Mais barato</span>
                                  </span>
                                )}
                              </div>
                              <p className="text-xs text-zinc-500 dark:text-zinc-400 font-mono-num leading-relaxed">
                                {result.tripType === 'roundtrip' ? (
                                  <span className="font-semibold text-amber-700 dark:text-yellow-400 mr-1.5">
                                    IDA{result.departureDate ? ` · ${formatShortBrDate(result.departureDate)}` : ''}
                                  </span>
                                ) : null}
                                Voo {offer.flightNumber}
                                {offer.aircraft ? ` · ${offer.aircraft}` : ''} · {offer.cabinClass}
                              </p>
                            </div>
                          </div>

                          {/* Outbound Times & Duration */}
                          <div className="md:col-span-5 flex items-center gap-4">
                            <div className="shrink-0">
                              <p className="text-base font-bold font-mono-num text-zinc-950 dark:text-white leading-tight">
                                {offer.departureTime}
                              </p>
                              <p className="mt-0.5 text-[11px] font-mono-num text-zinc-500 dark:text-zinc-400">
                                {result.origin.iata}
                              </p>
                            </div>

                            <div className="flex-1 min-w-[110px] px-1 text-center">
                              <p className="text-[11px] text-zinc-500 dark:text-zinc-400 inline-flex items-center justify-center gap-1.5">
                                <Clock className="w-3 h-3 shrink-0" />
                                <span>{formatDuration(offer.durationMinutes)}</span>
                              </p>
                              <div className="my-1.5 h-px bg-zinc-200 dark:bg-zinc-700 relative">
                                <span
                                  className={`block w-2 h-2 rounded-full mx-auto -mt-[3.5px] ${
                                    offer.stops === 0 ? 'bg-yellow-400' : 'bg-red-500'
                                  }`}
                                />
                              </div>
                              <p
                                className={`text-[11px] font-medium leading-snug ${
                                  offer.stops === 0
                                    ? 'text-amber-700 dark:text-yellow-400'
                                    : 'text-zinc-500 dark:text-zinc-400'
                                }`}
                              >
                                {offer.stopLabel}
                              </p>
                            </div>

                            <div className="shrink-0 text-right">
                              <p className="text-base font-bold font-mono-num text-zinc-950 dark:text-white leading-tight">
                                {offer.arrivalTime}
                              </p>
                              <p className="mt-0.5 text-[11px] font-mono-num text-zinc-500 dark:text-zinc-400">
                                {result.destination.iata}
                              </p>
                            </div>
                          </div>
                        </div>

                        {/* Return Leg Row (Volta) — Round-Trip Searches */}
                        {result.tripType === 'roundtrip' && offer.returnLeg && (
                          <div className="pt-3.5 border-t border-zinc-100 dark:border-zinc-800/70 grid grid-cols-1 md:grid-cols-9 gap-x-6 gap-y-3 items-center">
                            <div className="md:col-span-4 flex items-center gap-3.5 min-w-0">
                              <div
                                className="w-11 h-11 rounded-xl flex items-center justify-center font-mono-num text-xs font-bold text-white shrink-0 opacity-90"
                                style={{backgroundColor: offer.returnLeg.airlineAccent}}
                              >
                                {offer.returnLeg.airlineCode}
                              </div>
                              <div className="min-w-0 space-y-0.5">
                                <p className="text-sm font-semibold text-zinc-950 dark:text-white leading-snug truncate">
                                  {offer.returnLeg.airlineName}
                                </p>
                                <p className="text-xs text-zinc-500 dark:text-zinc-400 font-mono-num leading-relaxed">
                                  <span className="font-semibold text-sky-700 dark:text-sky-400 mr-1.5">
                                    VOLTA{result.returnDate ? ` · ${formatShortBrDate(result.returnDate)}` : ''}
                                  </span>
                                  Voo {offer.returnLeg.flightNumber}
                                  {offer.returnLeg.aircraft ? ` · ${offer.returnLeg.aircraft}` : ''}
                                </p>
                              </div>
                            </div>

                            <div className="md:col-span-5 flex items-center gap-4">
                              <div className="shrink-0">
                                <p className="text-base font-bold font-mono-num text-zinc-950 dark:text-white leading-tight">
                                  {offer.returnLeg.departureTime}
                                </p>
                                <p className="mt-0.5 text-[11px] font-mono-num text-zinc-500 dark:text-zinc-400">
                                  {offer.returnLeg.originIata}
                                </p>
                              </div>

                              <div className="flex-1 min-w-[110px] px-1 text-center">
                                <p className="text-[11px] text-zinc-500 dark:text-zinc-400 inline-flex items-center justify-center gap-1.5">
                                  <Clock className="w-3 h-3 shrink-0" />
                                  <span>{formatDuration(offer.returnLeg.durationMinutes)}</span>
                                </p>
                                <div className="my-1.5 h-px bg-zinc-200 dark:bg-zinc-700 relative">
                                  <span
                                    className={`block w-2 h-2 rounded-full mx-auto -mt-[3.5px] ${
                                      offer.returnLeg.stops === 0 ? 'bg-yellow-400' : 'bg-red-500'
                                    }`}
                                  />
                                </div>
                                <p
                                  className={`text-[11px] font-medium leading-snug ${
                                    offer.returnLeg.stops === 0
                                      ? 'text-amber-700 dark:text-yellow-400'
                                      : 'text-zinc-500 dark:text-zinc-400'
                                  }`}
                                >
                                  {offer.returnLeg.stopLabel}
                                </p>
                              </div>

                              <div className="shrink-0 text-right">
                                <p className="text-base font-bold font-mono-num text-zinc-950 dark:text-white leading-tight">
                                  {offer.returnLeg.arrivalTime}
                                </p>
                                <p className="mt-0.5 text-[11px] font-mono-num text-zinc-500 dark:text-zinc-400">
                                  {offer.returnLeg.destinationIata}
                                </p>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>

                      {/* Total Fare Price */}
                      <div className="md:col-span-3 md:text-right space-y-1">
                        <p className="text-xl font-bold font-mono-num text-amber-700 dark:text-yellow-400 leading-tight">
                          {formatBRL(offer.roundTripTotal)}
                        </p>
                        <p className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-relaxed">
                          Total real c/ taxas ·{' '}
                          {result.tripType === 'roundtrip'
                            ? 'Ida e volta'
                            : result.tripType === 'returnonly'
                              ? 'Só volta'
                              : 'Só ida'}{' '}
                          ({result.passengers} {result.passengers === 1 ? 'adulto' : 'adultos'})
                          {diffFromLowest > 0 ? ` · +${formatBRL(diffFromLowest)}` : ''}
                        </p>
                        {(offer.priceUpdatedAt || result.cachedAt || result.fetchedAt) && (
                          <p className="text-[10px] font-mono-num text-zinc-500 dark:text-zinc-400">
                            Atualizado em{' '}
                            {formatFareUpdatedAt(offer.priceUpdatedAt || result.cachedAt || result.fetchedAt)}
                          </p>
                        )}
                        <p className="text-[10px] text-zinc-400 dark:text-zinc-500 leading-snug">
                          {result.tripType === 'roundtrip' && offer.returnLeg
                            ? offer.isMultiAirline
                              ? 'Combinação em 2 companhias. Abra no Google Voos para ver os 2 voos selecionados.'
                              : `Selecione ida ${offer.flightNumber} + volta ${offer.returnLeg.flightNumber} no site da cia para obter esta tarifa.`
                            : 'Tarifa dinâmica ao vivo c/ taxas inclusas. No site da cia, confirme ida e volta na classe econômica básica.'}
                        </p>
                      </div>
                    </div>

                    {/* 2-Leg Breakdown (Non-international -> International Hub -> Final Destination) */}
                    {offer.isSplitConnection && offer.legs && (
                      <div className="mt-4 rounded-xl border border-amber-400/35 bg-amber-50/40 dark:bg-[#0B0C10] p-3.5 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                          <span className="font-semibold text-amber-800 dark:text-yellow-400">
                            Rota combinada em 2 trechos via {offer.connectionHubCity || offer.connectionHubIata} ({offer.connectionHubIata})
                          </span>
                          <span className="text-zinc-500 dark:text-zinc-400">
                            Recomenda-se folga mínima de 3h na conexão internacional
                          </span>
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                          {offer.legs.map((leg, legIdx) => {
                            const legUrl = !avoidThirdParty && leg.affiliatePartnerUrl
                              ? leg.affiliatePartnerUrl
                              : leg.hasDirectAirlineDeepLink
                                ? leg.officialUrl
                                : leg.rawUrl;
                            return (
                              <div
                                key={`${offer.id}-leg-${legIdx}`}
                                className="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#13141A] p-3 flex items-center justify-between gap-3"
                              >
                                <div className="min-w-0 space-y-0.5">
                                  <p className="text-[11px] font-bold text-zinc-950 dark:text-white flex items-center gap-1.5">
                                    <span className="px-1.5 py-0.5 rounded bg-zinc-900 dark:bg-zinc-800 text-white font-mono-num text-[10px]">
                                      Trecho {legIdx + 1}
                                    </span>
                                    <span className="font-mono-num">
                                      {leg.originIata} → {leg.destinationIata}
                                    </span>
                                  </p>
                                  <p className="text-xs text-zinc-700 dark:text-zinc-300 truncate">
                                    {leg.airlineName} · {leg.flightNumber}
                                  </p>
                                  <p className="text-[11px] font-mono-num text-zinc-500 dark:text-zinc-400">
                                    {leg.departureTime} → {leg.arrivalTime} · {formatDuration(leg.durationMinutes)} · {leg.stopLabel}
                                  </p>
                                </div>
                                <div className="text-right shrink-0 space-y-1">
                                  <p className="text-sm font-bold font-mono-num text-amber-700 dark:text-yellow-400">
                                    {formatBRL(leg.priceBrl)}
                                  </p>
                                  <a
                                    href={legUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="min-h-[30px] px-2.5 rounded-lg bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 text-[11px] font-semibold inline-flex items-center gap-1 hover:opacity-90 whitespace-nowrap"
                                  >
                                    <span>Trecho {legIdx + 1}</span>
                                    <ExternalLink className="w-3 h-3" />
                                  </a>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* Bottom Bar: Baggage / Miles / Official Source + Action Buttons */}
                    <div className="mt-4 pt-3.5 border-t border-zinc-100 dark:border-zinc-800/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-zinc-500 dark:text-zinc-400">
                        <span className="inline-flex items-center gap-1.5 text-zinc-700 dark:text-zinc-300">
                          <Luggage className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                          <span>{offer.baggageIncluded}</span>
                        </span>
                        <span className="hidden sm:inline text-zinc-300 dark:text-zinc-700" aria-hidden="true">
                          ·
                        </span>
                        <span className="font-mono-num text-[11px]">
                          Ou aprox. {offer.milesEstimate.toLocaleString('pt-BR')} milhas
                        </span>
                        <span className="hidden sm:inline text-zinc-300 dark:text-zinc-700" aria-hidden="true">
                          ·
                        </span>
                        <span
                          className={
                            offer.isLiveVerified
                              ? 'text-[11px] font-semibold text-amber-700 dark:text-yellow-400'
                              : 'text-[11px]'
                          }
                        >
                          {offer.sourceLabel}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-2.5">
                        {memberMode &&
                          (() => {
                            const effectiveDate =
                              result.tripType === 'returnonly'
                                ? result.returnDate || returnDate
                                : result.departureDate;
                            const flightDealKey = `flight_${result.origin.iata}_${result.destination.iata}_${offer.flightNumber}_${effectiveDate}_${result.tripType}`;
                            const saved = isDealSaved(flightDealKey);
                            const tripSuffix =
                              result.tripType === 'returnonly'
                                ? ' · Só volta'
                                : result.tripType === 'oneway'
                                  ? ' · Só ida'
                                  : '';
                            return (
                              <button
                                type="button"
                                onClick={() => {
                                  if (!user) {
                                    onRequireAuth?.('login');
                                    return;
                                  }
                                  void toggleSaveDeal({
                                    rawId: flightDealKey,
                                    dealType: 'flight',
                                    title: `Voo ${result.origin.city} (${result.origin.iata}) → ${result.destination.city} (${result.destination.iata}) · ${offer.stopLabel}${tripSuffix}`,
                                    storeOrAirline: offer.airlineName,
                                    price: offer.roundTripTotal,
                                    affiliateUrl: getBestDirectBookingUrl(offer),
                                  });
                                }}
                                className={`min-h-[38px] px-3.5 rounded-xl border text-xs font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap ${
                                  saved
                                    ? 'bg-yellow-400 text-zinc-950 border-transparent'
                                    : 'border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                                }`}
                              >
                                {saved ? (
                                  <BookmarkCheck className="w-3.5 h-3.5" />
                                ) : (
                                  <Bookmark className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
                                )}
                                <span>{saved ? 'Salvo' : 'Salvar'}</span>
                              </button>
                            );
                          })()}

                        <button
                          type="button"
                          onClick={() => setShareOffer(offer)}
                          title="Abrir card pronto de compartilhamento para WhatsApp"
                          className="min-h-[38px] px-3.5 rounded-xl border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 text-xs font-semibold text-emerald-700 dark:text-emerald-300 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                        >
                          <MessageCircle className="w-3.5 h-3.5" />
                          <span>WhatsApp</span>
                        </button>

                        {offer.isSplitConnection && offer.legs ? (
                          <>
                            <a
                              href={
                                avoidThirdParty
                                  ? offer.legs[0].hasDirectAirlineDeepLink
                                    ? offer.legs[0].officialUrl
                                    : offer.legs[0].rawUrl
                                  : offer.legs[0].affiliatePartnerUrl || offer.legs[0].rawUrl
                              }
                              target="_blank"
                              rel="noopener noreferrer"
                              className="min-h-[38px] px-3.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                            >
                              <span>
                                1º {offer.legs[0].originIata}→{offer.legs[0].destinationIata}
                              </span>
                              <ExternalLink className="w-3 h-3" />
                            </a>
                            <a
                              href={
                                avoidThirdParty
                                  ? offer.legs[1].hasDirectAirlineDeepLink
                                    ? offer.legs[1].officialUrl
                                    : offer.legs[1].rawUrl
                                  : offer.legs[1].affiliatePartnerUrl || offer.legs[1].rawUrl
                              }
                              target="_blank"
                              rel="noopener noreferrer"
                              className={`min-h-[38px] px-4 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap ${
                                isBest
                                  ? 'bg-red-600 hover:bg-red-700 text-white'
                                  : 'bg-zinc-950 dark:bg-zinc-800 hover:opacity-90 text-white'
                              }`}
                            >
                              <span>
                                2º {offer.legs[1].originIata}→{offer.legs[1].destinationIata}
                              </span>
                              <ExternalLink className="w-3.5 h-3.5" />
                            </a>
                          </>
                        ) : offer.hasDirectAirlineDeepLink ? (
                          <>
                            <a
                              href={offer.rawUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={`Ver esta tarifa exata da ${offer.airlineName} no Google Voos com rota e datas preenchidas`}
                              className="min-h-[38px] px-3.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                            >
                              <span>Ver tarifa no Google Voos</span>
                              <ExternalLink className="w-3 h-3" />
                            </a>
                            <a
                              href={avoidThirdParty ? offer.officialUrl : offer.affiliatePartnerUrl || offer.officialUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={`Abrir busca com datas preenchidas no site oficial da ${offer.airlineName}`}
                              className={`min-h-[38px] px-4 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap ${
                                isBest
                                  ? 'bg-red-600 hover:bg-red-700 text-white'
                                  : 'bg-zinc-950 dark:bg-zinc-800 hover:opacity-90 text-white'
                              }`}
                            >
                              <span>
                                {avoidThirdParty
                                  ? `Buscar na ${offer.airlineCode}`
                                  : 'Ver Pacote'}
                              </span>
                              <ExternalLink className="w-3.5 h-3.5" />
                            </a>
                          </>
                        ) : (
                          <>
                            {!offer.isMultiAirline && (
                              <a
                                href={offer.officialUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                title={`Portal oficial da ${offer.airlineName} (esta cia exige preenchimento manual no site)`}
                                className="min-h-[38px] px-3.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                              >
                                <span>Portal {offer.airlineCode}</span>
                                <ExternalLink className="w-3 h-3" />
                              </a>
                            )}
                            <a
                              href={avoidThirdParty ? offer.rawUrl : offer.affiliatePartnerUrl || offer.rawUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={`Abrir esta combinação exata (${offer.airlineName}) no Google Voos com rota, datas e voos selecionados`}
                              className={`min-h-[38px] px-4 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap ${
                                isBest
                                  ? 'bg-red-600 hover:bg-red-700 text-white'
                                  : 'bg-zinc-950 dark:bg-zinc-800 hover:opacity-90 text-white'
                              }`}
                            >
                              <span>
                                {avoidThirdParty
                                  ? offer.isMultiAirline
                                    ? 'Ver tarifa no Google Voos'
                                    : `Ver Opções (${offer.airlineCode})`
                                  : 'Ver Pacote'}
                              </span>
                              <ExternalLink className="w-3.5 h-3.5" />
                            </a>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </>
      )}

      {shareOffer && result && (
        <ShareFlightModal
          result={result}
          offer={shareOffer}
          bookingUrl={getBestDirectBookingUrl(shareOffer)}
          botConfig={botConfig}
          onClose={() => setShareOffer(null)}
        />
      )}
    </div>
  );
};
