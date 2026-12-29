import {useCallback, useEffect, useRef, useState} from 'react';
import type {
  AlertNotification,
  AnnouncedDeal,
  AppStateSnapshot,
  BotConfig,
  CouponSyncMeta,
  DealFeedMeta,
  GroupForwardEntry,
  MonitoredProduct,
  MonthlySavingsEntry,
  StoreConfig,
  StoreCoupon,
  WhatsappMirrorLogEntry,
  WhatsappQueueStatus,
} from '../types.ts';

export type ConnectionState = 'connecting' | 'connected' | 'reconnecting';

interface SocketMessage {
  type: string;
  payload: unknown;
  timestamp?: string;
}

export type SocketDiagnosticStatus =
  | 'ok'
  | 'delayed'
  | 'bottleneck_2s'
  | 'deserialization_error'
  | 'schema_warning'
  | 'unhandled_type';

export interface SocketDiagnosticEntry {
  seq: number;
  type: string;
  status: SocketDiagnosticStatus;
  receivedAtIso: string;
  displayedAtIso: string | null;
  serverTimestamp: string | null;
  rawByteSize: number;
  parseDurationMs: number;
  handlerDurationMs: number;
  renderCommitMs: number;
  totalProcessingMs: number;
  totalDisplayMs: number;
  exceedsTwoSeconds: boolean;
  rawClockDeltaMs: number | null;
  estimatedTransitLagMs: number | null;
  payloadSummary: string;
  payload: unknown;
  errorDetail?: string;
}

export interface SocketDiagnosticsSummary {
  totalFrames: number;
  deserializationErrors: number;
  schemaWarnings: number;
  delayedFrames: number;
  bottleneckTwoSecFrames: number;
  avgDisplayMs: number;
  maxDisplayMs: number;
  thresholdMs: number;
  estimatedClockOffsetMs: number | null;
  lastFrameAt: string | null;
  recentLogs: SocketDiagnosticEntry[];
}

type DiagnosticsListener = (summary: SocketDiagnosticsSummary) => void;

const globalListeners = new Set<DiagnosticsListener>();
let latestGlobalSummary: SocketDiagnosticsSummary = {
  totalFrames: 0,
  deserializationErrors: 0,
  schemaWarnings: 0,
  delayedFrames: 0,
  bottleneckTwoSecFrames: 0,
  avgDisplayMs: 0,
  maxDisplayMs: 0,
  thresholdMs: 2000,
  estimatedClockOffsetMs: null,
  lastFrameAt: null,
  recentLogs: [],
};

export function subscribeSocketDiagnostics(listener: DiagnosticsListener): () => void {
  globalListeners.add(listener);
  listener(latestGlobalSummary);
  return () => {
    globalListeners.delete(listener);
  };
}

function notifyDiagnosticsListeners(summary: SocketDiagnosticsSummary) {
  latestGlobalSummary = summary;
  for (const listener of globalListeners) {
    try {
      listener(summary);
    } catch {
      // ignore listener errors
    }
  }
}

declare global {
  interface Window {
    __BOT_SOCKET_DIAGNOSTICS__?: {
      getSummary: () => SocketDiagnosticsSummary;
      getLogs: () => SocketDiagnosticEntry[];
      clear: () => void;
      simulateMessage: (opts?: {simulatedDelayMs?: number; type?: string}) => void;
      setThresholdMs: (thresholdMs: number) => void;
    };
  }
}

const MAX_DIAGNOSTIC_LOGS = 50;
const MAX_IN_MEMORY_LOG_LINES = 50;
const DELTA_HTTP_REFRESH_MIN_INTERVAL_MS = 15_000;
const HIDDEN_TAB_WS_PAUSE_DELAY_MS = 10_000;
const PROCESSING_DELAY_THRESHOLD_MS = 50; // >50ms synchronous JS processing budget
const TRANSIT_LAG_THRESHOLD_MS = 1500; // >1.5s normalized transit lag
export const BOTTLENECK_THRESHOLD_MS = 2000; // >2 seconds (2000ms) highlighted in red

function getUtf8ByteLength(str: string): number {
  try {
    return new TextEncoder().encode(str).byteLength;
  } catch {
    return str.length;
  }
}

function summarizePayload(type: string, payload: unknown): string {
  if (payload === null || payload === undefined) return 'null/undefined';
  if (Array.isArray(payload)) return `Array(${payload.length})`;
  if (typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if (type === 'init' || type === 'state:synced') {
      const productsCount = Array.isArray(obj.products) ? obj.products.length : 0;
      const dealsCount = Array.isArray(obj.announcedDeals) ? obj.announcedDeals.length : 0;
      const alertsCount = Array.isArray(obj.alerts) ? obj.alerts.length : 0;
      return `Snapshot(products=${productsCount}, deals=${dealsCount}, alerts=${alertsCount})`;
    }
    if (typeof obj.id === 'string') {
      return `Object(id=${obj.id}, keys=${Object.keys(obj).length})`;
    }
    return `Object(keys=${Object.keys(obj).join(',')})`;
  }
  return typeof payload;
}

function validateSocketPayload(type: string, payload: unknown): string | null {
  if (payload === undefined) {
    return `Payload ausente (undefined) para o evento "${type}".`;
  }
  switch (type) {
    case 'init':
    case 'state:synced':
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return `Payload de "${type}" deveria ser um objeto AppStateSnapshot.`;
      }
      break;
    case 'products:synced':
    case 'alerts:synced':
    case 'savings:updated':
    case 'announcedDeals:synced':
    case 'groupForwardLog:synced':
    case 'whatsappMirrorLog:synced':
      if (!Array.isArray(payload)) {
        return `Payload de "${type}" deveria ser um Array, mas recebeu ${typeof payload}.`;
      }
      break;
    case 'price:updated':
    case 'product:updated':
    case 'product:created':
    case 'product:deleted':
    case 'alert:triggered':
    case 'alert:updated':
    case 'store:created':
    case 'store:updated':
    case 'store:deleted':
      if (!payload || typeof payload !== 'object' || !('id' in (payload as Record<string, unknown>))) {
        return `Payload de "${type}" não contém propriedade obrigatória "id".`;
      }
      break;
    default:
      break;
  }
  return null;
}

