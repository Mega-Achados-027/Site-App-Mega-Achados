import type {AppStateSnapshot, BotConfig} from '../types.ts';
import type {SocketDiagnosticEntry, SocketDiagnosticsSummary} from '../hooks/useBotSocket.ts';

interface ServerPingSnapshot {
  ok?: boolean;
  serverTime?: string;
  botEnabled?: boolean;
  botProcessingMs?: number;
  lastDeepCycleDurationMs?: number;
  whatsappConnected?: boolean;
  whatsappConnectionState?: string;
  queueLength?: number;
  retentionHours?: number;
  lastCleanupAt?: string | null;
  lastPrunedCount?: number;
}

function formatLineDivider(char = '=', length = 88): string {
  return char.repeat(length);
}

function safeJsonStringify(value: unknown, maxChars = 12000): string {
  try {
    const formatted = JSON.stringify(value, null, 2);
    if (!formatted) return 'null';
    if (formatted.length > maxChars) {
      return `${formatted.slice(0, maxChars)}\n... [truncado em ${maxChars} caracteres de ${formatted.length} totais]`;
    }
    return formatted;
  } catch (err) {
    return `[Erro ao serializar payload: ${err instanceof Error ? err.message : String(err)}]`;
  }
}

export async function exportDiagnosticLogsAsTxt(options?: {
  botConfig?: BotConfig;
}): Promise<{fileName: string; totalEntries: number; byteSize: number}> {
  const now = new Date();
  const generatedIso = now.toISOString();
  const generatedBrasilia = now.toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
  });

  const diagApi = typeof window !== 'undefined' ? window.__BOT_SOCKET_DIAGNOSTICS__ : undefined;
  const summary: SocketDiagnosticsSummary = diagApi?.getSummary() ?? {
    totalFrames: 0,
    deserializationErrors: 0,
    schemaWarnings: 0,
    delayedFrames: 0,
    bottleneckTwoSecFrames: 0,
    avgDisplayMs: 0,
    maxDisplayMs: 0,
    thresholdMs: options?.botConfig?.performanceAlertThresholdMs || 2000,
    estimatedClockOffsetMs: null,
    lastFrameAt: null,
    recentLogs: [],
  };
  const entries: SocketDiagnosticEntry[] = diagApi?.getLogs() ?? summary.recentLogs ?? [];

  let pingData: ServerPingSnapshot | null = null;
  let measuredPingRttMs: number | null = null;
  try {
    const startPerf = performance.now();
    const pingResp = await fetch('/api/bot/ping', {cache: 'no-store'});
    if (pingResp.ok) {
      measuredPingRttMs = Math.round(performance.now() - startPerf);
      pingData = (await pingResp.json()) as ServerPingSnapshot;
    }
  } catch {
    // Server ping is optional if offline
  }

  let serverState: AppStateSnapshot | null = null;
  try {
    const stateResp = await fetch('/api/state', {cache: 'no-store'});
    if (stateResp.ok) {
      serverState = (await stateResp.json()) as AppStateSnapshot;
    }
  } catch {
    // Optional snapshot fallback
  }

  const activeBotConfig = options?.botConfig ?? serverState?.botConfig;

  const lines: string[] = [];
  lines.push(formatLineDivider('='));
  lines.push('MEGA ACHADOS 027 - RELATÓRIO TÉCNICO COMPLETO DE DIAGNÓSTICO DO BOT');
  lines.push(formatLineDivider('='));
  lines.push(`Gerado em (Brasília): ${generatedBrasilia}`);
  lines.push(`Gerado em (ISO UTC) : ${generatedIso}`);
  if (typeof window !== 'undefined') {
    lines.push(`URL do Painel       : ${window.location.href}`);
    lines.push(`Navegador / Agente  : ${window.navigator.userAgent}`);
  }
  lines.push('');

  lines.push(formatLineDivider('-'));
  lines.push('1. STATUS DE SINCRONIZAÇÃO (SERVIDOR <-> BOT) & REDE');
  lines.push(formatLineDivider('-'));
  lines.push(
    `Ping Atual (RTT)            : ${measuredPingRttMs !== null ? `${measuredPingRttMs} ms` : 'Indisponível'}`,
  );
  lines.push(
    `Ping Máx. Aceitável         : ${activeBotConfig?.maxAcceptablePingMs ?? 300} ms`,
  );
  lines.push(
    `Status de Latência da Rede  : ${
      measuredPingRttMs !== null &&
      measuredPingRttMs > (activeBotConfig?.maxAcceptablePingMs ?? 300)
        ? 'ALERTA: CONEXÃO LENTA (ACIMA DO LIMITE)'
        : 'NORMAL'
    }`,
  );
  lines.push(
    `Processamento Interno Bot   : ${
      typeof pingData?.botProcessingMs === 'number' ? `${pingData.botProcessingMs} ms` : 'N/A'
    }`,
  );
  lines.push(
    `Último Ciclo Deep Scan      : ${
      typeof pingData?.lastDeepCycleDurationMs === 'number'
        ? `${pingData.lastDeepCycleDurationMs} ms`
        : 'N/A'
    }`,
  );
  lines.push(
    `Estado Conexão WhatsApp     : ${
      pingData?.whatsappConnectionState ?? 'N/A'
    } (Conectado: ${pingData?.whatsappConnected ? 'SIM' : 'NÃO'})`,
  );
  lines.push(
    `Fila Anti-Banimento WhatsApp: ${
      pingData?.queueLength ?? serverState?.whatsappQueueStatus?.pendingCount ?? 0
    } item(ns) na fila`,
  );
  lines.push('');

  lines.push(formatLineDivider('-'));
  lines.push('2. CONFIGURAÇÕES ATIVAS DO BOT & DIAGNÓSTICO');
  lines.push(formatLineDivider('-'));
  if (activeBotConfig) {
    lines.push(`Robô Ativo                  : ${activeBotConfig.enabled ? 'SIM' : 'NÃO'}`);
    lines.push(`Intervalo de Varredura      : ${activeBotConfig.scanIntervalSec}s`);
    lines.push(
      `Retenção de Logs            : ${activeBotConfig.diagnosticLogRetentionHours ?? 24} horas`,
    );
    lines.push(
      `Limiar Alerta Performance   : ${activeBotConfig.performanceAlertThresholdMs ?? 2000} ms`,
    );
    lines.push(
      `Ping Máx. ("Conexão Lenta") : ${activeBotConfig.maxAcceptablePingMs ?? 300} ms`,
    );
    lines.push(
      `Modo Silencioso Global      : ${activeBotConfig.globalSilentMode ? 'ATIVADO' : 'DESATIVADO'}`,
    );
    lines.push(
      `Alertas Sonoros             : ${activeBotConfig.soundAlertsEnabled ? 'ATIVADOS' : 'DESATIVADOS'}`,
    );
    lines.push(
      `Alertas por E-mail          : ${
        activeBotConfig.emailAlertsEnabled
          ? `ATIVADOS (${activeBotConfig.emailRecipient || 'sem destinatário'})`
          : 'DESATIVADOS'
      }`,
    );
    lines.push(
      `Grupo WhatsApp Vinculado    : ${activeBotConfig.whatsappGroupName || 'Nenhum'} (${
        activeBotConfig.whatsappGroupJid || 'sem JID'
      })`,
    );
    lines.push(
      `Última Limpeza Automática   : ${
        activeBotConfig.lastDiagnosticCleanupAt || pingData?.lastCleanupAt || 'Ainda não executada'
      } (${activeBotConfig.lastDiagnosticPrunedCount ?? pingData?.lastPrunedCount ?? 0} removidos)`,
    );
  } else {
    lines.push('Configurações do bot indisponíveis no momento da exportação.');
  }
  lines.push('');

  lines.push(formatLineDivider('-'));
  lines.push('3. MÉTRICAS DE PERFORMANCE EM TEMPO REAL (useBotSocket)');
  lines.push(formatLineDivider('-'));
  lines.push(`Total de Frames Capturados  : ${summary.totalFrames}`);
  lines.push(`Logs Retidos em Memória     : ${entries.length}`);
  lines.push(`Tempo Médio (Recepção→Painel): ${summary.avgDisplayMs.toFixed(2)} ms`);
  lines.push(`Pico Máximo de Processamento: ${summary.maxDisplayMs.toFixed(2)} ms`);
  lines.push(`Limiar de Gargalo Vermelho  : ${summary.thresholdMs} ms`);
  lines.push(`Gargalos Críticos (>Limiar) : ${summary.bottleneckTwoSecFrames}`);
  lines.push(`Frames com Atraso (>16ms)   : ${summary.delayedFrames}`);
  lines.push(`Erros de Desserialização    : ${summary.deserializationErrors}`);
  lines.push(`Alertas de Schema/Tipo      : ${summary.schemaWarnings}`);
  lines.push(
    `Clock Offset Estimado       : ${
      summary.estimatedClockOffsetMs !== null ? `${summary.estimatedClockOffsetMs} ms` : 'N/A'
    }`,
  );
  lines.push(`Último Frame Recebido em    : ${summary.lastFrameAt || 'N/A'}`);
  lines.push('');

  lines.push(formatLineDivider('-'));
  lines.push(`4. LOGS DETALHADOS DE DIAGNÓSTICO WEBSOCKET (${entries.length} REGISTROS)`);
  lines.push(formatLineDivider('-'));

  if (entries.length === 0) {
    lines.push('Nenhum frame WebSocket registrado no buffer atual.');
  } else {
    entries.forEach((entry, index) => {
      const isOverThreshold =
        entry.exceedsTwoSeconds || entry.totalDisplayMs > (summary.thresholdMs || 2000);
      lines.push(
        `[${index + 1}/${entries.length}] Frame #${entry.seq} | Evento: ${entry.type} | Status: ${entry.status.toUpperCase()}${
          isOverThreshold ? ` [ALERTA VERMELHO > ${summary.thresholdMs}ms]` : ''
        }`,
      );
      lines.push(
        `  Recebido em : ${entry.receivedAtIso} | Exibido em: ${entry.displayedAtIso || 'N/A'} | Server TS: ${
          entry.serverTimestamp || 'N/A'
        }`,
      );
      lines.push(
        `  Tempos (ms) : Total Fim-a-Fim=${entry.totalDisplayMs.toFixed(2)}ms | Trânsito=${(
          entry.estimatedTransitLagMs ?? 0
        ).toFixed(2)}ms | JSON.parse=${entry.parseDurationMs.toFixed(
          2,
        )}ms | Handler=${entry.handlerDurationMs.toFixed(2)}ms | Render=${entry.renderCommitMs.toFixed(
          2,
        )}ms`,
      );
      lines.push(
        `  Tamanho     : ${entry.rawByteSize} bytes | Resumo: ${entry.payloadSummary}`,
      );
      if (entry.errorDetail) {
        lines.push(`  ERRO/ALERTA : ${entry.errorDetail}`);
      }
      lines.push('  Payload Completo:');
      const indentedPayload = safeJsonStringify(entry.payload)
        .split('\n')
        .map((l) => `    ${l}`)
        .join('\n');
      lines.push(indentedPayload);
      lines.push('');
    });
  }

  if (serverState?.groupForwardLog && serverState.groupForwardLog.length > 0) {
    lines.push(formatLineDivider('-'));
    lines.push(
      `5. HISTÓRICO RECENTE DE DISPAROS WHATSAPP (${serverState.groupForwardLog.length} REGISTROS)`,
    );
    lines.push(formatLineDivider('-'));
    serverState.groupForwardLog.slice(0, 30).forEach((item) => {
      lines.push(
        `- [${item.createdAt}] [${item.status.toUpperCase()}] Loja: ${item.storeName} | Produto: ${
          item.productName
        } | Preço: R$ ${item.price.toFixed(2)} | Grupo: ${item.groupName}${
          item.lastAttemptDetail ? ` | Detalhe: ${item.lastAttemptDetail}` : ''
        }`,
      );
    });
    lines.push('');
  }

  lines.push(formatLineDivider('='));
  lines.push('FIM DO RELATÓRIO DE DIAGNÓSTICO');
  lines.push(formatLineDivider('='));

  const content = lines.join('\n');
  const pad = (n: number) => String(n).padStart(2, '0');
  const fileStamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(
    now.getHours(),
  )}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  const fileName = `diagnostico-bot-mega-achados-${fileStamp}.txt`;

  const blob = new Blob([content], {type: 'text/plain;charset=utf-8'});
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);

  return {
    fileName,
    totalEntries: entries.length,
    byteSize: blob.size,
  };
}
