import React, {useCallback, useEffect, useState} from 'react';
import {
  AlertTriangle,
  Bell,
  Bot,
  Check,
  Clock,
  Download,
  HardDrive,
  Mail,
  MessageCircle,
  Play,
  Pause,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  ShieldCheck,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type {
  BotConfig,
  DealFeedMeta,
  ParsedTelegramRule,
  SoundAlertTone,
  WhatsappQueueStatus,
} from '../types.ts';
import {
  DEFAULT_WHATSAPP_TEMPLATE,
  extractFooterFromWhatsAppTemplate,
  validateWhatsAppTemplateForSave,
} from '../utils/affiliate.ts';
import {exportDiagnosticLogsAsTxt} from '../utils/diagnosticReport.ts';
import {formatBRL} from '../utils/format.ts';
import {playCustomAlertSound, SOUND_ALERT_TONES} from '../utils/soundAlerts.ts';
import {AdminWhatsAppDirectQrPanel} from './AdminWhatsAppDirectQrPanel.tsx';
import {BotSyncStatusMonitor} from './BotSyncStatusMonitor.tsx';
import {DealScanDiagnosticsPanel} from './DealScanDiagnosticsPanel.tsx';
import {MessagePerformanceMonitor} from './MessagePerformanceMonitor.tsx';
import {WhatsAppConnectionHealthMonitor} from './WhatsAppConnectionHealthMonitor.tsx';
import {WhatsAppWebhookTutorialPanel} from './WhatsAppWebhookTutorialPanel.tsx';
import {useAuth} from '../contexts/AuthContext.tsx';
import {useWhatsappAdmin} from '../contexts/WhatsappAdminContext.tsx';
import {
  saveBotIntegrationToCloud,
  saveWhatsappMirrorToCloud,
} from '../utils/cloudSessionVault.ts';

export interface WhatsAppTestDispatchResult {
  ok: boolean;
  sentToWhatsapp: boolean;
  deliveryChannel: string;
  deliveryDetail: string;
  whatsappMessage: string;
}

interface BotAutomationViewProps {
  botConfig: BotConfig;
  dealFeedMeta?: DealFeedMeta;
  whatsappQueueStatus?: WhatsappQueueStatus;
  pushPermission: NotificationPermission | 'unsupported';
  onRequestPushPermission: () => Promise<NotificationPermission | 'unsupported'>;
  onUpdateBotConfig: (patch: Partial<BotConfig>) => Promise<void>;
  onTestWhatsApp: () => Promise<WhatsAppTestDispatchResult | void>;
  onTestPush: () => Promise<void>;
  onImportTelegram: (payload: string) => Promise<{importedCount: number}>;
  onTriggerFullScan?: () => Promise<void>;
}

const SAMPLE_TELEGRAM_BOT_PAYLOAD = `[
  {
    "produto": "PlayStation 5 Slim Edição Digital 1TB",
    "min_price": 2700,
    "max_price": 3290,
    "min_discount": 12,
    "categoria": "Games",
    "lojas": ["amazon", "kabum", "magalu"]
  },
  {
    "produto": "SSD NVMe Kingston Fury Renegade 2TB",
    "min_price": 680,
    "max_price": 890,
    "min_discount": 15,
    "categoria": "Hardware",
    "lojas": ["kabum", "amazon", "mercadolivre"]
  },
  {
    "produto": "Apple AirPods Pro 2ª Geração USB-C",
    "min_price": 1250,
    "max_price": 1620,
    "min_discount": 10,
    "categoria": "Áudio",
    "lojas": ["amazon", "mercadolivre", "shopee"]
  }
]`;

const WEEKDAY_OPTIONS: Array<{value: number; short: string; label: string}> = [
  {value: 0, short: 'Dom', label: 'Domingo'},
  {value: 1, short: 'Seg', label: 'Segunda'},
  {value: 2, short: 'Ter', label: 'Terça'},
  {value: 3, short: 'Qua', label: 'Quarta'},
  {value: 4, short: 'Qui', label: 'Quinta'},
  {value: 5, short: 'Sex', label: 'Sexta'},
  {value: 6, short: 'Sáb', label: 'Sábado'},
];

const WEEKDAY_SHORT_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function isBotActiveInBrasiliaWindow(
  mode: '24h' | 'custom',
  start: string,
  end: string,
  days: number[],
): boolean {
  if (mode !== 'custom') return true;
  const activeDays = days.length > 0 ? days : [0, 1, 2, 3, 4, 5, 6];
  const parseMin = (hhmm: string) => {
    const [h, m] = hhmm.split(':').map(Number);
    return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
  };
  const startMin = parseMin(start || '08:00');
  const endMin = parseMin(end || '22:00');
  let dayOfWeek = new Date().getDay();
  let minutesOfDay = new Date().getHours() * 60 + new Date().getMinutes();
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Sao_Paulo',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date());
    const wd = parts.find((p) => p.type === 'weekday')?.value || '';
    const hRaw = Number(parts.find((p) => p.type === 'hour')?.value || 0);
    const mRaw = Number(parts.find((p) => p.type === 'minute')?.value || 0);
    if (WEEKDAY_SHORT_MAP[wd] !== undefined) dayOfWeek = WEEKDAY_SHORT_MAP[wd];
    minutesOfDay = (hRaw === 24 ? 0 : hRaw) * 60 + mRaw;
  } catch {
    // Fallback to browser local time
  }
  if (startMin === endMin) return activeDays.includes(dayOfWeek);
  if (startMin < endMin) {
    return activeDays.includes(dayOfWeek) && minutesOfDay >= startMin && minutesOfDay < endMin;
  }
  if (minutesOfDay >= startMin) return activeDays.includes(dayOfWeek);
  if (minutesOfDay < endMin) return activeDays.includes((dayOfWeek + 6) % 7);
  return false;
}