export function useBotSocket(onNewAlert?: (alert: AlertNotification) => void) {
  const [state, setState] = useState<AppStateSnapshot | null>(null);
  const [connectionState, setConnectionState] = useState<ConnectionState>('connecting');
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const onNewAlertRef = useRef(onNewAlert);
  onNewAlertRef.current = onNewAlert;
  const reconnectTimerRef = useRef<number | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const seqRef = useRef(0);
  const clockOffsetMsRef = useRef<number | null>(null);
  const retentionHoursRef = useRef<number>(24);
  const thresholdMsRef = useRef<number>(BOTTLENECK_THRESHOLD_MS);
  const diagnosticLogsRef = useRef<SocketDiagnosticEntry[]>([]);
  const countersRef = useRef({
    totalFrames: 0,
    deserializationErrors: 0,
    schemaWarnings: 0,
    delayedFrames: 0,
    bottleneckTwoSecFrames: 0,
    totalDisplayMsSum: 0,
    maxDisplayMs: 0,
    lastFrameAt: null as string | null,
  });

  const buildSummary = useCallback((): SocketDiagnosticsSummary => {
    const total = countersRef.current.totalFrames;
    const currentThreshold = thresholdMsRef.current;
    const bottleneckCount = diagnosticLogsRef.current.filter(
      (entry) => entry.totalDisplayMs > currentThreshold,
    ).length;
    return {
      totalFrames: total,
      deserializationErrors: countersRef.current.deserializationErrors,
      schemaWarnings: countersRef.current.schemaWarnings,
      delayedFrames: countersRef.current.delayedFrames,
      bottleneckTwoSecFrames: bottleneckCount,
      avgDisplayMs: total > 0 ? Number((countersRef.current.totalDisplayMsSum / total).toFixed(2)) : 0,
      maxDisplayMs: Number(countersRef.current.maxDisplayMs.toFixed(2)),
      thresholdMs: currentThreshold,
      estimatedClockOffsetMs: clockOffsetMsRef.current,
      lastFrameAt: countersRef.current.lastFrameAt,
      recentLogs: diagnosticLogsRef.current,
    };
  }, []);

  const applyThresholdMs = useCallback(
    (nextThresholdMs: number) => {
      const safeThreshold = Math.max(100, Math.min(30000, Math.round(Number(nextThresholdMs) || BOTTLENECK_THRESHOLD_MS)));
      thresholdMsRef.current = safeThreshold;
      diagnosticLogsRef.current = diagnosticLogsRef.current.map((entry) => {
        const overThreshold = entry.totalDisplayMs > safeThreshold;
        let nextStatus = entry.status;
        if (
          nextStatus !== 'deserialization_error' &&
          nextStatus !== 'schema_warning' &&
          nextStatus !== 'unhandled_type'
        ) {
          nextStatus = overThreshold
            ? 'bottleneck_2s'
            : entry.totalProcessingMs > PROCESSING_DELAY_THRESHOLD_MS
              ? 'delayed'
              : 'ok';
        }
        return {
          ...entry,
          status: nextStatus,
          exceedsTwoSeconds: overThreshold,
        };
      });
      countersRef.current.bottleneckTwoSecFrames = diagnosticLogsRef.current.filter(
        (e) => e.exceedsTwoSeconds,
      ).length;
      notifyDiagnosticsListeners(buildSummary());
    },
    [buildSummary],
  );

  useEffect(() => {
    const cfgHours = state?.botConfig?.diagnosticLogRetentionHours;
    if (typeof cfgHours === 'number' && cfgHours > 0) {
      retentionHoursRef.current = cfgHours;
      const cutoffMs = Date.now() - cfgHours * 60 * 60 * 1000;
      diagnosticLogsRef.current = diagnosticLogsRef.current.filter((entry) => {
        const ts = new Date(entry.receivedAtIso).getTime();
        return Number.isNaN(ts) || ts >= cutoffMs;
      });
    }
    const cfgThreshold = state?.botConfig?.performanceAlertThresholdMs;
    if (typeof cfgThreshold === 'number' && cfgThreshold >= 100) {
      applyThresholdMs(cfgThreshold);
    }
  }, [
    state?.botConfig?.diagnosticLogRetentionHours,
    state?.botConfig?.performanceAlertThresholdMs,
    applyThresholdMs,
  ]);

  const recordDiagnostic = useCallback(
    (entry: SocketDiagnosticEntry) => {
      const cutoffMs = Date.now() - retentionHoursRef.current * 60 * 60 * 1000;
      diagnosticLogsRef.current = [entry, ...diagnosticLogsRef.current]
        .filter((item) => {
          const ts = new Date(item.receivedAtIso).getTime();
          return Number.isNaN(ts) || ts >= cutoffMs;
        })
        .slice(0, MAX_DIAGNOSTIC_LOGS);
      countersRef.current.totalFrames += 1;
      countersRef.current.lastFrameAt = entry.receivedAtIso;
      countersRef.current.totalDisplayMsSum += entry.totalDisplayMs;
      if (entry.totalDisplayMs > countersRef.current.maxDisplayMs) {
        countersRef.current.maxDisplayMs = entry.totalDisplayMs;
      }
      if (entry.exceedsTwoSeconds) {
        countersRef.current.bottleneckTwoSecFrames += 1;
      }

      if (entry.status === 'deserialization_error') {
        countersRef.current.deserializationErrors += 1;
        console.debug(
          `[useBotSocket][Diagnóstico #${entry.seq}] ERRO DE DESSERIALIZAÇÃO (${entry.rawByteSize} bytes, parse=${entry.parseDurationMs.toFixed(2)}ms): ${entry.errorDetail}`,
          {
            diagnostic: entry,
            rawPayload: entry.payload,
          },
        );
      } else if (entry.status === 'schema_warning' || entry.status === 'unhandled_type') {
        countersRef.current.schemaWarnings += 1;
        console.debug(
          `[useBotSocket][Diagnóstico #${entry.seq}] ALERTA DE SCHEMA/TIPO em "${entry.type}": ${entry.errorDetail}`,
          {
            diagnostic: entry,
            fullPayload: entry.payload,
          },
        );
      } else if (entry.exceedsTwoSeconds || entry.status === 'bottleneck_2s') {
        countersRef.current.delayedFrames += 1;
        console.debug(
          `[useBotSocket][Diagnóstico #${entry.seq}] GARGALO CRÍTICO (>2s) em "${entry.type}" | recepção→painel=${entry.totalDisplayMs.toFixed(2)}ms (transit=${entry.estimatedTransitLagMs ?? 0}ms, parse=${entry.parseDurationMs.toFixed(2)}ms, handler=${entry.handlerDurationMs.toFixed(2)}ms, render=${entry.renderCommitMs.toFixed(2)}ms) | ${entry.payloadSummary}`,
          {
            diagnostic: entry,
            fullPayload: entry.payload,
          },
        );
      } else if (entry.status === 'delayed') {
        countersRef.current.delayedFrames += 1;
        console.debug(
          `[useBotSocket][Diagnóstico #${entry.seq}] ATRASO DETECTADO em "${entry.type}" | recepção→painel=${entry.totalDisplayMs.toFixed(2)}ms (parse=${entry.parseDurationMs.toFixed(2)}ms, handler=${entry.handlerDurationMs.toFixed(2)}ms, render=${entry.renderCommitMs.toFixed(2)}ms) | transitLag=${entry.estimatedTransitLagMs ?? 'N/A'}ms | ${entry.payloadSummary}`,
          {
            diagnostic: entry,
            fullPayload: entry.payload,
          },
        );
      } else {
        console.debug(
          `[useBotSocket][Diagnóstico #${entry.seq}] "${entry.type}" (${entry.rawByteSize}B) | recepção→painel=${entry.totalDisplayMs.toFixed(2)}ms (parse=${entry.parseDurationMs.toFixed(2)}ms, handler=${entry.handlerDurationMs.toFixed(2)}ms, render=${entry.renderCommitMs.toFixed(2)}ms) | ${entry.payloadSummary}`,
          {
            diagnostic: entry,
            fullPayload: entry.payload,
          },
        );
      }

      notifyDiagnosticsListeners(buildSummary());
    },
    [buildSummary],
  );

  const getDiagnosticsSummary = useCallback((): SocketDiagnosticsSummary => {
    return buildSummary();
  }, [buildSummary]);

  const clearDiagnostics = useCallback(() => {
    diagnosticLogsRef.current = [];
    countersRef.current = {
      totalFrames: 0,
      deserializationErrors: 0,
      schemaWarnings: 0,
      delayedFrames: 0,
      bottleneckTwoSecFrames: 0,
      totalDisplayMsSum: 0,
      maxDisplayMs: 0,
      lastFrameAt: null,
    };
    notifyDiagnosticsListeners(buildSummary());
  }, [buildSummary]);

  const simulateDiagnosticMessage = useCallback(
    (opts?: {simulatedDelayMs?: number; type?: string}) => {
      const currentThreshold = thresholdMsRef.current;
      const delayMs = opts?.simulatedDelayMs ?? Math.round(currentThreshold * 1.25);
      const msgType = opts?.type ?? 'price:updated';
      seqRef.current += 1;
      const seq = seqRef.current;
      const nowMs = Date.now();
      const receivedIso = new Date(nowMs - delayMs).toISOString();
      const displayedIso = new Date(nowMs).toISOString();
      const parseDurationMs = Number((delayMs * 0.12).toFixed(2));
      const handlerDurationMs = Number((delayMs * 0.18).toFixed(2));
      const renderCommitMs = Number((delayMs * 0.15).toFixed(2));
      const transitLagMs = Number((delayMs * 0.55).toFixed(2));
      const totalProcessingMs = Number((parseDurationMs + handlerDurationMs).toFixed(2));
      const totalDisplayMs = Number(
        (transitLagMs + parseDurationMs + handlerDurationMs + renderCommitMs).toFixed(2),
      );
      const exceedsTwoSeconds = totalDisplayMs > currentThreshold;
      const samplePayload = {
        id: `sim-${seq}`,
        name: 'Smart TV 55" 4K QLED (Teste de Performance)',
        currentPixPrice: 2199.9,
        targetMaxPrice: 2299.0,
        simulatedDiagnostic: true,
        measuredPipelineMs: totalDisplayMs,
        configuredThresholdMs: currentThreshold,
      };

      recordDiagnostic({
        seq,
        type: msgType,
        status: exceedsTwoSeconds
          ? 'bottleneck_2s'
          : totalProcessingMs > PROCESSING_DELAY_THRESHOLD_MS
            ? 'delayed'
            : 'ok',
        receivedAtIso: receivedIso,
        displayedAtIso: displayedIso,
        serverTimestamp: receivedIso,
        rawByteSize: getUtf8ByteLength(JSON.stringify(samplePayload)),
        parseDurationMs,
        handlerDurationMs,
        renderCommitMs,
        totalProcessingMs,
        totalDisplayMs,
        exceedsTwoSeconds,
        rawClockDeltaMs: transitLagMs,
        estimatedTransitLagMs: transitLagMs,
        payloadSummary: summarizePayload(msgType, samplePayload),
        payload: samplePayload,
      });
    },
    [recordDiagnostic],
  );

  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.__BOT_SOCKET_DIAGNOSTICS__ = {
        getSummary: getDiagnosticsSummary,
        getLogs: () => diagnosticLogsRef.current,
        clear: clearDiagnostics,
        simulateMessage: simulateDiagnosticMessage,
        setThresholdMs: applyThresholdMs,
      };
    }
  }, [getDiagnosticsSummary, clearDiagnostics, simulateDiagnosticMessage, applyThresholdMs]);

  const scheduleDisplayCommitRecord = useCallback(
    (
      baseEntry: Omit<
        SocketDiagnosticEntry,
        'displayedAtIso' | 'renderCommitMs' | 'totalDisplayMs' | 'exceedsTwoSeconds'
      >,
      endHandlerPerfMs: number,
    ) => {
      const finalize = () => {
        const commitPerfMs = performance.now();
        const rawRenderMs = Math.max(0, commitPerfMs - endHandlerPerfMs);
        // Ignore artificial >1000ms timer pauses caused by browser background tab/iframe throttling
        const isTabHidden =
          typeof document !== 'undefined' &&
          (document.visibilityState !== 'visible' || !document.hasFocus());
        const renderCommitMs = Number(
          (rawRenderMs > 1000 && isTabHidden ? Math.min(rawRenderMs, 16) : rawRenderMs).toFixed(3),
        );
        const transitLag = baseEntry.estimatedTransitLagMs ?? 0;
        const totalDisplayMs = Number(
          (transitLag + baseEntry.totalProcessingMs + renderCommitMs).toFixed(3),
        );
        const exceedsTwoSeconds = totalDisplayMs > thresholdMsRef.current;
        let finalStatus = baseEntry.status;
        if (
          exceedsTwoSeconds &&
          finalStatus !== 'deserialization_error' &&
          finalStatus !== 'schema_warning' &&
          finalStatus !== 'unhandled_type'
        ) {
          finalStatus = 'bottleneck_2s';
        }
        recordDiagnostic({
          ...baseEntry,
          status: finalStatus,
          displayedAtIso: new Date().toISOString(),
          renderCommitMs,
          totalDisplayMs,
          exceedsTwoSeconds,
        });
      };

      if (typeof queueMicrotask === 'function') {
        queueMicrotask(finalize);
      } else {
        window.setTimeout(finalize, 0);
      }
    },
    [recordDiagnostic],
  );

  const fetchSnapshot = useCallback(async () => {
    const startPerf = performance.now();
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 12_000);
    try {
      const resp = await fetch('/api/state', {signal: controller.signal});
      if (!resp.ok) throw new Error('Falha ao carregar estado do servidor.');
      const rawText = await resp.text();
      const parseStart = performance.now();
      const rawDataObj = JSON.parse(rawText) as AppStateSnapshot;
      const data: AppStateSnapshot = {
        ...rawDataObj,
        groupForwardLog: (rawDataObj.groupForwardLog || []).slice(0, MAX_IN_MEMORY_LOG_LINES),
        whatsappMirrorLog: (rawDataObj.whatsappMirrorLog || []).slice(0, MAX_IN_MEMORY_LOG_LINES),
      };
      const parseEnd = performance.now();
      setState(data);
      setError(null);
      const endHandlerPerfMs = performance.now();
      const parseDurationMs = Number((parseEnd - parseStart).toFixed(3));
      const handlerDurationMs = Number((endHandlerPerfMs - parseEnd).toFixed(3));
      const totalProcessingMs = Number((parseDurationMs + handlerDurationMs).toFixed(3));

      seqRef.current += 1;
      scheduleDisplayCommitRecord(
        {
          seq: seqRef.current,
          type: 'http:snapshot',
          status: totalProcessingMs > PROCESSING_DELAY_THRESHOLD_MS ? 'delayed' : 'ok',
          receivedAtIso: new Date().toISOString(),
          serverTimestamp: null,
          rawByteSize: getUtf8ByteLength(rawText),
          parseDurationMs,
          handlerDurationMs,
          totalProcessingMs,
          rawClockDeltaMs: null,
          estimatedTransitLagMs: null,
          payloadSummary: summarizePayload('state:synced', data),
          payload: null,
        },
        endHandlerPerfMs,
      );
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Erro de conexão com o servidor.';
      setError(errMsg);
      const totalMs = Number((performance.now() - startPerf).toFixed(3));
      seqRef.current += 1;
      recordDiagnostic({
        seq: seqRef.current,
        type: 'http:snapshot',
        status: 'deserialization_error',
        receivedAtIso: new Date().toISOString(),
        displayedAtIso: null,
        serverTimestamp: null,
        rawByteSize: 0,
        parseDurationMs: 0,
        handlerDurationMs: 0,
        renderCommitMs: 0,
        totalProcessingMs: totalMs,
        totalDisplayMs: totalMs,
        exceedsTwoSeconds: totalMs > thresholdMsRef.current,
        rawClockDeltaMs: null,
        estimatedTransitLagMs: null,
        payloadSummary: 'HTTP Snapshot Error',
        payload: null,
        errorDetail: errMsg,
      });
    } finally {
      window.clearTimeout(timeoutId);
      setIsLoading(false);
    }
  }, [recordDiagnostic, scheduleDisplayCommitRecord]);

  useEffect(() => {
    let disposed = false;
    let reconnectAttempt = 0;
    let pausedByHiddenTab = false;
    let hiddenPauseTimer: number | null = null;
    let deltaRefreshTimer: number | null = null;
    let lastDeltaRefreshAtMs = Date.now();
    let needsRefreshOnVisible = false;

    const isTabHidden = () =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden';

    const scheduleThrottledDeltaRefresh = () => {
      if (disposed) return;
      if (isTabHidden()) {
        needsRefreshOnVisible = true;
        return;
      }
      const elapsed = Date.now() - lastDeltaRefreshAtMs;
      if (elapsed >= DELTA_HTTP_REFRESH_MIN_INTERVAL_MS) {
        lastDeltaRefreshAtMs = Date.now();
        void fetchSnapshot();
        return;
      }
      if (deltaRefreshTimer !== null) return;
      deltaRefreshTimer = window.setTimeout(() => {
        deltaRefreshTimer = null;
        if (disposed || isTabHidden()) {
          needsRefreshOnVisible = true;
          return;
        }
        lastDeltaRefreshAtMs = Date.now();
        void fetchSnapshot();
      }, DELTA_HTTP_REFRESH_MIN_INTERVAL_MS - elapsed);
    };

    void fetchSnapshot();

    const scheduleReconnect = () => {
      if (disposed || pausedByHiddenTab || isTabHidden()) return;
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
      }
      const delayMs = Math.min(20000, 2500 * Math.pow(2, Math.min(reconnectAttempt, 3)));
      reconnectAttempt += 1;
      setConnectionState('reconnecting');
      reconnectTimerRef.current = window.setTimeout(connect, delayMs);
    };

    const connect = () => {
      if (disposed || pausedByHiddenTab || isTabHidden()) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}/ws`;

      try {
        const ws = new WebSocket(wsUrl);
        wsRef.current = ws;

        ws.onopen = () => {
          if (disposed) {
            ws.close();
            return;
          }
          reconnectAttempt = 0;
          clockOffsetMsRef.current = null;
          setConnectionState('connected');
          setError(null);
          console.debug('[useBotSocket][Diagnóstico] Conexão WebSocket aberta com sucesso:', wsUrl);
        };

        ws.onmessage = (event) => {
          if (disposed) return;
          const receivedWallMs = Date.now();
          const receivedAtIso = new Date(receivedWallMs).toISOString();
          const startPerfMs = performance.now();
          const rawData = typeof event.data === 'string' ? event.data : String(event.data ?? '');
          const rawByteSize = getUtf8ByteLength(rawData);
          seqRef.current += 1;
          const currentSeq = seqRef.current;

          let msg: SocketMessage;
          let parseEndPerfMs = startPerfMs;
          try {
            msg = JSON.parse(rawData) as SocketMessage;
            parseEndPerfMs = performance.now();
          } catch (parseErr) {
            parseEndPerfMs = performance.now();
            const parseDurationMs = Number((parseEndPerfMs - startPerfMs).toFixed(3));
            recordDiagnostic({
              seq: currentSeq,
              type: 'raw:unparsed',
              status: 'deserialization_error',
              receivedAtIso,
              displayedAtIso: null,
              serverTimestamp: null,
              rawByteSize,
              parseDurationMs,
              handlerDurationMs: 0,
              renderCommitMs: 0,
              totalProcessingMs: parseDurationMs,
              totalDisplayMs: parseDurationMs,
              exceedsTwoSeconds: parseDurationMs > thresholdMsRef.current,
              rawClockDeltaMs: null,
              estimatedTransitLagMs: null,
              payloadSummary: `Frame JSON inválido (${rawByteSize} bytes)`,
              payload: rawData.slice(0, 2000),
              errorDetail:
                parseErr instanceof Error
                  ? `${parseErr.name}: ${parseErr.message}`
                  : 'Falha desconhecida no JSON.parse',
            });
            return;
          }

          const parseDurationMs = Number((parseEndPerfMs - startPerfMs).toFixed(3));

          if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
            recordDiagnostic({
              seq: currentSeq,
              type: 'raw:malformed_envelope',
              status: 'deserialization_error',
              receivedAtIso,
              displayedAtIso: null,
              serverTimestamp: null,
              rawByteSize,
              parseDurationMs,
              handlerDurationMs: 0,
              renderCommitMs: 0,
              totalProcessingMs: parseDurationMs,
              totalDisplayMs: parseDurationMs,
              exceedsTwoSeconds: parseDurationMs > thresholdMsRef.current,
              rawClockDeltaMs: null,
              estimatedTransitLagMs: null,
              payloadSummary: 'Envelope WebSocket sem campo "type" válido',
              payload: msg,
              errorDetail: 'Estrutura de mensagem inválida: esperado { type: string, payload: unknown }',
            });
            return;
          }

          // Compute clock delta and normalized transit lag
          let rawClockDeltaMs: number | null = null;
          let estimatedTransitLagMs: number | null = null;
          if (msg.timestamp) {
            const serverMs = new Date(msg.timestamp).getTime();
            if (!Number.isNaN(serverMs)) {
              rawClockDeltaMs = receivedWallMs - serverMs;
              if (clockOffsetMsRef.current === null || msg.type === 'init') {
                clockOffsetMsRef.current = rawClockDeltaMs;
              } else if (rawClockDeltaMs < clockOffsetMsRef.current) {
                clockOffsetMsRef.current = rawClockDeltaMs;
              } else {
                const deltaFromBaseline = rawClockDeltaMs - clockOffsetMsRef.current;
                const isTabThrottled =
                  typeof document !== 'undefined' &&
                  (document.visibilityState !== 'visible' || !document.hasFocus());
                // Recalibrate baseline if browser tab throttling or clock drift caused a sudden jump
                if (isTabThrottled || deltaFromBaseline > 1500) {
                  clockOffsetMsRef.current = rawClockDeltaMs - Math.min(deltaFromBaseline, 25);
                } else {
                  clockOffsetMsRef.current =
                    clockOffsetMsRef.current * 0.9 + rawClockDeltaMs * 0.1;
                }
              }
              estimatedTransitLagMs = Math.round(
                Math.max(0, rawClockDeltaMs - clockOffsetMsRef.current),
              );
            }
          }

          const schemaError = validateSocketPayload(msg.type, msg.payload);
          let unhandledType = false;

          try {
            switch (msg.type) {
              case 'ws:ready': {
                const readyPayload = msg.payload as {
                  whatsappQueueStatus?: WhatsappQueueStatus;
                };
                if (readyPayload?.whatsappQueueStatus) {
                  setState((prev) =>
                    prev
                      ? {...prev, whatsappQueueStatus: readyPayload.whatsappQueueStatus}
                      : prev,
                  );
                }
                break;
              }
              case 'state:delta': {
                scheduleThrottledDeltaRefresh();
                break;
              }
              case 'log:delta': {
                const delta = msg.payload as {
                  stream?: 'groupForward' | 'whatsappMirror';
                  latest?: GroupForwardEntry | WhatsappMirrorLogEntry | null;
                };
                if (delta?.stream === 'groupForward' && delta.latest) {
                  const latestEntry = delta.latest as GroupForwardEntry;
                  setState((prev) => {
                    if (!prev) return prev;
                    const rest = (prev.groupForwardLog || []).filter(
                      (item) => item.id !== latestEntry.id,
                    );
                    return {
                      ...prev,
                      groupForwardLog: [latestEntry, ...rest].slice(0, MAX_IN_MEMORY_LOG_LINES),
                    };
                  });
                } else if (delta?.stream === 'whatsappMirror' && delta.latest) {
                  const latestEntry = delta.latest as WhatsappMirrorLogEntry;
                  setState((prev) => {
                    if (!prev) return prev;
                    const rest = (prev.whatsappMirrorLog || []).filter(
                      (item) => item.id !== latestEntry.id,
                    );
                    return {
                      ...prev,
                      whatsappMirrorLog: [latestEntry, ...rest].slice(0, MAX_IN_MEMORY_LOG_LINES),
                    };
                  });
                }
                break;
              }
              case 'init':
              case 'state:synced': {
                const snap = msg.payload as AppStateSnapshot;
                setState({
                  ...snap,
                  groupForwardLog: (snap.groupForwardLog || []).slice(0, MAX_IN_MEMORY_LOG_LINES),
                  whatsappMirrorLog: (snap.whatsappMirrorLog || []).slice(
                    0,
                    MAX_IN_MEMORY_LOG_LINES,
                  ),
                });
                setIsLoading(false);
                break;
              }
              case 'price:updated':
              case 'product:updated': {
                const updated = msg.payload as MonitoredProduct;
                setState((prev) => {
                  if (!prev) return prev;
                  return {
                    ...prev,
                    products: prev.products.map((p) => (p.id === updated.id ? updated : p)),
                  };
                });
                break;
              }
              case 'product:created': {
                const created = msg.payload as MonitoredProduct;
                setState((prev) => {
                  if (!prev) return prev;
                  if (prev.products.some((p) => p.id === created.id)) return prev;
                  return {
                    ...prev,
                    products: [created, ...prev.products],
                  };
                });
                break;
              }
              case 'product:deleted': {
                const {id} = msg.payload as {id: string};
                setState((prev) => {
                  if (!prev) return prev;
                  return {
                    ...prev,
                    products: prev.products.filter((p) => p.id !== id),
                  };
                });
                break;
              }
              case 'products:synced': {
                const products = msg.payload as MonitoredProduct[];
                setState((prev) => (prev ? {...prev, products} : prev));
                break;
              }
              case 'alert:triggered': {
                const alert = msg.payload as AlertNotification;
                setState((prev) => {
                  if (!prev) return prev;
                  if (prev.alerts.some((a) => a.id === alert.id)) return prev;
                  return {
                    ...prev,
                    alerts: [alert, ...prev.alerts].slice(0, 60),
                  };
                });
                onNewAlertRef.current?.(alert);
                break;
              }
              case 'alert:updated': {
                const updated = msg.payload as AlertNotification;
                setState((prev) => {
                  if (!prev) return prev;
                  return {
                    ...prev,
                    alerts: prev.alerts.map((a) => (a.id === updated.id ? updated : a)),
                  };
                });
                break;
              }
              case 'alerts:synced': {
                const alerts = msg.payload as AlertNotification[];
                setState((prev) => (prev ? {...prev, alerts} : prev));
                break;
              }
              case 'store:created': {
                const created = msg.payload as StoreConfig;
                setState((prev) => {
                  if (!prev) return prev;
                  if (prev.stores.some((s) => s.id === created.id)) return prev;
                  return {
                    ...prev,
                    stores: [...prev.stores, created],
                  };
                });
                break;
              }
              case 'store:updated': {
                const updated = msg.payload as StoreConfig;
                setState((prev) => {
                  if (!prev) return prev;
                  return {
                    ...prev,
                    stores: prev.stores.map((s) => (s.id === updated.id ? updated : s)),
                  };
                });
                break;
              }
              case 'store:deleted': {
                const {id} = msg.payload as {id: string};
                setState((prev) => {
                  if (!prev) return prev;
                  return {
                    ...prev,
                    stores: prev.stores.filter((s) => s.id !== id),
                  };
                });
                break;
              }
              case 'savings:updated': {
                const monthlySavings = msg.payload as MonthlySavingsEntry[];
                setState((prev) => (prev ? {...prev, monthlySavings} : prev));
                break;
              }
              case 'bot:updated':
              case 'botConfig:synced': {
                const botConfig = msg.payload as BotConfig;
                setState((prev) => (prev ? {...prev, botConfig} : prev));
                break;
              }
              case 'announcedDeals:synced': {
                const rawDeals = Array.isArray(msg.payload)
                  ? (msg.payload as AnnouncedDeal[])
                  : [];
                const seenIds = new Set<string>();
                const announcedDeals = rawDeals.filter((d) => {
                  if (!d?.id || seenIds.has(d.id)) return false;
                  seenIds.add(d.id);
                  return true;
                });
                setState((prev) => (prev ? {...prev, announcedDeals} : prev));
                break;
              }
              case 'dealFeedMeta:synced': {
                const dealFeedMeta = msg.payload as DealFeedMeta;
                setState((prev) => (prev ? {...prev, dealFeedMeta} : prev));
                break;
              }
              case 'coupons:synced': {
                const {coupons, couponMeta} = msg.payload as {
                  coupons: StoreCoupon[];
                  couponMeta: CouponSyncMeta;
                };
                setState((prev) => (prev ? {...prev, coupons, couponMeta} : prev));
                break;
              }
              case 'groupForwardLog:synced': {
                const groupForwardLog = (msg.payload as GroupForwardEntry[]).slice(
                  0,
                  MAX_IN_MEMORY_LOG_LINES,
                );
                setState((prev) => (prev ? {...prev, groupForwardLog} : prev));
                break;
              }
              case 'whatsappMirrorLog:synced': {
                const whatsappMirrorLog = (msg.payload as WhatsappMirrorLogEntry[]).slice(
                  0,
                  MAX_IN_MEMORY_LOG_LINES,
                );
                setState((prev) => (prev ? {...prev, whatsappMirrorLog} : prev));
                break;
              }
              case 'whatsappQueue:synced': {
                const whatsappQueueStatus = msg.payload as WhatsappQueueStatus;
                setState((prev) => (prev ? {...prev, whatsappQueueStatus} : prev));
                break;
              }
              case 'whatsappDirect:status': {
                const payload = msg.payload as {
                  status?: 'disconnected' | 'connecting' | 'qr_ready' | 'connected' | 'error';
                  connected?: boolean;
                  connectedPhone?: string | null;
                  connectedName?: string | null;
                  connectedAt?: string | null;
                  groupsCount?: number;
                  lastError?: string | null;
                  activeGroupJid?: string;
                  activeGroupName?: string;
                };
                if (typeof window !== 'undefined') {
                  window.dispatchEvent(
                    new CustomEvent('megaachados:whatsapp-status-changed', {detail: payload}),
                  );
                }
                break;
              }
              case 'whatsappDirect:groups':
              case 'whatsappDirect:groupsUpdated': {
                const payload = msg.payload as {
                  count?: number;
                  groups?: Array<{
                    id: string;
                    subject: string;
                    size: number;
                    announce?: boolean;
                    isCommunityAnnounce?: boolean;
                  }>;
                  activeGroupJid?: string;
                  activeGroupName?: string;
                };
                if (typeof window !== 'undefined') {
                  window.dispatchEvent(
                    new CustomEvent('megaachados:whatsapp-groups-updated', {detail: payload}),
                  );
                }
                break;
              }
              default:
                unhandledType = true;
                break;
            }
          } catch (handlerErr) {
            const endPerfMs = performance.now();
            const handlerDurationMs = Number((endPerfMs - parseEndPerfMs).toFixed(3));
            const totalProcessingMs = Number((endPerfMs - startPerfMs).toFixed(3));
            const totalDisplayMs = Number(
              ((estimatedTransitLagMs ?? 0) + totalProcessingMs).toFixed(3),
            );
            recordDiagnostic({
              seq: currentSeq,
              type: msg.type,
              status: 'deserialization_error',
              receivedAtIso,
              displayedAtIso: null,
              serverTimestamp: msg.timestamp ?? null,
              rawByteSize,
              parseDurationMs,
              handlerDurationMs,
              renderCommitMs: 0,
              totalProcessingMs,
              totalDisplayMs,
              exceedsTwoSeconds: totalDisplayMs > thresholdMsRef.current,
              rawClockDeltaMs,
              estimatedTransitLagMs,
              payloadSummary: summarizePayload(msg.type, msg.payload),
              payload: msg.payload,
              errorDetail:
                handlerErr instanceof Error
                  ? `Erro ao aplicar payload no estado (${handlerErr.name}: ${handlerErr.message})`
                  : 'Erro ao aplicar payload no estado',
            });
            return;
          }

          const endPerfMs = performance.now();
          const handlerDurationMs = Number((endPerfMs - parseEndPerfMs).toFixed(3));
          const totalProcessingMs = Number((endPerfMs - startPerfMs).toFixed(3));
          const isDelayed =
            totalProcessingMs > PROCESSING_DELAY_THRESHOLD_MS ||
            (estimatedTransitLagMs !== null && estimatedTransitLagMs > TRANSIT_LAG_THRESHOLD_MS);

          let status: SocketDiagnosticStatus = 'ok';
          let errorDetail: string | undefined;
          if (schemaError) {
            status = 'schema_warning';
            errorDetail = schemaError;
          } else if (unhandledType) {
            status = 'unhandled_type';
            errorDetail = `Tipo de evento WebSocket não reconhecido: "${msg.type}"`;
          } else if (isDelayed) {
            status = 'delayed';
          }

          scheduleDisplayCommitRecord(
            {
              seq: currentSeq,
              type: msg.type,
              status,
              receivedAtIso,
              serverTimestamp: msg.timestamp ?? null,
              rawByteSize,
              parseDurationMs,
              handlerDurationMs,
              totalProcessingMs,
              rawClockDeltaMs,
              estimatedTransitLagMs,
              payloadSummary: summarizePayload(msg.type, msg.payload),
              payload: null,
              errorDetail,
            },
            endPerfMs,
          );
        };

        ws.onclose = (closeEvent) => {
          console.debug(
            `[useBotSocket][Diagnóstico] WebSocket fechado (code=${closeEvent.code}, reason=${closeEvent.reason || 'n/a'}, clean=${closeEvent.wasClean}).`,
          );
          if (!pausedByHiddenTab && !isTabHidden()) {
            scheduleReconnect();
          }
        };

        ws.onerror = (errEvent) => {
          console.debug('[useBotSocket][Diagnóstico] Erro no transporte WebSocket:', errEvent);
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
        };
      } catch (connectErr) {
        console.debug('[useBotSocket][Diagnóstico] Falha ao inicializar WebSocket:', connectErr);
        scheduleReconnect();
      }
    };

    let lastSeenPublishedAt = '';
    let lastSeenScanCompletedAt = '';
    let lastSeenDealsCount = -1;
    let wasPublishingMeta = false;
    let metaPollInFlight = false;

    const pollDealsMeta = async () => {
      if (disposed || isTabHidden() || metaPollInFlight) return;
      // Skip redundant HTTP polling while WebSocket is healthy (real-time deltas handle updates)
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) return;
      metaPollInFlight = true;
      try {
        const resp = await fetch('/api/deals/meta');
        if (!resp.ok || disposed) return;
        const meta = (await resp.json()) as {
          ok?: boolean;
          dealsCount?: number;
          lastPublishedAt?: string | null;
          lastScanCompletedAt?: string | null;
          nextPublishAt?: string | null;
          isPublishing?: boolean;
          scanStartedAt?: string | null;
          lastScanTrigger?: 'scheduler' | 'cron' | 'manual' | null;
          lastCycleReport?: DealFeedMeta['lastCycleReport'];
          recentCycleReports?: DealFeedMeta['recentCycleReports'];
        };
        if (!meta?.ok || disposed) return;

        const nextPublishedAt = meta.lastPublishedAt || '';
        const nextScanCompletedAt = meta.lastScanCompletedAt || '';
        const nextDealsCount = typeof meta.dealsCount === 'number' ? meta.dealsCount : -1;
        const isPubNow = Boolean(meta.isPublishing);

        // Keep dealFeedMeta & diagnostics live even if WS is disconnected
        setState((prev) => {
          if (!prev) return prev;
          const prevMeta = prev.dealFeedMeta;
          const updatedMeta: DealFeedMeta = {
            lastPublishedAt: nextPublishedAt || prevMeta?.lastPublishedAt || new Date().toISOString(),
            nextPublishAt: meta.nextPublishAt || prevMeta?.nextPublishAt || new Date().toISOString(),
            publishIntervalMinutes: prevMeta?.publishIntervalMinutes || 5,
            isPublishing: isPubNow,
            scanStartedAt: meta.scanStartedAt ?? null,
            lastScanCompletedAt: nextScanCompletedAt || prevMeta?.lastScanCompletedAt || null,
            lastScanTrigger: meta.lastScanTrigger || prevMeta?.lastScanTrigger,
            lastCycleReport: meta.lastCycleReport || prevMeta?.lastCycleReport,
            recentCycleReports:
              Array.isArray(meta.recentCycleReports) && meta.recentCycleReports.length > 0
                ? meta.recentCycleReports
                : prevMeta?.recentCycleReports,
          };
          return {...prev, dealFeedMeta: updatedMeta};
        });

        const hasInitializedBaseline = lastSeenPublishedAt !== '' || lastSeenDealsCount >= 0;
        const publishedAdvanced =
          Boolean(nextPublishedAt) && nextPublishedAt !== lastSeenPublishedAt;
        const scanCompletedAdvanced =
          Boolean(nextScanCompletedAt) && nextScanCompletedAt !== lastSeenScanCompletedAt;
        const dealsCountChanged =
          nextDealsCount >= 0 && lastSeenDealsCount >= 0 && nextDealsCount !== lastSeenDealsCount;
        const justFinishedPublishing = wasPublishingMeta && !isPubNow;

        lastSeenPublishedAt = nextPublishedAt || lastSeenPublishedAt;
        lastSeenScanCompletedAt = nextScanCompletedAt || lastSeenScanCompletedAt;
        if (nextDealsCount >= 0) lastSeenDealsCount = nextDealsCount;
        wasPublishingMeta = isPubNow;

        if (
          hasInitializedBaseline &&
          (publishedAdvanced || scanCompletedAdvanced || dealsCountChanged || justFinishedPublishing)
        ) {
          lastDeltaRefreshAtMs = Date.now();
          void fetchSnapshot();
        }
      } catch {
        // Ignore transient polling network errors
      } finally {
        metaPollInFlight = false;
      }
    };

    const dealsMetaPollInterval = window.setInterval(() => {
      void pollDealsMeta();
    }, 90_000);

    const handleVisibilityChange = () => {
      if (disposed) return;
      if (isTabHidden()) {
        if (reconnectTimerRef.current !== null) {
          window.clearTimeout(reconnectTimerRef.current);
          reconnectTimerRef.current = null;
        }
        if (deltaRefreshTimer !== null) {
          window.clearTimeout(deltaRefreshTimer);
          deltaRefreshTimer = null;
        }
        if (hiddenPauseTimer === null) {
          hiddenPauseTimer = window.setTimeout(() => {
            hiddenPauseTimer = null;
            if (!disposed && isTabHidden()) {
              pausedByHiddenTab = true;
              const activeWs = wsRef.current;
              if (
                activeWs &&
                (activeWs.readyState === WebSocket.OPEN ||
                  activeWs.readyState === WebSocket.CONNECTING)
              ) {
                activeWs.close(1000, 'tab_hidden');
              }
            }
          }, HIDDEN_TAB_WS_PAUSE_DELAY_MS);
        }
      } else {
        if (hiddenPauseTimer !== null) {
          window.clearTimeout(hiddenPauseTimer);
          hiddenPauseTimer = null;
        }
        const wasPaused = pausedByHiddenTab;
        pausedByHiddenTab = false;
        const activeWs = wsRef.current;
        if (
          !activeWs ||
          activeWs.readyState === WebSocket.CLOSED ||
          activeWs.readyState === WebSocket.CLOSING
        ) {
          reconnectAttempt = 0;
          connect();
        }
        if (wasPaused || needsRefreshOnVisible) {
          needsRefreshOnVisible = false;
          lastDeltaRefreshAtMs = Date.now();
          void fetchSnapshot();
        } else {
          void pollDealsMeta();
        }
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    if (!isTabHidden()) {
      connect();
      void pollDealsMeta();
    } else {
      pausedByHiddenTab = true;
    }

    return () => {
      disposed = true;
      window.clearInterval(dealsMetaPollInterval);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      if (hiddenPauseTimer !== null) {
        window.clearTimeout(hiddenPauseTimer);
      }
      if (deltaRefreshTimer !== null) {
        window.clearTimeout(deltaRefreshTimer);
      }
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
      }
      const ws = wsRef.current;
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        ws.close();
      }
    };
  }, [fetchSnapshot, recordDiagnostic, scheduleDisplayCommitRecord]);

  const patchLocalBotConfig = useCallback((nextBotConfig: BotConfig) => {
    setState((prev) => (prev ? {...prev, botConfig: nextBotConfig} : prev));
  }, []);

  const patchLocalStores = useCallback(
    (updater: (prevStores: AppStateSnapshot['stores']) => AppStateSnapshot['stores']) => {
      setState((prev) => (prev ? {...prev, stores: updater(prev.stores)} : prev));
    },
    [],
  );

  return {
    state,
    connectionState,
    isLoading,
    error,
    refresh: fetchSnapshot,
    patchLocalBotConfig,
    patchLocalStores,
    getDiagnosticsSummary,
    clearDiagnostics,
    simulateDiagnosticMessage,
  };
}
