import type {Express} from 'express';
import fs from 'fs';
import path from 'path';
import {resolveSafeDataDir} from './dataDir.ts';
import {
  ALL_AIRPORTS,
  BRAZILIAN_AIRPORTS,
  BRAZILIAN_INTERNATIONAL_AIRPORTS,
  INTERNATIONAL_DESTINATIONS,
} from '../src/data/airports.ts';
import type {
  Airport,
  AlertNotification,
  AppStateSnapshot,
  FlightCalendarDayPrice,
  FlightComparisonResult,
  FlightFareOffer,
  FlightGroundingSource,
  FlightLegDetail,
  FlightMonthlyCalendarResult,
  FlightPriceHistoryPoint,
  FlightReturnLeg,
  StoreConfig,
  TravelScope,
  TripType,
} from '../src/types.ts';
import {DEFAULT_WHATSAPP_TEMPLATE, formatWhatsAppPromoMessage} from '../src/utils/affiliate.ts';
import {
  buildNormalizedCacheKey,
  getGeminiClient,
  isGeminiAuthKeyError,
  markGeminiKeyRejected,
  runGroundedJsonSearch,
} from './geminiClient.ts';
import {getJsonCacheFromRedis, setJsonCacheInRedis} from './redisConfigStore.ts';
import {extractBalancedJson} from './textJsonUtils.ts';

const MAX_FLIGHT_OFFERS_RESPONSE = 20;
const MAX_FLIGHT_HISTORY_POINTS = 15;
const FLIGHT_COMPARE_RESPONSE_TTL_MS = 15 * 60 * 1000;
const FLIGHT_COMPARE_REDIS_TTL_SEC = 900;
const FLIGHT_CALENDAR_REDIS_TTL_SEC = 1800;
const flightCompareResponseCache = new Map<
  string,
  {expiresAt: number; data: FlightComparisonResult}
>();

interface AirlineMeta {
  code: string;
  name: string;
  accent: string;
  domain: string;
  officialUrl: string;
  multiplier: number;
  baggage: string;
  hub?: string;
  regions?: string[];
}

const NATIONAL_AIRLINES: AirlineMeta[] = [
  {code: 'LA', name: 'LATAM Airlines Brasil', accent: '#E11D48', domain: 'latamairlines.com', officialUrl: 'https://www.latamairlines.com/br/pt', multiplier: 1.0, baggage: '10kg mão + item pessoal'},
  {code: 'G3', name: 'GOL Linhas Aéreas', accent: '#EA580C', domain: 'voegol.com.br', officialUrl: 'https://www.voegol.com.br/br/voos', multiplier: 0.96, baggage: '10kg mão + item pessoal'},
  {code: 'AD', name: 'Azul Linhas Aéreas', accent: '#2563EB', domain: 'voeazul.com.br', officialUrl: 'https://www.voeazul.com.br/br/pt/home', multiplier: 1.04, baggage: '10kg mão + item pessoal'},
  {code: '2Z', name: 'Voepass Regional', accent: '#CA8A04', domain: 'voepass.com.br', officialUrl: 'https://www.voepass.com.br', multiplier: 0.91, baggage: '10kg mão'},
];

const INTERNATIONAL_AIRLINES: AirlineMeta[] = [
  {code: 'LA', name: 'LATAM Airlines', accent: '#E11D48', domain: 'latamairlines.com', officialUrl: 'https://www.latamairlines.com/br/pt', multiplier: 1.0, baggage: '10kg mão + 23kg despachada', hub: 'GRU', regions: ['América do Sul', 'América do Norte', 'Caribe & América Central', 'Europa', 'África']},
  {code: 'AD', name: 'Azul Internacional', accent: '#2563EB', domain: 'voeazul.com.br', officialUrl: 'https://www.voeazul.com.br/br/pt/home', multiplier: 1.02, baggage: '10kg mão + 23kg despachada', hub: 'VCP', regions: ['América do Sul', 'América do Norte', 'Europa']},
  {code: 'G3', name: 'GOL Linhas Aéreas', accent: '#EA580C', domain: 'voegol.com.br', officialUrl: 'https://www.voegol.com.br/br/voos', multiplier: 0.92, baggage: '10kg mão', hub: 'GRU', regions: ['América do Sul', 'América do Norte', 'Caribe & América Central']},
  {code: 'CM', name: 'Copa Airlines', accent: '#1D4ED8', domain: 'copaair.com', officialUrl: 'https://www.copaair.com/pt-br', multiplier: 0.95, baggage: '10kg mão + 23kg despachada', hub: 'PTY', regions: ['América do Sul', 'América do Norte', 'Caribe & América Central']},
  {code: 'AA', name: 'American Airlines', accent: '#0284C7', domain: 'aa.com', officialUrl: 'https://www.aa.com.br/homePage.do?locale=pt_BR', multiplier: 1.08, baggage: '10kg mão + 23kg despachada', hub: 'MIA', regions: ['América do Norte', 'Caribe & América Central']},
  {code: 'UA', name: 'United Airlines', accent: '#2563EB', domain: 'united.com', officialUrl: 'https://www.united.com/pt/br/', multiplier: 1.11, baggage: '10kg mão + 23kg despachada', hub: 'IAH', regions: ['América do Norte', 'Oriente Médio & Ásia']},
  {code: 'DL', name: 'Delta Air Lines', accent: '#DC2626', domain: 'delta.com', officialUrl: 'https://pt.delta.com/br/pt', multiplier: 1.09, baggage: '10kg mão + 23kg despachada', hub: 'ATL', regions: ['América do Norte', 'Caribe & América Central']},
  {code: 'AC', name: 'Air Canada', accent: '#DC2626', domain: 'aircanada.com', officialUrl: 'https://www.aircanada.com/br/pt/aco/home.html', multiplier: 1.06, baggage: '10kg mão + 23kg despachada', hub: 'YYZ', regions: ['América do Norte', 'Oriente Médio & Ásia']},
  {code: 'AM', name: 'Aeroméxico', accent: '#1E40AF', domain: 'aeromexico.com', officialUrl: 'https://www.aeromexico.com/pt-br', multiplier: 0.99, baggage: '10kg mão + 23kg despachada', hub: 'MEX', regions: ['América do Norte', 'Caribe & América Central']},
  {code: 'AR', name: 'Aerolíneas Argentinas', accent: '#0EA5E9', domain: 'aerolineas.com.ar', officialUrl: 'https://www.aerolineas.com.ar/pt-br', multiplier: 0.94, baggage: '10kg mão + 15kg despachada', hub: 'AEP', regions: ['América do Sul']},
  {code: 'H2', name: 'Sky Airline', accent: '#7C3AED', domain: 'skyairline.com', officialUrl: 'https://www.skyairline.com/brasil', multiplier: 0.84, baggage: 'Item pessoal + 10kg', hub: 'SCL', regions: ['América do Sul']},
  {code: 'JA', name: 'JetSMART', accent: '#BE123C', domain: 'jetsmart.com', officialUrl: 'https://jetsmart.com/br/pt/', multiplier: 0.81, baggage: 'Item pessoal', hub: 'SCL', regions: ['América do Sul']},
  {code: 'AV', name: 'Avianca', accent: '#DC2626', domain: 'avianca.com', officialUrl: 'https://www.avianca.com/br/pt/', multiplier: 0.93, baggage: '10kg mão', hub: 'BOG', regions: ['América do Sul', 'América do Norte', 'Caribe & América Central', 'Europa']},
  {code: 'TP', name: 'TAP Air Portugal', accent: '#16A34A', domain: 'flytap.com', officialUrl: 'https://www.flytap.com/pt-br/', multiplier: 1.01, baggage: '10kg mão + 23kg despachada', hub: 'LIS', regions: ['Europa', 'África']},
  {code: 'IB', name: 'Iberia', accent: '#DC2626', domain: 'iberia.com', officialUrl: 'https://www.iberia.com/br/', multiplier: 1.04, baggage: '10kg mão + 23kg despachada', hub: 'MAD', regions: ['Europa']},
  {code: 'UX', name: 'Air Europa', accent: '#0284C7', domain: 'aireuropa.com', officialUrl: 'https://www.aireuropa.com/br/pt/home', multiplier: 0.94, baggage: '10kg mão + 23kg despachada', hub: 'MAD', regions: ['Europa']},
  {code: 'AF', name: 'Air France', accent: '#1D4ED8', domain: 'airfrance.com.br', officialUrl: 'https://www.airfrance.com.br/', multiplier: 1.12, baggage: '10kg mão + 23kg despachada', hub: 'CDG', regions: ['Europa', 'Oriente Médio & Ásia', 'África']},
  {code: 'KL', name: 'KLM Royal Dutch', accent: '#0284C7', domain: 'klm.com.br', officialUrl: 'https://www.klm.com.br/', multiplier: 1.1, baggage: '10kg mão + 23kg despachada', hub: 'AMS', regions: ['Europa', 'Oriente Médio & Ásia']},
  {code: 'BA', name: 'British Airways', accent: '#1E3A8A', domain: 'britishairways.com', officialUrl: 'https://www.britishairways.com/travel/home/public/pt_br/', multiplier: 1.15, baggage: '10kg mão + 23kg despachada', hub: 'LHR', regions: ['Europa', 'Oriente Médio & Ásia']},
  {code: 'LH', name: 'Lufthansa', accent: '#CA8A04', domain: 'lufthansa.com', officialUrl: 'https://www.lufthansa.com/br/pt/homepage', multiplier: 1.14, baggage: '10kg mão + 23kg despachada', hub: 'FRA', regions: ['Europa', 'Oriente Médio & Ásia']},
  {code: 'LX', name: 'SWISS International', accent: '#DC2626', domain: 'swiss.com', officialUrl: 'https://www.swiss.com/br/pt/homepage', multiplier: 1.16, baggage: '10kg mão + 23kg despachada', hub: 'ZRH', regions: ['Europa']},
  {code: 'AZ', name: 'ITA Airways', accent: '#0369A1', domain: 'ita-airways.com', officialUrl: 'https://www.ita-airways.com/pt_br', multiplier: 1.03, baggage: '10kg mão + 23kg despachada', hub: 'FCO', regions: ['Europa']},
  {code: 'TK', name: 'Turkish Airlines', accent: '#DC2626', domain: 'turkishairlines.com', officialUrl: 'https://www.turkishairlines.com/pt-br/', multiplier: 1.07, baggage: '10kg mão + 2x23kg despachadas', hub: 'IST', regions: ['Europa', 'Oriente Médio & Ásia', 'África']},
  {code: 'EK', name: 'Emirates', accent: '#B91C1C', domain: 'emirates.com', officialUrl: 'https://www.emirates.com/br/portuguese/', multiplier: 1.24, baggage: '7kg mão + 2x23kg despachadas', hub: 'DXB', regions: ['Oriente Médio & Ásia', 'África']},
  {code: 'QR', name: 'Qatar Airways', accent: '#7F1D1D', domain: 'qatarairways.com', officialUrl: 'https://www.qatarairways.com/pt-br/homepage.html', multiplier: 1.21, baggage: '7kg mão + 2x23kg despachadas', hub: 'DOH', regions: ['Oriente Médio & Ásia', 'África']},
  {code: 'ET', name: 'Ethiopian Airlines', accent: '#15803D', domain: 'ethiopianairlines.com', officialUrl: 'https://www.ethiopianairlines.com/br', multiplier: 0.96, baggage: '7kg mão + 2x23kg despachadas', hub: 'ADD', regions: ['África', 'Oriente Médio & Ásia']},
];

const ALL_OFFICIAL_AIRLINE_DOMAINS = Array.from(
  new Set([...NATIONAL_AIRLINES, ...INTERNATIONAL_AIRLINES].map((a) => a.domain)),
);

const THIRD_PARTY_OTA_DOMAINS = [
  'decolar.com', 'kayak.com', 'skyscanner.com', 'maxmilhas.com', '123milhas.com',
  'expedia.', 'booking.com', 'kiwi.com', 'edreams.', 'viajanet.', 'submarinoviagens',
  'hurb.', 'almundo.', 'trip.com', 'gotogate', 'mytrip', 'momondo', 'mundi.com',
  'voopter', 'melhoresdestinos',
];

const AIRLINE_BY_CODE = new Map<string, AirlineMeta>(
  [...INTERNATIONAL_AIRLINES, ...NATIONAL_AIRLINES].map((a) => [a.code.toUpperCase(), a]),
);

const FALLBACK_COLORS = ['#2563EB', '#E11D48', '#EA580C', '#0284C7', '#16A34A', '#7C3AED', '#CA8A04'];

const isThirdPartyOtaUrl = (url: string): boolean => {
  const lower = url.toLowerCase();
  return THIRD_PARTY_OTA_DOMAINS.some((ota) => lower.includes(ota));
};

const isOfficialAirlineUrl = (url: string): boolean => {
  const lower = url.toLowerCase();
  return ALL_OFFICIAL_AIRLINE_DOMAINS.some((dom) => lower.includes(dom));
};

function calcHaversineKm(a: Airport, b: Airport): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return Math.max(120, Math.round(2 * 6371 * Math.asin(Math.sqrt(h))));
}

