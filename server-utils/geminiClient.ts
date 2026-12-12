import {GoogleGenAI, ThinkingLevel, type GroundingChunk} from '@google/genai';
import {parseFirstBalancedJsonObject, stripAccentsLower} from './textJsonUtils.ts';

/**
 * Centralized, token-efficient Gemini API client for server-side grounded JSON searches.
 * - Reuses a singleton GoogleGenAI client per API key
 * - Uses ThinkingLevel.LOW on gemini-4-hydrogen to minimize reasoning tokens & latency
 * - Enforces bounded maxOutputTokens + ultra-compact JSON systemInstruction
 * - Deduplicates concurrent identical in-flight calls and caches both hits & short-TTL misses
 * - Guards every LLM request with a hard timeout so callers never hang indefinitely
 */

let lastRejectedGeminiKey: string | null = null;
let cachedClientKey: string | null = null;
let cachedClient: GoogleGenAI | null = null;

interface GroundedCacheEntry {
  expiresAt: number;
  parsed: unknown;
  groundingChunks: GroundingChunk[];
}

const groundedSearchCache = new Map<string, GroundedCacheEntry>();
const inFlightRequests = new Map<string, Promise<GroundedJsonSearchResult<unknown> | null>>();
const MAX_CACHE_ENTRIES = 120;
const EMPTY_RESULT_TTL_MS = 2 * 60_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 1400;
const DEFAULT_TIMEOUT_MS = 25_000;

const COMPACT_JSON_SYSTEM_INSTRUCTION =
  'Responda SOMENTE com JSON minificado em 1 linha, sem markdown, explicações ou texto extra. Omita campos vazios. Não invente dados.';

export function buildNormalizedCacheKey(namespace: string, ...parts: Array<string | number>): string {
  const normalized = parts
    .map((p) => stripAccentsLower(String(p)).replace(/[^a-z0-9,._-]+/g, ' ').trim())
    .join(':');
  return `${namespace}:${normalized}`;
}

export function resolveCleanGeminiApiKey(): string | null {
  const candidates = [
    process.env.GEMINI_API_KEY,
    process.env.GOOGLE_API_KEY,
    process.env.API_KEY,
  ];

  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw
      .replace(/[\r\n\u200B-\u200D\uFEFF]/g, '')
      .trim()
      .replace(/^(?:GEMINI_API_KEY|GOOGLE_API_KEY|API_KEY)\s*=\s*/i, '')
      .trim()
      .replace(/^["'`]+|["'`]+$/g, '')
      .trim();

    if (!cleaned) continue;
    if (
      cleaned.length < 20 ||
      /^(undefined|null|false|none|your[_-]?api[_-]?key.*|sua[_-]?chave.*|placeholder.*|changeme|todo|<.*>)$/i.test(
        cleaned,
      )
    ) {
      continue;
    }

    return cleaned;
  }

  return null;
}

export function markGeminiKeyRejected(): void {
  lastRejectedGeminiKey = resolveCleanGeminiApiKey();
  cachedClient = null;
  cachedClientKey = null;
}

export function getGeminiClient(): GoogleGenAI | null {
  const key = resolveCleanGeminiApiKey();
  if (!key || key === lastRejectedGeminiKey) return null;
  if (cachedClient && cachedClientKey === key) return cachedClient;

  cachedClientKey = key;
  cachedClient = new GoogleGenAI({
    apiKey: key,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
  return cachedClient;
}

export function isGeminiAuthKeyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return (
    msg.includes('API_KEY_INVALID') ||
    msg.includes('API key not valid') ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('403')
  );
}

export interface GroundedJsonSearchOptions {
  cacheKey: string;
  prompt: string;
  ttlMs?: number;
  forceRefresh?: boolean;
  systemInstruction?: string;
  maxOutputTokens?: number;
  timeoutMs?: number;
}

export interface GroundedJsonSearchResult<T> {
  parsed: T | null;
  groundingChunks: GroundingChunk[];
  fromCache: boolean;
}

function storeCacheEntry(key: string, entry: GroundedCacheEntry, now: number): void {
  if (groundedSearchCache.size >= MAX_CACHE_ENTRIES) {
    for (const [k, v] of groundedSearchCache.entries()) {
      if (v.expiresAt <= now) groundedSearchCache.delete(k);
    }
    while (groundedSearchCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = groundedSearchCache.keys().next().value;
      if (oldest === undefined) break;
      groundedSearchCache.delete(oldest);
    }
  }
  groundedSearchCache.set(key, entry);
}

export async function runGroundedJsonSearch<T>(
  opts: GroundedJsonSearchOptions,
): Promise<GroundedJsonSearchResult<T> | null> {
  const ai = getGeminiClient();
  if (!ai) return null;

  const now = Date.now();
  const ttlMs = opts.ttlMs ?? 10 * 60_000;
  if (!opts.forceRefresh) {
    const cached = groundedSearchCache.get(opts.cacheKey);
    if (cached && cached.expiresAt > now) {
      return {
        parsed: cached.parsed as T | null,
        groundingChunks: cached.groundingChunks,
        fromCache: true,
      };
    }

    // Coalesce concurrent identical calls into a single upstream API request
    const pending = inFlightRequests.get(opts.cacheKey);
    if (pending) {
      return (await pending) as GroundedJsonSearchResult<T> | null;
    }
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputTokens = opts.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;

  const execPromise = (async (): Promise<GroundedJsonSearchResult<unknown> | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: opts.prompt,
          config: {
            systemInstruction: opts.systemInstruction || COMPACT_JSON_SYSTEM_INSTRUCTION,
            maxOutputTokens,
            thinkingConfig: {thinkingLevel: ThinkingLevel.LOW},
            tools: [{googleSearch: {}}],
          },
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Gemini request timeout (${timeoutMs}ms)`)), timeoutMs);
        }),
      ]);

      const parsed = parseFirstBalancedJsonObject<T>((response.text || '').trim());
      const groundingChunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
      const doneAt = Date.now();

      storeCacheEntry(
        opts.cacheKey,
        {
          expiresAt: doneAt + (parsed ? ttlMs : EMPTY_RESULT_TTL_MS),
          parsed,
          groundingChunks,
        },
        doneAt,
      );

      return {parsed, groundingChunks, fromCache: false};
    } finally {
      if (timer) clearTimeout(timer);
      inFlightRequests.delete(opts.cacheKey);
    }
  })();

  if (!opts.forceRefresh) {
    inFlightRequests.set(opts.cacheKey, execPromise);
  }

  return (await execPromise) as GroundedJsonSearchResult<T> | null;
}