export const BotAutomationView: React.FC<BotAutomationViewProps> = ({
  botConfig,
  dealFeedMeta,
  whatsappQueueStatus,
  pushPermission,
  onRequestPushPermission,
  onUpdateBotConfig,
  onTestWhatsApp,
  onTestPush,
  onImportTelegram,
  onTriggerFullScan,
}) => {
  const {isAdmin, getAdminAuthHeaders} = useAuth();
  const [phone, setPhone] = useState(botConfig.whatsappPhone);
  const [groupName, setGroupName] = useState(botConfig.whatsappGroupName);
  const [webhookUrl, setWebhookUrl] = useState(botConfig.whatsappWebhookUrl);
  const [waFieldsDirty, setWaFieldsDirty] = useState(false);
  const [template, setTemplate] = useState(botConfig.whatsappTemplate || DEFAULT_WHATSAPP_TEMPLATE);
  const [templateDirty, setTemplateDirty] = useState(false);
  const [templateValidationError, setTemplateValidationError] = useState<string | null>(null);
  const [savingWaSection, setSavingWaSection] = useState(false);
  const [waSaveFeedback, setWaSaveFeedback] = useState<{ok: boolean; text: string} | null>(null);
  const [waTestFeedback, setWaTestFeedback] = useState<{
    ok: boolean;
    text: string;
    preview?: string;
  } | null>(null);
  const [queueActionBusy, setQueueActionBusy] = useState<'refresh' | 'clear' | 'restart' | null>(
    null,
  );
  const [queueFeedback, setQueueFeedback] = useState<{ok: boolean; text: string} | null>(null);
  const [scanInterval, setScanInterval] = useState(String(botConfig.scanIntervalSec));
  const [autoDispatchWA, setAutoDispatchWA] = useState(botConfig.autoDispatchWhatsApp);
  const [queueRemainingSec, setQueueRemainingSec] = useState<number | null>(null);

  // Centralized live server-side WhatsApp state shared across all admin tabs/sections
  const {
    status: waAdminStatus,
    activeGroupName: waBootstrapGroupName,
    refreshingStatus: refreshingWaStatus,
    refreshBootstrap: refreshWaBootstrap,
  } = useWhatsappAdmin();

  const waServerStatus = waAdminStatus?.status || 'disconnected';
  const waServerConnected = Boolean(waAdminStatus?.connected);
  const waConnectedPhone = waAdminStatus?.connectedPhone || null;
  const waLastError = waServerConnected ? null : waAdminStatus?.lastError || null;

  useEffect(() => {
    if (!waFieldsDirty && waBootstrapGroupName && !groupName.trim()) {
      setGroupName(waBootstrapGroupName);
    }
  }, [waBootstrapGroupName, waFieldsDirty, groupName]);

  const handleRefreshWhatsappStatus = useCallback(
    async (notifyChildren = true) => {
      if (!isAdmin) return;
      await refreshWaBootstrap({
        forceRefreshGroups: waServerConnected,
        notifyChildren,
      });
    },
    [isAdmin, refreshWaBootstrap, waServerConnected],
  );

  // Telegram Group/Channel auto-dispatch config (receives same offers as WhatsApp)
  const [tgGroupEnabled, setTgGroupEnabled] = useState(Boolean(botConfig.telegramGroupEnabled));
  const [tgBotTokenInput, setTgBotTokenInput] = useState('');
  const [tgTokenConfiguredLive, setTgTokenConfiguredLive] = useState(
    Boolean(botConfig.telegramBotTokenConfigured),
  );
  const [tgChatId, setTgChatId] = useState(botConfig.telegramChatId || '');
  const [tgGroupName, setTgGroupName] = useState(botConfig.telegramGroupName || '');
  const [tgInputsUnlocked, setTgInputsUnlocked] = useState(false);
  const [savingTgGroup, setSavingTgGroup] = useState(false);
  const [testingTgGroup, setTestingTgGroup] = useState(false);
  const [tgGroupFeedback, setTgGroupFeedback] = useState<{ok: boolean; text: string} | null>(null);

  useEffect(() => {
    setTgGroupEnabled(Boolean(botConfig.telegramGroupEnabled));
    setTgTokenConfiguredLive(Boolean(botConfig.telegramBotTokenConfigured));
    setTgChatId(botConfig.telegramChatId || '');
    setTgGroupName(botConfig.telegramGroupName || '');
  }, [
    botConfig.telegramGroupEnabled,
    botConfig.telegramBotTokenConfigured,
    botConfig.telegramChatId,
    botConfig.telegramGroupName,
  ]);

  // Load real persisted Telegram config directly from backend (Redis + env fallback) on panel mount
  useEffect(() => {
    if (!isAdmin) return;
    let active = true;
    void (async () => {
      try {
        const headers = await getAdminAuthHeaders();
        const resp = await fetch('/api/admin/telegram-group/config', {headers});
        if (!resp.ok || !active) return;
        const data = (await resp.json()) as {
          ok?: boolean;
          enabled?: boolean;
          botTokenConfigured?: boolean;
          chatId?: string;
          chatName?: string;
        };
        if (!active || !data?.ok) return;
        setTgGroupEnabled(Boolean(data.enabled));
        setTgTokenConfiguredLive(Boolean(data.botTokenConfigured));
        setTgChatId(String(data.chatId || ''));
        setTgGroupName(String(data.chatName || ''));
      } catch {
        // Non-fatal: fallback to botConfig props
      }
    })();
    return () => {
      active = false;
    };
  }, [isAdmin, getAdminAuthHeaders]);

  useEffect(() => {
    if (!waFieldsDirty) {
      setPhone(botConfig.whatsappPhone || '');
      setGroupName(botConfig.whatsappGroupName || '');
      setWebhookUrl(botConfig.whatsappWebhookUrl || '');
      setScanInterval(String(botConfig.scanIntervalSec || 20));
      setAutoDispatchWA(botConfig.autoDispatchWhatsApp !== false);
    }
  }, [
    botConfig.whatsappPhone,
    botConfig.whatsappGroupName,
    botConfig.whatsappWebhookUrl,
    botConfig.scanIntervalSec,
    botConfig.autoDispatchWhatsApp,
    waFieldsDirty,
  ]);

  useEffect(() => {
    if (botConfig.whatsappTemplate && !templateDirty) {
      setTemplate(botConfig.whatsappTemplate);
    }
  }, [botConfig.whatsappTemplate, templateDirty]);

  useEffect(() => {
    if (!whatsappQueueStatus?.nextSendAt) {
      setQueueRemainingSec(null);
      return;
    }
    const maxCap =
      typeof whatsappQueueStatus.nextDelaySec === 'number' && whatsappQueueStatus.nextDelaySec > 0
        ? whatsappQueueStatus.nextDelaySec
        : null;
    const rawInitial =
      typeof whatsappQueueStatus.remainingSec === 'number'
        ? whatsappQueueStatus.remainingSec
        : Math.max(
            0,
            Math.ceil((new Date(whatsappQueueStatus.nextSendAt).getTime() - Date.now()) / 1000),
          );
    const initialSec = maxCap !== null ? Math.min(maxCap, Math.max(0, rawInitial)) : Math.max(0, rawInitial);
    const receivedAtMs = Date.now();

    const updateRemaining = () => {
      const elapsedSec = Math.floor((Date.now() - receivedAtMs) / 1000);
      const nextVal = Math.max(0, initialSec - elapsedSec);
      setQueueRemainingSec(maxCap !== null ? Math.min(maxCap, nextVal) : nextVal);
    };
    updateRemaining();
    const timer = window.setInterval(updateRemaining, 1000);
    return () => window.clearInterval(timer);
  }, [whatsappQueueStatus?.nextSendAt, whatsappQueueStatus?.remainingSec, whatsappQueueStatus?.nextDelaySec]);

  const [pushEnabled, setPushEnabled] = useState(botConfig.pushEnabled);
  const [pushMinDiscount, setPushMinDiscount] = useState(String(botConfig.pushMinDiscount));
  const [globalSilentMode, setGlobalSilentMode] = useState<boolean>(
    Boolean(botConfig.globalSilentMode),
  );
  const [soundAlertsEnabled, setSoundAlertsEnabled] = useState<boolean>(
    botConfig.soundAlertsEnabled ?? true,
  );
  const [soundAlertTone, setSoundAlertTone] = useState<SoundAlertTone>(
    botConfig.soundAlertTone || 'radar_siren',
  );
  const [soundAlertVolume, setSoundAlertVolume] = useState<number>(
    botConfig.soundAlertVolume ?? 80,
  );
  const [soundAlertMinDiscount, setSoundAlertMinDiscount] = useState<string>(
    String(botConfig.soundAlertMinDiscount ?? 10),
  );
  const [soundAlertCriticalOnly, setSoundAlertCriticalOnly] = useState<boolean>(
    botConfig.soundAlertCriticalOnly ?? true,
  );
  const [emailAlertsEnabled, setEmailAlertsEnabled] = useState<boolean>(
    Boolean(botConfig.emailAlertsEnabled),
  );
  const [emailRecipient, setEmailRecipient] = useState<string>(
    botConfig.emailRecipient || '',
  );
  const [emailOnlyTargetPrice, setEmailOnlyTargetPrice] = useState<boolean>(
    botConfig.emailOnlyTargetPrice ?? true,
  );
  const [emailWebhookUrl, setEmailWebhookUrl] = useState<string>(
    botConfig.emailWebhookUrl || '',
  );
  const [testingEmail, setTestingEmail] = useState(false);
  const [emailTestFeedback, setEmailTestFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [diagnosticLogRetentionHours, setDiagnosticLogRetentionHours] = useState<number>(
    botConfig.diagnosticLogRetentionHours || 24,
  );
  const [performanceAlertThresholdMs, setPerformanceAlertThresholdMs] = useState<string>(
    String(botConfig.performanceAlertThresholdMs || 2000),
  );
  const [maxAcceptablePingMs, setMaxAcceptablePingMs] = useState<string>(
    String(botConfig.maxAcceptablePingMs || 300),
  );
  const [cleaningLogsNow, setCleaningLogsNow] = useState(false);
  const [exportingDiagTxt, setExportingDiagTxt] = useState(false);
  const [cleanupFeedback, setCleanupFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [imageCacheEntriesCount, setImageCacheEntriesCount] = useState<number | null>(null);
  const [loadingImageCacheCount, setLoadingImageCacheCount] = useState(false);
  const [clearingImageCache, setClearingImageCache] = useState(false);
  const [imageCacheFeedback, setImageCacheFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [quietStart, setQuietStart] = useState(botConfig.quietHoursStart);
  const [quietEnd, setQuietEnd] = useState(botConfig.quietHoursEnd);
  const [scheduleMode, setScheduleMode] = useState<'24h' | 'custom'>(
    botConfig.botScheduleMode === 'custom' ? 'custom' : '24h',
  );
  const [scheduleStart, setScheduleStart] = useState(botConfig.botScheduleStart || '08:00');
  const [scheduleEnd, setScheduleEnd] = useState(botConfig.botScheduleEnd || '22:00');
  const [scheduleDays, setScheduleDays] = useState<number[]>(
    Array.isArray(botConfig.botScheduleDays) && botConfig.botScheduleDays.length > 0
      ? botConfig.botScheduleDays
      : [0, 1, 2, 3, 4, 5, 6],
  );

  useEffect(() => {
    setScheduleMode(botConfig.botScheduleMode === 'custom' ? 'custom' : '24h');
    if (botConfig.botScheduleStart) setScheduleStart(botConfig.botScheduleStart);
    if (botConfig.botScheduleEnd) setScheduleEnd(botConfig.botScheduleEnd);
    if (Array.isArray(botConfig.botScheduleDays) && botConfig.botScheduleDays.length > 0) {
      setScheduleDays(botConfig.botScheduleDays);
    }
    setGlobalSilentMode(Boolean(botConfig.globalSilentMode));
    setSoundAlertsEnabled(botConfig.soundAlertsEnabled ?? true);
    if (botConfig.soundAlertTone) setSoundAlertTone(botConfig.soundAlertTone);
    if (typeof botConfig.soundAlertVolume === 'number') {
      setSoundAlertVolume(botConfig.soundAlertVolume);
    }
    if (typeof botConfig.soundAlertMinDiscount === 'number') {
      setSoundAlertMinDiscount(String(botConfig.soundAlertMinDiscount));
    }
    setSoundAlertCriticalOnly(botConfig.soundAlertCriticalOnly ?? true);
    setEmailAlertsEnabled(Boolean(botConfig.emailAlertsEnabled));
    setEmailRecipient(botConfig.emailRecipient || '');
    setEmailOnlyTargetPrice(botConfig.emailOnlyTargetPrice ?? true);
    setEmailWebhookUrl(botConfig.emailWebhookUrl || '');
    if (typeof botConfig.diagnosticLogRetentionHours === 'number') {
      setDiagnosticLogRetentionHours(botConfig.diagnosticLogRetentionHours);
    }
    if (typeof botConfig.performanceAlertThresholdMs === 'number') {
      setPerformanceAlertThresholdMs(String(botConfig.performanceAlertThresholdMs));
    }
    if (typeof botConfig.maxAcceptablePingMs === 'number') {
      setMaxAcceptablePingMs(String(botConfig.maxAcceptablePingMs));
    }
  }, [
    botConfig.botScheduleMode,
    botConfig.botScheduleStart,
    botConfig.botScheduleEnd,
    botConfig.botScheduleDays,
    botConfig.globalSilentMode,
    botConfig.soundAlertsEnabled,
    botConfig.soundAlertTone,
    botConfig.soundAlertVolume,
    botConfig.soundAlertMinDiscount,
    botConfig.soundAlertCriticalOnly,
    botConfig.emailAlertsEnabled,
    botConfig.emailRecipient,
    botConfig.emailOnlyTargetPrice,
    botConfig.emailWebhookUrl,
    botConfig.diagnosticLogRetentionHours,
    botConfig.performanceAlertThresholdMs,
    botConfig.maxAcceptablePingMs,
  ]);

  const toggleScheduleDay = (day: number) => {
    setScheduleDays((prev) => {
      if (prev.includes(day)) {
        // Keep at least 1 day selected
        if (prev.length <= 1) return prev;
        return prev.filter((d) => d !== day);
      }
      return [...prev, day].sort((a, b) => a - b);
    });
  };

  const isWithinScheduleNow = isBotActiveInBrasiliaWindow(
    scheduleMode,
    scheduleStart,
    scheduleEnd,
    scheduleDays,
  );

  const [savingConfig, setSavingConfig] = useState(false);
  const [savedBanner, setSavedBanner] = useState(false);
  const [testingWA, setTestingWA] = useState(false);
  const [testingPush, setTestingPush] = useState(false);

  const [telegramPayload, setTelegramPayload] = useState('');
  const [previewRules, setPreviewRules] = useState<ParsedTelegramRule[]>([]);
  const [parsingTg, setParsingTg] = useState(false);
  const [importingTg, setImportingTg] = useState(false);
  const [tgResultMsg, setTgResultMsg] = useState<string | null>(null);
  const [tgErrorMsg, setTgErrorMsg] = useState<string | null>(null);

  const validateTemplateBeforeSave = (): boolean => {
    const check = validateWhatsAppTemplateForSave(template);
    if (!check.valid) {
      const msg =
        check.error ||
        'O Modelo da Mensagem WhatsApp precisa conter {produto}, {link} e mais de 20 caracteres.';
      setTemplateValidationError(msg);
      setWaSaveFeedback({ok: false, text: msg});
      return false;
    }
    setTemplateValidationError(null);
    return true;
  };

  const handleSaveWhatsAppIntegration = async () => {
    if (!validateTemplateBeforeSave()) {
      return;
    }
    setSavingWaSection(true);
    setWaSaveFeedback(null);
    try {
      await onUpdateBotConfig({
        whatsappPhone: phone.trim(),
        whatsappGroupName: groupName.trim(),
        whatsappWebhookUrl: webhookUrl.trim(),
        whatsappTemplate: template,
        scanIntervalSec: Number(scanInterval) || 20,
        autoDispatchWhatsApp: autoDispatchWA,
      });
      setWaFieldsDirty(false);
      setTemplateDirty(false);
      setTemplateValidationError(null);
      if (isAdmin) {
        void getAdminAuthHeaders()
          .then((headers) => saveBotIntegrationToCloud(headers))
          .catch(() => {});
      }
      setWaSaveFeedback({
        ok: true,
        text: 'Configurações e modelo salvos no servidor e sincronizados na nuvem! Novas ofertas, fila pendente e o rodapé dos espelhos foram atualizados.',
      });
    } catch (err) {
      const errMsg =
        err instanceof Error
          ? err.message
          : 'Não foi possível salvar o modelo da mensagem no servidor.';
      setTemplateValidationError(errMsg);
      setWaSaveFeedback({
        ok: false,
        text: errMsg,
      });
    } finally {
      setSavingWaSection(false);
    }
  };

  const handleDispararTesteWhatsApp = async () => {
    const savedServerTemplate = botConfig.whatsappTemplate || DEFAULT_WHATSAPP_TEMPLATE;
    if ((templateDirty || template !== savedServerTemplate) && !validateTemplateBeforeSave()) {
      return;
    }
    setTestingWA(true);
    setWaTestFeedback(null);
    try {
      if (templateDirty || waFieldsDirty || template !== savedServerTemplate) {
        await onUpdateBotConfig({
          whatsappPhone: phone.trim(),
          whatsappGroupName: groupName.trim(),
          whatsappWebhookUrl: webhookUrl.trim(),
          whatsappTemplate: template,
          scanIntervalSec: Number(scanInterval) || 20,
          autoDispatchWhatsApp: autoDispatchWA,
        });
        setWaFieldsDirty(false);
        setTemplateDirty(false);
        setTemplateValidationError(null);
        if (isAdmin) {
          void getAdminAuthHeaders()
            .then((headers) => saveBotIntegrationToCloud(headers))
            .catch(() => {});
        }
      }
      const result = await onTestWhatsApp();
      if (result) {
        setWaTestFeedback({
          ok: result.sentToWhatsapp || result.ok,
          text: result.deliveryDetail,
          preview: result.whatsappMessage,
        });
      } else {
        setWaTestFeedback({
          ok: true,
          text: 'Disparo de teste executado com o modelo atual salvo no servidor.',
        });
      }
    } catch (err) {
      setWaTestFeedback({
        ok: false,
        text: err instanceof Error ? err.message : 'Erro ao disparar teste no WhatsApp.',
      });
    } finally {
      setTestingWA(false);
    }
  };

  const handleRefreshQueueTemplate = async () => {
    if (templateDirty && !validateTemplateBeforeSave()) {
      return;
    }
    setQueueActionBusy('refresh');
    setQueueFeedback(null);
    try {
      if (templateDirty) {
        await onUpdateBotConfig({
          whatsappTemplate: template,
          whatsappGroupName: groupName.trim(),
        });
        setTemplateDirty(false);
        setTemplateValidationError(null);
      }
      const headers = await getAdminAuthHeaders();
      const resp = await fetch('/api/admin/whatsapp-queue/refresh-template', {
        method: 'POST',
        headers,
      });
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        totalUpdated?: number;
        error?: string;
      };
      if (!resp.ok || !data.ok) {
        setQueueFeedback({
          ok: false,
          text: data.error || 'Falha ao atualizar a fila com o novo modelo.',
        });
      } else {
        setQueueFeedback({
          ok: true,
          text:
            (data.totalUpdated || 0) > 0
              ? `${data.totalUpdated} item(ns) pendente(s) re-renderizado(s) com o modelo atual.`
              : 'Todos os itens pendentes já estão usando o modelo atual.',
        });
      }
    } catch {
      setQueueFeedback({
        ok: false,
        text: 'Erro de comunicação ao atualizar a fila pendente.',
      });
    } finally {
      setQueueActionBusy(null);
    }
  };

  const handleClearPendingQueue = async () => {
    setQueueActionBusy('clear');
    setQueueFeedback(null);
    try {
      const headers = await getAdminAuthHeaders();
      const resp = await fetch('/api/admin/whatsapp-queue/clear', {
        method: 'POST',
        headers,
      });
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        clearedCount?: number;
        error?: string;
      };
      if (!resp.ok || !data.ok) {
        setQueueFeedback({
          ok: false,
          text: data.error || 'Falha ao limpar a fila pendente.',
        });
      } else {
        setQueueFeedback({
          ok: true,
          text:
            (data.clearedCount || 0) > 0
              ? `Fila limpa (${data.clearedCount} envio(s) pendente(s) removido(s)). Novas ofertas já sairão com o modelo atual.`
              : 'A fila já está vazia.',
        });
      }
    } catch {
      setQueueFeedback({
        ok: false,
        text: 'Erro de comunicação ao limpar a fila pendente.',
      });
    } finally {
      setQueueActionBusy(null);
    }
  };

  const handleRestartQueueAndReconnect = async () => {
    if (!isAdmin) return;
    setQueueActionBusy('restart');
    setQueueFeedback(null);
    try {
      const headers = await getAdminAuthHeaders();
      const resp = await fetch('/api/admin/whatsapp-queue/restart-and-reconnect', {
        method: 'POST',
        headers,
      });
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        connected?: boolean;
        status?: 'disconnected' | 'connecting' | 'qr_ready' | 'connected' | 'error';
        lastError?: string | null;
        detail?: string;
        error?: string;
      };
      if (!resp.ok || !data.ok) {
        setQueueFeedback({
          ok: false,
          text:
            data.detail ||
            data.error ||
            'Fila destravada, mas o WhatsApp ainda não reconectou. Verifique o QR Code acima.',
        });
      } else {
        setQueueFeedback({
          ok: true,
          text: data.detail || 'Fila reiniciada e WhatsApp reconectado com sucesso.',
        });
      }
      await refreshWaBootstrap({forceRefreshGroups: true, notifyChildren: true});
    } catch {
      setQueueFeedback({
        ok: false,
        text: 'Erro de comunicação ao reiniciar a fila e reconectar o WhatsApp.',
      });
    } finally {
      setQueueActionBusy(null);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!validateTemplateBeforeSave()) {
      return;
    }
    setSavingConfig(true);
    setWaSaveFeedback(null);
    try {
      await onUpdateBotConfig({
        whatsappPhone: phone.trim(),
        whatsappGroupName: groupName.trim(),
        whatsappWebhookUrl: webhookUrl.trim(),
        whatsappTemplate: template,
        scanIntervalSec: Number(scanInterval) || 20,
        autoDispatchWhatsApp: autoDispatchWA,
        pushEnabled,
        pushMinDiscount: Number(pushMinDiscount) || 8,
        globalSilentMode,
        soundAlertsEnabled,
        soundAlertTone,
        soundAlertVolume: Math.max(10, Math.min(100, Number(soundAlertVolume) || 80)),
        soundAlertMinDiscount: Math.max(1, Math.min(90, Number(soundAlertMinDiscount) || 10)),
        soundAlertCriticalOnly,
        emailAlertsEnabled,
        emailRecipient: emailRecipient.trim(),
        emailOnlyTargetPrice,
        emailWebhookUrl: emailWebhookUrl.trim(),
        diagnosticLogRetentionHours: Number(diagnosticLogRetentionHours) || 24,
        performanceAlertThresholdMs: Math.max(
          100,
          Math.min(30000, Math.round(Number(performanceAlertThresholdMs) || 2000)),
        ),
        maxAcceptablePingMs: Math.max(
          20,
          Math.min(15000, Math.round(Number(maxAcceptablePingMs) || 300)),
        ),
        quietHoursStart: quietStart,
        quietHoursEnd: quietEnd,
        botScheduleMode: scheduleMode,
        botScheduleStart: scheduleStart || '08:00',
        botScheduleEnd: scheduleEnd || '22:00',
        botScheduleDays: scheduleDays.length > 0 ? scheduleDays : [0, 1, 2, 3, 4, 5, 6],
      });
      setWaFieldsDirty(false);
      setTemplateDirty(false);
      setTemplateValidationError(null);
      if (isAdmin) {
        void getAdminAuthHeaders()
          .then((headers) => saveBotIntegrationToCloud(headers))
          .catch(() => {});
      }
      setSavedBanner(true);
      setWaSaveFeedback({
        ok: true,
        text: 'Configurações e Modelo da Mensagem salvos no servidor e na nuvem!',
      });
      window.setTimeout(() => setSavedBanner(false), 2400);
    } catch (err) {
      const errMsg =
        err instanceof Error ? err.message : 'Falha ao salvar configurações no servidor.';
      setTemplateValidationError(errMsg);
      setWaSaveFeedback({
        ok: false,
        text: errMsg,
      });
    } finally {
      setSavingConfig(false);
    }
  };

  const handleRunLogCleanupNow = async (hoursOverride?: number) => {
    const targetHours = hoursOverride ?? diagnosticLogRetentionHours;
    setCleaningLogsNow(true);
    setCleanupFeedback(null);
    try {
      const res = await fetch('/api/bot/cleanup-logs', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({retentionHours: targetHours}),
      });
      const data = await res.json();
      if (!res.ok) {
        setCleanupFeedback({
          ok: false,
          message: data?.error || 'Falha ao executar limpeza de logs no servidor.',
        });
      } else {
        const label =
          targetHours === 168
            ? '7 dias'
            : targetHours === 72
              ? '3 dias (72h)'
              : `${targetHours}h`;
        setCleanupFeedback({
          ok: true,
          message: `Limpeza concluída no servidor (retenção: ${label}) · ${data?.prunedCount ?? 0} registro(s) expirado(s) removido(s).`,
        });
      }
    } catch {
      setCleanupFeedback({
        ok: false,
        message: 'Erro de conexão ao acionar limpeza de logs no servidor.',
      });
    } finally {
      setCleaningLogsNow(false);
    }
  };

  const handleTestEmailAlert = async () => {
    const recipient = emailRecipient.trim();
    if (!recipient || !recipient.includes('@')) {
      setEmailTestFeedback({
        ok: false,
        message: 'Informe um endereço de e-mail válido antes de testar.',
      });
      return;
    }
    setTestingEmail(true);
    setEmailTestFeedback(null);
    try {
      await onUpdateBotConfig({
        emailAlertsEnabled: true,
        emailRecipient: recipient,
        emailOnlyTargetPrice,
        emailWebhookUrl: emailWebhookUrl.trim(),
      });
      setEmailAlertsEnabled(true);
      const res = await fetch('/api/alerts/test-email', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          recipient,
          webhookUrl: emailWebhookUrl.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setEmailTestFeedback({
          ok: false,
          message: data?.error || 'Falha ao disparar e-mail de teste.',
        });
      } else {
        setEmailTestFeedback({
          ok: true,
          message:
            data?.message ||
            `Alerta por e-mail processado para ${recipient} (${data?.provider || 'servidor'}).`,
        });
      }
    } catch {
      setEmailTestFeedback({
        ok: false,
        message: 'Erro de comunicação ao testar alerta por e-mail.',
      });
    } finally {
      setTestingEmail(false);
    }
  };

  const cleanTelegramInput = (raw: string) =>
    raw.replace(/[\u200B-\u200D\uFEFF\r\n\t]/g, '').trim();

  const handleSaveTelegramGroup = async (clearToken = false) => {
    setSavingTgGroup(true);
    setTgGroupFeedback(null);
    try {
      const headers = await getAdminAuthHeaders();
      const cleanedToken = cleanTelegramInput(tgBotTokenInput);
      const cleanedChatId = cleanTelegramInput(tgChatId);
      const cleanedGroupName = tgGroupName.trim();
      const payload: Record<string, unknown> = {
        telegramGroupEnabled: tgGroupEnabled,
        telegramChatId: cleanedChatId,
        telegramGroupName: cleanedGroupName,
      };
      if (clearToken) {
        payload.clearTelegramBotToken = true;
      } else if (cleanedToken) {
        payload.telegramBotToken = cleanedToken;
      }
      const resp = await fetch('/api/bot/config', {
        method: 'PATCH',
        headers: {'Content-Type': 'application/json', ...headers},
        body: JSON.stringify(payload),
      });
      const rawText = await resp.text();
      let data: {
        error?: string;
        telegramBotTokenConfigured?: boolean;
        telegramChatId?: string;
        telegramGroupName?: string;
        telegramGroupEnabled?: boolean;
      } = {};
      try {
        data = rawText ? (JSON.parse(rawText) as typeof data) : {};
      } catch {
        data = {};
      }
      if (!resp.ok) {
        setTgGroupFeedback({
          ok: false,
          text:
            data.error ||
            `Não foi possível salvar a configuração do Telegram (HTTP ${resp.status}).`,
        });
        return;
      }
      setTgChatId(typeof data.telegramChatId === 'string' ? data.telegramChatId : cleanedChatId);
      setTgGroupName(
        typeof data.telegramGroupName === 'string' ? data.telegramGroupName : cleanedGroupName,
      );
      if (typeof data.telegramGroupEnabled === 'boolean') {
        setTgGroupEnabled(data.telegramGroupEnabled);
      }
      if (typeof data.telegramBotTokenConfigured === 'boolean') {
        setTgTokenConfiguredLive(data.telegramBotTokenConfigured);
      } else if (clearToken) {
        setTgTokenConfiguredLive(false);
      } else if (cleanedToken) {
        setTgTokenConfiguredLive(true);
      }
      setTgBotTokenInput('');
      if (isAdmin) {
        void saveBotIntegrationToCloud(headers).catch(() => {});
      }
      setTgGroupFeedback({
        ok: true,
        text: clearToken
          ? 'Token do bot do Telegram removido com segurança no Redis e na nuvem.'
          : 'Configuração do grupo/canal do Telegram salva definitivamente no Upstash Redis!',
      });
    } catch (err) {
      setTgGroupFeedback({
        ok: false,
        text:
          err instanceof Error
            ? `Erro de conexão ao salvar o Telegram: ${err.message}`
            : 'Erro de conexão ao salvar o grupo do Telegram.',
      });
    } finally {
      setSavingTgGroup(false);
    }
  };

  const handleTestTelegramGroup = async () => {
    const cleanedToken = cleanTelegramInput(tgBotTokenInput);
    const cleanedChatId = cleanTelegramInput(tgChatId);
    const cleanedGroupName = tgGroupName.trim();

    if (!cleanedToken && !tgTokenConfiguredLive) {
      setTgGroupFeedback({
        ok: false,
        text: 'Token não informado. Cole o token do @BotFather no campo acima ou salve um token primeiro.',
      });
      return;
    }

    setTestingTgGroup(true);
    setTgGroupFeedback(null);
    try {
      const headers = await getAdminAuthHeaders();
      const resp = await fetch('/api/admin/telegram-group/test', {
        method: 'POST',
        headers: {'Content-Type': 'application/json', ...headers},
        body: JSON.stringify({
          botToken: cleanedToken || undefined,
          chatId: cleanedChatId || undefined,
          groupName: cleanedGroupName || undefined,
        }),
      });
      const rawText = await resp.text();
      let data: {
        ok?: boolean;
        errorCode?: number;
        description?: string;
        detail?: string;
        error?: string;
      } = {};
      try {
        data = rawText ? (JSON.parse(rawText) as typeof data) : {};
      } catch {
        data = {};
      }

      const apiErrorText =
        data.detail ||
        (data.errorCode !== undefined && data.description
          ? `Erro da API do Telegram (${data.errorCode}): ${data.description}`
          : data.error) ||
        (!resp.ok
          ? `Servidor retornou HTTP ${resp.status}${rawText ? `: ${rawText.slice(0, 160)}` : ''}`
          : '');

      setTgGroupFeedback({
        ok: Boolean(resp.ok && data.ok),
        text:
          apiErrorText ||
          (resp.ok && data.ok
            ? 'Mensagem de teste enviada no Telegram!'
            : `Falha ao enviar teste no Telegram (HTTP ${resp.status}).`),
      });
    } catch (err) {
      setTgGroupFeedback({
        ok: false,
        text:
          err instanceof Error
            ? `Erro de rede ao testar envio no Telegram: ${err.message}`
            : 'Erro de conexão ao testar envio no Telegram.',
      });
    } finally {
      setTestingTgGroup(false);
    }
  };

  const handlePreviewTelegram = async (textOverride?: string) => {
    const content = textOverride !== undefined ? textOverride : telegramPayload;
    if (!content.trim()) {
      setPreviewRules([]);
      return;
    }
    setParsingTg(true);
    setTgErrorMsg(null);
    setTgResultMsg(null);
    try {
      const resp = await fetch('/api/telegram/preview', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({payload: content}),
      });
      const data = (await resp.json()) as {rules: ParsedTelegramRule[]};
      setPreviewRules(data.rules || []);
      if (!data.rules || data.rules.length === 0) {
        setTgErrorMsg('Nenhuma regra reconhecida. Use JSON ou comandos como "/monitorar Produto 1200-1500 amazon,kabum".');
      }
    } catch {
      setTgErrorMsg('Erro ao analisar a configuração do bot do Telegram.');
    } finally {
      setParsingTg(false);
    }
  };

  const handleConfirmImportTelegram = async () => {
    if (!telegramPayload.trim()) return;
    setImportingTg(true);
    setTgErrorMsg(null);
    try {
      const res = await onImportTelegram(telegramPayload);
      setTgResultMsg(
        `${res.importedCount} ${res.importedCount === 1 ? 'regra migrada' : 'regras migradas'} do Telegram para o Mega Achados 027 (WhatsApp + Push) com sucesso.`,
      );
      setTelegramPayload('');
      setPreviewRules([]);
    } catch (err) {
      setTgErrorMsg(err instanceof Error ? err.message : 'Erro ao importar regras.');
    } finally {
      setImportingTg(false);
    }
  };

  const insertVariable = (variable: string) => {
    setTemplate((prev) => `${prev} ${variable}`);
    setTemplateDirty(true);
    setTemplateValidationError(null);
  };

  const syncedMirrorFooterPreview = extractFooterFromWhatsAppTemplate(template, groupName);

  const handleExportDiagnosticTxt = async () => {
    if (exportingDiagTxt) return;
    setExportingDiagTxt(true);
    setCleanupFeedback(null);
    try {
      const result = await exportDiagnosticLogsAsTxt({botConfig});
      setCleanupFeedback({
        ok: true,
        message: `Relatório de diagnóstico exportado com sucesso: ${result.fileName} (${result.totalEntries} registros no arquivo .txt).`,
      });
    } catch {
      setCleanupFeedback({
        ok: false,
        message: 'Falha ao exportar o relatório de diagnóstico em .txt.',
      });
    } finally {
      setExportingDiagTxt(false);
    }
  };

  const PRODUCT_IMAGES_CACHE_NAME = 'product-images-cache';
  const PRODUCT_IMAGES_CACHE_MAX_ENTRIES = 200;

  const refreshImageCacheCount = useCallback(async () => {
    if (typeof window === 'undefined' || !('caches' in window)) {
      setImageCacheEntriesCount(null);
      return;
    }
    setLoadingImageCacheCount(true);
    try {
      const exists = await window.caches.has(PRODUCT_IMAGES_CACHE_NAME);
      if (!exists) {
        setImageCacheEntriesCount(0);
        return;
      }
      const cache = await window.caches.open(PRODUCT_IMAGES_CACHE_NAME);
      const keys = await cache.keys();
      setImageCacheEntriesCount(keys.length);
    } catch {
      setImageCacheEntriesCount(null);
    } finally {
      setLoadingImageCacheCount(false);
    }
  }, []);

  useEffect(() => {
    void refreshImageCacheCount();
  }, [refreshImageCacheCount]);

  const handleClearProductImagesCache = async () => {
    if (clearingImageCache) return;
    if (typeof window === 'undefined' || !('caches' in window)) {
      setImageCacheFeedback({
        ok: false,
        message: 'API de Cache Storage do Service Worker indisponível neste navegador.',
      });
      return;
    }
    setClearingImageCache(true);
    setImageCacheFeedback(null);
    try {
      let previousCount = 0;
      const exists = await window.caches.has(PRODUCT_IMAGES_CACHE_NAME);
      if (exists) {
        const cache = await window.caches.open(PRODUCT_IMAGES_CACHE_NAME);
        previousCount = (await cache.keys()).length;
      }
      const deleted = await window.caches.delete(PRODUCT_IMAGES_CACHE_NAME);
      setImageCacheEntriesCount(0);
      setImageCacheFeedback({
        ok: true,
        message: deleted
          ? `Cache "${PRODUCT_IMAGES_CACHE_NAME}" limpo com sucesso · ${previousCount} entrada(s) removida(s) e espaço liberado.`
          : `O cache "${PRODUCT_IMAGES_CACHE_NAME}" já estava vazio (0 de ${PRODUCT_IMAGES_CACHE_MAX_ENTRIES} entradas).`,
      });
    } catch {
      setImageCacheFeedback({
        ok: false,
        message: 'Não foi possível limpar o cache de imagens do Service Worker neste navegador.',
      });
    } finally {
      setClearingImageCache(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-zinc-950 dark:text-white tracking-tight">
            Mega Achados 027 · WhatsApp, Push & Telegram
          </h1>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            Configure o motor de monitoramento automático, disparos para WhatsApp com seu link de afiliado, notificações push e importe sua lógica pronta do Telegram.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={exportingDiagTxt}
            onClick={() => void handleExportDiagnosticTxt()}
            className="min-h-[42px] px-3.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-xs font-semibold text-zinc-800 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors inline-flex items-center justify-center gap-2 whitespace-nowrap disabled:opacity-50"
            title="Exportar relatório completo de diagnóstico do bot em formato .txt para suporte técnico"
          >
            <Download className="w-4 h-4 text-amber-600 dark:text-yellow-400" />
            <span>
              {exportingDiagTxt ? 'Exportando .txt...' : 'Exportar Log de Diagnóstico (.txt)'}
            </span>
          </button>

          <button
            type="button"
            onClick={() => void onUpdateBotConfig({enabled: !botConfig.enabled})}
            className={`min-h-[42px] px-4 rounded-xl text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0 ${
              botConfig.enabled
                ? 'bg-red-600 hover:bg-red-700 text-white'
                : 'bg-zinc-200 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200 hover:opacity-90'
            }`}
          >
            {botConfig.enabled ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
            <span>{botConfig.enabled ? 'Robô Ativo (Pausar)' : 'Robô Pausado (Ativar)'}</span>
          </button>
        </div>
      </div>

      <BotSyncStatusMonitor
        maxAcceptablePingMs={Number(maxAcceptablePingMs) || botConfig.maxAcceptablePingMs || 300}
        onUpdateMaxAcceptablePingMs={async (nextMs) => {
          setMaxAcceptablePingMs(String(nextMs));
          await onUpdateBotConfig({maxAcceptablePingMs: nextMs});
        }}
      />

      <DealScanDiagnosticsPanel
        dealFeedMeta={dealFeedMeta}
        onTriggerFullScan={onTriggerFullScan}
      />

      <WhatsAppConnectionHealthMonitor />

      <MessagePerformanceMonitor />

      <AdminWhatsAppDirectQrPanel
        currentGroupJid={botConfig.whatsappGroupJid || ''}
        currentSenderPhone={phone || botConfig.whatsappPhone || ''}
        onSelectGroup={async (picked) => {
          setGroupName(picked.subject);
          setWaFieldsDirty(false);
          await onUpdateBotConfig({
            whatsappGroupName: picked.subject,
            whatsappGroupJid: picked.id,
            autoForwardAllDealsToGroup: true,
          });
          if (isAdmin) {
            void getAdminAuthHeaders()
              .then(async (headers) => {
                await Promise.all([
                  saveWhatsappMirrorToCloud(headers),
                  saveBotIntegrationToCloud(headers),
                ]);
              })
              .catch(() => {});
          }
        }}
      />

      <WhatsAppWebhookTutorialPanel
        currentWebhookUrl={webhookUrl}
        currentGroupJid={botConfig.whatsappGroupJid || ''}
        currentGroupName={groupName || botConfig.whatsappGroupName}
        defaultOpen={false}
        onApplyWebhook={(url) => {
          setWebhookUrl(url);
          setWaFieldsDirty(true);
        }}
      />

      <form
        onSubmit={handleSaveSettings}
        autoComplete="off"
        className="grid grid-cols-1 xl:grid-cols-12 gap-6"
      >
        {/* WhatsApp Dispatch Config */}
        <section className="xl:col-span-7 rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-5 sm:p-6 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold text-zinc-950 dark:text-white flex items-center gap-2">
                  <MessageCircle className="w-4 h-4 text-amber-600 dark:text-yellow-400" />
                  <span>Integração WhatsApp Exclusiva</span>
                </h2>
                <span
                  className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md text-[11px] font-semibold border ${
                    waServerConnected
                      ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/30'
                      : waServerStatus === 'connecting' || waServerStatus === 'qr_ready'
                        ? 'bg-amber-500/10 text-amber-700 dark:text-yellow-400 border-amber-500/30'
                        : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 border-zinc-200 dark:border-zinc-700'
                  }`}
                >
                  <span
                    className={`w-2 h-2 rounded-full ${
                      waServerConnected
                        ? 'bg-emerald-500'
                        : waServerStatus === 'connecting' || waServerStatus === 'qr_ready'
                          ? 'bg-amber-400 animate-pulse'
                          : 'bg-zinc-400'
                    }`}
                  />
                  <span>
                    {waServerConnected
                      ? `Conectado${waConnectedPhone ? ` (${waConnectedPhone})` : ''}`
                      : waServerStatus === 'qr_ready'
                        ? 'QR Code Pronto'
                        : waServerStatus === 'connecting'
                          ? 'Conectando...'
                          : 'Desconectado'}
                  </span>
                </span>
                <button
                  type="button"
                  disabled={refreshingWaStatus}
                  onClick={() => void handleRefreshWhatsappStatus(true)}
                  title="Verificar novamente o status da conexão WhatsApp direto no servidor"
                  className="min-h-[28px] px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] hover:bg-zinc-100 dark:hover:bg-zinc-800 text-[11px] font-semibold text-zinc-700 dark:text-zinc-200 inline-flex items-center gap-1.5 transition-colors disabled:opacity-50"
                >
                  <RefreshCw className={`w-3 h-3 ${refreshingWaStatus ? 'animate-spin' : ''}`} />
                  <span>{refreshingWaStatus ? 'Verificando...' : 'Atualizar Status'}</span>
                </button>
              </div>
              <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
                Define número ou grupo destino, webhook da API WhatsApp (opcional) e o modelo de mensagem com {'{link}'} de afiliado.
              </p>
            </div>
            <button
              type="button"
              disabled={testingWA || savingWaSection}
              onClick={() => void handleDispararTesteWhatsApp()}
              className="min-h-[36px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              {testingWA ? 'Testando...' : 'Disparar Teste'}
            </button>
          </div>

          {!waServerConnected && waLastError && (
            <div
              role="alert"
              className="rounded-xl border border-red-500/40 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300 flex items-start gap-2"
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
              <div className="space-y-0.5">
                <p className="font-semibold">WhatsApp desconectado — motivo registrado:</p>
                <p className="leading-relaxed">{waLastError}</p>
              </div>
            </div>
          )}

          {waTestFeedback && (
            <div
              className={`rounded-xl border p-3 text-xs space-y-2 ${
                waTestFeedback.ok
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'
                  : 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300'
              }`}
            >
              <p className="font-medium">{waTestFeedback.text}</p>
              {waTestFeedback.preview && (
                <pre className="p-2.5 rounded-lg bg-white/80 dark:bg-[#0B0C10] border border-zinc-200 dark:border-zinc-800 text-[11px] font-mono text-zinc-800 dark:text-zinc-200 whitespace-pre-wrap break-words max-h-40 overflow-y-auto">
                  {waTestFeedback.preview}
                </pre>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                Número WhatsApp (com DDI/DDD)
              </label>
              <input
                type="text"
                name="whatsapp_phone_config"
                autoComplete="off"
                data-lpignore="true"
                data-1p-ignore="true"
                data-bwignore="true"
                data-form-type="other"
                value={phone}
                onChange={(e) => {
                  setPhone(e.target.value);
                  setWaFieldsDirty(true);
                }}
                placeholder="+55 27 99842-7710"
                className="w-full min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-sm font-mono text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                Nome do Grupo / Lista de Transmissão
              </label>
              <input
                type="text"
                name="whatsapp_group_label_config"
                autoComplete="off"
                data-lpignore="true"
                data-1p-ignore="true"
                data-bwignore="true"
                data-form-type="other"
                value={groupName}
                onChange={(e) => {
                  setGroupName(e.target.value);
                  setWaFieldsDirty(true);
                }}
                placeholder="Mega Achados 📢"
                className="w-full min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-sm text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                Webhook WhatsApp Cloud / Evolution / Z-API (opcional)
              </label>
              <input
                type="url"
                name="whatsapp_webhook_endpoint_config"
                autoComplete="off"
                data-lpignore="true"
                data-1p-ignore="true"
                data-bwignore="true"
                data-form-type="other"
                value={webhookUrl}
                onChange={(e) => {
                  setWebhookUrl(e.target.value);
                  setWaFieldsDirty(true);
                }}
                placeholder="https://api.seusistema.com/whatsapp/send"
                className="w-full min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs font-mono text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                Intervalo de Varredura
              </label>
              <select
                name="scan_interval_seconds_config"
                autoComplete="off"
                data-lpignore="true"
                value={scanInterval}
                onChange={(e) => {
                  setScanInterval(e.target.value);
                  setWaFieldsDirty(true);
                }}
                className="w-full min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-sm text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
              >
                <option value="10">A cada 10 seg</option>
                <option value="20">A cada 20 seg</option>
                <option value="60">A cada 1 min</option>
                <option value="300">A cada 5 min</option>
              </select>
            </div>
          </div>

          <div>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
              <label className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                Modelo da Mensagem WhatsApp (usado em todos os disparos reais)
              </label>
              <button
                type="button"
                onClick={() => {
                  setTemplate(DEFAULT_WHATSAPP_TEMPLATE);
                  setTemplateDirty(true);
                  setTemplateValidationError(null);
                }}
                className="px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-[11px] font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 inline-flex items-center gap-1"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Restaurar padrão</span>
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-1 mb-2">
              {[
                '{loja}',
                '{produto}',
                '{preco_anterior}',
                '{preco}',
                '{desconto}',
                '{pagamento}',
                '{cupom}',
                '{link}',
              ].map((v) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => insertVariable(v)}
                  className="px-2 py-0.5 rounded-md bg-zinc-100 dark:bg-zinc-800 text-[11px] font-mono text-zinc-700 dark:text-yellow-400 hover:bg-zinc-200 dark:hover:bg-zinc-700"
                >
                  {v}
                </button>
              ))}
            </div>
            <textarea
              rows={11}
              name="whatsapp_template_custom"
              autoComplete="off"
              data-lpignore="true"
              data-1p-ignore="true"
              data-bwignore="true"
              data-form-type="other"
              spellCheck={false}
              value={template}
              onChange={(e) => {
                setTemplate(e.target.value);
                setTemplateDirty(true);
                setTemplateValidationError(null);
              }}
              className={`w-full p-3 rounded-xl border bg-zinc-50 dark:bg-[#0B0C10] text-xs font-mono text-zinc-900 dark:text-white leading-relaxed focus:outline-none focus:ring-2 ${
                templateValidationError
                  ? 'border-red-500 dark:border-red-500 focus:ring-red-600'
                  : 'border-zinc-200 dark:border-zinc-700 focus:ring-red-600 dark:focus:ring-yellow-400'
              }`}
            />
            {templateValidationError && (
              <div
                role="alert"
                className="mt-2 rounded-xl border border-red-500/40 bg-red-500/10 px-3 py-2.5 text-xs font-medium text-red-700 dark:text-red-300 flex items-start gap-2"
              >
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
                <span>{templateValidationError}</span>
              </div>
            )}
            <p className="mt-1.5 text-[11px] text-zinc-500 dark:text-zinc-400">
              Obrigatório conter {'{produto}'} e {'{link}'} (mínimo de 21 caracteres). Linhas com {'{pagamento}'} ou {'{cupom}'} são ocultadas automaticamente quando a oferta não tiver esses dados. O bloco final após {'{link}'} também sincroniza o rodapé do Espelho de Canais e Grupos.
            </p>
            {syncedMirrorFooterPreview && (
              <div className="mt-2 p-2.5 rounded-lg border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/70 dark:bg-[#0B0C10]/80">
                <p className="text-[10px] font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400 mb-1">
                  Rodapé sincronizado nos Espelhos de Canais e Grupos
                </p>
                <pre className="text-[11px] font-mono text-zinc-700 dark:text-zinc-300 whitespace-pre-wrap break-words">
                  {syncedMirrorFooterPreview}
                </pre>
              </div>
            )}
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs">
                {waSaveFeedback && !waSaveFeedback.ok ? (
                  <span className="font-medium text-red-600 dark:text-red-400">
                    {waSaveFeedback.text}
                  </span>
                ) : templateDirty ? (
                  <span className="font-medium text-amber-700 dark:text-yellow-400">
                    Alterações no modelo ainda não salvas no servidor
                  </span>
                ) : waSaveFeedback ? (
                  <span className="font-medium text-emerald-700 dark:text-emerald-400">
                    {waSaveFeedback.text}
                  </span>
                ) : (
                  <span className="text-zinc-500 dark:text-zinc-400">
                    Modelo sincronizado com o servidor
                  </span>
                )}
              </div>
              <button
                type="button"
                disabled={savingWaSection || savingConfig}
                onClick={() => void handleSaveWhatsAppIntegration()}
                className="min-h-[36px] px-4 rounded-xl bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 text-xs font-semibold inline-flex items-center gap-1.5 hover:opacity-90 transition-opacity whitespace-nowrap disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{savingWaSection ? 'Salvando...' : 'Salvar Modelo WhatsApp'}</span>
              </button>
            </div>
          </div>

          <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-[#0B0C10] p-3.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-semibold text-zinc-950 dark:text-white flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>Fila Anti-Banimento WhatsApp ({whatsappQueueStatus?.minDelaySec ?? 30}s–{whatsappQueueStatus?.maxDelaySec ?? 100}s)</span>
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] font-mono-num font-semibold text-amber-700 dark:text-yellow-400">
                  {whatsappQueueStatus?.pendingCount ?? 0} aguardando envio
                </span>
                {isAdmin && (
                  <button
                    type="button"
                    disabled={queueActionBusy !== null}
                    onClick={() => void handleRestartQueueAndReconnect()}
                    title="Destrava a fila anti-banimento, encerra o socket travado e força reconexão imediata do WhatsApp"
                    className="px-2.5 py-1 rounded-lg border border-amber-400/50 dark:border-yellow-400/40 bg-amber-50 dark:bg-yellow-400/10 text-[11px] font-semibold text-amber-800 dark:text-yellow-300 hover:bg-amber-100 dark:hover:bg-yellow-400/20 inline-flex items-center gap-1 disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`w-3 h-3 ${queueActionBusy === 'restart' ? 'animate-spin' : ''}`}
                    />
                    <span>
                      {queueActionBusy === 'restart'
                        ? 'Reiniciando...'
                        : 'Reiniciar Fila / Reconectar WhatsApp'}
                    </span>
                  </button>
                )}
                {isAdmin && (whatsappQueueStatus?.pendingCount ?? 0) > 0 && (
                  <>
                    <button
                      type="button"
                      disabled={queueActionBusy !== null}
                      onClick={() => void handleRefreshQueueTemplate()}
                      className="px-2 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-[11px] font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 inline-flex items-center gap-1 disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${queueActionBusy === 'refresh' ? 'animate-spin' : ''}`}
                      />
                      <span>Atualizar fila</span>
                    </button>
                    <button
                      type="button"
                      disabled={queueActionBusy !== null}
                      onClick={() => void handleClearPendingQueue()}
                      className="px-2 py-1 rounded-lg border border-red-200 dark:border-red-500/40 bg-red-50 dark:bg-red-500/10 text-[11px] font-medium text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-500/20 inline-flex items-center gap-1 disabled:opacity-50"
                    >
                      <Trash2 className="w-3 h-3" />
                      <span>Limpar fila</span>
                    </button>
                  </>
                )}
              </div>
            </div>
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400 flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 shrink-0 text-zinc-400" />
              <span>
                {whatsappQueueStatus?.currentDealTitle
                  ? `Enviando agora: ${whatsappQueueStatus.currentDealTitle}`
                  : whatsappQueueStatus?.nextDelaySec
                    ? `Delay sorteado: ${whatsappQueueStatus.nextDelaySec}s${queueRemainingSec !== null ? ` · próximo disparo em ${queueRemainingSec}s` : ''}`
                    : 'Fila livre — novas ofertas da busca de 5 min entram automaticamente sem duplicar.'}
              </span>
            </p>
            {queueFeedback && (
              <p
                className={`text-[11px] font-medium ${
                  queueFeedback.ok
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'text-red-600 dark:text-red-400'
                }`}
              >
                {queueFeedback.text}
              </p>
            )}
          </div>

          <label className="flex items-center gap-2.5 text-xs text-zinc-700 dark:text-zinc-300 cursor-pointer">
            <input
              type="checkbox"
              checked={autoDispatchWA}
              onChange={(e) => {
                setAutoDispatchWA(e.target.checked);
                setWaFieldsDirty(true);
              }}
              className="rounded border-zinc-300 text-red-600 focus:ring-red-600"
            />
            <span>Enfileirar e disparar automaticamente quando um produto atingir a faixa de preço alvo</span>
          </label>
        </section>

        {/* Schedule & Real-Time Push Notifications Config */}
        <section className="xl:col-span-5 rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-5 sm:p-6 flex flex-col justify-between gap-5">
          <div className="space-y-5">
            {/* Bot Operating Schedule (24h default or custom hours) */}
            <div className="space-y-3 pb-4 border-b border-zinc-100 dark:border-zinc-800">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h2 className="text-base font-semibold text-zinc-950 dark:text-white flex items-center gap-2">
                    <Clock className="w-4 h-4 text-amber-600 dark:text-yellow-400" />
                    Horário de Funcionamento do Bot
                  </h2>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                    Escolha se o robô busca e dispara ofertas 24h por dia ou apenas na janela que você definir (Horário de Brasília).
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setScheduleMode('24h')}
                  className={`p-3 rounded-xl border text-left transition-colors ${
                    scheduleMode === '24h'
                      ? 'border-emerald-600 dark:border-yellow-400 bg-emerald-50/70 dark:bg-yellow-400/10'
                      : 'border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] hover:border-zinc-300 dark:hover:border-zinc-600'
                  }`}
                >
                  <p className="text-xs font-bold text-zinc-950 dark:text-white">
                    24h por dia (Padrão)
                  </p>
                  <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5 leading-snug">
                    Roda todos os dias sem interrupção.
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => setScheduleMode('custom')}
                  className={`p-3 rounded-xl border text-left transition-colors ${
                    scheduleMode === 'custom'
                      ? 'border-emerald-600 dark:border-yellow-400 bg-emerald-50/70 dark:bg-yellow-400/10'
                      : 'border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] hover:border-zinc-300 dark:hover:border-zinc-600'
                  }`}
                >
                  <p className="text-xs font-bold text-zinc-950 dark:text-white">
                    Horários personalizados
                  </p>
                  <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5 leading-snug">
                    Define horário e dias ativos.
                  </p>
                </button>
              </div>

              {scheduleMode === 'custom' && (
                <div className="p-3.5 rounded-xl bg-zinc-50 dark:bg-[#0B0C10] border border-zinc-200 dark:border-zinc-800 space-y-3">
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                        Ligar o bot às
                      </label>
                      <input
                        type="time"
                        name="bot_schedule_start_config"
                        autoComplete="off"
                        data-lpignore="true"
                        value={scheduleStart}
                        onChange={(e) => setScheduleStart(e.target.value)}
                        className="w-full min-h-[38px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-sm font-mono-num text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                        Pausar o bot às
                      </label>
                      <input
                        type="time"
                        name="bot_schedule_end_config"
                        autoComplete="off"
                        data-lpignore="true"
                        value={scheduleEnd}
                        onChange={(e) => setScheduleEnd(e.target.value)}
                        className="w-full min-h-[38px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-sm font-mono-num text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
                      />
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-medium text-zinc-700 dark:text-zinc-300">
                        Dias da semana ativos
                      </span>
                      <div className="flex items-center gap-2 text-[11px]">
                        <button
                          type="button"
                          onClick={() => setScheduleDays([0, 1, 2, 3, 4, 5, 6])}
                          className="text-amber-700 dark:text-yellow-400 hover:underline font-medium"
                        >
                          Todos
                        </button>
                        <span className="text-zinc-400">·</span>
                        <button
                          type="button"
                          onClick={() => setScheduleDays([1, 2, 3, 4, 5])}
                          className="text-amber-700 dark:text-yellow-400 hover:underline font-medium"
                        >
                          Seg–Sex
                        </button>
                        <span className="text-zinc-400">·</span>
                        <button
                          type="button"
                          onClick={() => setScheduleDays([0, 6])}
                          className="text-amber-700 dark:text-yellow-400 hover:underline font-medium"
                        >
                          Fim de semana
                        </button>
                      </div>
                    </div>
                    <div className="grid grid-cols-7 gap-1.5">
                      {WEEKDAY_OPTIONS.map((day) => {
                        const active = scheduleDays.includes(day.value);
                        return (
                          <button
                            key={day.value}
                            type="button"
                            title={day.label}
                            onClick={() => toggleScheduleDay(day.value)}
                            className={`min-h-[34px] rounded-lg text-[11px] font-semibold border transition-colors ${
                              active
                                ? 'bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 border-zinc-950 dark:border-yellow-400'
                                : 'bg-white dark:bg-[#13141A] text-zinc-600 dark:text-zinc-400 border-zinc-200 dark:border-zinc-700 hover:border-zinc-400'
                            }`}
                          >
                            {day.short}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}

              <p className="text-[11px] font-medium text-zinc-600 dark:text-zinc-400">
                {scheduleMode === '24h'
                  ? 'Status: Ativo 24h por dia, todos os dias.'
                  : isWithinScheduleNow
                    ? `Status agora: Dentro do horário programado (${scheduleStart} às ${scheduleEnd} · Brasília).`
                    : `Status agora: Em pausa aguardando o próximo horário (${scheduleStart} às ${scheduleEnd} · Brasília).`}
              </p>
            </div>

            <div className="space-y-4">
              <div>
                <h2 className="text-base font-semibold text-zinc-950 dark:text-white flex items-center gap-2">
                  <Bell className="w-4 h-4 text-amber-600 dark:text-yellow-400" />
                  Notificações Push em Tempo Real
                </h2>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                  Receba alertas nativos no celular ou navegador mesmo em segundo plano.
                </p>
              </div>

            <div className="p-4 rounded-xl bg-zinc-50 dark:bg-[#0B0C10] border border-zinc-200 dark:border-zinc-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <p className="text-xs font-semibold text-zinc-950 dark:text-white">
                  Permissão do Navegador / App
                </p>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                  {pushPermission === 'granted'
                    ? 'Autorizado — notificações push nativas ativas'
                    : pushPermission === 'denied'
                      ? 'Bloqueado nas configurações do navegador'
                      : pushPermission === 'unsupported'
                        ? 'Notificações nativas indisponíveis neste navegador (alertas no app continuam ativos)'
                        : 'Clique para autorizar alertas nativos em tempo real'}
                </p>
              </div>
              {pushPermission !== 'granted' && pushPermission !== 'unsupported' ? (
                <button
                  type="button"
                  onClick={() => void onRequestPushPermission()}
                  className="min-h-[38px] px-3.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold whitespace-nowrap shrink-0"
                >
                  Ativar Push
                </button>
              ) : (
                <button
                  type="button"
                  disabled={testingPush}
                  onClick={async () => {
                    setTestingPush(true);
                    try {
                      await onTestPush();
                    } finally {
                      setTestingPush(false);
                    }
                  }}
                  className="min-h-[38px] px-3.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-white dark:hover:bg-zinc-800 whitespace-nowrap shrink-0"
                >
                  {testingPush ? 'Enviando...' : 'Testar Push'}
                </button>
              )}
            </div>

            <label className="flex items-center gap-2.5 text-xs text-zinc-700 dark:text-zinc-300 cursor-pointer">
              <input
                type="checkbox"
                checked={pushEnabled}
                onChange={(e) => setPushEnabled(e.target.checked)}
                className="rounded border-zinc-300 text-red-600 focus:ring-red-600"
              />
              <span>Habilitar alertas push personalizados em tempo real</span>
            </label>

            <div>
              <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                Desconto mínimo para disparar Push (%)
              </label>
              <input
                type="number"
                name="push_min_discount_config"
                autoComplete="off"
                data-lpignore="true"
                min={1}
                max={90}
                value={pushMinDiscount}
                onChange={(e) => setPushMinDiscount(e.target.value)}
                className="w-full min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-sm font-mono-num text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                  Silenciar a partir de
                </label>
                <input
                  type="time"
                  name="quiet_hours_start_config"
                  autoComplete="off"
                  data-lpignore="true"
                  value={quietStart}
                  onChange={(e) => setQuietStart(e.target.value)}
                  className="w-full min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-sm font-mono-num text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                  Retomar alertas às
                </label>
                <input
                  type="time"
                  name="quiet_hours_end_config"
                  autoComplete="off"
                  data-lpignore="true"
                  value={quietEnd}
                  onChange={(e) => setQuietEnd(e.target.value)}
                  className="w-full min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-sm font-mono-num text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
                />
              </div>
            </div>
            </div>

            {/* Custom Browser Sound Alerts for Critical Product Alerts */}
            <div className="pt-4 border-t border-zinc-100 dark:border-zinc-800 space-y-3.5">
              {/* Global Silent Mode Card */}
              <div
                className={`p-3.5 rounded-xl border transition-colors ${
                  globalSilentMode
                    ? 'border-amber-500/80 dark:border-yellow-400/70 bg-amber-50/80 dark:bg-yellow-400/10'
                    : 'border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-[#0B0C10]'
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xs font-bold text-zinc-950 dark:text-white flex items-center gap-1.5">
                      {globalSilentMode ? (
                        <VolumeX className="w-4 h-4 text-amber-600 dark:text-yellow-400 shrink-0" />
                      ) : (
                        <Volume2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                      )}
                      <span>Modo 'Silencioso' Global</span>
                    </p>
                    <p className="mt-0.5 text-[11px] text-zinc-600 dark:text-zinc-400 leading-snug">
                      Desativa todos os alertas sonoros no navegador, mas mantém as notificações Push e os alertas visuais no painel funcionando normalmente.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const next = !globalSilentMode;
                      setGlobalSilentMode(next);
                      void onUpdateBotConfig({globalSilentMode: next});
                    }}
                    className={`min-h-[34px] px-3 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
                      globalSilentMode
                        ? 'bg-amber-600 dark:bg-yellow-400 text-white dark:text-zinc-950'
                        : 'border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                    }`}
                  >
                    {globalSilentMode ? (
                      <>
                        <VolumeX className="w-3.5 h-3.5" />
                        <span>Silencioso Ativo</span>
                      </>
                    ) : (
                      <>
                        <Volume2 className="w-3.5 h-3.5" />
                        <span>Ativar Modo Silencioso</span>
                      </>
                    )}
                  </button>
                </div>

                <label className="mt-2.5 flex items-center gap-2 text-xs font-medium text-zinc-800 dark:text-zinc-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={globalSilentMode}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setGlobalSilentMode(next);
                      void onUpdateBotConfig({globalSilentMode: next});
                    }}
                    className="rounded border-zinc-300 text-red-600 focus:ring-red-600"
                  />
                  <span>
                    Habilitar modo 'Silencioso' global (som desligado · Push e alertas visuais ativos)
                  </span>
                </label>
              </div>

              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold text-zinc-950 dark:text-white flex items-center gap-2">
                    {soundAlertsEnabled && !globalSilentMode ? (
                      <Volume2 className="w-4 h-4 text-amber-600 dark:text-yellow-400" />
                    ) : (
                      <VolumeX className="w-4 h-4 text-zinc-400" />
                    )}
                    Alertas Sonoros Customizados no Navegador
                  </h2>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                    {globalSilentMode
                      ? 'Modo Silencioso Global ativo: os sons estão silenciados, mas os alertas visuais e Push continuam ativos.'
                      : 'Toca um alerta sonoro imediato no painel sempre que surgir um novo alerta crítico de produto (preço alvo atingido ou super desconto).'}
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => playCustomAlertSound(soundAlertTone, soundAlertVolume)}
                  className="min-h-[36px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs font-semibold text-zinc-800 dark:text-yellow-400 hover:bg-zinc-100 dark:hover:bg-zinc-800 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                >
                  <Volume2 className="w-3.5 h-3.5" />
                  <span>Testar Som</span>
                </button>
              </div>

              <label className="flex items-center gap-2.5 text-xs font-medium text-zinc-800 dark:text-zinc-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={soundAlertsEnabled}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setSoundAlertsEnabled(next);
                    if (next && !globalSilentMode) {
                      playCustomAlertSound(soundAlertTone, soundAlertVolume);
                    }
                  }}
                  className="rounded border-zinc-300 text-red-600 focus:ring-red-600"
                />
                <span>
                  Habilitar alertas sonoros customizados quando um novo alerta crítico aparecer no painel
                </span>
              </label>

              {soundAlertsEnabled && (
                <div className="p-3.5 rounded-xl bg-zinc-50 dark:bg-[#0B0C10] border border-zinc-200 dark:border-zinc-800 space-y-3">
                  <div>
                    <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1.5">
                      Timbre do Alerta Sonoro Customizado
                    </label>
                    <div className="grid grid-cols-1 gap-1.5">
                      {SOUND_ALERT_TONES.map((toneOption) => {
                        const isSelected = soundAlertTone === toneOption.id;
                        return (
                          <div
                            key={toneOption.id}
                            className={`p-2.5 rounded-xl border flex items-center justify-between gap-2 transition-colors ${
                              isSelected
                                ? 'border-amber-500 dark:border-yellow-400 bg-amber-50/70 dark:bg-yellow-400/10'
                                : 'border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#13141A]'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => {
                                setSoundAlertTone(toneOption.id);
                                playCustomAlertSound(toneOption.id, soundAlertVolume);
                              }}
                              className="flex-1 text-left min-w-0"
                            >
                              <p className="text-xs font-semibold text-zinc-950 dark:text-white truncate">
                                {toneOption.label}
                              </p>
                              <p className="text-[11px] text-zinc-500 dark:text-zinc-400 line-clamp-1">
                                {toneOption.description}
                              </p>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setSoundAlertTone(toneOption.id);
                                playCustomAlertSound(toneOption.id, soundAlertVolume);
                              }}
                              className="min-h-[30px] px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-[11px] font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 shrink-0"
                            >
                              Ouvir
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                    <div>
                      <div className="flex items-center justify-between text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                        <span>Volume do Alerta</span>
                        <span className="font-mono-num font-bold text-amber-700 dark:text-yellow-400">
                          {soundAlertVolume}%
                        </span>
                      </div>
                      <input
                        type="range"
                        min={10}
                        max={100}
                        step={5}
                        value={soundAlertVolume}
                        onChange={(e) => setSoundAlertVolume(Number(e.target.value))}
                        className="w-full accent-red-600 dark:accent-yellow-400 cursor-pointer"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                        Desconto crítico mínimo (%)
                      </label>
                      <input
                        type="number"
                        name="sound_alert_min_discount_config"
                        autoComplete="off"
                        data-lpignore="true"
                        min={1}
                        max={90}
                        value={soundAlertMinDiscount}
                        onChange={(e) => setSoundAlertMinDiscount(e.target.value)}
                        className="w-full min-h-[36px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-xs font-mono-num text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
                      />
                    </div>
                  </div>

                  <label className="flex items-center gap-2 text-[11px] text-zinc-600 dark:text-zinc-400 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={soundAlertCriticalOnly}
                      onChange={(e) => setSoundAlertCriticalOnly(e.target.checked)}
                      className="rounded border-zinc-300 text-red-600 focus:ring-red-600"
                    />
                    <span>
                      Tocar somente em alertas críticos (preço ≤ alvo máximo ou desconto ≥ {soundAlertMinDiscount || 10}%)
                    </span>
                  </label>
                </div>
              )}
            </div>

            {/* Email Alerts for Target Price (Background Server Notification when Browser is Closed) */}
            <div className="pt-4 border-t border-zinc-100 dark:border-zinc-800 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <label className="flex items-center gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={emailAlertsEnabled}
                    onChange={async (e) => {
                      const nextVal = e.target.checked;
                      setEmailAlertsEnabled(nextVal);
                      await onUpdateBotConfig({
                        emailAlertsEnabled: nextVal,
                        emailRecipient: emailRecipient.trim(),
                        emailOnlyTargetPrice,
                        emailWebhookUrl: emailWebhookUrl.trim(),
                      });
                    }}
                    className="rounded border-zinc-300 text-red-600 focus:ring-red-600"
                  />
                  <div>
                    <span className="text-xs font-semibold text-zinc-900 dark:text-white flex items-center gap-1.5">
                      <Mail className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
                      Alertas por E-mail (Produtos no Preço Alvo)
                    </span>
                    <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                      Disparado diretamente pelo servidor em background quando um produto atingir o preço alvo, mesmo com o navegador fechado.
                    </p>
                  </div>
                </label>

                <button
                  type="button"
                  disabled={testingEmail}
                  onClick={handleTestEmailAlert}
                  className="min-h-[32px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-xs font-semibold text-zinc-800 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors inline-flex items-center gap-1.5 shrink-0 disabled:opacity-50"
                >
                  <Mail className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
                  <span>{testingEmail ? 'Enviando...' : 'Testar E-mail'}</span>
                </button>
              </div>

              {emailAlertsEnabled && (
                <div className="p-3.5 rounded-xl bg-zinc-50/80 dark:bg-zinc-900/50 border border-zinc-200/80 dark:border-zinc-800 space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                        E-mail destinatário
                      </label>
                      <input
                        type="email"
                        name="alert_recipient_email_config"
                        autoComplete="off"
                        data-lpignore="true"
                        data-1p-ignore="true"
                        data-bwignore="true"
                        data-form-type="other"
                        placeholder="seuemail@exemplo.com"
                        value={emailRecipient}
                        onChange={(e) => setEmailRecipient(e.target.value)}
                        className="w-full min-h-[36px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-xs text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                        Webhook de E-mail (Make / n8n / Zapier — opcional)
                      </label>
                      <input
                        type="url"
                        name="alert_email_webhook_config"
                        autoComplete="off"
                        data-lpignore="true"
                        data-1p-ignore="true"
                        data-bwignore="true"
                        data-form-type="other"
                        spellCheck={false}
                        placeholder="https://hook.us1.make.com/..."
                        value={emailWebhookUrl}
                        onChange={(e) => setEmailWebhookUrl(e.target.value)}
                        className="w-full min-h-[36px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-xs text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
                      />
                    </div>
                  </div>

                  <label className="flex items-center gap-2 text-[11px] text-zinc-600 dark:text-zinc-400 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={emailOnlyTargetPrice}
                      onChange={(e) => setEmailOnlyTargetPrice(e.target.checked)}
                      className="rounded border-zinc-300 text-red-600 focus:ring-red-600"
                    />
                    <span>
                      Notificar por e-mail exclusivamente quando o produto atingir ou ficar abaixo do Preço Alvo configurado
                    </span>
                  </label>

                  {botConfig.lastEmailSentAt && (
                    <div className="text-[11px] text-zinc-500 dark:text-zinc-400 flex items-center justify-between pt-1 border-t border-zinc-200/60 dark:border-zinc-800">
                      <span>
                        Último disparo:{' '}
                        <strong className="text-zinc-700 dark:text-zinc-200">
                          {new Date(botConfig.lastEmailSentAt).toLocaleTimeString('pt-BR')}
                        </strong>
                      </span>
                      <span className="font-mono-num text-[10px] px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
                        {botConfig.lastEmailStatus === 'sent' ? 'Entregue' : 'Processado em Background'}
                      </span>
                    </div>
                  )}

                  {emailTestFeedback && (
                    <div
                      className={`text-[11px] px-3 py-2 rounded-lg border ${
                        emailTestFeedback.ok
                          ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                          : 'bg-red-500/10 border-red-500/30 text-red-700 dark:text-red-300'
                      }`}
                    >
                      {emailTestFeedback.message}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Diagnostic Logs Retention & Automatic Server Cleanup */}
            <div className="pt-4 border-t border-zinc-100 dark:border-zinc-800 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <div>
                  <span className="text-xs font-semibold text-zinc-900 dark:text-white flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
                    Retenção de Logs de Diagnóstico (Limpeza Automática)
                  </span>
                  <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                    Define o tempo máximo de retenção dos logs no servidor e no painel, descartando registros antigos automaticamente para preservar memória e armazenamento.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={exportingDiagTxt}
                    onClick={() => void handleExportDiagnosticTxt()}
                    className="min-h-[32px] px-3 rounded-xl border border-amber-500/40 dark:border-yellow-400/40 bg-amber-500/10 dark:bg-yellow-400/10 text-xs font-semibold text-amber-800 dark:text-yellow-300 hover:bg-amber-500/20 dark:hover:bg-yellow-400/20 transition-colors inline-flex items-center gap-1.5 disabled:opacity-50"
                    title="Baixar arquivo .txt com o relatório técnico completo de diagnóstico atual"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>
                      {exportingDiagTxt ? 'Exportando...' : 'Exportar Diagnóstico (.txt)'}
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={cleaningLogsNow}
                    onClick={() => void handleRunLogCleanupNow()}
                    className="min-h-[32px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-xs font-semibold text-zinc-800 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors inline-flex items-center gap-1.5 shrink-0 disabled:opacity-50"
                  >
                    <RotateCcw className={`w-3.5 h-3.5 text-amber-600 dark:text-yellow-400 ${cleaningLogsNow ? 'animate-spin' : ''}`} />
                    <span>{cleaningLogsNow ? 'Limpando...' : 'Limpar Expirados Agora'}</span>
                  </button>
                </div>
              </div>

              <div className="p-3.5 rounded-xl bg-zinc-50/80 dark:bg-zinc-900/50 border border-zinc-200/80 dark:border-zinc-800 space-y-3">
                <div>
                  <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1.5">
                    Tempo máximo de retenção dos logs
                  </label>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {[
                      {hours: 12, label: '12 horas'},
                      {hours: 24, label: '24 horas (1 dia)'},
                      {hours: 48, label: '48 horas (2 dias)'},
                      {hours: 168, label: '7 dias (168h)'},
                    ].map((opt) => {
                      const active = diagnosticLogRetentionHours === opt.hours;
                      return (
                        <button
                          key={opt.hours}
                          type="button"
                          onClick={async () => {
                            setDiagnosticLogRetentionHours(opt.hours);
                            await onUpdateBotConfig({
                              diagnosticLogRetentionHours: opt.hours,
                            });
                            await handleRunLogCleanupNow(opt.hours);
                          }}
                          className={`min-h-[36px] px-3 rounded-xl text-xs font-semibold border transition-colors ${
                            active
                              ? 'bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 border-zinc-950 dark:border-yellow-400'
                              : 'bg-white dark:bg-[#13141A] text-zinc-700 dark:text-zinc-300 border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500 dark:text-zinc-400 pt-1 border-t border-zinc-200/60 dark:border-zinc-800">
                  <span>
                    Varredura automática no servidor:{' '}
                    <strong className="text-zinc-700 dark:text-zinc-200">A cada 5 minutos</strong>
                  </span>
                  <span>
                    {botConfig.lastDiagnosticCleanupAt
                      ? `Última limpeza: ${new Date(botConfig.lastDiagnosticCleanupAt).toLocaleTimeString('pt-BR')} (${botConfig.lastDiagnosticPrunedCount || 0} removidos)`
                      : 'Limpeza automática ativa'}
                  </span>
                </div>

                {cleanupFeedback && (
                  <div
                    className={`text-[11px] px-3 py-2 rounded-lg border ${
                      cleanupFeedback.ok
                        ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                        : 'bg-red-500/10 border-red-500/30 text-red-700 dark:text-red-300'
                    }`}
                  >
                    {cleanupFeedback.message}
                  </div>
                )}

                {/* Performance Red Alert Threshold (in ms) */}
                <div className="pt-3 border-t border-zinc-200/70 dark:border-zinc-800 space-y-2.5">
                  <div>
                    <label className="block text-xs font-semibold text-zinc-900 dark:text-white">
                      Limiar de Alerta de Performance em Vermelho (ms)
                    </label>
                    <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                      Define o tempo máximo de processamento fim-a-fim (em milissegundos) antes que a mensagem seja destacada em vermelho no monitor de performance. Ajuste conforme a latência da sua rede.
                    </p>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {[
                      {ms: 500, label: '500 ms (Estrito)'},
                      {ms: 1000, label: '1000 ms (1,0s)'},
                      {ms: 2000, label: '2000 ms (Padrão)'},
                      {ms: 3500, label: '3500 ms (Rede Lenta)'},
                    ].map((preset) => {
                      const active = Number(performanceAlertThresholdMs) === preset.ms;
                      return (
                        <button
                          key={preset.ms}
                          type="button"
                          onClick={async () => {
                            setPerformanceAlertThresholdMs(String(preset.ms));
                            window.__BOT_SOCKET_DIAGNOSTICS__?.setThresholdMs(preset.ms);
                            await onUpdateBotConfig({
                              performanceAlertThresholdMs: preset.ms,
                            });
                          }}
                          className={`min-h-[34px] px-2.5 rounded-xl text-xs font-semibold border transition-colors ${
                            active
                              ? 'bg-red-600 text-white border-red-600'
                              : 'bg-white dark:bg-[#13141A] text-zinc-700 dark:text-zinc-300 border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                          }`}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                    <div className="flex-1 flex items-center gap-2">
                      <input
                        type="number"
                        name="performance_alert_threshold_config"
                        autoComplete="off"
                        data-lpignore="true"
                        min={100}
                        max={30000}
                        step={50}
                        value={performanceAlertThresholdMs}
                        onChange={(e) => {
                          setPerformanceAlertThresholdMs(e.target.value);
                          const parsed = Number(e.target.value);
                          if (Number.isFinite(parsed) && parsed >= 100) {
                            window.__BOT_SOCKET_DIAGNOSTICS__?.setThresholdMs(parsed);
                          }
                        }}
                        className="w-full sm:w-44 min-h-[36px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-xs font-mono-num text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
                        placeholder="Ex: 2000"
                      />
                      <span className="text-xs font-mono-num text-zinc-500 dark:text-zinc-400">
                        ms ({((Number(performanceAlertThresholdMs) || 2000) / 1000).toFixed(2)}s)
                      </span>
                    </div>

                    <button
                      type="button"
                      onClick={async () => {
                        const safeMs = Math.max(
                          100,
                          Math.min(30000, Math.round(Number(performanceAlertThresholdMs) || 2000)),
                        );
                        setPerformanceAlertThresholdMs(String(safeMs));
                        window.__BOT_SOCKET_DIAGNOSTICS__?.setThresholdMs(safeMs);
                        await onUpdateBotConfig({
                          performanceAlertThresholdMs: safeMs,
                        });
                      }}
                      className="min-h-[34px] px-3 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold transition-colors shrink-0"
                    >
                      Aplicar Limiar ({Number(performanceAlertThresholdMs) || 2000}ms)
                    </button>
                  </div>
                </div>

                {/* Max Acceptable Ping (Slow Connection Notification) */}
                <div className="pt-3 border-t border-zinc-200 dark:border-zinc-800 space-y-2.5">
                  <div>
                    <p className="text-xs font-semibold text-zinc-900 dark:text-white">
                      Latência (Ping) Máxima Aceitável — Alerta de &quot;Conexão Lenta&quot; (ms)
                    </p>
                    <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                      Define o tempo máximo de ping entre o servidor e o bot antes de disparar uma notificação visual de <span className="font-semibold text-red-600 dark:text-red-400">Conexão Lenta</span> no painel para monitoramento proativo da rede.
                    </p>
                  </div>

                  <div className="grid grid-cols-4 gap-2">
                    {[
                      {ms: 150, label: '150 ms (Fibra)'},
                      {ms: 300, label: '300 ms (Padrão)'},
                      {ms: 500, label: '500 ms (4G/Wi-Fi)'},
                      {ms: 800, label: '800 ms (Tolerante)'},
                    ].map((preset) => {
                      const active = Number(maxAcceptablePingMs) === preset.ms;
                      return (
                        <button
                          key={preset.ms}
                          type="button"
                          onClick={async () => {
                            setMaxAcceptablePingMs(String(preset.ms));
                            await onUpdateBotConfig({
                              maxAcceptablePingMs: preset.ms,
                            });
                          }}
                          className={`min-h-[34px] px-2.5 rounded-xl text-xs font-semibold border transition-colors ${
                            active
                              ? 'bg-red-600 text-white border-red-600'
                              : 'bg-white dark:bg-[#13141A] text-zinc-700 dark:text-zinc-300 border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                          }`}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                    <div className="flex-1 flex items-center gap-2">
                      <input
                        id="bot-config-max-acceptable-ping-input"
                        name="max_acceptable_ping_config"
                        autoComplete="off"
                        data-lpignore="true"
                        type="number"
                        min={20}
                        max={15000}
                        step={10}
                        value={maxAcceptablePingMs}
                        onChange={(e) => setMaxAcceptablePingMs(e.target.value)}
                        className="w-full sm:w-44 min-h-[36px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-xs font-mono-num text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
                        placeholder="Ex: 300"
                      />
                      <span className="text-xs font-mono-num text-zinc-500 dark:text-zinc-400">
                        ms (Alerta visual &quot;Conexão Lenta&quot; acima de {Number(maxAcceptablePingMs) || 300}ms)
                      </span>
                    </div>

                    <button
                      type="button"
                      onClick={async () => {
                        const safeMs = Math.max(
                          20,
                          Math.min(15000, Math.round(Number(maxAcceptablePingMs) || 300)),
                        );
                        setMaxAcceptablePingMs(String(safeMs));
                        await onUpdateBotConfig({
                          maxAcceptablePingMs: safeMs,
                        });
                      }}
                      className="min-h-[34px] px-3 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold transition-colors shrink-0"
                    >
                      Aplicar Ping Máx. ({Number(maxAcceptablePingMs) || 300}ms)
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* Service Worker Image Cache Management (product-images-cache) */}
            <div className="pt-4 border-t border-zinc-100 dark:border-zinc-800 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <div>
                  <span className="text-xs font-semibold text-zinc-900 dark:text-white flex items-center gap-1.5">
                    <HardDrive className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
                    Cache de Imagens Offline (Service Worker)
                  </span>
                  <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                    Gerencia o armazenamento local <span className="font-mono-num">product-images-cache</span> (limite de {PRODUCT_IMAGES_CACHE_MAX_ENTRIES} entradas · expiração de 7 dias). Limpe manualmente para liberar espaço caso atinja o limite.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={loadingImageCacheCount || clearingImageCache}
                    onClick={() => void refreshImageCacheCount()}
                    title="Atualizar contagem de imagens em cache"
                    className="min-h-[32px] px-2.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 text-xs font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors inline-flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${loadingImageCacheCount ? 'animate-spin' : ''}`} />
                    <span>Atualizar</span>
                  </button>

                  <button
                    type="button"
                    disabled={clearingImageCache}
                    onClick={() => void handleClearProductImagesCache()}
                    className="min-h-[32px] px-3 rounded-xl border border-red-200 dark:border-red-500/40 bg-red-50 dark:bg-red-500/10 text-xs font-semibold text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-500/20 transition-colors inline-flex items-center gap-1.5 shrink-0 disabled:opacity-50"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>
                      {clearingImageCache ? 'Limpando cache...' : 'Limpar Cache de Imagens'}
                    </span>
                  </button>
                </div>
              </div>

              <div className="p-3.5 rounded-xl bg-zinc-50/80 dark:bg-zinc-900/50 border border-zinc-200/80 dark:border-zinc-800 space-y-2">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="text-zinc-600 dark:text-zinc-400">
                    Uso atual do cache <span className="font-mono-num text-zinc-800 dark:text-zinc-200">product-images-cache</span>
                  </span>
                  <span
                    className={`font-mono-num font-bold ${
                      imageCacheEntriesCount !== null &&
                      imageCacheEntriesCount >= PRODUCT_IMAGES_CACHE_MAX_ENTRIES
                        ? 'text-red-600 dark:text-red-400'
                        : 'text-zinc-900 dark:text-yellow-400'
                    }`}
                  >
                    {imageCacheEntriesCount === null
                      ? 'Indisponível'
                      : `${imageCacheEntriesCount} / ${PRODUCT_IMAGES_CACHE_MAX_ENTRIES} entradas`}
                  </span>
                </div>

                {imageCacheEntriesCount !== null && (
                  <div className="w-full h-1.5 rounded-full bg-zinc-200 dark:bg-zinc-800 overflow-hidden">
                    <div
                      className={`h-full transition-all duration-300 ${
                        imageCacheEntriesCount === 0
                          ? 'w-0 bg-emerald-500'
                          : imageCacheEntriesCount >= PRODUCT_IMAGES_CACHE_MAX_ENTRIES
                            ? 'w-full bg-red-600'
                            : imageCacheEntriesCount >= PRODUCT_IMAGES_CACHE_MAX_ENTRIES * 0.8
                              ? 'w-4/5 bg-amber-500'
                              : imageCacheEntriesCount >= PRODUCT_IMAGES_CACHE_MAX_ENTRIES * 0.5
                                ? 'w-1/2 bg-emerald-500'
                                : 'w-1/4 bg-emerald-500'
                      }`}
                    />
                  </div>
                )}

                {imageCacheFeedback && (
                  <div
                    className={`text-[11px] px-3 py-2 rounded-lg border ${
                      imageCacheFeedback.ok
                        ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
                        : 'bg-red-500/10 border-red-500/30 text-red-700 dark:text-red-300'
                    }`}
                  >
                    {imageCacheFeedback.message}
                  </div>
                )}
              </div>
            </div>
          </div>

          <div className="pt-4 border-t border-zinc-100 dark:border-zinc-800 flex items-center justify-between gap-3">
            {templateValidationError ? (
              <span
                role="alert"
                className="text-xs font-medium text-red-600 dark:text-red-400 inline-flex items-center gap-1.5"
              >
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{templateValidationError}</span>
              </span>
            ) : savedBanner ? (
              <span className="text-xs font-medium text-amber-700 dark:text-yellow-400 inline-flex items-center gap-1">
                <Check className="w-4 h-4" />
                Configurações salvas
              </span>
            ) : (
              <span className="text-xs text-zinc-500 dark:text-zinc-400">
                Sincronizado em tempo real
              </span>
            )}
            <button
              type="submit"
              disabled={savingConfig}
              className="min-h-[42px] px-5 rounded-xl bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 text-xs font-semibold inline-flex items-center gap-1.5 hover:opacity-90 transition-opacity whitespace-nowrap"
            >
              <Save className="w-4 h-4" />
              <span>{savingConfig ? 'Salvando...' : 'Salvar Automação'}</span>
            </button>
          </div>
        </section>
      </form>

      {/* Telegram Group / Channel Auto-Dispatch (Same Offers as WhatsApp) */}
      <section className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-5 sm:p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-zinc-950 dark:text-white flex items-center gap-2">
              <Send className="w-4 h-4 text-amber-600 dark:text-yellow-400" />
              Grupo / Canal do Telegram (Mesmas Ofertas do WhatsApp)
            </h2>
            <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400 max-w-2xl">
              Envie automaticamente as mesmas ofertas, cupons, espelhamentos e saudações disparados no WhatsApp para o seu grupo ou canal do Telegram — com foto, preço e seus links de afiliado.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={testingTgGroup}
              onClick={() => void handleTestTelegramGroup()}
              className="min-h-[38px] px-3.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap disabled:opacity-50"
            >
              {testingTgGroup ? 'Testando...' : 'Testar Envio no Telegram'}
            </button>
            <button
              type="button"
              disabled={savingTgGroup}
              onClick={() => void handleSaveTelegramGroup(false)}
              className="min-h-[38px] px-4 rounded-xl bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 text-xs font-semibold inline-flex items-center gap-1.5 hover:opacity-90 whitespace-nowrap disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{savingTgGroup ? 'Salvando...' : 'Salvar Telegram'}</span>
            </button>
          </div>
        </div>

        <label className="flex items-center gap-2.5 text-xs font-medium text-zinc-800 dark:text-zinc-200 cursor-pointer">
          <input
            type="checkbox"
            checked={tgGroupEnabled}
            onChange={(e) => setTgGroupEnabled(e.target.checked)}
            className="rounded border-zinc-300 text-red-600 focus:ring-red-600"
          />
          <span>Ativar envio automático das mesmas ofertas do WhatsApp no grupo/canal do Telegram</span>
        </label>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div>
            <div className="flex items-center justify-between gap-2 mb-1">
              <label className="text-xs font-medium text-zinc-700 dark:text-zinc-300 flex items-center gap-1.5">
                <span>Token do Bot (@BotFather)</span>
                {tgTokenConfiguredLive && (
                  <span className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                    ✓ salvo no Redis
                  </span>
                )}
              </label>
              {tgTokenConfiguredLive && (
                <button
                  type="button"
                  disabled={savingTgGroup}
                  onClick={() => void handleSaveTelegramGroup(true)}
                  className="text-[11px] font-medium text-red-600 dark:text-red-400 hover:underline"
                >
                  Remover token
                </button>
              )}
            </div>
            <input
              type="text"
              name="tg_cfg_alpha_91"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              readOnly={!tgInputsUnlocked}
              onFocus={() => setTgInputsUnlocked(true)}
              onPointerDown={() => setTgInputsUnlocked(true)}
              data-lpignore="true"
              data-1p-ignore="true"
              data-bwignore="true"
              data-form-type="other"
              value={tgBotTokenInput}
              onChange={(e) => setTgBotTokenInput(e.target.value)}
              placeholder={
                tgTokenConfiguredLive
                  ? '••••••• (salvo — deixe em branco para manter)'
                  : '123456789:AAH...'
              }
              className={`w-full min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs font-mono text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400 ${
                tgBotTokenInput ? '[-webkit-text-security:disc]' : ''
              }`}
            />
            {tgTokenConfiguredLive && (
              <p className="mt-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                ✓ preenchido — deixe em branco para manter o token salvo no Redis.
              </p>
            )}
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
              ID do Grupo ou @usuario do Canal
            </label>
            <input
              type="text"
              name="tg_cfg_beta_42"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              readOnly={!tgInputsUnlocked}
              onFocus={() => setTgInputsUnlocked(true)}
              onPointerDown={() => setTgInputsUnlocked(true)}
              data-lpignore="true"
              data-1p-ignore="true"
              data-bwignore="true"
              data-form-type="other"
              value={tgChatId}
              onChange={(e) => setTgChatId(e.target.value)}
              placeholder="Ex: -1004466946331 ou @megaachados027"
              className="w-full min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs font-mono text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
              Nome do Grupo / Canal (opcional)
            </label>
            <input
              type="text"
              name="tg_cfg_gamma_73"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              readOnly={!tgInputsUnlocked}
              onFocus={() => setTgInputsUnlocked(true)}
              onPointerDown={() => setTgInputsUnlocked(true)}
              data-lpignore="true"
              data-1p-ignore="true"
              data-bwignore="true"
              data-form-type="other"
              value={tgGroupName}
              onChange={(e) => setTgGroupName(e.target.value)}
              placeholder="Ex: Mega Achados 027 Telegram"
              className="w-full min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs text-zinc-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
            />
          </div>
        </div>

        <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-[#0B0C10] p-3 text-[11px] text-zinc-600 dark:text-zinc-400 leading-relaxed">
          <strong className="text-zinc-900 dark:text-zinc-200">Como configurar em 3 passos:</strong>{' '}
          1) Crie seu bot no <strong>@BotFather</strong> no Telegram e copie o token acima.{' '}
          2) Adicione o bot como <strong>Administrador</strong> do seu grupo ou canal com permissão para publicar mensagens.{' '}
          3) Informe o <strong>@canal</strong> (para canais públicos) ou o ID numérico (ex: <code className="font-mono">-100...</code>, obtido via @userinfobot ou @RawDataBot) e clique em <strong>Salvar Telegram</strong> e <strong>Testar Envio</strong>.
        </div>

        {tgGroupFeedback && (
          <div
            role="status"
            className={`rounded-xl border px-3 py-2 text-xs font-medium break-words ${
              tgGroupFeedback.ok
                ? 'border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-300'
                : 'border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300'
            }`}
          >
            {tgGroupFeedback.text}
          </div>
        )}
      </section>

      {/* Telegram Bot Migration Assistant */}
      <section className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-5 sm:p-6">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-zinc-950 dark:text-white flex items-center gap-2">
              <Send className="w-4 h-4 text-amber-600 dark:text-yellow-400" />
              Migrar Lógica do Seu Bot do Telegram
            </h2>
            <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400 max-w-2xl">
              Cole abaixo o JSON de produtos, comandos do Telegram (<code className="font-mono">/monitorar Produto 1200-1800 amazon,kabum</code>) ou lista de alertas do seu bot atual. O conversor importa automaticamente faixas de preço e lojas para o Mega Achados 027.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {botConfig.telegramImportedCount > 0 && (
              <span className="text-xs text-amber-700 dark:text-yellow-400 font-medium font-mono-num">
                {botConfig.telegramImportedCount} importados
              </span>
            )}
            <button
              type="button"
              onClick={() => {
                setTelegramPayload(SAMPLE_TELEGRAM_BOT_PAYLOAD);
                void handlePreviewTelegram(SAMPLE_TELEGRAM_BOT_PAYLOAD);
              }}
              className="min-h-[38px] px-3.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
            >
              Carregar Exemplo Telegram
            </button>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-6 space-y-3">
            <textarea
              rows={8}
              name="telegram_import_rules_custom"
              autoComplete="off"
              data-lpignore="true"
              data-1p-ignore="true"
              data-bwignore="true"
              data-form-type="other"
              value={telegramPayload}
              onChange={(e) => setTelegramPayload(e.target.value)}
              placeholder={`Cole JSON do bot Telegram ou comandos:\n/monitorar Placa RTX 4060 Ti | 2100-2550 | kabum,amazon\n/add Notebook Dell Inspiron 2800-3400 amazon,magalu`}
              className="w-full p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs font-mono text-zinc-900 dark:text-white placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
            />
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={parsingTg || !telegramPayload.trim()}
                onClick={() => void handlePreviewTelegram()}
                className="min-h-[40px] px-4 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-medium text-zinc-800 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800 inline-flex items-center gap-1.5 disabled:opacity-50"
              >
                <Bot className="w-4 h-4 text-amber-600 dark:text-yellow-400" />
                <span>{parsingTg ? 'Analisando...' : 'Analisar Regras'}</span>
              </button>
              <button
                type="button"
                disabled={importingTg || !telegramPayload.trim()}
                onClick={() => void handleConfirmImportTelegram()}
                className="min-h-[40px] px-4 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50 transition-colors"
              >
                <Upload className="w-4 h-4" />
                <span>{importingTg ? 'Migrando...' : 'Migrar para WhatsApp + App'}</span>
              </button>
            </div>
            {tgResultMsg && (
              <p className="text-xs font-medium text-amber-700 dark:text-yellow-400">
                {tgResultMsg}
              </p>
            )}
            {tgErrorMsg && (
              <p className="text-xs font-medium text-red-600 dark:text-red-400">{tgErrorMsg}</p>
            )}
          </div>

          <div className="lg:col-span-6 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-[#0B0C10] p-4">
            <h3 className="text-xs font-semibold text-zinc-800 dark:text-zinc-200 mb-3">
              Prévia das Regras Detectadas ({previewRules.length})
            </h3>
            {previewRules.length === 0 ? (
              <p className="text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed">
                Cole o conteúdo do seu bot do Telegram à esquerda e clique em{' '}
                <strong>Analisar Regras</strong> para inspecionar os produtos, faixas de preço e lojas antes de concluir a migração.
              </p>
            ) : (
              <div className="divide-y divide-zinc-200/70 dark:divide-zinc-800 max-h-56 overflow-y-auto">
                {previewRules.map((rule, idx) => (
                  <div key={`${rule.name}-${idx}`} className="py-2.5 flex items-start justify-between gap-3 text-xs">
                    <div className="min-w-0">
                      <p className="font-semibold text-zinc-950 dark:text-white truncate">
                        {rule.name}
                      </p>
                      <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                        {rule.sourceFormat} · Lojas: {rule.storeIds.join(', ')}
                      </p>
                    </div>
                    <div className="text-right font-mono-num shrink-0">
                      <p className="font-semibold text-amber-700 dark:text-yellow-400">
                        {formatBRL(rule.targetMinPrice)} – {formatBRL(rule.targetMaxPrice)}
                      </p>
                      <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                        Desc. mín. {rule.minDiscountPercent}%
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
};