function hashSeed(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

interface ParsedFlightSegmentRef {
  originIata: string;
  departureDate: string;
  destIata: string;
  carrierCode: string;
  flightNumber: string;
}

interface ParsedLiveReturnLeg {
  originIata: string;
  destinationIata: string;
  carrierCode: string;
  airlineNames: string[];
  isMultiAirline: boolean;
  flightNumber: string;
  aircraft?: string;
  departureTime: string;
  arrivalTime: string;
  durationMinutes: number;
  stops: number;
  stopAirports: string[];
  segments?: ParsedFlightSegmentRef[];
}

interface ParsedLiveFlight {
  carrierCode: string;
  airlineNames: string[];
  isMultiAirline: boolean;
  flightNumber: string;
  aircraft?: string;
  departureTime: string;
  arrivalTime: string;
  durationMinutes: number;
  stops: number;
  stopAirports: string[];
  priceBrl: number;
  kiwiDeepLink?: string;
  segments?: ParsedFlightSegmentRef[];
  departureToken?: string;
  returnLeg?: ParsedLiveReturnLeg;
}

type FlightProviderSource = 'google_html' | 'google_rpc' | 'google_proxy' | 'kiwi_fallback';

interface LiveFlightsCachePayload {
  flights: ParsedLiveFlight[];
  historyPoints: Array<{timestampMs: number; priceBrl: number}>;
  typicalPriceLow?: number;
  typicalPriceHigh?: number;
  fetchedAt: string;
  providerSource?: FlightProviderSource;
  isAlternativeProvider?: boolean;
  stale?: boolean;
  cachedAt?: string;
  staleReason?: string;
  cooldownUntil?: string;
  cooldownRemainingSec?: number;
}

interface FlightCacheEntry {
  cachedAt: string;
  cachedAtMs: number;
  expiresAt: number;
  data: LiveFlightsCachePayload;
}

class FlightProviderError extends Error {
  httpStatus: number;
  code: string;
  provider: string;
  detail?: string;
  isAvailabilityNotice: boolean;
  cooldownUntil?: string;
  retryAfterSec?: number;

  constructor(opts: {
    message: string;
    httpStatus?: number;
    code?: string;
    provider?: string;
    detail?: string;
    isAvailabilityNotice?: boolean;
    cooldownUntil?: string;
    retryAfterSec?: number;
  }) {
    super(opts.message);
    this.name = 'FlightProviderError';
    this.httpStatus = opts.httpStatus ?? 502;
    this.code = opts.code ?? 'FLIGHT_PROVIDER_ERROR';
    this.provider = opts.provider ?? 'Google Voos (SSR)';
    this.detail = opts.detail;
    this.isAvailabilityNotice = opts.isAvailabilityNotice ?? false;
    this.cooldownUntil = opts.cooldownUntil;
    this.retryAfterSec = opts.retryAfterSec;
  }
}

const flightLiveCache = new Map<string, FlightCacheEntry>();
const FLIGHT_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes fresh TTL to prevent stale fare divergence
const FLIGHT_CACHE_STALE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // Keep up to 7 days for stale-if-error fallback
const FLIGHT_CACHE_MAX_ENTRIES = 300;
const FLIGHT_CACHE_DISK_PATH = path.resolve(
  resolveSafeDataDir(),
  'flights-live-cache.json',
);

// Circuit breaker / anti-block cooldown for direct Google Flights HTML hits from Render IP (30s)
const GOOGLE_FLIGHTS_COOLDOWN_BASE_MS = 30 * 1000;
const GOOGLE_FLIGHTS_COOLDOWN_MAX_MS = 30 * 1000;
let googleFlightsCooldownUntilMs = 0;
let googleFlightsCooldownReason: string | null = null;
let googleFlightsConsecutiveBlocks = 0;
let flightCachePersistTimer: ReturnType<typeof setTimeout> | null = null;

function loadFlightCacheFromDisk(): void {
  try {
    if (!fs.existsSync(FLIGHT_CACHE_DISK_PATH)) return;
    const raw = fs.readFileSync(FLIGHT_CACHE_DISK_PATH, 'utf8');
    const parsed = JSON.parse(raw) as {
      entries?: Array<[string, FlightCacheEntry]>;
    };
    if (!Array.isArray(parsed?.entries)) return;
    const nowTs = Date.now();
    let loaded = 0;
    for (const [key, entry] of parsed.entries) {
      if (
        typeof key !== 'string' ||
        !entry ||
        !entry.data ||
        !Array.isArray(entry.data.flights) ||
        entry.data.flights.length === 0
      ) {
        continue;
      }
      const cachedAtMs =
        typeof entry.cachedAtMs === 'number' && Number.isFinite(entry.cachedAtMs)
          ? entry.cachedAtMs
          : Date.parse(entry.cachedAt || entry.data.fetchedAt || '') || nowTs;
      if (nowTs - cachedAtMs > FLIGHT_CACHE_STALE_MAX_AGE_MS) continue;
      flightLiveCache.set(key, {
        cachedAt: entry.cachedAt || entry.data.fetchedAt || new Date(cachedAtMs).toISOString(),
        cachedAtMs,
        expiresAt:
          typeof entry.expiresAt === 'number' && Number.isFinite(entry.expiresAt)
            ? entry.expiresAt
            : cachedAtMs + FLIGHT_CACHE_TTL_MS,
        data: {
          flights: entry.data.flights,
          historyPoints: Array.isArray(entry.data.historyPoints) ? entry.data.historyPoints : [],
          typicalPriceLow: entry.data.typicalPriceLow,
          typicalPriceHigh: entry.data.typicalPriceHigh,
          fetchedAt: entry.data.fetchedAt || new Date(cachedAtMs).toISOString(),
          providerSource: entry.data.providerSource || 'google_html',
          isAlternativeProvider: Boolean(entry.data.isAlternativeProvider),
        },
      });
      loaded += 1;
      if (flightLiveCache.size >= FLIGHT_CACHE_MAX_ENTRIES) break;
    }
    if (loaded > 0) {
      console.log(`[Flights Cache] Loaded ${loaded} cached routes from disk.`);
    }
  } catch (err) {
    console.warn(
      `[Flights Cache] Could not load disk cache (${err instanceof Error ? err.message : String(err)})`,
    );
  }
}

function scheduleFlightCachePersist(): void {
  if (flightCachePersistTimer) return;
  flightCachePersistTimer = setTimeout(() => {
    flightCachePersistTimer = null;
    try {
      fs.mkdirSync(path.dirname(FLIGHT_CACHE_DISK_PATH), {recursive: true});
      const serialized = JSON.stringify({
        updatedAt: new Date().toISOString(),
        entries: Array.from(flightLiveCache.entries()),
      });
      const tmpPath = `${FLIGHT_CACHE_DISK_PATH}.tmp`;
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      fs.renameSync(tmpPath, FLIGHT_CACHE_DISK_PATH);
    } catch (err) {
      console.warn(
        `[Flights Cache] Disk persist warning: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }, 500);
}

loadFlightCacheFromDisk();

function getGoogleFlightsCooldownInfo(nowMs = Date.now()): {
  active: boolean;
  remainingSec: number;
  untilIso?: string;
  reason?: string;
} {
  if (googleFlightsCooldownUntilMs <= nowMs) {
    return {active: false, remainingSec: 0};
  }
  return {
    active: true,
    remainingSec: Math.max(1, Math.ceil((googleFlightsCooldownUntilMs - nowMs) / 1000)),
    untilIso: new Date(googleFlightsCooldownUntilMs).toISOString(),
    reason: googleFlightsCooldownReason || 'GOOGLE_BOT_CHALLENGE',
  };
}

function tripGoogleFlightsCooldown(reason: string): {
  cooldownUntilIso: string;
  remainingSec: number;
  durationMs: number;
} {
  googleFlightsConsecutiveBlocks += 1;
  const durationMs =
    googleFlightsConsecutiveBlocks >= 2
      ? GOOGLE_FLIGHTS_COOLDOWN_MAX_MS
      : GOOGLE_FLIGHTS_COOLDOWN_BASE_MS;
  const untilMs = Math.max(googleFlightsCooldownUntilMs, Date.now() + durationMs);
  googleFlightsCooldownUntilMs = untilMs;
  googleFlightsCooldownReason = reason;
  const remainingSec = Math.max(1, Math.ceil((untilMs - Date.now()) / 1000));
  console.warn(
    `[Flights Cooldown] Circuit breaker ARMED for ${Math.round(durationMs / 1000)}s (reason=${reason}, streak=${googleFlightsConsecutiveBlocks}, until=${new Date(untilMs).toISOString()})`,
  );
  return {
    cooldownUntilIso: new Date(untilMs).toISOString(),
    remainingSec,
    durationMs,
  };
}

function resetGoogleFlightsCooldown(): void {
  if (googleFlightsConsecutiveBlocks > 0 || googleFlightsCooldownUntilMs > 0) {
    googleFlightsConsecutiveBlocks = 0;
    googleFlightsCooldownUntilMs = 0;
    googleFlightsCooldownReason = null;
  }
}

function buildStalePayloadFromCache(
  entry: FlightCacheEntry,
  reason: string,
  cooldownInfo?: {untilIso?: string; remainingSec?: number},
): LiveFlightsCachePayload {
  return {
    ...entry.data,
    stale: true,
    cachedAt: entry.cachedAt,
    staleReason: reason,
    cooldownUntil: cooldownInfo?.untilIso,
    cooldownRemainingSec: cooldownInfo?.remainingSec,
  };
}

function formatCooldownRemainingPtBr(remainingSec: number): string {
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  if (mins <= 0) return `${secs}s`;
  if (secs === 0) return `${mins} min`;
  return `${mins} min ${String(secs).padStart(2, '0')}s`;
}

function getTodayBrasiliaIsoDate(): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // fallback to UTC
  }
  return new Date().toISOString().slice(0, 10);
}

function formatIsoDatePtBr(isoDate: string): string {
  const m = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : isoDate;
}

/**
 * Validates and converts incoming flight dates (YYYY-MM-DD, DD/MM/YYYY, DD-MM-YYYY, or ISO timestamp)
 * strictly into ISO YYYY-MM-DD format while verifying calendar validity.
 */
export function normalizeFlightIsoDate(raw: unknown): string | null {
  const str = String(raw || '').trim();
  if (!str) return null;

  let year = 0;
  let month = 0;
  let day = 0;

  const isoMatch = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:T.*)?$/);
  const brMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);

  if (isoMatch) {
    year = Number.parseInt(isoMatch[1], 10);
    month = Number.parseInt(isoMatch[2], 10);
    day = Number.parseInt(isoMatch[3], 10);
  } else if (brMatch) {
    day = Number.parseInt(brMatch[1], 10);
    month = Number.parseInt(brMatch[2], 10);
    year = Number.parseInt(brMatch[3], 10);
  } else {
    return null;
  }

  if (year < 2020 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }

  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }

  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function daysBetweenIsoDates(fromIso: string, toIso: string): number {
  const [y1, m1, d1] = fromIso.split('-').map(Number);
  const [y2, m2, d2] = toIso.split('-').map(Number);
  const utc1 = Date.UTC(y1, m1 - 1, d1);
  const utc2 = Date.UTC(y2, m2 - 1, d2);
  return Math.round((utc2 - utc1) / 86400000);
}

const encodeVarint = (val: number): number[] => {
  const bytes: number[] = [];
  let v = val >>> 0;
  while (v > 0x7f) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return bytes;
};
const pbVarint = (fieldNum: number, val: number): number[] => [
  ...encodeVarint((fieldNum << 3) | 0),
  ...encodeVarint(val),
];
const pbBytes = (fieldNum: number, buf: number[]): number[] => [
  ...encodeVarint((fieldNum << 3) | 2),
  ...encodeVarint(buf.length),
  ...buf,
];
const pbString = (fieldNum: number, str: string): number[] =>
  pbBytes(fieldNum, Array.from(Buffer.from(str, 'utf8')));

export function buildGoogleFlightsTfsUrl(opts: {
  originIata: string;
  destIata: string;
  departureDate: string;
  returnDate?: string;
  tripType: 'roundtrip' | 'oneway';
  passengers: number;
  cabinClass: FlightComparisonResult['cabinClass'];
  airlineCode?: string;
  minimalQuery?: boolean;
  outboundSegments?: ParsedFlightSegmentRef[];
  returnSegments?: ParsedFlightSegmentRef[];
  bookingPage?: boolean;
}): string {
  const isRT = opts.tripType === 'roundtrip' && Boolean(opts.returnDate);
  const effectiveCabin = opts.minimalQuery ? 'Econômica' : opts.cabinClass;
  const seatCode =
    effectiveCabin === 'Executiva' ? 3 : effectiveCabin === 'Econômica Premium' ? 2 : 1;
  const carrierFilter =
    !opts.minimalQuery &&
    opts.airlineCode &&
    opts.airlineCode !== '2Z' &&
    opts.airlineCode !== 'MULTI'
      ? opts.airlineCode
      : undefined;

  const encodeAirport = (iata: string): number[] => [...pbVarint(1, 1), ...pbString(2, iata)];
  const encodeSelectedSegment = (seg: ParsedFlightSegmentRef): number[] => [
    ...pbString(1, seg.originIata),
    ...pbString(2, seg.departureDate),
    ...pbString(3, seg.destIata),
    ...pbString(5, seg.carrierCode),
    ...pbString(6, seg.flightNumber),
  ];
  const encodeLeg = (
    dateStr: string,
    fromIata: string,
    toIata: string,
    selectedSegments?: ParsedFlightSegmentRef[],
  ): number[] => {
    const validSegments = Array.isArray(selectedSegments)
      ? selectedSegments.filter(
          (s) => s.originIata && s.departureDate && s.destIata && s.carrierCode && s.flightNumber,
        )
      : [];
    return [
      ...pbString(2, dateStr),
      ...(validSegments.length > 0
        ? validSegments.flatMap((s) => pbBytes(4, encodeSelectedSegment(s)))
        : carrierFilter
          ? pbString(6, carrierFilter)
          : []),
      ...pbBytes(13, encodeAirport(fromIata)),
      ...pbBytes(14, encodeAirport(toIata)),
    ];
  };

  const paxBytes: number[] = [];
  for (let i = 0; i < opts.passengers; i++) paxBytes.push(...pbVarint(8, 1));

  const payload: number[] = [
    ...pbVarint(1, 28),
    ...pbVarint(2, 2),
    ...pbBytes(3, encodeLeg(opts.departureDate, opts.originIata, opts.destIata, opts.outboundSegments)),
    ...(isRT && opts.returnDate
      ? pbBytes(3, encodeLeg(opts.returnDate, opts.destIata, opts.originIata, opts.returnSegments))
      : []),
    ...paxBytes,
    ...pbVarint(9, seatCode),
    ...pbVarint(19, isRT ? 1 : 2),
  ];

  const tfs = Buffer.from(payload)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

  if (opts.minimalQuery) {
    return `https://www.google.com/travel/flights/search?tfs=${tfs}&curr=BRL`;
  }
  const pagePath = opts.bookingPage ? 'booking' : 'search';
  return `https://www.google.com/travel/flights/${pagePath}?tfs=${tfs}&hl=pt-BR&curr=BRL&gl=BR`;
}

function formatGoogleDateTuple(tuple: unknown): string {
  if (!Array.isArray(tuple) || tuple.length < 3) return '';
  const y = Number(tuple[0]);
  const m = Number(tuple[1]);
  const d = Number(tuple[2]);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d) || y < 2020) return '';
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function formatGoogleHm(tuple: unknown): string {
  if (!Array.isArray(tuple)) return '--:--';
  const h = typeof tuple[0] === 'number' ? tuple[0] : 0;
  const m = typeof tuple[1] === 'number' ? tuple[1] : 0;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function computeDayOffsetSuffix(depDateTuple: unknown, arrDateTuple: unknown): string {
  if (!Array.isArray(depDateTuple) || !Array.isArray(arrDateTuple) || depDateTuple.length < 3 || arrDateTuple.length < 3) {
    return '';
  }
  const depUtc = Date.UTC(Number(depDateTuple[0]), Number(depDateTuple[1]) - 1, Number(depDateTuple[2]));
  const arrUtc = Date.UTC(Number(arrDateTuple[0]), Number(arrDateTuple[1]) - 1, Number(arrDateTuple[2]));
  const diff = Math.round((arrUtc - depUtc) / 86400000);
  return diff > 0 ? ` (+${diff})` : '';
}

function resolveAirportPair(
  scope: TravelScope,
  originCode: string,
  destCode: string,
): {origin?: Airport; destination?: Airport} {
  if (scope === 'international') {
    const brOrigin = BRAZILIAN_AIRPORTS.find((a) => a.iata === originCode);
    const intlDest = INTERNATIONAL_DESTINATIONS.find((a) => a.iata === destCode);
    if (brOrigin && intlDest) return {origin: brOrigin, destination: intlDest};
    const intlOrigin = INTERNATIONAL_DESTINATIONS.find((a) => a.iata === originCode);
    const brDest = BRAZILIAN_AIRPORTS.find((a) => a.iata === destCode);
    if (intlOrigin && brDest) return {origin: intlOrigin, destination: brDest};
    return {};
  }
  return {
    origin: BRAZILIAN_AIRPORTS.find((a) => a.iata === originCode),
    destination: BRAZILIAN_AIRPORTS.find((a) => a.iata === destCode),
  };
}

function resolveAirlineDisplayMeta(lf: ParsedLiveFlight, isNational: boolean) {
  const meta =
    (isNational
      ? NATIONAL_AIRLINES.find((a) => a.code === lf.carrierCode)
      : INTERNATIONAL_AIRLINES.find((a) => a.code === lf.carrierCode)) ||
    AIRLINE_BY_CODE.get(lf.carrierCode);

  const airlineName = lf.isMultiAirline
    ? lf.airlineNames.join(' + ')
    : meta?.name || lf.airlineNames[0] || lf.carrierCode;
  const airlineAccent =
    meta?.accent || FALLBACK_COLORS[hashSeed(lf.carrierCode) % FALLBACK_COLORS.length];
  const stopLabel =
    lf.stops === 0
      ? 'Voo direto'
      : lf.stops === 1
        ? `1 parada${lf.stopAirports[0] ? ` (${lf.stopAirports[0]})` : ''}`
        : `${lf.stops} paradas${lf.stopAirports.length > 0 ? ` (${lf.stopAirports.join(' / ')})` : ''}`;

  return {meta, airlineName, airlineAccent, stopLabel};
}

interface ExtractedGoogleFlightsPayload {
  data: unknown[] | null;
  callbackKeys: string[];
  errorResponseCode: number | null;
  errorGrpcCode: number | null;
  errorResponsePreview?: string;
}

export function detectGoogleFlightsErrorResponse(
  arr: unknown[],
): {code: number; grpcCode: number; innerReasonCode: number | null; preview: string} | null {
  try {
    const serialized = JSON.stringify(arr);
    if (!serialized.includes('travel.frontend.flights.ErrorResponse')) return null;
    // Observed Google Flights formats:
    // 1) [3,null,[["type.googleapis.com/travel.frontend.flights.ErrorResponse",[[...],3]]]]
    // 2) [13,null,[["type.googleapis.com/travel.frontend.flights.ErrorResponse",...]]]
    // 3) [3,null,[["type.googleapis.com/travel.frontend.flights.ErrorResponse",[...],3]]]
    const grpcCode = typeof arr[0] === 'number' ? arr[0] : -1;
    const inner =
      Array.isArray(arr[2]) && Array.isArray((arr[2] as unknown[])[0])
        ? ((arr[2] as unknown[])[0] as unknown[])
        : null;
    let innerReasonCode: number | null = null;
    if (inner) {
      if (typeof inner[2] === 'number') {
        innerReasonCode = inner[2];
      } else if (Array.isArray(inner[1]) && typeof (inner[1] as unknown[])[1] === 'number') {
        innerReasonCode = (inner[1] as unknown[])[1] as number;
      }
    }
    const code = innerReasonCode !== null ? innerReasonCode : grpcCode;
    return {code, grpcCode, innerReasonCode, preview: serialized.slice(0, 320)};
  } catch {
    return null;
  }
}

function extractGoogleFlightsPayload(sourceHtml: string): ExtractedGoogleFlightsPayload {
  const candidates: Array<{key: string; data: unknown[]}> = [];
  const cbRegex = /AF_initDataCallback\(\{key:\s*'([^']+)'/g;
  let m: RegExpExecArray | null;
  while ((m = cbRegex.exec(sourceHtml)) !== null) {
    const key = m[1];
    const searchWindowEnd = Math.min(sourceHtml.length, m.index + 400);
    const dataIdx = sourceHtml.indexOf('data:', m.index);
    if (dataIdx === -1 || dataIdx > searchWindowEnd) continue;

    let arrStart = dataIdx + 5;
    while (arrStart < sourceHtml.length && /\s/.test(sourceHtml[arrStart])) arrStart++;
    if (sourceHtml.startsWith('function', arrStart)) {
      const retIdx = sourceHtml.indexOf('return', arrStart);
      if (retIdx === -1 || retIdx > arrStart + 80) continue;
      arrStart = retIdx + 6;
      while (arrStart < sourceHtml.length && /\s/.test(sourceHtml[arrStart])) arrStart++;
    }
    if (sourceHtml[arrStart] !== '[') continue;

    const jsonSlice = extractBalancedJson(sourceHtml, arrStart, '[');
    if (!jsonSlice) continue;
    try {
      const parsedArr = JSON.parse(jsonSlice) as unknown[];
      if (Array.isArray(parsedArr)) candidates.push({key, data: parsedArr});
    } catch {
      // Skip malformed callback block
    }
  }

  const callbackKeys = candidates.map((c) => c.key);

  // Detect explicit Google Flights ErrorResponse (e.g. code 2 = past date, code 3 = date > 330d horizon, code 13 = upstream/unpublished schedule)
  for (const cand of candidates) {
    if (cand.key === 'ds:1') {
      const errResp = detectGoogleFlightsErrorResponse(cand.data);
      if (errResp) {
        return {
          data: null,
          callbackKeys,
          errorResponseCode: errResp.code,
          errorGrpcCode: errResp.grpcCode,
          errorResponsePreview: errResp.preview,
        };
      }
    }
  }

  const hasFlightOffers = (arr: unknown[]): boolean => {
    const b = Array.isArray((arr[2] as unknown[])?.[0]) ? ((arr[2] as unknown[])[0] as unknown[]) : [];
    const o = Array.isArray((arr[3] as unknown[])?.[0]) ? ((arr[3] as unknown[])[0] as unknown[]) : [];
    return (
      b.some((item) => Array.isArray(item) && Array.isArray(item[0])) ||
      o.some((item) => Array.isArray(item) && Array.isArray(item[0]))
    );
  };

  const selected =
    candidates.find((c) => c.key === 'ds:1' && hasFlightOffers(c.data))?.data ||
    candidates.find((c) => hasFlightOffers(c.data))?.data ||
    candidates.find((c) => c.key === 'ds:1')?.data ||
    null;

  return {
    data: selected,
    callbackKeys,
    errorResponseCode: null,
    errorGrpcCode: null,
  };
}

const GOOGLE_FLIGHTS_USER_AGENTS = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
];

interface FlightSearchLegOpts {
  originIata: string;
  destIata: string;
  departureDate: string;
  returnDate?: string;
  tripType: 'roundtrip' | 'oneway';
  passengers: number;
  cabinClass: FlightComparisonResult['cabinClass'];
  forceRefresh?: boolean;
}

function saveFlightPayloadToCache(cacheKey: string, payload: LiveFlightsCachePayload): void {
  if (!payload.flights.length) return;
  const nowTs = Date.now();
  const nowIso = payload.fetchedAt || new Date(nowTs).toISOString();
  for (const [k, entry] of flightLiveCache.entries()) {
    if (nowTs - entry.cachedAtMs > FLIGHT_CACHE_STALE_MAX_AGE_MS) {
      flightLiveCache.delete(k);
    }
  }
  while (flightLiveCache.size >= FLIGHT_CACHE_MAX_ENTRIES) {
    const oldestKey = flightLiveCache.keys().next().value;
    if (oldestKey === undefined) break;
    flightLiveCache.delete(oldestKey);
  }
  flightLiveCache.delete(cacheKey);
  flightLiveCache.set(cacheKey, {
    cachedAt: nowIso,
    cachedAtMs: nowTs,
    expiresAt: nowTs + FLIGHT_CACHE_TTL_MS,
    data: {
      flights: payload.flights,
      historyPoints: payload.historyPoints,
      typicalPriceLow: payload.typicalPriceLow,
      typicalPriceHigh: payload.typicalPriceHigh,
      fetchedAt: nowIso,
      providerSource: payload.providerSource || 'google_html',
      isAlternativeProvider: Boolean(payload.isAlternativeProvider),
    },
  });
  scheduleFlightCachePersist();
}

function parseGoogleFlightsDataArray(
  data: unknown[],
  logContext?: {route: string; tripType: string; passengers: number; stage: string},
): {
  flights: ParsedLiveFlight[];
  historyPoints: Array<{timestampMs: number; priceBrl: number}>;
  typicalPriceLow?: number;
  typicalPriceHigh?: number;
  bestRawCount: number;
  otherRawCount: number;
} {
  const bestArr = Array.isArray((data[2] as unknown[])?.[0]) ? ((data[2] as unknown[])[0] as unknown[]) : [];
  const otherArr = Array.isArray((data[3] as unknown[])?.[0]) ? ((data[3] as unknown[])[0] as unknown[]) : [];
  const flights: ParsedLiveFlight[] = [];
  const seenKeys = new Set<string>();
  const rawPriceSamples: Array<Record<string, unknown>> = [];

  for (const rawItem of [...bestArr, ...otherArr]) {
    if (!Array.isArray(rawItem) || !Array.isArray(rawItem[0])) continue;
    const info = rawItem[0] as unknown[];
    const priceBlock = Array.isArray(rawItem[1]) ? (rawItem[1] as unknown[]) : [];
    const priceTuple = Array.isArray(priceBlock[0]) ? (priceBlock[0] as unknown[]) : [];
    const priceBrl = typeof priceTuple[1] === 'number' ? Math.round(priceTuple[1]) : 0;
    if (priceBrl <= 0) continue;

    const departureToken =
      typeof priceBlock[1] === 'string' && priceBlock[1].trim() ? priceBlock[1].trim() : undefined;

    const segments = Array.isArray(info[2]) ? (info[2] as unknown[][]) : [];
    const rawCarrierCode = typeof info[0] === 'string' ? info[0] : '';
    const airlineNames = Array.isArray(info[1])
      ? (info[1] as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : [];
    const firstSegCarrier =
      segments[0] && Array.isArray(segments[0][22]) && typeof segments[0][22][0] === 'string'
        ? String(segments[0][22][0]).toUpperCase()
        : '';
    const isMultiAirline =
      rawCarrierCode.toLowerCase() === 'multi' || airlineNames.length > 1 || !rawCarrierCode;
    const carrierCode = isMultiAirline ? firstSegCarrier || 'MULTI' : rawCarrierCode.toUpperCase();

    const parsedSegments: ParsedFlightSegmentRef[] = [];
    const flightNumbers = segments
      .map((seg) => {
        const meta = Array.isArray(seg[22]) ? seg[22] : [];
        const c = typeof meta[0] === 'string' ? meta[0].toUpperCase() : '';
        const n = typeof meta[1] === 'string' || typeof meta[1] === 'number' ? String(meta[1]).trim() : '';
        const segOrigin = typeof seg[3] === 'string' ? seg[3].toUpperCase() : '';
        const segDest = typeof seg[6] === 'string' ? seg[6].toUpperCase() : '';
        const segDate = formatGoogleDateTuple(seg[20]);
        if (segOrigin && segDate && segDest && c && n) {
          parsedSegments.push({
            originIata: segOrigin,
            departureDate: segDate,
            destIata: segDest,
            carrierCode: c,
            flightNumber: n,
          });
        }
        return c && n ? `${c} ${n}` : '';
      })
      .filter(Boolean);

    const flightNumber = flightNumbers.length > 0 ? flightNumbers.join(' + ') : `${carrierCode} —`;
    const aircraft =
      segments[0] && typeof segments[0][17] === 'string' && segments[0][17].trim()
        ? segments[0][17].trim()
        : undefined;
    const departureTime = formatGoogleHm(info[5]);
    const arrivalTime = `${formatGoogleHm(info[8])}${computeDayOffsetSuffix(info[4], info[7])}`;
    const durationMinutes = typeof info[9] === 'number' && info[9] > 0 ? Math.round(info[9]) : 0;
    const stops = Math.max(0, segments.length - 1);
    const stopAirports = segments
      .slice(0, -1)
      .map((seg) => (typeof seg[6] === 'string' ? seg[6].toUpperCase() : ''))
      .filter(Boolean);

    const dedupeKey = `${carrierCode}|${flightNumber}|${departureTime}|${arrivalTime}|${priceBrl}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    if (rawPriceSamples.length < 5) {
      rawPriceSamples.push({
        flightNumber,
        departureTime,
        arrivalTime,
        rawPriceTuple: priceTuple,
        parsedTotalBrl: priceBrl,
        hasDepartureToken: Boolean(departureToken),
        segmentsCount: parsedSegments.length,
      });
    }

    flights.push({
      carrierCode,
      airlineNames: airlineNames.length > 0 ? airlineNames : [carrierCode],
      isMultiAirline,
      flightNumber,
      aircraft,
      departureTime,
      arrivalTime,
      durationMinutes,
      stops,
      stopAirports,
      priceBrl,
      segments: parsedSegments.length > 0 ? parsedSegments : undefined,
      departureToken,
    });
  }

  flights.sort((a, b) => a.priceBrl - b.priceBrl);

  if (logContext && rawPriceSamples.length > 0) {
    console.log(
      `[Flights RawPrice ${logContext.stage}] ${JSON.stringify({
        route: logContext.route,
        tripType: logContext.tripType,
        passengers: logContext.passengers,
        samples: rawPriceSamples,
      })}`,
    );
  }

  const insights = Array.isArray(data[5]) ? (data[5] as unknown[]) : [];
  const typicalPriceLow =
    Array.isArray(insights[4]) && typeof (insights[4] as unknown[])[1] === 'number'
      ? Math.round(Number((insights[4] as unknown[])[1]))
      : undefined;
  const typicalPriceHigh =
    Array.isArray(insights[5]) && typeof (insights[5] as unknown[])[1] === 'number'
      ? Math.round(Number((insights[5] as unknown[])[1]))
      : undefined;
  const historyRaw =
    Array.isArray(insights[10]) && Array.isArray((insights[10] as unknown[])[0])
      ? ((insights[10] as unknown[])[0] as unknown[])
      : [];
  const historyPoints: Array<{timestampMs: number; priceBrl: number}> = [];
  for (const pt of historyRaw) {
    if (Array.isArray(pt) && typeof pt[0] === 'number' && typeof pt[1] === 'number' && pt[1] > 0) {
      historyPoints.push({timestampMs: pt[0], priceBrl: Math.round(pt[1])});
    }
  }

  return {
    flights,
    historyPoints,
    typicalPriceLow,
    typicalPriceHigh,
    bestRawCount: bestArr.length,
    otherRawCount: otherArr.length,
  };
}

async function fetchGoogleStep2ReturnLeg(
  opts: FlightSearchLegOpts,
  outboundFlight: ParsedLiveFlight,
  useProxy = false,
): Promise<{returnLeg: ParsedLiveReturnLeg; verifiedTotalPriceBrl: number} | null> {
  if (
    opts.tripType !== 'roundtrip' ||
    !opts.returnDate ||
    !outboundFlight.segments ||
    outboundFlight.segments.length === 0
  ) {
    return null;
  }

  const step2Url = buildGoogleFlightsTfsUrl({
    originIata: opts.originIata,
    destIata: opts.destIata,
    departureDate: opts.departureDate,
    returnDate: opts.returnDate,
    tripType: 'roundtrip',
    passengers: opts.passengers,
    cabinClass: opts.cabinClass,
    outboundSegments: outboundFlight.segments,
    bookingPage: false,
  });

  const fetchUrl = useProxy ? buildFlightsProxyUrl(step2Url) : step2Url;
  if (!fetchUrl) return null;

  try {
    const resp = await fetch(fetchUrl, {
      headers: {
        'User-Agent': GOOGLE_FLIGHTS_USER_AGENTS[0],
        'Accept-Language': 'pt-BR,pt;q=0.9',
      },
      signal: AbortSignal.timeout(6_000),
    });
    if (!resp.ok) return null;
    const html = await resp.text();
    const isBlocked =
      /\/sgsync\b/i.test(resp.url) ||
      /<title>\s*Verifying\.\.\.\s*<\/title>/i.test(html) ||
      /Verifying your request|Please wait while we verify your session/i.test(html) ||
      (html.length < 150_000 && /SG_SS/i.test(html) && !html.includes('AF_initDataCallback'));
    if (isBlocked) return null;

    const extracted = extractGoogleFlightsPayload(html);
    if (!extracted.data) return null;
    const parsed = parseGoogleFlightsDataArray(extracted.data, {
      route: `${opts.destIata}->${opts.originIata} (out=${outboundFlight.flightNumber})`,
      tripType: 'roundtrip_step2',
      passengers: opts.passengers,
      stage: 'GoogleStep2',
    });
    const bestReturn = parsed.flights[0];
    if (!bestReturn) return null;

    return {
      returnLeg: {
        originIata: opts.destIata,
        destinationIata: opts.originIata,
        carrierCode: bestReturn.carrierCode,
        airlineNames: bestReturn.airlineNames,
        isMultiAirline: bestReturn.isMultiAirline,
        flightNumber: bestReturn.flightNumber,
        aircraft: bestReturn.aircraft,
        departureTime: bestReturn.departureTime,
        arrivalTime: bestReturn.arrivalTime,
        durationMinutes: bestReturn.durationMinutes,
        stops: bestReturn.stops,
        stopAirports: bestReturn.stopAirports,
        segments: bestReturn.segments,
      },
      verifiedTotalPriceBrl: bestReturn.priceBrl,
    };
  } catch (err) {
    console.warn(
      `[Flights Step2] Return leg lookup skipped for ${outboundFlight.flightNumber}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

async function enrichGoogleRoundTripOffers(
  opts: FlightSearchLegOpts,
  payload: LiveFlightsCachePayload,
  useProxy: boolean,
  parallelKiwiPromise?: Promise<LiveFlightsCachePayload | null>,
): Promise<LiveFlightsCachePayload> {
  if (opts.tripType !== 'roundtrip' || !opts.returnDate || payload.flights.length === 0) {
    return payload;
  }

  // Pick top unique candidates (up to 6): top 3 cheapest overall + cheapest of each distinct airline
  const targets: ParsedLiveFlight[] = [];
  const seenCarriers = new Set<string>();
  for (const f of payload.flights) {
    if (targets.length >= 3) break;
    if (f.segments?.length && !f.returnLeg) {
      targets.push(f);
      seenCarriers.add(f.carrierCode);
    }
  }
  for (const f of payload.flights) {
    if (targets.length >= 6) break;
    if (f.segments?.length && !f.returnLeg && !targets.includes(f) && !seenCarriers.has(f.carrierCode)) {
      targets.push(f);
      seenCarriers.add(f.carrierCode);
    }
  }
  for (const f of payload.flights) {
    if (targets.length >= 6) break;
    if (f.segments?.length && !f.returnLeg && !targets.includes(f)) {
      targets.push(f);
    }
  }

  const cooldown = getGoogleFlightsCooldownInfo();
  if (targets.length > 0 && (!cooldown.active || useProxy)) {
    const step2Results = await Promise.all(
      targets.map((lf) => fetchGoogleStep2ReturnLeg(opts, lf, useProxy)),
    );
    step2Results.forEach((res, idx) => {
      const lf = targets[idx];
      if (!res) return;
      lf.returnLeg = res.returnLeg;
      if (res.verifiedTotalPriceBrl > 0) {
        lf.priceBrl = res.verifiedTotalPriceBrl;
      }
      const retCarrier = res.returnLeg.carrierCode;
      if (
        retCarrier &&
        retCarrier !== 'MULTI' &&
        lf.carrierCode !== 'MULTI' &&
        retCarrier !== lf.carrierCode
      ) {
        lf.isMultiAirline = true;
        lf.airlineNames = Array.from(new Set([...lf.airlineNames, ...res.returnLeg.airlineNames]));
      }
    });
  }

  // For any remaining flights still lacking returnLeg, check parallel Kiwi results (bounded 1.2s) for exact outbound match
  const stillMissing = payload.flights.filter((f) => !f.returnLeg);
  if (stillMissing.length > 0 && parallelKiwiPromise) {
    try {
      const kiwiData = await Promise.race([
        parallelKiwiPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_200)),
      ]);
      if (kiwiData?.flights.length) {
        const kiwiByOutboundKey = new Map<string, ParsedLiveFlight>();
        for (const kf of kiwiData.flights) {
          if (!kf.returnLeg) continue;
          const normKey = `${kf.flightNumber.replace(/\s+/g, '').toUpperCase()}|${kf.departureTime}`;
          if (!kiwiByOutboundKey.has(normKey)) {
            kiwiByOutboundKey.set(normKey, kf);
          }
        }
        for (const lf of stillMissing) {
          const normKey = `${lf.flightNumber.replace(/\s+/g, '').toUpperCase()}|${lf.departureTime}`;
          const matched = kiwiByOutboundKey.get(normKey);
          if (matched?.returnLeg) {
            lf.returnLeg = matched.returnLeg;
          }
        }
      }
    } catch {
      // Ignore optional enrichment race errors
    }
  }

  payload.flights.sort((a, b) => a.priceBrl - b.priceBrl);
  return payload;
}

function buildFlightsProxyUrl(targetUrl: string): string | null {
  const proxyBase = String(process.env.FLIGHTS_PROXY_URL || '').trim();
  if (!proxyBase) return null;
  const sep = proxyBase.includes('?') ? '&' : '?';
  return `${proxyBase}${sep}url=${encodeURIComponent(targetUrl)}`;
}

function extractPayloadFromGoogleRpcText(rawText: string): unknown[] | null {
  const cleaned = rawText.replace(/^\)\]\}'\s*/, '').trim();
  if (!cleaned) return null;
  const lines = cleaned.split('\n').map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    if (!line.startsWith('[')) continue;
    try {
      const parsed = JSON.parse(line) as unknown[];
      if (!Array.isArray(parsed)) continue;
      for (const frame of parsed) {
        if (!Array.isArray(frame) || frame[0] !== 'wrb.fr') continue;
        const innerStr = typeof frame[2] === 'string' ? frame[2] : null;
        if (!innerStr) continue;
        try {
          const innerArr = JSON.parse(innerStr) as unknown[];
          if (Array.isArray(innerArr)) return innerArr;
        } catch {
          // try next frame
        }
      }
    } catch {
      // try next line
    }
  }
  return null;
}

// Layer 1: Direct Google Flights RPC data endpoint (batchexecute / GetShoppingResults)
async function fetchGoogleFlightsViaRpc(
  opts: FlightSearchLegOpts,
  useProxy = false,
): Promise<LiveFlightsCachePayload | null> {
  const isRT = opts.tripType === 'roundtrip' && Boolean(opts.returnDate);
  const seatCode =
    opts.cabinClass === 'Executiva' ? 3 : opts.cabinClass === 'Econômica Premium' ? 2 : 1;
  const legs: unknown[] = [
    [[[[opts.originIata, 0]]], [[[opts.destIata, 0]]], null, 0, null, null, opts.departureDate, null, null, null, null, null, null, null, 3],
  ];
  if (isRT && opts.returnDate) {
    legs.push([
      [[[opts.destIata, 0]]],
      [[[opts.originIata, 0]]],
      null,
      0,
      null,
      null,
      opts.returnDate,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      3,
    ]);
  }
  const searchSpec = [
    null,
    null,
    isRT ? 1 : 2,
    null,
    [],
    seatCode,
    [opts.passengers, 0, 0, 0],
    null,
    null,
    null,
    null,
    null,
    null,
    legs,
    null,
    null,
    null,
    1,
  ];

  const rpcCandidates: Array<{label: string; targetUrl: string; body: string}> = [
    {
      label: 'GetShoppingResults',
      targetUrl:
        'https://www.google.com/_/FlightsFrontendUi/data/travel.frontend.flights.FlightsFrontendService/GetShoppingResults?hl=pt-BR&gl=BR&curr=BRL',
      body: `f.req=${encodeURIComponent(JSON.stringify([null, JSON.stringify([null, searchSpec])]))}`,
    },
  ];

  for (const candidate of rpcCandidates) {
    const fetchUrl = useProxy ? buildFlightsProxyUrl(candidate.targetUrl) : candidate.targetUrl;
    if (!fetchUrl) return null;
    try {
      const resp = await fetch(fetchUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'User-Agent': GOOGLE_FLIGHTS_USER_AGENTS[0],
          'Accept-Language': 'pt-BR,pt;q=0.9',
          'X-Same-Domain': '1',
        },
        body: candidate.body,
        signal: AbortSignal.timeout(9_000),
      });
      const rawText = await resp.text();
      if (!resp.ok) {
        console.warn(
          `[Flights Cascade] Layer 1 (${candidate.label}${useProxy ? '+proxy' : ''}) HTTP ${resp.status} bytes=${rawText.length}`,
        );
        continue;
      }
      const rpcArr = extractPayloadFromGoogleRpcText(rawText);
      if (!rpcArr) {
        console.warn(
          `[Flights Cascade] Layer 1 (${candidate.label}${useProxy ? '+proxy' : ''}) returned empty/blocked RPC frame (bytes=${rawText.length})`,
        );
        continue;
      }
      const parsed = parseGoogleFlightsDataArray(rpcArr);
      if (parsed.flights.length > 0) {
        const nowIso = new Date().toISOString();
        console.log(
          `[Flights Cascade] Layer 1 (${candidate.label}${useProxy ? '+proxy' : ''}) SUCCESS route=${opts.originIata}->${opts.destIata} flights=${parsed.flights.length} minBrl=${parsed.flights[0].priceBrl}`,
        );
        return {
          flights: parsed.flights,
          historyPoints: parsed.historyPoints,
          typicalPriceLow: parsed.typicalPriceLow,
          typicalPriceHigh: parsed.typicalPriceHigh,
          fetchedAt: nowIso,
          providerSource: useProxy ? 'google_proxy' : 'google_rpc',
          isAlternativeProvider: false,
          stale: false,
          cachedAt: nowIso,
        };
      }
    } catch (err) {
      console.warn(
        `[Flights Cascade] Layer 1 (${candidate.label}${useProxy ? '+proxy' : ''}) error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return null;
}

// Layer 2: Optional Cloudflare Worker IP Relay (process.env.FLIGHTS_PROXY_URL)
async function fetchGoogleFlightsViaProxy(
  opts: FlightSearchLegOpts,
): Promise<LiveFlightsCachePayload | null> {
  const targetUrl = buildGoogleFlightsTfsUrl(opts);
  const proxyUrl = buildFlightsProxyUrl(targetUrl);
  if (!proxyUrl) return null;

  try {
    console.log(
      `[Flights Cascade] Layer 2 (FLIGHTS_PROXY_URL) fetching ${opts.originIata}->${opts.destIata} dep=${opts.departureDate} ret=${opts.returnDate || 'OW'}`,
    );
    const resp = await fetch(proxyUrl, {
      headers: {
        'User-Agent': GOOGLE_FLIGHTS_USER_AGENTS[0],
        'Accept-Language': 'pt-BR,pt;q=0.9',
      },
      signal: AbortSignal.timeout(14_000),
    });
    const html = await resp.text();
    const isBlocked =
      !resp.ok ||
      /\/sgsync\b/i.test(resp.url) ||
      /<title>\s*Verifying\.\.\.\s*<\/title>/i.test(html) ||
      /Verifying your request|Please wait while we verify your session/i.test(html) ||
      (html.length < 150_000 && /SG_SS/i.test(html) && !html.includes('AF_initDataCallback'));

    if (isBlocked) {
      console.warn(
        `[Flights Cascade] Layer 2 (FLIGHTS_PROXY_URL) HTML blocked/challenge HTTP=${resp.status} bytes=${html.length}`,
      );
      return await fetchGoogleFlightsViaRpc(opts, true);
    }

    const extracted = extractGoogleFlightsPayload(html);
    if (extracted.data) {
      const parsed = parseGoogleFlightsDataArray(extracted.data, {
        route: `${opts.originIata}->${opts.destIata}`,
        tripType: opts.tripType,
        passengers: opts.passengers,
        stage: 'GoogleProxy',
      });
      if (parsed.flights.length > 0) {
        const nowIso = new Date().toISOString();
        console.log(
          `[Flights Cascade] Layer 2 (FLIGHTS_PROXY_URL) SUCCESS route=${opts.originIata}->${opts.destIata} flights=${parsed.flights.length} minBrl=${parsed.flights[0].priceBrl}`,
        );
        const proxyPayload: LiveFlightsCachePayload = {
          flights: parsed.flights,
          historyPoints: parsed.historyPoints,
          typicalPriceLow: parsed.typicalPriceLow,
          typicalPriceHigh: parsed.typicalPriceHigh,
          fetchedAt: nowIso,
          providerSource: 'google_proxy',
          isAlternativeProvider: false,
          stale: false,
          cachedAt: nowIso,
        };
        return await enrichGoogleRoundTripOffers(opts, proxyPayload, true);
      }
    }
    console.warn(
      `[Flights Cascade] Layer 2 (FLIGHTS_PROXY_URL) returned 0 flights for ${opts.originIata}->${opts.destIata}`,
    );
  } catch (err) {
    console.warn(
      `[Flights Cascade] Layer 2 (FLIGHTS_PROXY_URL) error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return null;
}

function formatKiwiLocalTime(localTime?: string): string {
  if (!localTime) return '--:--';
  const match = localTime.match(/T(\d{2}:\d{2})/);
  return match ? match[1] : '--:--';
}

function computeIsoLocalDayOffsetSuffix(depLocalTime?: string, arrLocalTime?: string): string {
  const depDate = depLocalTime?.slice(0, 10);
  const arrDate = arrLocalTime?.slice(0, 10);
  if (!depDate || !arrDate || !/^\d{4}-\d{2}-\d{2}$/.test(depDate) || !/^\d{4}-\d{2}-\d{2}$/.test(arrDate)) {
    return '';
  }
  const diff = daysBetweenIsoDates(depDate, arrDate);
  return diff > 0 ? ` (+${diff})` : '';
}

interface KiwiSectorSegment {
  segment?: {
    code?: string;
    carrier?: {code?: string; name?: string};
    source?: {localTime?: string; station?: {code?: string}};
    destination?: {localTime?: string; station?: {code?: string}};
    duration?: number;
  };
}

interface KiwiBookingOptionEdge {
  node?: {
    bookingUrl?: string;
    price?: {amount?: string | number};
  };
}

interface KiwiItineraryNode {
  id?: string;
  price?: {amount?: string | number};
  duration?: number;
  bookingOptions?: {
    edges?: KiwiBookingOptionEdge[];
  };
  outbound?: {duration?: number; sectorSegments?: KiwiSectorSegment[]};
  inbound?: {duration?: number; sectorSegments?: KiwiSectorSegment[]};
  sector?: {duration?: number; sectorSegments?: KiwiSectorSegment[]};
}

function normalizeKiwiBookingUrl(rawBookingUrl?: string): string | undefined {
  const trimmed = String(rawBookingUrl || '').trim();
  if (!trimmed) return undefined;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/')) return `https://www.kiwi.com${trimmed}`;
  return undefined;
}

function parseKiwiSectorToLeg(
  sector: {duration?: number; sectorSegments?: KiwiSectorSegment[]} | undefined,
  fallbackOrigin: string,
  fallbackDest: string,
) {
  const sectorSegments = Array.isArray(sector?.sectorSegments)
    ? sector!.sectorSegments
        .map((s) => s.segment)
        .filter((s): s is NonNullable<KiwiSectorSegment['segment']> => Boolean(s))
    : [];
  if (sectorSegments.length === 0) return null;

  const carrierCodes = Array.from(
    new Set(
      sectorSegments
        .map((s) => String(s.carrier?.code || '').trim().toUpperCase())
        .filter(Boolean),
    ),
  );
  const airlineNames = Array.from(
    new Set(
      sectorSegments
        .map((s) => String(s.carrier?.name || s.carrier?.code || '').trim())
        .filter(Boolean),
    ),
  );
  const isMultiAirline = carrierCodes.length > 1;
  const carrierCode = carrierCodes[0] || 'MULTI';

  const parsedSegments: ParsedFlightSegmentRef[] = [];
  const flightNumbers = sectorSegments
    .map((s) => {
      const c = String(s.carrier?.code || '').trim().toUpperCase();
      const n = String(s.code || '').trim();
      const orig = String(s.source?.station?.code || '').trim().toUpperCase();
      const dst = String(s.destination?.station?.code || '').trim().toUpperCase();
      const depDate = String(s.source?.localTime || '').slice(0, 10);
      if (orig && /^\d{4}-\d{2}-\d{2}$/.test(depDate) && dst && c && n) {
        parsedSegments.push({
          originIata: orig,
          departureDate: depDate,
          destIata: dst,
          carrierCode: c,
          flightNumber: n,
        });
      }
      return c && n ? `${c} ${n}` : '';
    })
    .filter(Boolean);
  const flightNumber = flightNumbers.length > 0 ? flightNumbers.join(' + ') : `${carrierCode} —`;

  const firstSeg = sectorSegments[0];
  const lastSeg = sectorSegments[sectorSegments.length - 1];
  const originIata = String(firstSeg.source?.station?.code || fallbackOrigin).trim().toUpperCase();
  const destinationIata = String(lastSeg.destination?.station?.code || fallbackDest)
    .trim()
    .toUpperCase();
  const departureTime = formatKiwiLocalTime(firstSeg.source?.localTime);
  const arrivalTime = `${formatKiwiLocalTime(lastSeg.destination?.localTime)}${computeIsoLocalDayOffsetSuffix(firstSeg.source?.localTime, lastSeg.destination?.localTime)}`;
  const sectorDurationSec = Number(sector?.duration || 0);
  const durationMinutes =
    sectorDurationSec > 0
      ? Math.round(sectorDurationSec / 60)
      : Math.round(sectorSegments.reduce((acc, s) => acc + Number(s.duration || 0), 0) / 60);
  const stops = Math.max(0, sectorSegments.length - 1);
  const stopAirports = sectorSegments
    .slice(0, -1)
    .map((s) => String(s.destination?.station?.code || '').trim().toUpperCase())
    .filter(Boolean);

  return {
    originIata,
    destinationIata,
    carrierCode,
    carrierCodes,
    airlineNames: airlineNames.length > 0 ? airlineNames : [carrierCode],
    isMultiAirline,
    flightNumber,
    departureTime,
    arrivalTime,
    durationMinutes,
    stops,
    stopAirports,
    segments: parsedSegments.length > 0 ? parsedSegments : undefined,
  };
}

// Layer 3: Alternative Provider Fallback (Kiwi / Skypicker Public GraphQL, BRL)
async function fetchFlightsViaKiwiFallback(
  opts: FlightSearchLegOpts,
): Promise<LiveFlightsCachePayload | null> {
  const isRT = opts.tripType === 'roundtrip' && Boolean(opts.returnDate);
  const kiwiCabin =
    opts.cabinClass === 'Executiva'
      ? 'BUSINESS'
      : opts.cabinClass === 'Econômica Premium'
        ? 'ECONOMY_PREMIUM'
        : 'ECONOMY';

  const featureName = isRT ? 'SearchReturnItinerariesQuery' : 'SearchOneWayItinerariesQuery';
  const query = isRT
    ? `query SearchReturnItinerariesQuery($search: SearchReturnInput, $filter: ItinerariesFilterInput, $options: ItinerariesOptionsInput) {
        returnItineraries(search: $search, filter: $filter, options: $options) {
          __typename
          ... on Itineraries {
            itineraries {
              ... on ItineraryReturn {
                id
                price { amount }
                duration
                bookingOptions {
                  edges {
                    node {
                      bookingUrl
                      price { amount }
                    }
                  }
                }
                outbound {
                  duration
                  sectorSegments {
                    segment {
                      code
                      carrier { code name }
                      source { localTime station { code } }
                      destination { localTime station { code } }
                      duration
                    }
                  }
                }
                inbound {
                  duration
                  sectorSegments {
                    segment {
                      code
                      carrier { code name }
                      source { localTime station { code } }
                      destination { localTime station { code } }
                      duration
                    }
                  }
                }
              }
            }
          }
        }
      }`
    : `query SearchOneWayItinerariesQuery($search: SearchOnewayInput, $filter: ItinerariesFilterInput, $options: ItinerariesOptionsInput) {
        onewayItineraries(search: $search, filter: $filter, options: $options) {
          __typename
          ... on Itineraries {
            itineraries {
              ... on ItineraryOneWay {
                id
                price { amount }
                duration
                bookingOptions {
                  edges {
                    node {
                      bookingUrl
                      price { amount }
                    }
                  }
                }
                sector {
                  duration
                  sectorSegments {
                    segment {
                      code
                      carrier { code name }
                      source { localTime station { code } }
                      destination { localTime station { code } }
                      duration
                    }
                  }
                }
              }
            }
          }
        }
      }`;

  const itineraryInput: Record<string, unknown> = {
    source: {ids: [`Station:airport:${opts.originIata}`]},
    destination: {ids: [`Station:airport:${opts.destIata}`]},
    outboundDepartureDate: {
      start: `${opts.departureDate}T00:00:00`,
      end: `${opts.departureDate}T23:59:59`,
    },
  };
  if (isRT && opts.returnDate) {
    itineraryInput.inboundDepartureDate = {
      start: `${opts.returnDate}T00:00:00`,
      end: `${opts.returnDate}T23:59:59`,
    };
  }

  const filterInput: Record<string, unknown> = isRT
    ? {
        limit: 20,
        allowReturnFromDifferentCity: false,
        allowChangeInboundDestination: false,
        allowChangeInboundSource: false,
      }
    : {limit: 20};

  try {
    console.log(
      `[Flights Cascade] Layer 3 (Kiwi/Skypicker GraphQL) querying ${opts.originIata}->${opts.destIata} dep=${opts.departureDate} ret=${opts.returnDate || 'OW'} pax=${opts.passengers} cabin=${kiwiCabin}`,
    );
    const resp = await fetch(
      `https://api.skypicker.com/umbrella/v2/graphql?featureName=${featureName}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': GOOGLE_FLIGHTS_USER_AGENTS[0],
          'Accept-Language': 'pt-BR,pt;q=0.9',
        },
        body: JSON.stringify({
          query,
          variables: {
            search: {
              itinerary: itineraryInput,
              passengers: {adults: opts.passengers, children: 0, infants: 0},
              cabinClass: {cabinClass: kiwiCabin, applyMixedClasses: false},
            },
            filter: filterInput,
            options: {
              currency: 'BRL',
              locale: 'br',
              partner: 'skypicker',
              sortBy: 'PRICE',
              storeSearch: false,
            },
          },
        }),
        signal: AbortSignal.timeout(12_000),
      },
    );

    if (!resp.ok) {
      console.warn(`[Flights Cascade] Layer 3 (Kiwi/Skypicker) HTTP ${resp.status}`);
      return null;
    }

    const json = (await resp.json()) as {
      data?: {
        returnItineraries?: {itineraries?: KiwiItineraryNode[]};
        onewayItineraries?: {itineraries?: KiwiItineraryNode[]};
      };
    };
    const rawList = isRT
      ? json?.data?.returnItineraries?.itineraries || []
      : json?.data?.onewayItineraries?.itineraries || [];

    const flights: ParsedLiveFlight[] = [];
    const seenKeys = new Set<string>();
    const rawPriceSamples: Array<Record<string, unknown>> = [];

    for (const item of rawList) {
      const rawItemPrice = Number(item?.price?.amount || 0);
      const bookingOptionPrices = (item.bookingOptions?.edges || [])
        .map((e) => Number(e?.node?.price?.amount || 0))
        .filter((n) => Number.isFinite(n) && n > 0);
      const primaryBookingPrice = bookingOptionPrices[0] || 0;
      const priceBrl = Math.round(
        primaryBookingPrice > 0 ? Math.max(rawItemPrice, primaryBookingPrice) : rawItemPrice,
      );
      if (!Number.isFinite(priceBrl) || priceBrl <= 0) continue;

      const primarySector = isRT ? item.outbound : item.sector;
      const outLeg = parseKiwiSectorToLeg(primarySector, opts.originIata, opts.destIata);
      if (!outLeg) continue;

      const inLeg = isRT
        ? parseKiwiSectorToLeg(item.inbound, opts.destIata, opts.originIata)
        : null;

      const allCarrierCodes = Array.from(
        new Set([...outLeg.carrierCodes, ...(inLeg ? inLeg.carrierCodes : [])]),
      );
      const allAirlineNames = Array.from(
        new Set([...outLeg.airlineNames, ...(inLeg ? inLeg.airlineNames : [])]),
      );
      const isMultiAirline = allCarrierCodes.length > 1;
      const carrierCode = outLeg.carrierCode || allCarrierCodes[0] || 'MULTI';

      const kiwiDeepLink = normalizeKiwiBookingUrl(
        item.bookingOptions?.edges?.[0]?.node?.bookingUrl,
      );

      const returnLeg: ParsedLiveReturnLeg | undefined = inLeg
        ? {
            originIata: inLeg.originIata,
            destinationIata: inLeg.destinationIata,
            carrierCode: inLeg.carrierCode,
            airlineNames: inLeg.airlineNames,
            isMultiAirline: inLeg.isMultiAirline,
            flightNumber: inLeg.flightNumber,
            departureTime: inLeg.departureTime,
            arrivalTime: inLeg.arrivalTime,
            durationMinutes: inLeg.durationMinutes,
            stops: inLeg.stops,
            stopAirports: inLeg.stopAirports,
            segments: inLeg.segments,
          }
        : undefined;

      const dedupeKey = `${carrierCode}|${outLeg.flightNumber}|${outLeg.departureTime}|${returnLeg?.flightNumber || ''}|${returnLeg?.departureTime || ''}|${priceBrl}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      if (rawPriceSamples.length < 5) {
        rawPriceSamples.push({
          rawItemPrice: item?.price,
          rawBookingOptionPrices: bookingOptionPrices,
          resolvedTotalBrl: priceBrl,
          outbound: `${outLeg.flightNumber} (${outLeg.departureTime}->${outLeg.arrivalTime})`,
          inbound: returnLeg
            ? `${returnLeg.flightNumber} (${returnLeg.departureTime}->${returnLeg.arrivalTime})`
            : null,
          isMultiAirline,
        });
      }

      flights.push({
        carrierCode,
        airlineNames: allAirlineNames.length > 0 ? allAirlineNames : [carrierCode],
        isMultiAirline,
        flightNumber: outLeg.flightNumber,
        departureTime: outLeg.departureTime,
        arrivalTime: outLeg.arrivalTime,
        durationMinutes: outLeg.durationMinutes,
        stops: outLeg.stops,
        stopAirports: outLeg.stopAirports,
        priceBrl,
        kiwiDeepLink,
        segments: outLeg.segments,
        returnLeg,
      });
    }

    flights.sort((a, b) => a.priceBrl - b.priceBrl);

    if (rawPriceSamples.length > 0) {
      console.log(
        `[Flights RawPrice Kiwi] ${JSON.stringify({
          route: `${opts.originIata}->${opts.destIata}`,
          tripType: opts.tripType,
          passengers: opts.passengers,
          samples: rawPriceSamples,
        })}`,
      );
    }

    if (flights.length > 0) {
      const nowIso = new Date().toISOString();
      console.log(
        `[Flights Cascade] Layer 3 (Kiwi/Skypicker) SUCCESS route=${opts.originIata}->${opts.destIata} flights=${flights.length} minBrl=${flights[0].priceBrl}`,
      );
      return {
        flights,
        historyPoints: [],
        fetchedAt: nowIso,
        providerSource: 'kiwi_fallback',
        isAlternativeProvider: true,
        stale: false,
        cachedAt: nowIso,
      };
    }

    console.warn(
      `[Flights Cascade] Layer 3 (Kiwi/Skypicker) returned 0 flights for ${opts.originIata}->${opts.destIata}`,
    );
  } catch (err) {
    console.warn(
      `[Flights Cascade] Layer 3 (Kiwi/Skypicker) error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return null;
}

async function runFlightFallbackCascade(
  opts: FlightSearchLegOpts,
  cacheKey: string,
  cached: FlightCacheEntry | undefined,
  triggerReason: string,
  primaryError: FlightProviderError | null,
  inFlightKiwiPromise?: Promise<LiveFlightsCachePayload | null>,
): Promise<LiveFlightsCachePayload> {
  const hasUsableCache = Boolean(cached && cached.data.flights.length > 0);
  const hasProxy = Boolean((process.env.FLIGHTS_PROXY_URL || '').trim());

  // Ensure Kiwi GraphQL is already in flight while optional proxy runs (if configured)
  const kiwiPromise = inFlightKiwiPromise || fetchFlightsViaKiwiFallback(opts);

  // Layer 2: Optional Cloudflare Worker IP Relay (FLIGHTS_PROXY_URL)
  if (hasProxy) {
    const proxyPayload = await fetchGoogleFlightsViaProxy(opts);
    if (proxyPayload && proxyPayload.flights.length > 0) {
      kiwiPromise.catch(() => null);
      saveFlightPayloadToCache(cacheKey, proxyPayload);
      return proxyPayload;
    }
  }

  // Layer 3: Alternative Provider Fallback (Kiwi / Skypicker Public GraphQL) — already running in parallel!
  const kiwiPayload = await kiwiPromise;
  if (kiwiPayload && kiwiPayload.flights.length > 0) {
    saveFlightPayloadToCache(cacheKey, kiwiPayload);
    return kiwiPayload;
  }

  // Layer 4: Stale-if-error cache fallback (even if expired)
  if (hasUsableCache) {
    const activeCooldown = getGoogleFlightsCooldownInfo();
    console.warn(
      `[Flights Cache] Stale-if-error fallback after cascade for ${opts.originIata}->${opts.destIata} (reason=${triggerReason}, cachedAt=${cached!.cachedAt}, flights=${cached!.data.flights.length})`,
    );
    return buildStalePayloadFromCache(cached!, triggerReason, activeCooldown);
  }

  if (primaryError) {
    throw primaryError;
  }

  // Only reach here if Google HTML returned 0 flights without error AND all fallback layers also returned 0 flights
  const nowIso = new Date().toISOString();
  return {
    flights: [],
    historyPoints: [],
    fetchedAt: nowIso,
    providerSource: 'google_html',
    isAlternativeProvider: false,
    stale: false,
    cachedAt: nowIso,
  };
}

async function fetchLiveGoogleFlights(opts: FlightSearchLegOpts): Promise<LiveFlightsCachePayload> {
  const cacheKey = `v2|${opts.originIata}|${opts.destIata}|${opts.departureDate}|${opts.returnDate || ''}|${opts.tripType}|${opts.passengers}|${opts.cabinClass}`;
  const nowMs = Date.now();
  const cached = flightLiveCache.get(cacheKey);
  const hasUsableCache = Boolean(cached && cached.data.flights.length > 0);
  const cooldown = getGoogleFlightsCooldownInfo(nowMs);

  // 0. Fresh cache hit (15 min TTL) when not explicitly forcing a live refresh
  if (!opts.forceRefresh && hasUsableCache && cached!.expiresAt > nowMs) {
    console.log(
      `[Flights GoogleVoos] Cache HIT (fresh 15m, source=${cached!.data.providerSource || 'google_html'}) ${opts.originIata}->${opts.destIata} (${opts.departureDate}${opts.returnDate ? ` / ${opts.returnDate}` : ''}): ${cached!.data.flights.length} voos`,
    );
    return {
      ...cached!.data,
      stale: false,
      cachedAt: cached!.cachedAt,
      ...(cooldown.active
        ? {cooldownUntil: cooldown.untilIso, cooldownRemainingSec: cooldown.remainingSec}
        : {}),
    };
  }

  // Anti-block circuit breaker active for direct Render->Google HTML:
  // Bypass direct Google HTML and immediately resolve Proxy (if set) / Kiwi GraphQL / Stale Cache
  if (cooldown.active) {
    console.warn(
      `[Flights Cooldown] Active (${cooldown.remainingSec}s left, reason=${cooldown.reason}) — bypassing direct Google HTML and running Kiwi/Proxy cascade for ${opts.originIata}->${opts.destIata}`,
    );
    const waitLabel = formatCooldownRemainingPtBr(cooldown.remainingSec);
    const cooldownErr = new FlightProviderError({
      httpStatus: 503,
      code: 'GOOGLE_BOT_CHALLENGE',
      isAvailabilityNotice: true,
      cooldownUntil: cooldown.untilIso,
      retryAfterSec: cooldown.remainingSec,
      message: `O Google Voos limitou temporariamente novas consultas deste servidor. Novas buscas diretas serão liberadas em ${waitLabel}.`,
      detail: `cooldownActive=true reason=${cooldown.reason} remainingSec=${cooldown.remainingSec}`,
    });
    return await runFlightFallbackCascade(
      opts,
      cacheKey,
      cached,
      cooldown.reason || 'GOOGLE_BOT_CHALLENGE',
      cooldownErr,
    );
  }

  // Launch Kiwi GraphQL in parallel with the single direct Google HTML attempt:
  // if Google succeeds, use Google; if Google blocks/fails/empty, deliver Kiwi immediately with zero extra delay.
  const parallelKiwiPromise = fetchFlightsViaKiwiFallback(opts).catch(() => null);

  const primaryUrl = buildGoogleFlightsTfsUrl(opts);
  const headers: Record<string, string> = {
    'User-Agent': GOOGLE_FLIGHTS_USER_AGENTS[0],
    'Accept-Language': 'pt-BR,pt;q=0.9',
  };

  let lastError: FlightProviderError | null = null;
  let sawEmptyZeroFlightsHtml = false;

  let resp: Response | null = null;
  try {
    resp = await fetch(primaryUrl, {
      headers,
      signal: AbortSignal.timeout(8_000),
    });
  } catch (netErr) {
    const errMsg = netErr instanceof Error ? netErr.message : String(netErr);
    console.error(
      `[Flights GoogleVoos] Network/Timeout route=${opts.originIata}->${opts.destIata} dates=${opts.departureDate}/${opts.returnDate || 'OW'}: ${errMsg}`,
    );
    lastError = new FlightProviderError({
      httpStatus: 504,
      code: 'UPSTREAM_TIMEOUT',
      message: `Tempo esgotado ou erro de rede ao consultar o Google Voos (${errMsg}). Tente novamente.`,
      detail: errMsg,
    });
  }

  if (resp) {
    const html = await resp.text();
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const pageTitle = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '(sem título)';

    console.log(
      `[Flights GoogleVoos] HTTP=${resp.status} route=${opts.originIata}->${opts.destIata} dep=${opts.departureDate} ret=${opts.returnDate || 'OW'} pax=${opts.passengers} cabin=${opts.cabinClass} bytes=${html.length} title="${pageTitle}" finalUrl="${resp.url.slice(0, 110)}"`,
    );

    if (!resp.ok) {
      const bodyPreview = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 260);
      console.error(`[Flights GoogleVoos] Non-OK HTTP ${resp.status} preview: ${bodyPreview}`);
      const isBlockedHttp = resp.status === 429 || resp.status === 403;
      const tripped = isBlockedHttp ? tripGoogleFlightsCooldown(`HTTP_${resp.status}`) : null;
      lastError = new FlightProviderError({
        httpStatus: resp.status === 429 ? 429 : resp.status === 403 ? 503 : 502,
        code: `HTTP_${resp.status}`,
        isAvailabilityNotice: isBlockedHttp,
        cooldownUntil: tripped?.cooldownUntilIso,
        retryAfterSec: tripped?.remainingSec,
        message: isBlockedHttp
          ? `O Google Voos limitou temporariamente as requisições (HTTP ${resp.status}). Aguarde ${formatCooldownRemainingPtBr(tripped!.remainingSec)} antes de consultar novamente.`
          : `O provedor Google Voos retornou HTTP ${resp.status} ao consultar ${opts.originIata} → ${opts.destIata}.`,
        detail: bodyPreview,
      });
    } else {
      const isBotChallenge =
        /\/sgsync\b/i.test(resp.url) ||
        /<title>\s*Verifying\.\.\.\s*<\/title>/i.test(html) ||
        /Verifying your request|Please wait while we verify your session/i.test(html) ||
        (html.length < 150_000 && /SG_SS/i.test(html) && !html.includes('AF_initDataCallback'));

      const isConsentWall =
        !isBotChallenge &&
        (/consent\.google\./i.test(resp.url) ||
          (/Before you continue to Google|Antes de continuar no Google/i.test(html) &&
            !html.includes('AF_initDataCallback')));

      if (isBotChallenge) {
        console.warn(
          `[Flights GoogleVoos] Bot verification challenge detected (bytes=${html.length}, title="${pageTitle}", url="${resp.url.slice(0, 90)}")`,
        );
        const tripped = tripGoogleFlightsCooldown('GOOGLE_BOT_CHALLENGE');
        lastError = new FlightProviderError({
          httpStatus: 503,
          code: 'GOOGLE_BOT_CHALLENGE',
          isAvailabilityNotice: true,
          cooldownUntil: tripped.cooldownUntilIso,
          retryAfterSec: tripped.remainingSec,
          message: `O Google Voos limitou novas consultas temporariamente para o servidor. Aguarde ${formatCooldownRemainingPtBr(tripped.remainingSec)} antes de tentar novamente.`,
          detail: `title="${pageTitle}", bytes=${html.length}`,
        });
      } else if (isConsentWall) {
        console.warn(
          `[Flights GoogleVoos] Consent wall detected (url=${resp.url.slice(0, 100)})`,
        );
        const tripped = tripGoogleFlightsCooldown('GOOGLE_CONSENT_WALL');
        lastError = new FlightProviderError({
          httpStatus: 503,
          code: 'GOOGLE_CONSENT_WALL',
          isAvailabilityNotice: true,
          cooldownUntil: tripped.cooldownUntilIso,
          retryAfterSec: tripped.remainingSec,
          message: `O Google Voos exibiu uma verificação temporária para o servidor. Aguarde ${formatCooldownRemainingPtBr(tripped.remainingSec)} antes de tentar novamente.`,
          detail: `url=${resp.url.slice(0, 120)}`,
        });
      } else {
        const extracted = extractGoogleFlightsPayload(html);
        console.log(
          `[Flights GoogleVoos] Parsed callbacks=[${extracted.callbackKeys.join(',')}] hasData=${Boolean(extracted.data)} errorResponseCode=${extracted.errorResponseCode ?? 'none'} grpcCode=${extracted.errorGrpcCode ?? 'none'}`,
        );

        if (extracted.errorResponseCode !== null) {
          const depBr = formatIsoDatePtBr(opts.departureDate);
          const retBr = opts.returnDate ? formatIsoDatePtBr(opts.returnDate) : '';
          const todayIso = getTodayBrasiliaIsoDate();
          const daysAhead = daysBetweenIsoDates(todayIso, opts.returnDate || opts.departureDate);
          const isPastDate = extracted.errorResponseCode === 2 || extracted.errorGrpcCode === 2;
          const isCode13 = extracted.errorResponseCode === 13 || extracted.errorGrpcCode === 13;
          const isOutOfHorizon =
            extracted.errorResponseCode === 3 || extracted.errorGrpcCode === 3 || daysAhead > 330;

          console.warn(
            `[Flights GoogleVoos] Provider ErrorResponse code=${extracted.errorResponseCode} grpcCode=${extracted.errorGrpcCode} dep=${opts.departureDate} ret=${opts.returnDate || 'OW'} daysAhead=${daysAhead} preview=${extracted.errorResponsePreview}`,
          );

          if (isPastDate) {
            throw new FlightProviderError({
              httpStatus: 422,
              code: 'GOOGLE_DATE_IN_PAST',
              isAvailabilityNotice: true,
              message: `A data selecionada (${depBr}${retBr ? ` – ${retBr}` : ''}) está no passado. Escolha uma data futura para consultar tarifas ao vivo.`,
              detail: extracted.errorResponsePreview,
            });
          }

          if (isCode13) {
            lastError = new FlightProviderError({
              httpStatus: 422,
              code: 'GOOGLE_DATE_UNAVAILABLE',
              isAvailabilityNotice: true,
              message: `As tarifas ao vivo para ${opts.originIata} → ${opts.destIata} em ${depBr}${retBr ? ` – ${retBr}` : ''} ainda não estão disponíveis ou excedem o limite de consulta ao vivo do Google Voos (cerca de 11 meses de antecedência). Experimente uma data um pouco mais próxima ou tente novamente em instantes.`,
              detail: `providerCode=13 daysAhead=${daysAhead} ${extracted.errorResponsePreview || ''}`.trim(),
            });
          } else if (isOutOfHorizon) {
            lastError = new FlightProviderError({
              httpStatus: 422,
              code: 'GOOGLE_DATE_OUT_OF_HORIZON',
              isAvailabilityNotice: true,
              message: `As tarifas para ${depBr}${retBr ? ` – ${retBr}` : ''} ainda não foram liberadas para consulta ao vivo. As companhias aéreas costumam publicar voos com até ~11 meses (330 dias) de antecedência — experimente uma data mais próxima.`,
              detail: `providerCode=${extracted.errorResponseCode} daysAhead=${daysAhead} ${extracted.errorResponsePreview || ''}`.trim(),
            });
          } else {
            lastError = new FlightProviderError({
              httpStatus: daysAhead > 300 ? 422 : 502,
              code: daysAhead > 300 ? 'GOOGLE_DATE_UNAVAILABLE' : 'GOOGLE_UPSTREAM_UNAVAILABLE',
              isAvailabilityNotice: daysAhead > 300,
              message:
                daysAhead > 300
                  ? `As tarifas ao vivo para ${opts.originIata} → ${opts.destIata} em ${depBr}${retBr ? ` – ${retBr}` : ''} ainda não estão disponíveis para essa antecedência. Experimente uma data mais próxima.`
                  : `O Google Voos não conseguiu retornar tarifas ao vivo agora para ${opts.originIata} → ${opts.destIata} em ${depBr}. Tente novamente em alguns instantes.`,
              detail: `providerCode=${extracted.errorResponseCode} ${extracted.errorResponsePreview || ''}`.trim(),
            });
          }
        } else if (!extracted.data) {
          const bodyPreview = html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 260);
          console.warn(
            `[Flights GoogleVoos] No ds:1 payload extracted (bytes=${html.length}, keys=[${extracted.callbackKeys.join(',')}], text="${bodyPreview}")`,
          );
          lastError = new FlightProviderError({
            httpStatus: 502,
            code: 'GOOGLE_PAYLOAD_MISSING',
            message:
              'O Google Voos respondeu sem o bloco de tarifas ao vivo (ds:1 ausente). Pode haver bloqueio temporário ou mudança de layout — tente novamente.',
            detail: `title="${pageTitle}", bytes=${html.length}, keys=[${extracted.callbackKeys.join(',')}]`,
          });
        } else {
          const parsedCandidate = parseGoogleFlightsDataArray(extracted.data, {
            route: `${opts.originIata}->${opts.destIata}`,
            tripType: opts.tripType,
            passengers: opts.passengers,
            stage: 'GoogleStep1',
          });
          console.log(
            `[Flights GoogleVoos] Extracted route=${opts.originIata}->${opts.destIata} dep=${opts.departureDate} ret=${opts.returnDate || 'OW'} bestRaw=${parsedCandidate.bestRawCount} otherRaw=${parsedCandidate.otherRawCount} parsedFlights=${parsedCandidate.flights.length} minBrl=${parsedCandidate.flights[0]?.priceBrl ?? 0}`,
          );

          if (parsedCandidate.flights.length > 0) {
            resetGoogleFlightsCooldown();
            const nowIso = new Date().toISOString();
            const payload: LiveFlightsCachePayload = {
              flights: parsedCandidate.flights,
              historyPoints: parsedCandidate.historyPoints,
              typicalPriceLow: parsedCandidate.typicalPriceLow,
              typicalPriceHigh: parsedCandidate.typicalPriceHigh,
              fetchedAt: nowIso,
              providerSource: 'google_html',
              isAlternativeProvider: false,
              stale: false,
              cachedAt: nowIso,
            };
            const enrichedPayload = await enrichGoogleRoundTripOffers(
              opts,
              payload,
              false,
              parallelKiwiPromise,
            );
            saveFlightPayloadToCache(cacheKey, enrichedPayload);
            return enrichedPayload;
          }

          sawEmptyZeroFlightsHtml = true;
          console.warn(
            `[Flights GoogleVoos] ds:1 returned 0 parsed flights for ${opts.originIata}->${opts.destIata} — immediately delivering parallel Kiwi fallback`,
          );
        }
      }
    }
  }

  // Immediate fallback to parallel Kiwi GraphQL (and optional FLIGHTS_PROXY_URL / Stale Cache)
  const triggerReason =
    lastError?.code || (sawEmptyZeroFlightsHtml ? 'GOOGLE_EMPTY_RESULTS' : 'GOOGLE_FETCH_FAILED');
  console.warn(
    `[Flights Cascade] Direct Google HTML yielded no flights (${triggerReason}) for ${opts.originIata}->${opts.destIata} — resolving parallel Kiwi/Proxy fallback`,
  );

  return await runFlightFallbackCascade(
    opts,
    cacheKey,
    cached,
    triggerReason,
    lastError,
    parallelKiwiPromise,
  );
}

function suggestBestInternationalHub(domestic: Airport, foreign: Airport): Airport {
  const findHub = (code: string) =>
    BRAZILIAN_INTERNATIONAL_AIRPORTS.find((a) => a.iata === code) || BRAZILIAN_INTERNATIONAL_AIRPORTS[0];
  if (domestic.hasInternationalFlights) return domestic;

  const pickNearest = (codes: string[]): Airport => {
    const candidates = codes
      .map((c) => BRAZILIAN_INTERNATIONAL_AIRPORTS.find((a) => a.iata === c))
      .filter((a): a is Airport => Boolean(a));
    if (candidates.length === 0) return findHub('GRU');
    return candidates.sort((a, b) => calcHaversineKm(domestic, a) - calcHaversineKm(domestic, b))[0];
  };

  if (domestic.region === 'Nordeste') {
    if (['LIS', 'OPO', 'MAD', 'BCN', 'CDG', 'ORY'].includes(foreign.iata)) return pickNearest(['REC', 'FOR', 'SSA']);
    if (['MIA', 'MCO', 'FLL', 'PTY'].includes(foreign.iata)) return pickNearest(['FOR', 'REC', 'BSB', 'GRU']);
  } else if (domestic.region === 'Sul' && foreign.region === 'América do Sul') {
    return pickNearest(['POA', 'CWB', 'FLN', 'GRU']);
  } else if (
    domestic.region === 'Centro-Oeste' &&
    ['MIA', 'MCO', 'FLL', 'PTY', 'CUN', 'LIS', 'EZE', 'AEP', 'SCL', 'LIM', 'BOG'].includes(foreign.iata)
  ) {
    return findHub('BSB');
  } else if (domestic.region === 'Norte' && ['MIA', 'FLL', 'PTY', 'LIS'].includes(foreign.iata)) {
    return pickNearest(['MAO', 'BEL', 'BSB']);
  }
  return findHub('GRU');
}

export interface FlightsRouterDeps {
  getState: () => AppStateSnapshot;
  saveState: (next: AppStateSnapshot) => void;
  broadcast: (event: string, payload: unknown) => void;
  buildAffiliateUrl: (rawUrl: string, store?: StoreConfig | null) => string;
  dispatchOptionalWebhook: (webhookUrl: string, alert: AlertNotification) => Promise<boolean>;
}

export function registerFlightsRoutes(app: Express, deps: FlightsRouterDeps): void {
  app.post('/api/flights/compare', async (req, res) => {
    const state = deps.getState();
    const body = req.body || {};
    const scope: TravelScope = body.scope === 'international' ? 'international' : 'national';
    const originCode = String(body.originIata || (scope === 'national' ? 'VIX' : 'GRU')).trim().toUpperCase();
    const destCode = String(body.destinationIata || (scope === 'national' ? 'GRU' : 'LIS')).trim().toUpperCase();
    const rawHubInput = String(body.connectionHubIata || 'auto').trim().toUpperCase();
    const defaultDepIso = new Date(Date.now() + 21 * 86400000).toISOString().slice(0, 10);
    const normalizedDepartureInput = body.departureDate
      ? normalizeFlightIsoDate(body.departureDate)
      : defaultDepIso;
    const normalizedReturnInput = body.returnDate ? normalizeFlightIsoDate(body.returnDate) : undefined;
    const tripType: 'roundtrip' | 'oneway' | 'returnonly' =
      body.tripType === 'returnonly' ? 'returnonly' : body.tripType === 'oneway' ? 'oneway' : 'roundtrip';
    const googleTripType: 'roundtrip' | 'oneway' = tripType === 'roundtrip' ? 'roundtrip' : 'oneway';

    console.log(
      `[Flights Compare] Request payload: scope=${scope} origin=${originCode} dest=${destCode} tripType=${tripType} rawDep="${body.departureDate ?? ''}"->iso="${normalizedDepartureInput ?? 'INVALID'}" rawRet="${body.returnDate ?? ''}"->iso="${normalizedReturnInput ?? ''}" pax=${body.passengers ?? 1} cabin="${body.cabinClass ?? 'Econômica'}" avoidThirdParty=${body.avoidThirdParty !== false} forceRefresh=${body.forceRefresh === true}`,
    );

    if (!/^[A-Z]{3}$/.test(originCode) || !/^[A-Z]{3}$/.test(destCode)) {
      res.status(400).json({
        error: `Códigos IATA inválidos (origem="${originCode}", destino="${destCode}"). Use siglas de 3 letras como VIX e GIG.`,
        errorCode: 'INVALID_IATA',
      });
      return;
    }

    if (body.departureDate && !normalizedDepartureInput) {
      res.status(400).json({
        error: `Data de ida inválida ("${String(body.departureDate)}"). Use o formato YYYY-MM-DD (ex: 2027-05-06) ou DD/MM/AAAA.`,
        errorCode: 'INVALID_DEPARTURE_DATE',
      });
      return;
    }
    if (body.returnDate && !normalizedReturnInput) {
      res.status(400).json({
        error: `Data de volta inválida ("${String(body.returnDate)}"). Use o formato YYYY-MM-DD (ex: 2027-05-10) ou DD/MM/AAAA.`,
        errorCode: 'INVALID_RETURN_DATE',
      });
      return;
    }

    const departureDate =
      tripType === 'returnonly' && normalizedReturnInput
        ? normalizedReturnInput
        : normalizedDepartureInput || defaultDepIso;
    const effectiveReturnDate: string | undefined =
      googleTripType === 'roundtrip' ? normalizedReturnInput || undefined : undefined;
    const passengers = Math.max(1, Math.min(9, Number(body.passengers) || 1));
    const avoidThirdParty = body.avoidThirdParty !== false;
    const forceRefresh = body.forceRefresh === true;
    const cabinClass: FlightComparisonResult['cabinClass'] =
      body.cabinClass === 'Executiva' || body.cabinClass === 'Econômica Premium'
        ? body.cabinClass
        : 'Econômica';

    const {origin, destination} = resolveAirportPair(scope, originCode, destCode);
    if (!origin || !destination) {
      res.status(400).json({
        error:
          scope === 'international'
            ? 'Para voos internacionais, selecione uma rota entre qualquer aeroporto brasileiro e um destino internacional válido.'
            : 'Selecione aeroportos brasileiros válidos de origem e destino.',
        errorCode: 'AIRPORT_NOT_FOUND',
      });
      return;
    }
    if (origin.iata === destination.iata) {
      res.status(400).json({
        error: 'O aeroporto de origem e destino não podem ser iguais.',
        errorCode: 'SAME_ORIGIN_DEST',
      });
      return;
    }

    const compareCacheKey = [
      scope,
      origin.iata,
      destination.iata,
      rawHubInput || 'AUTO',
      tripType,
      departureDate,
      effectiveReturnDate || 'OW',
      passengers,
      cabinClass,
      avoidThirdParty ? '1' : '0',
    ].join('|');
    const compareRedisKey = `flights:compare:v1:${compareCacheKey}`;
    if (!forceRefresh) {
      const memCached = flightCompareResponseCache.get(compareCacheKey);
      if (memCached && memCached.expiresAt > Date.now()) {
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.json(memCached.data);
        return;
      }
      const redisCached = await getJsonCacheFromRedis<FlightComparisonResult>(compareRedisKey);
      if (redisCached && Array.isArray(redisCached.offers) && redisCached.offers.length > 0) {
        flightCompareResponseCache.set(compareCacheKey, {
          expiresAt: Date.now() + FLIGHT_COMPARE_RESPONSE_TTL_MS,
          data: redisCached,
        });
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.json(redisCached);
        return;
      }
    }

    const todayIso = getTodayBrasiliaIsoDate();
    if (departureDate < todayIso) {
      res.status(400).json({
        error: `A data selecionada (${formatIsoDatePtBr(departureDate)}) está no passado. Escolha uma data a partir de hoje (${formatIsoDatePtBr(todayIso)}).`,
        errorCode: 'DATE_IN_PAST',
      });
      return;
    }
    if (tripType === 'roundtrip' && !effectiveReturnDate) {
      res.status(400).json({
        error: 'Informe a data de volta para buscas de ida e volta.',
        errorCode: 'MISSING_RETURN_DATE',
      });
      return;
    }
    if (tripType === 'roundtrip' && effectiveReturnDate && effectiveReturnDate < departureDate) {
      res.status(400).json({
        error: 'A data de volta deve ser igual ou posterior à data de ida.',
        errorCode: 'RETURN_BEFORE_DEPARTURE',
      });
      return;
    }

    const brazilianEndpoint = scope === 'international' ? (origin.isBrazilian ? origin : destination) : undefined;
    const foreignEndpoint = scope === 'international' ? (origin.isBrazilian ? destination : origin) : undefined;
    const explicitHubCandidate =
      scope === 'international' && rawHubInput && rawHubInput !== 'AUTO'
        ? BRAZILIAN_INTERNATIONAL_AIRPORTS.find((a) => a.iata === rawHubInput)
        : undefined;
    const requestedHub =
      explicitHubCandidate && brazilianEndpoint && explicitHubCandidate.iata !== brazilianEndpoint.iata
        ? explicitHubCandidate
        : undefined;
    const needsConnectionHub =
      scope === 'international' &&
      Boolean(brazilianEndpoint && foreignEndpoint) &&
      (!brazilianEndpoint!.hasInternationalFlights || Boolean(requestedHub));

    let selectedHub: Airport | undefined = needsConnectionHub
      ? requestedHub || suggestBestInternationalHub(brazilianEndpoint!, foreignEndpoint!)
      : undefined;

    const distanceKm = selectedHub
      ? calcHaversineKm(origin, selectedHub) + calcHaversineKm(selectedHub, destination)
      : calcHaversineKm(origin, destination);

    const googleFlightsAllUrl = buildGoogleFlightsTfsUrl({
      originIata: origin.iata,
      destIata: destination.iata,
      departureDate,
      returnDate: effectiveReturnDate,
      tripType: googleTripType,
      passengers,
      cabinClass,
    });

    const travelStore = !avoidThirdParty
      ? state.stores.find(
          (s) =>
            s.active &&
            /decolar|skyscanner|kayak|maxmilhas|booking/i.test(s.domain),
        )
      : undefined;

    const buildFlightItineraryUrls = (
      legOriginIata: string,
      legDestIata: string,
      carrierCode: string,
      isMultiAirline: boolean,
      knownOfficialUrl: string,
      stopsCount: number,
      kiwiDeepLink?: string,
      outboundSegments?: ParsedFlightSegmentRef[],
      returnSegments?: ParsedFlightSegmentRef[],
    ) => {
      const origCode = legOriginIata.trim().toUpperCase();
      const destCode = legDestIata.trim().toUpperCase();
      const safePax = Math.max(1, Math.min(9, Number(passengers) || 1));
      const isRT = googleTripType === 'roundtrip' && Boolean(effectiveReturnDate);
      const [depY, depM, depD] = departureDate.split('-');
      const [retY, retM, retD] = effectiveReturnDate ? effectiveReturnDate.split('-') : ['', '', ''];
      const depDDMMYYYY = `${depD}-${depM}-${depY}`;
      const retDDMMYYYY = effectiveReturnDate ? `${retD}-${retM}-${retY}` : '';
      const depMMDDYYYY = `${depM}/${depD}/${depY}`;
      const retMMDDYYYY = effectiveReturnDate ? `${retM}/${retD}/${retY}` : '';
      const depDotDate = `${depD}.${depM}.${depY}`;
      const retDotDate = effectiveReturnDate ? `${retD}.${retM}.${retY}` : '';
      const depYYMMDD = departureDate.replace(/-/g, '').slice(2);
      const retYYMMDD = effectiveReturnDate ? effectiveReturnDate.replace(/-/g, '').slice(2) : '';

      const isBiz = cabinClass === 'Executiva';
      const isPrem = cabinClass === 'Econômica Premium';
      const hasFullSelection = Boolean(
        outboundSegments?.length && (!isRT || returnSegments?.length),
      );
      const rawUrl = buildGoogleFlightsTfsUrl({
        originIata: origCode,
        destIata: destCode,
        departureDate,
        returnDate: effectiveReturnDate,
        tripType: googleTripType,
        passengers: safePax,
        cabinClass,
        airlineCode: isMultiAirline ? undefined : carrierCode,
        outboundSegments,
        returnSegments: isRT ? returnSegments : undefined,
        bookingPage: hasFullSelection,
      });

      let officialUrl = knownOfficialUrl || rawUrl;
      let hasDirectAirlineDeepLink = false;

      if (!isMultiAirline) {
        if (carrierCode === 'LA') {
          const latamCabin = isBiz ? 'Business' : isPrem ? 'PremiumEconomy' : 'Economy';
          officialUrl = `https://www.latamairlines.com/br/pt/oferta-voos?origin=${origCode}&destination=${destCode}&outbound=${departureDate}T15%3A00%3A00.000Z${isRT && effectiveReturnDate ? `&inbound=${effectiveReturnDate}T15%3A00%3A00.000Z` : ''}&adt=${safePax}&chd=0&inf=0&trip=${isRT ? 'RT' : 'OW'}&cabin=${latamCabin}&redemption=false&sort=RECOMMENDED`;
          hasDirectAirlineDeepLink = true;
        } else if (carrierCode === 'G3') {
          officialUrl = `https://b2c.voegol.com.br/compra/busca-parceiros?pv=br&tipo=${isRT ? 'DF' : 'SO'}&de=${origCode}&para=${destCode}&ida=${depDDMMYYYY}${isRT && retDDMMYYYY ? `&volta=${retDDMMYYYY}` : ''}&ADT=${safePax}&CHD=0&INF=0&moeda=BRL`;
          hasDirectAirlineDeepLink = true;
        } else if (carrierCode === 'AD') {
          officialUrl = `https://www.voeazul.com.br/br/pt/home/selecao-voo?c[0].ds=${origCode}&c[0].as=${destCode}&c[0].std=${encodeURIComponent(depMMDDYYYY)}${isRT && retMMDDYYYY ? `&c[1].ds=${destCode}&c[1].as=${origCode}&c[1].std=${encodeURIComponent(retMMDDYYYY)}` : ''}&p[0].t=ADT&p[0].c=${safePax}&p[0].cp=false&f.dl=3&f.dr=3&cc=BRL`;
          hasDirectAirlineDeepLink = true;
        } else if (carrierCode === 'TP') {
          officialUrl = `https://booking.flytap.com/booking/flights/deeplink?market=BR&language=pt&origin=${origCode}&destination=${destCode}&depDate=${depDotDate}${isRT && retDotDate ? `&retDate=${retDotDate}` : ''}&adt=${safePax}&chd=0&inf=0&cabinClass=${isBiz ? 'C' : 'Y'}`;
          hasDirectAirlineDeepLink = true;
        } else if (carrierCode === 'H2') {
          officialUrl = `https://www.skyairline.com/brasil/flujo-de-compra/busqueda-de-vuelos?origin=${origCode}&destination=${destCode}&departureDate=${departureDate}${isRT && effectiveReturnDate ? `&returnDate=${effectiveReturnDate}` : ''}&adults=${safePax}`;
          hasDirectAirlineDeepLink = true;
        }
      }

      const validKiwiDeepLink =
        typeof kiwiDeepLink === 'string' && /^https?:\/\//i.test(kiwiDeepLink.trim())
          ? kiwiDeepLink.trim()
          : undefined;

      if (!avoidThirdParty && validKiwiDeepLink) {
        return {
          rawUrl,
          officialUrl,
          hasDirectAirlineDeepLink,
          partnerSearchUrl: validKiwiDeepLink,
          sourceLabel: 'Tarifa Real Ao Vivo · Reserva via Kiwi.com',
        };
      }

      if (avoidThirdParty || !travelStore) {
        return {
          rawUrl,
          officialUrl,
          hasDirectAirlineDeepLink,
          partnerSearchUrl: hasDirectAirlineDeepLink ? officialUrl : rawUrl,
          sourceLabel: hasDirectAirlineDeepLink
            ? 'Tarifa Real Ao Vivo · Seleção Direta na Cia'
            : 'Tarifa Real Ao Vivo · Reserva Direta Google Voos',
        };
      }

      const dom = travelStore.domain.toLowerCase();
      let partnerBaseUrl = `https://www.kayak.com.br/flights/${origCode}-${destCode}/${departureDate}${isRT && effectiveReturnDate ? `/${effectiveReturnDate}` : ''}/${isBiz ? 'business/' : isPrem ? 'premium/' : ''}${safePax}adults?sort=bestflight_a${!isMultiAirline ? `&fs=airlines=${carrierCode}${stopsCount === 0 ? ';stops=0' : ''}` : ''}`;
      if (dom.includes('decolar')) {
        partnerBaseUrl = `https://www.decolar.com/shop/flights/results/${isRT ? 'roundtrip' : 'oneway'}/${origCode}/${destCode}/${departureDate}${isRT && effectiveReturnDate ? `/${effectiveReturnDate}` : ''}/${safePax}/0/0`;
      } else if (dom.includes('skyscanner')) {
        partnerBaseUrl = `https://www.skyscanner.com.br/transporte/passagens-aereas/${origCode.toLowerCase()}/${destCode.toLowerCase()}/${depYYMMDD}/${isRT && retYYMMDD ? `${retYYMMDD}/` : ''}?adultsv2=${safePax}&cabinclass=${isBiz ? 'business' : isPrem ? 'premiumeconomy' : 'economy'}&rtn=${isRT ? '1' : '0'}${stopsCount === 0 ? '&preferdirects=true' : ''}`;
      } else if (dom.includes('booking')) {
        partnerBaseUrl = `https://flights.booking.com/flights/${origCode}.AIRPORT-${destCode}.AIRPORT/?type=${isRT ? 'ROUNDTRIP' : 'ONEWAY'}&adults=${safePax}&cabinClass=${isBiz ? 'BUSINESS' : isPrem ? 'PREMIUM_ECONOMY' : 'ECONOMY'}&depart=${departureDate}${isRT && effectiveReturnDate ? `&return=${effectiveReturnDate}` : ''}`;
      } else if (dom.includes('maxmilhas')) {
        partnerBaseUrl = `https://www.maxmilhas.com.br/busca-passagens-aereas/${isRT ? 'RT' : 'OW'}/${origCode}/${destCode}/${departureDate}${isRT && effectiveReturnDate ? `/${effectiveReturnDate}` : ''}/${safePax}/0/0/${isBiz ? 'EX' : 'EC'}`;
      }

      return {
        rawUrl,
        officialUrl,
        hasDirectAirlineDeepLink,
        partnerSearchUrl: deps.buildAffiliateUrl(partnerBaseUrl, travelStore),
        sourceLabel: `Tarifa Real Ao Vivo · ${travelStore.name}`,
      };
    };

    const mapReturnLegDetail = (
      rl: ParsedLiveReturnLeg | undefined,
      isNationalScope: boolean,
    ): FlightReturnLeg | undefined => {
      if (!rl) return undefined;
      const meta =
        (isNationalScope
          ? NATIONAL_AIRLINES.find((a) => a.code === rl.carrierCode)
          : INTERNATIONAL_AIRLINES.find((a) => a.code === rl.carrierCode)) ||
        AIRLINE_BY_CODE.get(rl.carrierCode);
      const airlineName = rl.isMultiAirline
        ? rl.airlineNames.join(' + ')
        : meta?.name || rl.airlineNames[0] || rl.carrierCode;
      const airlineAccent =
        meta?.accent || FALLBACK_COLORS[hashSeed(rl.carrierCode) % FALLBACK_COLORS.length];
      const stopLabel =
        rl.stops === 0
          ? 'Voo direto'
          : rl.stops === 1
            ? `1 parada${rl.stopAirports[0] ? ` (${rl.stopAirports[0]})` : ''}`
            : `${rl.stops} paradas${rl.stopAirports.length > 0 ? ` (${rl.stopAirports.join(' / ')})` : ''}`;
      return {
        originIata: rl.originIata,
        destinationIata: rl.destinationIata,
        airlineCode: rl.isMultiAirline ? 'MULTI' : rl.carrierCode,
        airlineName,
        airlineAccent,
        flightNumber: rl.flightNumber,
        aircraft: rl.aircraft,
        isMultiAirline: rl.isMultiAirline,
        departureTime: rl.departureTime,
        arrivalTime: rl.arrivalTime,
        durationMinutes: rl.durationMinutes || Math.round((distanceKm / 780) * 60) + 35,
        stops: rl.stops,
        stopLabel,
        stopAirports: rl.stopAirports,
      };
    };

    const mapSingleTicketOffer = (
      lf: ParsedLiveFlight,
      idx: number,
      hubTag?: Airport,
      fareUpdatedAt?: string,
    ): FlightFareOffer => {
      const {meta, airlineName, airlineAccent, stopLabel} = resolveAirlineDisplayMeta(lf, scope === 'national');
      const urls = buildFlightItineraryUrls(
        origin.iata,
        destination.iata,
        lf.carrierCode,
        lf.isMultiAirline,
        meta?.officialUrl || '',
        lf.stops,
        lf.kiwiDeepLink,
        lf.segments,
        lf.returnLeg?.segments,
      );
      const matchedHubCode =
        hubTag?.iata ||
        lf.stopAirports.find((code) => BRAZILIAN_INTERNATIONAL_AIRPORTS.some((h) => h.iata === code.toUpperCase()));
      const matchedHubObj = matchedHubCode
        ? BRAZILIAN_INTERNATIONAL_AIRPORTS.find((h) => h.iata === matchedHubCode.toUpperCase())
        : undefined;
      const mappedReturnLeg =
        googleTripType === 'roundtrip'
          ? mapReturnLegDetail(lf.returnLeg, scope === 'national')
          : undefined;

      return {
        id: `live-${lf.carrierCode}-${origin.iata}-${destination.iata}-${idx}`,
        airlineCode: lf.isMultiAirline ? 'MULTI' : lf.carrierCode,
        airlineName,
        airlineAccent,
        flightNumber: lf.flightNumber,
        aircraft: lf.aircraft,
        isMultiAirline: lf.isMultiAirline,
        departureTime: lf.departureTime,
        arrivalTime: lf.arrivalTime,
        durationMinutes: lf.durationMinutes || Math.round((distanceKm / 780) * 60) + 35,
        stops: lf.stops,
        stopLabel,
        returnLeg: mappedReturnLeg,
        cabinClass,
        baggageIncluded: meta?.baggage || (scope === 'national' ? '10kg mão + item pessoal' : 'Consulte franquia na tarifa'),
        priceCash: lf.priceBrl,
        taxIncluded: 0,
        roundTripTotal: lf.priceBrl,
        priceIncludesTaxes: true,
        priceUpdatedAt: fareUpdatedAt || new Date().toISOString(),
        milesEstimate: Math.round(lf.priceBrl * (scope === 'national' ? 19 : 24)),
        rawUrl: urls.rawUrl,
        officialUrl: urls.officialUrl,
        hasDirectAirlineDeepLink: urls.hasDirectAirlineDeepLink,
        affiliatePartnerUrl: urls.partnerSearchUrl,
        sourceLabel: matchedHubObj ? `Bilhete Único · Conexão em ${matchedHubObj.iata}` : urls.sourceLabel,
        isLiveVerified: true,
        connectionHubIata: matchedHubObj?.iata,
        connectionHubCity: matchedHubObj?.city,
        isSplitConnection: false,
      };
    };

    const buildLegDetail = (lf: ParsedLiveFlight, legOrigin: Airport, legDest: Airport, isNationalLeg: boolean): FlightLegDetail => {
      const {meta, airlineName, airlineAccent, stopLabel} = resolveAirlineDisplayMeta(lf, isNationalLeg);
      const urls = buildFlightItineraryUrls(
        legOrigin.iata,
        legDest.iata,
        lf.carrierCode,
        lf.isMultiAirline,
        meta?.officialUrl || '',
        lf.stops,
        lf.kiwiDeepLink,
        lf.segments,
        lf.returnLeg?.segments,
      );
      return {
        originIata: legOrigin.iata,
        originCity: legOrigin.city,
        destinationIata: legDest.iata,
        destinationCity: legDest.city,
        airlineCode: lf.isMultiAirline ? 'MULTI' : lf.carrierCode,
        airlineName,
        airlineAccent,
        flightNumber: lf.flightNumber,
        departureTime: lf.departureTime,
        arrivalTime: lf.arrivalTime,
        durationMinutes: lf.durationMinutes || Math.round((calcHaversineKm(legOrigin, legDest) / 780) * 60) + 35,
        stops: lf.stops,
        stopLabel,
        priceBrl: lf.priceBrl,
        rawUrl: urls.rawUrl,
        officialUrl: urls.officialUrl,
        hasDirectAirlineDeepLink: urls.hasDirectAirlineDeepLink,
        affiliatePartnerUrl: urls.partnerSearchUrl,
      };
    };

    const queryLeg = (fromIata: string, toIata: string) =>
      fetchLiveGoogleFlights({
        originIata: fromIata,
        destIata: toIata,
        departureDate,
        returnDate: effectiveReturnDate,
        tripType: googleTripType,
        passengers,
        cabinClass,
        forceRefresh,
      });

    let primaryLiveData: LiveFlightsCachePayload | null = null;
    let leg1Data: LiveFlightsCachePayload | null = null;
    let leg2Data: LiveFlightsCachePayload | null = null;

    if (needsConnectionHub && selectedHub) {
      const [directSettled, leg1Settled, leg2Settled] = await Promise.allSettled([
        queryLeg(origin.iata, destination.iata),
        queryLeg(origin.iata, selectedHub.iata),
        queryLeg(selectedHub.iata, destination.iata),
      ]);
      primaryLiveData = directSettled.status === 'fulfilled' ? directSettled.value : null;
      leg1Data = leg1Settled.status === 'fulfilled' ? leg1Settled.value : null;
      leg2Data = leg2Settled.status === 'fulfilled' ? leg2Settled.value : null;

      if (!requestedHub && selectedHub.iata !== 'GRU' && (!leg1Data?.flights.length || !leg2Data?.flights.length)) {
        const gruHub = BRAZILIAN_INTERNATIONAL_AIRPORTS.find((a) => a.iata === 'GRU');
        if (gruHub && gruHub.iata !== origin.iata && gruHub.iata !== destination.iata) {
          const [gruLeg1, gruLeg2] = await Promise.allSettled([
            queryLeg(origin.iata, gruHub.iata),
            queryLeg(gruHub.iata, destination.iata),
          ]);
          const g1 = gruLeg1.status === 'fulfilled' ? gruLeg1.value : null;
          const g2 = gruLeg2.status === 'fulfilled' ? gruLeg2.value : null;
          if (g1?.flights.length && g2?.flights.length) {
            selectedHub = gruHub;
            leg1Data = g1;
            leg2Data = g2;
          }
        }
      }

      if (!primaryLiveData && (!leg1Data || !leg2Data)) {
        const firstErr =
          directSettled.status === 'rejected'
            ? directSettled.reason
            : leg1Settled.status === 'rejected'
              ? leg1Settled.reason
              : leg2Settled.status === 'rejected'
                ? leg2Settled.reason
                : new Error('Falha ao consultar tarifas ao vivo.');
        const status = firstErr instanceof FlightProviderError ? firstErr.httpStatus : 502;
        const errorCode = firstErr instanceof FlightProviderError ? firstErr.code : 'FLIGHT_PROVIDER_ERROR';
        const detail = firstErr instanceof FlightProviderError ? firstErr.detail : undefined;
        const isAvailabilityNotice =
          firstErr instanceof FlightProviderError ? firstErr.isAvailabilityNotice : false;
        const cooldownInfo = getGoogleFlightsCooldownInfo();
        const cooldownUntil =
          (firstErr instanceof FlightProviderError ? firstErr.cooldownUntil : undefined) ||
          (cooldownInfo.active ? cooldownInfo.untilIso : undefined);
        const retryAfterSec =
          (firstErr instanceof FlightProviderError ? firstErr.retryAfterSec : undefined) ||
          (cooldownInfo.active ? cooldownInfo.remainingSec : undefined);
        console.error(
          `[Flights Compare] Failed (${status}/${errorCode}) ${origin.iata}->${destination.iata}: ${firstErr instanceof Error ? firstErr.message : String(firstErr)}`,
        );
        res.status(status).json({
          error:
            firstErr instanceof FlightProviderError
              ? firstErr.message
              : `Não foi possível carregar as tarifas reais agora (${firstErr instanceof Error ? firstErr.message : 'erro desconhecido'}). Tente novamente em alguns segundos.`,
          errorCode,
          isAvailabilityNotice,
          cooldownUntil,
          retryAfterSec,
          googleFlightsAllUrl,
          provider: 'Google Voos (Tarifas Ao Vivo)',
          detail,
        });
        return;
      }
    } else {
      try {
        primaryLiveData = await queryLeg(origin.iata, destination.iata);
      } catch (err) {
        const status = err instanceof FlightProviderError ? err.httpStatus : 502;
        const errorCode = err instanceof FlightProviderError ? err.code : 'FLIGHT_PROVIDER_ERROR';
        const detail = err instanceof FlightProviderError ? err.detail : undefined;
        const isAvailabilityNotice =
          err instanceof FlightProviderError ? err.isAvailabilityNotice : false;
        const cooldownInfo = getGoogleFlightsCooldownInfo();
        const cooldownUntil =
          (err instanceof FlightProviderError ? err.cooldownUntil : undefined) ||
          (cooldownInfo.active ? cooldownInfo.untilIso : undefined);
        const retryAfterSec =
          (err instanceof FlightProviderError ? err.retryAfterSec : undefined) ||
          (cooldownInfo.active ? cooldownInfo.remainingSec : undefined);
        console.error(
          `[Flights Compare] Failed (${status}/${errorCode}) ${origin.iata}->${destination.iata}: ${err instanceof Error ? err.message : String(err)}`,
        );
        res.status(status).json({
          error:
            err instanceof FlightProviderError
              ? err.message
              : `Não foi possível carregar as tarifas reais agora (${err instanceof Error ? err.message : 'erro desconhecido'}). Tente novamente em alguns segundos.`,
          errorCode,
          isAvailabilityNotice,
          cooldownUntil,
          retryAfterSec,
          googleFlightsAllUrl,
          provider: 'Google Voos (Tarifas Ao Vivo)',
          detail,
        });
        return;
      }
    }

    const offers: FlightFareOffer[] = [];
    if (primaryLiveData?.flights.length) {
      const primaryFareTs = primaryLiveData.cachedAt || primaryLiveData.fetchedAt;
      const mappedDirect = primaryLiveData.flights.map((lf, idx) =>
        mapSingleTicketOffer(lf, idx, requestedHub, primaryFareTs),
      );
      offers.push(
        ...(requestedHub
          ? mappedDirect.filter((_, i) =>
              primaryLiveData!.flights[i].stopAirports.some((code) => code.toUpperCase() === requestedHub.iata),
            )
          : mappedDirect),
      );
    }

    if (needsConnectionHub && selectedHub && leg1Data?.flights.length && leg2Data?.flights.length) {
      const pickTopDiverse = (flights: ParsedLiveFlight[], limit: number): ParsedLiveFlight[] => {
        const sorted = [...flights].sort((a, b) => a.priceBrl - b.priceBrl);
        const picked: ParsedLiveFlight[] = [];
        const seenCarrier = new Set<string>();
        for (const f of sorted) {
          if (!seenCarrier.has(f.carrierCode)) {
            picked.push(f);
            seenCarrier.add(f.carrierCode);
            if (picked.length >= limit) break;
          }
        }
        for (const f of sorted) {
          if (picked.length >= limit) break;
          if (!picked.includes(f)) picked.push(f);
        }
        return picked;
      };

      const topLeg1 = pickTopDiverse(leg1Data.flights, 3);
      const topLeg2 = pickTopDiverse(leg2Data.flights, 4);
      const leg1IsNational = origin.isBrazilian && selectedHub.isBrazilian;
      const leg2IsNational = selectedHub.isBrazilian && destination.isBrazilian;
      const splitCandidates: FlightFareOffer[] = [];
      let splitIdx = 0;

      for (const f1 of topLeg1) {
        for (const f2 of topLeg2) {
          const d1 = buildLegDetail(f1, origin, selectedHub, leg1IsNational);
          const d2 = buildLegDetail(f2, selectedHub, destination, leg2IsNational);
          const combinedPrice = d1.priceBrl + d2.priceBrl;
          const sameCarrier = d1.airlineCode === d2.airlineCode && d1.airlineCode !== 'MULTI';
          splitCandidates.push({
            id: `split-${origin.iata}-${selectedHub.iata}-${destination.iata}-${splitIdx++}`,
            airlineCode: sameCarrier ? d1.airlineCode : 'CONEX',
            airlineName: sameCarrier ? d1.airlineName : `${d1.airlineName} + ${d2.airlineName}`,
            airlineAccent: sameCarrier ? d1.airlineAccent : '#D97706',
            flightNumber: `${d1.flightNumber} + ${d2.flightNumber}`,
            isMultiAirline: !sameCarrier,
            departureTime: d1.departureTime,
            arrivalTime: d2.arrivalTime,
            durationMinutes: d1.durationMinutes + d2.durationMinutes + 150,
            stops: d1.stops + d2.stops + 1,
            stopLabel: `Conexão em ${selectedHub.iata} (${origin.iata} → ${selectedHub.iata} → ${destination.iata})`,
            cabinClass,
            baggageIncluded: '2 bilhetes separados · confira franquia por trecho',
            priceCash: combinedPrice,
            taxIncluded: 0,
            roundTripTotal: combinedPrice,
            priceIncludesTaxes: true,
            priceUpdatedAt: leg1Data.cachedAt || leg1Data.fetchedAt || new Date().toISOString(),
            milesEstimate: Math.round(combinedPrice * 22),
            rawUrl: d2.rawUrl,
            officialUrl: d2.officialUrl,
            hasDirectAirlineDeepLink: d2.hasDirectAirlineDeepLink,
            affiliatePartnerUrl: d2.affiliatePartnerUrl,
            sourceLabel: `2 Trechos Reais · Conexão em ${selectedHub.iata}`,
            isLiveVerified: true,
            connectionHubIata: selectedHub.iata,
            connectionHubCity: selectedHub.city,
            isSplitConnection: true,
            legs: [d1, d2],
          });
        }
      }
      splitCandidates.sort((a, b) => a.roundTripTotal - b.roundTripTotal);
      offers.push(...splitCandidates.slice(0, requestedHub ? 8 : 5));
    }

    offers.sort((a, b) => a.roundTripTotal - b.roundTripTotal);
    const totals = offers.map((o) => o.roundTripTotal);
    const lowestPrice = totals[0] || 0;
    const highestPrice = totals[totals.length - 1] || 0;
    const avgPrice = totals.length > 0 ? Math.round(totals.reduce((s, v) => s + v, 0) / totals.length) : 0;

    const historySource =
      primaryLiveData?.historyPoints.length
        ? primaryLiveData
        : !destination.isBrazilian && leg2Data?.historyPoints.length
          ? leg2Data
          : !origin.isBrazilian && leg1Data?.historyPoints.length
            ? leg1Data
            : primaryLiveData || leg2Data || leg1Data;

    const priceHistory: FlightPriceHistoryPoint[] = [];
    if (historySource?.historyPoints.length) {
      const recent = historySource.historyPoints.slice(-30);
      const step = recent.length > 15 ? 2 : 1;
      for (let i = 0; i < recent.length; i += step) {
        const pt = recent[i];
        priceHistory.push({
          date: new Date(pt.timestampMs).toLocaleDateString('pt-BR', {day: '2-digit', month: 'short'}),
          minPrice: pt.priceBrl,
          avgPrice: historySource.typicalPriceHigh
            ? Math.round((pt.priceBrl + historySource.typicalPriceHigh) / 2)
            : pt.priceBrl,
        });
      }
      if (lowestPrice > 0) {
        const lastLabel = new Date(recent[recent.length - 1].timestampMs).toLocaleDateString('pt-BR', {
          day: '2-digit',
          month: 'short',
        });
        if (priceHistory[priceHistory.length - 1]?.date !== lastLabel) {
          priceHistory.push({date: lastLabel, minPrice: lowestPrice, avgPrice: avgPrice || lowestPrice});
        } else if (priceHistory.length > 0) {
          priceHistory[priceHistory.length - 1].minPrice = lowestPrice;
        }
      }
    } else if (lowestPrice > 0) {
      priceHistory.push({
        date: new Date().toLocaleDateString('pt-BR', {day: '2-digit', month: 'short'}),
        minPrice: lowestPrice,
        avgPrice: avgPrice || lowestPrice,
      });
    }

    const daysAheadCheck = daysBetweenIsoDates(
      todayIso,
      effectiveReturnDate || departureDate,
    );
    const providerWarning =
      offers.length === 0 && daysAheadCheck > 325
        ? `A data escolhida está a ${daysAheadCheck} dias de antecedência. Companhias aéreas brasileiras costumam abrir tarifas com até ~330 dias (11 meses) de antecedência.`
        : undefined;

    const sourcePayloads = [primaryLiveData, leg1Data, leg2Data].filter(
      (p): p is LiveFlightsCachePayload => Boolean(p),
    );
    const isStaleResponse = sourcePayloads.some((p) => p.stale === true);
    const oldestCachedAt = sourcePayloads
      .map((p) => p.cachedAt || p.fetchedAt)
      .filter((v): v is string => Boolean(v))
      .sort()[0];
    const staleReason = sourcePayloads.find((p) => p.staleReason)?.staleReason;
    const activeCooldown = getGoogleFlightsCooldownInfo();
    const cooldownUntil =
      sourcePayloads.find((p) => p.cooldownUntil)?.cooldownUntil ||
      (activeCooldown.active ? activeCooldown.untilIso : undefined);
    const cooldownRemainingSec =
      sourcePayloads.find((p) => typeof p.cooldownRemainingSec === 'number')?.cooldownRemainingSec ||
      (activeCooldown.active ? activeCooldown.remainingSec : undefined);

    const resolvedSource: FlightProviderSource =
      sourcePayloads.find((p) => p.providerSource === 'kiwi_fallback')?.providerSource ||
      sourcePayloads.find((p) => p.providerSource === 'google_proxy')?.providerSource ||
      sourcePayloads.find((p) => p.providerSource === 'google_rpc')?.providerSource ||
      'google_html';
    const isAlternativeProvider =
      resolvedSource === 'kiwi_fallback' ||
      sourcePayloads.some((p) => p.isAlternativeProvider === true);
    const providerName = isStaleResponse
      ? isAlternativeProvider
        ? 'Kiwi / Skypicker (Cache Recente)'
        : 'Google Voos (Cache Recente)'
      : resolvedSource === 'kiwi_fallback'
        ? 'Kiwi / Skypicker (Fonte Alternativa)'
        : resolvedSource === 'google_proxy'
          ? 'Google Voos via Relay (Tarifas Ao Vivo)'
          : resolvedSource === 'google_rpc'
            ? 'Google Voos RPC (Tarifas Ao Vivo)'
            : 'Google Voos (Tarifas Ao Vivo)';

    const cappedOffers = offers.slice(0, MAX_FLIGHT_OFFERS_RESPONSE);
    const cappedHistory = Array.isArray(priceHistory)
      ? priceHistory.slice(-MAX_FLIGHT_HISTORY_POINTS)
      : [];

    const result: FlightComparisonResult = {
      scope,
      origin,
      destination,
      connectionHub: selectedHub,
      connectionMode: !needsConnectionHub ? 'direct_international' : requestedHub ? 'custom_hub' : 'auto_hub',
      recommendedHubIata: selectedHub?.iata,
      departureDate,
      returnDate:
        tripType === 'returnonly' ? departureDate : tripType === 'roundtrip' ? effectiveReturnDate : undefined,
      tripType,
      passengers,
      cabinClass,
      distanceKm,
      lowestPrice,
      avgPrice,
      highestPrice,
      typicalPriceLow: primaryLiveData?.typicalPriceLow,
      typicalPriceHigh: primaryLiveData?.typicalPriceHigh,
      bestAirlineName: cappedOffers[0]?.airlineName || '',
      offers: cappedOffers,
      priceHistory: cappedHistory,
      isLiveData: true,
      fetchedAt: oldestCachedAt || new Date().toISOString(),
      stale: isStaleResponse,
      cachedAt: oldestCachedAt || new Date().toISOString(),
      staleReason: isStaleResponse ? staleReason || 'GOOGLE_BOT_CHALLENGE' : undefined,
      cooldownUntil,
      cooldownRemainingSec,
      googleFlightsAllUrl,
      providerName,
      providerSource: resolvedSource,
      isAlternativeProvider,
      providerWarning,
      avoidThirdParty,
      totalBeforeThirdPartyFilter: offers.length,
      filteredOutByThirdPartyCount: 0,
    };

    if (cappedOffers.length > 0 && !isStaleResponse) {
      if (flightCompareResponseCache.size >= 120) {
        const oldestKey = flightCompareResponseCache.keys().next().value;
        if (oldestKey) flightCompareResponseCache.delete(oldestKey);
      }
      flightCompareResponseCache.set(compareCacheKey, {
        expiresAt: Date.now() + FLIGHT_COMPARE_RESPONSE_TTL_MS,
        data: result,
      });
      void setJsonCacheInRedis(compareRedisKey, result, FLIGHT_COMPARE_REDIS_TTL_SEC);
    }

    console.log(
      `[Flights Compare] Response OK route=${origin.iata}->${destination.iata} dep=${departureDate} ret=${effectiveReturnDate || 'OW'} offers=${cappedOffers.length}/${offers.length} lowestPrice=${lowestPrice} source=${resolvedSource} stale=${isStaleResponse} avoidThirdParty=${avoidThirdParty}`,
    );

    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(result);
  });

  app.post('/api/flights/live-search', async (req, res) => {
    if (!getGeminiClient()) {
      res.status(503).json({
        error:
          'A pesquisa ao vivo nos sites oficiais das companhias aéreas requer GEMINI_API_KEY configurada no painel Settings > Secrets.',
      });
      return;
    }

    const body = req.body || {};
    const scope: TravelScope = body.scope === 'international' ? 'international' : 'national';
    const originCode = String(body.originIata || (scope === 'national' ? 'VIX' : 'GRU')).toUpperCase();
    const destCode = String(body.destinationIata || (scope === 'national' ? 'GRU' : 'LIS')).toUpperCase();
    const rawDepartureDate = String(body.departureDate || new Date(Date.now() + 21 * 86400000).toISOString().slice(0, 10));
    const returnDate = body.returnDate ? String(body.returnDate) : '';
    const tripType: 'roundtrip' | 'oneway' | 'returnonly' =
      body.tripType === 'returnonly' ? 'returnonly' : body.tripType === 'oneway' ? 'oneway' : 'roundtrip';
    const departureDate = tripType === 'returnonly' && returnDate ? returnDate : rawDepartureDate;
    const passengers = Math.max(1, Math.min(9, Number(body.passengers) || 1));
    const cabinClass = String(body.cabinClass || 'Econômica');

    const {origin, destination} = resolveAirportPair(scope, originCode, destCode);
    if (!origin || !destination) {
      res.status(400).json({error: 'Aeroportos inválidos para pesquisa ao vivo.'});
      return;
    }

    const intlAirport = !destination.isBrazilian ? destination : origin;
    const relevantAirlines =
      scope === 'national'
        ? NATIONAL_AIRLINES
        : INTERNATIONAL_AIRLINES.filter((al) => !al.regions || al.regions.includes(intlAirport.region));
    const officialDomains = relevantAirlines.map((a) => a.domain).join(',');
    const tripDesc =
      tripType === 'roundtrip'
        ? `Ida/volta ${departureDate} a ${returnDate || departureDate}`
        : tripType === 'returnonly'
          ? `Volta ${departureDate}`
          : `Ida ${departureDate}`;

    try {
      // Ultra-compact prompt & short JSON keys; airlineName/stopLabel/sourceName resolved deterministically
      const prompt =
        `Tarifas reais BRL ${origin.iata}->${destination.iata}, ${tripDesc}, ${passengers}pax, ${cabinClass}. Max 6 voos.\n` +
        `Apenas domínios oficiais (${officialDomains}) e Google Flights; zero OTAs.\n` +
        `JSON:{"s":"resumo curto pt-BR","f":[{"ac":"LA","p":950,"st":0,"fn":"LA3210","u":"https://..."}]}`;

      const result = await runGroundedJsonSearch<{
        s?: string;
        f?: Array<{ac?: string; p?: number; st?: number; fn?: string; u?: string}>;
      }>({
        cacheKey: buildNormalizedCacheKey(
          'flight',
          origin.iata,
          destination.iata,
          tripType,
          departureDate,
          returnDate,
          passengers,
          cabinClass,
        ),
        prompt,
        ttlMs: 10 * 60_000,
        maxOutputTokens: 1200,
      });

      const chunks = result?.groundingChunks || [];
      const seenUrls = new Set<string>();
      const groundingSources: FlightGroundingSource[] = [];

      for (const ch of chunks) {
        const uri = ch.web?.uri;
        if (!uri || seenUrls.has(uri) || isThirdPartyOtaUrl(uri)) continue;
        seenUrls.add(uri);
        let domain = uri;
        try {
          domain = new URL(uri).hostname.replace(/^www\./, '');
        } catch {
          // keep uri
        }
        groundingSources.push({
          title: ch.web?.title || domain,
          url: uri,
          domain,
          isOfficialAirline: isOfficialAirlineUrl(uri),
        });
      }

      const parsed = result?.parsed || {};
      const fares = Array.isArray(parsed.f)
        ? parsed.f
            .filter((f) => Number(f.p) > 0 && (!f.u || !isThirdPartyOtaUrl(f.u)))
            .map((f) => {
              const code = String(f.ac || '').trim().toUpperCase() || 'CIA';
              const airline = relevantAirlines.find((a) => a.code === code);
              const stops = Math.max(0, Math.min(3, Math.round(Number(f.st) || 0)));
              let sourceName = 'Site Oficial';
              if (f.u) {
                try {
                  sourceName = new URL(f.u).hostname.replace(/^www\./, '');
                } catch {
                  // keep default
                }
              }
              return {
                airlineCode: code,
                airlineName: airline?.name || code,
                totalBrl: Math.round(Number(f.p)),
                stops,
                stopLabel: stops === 0 ? 'Voo direto' : stops === 1 ? '1 parada' : `${stops} paradas`,
                flightNumber: f.fn ? String(f.fn).trim().slice(0, 20) : undefined,
                officialUrl: f.u,
                sourceName,
              };
            })
        : [];

      res.json({
        summary:
          parsed.s ||
          `Pesquisa ao vivo concluída em ${groundingSources.length} fontes oficiais (terceiros filtrados).`,
        fares,
        groundingSources,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao consultar fontes oficiais de passagens.';
      if (isGeminiAuthKeyError(err)) {
        markGeminiKeyRejected();
        res.status(403).json({
          error: 'Chave GEMINI_API_KEY inválida ou sem permissão. Verifique em Settings > Secrets.',
        });
        return;
      }
      if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED')) {
        res.status(429).json({
          error: 'Limite de consultas ao vivo atingido temporariamente. Tente novamente em instantes.',
        });
        return;
      }
      res.status(502).json({error: `Falha na pesquisa ao vivo nos sites das companhias: ${msg}`});
    }
  });

  app.post('/api/flights/alert', async (req, res) => {
    const state = deps.getState();
    const body = req.body || {};
    const originIata = String(body.originIata || 'GRU').toUpperCase();
    const destinationIata = String(body.destinationIata || 'LIS').toUpperCase();
    const airlineName = String(body.airlineName || 'Melhor Companhia');
    const newPrice = Math.max(100, Number(body.price) || 1200);
    const oldPrice = Math.max(newPrice + 50, Number(body.avgPrice) || Math.round(newPrice * 1.18));
    const targetMaxPrice = Math.max(100, Number(body.targetMaxPrice) || newPrice);
    const bookingUrl = String(body.bookingUrl || `https://www.google.com/travel/flights?q=${originIata}%20to%20${destinationIata}`);
    const scopeLabel = body.scope === 'international' ? 'Voo Internacional' : 'Voo Nacional';

    const originObj = ALL_AIRPORTS.find((a) => a.iata === originIata);
    const destObj = ALL_AIRPORTS.find((a) => a.iata === destinationIata);
    const routeTitle = `${scopeLabel}: ${originObj?.city || originIata} (${originIata}) → ${destObj?.city || destinationIata} (${destinationIata})`;
    const discountPercent = Number((((oldPrice - newPrice) / oldPrice) * 100).toFixed(1));

    const whatsappMessage = formatWhatsAppPromoMessage({
      template: state.botConfig.whatsappTemplate || DEFAULT_WHATSAPP_TEMPLATE,
      productName: routeTitle,
      storeName: airlineName,
      oldPrice,
      newPrice,
      discountPercent,
      affiliateUrl: bookingUrl,
      groupName: state.botConfig.whatsappGroupName,
    });

    const alert: AlertNotification = {
      id: `alert-flt-${Date.now()}`,
      productId: `route-${originIata}-${destinationIata}`,
      productName: routeTitle,
      storeId: 'travel',
      storeName: airlineName,
      oldPrice,
      newPrice,
      discountPercent,
      targetMaxPrice,
      rawUrl: bookingUrl,
      affiliateUrl: bookingUrl,
      channels: ['whatsapp', 'push', 'dashboard'],
      whatsappStatus: state.botConfig.autoDispatchWhatsApp ? 'dispatched' : 'manual_ready',
      whatsappMessage,
      createdAt: new Date().toISOString(),
      read: false,
      purchased: false,
      savedAmount: 0,
    };

    if (state.botConfig.whatsappWebhookUrl.trim()) {
      const sent = await deps.dispatchOptionalWebhook(state.botConfig.whatsappWebhookUrl, alert);
      if (sent) alert.whatsappStatus = 'webhook_sent';
    }

    state.alerts = [alert, ...state.alerts].slice(0, 60);
    deps.saveState(state);
    deps.broadcast('alert:triggered', alert);
    res.status(201).json(alert);
  });

  // --- Monthly Lowest-Fare Calendar Endpoint (Real Live Fares, 30-min cache) ---
  interface CalendarCacheEntry {
    expiresAt: number;
    data: FlightMonthlyCalendarResult;
  }
  const flightCalendarCache = new Map<string, CalendarCacheEntry>();
  const CALENDAR_CACHE_TTL_MS = 30 * 60 * 1000;
  const CALENDAR_CACHE_MAX_ENTRIES = 120;

  function addDaysToIso(isoDate: string, days: number): string {
    const m = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return isoDate;
    const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
    return dt.toISOString().slice(0, 10);
  }

  app.post('/api/flights/calendar', async (req, res) => {
    const body = req.body || {};
    const scope: TravelScope = body.scope === 'international' ? 'international' : 'national';
    const originCode = String(body.originIata || (scope === 'national' ? 'VIX' : 'GRU'))
      .trim()
      .toUpperCase();
    const destCode = String(body.destinationIata || (scope === 'national' ? 'GRU' : 'LIS'))
      .trim()
      .toUpperCase();
    const tripType: TripType =
      body.tripType === 'returnonly'
        ? 'returnonly'
        : body.tripType === 'oneway'
          ? 'oneway'
          : 'roundtrip';
    const stayDays = Math.max(1, Math.min(30, Math.round(Number(body.stayDays) || 5)));
    const passengers = Math.max(1, Math.min(9, Math.round(Number(body.passengers) || 1)));
    const cabinClass: 'Econômica' | 'Econômica Premium' | 'Executiva' =
      body.cabinClass === 'Executiva'
        ? 'Executiva'
        : body.cabinClass === 'Econômica Premium'
          ? 'Econômica Premium'
          : 'Econômica';
    const forceRefresh = Boolean(body.forceRefresh);

    const {origin, destination} = resolveAirportPair(scope, originCode, destCode);
    if (!origin || !destination || origin.iata === destination.iata) {
      res.status(400).json({error: 'Aeroportos de origem e destino inválidos para o calendário.'});
      return;
    }

    const nowUtc = new Date();
    const todayIso = nowUtc.toISOString().slice(0, 10);
    const defaultYm = `${nowUtc.getUTCFullYear()}-${String(nowUtc.getUTCMonth() + 1).padStart(2, '0')}`;
    const rawYm = String(body.yearMonth || defaultYm).trim();
    const ymMatch = rawYm.match(/^(\d{4})-(\d{2})$/);
    const year = ymMatch ? Number(ymMatch[1]) : nowUtc.getUTCFullYear();
    const monthNum = ymMatch ? Number(ymMatch[2]) : nowUtc.getUTCMonth() + 1;

    if (!Number.isInteger(year) || !Number.isInteger(monthNum) || monthNum < 1 || monthNum > 12) {
      res.status(400).json({error: 'Mês inválido. Use o formato YYYY-MM.'});
      return;
    }

    const yearMonth = `${year}-${String(monthNum).padStart(2, '0')}`;
    const lastDayOfMonth = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
    const isRT = tripType === 'roundtrip';
    const cacheKey = `${origin.iata}-${destination.iata}-${yearMonth}-${tripType}-${isRT ? stayDays : 0}-${passengers}-${cabinClass}`;

    const calendarRedisKey = `flights:calendar:v1:${cacheKey}`;
    const cached = flightCalendarCache.get(cacheKey);
    if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.json(cached.data);
      return;
    }
    if (!forceRefresh) {
      const redisCal = await getJsonCacheFromRedis<FlightMonthlyCalendarResult>(calendarRedisKey);
      if (redisCal && Array.isArray(redisCal.days) && redisCal.days.length > 0) {
        flightCalendarCache.set(cacheKey, {
          expiresAt: Date.now() + CALENDAR_CACHE_TTL_MS,
          data: redisCal,
        });
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.json(redisCal);
        return;
      }
    }

    const kiwiCabin =
      cabinClass === 'Executiva'
        ? 'BUSINESS'
        : cabinClass === 'Econômica Premium'
          ? 'ECONOMY_PREMIUM'
          : 'ECONOMY';

    const futureDays: number[] = [];
    for (let d = 1; d <= lastDayOfMonth; d++) {
      const iso = `${yearMonth}-${String(d).padStart(2, '0')}`;
      if (iso >= todayIso) futureDays.push(d);
    }

    interface DayFareCandidate {
      price: number;
      airlineCode?: string;
      returnDate?: string;
      stayDelta: number;
    }
    const dayMap = new Map<string, DayFareCandidate>();

    // Seed from existing live single-day cache if matching this route/month/trip
    const cachePrefix = `${origin.iata}-${destination.iata}-${tripType}-`;
    for (const [k, entry] of flightLiveCache.entries()) {
      if (!k.startsWith(cachePrefix)) continue;
      if (Date.now() - entry.cachedAtMs > 60 * 60 * 1000) continue;
      if (!entry.data.flights.length) continue;
      const parts = k.slice(cachePrefix.length).split('-');
      // key format: dep(YYYY-MM-DD)-ret(YYYY-MM-DD|OW)-pax-cabin
      const depIso = parts.slice(0, 3).join('-');
      if (!depIso.startsWith(yearMonth) || depIso < todayIso) continue;
      const retPart = parts[3] === 'OW' ? undefined : parts.slice(3, 6).join('-');
      const paxIdx = parts[3] === 'OW' ? 4 : 6;
      if (Number(parts[paxIdx]) !== passengers) continue;
      const cabinPart = parts.slice(paxIdx + 1).join('-');
      if (cabinPart !== cabinClass) continue;
      const bestF = entry.data.flights[0];
      if (!bestF || bestF.priceBrl <= 0) continue;
      const stayDelta = isRT && retPart ? Math.abs(daysBetweenIsoDates(depIso, retPart) - stayDays) : 0;
      if (isRT && stayDelta > 3) continue;
      dayMap.set(depIso, {
        price: Math.round(bestF.priceBrl),
        airlineCode: bestF.carrierCode,
        returnDate: isRT ? retPart || addDaysToIso(depIso, stayDays) : undefined,
        stayDelta,
      });
    }

    // Query Kiwi/Skypicker GraphQL in parallel 5-day windows for full-month real coverage
    if (futureDays.length > 0) {
      const chunks: Array<{startIso: string; endIso: string; retStartIso?: string; retEndIso?: string}> = [];
      const firstDay = futureDays[0];
      const maxDay = futureDays[futureDays.length - 1];
      for (let d = firstDay; d <= maxDay; d += 5) {
        const endD = Math.min(maxDay, d + 4);
        const startIso = `${yearMonth}-${String(d).padStart(2, '0')}`;
        const endIso = `${yearMonth}-${String(endD).padStart(2, '0')}`;
        chunks.push({
          startIso,
          endIso,
          retStartIso: isRT ? addDaysToIso(startIso, stayDays) : undefined,
          retEndIso: isRT ? addDaysToIso(endIso, stayDays) : undefined,
        });
      }

      const featureName = isRT ? 'SearchReturnItinerariesQuery' : 'SearchOneWayItinerariesQuery';
      const query = isRT
        ? `query CalendarReturn($search: SearchReturnInput!, $filter: ItinerariesFilterInput, $options: ItinerariesOptionsInput) {
            returnItineraries(search: $search, filter: $filter, options: $options) {
              ... on Itineraries {
                itineraries {
                  ... on ItineraryReturn {
                    price { amount }
                    outbound { sectorSegments { segment { source { localTime } carrier { code } } } }
                    inbound { sectorSegments { segment { source { localTime } } } }
                  }
                }
              }
            }
          }`
        : `query CalendarOneWay($search: SearchOnewayInput!, $filter: ItinerariesFilterInput, $options: ItinerariesOptionsInput) {
            onewayItineraries(search: $search, filter: $filter, options: $options) {
              ... on Itineraries {
                itineraries {
                  ... on ItineraryOneWay {
                    price { amount }
                    sector { sectorSegments { segment { source { localTime } carrier { code } } } }
                  }
                }
              }
            }
          }`;

      const chunkSettled = await Promise.allSettled(
        chunks.map(async (chunk) => {
          const itineraryInput: Record<string, unknown> = {
            source: {ids: [`Station:airport:${origin.iata}`]},
            destination: {ids: [`Station:airport:${destination.iata}`]},
            outboundDepartureDate: {
              start: `${chunk.startIso}T00:00:00`,
              end: `${chunk.endIso}T23:59:59`,
            },
          };
          if (isRT && chunk.retStartIso && chunk.retEndIso) {
            itineraryInput.inboundDepartureDate = {
              start: `${chunk.retStartIso}T00:00:00`,
              end: `${chunk.retEndIso}T23:59:59`,
            };
          }

          const resp = await fetch(
            `https://api.skypicker.com/umbrella/v2/graphql?featureName=${featureName}`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'User-Agent': GOOGLE_FLIGHTS_USER_AGENTS[0],
                'Accept-Language': 'pt-BR,pt;q=0.9',
              },
              body: JSON.stringify({
                query,
                variables: {
                  search: {
                    itinerary: itineraryInput,
                    passengers: {adults: passengers, children: 0, infants: 0},
                    cabinClass: {cabinClass: kiwiCabin, applyMixedClasses: false},
                  },
                  filter: isRT
                    ? {
                        limit: 65,
                        allowReturnFromDifferentCity: false,
                        allowChangeInboundDestination: false,
                        allowChangeInboundSource: false,
                      }
                    : {limit: 65},
                  options: {
                    currency: 'BRL',
                    locale: 'br',
                    partner: 'skypicker',
                    sortBy: 'PRICE',
                    storeSearch: false,
                  },
                },
              }),
              signal: AbortSignal.timeout(10_000),
            },
          );
          if (!resp.ok) return [];
          const json = (await resp.json()) as {
            data?: {
              returnItineraries?: {itineraries?: Array<Record<string, unknown>>};
              onewayItineraries?: {itineraries?: Array<Record<string, unknown>>};
            };
          };
          return isRT
            ? json?.data?.returnItineraries?.itineraries || []
            : json?.data?.onewayItineraries?.itineraries || [];
        }),
      );

      for (const settled of chunkSettled) {
        if (settled.status !== 'fulfilled' || !Array.isArray(settled.value)) continue;
        for (const item of settled.value) {
          const priceObj = item.price as {amount?: string | number} | undefined;
          const price = Math.round(Number(priceObj?.amount || 0));
          if (!Number.isFinite(price) || price <= 0) continue;

          const outSector = (isRT ? item.outbound : item.sector) as
            | {sectorSegments?: Array<{segment?: {source?: {localTime?: string}; carrier?: {code?: string}}}>}
            | undefined;
          const firstSeg = outSector?.sectorSegments?.[0]?.segment;
          const depIso = String(firstSeg?.source?.localTime || '').slice(0, 10);
          if (!depIso.startsWith(yearMonth) || depIso < todayIso) continue;
          const carrierCode = String(firstSeg?.carrier?.code || '').trim().toUpperCase() || undefined;

          let retIso: string | undefined;
          let stayDelta = 0;
          if (isRT) {
            const inSector = item.inbound as
              | {sectorSegments?: Array<{segment?: {source?: {localTime?: string}}}>}
              | undefined;
            const inTime = String(inSector?.sectorSegments?.[0]?.segment?.source?.localTime || '').slice(0, 10);
            retIso = /^\d{4}-\d{2}-\d{2}$/.test(inTime) ? inTime : addDaysToIso(depIso, stayDays);
            stayDelta = Math.abs(daysBetweenIsoDates(depIso, retIso) - stayDays);
          }

          const existing = dayMap.get(depIso);
          if (
            !existing ||
            price < existing.price ||
            (price === existing.price && stayDelta < existing.stayDelta)
          ) {
            dayMap.set(depIso, {
              price,
              airlineCode: carrierCode,
              returnDate: retIso,
              stayDelta,
            });
          }
        }
      }
    }

    const pricedValues = Array.from(dayMap.values()).map((d) => d.price);
    if (pricedValues.length === 0 && cached) {
      res.json({...cached.data, stale: true});
      return;
    }

    const lowestMonthPrice = pricedValues.length > 0 ? Math.min(...pricedValues) : null;
    const avgMonthPrice =
      pricedValues.length > 0
        ? Math.round(pricedValues.reduce((sum, p) => sum + p, 0) / pricedValues.length)
        : null;

    let cheapestDate: string | null = null;
    let cheapestReturnDate: string | null = null;
    const days: FlightCalendarDayPrice[] = [];

    for (let d = 1; d <= lastDayOfMonth; d++) {
      const iso = `${yearMonth}-${String(d).padStart(2, '0')}`;
      const isPast = iso < todayIso;
      const found = !isPast ? dayMap.get(iso) : undefined;
      const price = found ? found.price : null;
      const isCheapest =
        price !== null &&
        lowestMonthPrice !== null &&
        price <= Math.round(lowestMonthPrice * 1.02);
      const isBelowAverage =
        price !== null &&
        avgMonthPrice !== null &&
        !isCheapest &&
        price <= Math.round(avgMonthPrice * 0.94);

      if (price !== null && price === lowestMonthPrice && !cheapestDate) {
        cheapestDate = iso;
        cheapestReturnDate = found?.returnDate || (isRT ? addDaysToIso(iso, stayDays) : null);
      }

      days.push({
        date: iso,
        returnDate: found?.returnDate || (isRT && !isPast ? addDaysToIso(iso, stayDays) : undefined),
        lowestPrice: price,
        airlineCode: found?.airlineCode,
        isCheapest,
        isBelowAverage,
        isPast,
      });
    }

    const payload: FlightMonthlyCalendarResult = {
      originIata: origin.iata,
      originCity: origin.city,
      destinationIata: destination.iata,
      destinationCity: destination.city,
      yearMonth,
      tripType,
      stayDays: isRT ? stayDays : 0,
      passengers,
      cabinClass,
      days,
      lowestMonthPrice,
      avgMonthPrice,
      cheapestDate,
      cheapestReturnDate,
      pricedDaysCount: pricedValues.length,
      providerName: 'Tarifas Reais Mensais (Kiwi + Cache Ao Vivo)',
      fetchedAt: new Date().toISOString(),
      stale: false,
    };

    if (pricedValues.length > 0) {
      if (flightCalendarCache.size >= CALENDAR_CACHE_MAX_ENTRIES) {
        const oldestKey = flightCalendarCache.keys().next().value;
        if (oldestKey) flightCalendarCache.delete(oldestKey);
      }
      flightCalendarCache.set(cacheKey, {
        expiresAt: Date.now() + CALENDAR_CACHE_TTL_MS,
        data: payload,
      });
      void setJsonCacheInRedis(calendarRedisKey, payload, FLIGHT_CALENDAR_REDIS_TTL_SEC);
    }

    console.log(
      `[Flights Calendar] ${origin.iata}->${destination.iata} ym=${yearMonth} trip=${tripType} stay=${stayDays}d priced=${pricedValues.length}/${lastDayOfMonth} lowest=${lowestMonthPrice ?? 'none'}`,
    );
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(payload);
  });

  // --- Member Flight Price Alert Live Check Endpoint ---
  app.post('/api/flights/alerts/check-price', async (req, res) => {
    const body = req.body || {};
    const scope: TravelScope = body.scope === 'international' ? 'international' : 'national';
    const originCode = String(body.originIata || '').trim().toUpperCase();
    const destCode = String(body.destinationIata || '').trim().toUpperCase();
    const departureDate = String(body.departureDate || '').trim();
    const returnDate = body.returnDate ? String(body.returnDate).trim() : undefined;
    const tripType: TripType =
      body.tripType === 'returnonly'
        ? 'returnonly'
        : body.tripType === 'oneway'
          ? 'oneway'
          : 'roundtrip';
    const passengers = Math.max(1, Math.min(9, Math.round(Number(body.passengers) || 1)));
    const cabinClass: 'Econômica' | 'Econômica Premium' | 'Executiva' =
      body.cabinClass === 'Executiva'
        ? 'Executiva'
        : body.cabinClass === 'Econômica Premium'
          ? 'Econômica Premium'
          : 'Econômica';
    const targetMaxPrice = Math.max(50, Number(body.targetMaxPrice) || 0);

    const {origin, destination} = resolveAirportPair(scope, originCode, destCode);
    if (!origin || !destination || !/^\d{4}-\d{2}-\d{2}$/.test(departureDate)) {
      res.status(400).json({error: 'Parâmetros de rota ou data inválidos para verificar alerta.'});
      return;
    }

    const effectiveReturn =
      tripType === 'roundtrip' && returnDate && /^\d{4}-\d{2}-\d{2}$/.test(returnDate)
        ? returnDate
        : undefined;
    const apiTripType: 'roundtrip' | 'oneway' =
      tripType === 'roundtrip' && effectiveReturn ? 'roundtrip' : 'oneway';

    try {
      const liveData = await fetchLiveGoogleFlights({
        originIata: origin.iata,
        destIata: destination.iata,
        departureDate,
        returnDate: effectiveReturn,
        tripType: apiTripType,
        passengers,
        cabinClass,
        forceRefresh: Boolean(body.forceRefresh),
      });

      const best = liveData.flights[0];
      const lowestPrice = best ? Math.round(best.priceBrl) : 0;
      const meta = best ? AIRLINE_BY_CODE.get(best.carrierCode) : undefined;
      const airlineName = best?.airlineNames?.[0] || meta?.name || best?.carrierCode || '';
      const bookingUrl = buildGoogleFlightsTfsUrl({
        originIata: origin.iata,
        destIata: destination.iata,
        departureDate,
        returnDate: effectiveReturn,
        tripType: apiTripType,
        passengers,
        cabinClass,
      });

      res.json({
        lowestPrice,
        airlineCode: best?.carrierCode || '',
        airlineName,
        bookingUrl,
        triggered: lowestPrice > 0 && targetMaxPrice > 0 && lowestPrice <= targetMaxPrice,
        checkedAt: liveData.cachedAt || liveData.fetchedAt || new Date().toISOString(),
        stale: Boolean(liveData.stale),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Não foi possível verificar a tarifa agora.';
      res.status(502).json({error: msg});
    }
  });
}
