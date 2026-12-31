import type express from 'express';
import fs from 'fs';
import path from 'path';
import type {
  AnnouncedDeal,
  AppStateSnapshot,
  GroupForwardEntry,
  MonitoredProduct,
  WhatsappMirrorLogEntry,
} from '../src/types.ts';
import {
  DEFAULT_WHATSAPP_GROUP_NAME,
  DEFAULT_WHATSAPP_PHONE,
  DEFAULT_WHATSAPP_SCAN_INTERVAL_SEC,
  buildSafeStoreInstallments,
  formatWhatsAppPromoMessage,
  resolveSafeWhatsAppTemplate,
  sanitizeCoherentInstallments,
  validateWhatsAppTemplateForSave,
} from '../src/utils/affiliate.ts';
import {buildSignedAndroidApkForUrl} from './apkSigner.ts';
import {extractProductMetadataFromAnyUrl} from './customerLinkCompare.ts';
import {parseSafePublicWebhookUrl} from './emailWebhookAlerts.ts';
import {
  canonicalizeShopeeProductUrl,
  containsBlockedShopeeSearchUrl,
  extractFallbackTitleFromUrlSlug,
  isCaptchaOrSecurityWallUrl,
  isDirectShopeeProductUrl,
  isShopeeSearchUrl,
  normalizeKnownAffiliatePath,
  normalizeShopeeImageUrl,
  parseSafePublicHttpUrl,
  recoverCleanUrlFromCaptchaWall,
  stripCompetitorAffiliateParams,
  unwrapPromoShortlinkUrl,
} from './mirrorUrlUtils.ts';
import {
  generateMlAffiliateLinkWithSession,
  getCachedMlShortUrl,
  isMlSessionConnected,
  isOfficialMlShortUrl,
} from './mlLinkBuilder.ts';
import {
  extractMercadoLivrePricingLayered,
  extractMercadoLivreUrlInfo,
  formatBrlInputValue,
  isMercadoLivreShortlinkUrl,
  isMercadoLivreUrl,
} from './mlPriceExtractor.ts';
import {checkAndReserveProductForPost} from './postedProductDedupStore.ts';
import {
  isBotPanelConfigHydratedFromRedis,
  isMirrorConfigHydratedFromRedis,
  loadTelegramConfigFromRedis,
  saveBotPanelConfigToRedis,
  saveTelegramConfigToRedis,
  saveWhatsappMirrorConfigToRedis,
} from './redisConfigStore.ts';
import type {RadarDealsEngine} from './radarDealsEngine.ts';
import {
  buildAffiliateUrl,
  buildGroupDealMessage,
  generateProductHistory,
  isWithinBotSchedule,
  recomputeProductMetrics,
  sanitizeBotScheduleDays,
  sanitizeBotScheduleTime,
  sanitizeWhatsappChannelMirrorConfig,
  sanitizeWhatsappGroupMirrorConfig,
  syncDealsIntoRadarProducts,
} from './radarStateUtils.ts';
import {
  convertShopeeUrlViaOpenApi,
  isOfficialShopeeAffiliateUrl,
  isShopeeOpenApiConfigured,
} from './shopeeOpenApi.ts';
import {resolveBotIntegrationEnvDefaults} from './statePersistence.ts';
import {isFakeProductUrl, matchConfiguredStore} from './storeCatalogData.ts';
import {
  fetchPromobitUrlValidation,
  isSafePublicRetailHost,
  normalizeSearchTokens,
  scoreTitleMatch,
  verifyDealProductExistsOnStore,
} from './storeScrapers.ts';
import {
  sanitizeBotConfigForClient,
  sanitizeTelegramChatId,
  sanitizeTelegramToken,
  sendTelegramMessage,
  sendToConfiguredTelegramGroup,
  validateTelegramChatId,
} from './telegramGroupSender.ts';
import {parseTelegramMigrationPayload} from './telegramParser.ts';
import {
  canAutoHealWhatsappDirect,
  disconnectWhatsappDirect,
  ensureWhatsappDirectConnected,
  exportWhatsappDirectSessionBundle,
  formatBrasiliaTimestamp,
  getCachedWhatsappDirectGroups,
  getWhatsappConnectionHealth,
  getWhatsappDirectStatus,
  importWhatsappDirectSessionBundle,
  isWhatsappDirectConnected,
  isWhatsappDirectReconnecting,
  listWhatsappDirectChannels,
  listWhatsappDirectGroups,
  pollWhatsappDirectChannels,
  pruneWhatsappHealthLogsByRetention,
  resolveWhatsappDirectChannel,
  restoreWhatsappDirectSessionFromRedis,
  runWhatsappDirectHealthCheck,
  sendWhatsappDirectToGroup,
  sendWhatsappDirectToPhone,
  startWhatsappDirectConnection,
  subscribeWhatsappDirectChannels,
} from './whatsappDirect.ts';
import type {WhatsappDispatchEngine} from './whatsappDispatchEngine.ts';
import {
  DEFAULT_MIRROR_TARGET_GROUP_NAME,
  findRealWhatsappTargetGroup,
  isPendingMirrorJid,
  isRealWhatsappChannelJid,
  isRealWhatsappGroupJid,
  mergeMirrorConfigPreservingRealSources,
  mirrorNamesMatch,
  saveMirrorConfigToDisk,
  type WhatsappDiscoveredChannelLike,
  type WhatsappDiscoveredGroupLike,
} from './whatsappMirrorConfigStore.ts';

export interface BotWhatsappAdminRoutesContext {
  rootDir: string;
  dataDir: string;
  serverBootId: string;
  getState: () => AppStateSnapshot;
  saveState: (nextState: AppStateSnapshot) => void;
  broadcast: (type: string, payload: unknown) => void;
  getWsClientCount: () => number;
  applyFirstPeriodGreeting: (baseMessage: string) => {
    message: string;
    periodKeyToCommit: string | null;
  };
  commitPeriodGreetingSent: (periodKey: string | null) => void;
  verifyAdminRequest: (req: express.Request) => Promise<boolean>;
  radarEngine: RadarDealsEngine;
  whatsappEngine: WhatsappDispatchEngine;
  reconcileMirrorSourcesWithWhatsapp: (opts?: {
    liveGroups?: WhatsappDiscoveredGroupLike[];
    liveChannels?: WhatsappDiscoveredChannelLike[];
  }) => Promise<void>;
}

export function registerBotWhatsappAdminRoutes(
  app: express.Express,
  ctx: BotWhatsappAdminRoutesContext,
) {
  const {
    rootDir,
    dataDir,
    serverBootId,
    getState,
    saveState,
    broadcast,
    getWsClientCount,
    applyFirstPeriodGreeting,
    commitPeriodGreetingSent,
    verifyAdminRequest,
    radarEngine,
    whatsappEngine,
    reconcileMirrorSourcesWithWhatsapp,
  } = ctx;

  let mirrorConfigTouchedOnServer = false;
  let integrationConfigTouchedOnServer = false;
  let whatsappRestoreInFlight: Promise<{
    ok: boolean;
    alreadyActive?: boolean;
    incompatibleBundle?: boolean;
    expired401?: boolean;
    noSession?: boolean;
    status: ReturnType<typeof getWhatsappDirectStatus>;
    restoredMeta?: {groupJid?: string; groupName?: string};
    error?: string;
  }> | null = null;

  function buildBotIntegrationCloudSnapshot() {
    const state = getState();
    const envDefaults = resolveBotIntegrationEnvDefaults();
    const whatsappPhone =
      String(state.botConfig.whatsappPhone || '').trim().slice(0, 40) || DEFAULT_WHATSAPP_PHONE;
    const whatsappGroupName =
      String(state.botConfig.whatsappGroupName || '').trim().slice(0, 120) ||
      DEFAULT_WHATSAPP_GROUP_NAME;
    const whatsappWebhookUrl = String(state.botConfig.whatsappWebhookUrl || '').trim().slice(0, 500);
    const scanIntervalSec = Math.max(
      8,
      Math.min(300, Math.round(Number(state.botConfig.scanIntervalSec) || DEFAULT_WHATSAPP_SCAN_INTERVAL_SEC)),
    );
    const whatsappTemplate = resolveSafeWhatsAppTemplate(
      state.botConfig.whatsappTemplate,
      'bot-integration/cloud-state',
    ).slice(0, 4000);
    const autoDispatchWhatsApp = state.botConfig.autoDispatchWhatsApp !== false;
    const telegramBotToken = sanitizeTelegramToken(state.botConfig.telegramBotToken).slice(0, 200);
    const telegramChatId = sanitizeTelegramChatId(state.botConfig.telegramChatId).slice(0, 120);
    const telegramGroupName = String(state.botConfig.telegramGroupName || '').trim().slice(0, 120);
    const telegramGroupEnabled = Boolean(state.botConfig.telegramGroupEnabled);

    return {
      serverBootId,
      integrationUpdatedOnServer:
        integrationConfigTouchedOnServer || isBotPanelConfigHydratedFromRedis(),
      envConfigured: {
        whatsappNumber: envDefaults.hasEnvWhatsappNumber,
        whatsappGroupName: envDefaults.hasEnvWhatsappGroupName,
        whatsappWebhookUrl: envDefaults.hasEnvWhatsappWebhookUrl,
        scanInterval: envDefaults.hasEnvScanInterval,
        whatsappTemplate: envDefaults.hasEnvWhatsappTemplate,
        telegramBotToken: envDefaults.hasEnvTelegramBotToken,
        telegramChatId: envDefaults.hasEnvTelegramChatId,
        telegramGroupName: envDefaults.hasEnvTelegramGroupName,
        telegramEnabled: envDefaults.hasEnvTelegramEnabled,
      },
      integration: {
        whatsappPhone,
        whatsappGroupName,
        whatsappWebhookUrl,
        scanIntervalSec,
        whatsappTemplate,
        autoDispatchWhatsApp,
        telegramGroupEnabled,
        telegramBotToken,
        telegramChatId,
        telegramGroupName,
      },
    };
  }

  function buildMirrorCloudSnapshot() {
    const state = getState();
    const groupMirror = sanitizeWhatsappGroupMirrorConfig(
      state.botConfig.whatsappGroupMirror,
      state.botConfig.whatsappGroupJid,
      state.botConfig.whatsappGroupName,
    );
    const channelMirror = sanitizeWhatsappChannelMirrorConfig(
      state.botConfig.whatsappChannelMirror,
    );
    return {
      serverBootId,
      mirrorUpdatedOnServer:
        mirrorConfigTouchedOnServer ||
        isBotPanelConfigHydratedFromRedis() ||
        isMirrorConfigHydratedFromRedis(),
      groupMirror,
      channelMirror,
      targetGroupJid: String(state.botConfig.whatsappGroupJid || '').trim(),
      targetGroupName:
        String(state.botConfig.whatsappGroupName || '').trim() ||
        DEFAULT_MIRROR_TARGET_GROUP_NAME,
      hasPendingMatches:
        !String(state.botConfig.whatsappGroupJid || '').trim() ||
        groupMirror.sourceGroups.some((g) => isPendingMirrorJid(g.jid)) ||
        channelMirror.sourceChannels.some((c) => isPendingMirrorJid(c.jid)),
    };
  }

  function persistCurrentMirrorSnapshotToDisk(explicitUserEdit = false) {
    const snap = buildMirrorCloudSnapshot();
    const payload = {
      targetGroupJid: snap.targetGroupJid,
      targetGroupName: snap.targetGroupName,
      whatsappTemplate: resolveSafeWhatsAppTemplate(
        getState().botConfig.whatsappTemplate,
        'whatsapp-direct/status',
      ),
      groupMirror: snap.groupMirror,
      channelMirror: snap.channelMirror,
      updatedAt: new Date().toISOString(),
    };
    saveMirrorConfigToDisk(dataDir, payload);
    void saveWhatsappMirrorConfigToRedis(payload, {explicitUserEdit}).catch(() => {});
  }

  function runAutomaticDiagnosticLogCleanup(forceRecord = false): {
    retentionHours: number;
    prunedCount: number;
    cleanedAtIso: string;
  } {
    const state = getState();
    const retentionHours = Math.max(
      1,
      Math.min(720, Number(state.botConfig.diagnosticLogRetentionHours) || 24),
    );
    const cutoffMs = Date.now() - retentionHours * 60 * 60 * 1000;

    const prunedHealthLogs = pruneWhatsappHealthLogsByRetention(retentionHours);

    const beforeForwardCount = Array.isArray(state.groupForwardLog)
      ? state.groupForwardLog.length
      : 0;
    if (Array.isArray(state.groupForwardLog)) {
      state.groupForwardLog = state.groupForwardLog.filter((entry) => {
        const ts = new Date(entry.createdAt).getTime();
        return Number.isNaN(ts) || ts >= cutoffMs;
      });
    }
    const prunedForwardLogs = beforeForwardCount - (state.groupForwardLog?.length || 0);

    const beforeMirrorCount = Array.isArray(state.whatsappMirrorLog)
      ? state.whatsappMirrorLog.length
      : 0;
    if (Array.isArray(state.whatsappMirrorLog)) {
      state.whatsappMirrorLog = state.whatsappMirrorLog.filter((entry) => {
        const ts = new Date(entry.createdAt).getTime();
        return Number.isNaN(ts) || ts >= cutoffMs;
      });
    }
    const prunedMirrorLogs = beforeMirrorCount - (state.whatsappMirrorLog?.length || 0);

    let prunedEmailLogs = 0;
    try {
      const emailOutboxFile = path.resolve(process.cwd(), 'data', 'email-alerts-outbox.json');
      if (fs.existsSync(emailOutboxFile)) {
        const raw = JSON.parse(fs.readFileSync(emailOutboxFile, 'utf8'));
        if (Array.isArray(raw)) {
          const filtered = raw.filter((item: {createdAt?: string}) => {
            const ts = item?.createdAt ? new Date(item.createdAt).getTime() : NaN;
            return Number.isNaN(ts) || ts >= cutoffMs;
          });
          prunedEmailLogs = raw.length - filtered.length;
          if (prunedEmailLogs > 0) {
            fs.writeFileSync(emailOutboxFile, JSON.stringify(filtered, null, 2), 'utf8');
          }
        }
      }
    } catch {
      // Ignore non-fatal email outbox cleanup errors
    }

    const totalPruned =
      prunedHealthLogs + prunedForwardLogs + prunedMirrorLogs + prunedEmailLogs;
    const cleanedAtIso = new Date().toISOString();

    if (totalPruned > 0 || forceRecord) {
      state.botConfig = {
        ...state.botConfig,
        lastDiagnosticCleanupAt: cleanedAtIso,
        lastDiagnosticPrunedCount:
          (state.botConfig.lastDiagnosticPrunedCount || 0) + totalPruned,
      };
      saveState(state);
      broadcast('bot:updated', state.botConfig);
      if (prunedForwardLogs > 0) {
        broadcast('groupForwardLog:synced', state.groupForwardLog);
      }
      if (prunedMirrorLogs > 0) {
        broadcast('whatsappMirrorLog:synced', state.whatsappMirrorLog);
      }
    }

    return {
      retentionHours,
      prunedCount: totalPruned,
      cleanedAtIso,
    };
  }

  // --- Bot Config, Diagnostics & Health ---

  app.patch('/api/bot/config', async (req, res) => {
    const state = getState();
    const body = req.body || {};

    const touchesTelegramSettings =
      body.telegramGroupEnabled !== undefined ||
      body.telegramBotToken !== undefined ||
      body.clearTelegramBotToken !== undefined ||
      body.telegramChatId !== undefined ||
      body.telegramGroupName !== undefined;

    if (touchesTelegramSettings && !(await verifyAdminRequest(req))) {
      res.status(401).json({error: 'Acesso restrito ao administrador autenticado.'});
      return;
    }

    let existingTelegramToken = sanitizeTelegramToken(state.botConfig.telegramBotToken);
    if (touchesTelegramSettings && !existingTelegramToken && body.clearTelegramBotToken !== true) {
      const redisTg = await loadTelegramConfigFromRedis().catch(() => null);
      if (redisTg?.botToken) {
        existingTelegramToken = sanitizeTelegramToken(redisTg.botToken);
      }
    }
    let nextTelegramBotToken = existingTelegramToken;
    if (body.clearTelegramBotToken === true) {
      nextTelegramBotToken = '';
    } else if (typeof body.telegramBotToken === 'string') {
      const incomingToken = sanitizeTelegramToken(body.telegramBotToken);
      if (incomingToken.length > 0) {
        nextTelegramBotToken = incomingToken;
      }
      // If incomingToken is empty, preserve existingTelegramToken (from memory or Redis) instead of wiping it
    }

    let nextTelegramChatId = sanitizeTelegramChatId(state.botConfig.telegramChatId);
    if (body.telegramChatId !== undefined) {
      const incomingChatId = sanitizeTelegramChatId(body.telegramChatId);
      if (incomingChatId) {
        const chatValidation = validateTelegramChatId(incomingChatId);
        if (!chatValidation.valid) {
          res.status(400).json({error: chatValidation.error});
          return;
        }
      }
      nextTelegramChatId = incomingChatId;
    }

    const nextTelegramGroupName =
      typeof body.telegramGroupName === 'string'
        ? body.telegramGroupName.trim().slice(0, 100)
        : String(state.botConfig.telegramGroupName || '').trim().slice(0, 100);

    const nextTelegramGroupEnabled =
      typeof body.telegramGroupEnabled === 'boolean'
        ? body.telegramGroupEnabled
        : Boolean(state.botConfig.telegramGroupEnabled);

    const previousTemplate = state.botConfig.whatsappTemplate;
    const previousGroupName = state.botConfig.whatsappGroupName;

    let validatedIncomingTemplate: string | undefined;
    if (body.whatsappTemplate !== undefined) {
      const templateCheck = validateWhatsAppTemplateForSave(body.whatsappTemplate);
      if (!templateCheck.valid) {
        const rawLen =
          typeof body.whatsappTemplate === 'string' ? body.whatsappTemplate.trim().length : 0;
        console.warn(
          `[BotConfig] Rejeitando tentativa de salvar whatsappTemplate inválido (len=${rawLen}, missing=${templateCheck.missingVariables.join(',') || 'min_length'}).`,
        );
        res.status(400).json({
          error:
            templateCheck.error ||
            'Modelo da Mensagem WhatsApp inválido. Ele precisa conter {produto}, {link} e mais de 20 caracteres.',
          errorCode: 'INVALID_WHATSAPP_TEMPLATE',
        });
        return;
      }
      validatedIncomingTemplate = String(body.whatsappTemplate).slice(0, 4000);
    }

    let validatedIncomingGroupJid: string | undefined;
    let validatedIncomingGroupName: string | undefined;
    const hasIncomingGroupJid = typeof body.whatsappGroupJid === 'string';
    const hasIncomingGroupName = typeof body.whatsappGroupName === 'string';

    if (hasIncomingGroupJid || hasIncomingGroupName) {
      const rawIncomingJid = hasIncomingGroupJid
        ? String(body.whatsappGroupJid).trim().slice(0, 120)
        : '';
      const rawIncomingName = hasIncomingGroupName
        ? String(body.whatsappGroupName).trim().slice(0, 100)
        : '';

      if (hasIncomingGroupJid && rawIncomingJid && !isRealWhatsappGroupJid(rawIncomingJid)) {
        console.warn(
          `[BotConfig] Rejeitando whatsappGroupJid inválido (não é um JID @g.us real): "${rawIncomingJid.slice(0, 60)}"`,
        );
        res.status(400).json({
          error:
            'Grupo de destino bloqueado: o ID/JID informado não é um grupo real do WhatsApp. Clique em "Atualizar grupos" e selecione um grupo da conta conectada.',
          errorCode: 'INVALID_WHATSAPP_TARGET_GROUP',
        });
        return;
      }

      // Never block HTTP config save waiting on live Baileys socket/group queries (prevents Render HTTP 502)
      const realGroups = getCachedWhatsappDirectGroups();
      if (realGroups.length === 0 && isWhatsappDirectConnected() && !isWhatsappDirectReconnecting()) {
        void listWhatsappDirectGroups({forceRefresh: false}).catch(() => {});
      }

      if (hasIncomingGroupJid && !rawIncomingJid) {
        // Explicit clear of Group JID by the user in the admin panel
        validatedIncomingGroupJid = '';
        if (hasIncomingGroupName && rawIncomingName) {
          validatedIncomingGroupName = rawIncomingName;
        }
      } else if (realGroups.length > 0) {
        if (hasIncomingGroupJid && rawIncomingJid) {
          const matchedByJid = realGroups.find((g) => g.id === rawIncomingJid);
          if (!matchedByJid) {
            console.warn(
              `[BotConfig] Rejeitando whatsappGroupJid inexistente na conta conectada: "${rawIncomingJid}"`,
            );
            res.status(400).json({
              error:
                'Grupo de destino bloqueado: este grupo não existe na conta do WhatsApp conectada. Clique em "Atualizar grupos" e escolha um grupo real.',
              errorCode: 'INVALID_WHATSAPP_TARGET_GROUP',
            });
            return;
          }
          validatedIncomingGroupJid = matchedByJid.id;
          validatedIncomingGroupName = (matchedByJid.subject || rawIncomingName).slice(0, 100);
        } else if (hasIncomingGroupName && rawIncomingName) {
          const currentJidIsReal =
            isRealWhatsappGroupJid(state.botConfig.whatsappGroupJid) &&
            realGroups.some((g) => g.id === state.botConfig.whatsappGroupJid);
          const sameAsCurrentActiveName =
            currentJidIsReal && mirrorNamesMatch(rawIncomingName, state.botConfig.whatsappGroupName);

          if (sameAsCurrentActiveName) {
            validatedIncomingGroupName = state.botConfig.whatsappGroupName;
          } else {
            const matchedByName = findRealWhatsappTargetGroup(realGroups, {
              targetGroupName: rawIncomingName,
              allowFallbackToDefault: false,
            });
            if (!matchedByName.group) {
              console.warn(
                `[BotConfig] Rejeitando whatsappGroupName inexistente na conta conectada (possível autofill/texto inválido): "${rawIncomingName.slice(0, 60)}"`,
              );
              res.status(400).json({
                error: `Grupo de destino bloqueado: "${rawIncomingName}" não corresponde a nenhum grupo real da conta do WhatsApp conectada. Selecione um grupo real na lista ou clique em "Atualizar grupos".`,
                errorCode: 'INVALID_WHATSAPP_TARGET_GROUP',
              });
              return;
            }
            validatedIncomingGroupJid = matchedByName.group.id;
            validatedIncomingGroupName = matchedByName.group.subject.slice(0, 100);
          }
        }
      } else {
        if (hasIncomingGroupJid) {
          validatedIncomingGroupJid = rawIncomingJid;
        }
        if (hasIncomingGroupName && rawIncomingName) {
          validatedIncomingGroupName = rawIncomingName;
        }
      }
    }

    state.botConfig = {
      ...state.botConfig,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : state.botConfig.enabled,
      scanIntervalSec:
        body.scanIntervalSec !== undefined
          ? Math.max(8, Math.min(300, Number(body.scanIntervalSec) || 20))
          : state.botConfig.scanIntervalSec,
      whatsappPhone:
        typeof body.whatsappPhone === 'string'
          ? body.whatsappPhone
          : state.botConfig.whatsappPhone,
      whatsappGroupName:
        validatedIncomingGroupName !== undefined
          ? validatedIncomingGroupName
          : state.botConfig.whatsappGroupName,
      whatsappGroupInviteUrl:
        typeof body.whatsappGroupInviteUrl === 'string'
          ? body.whatsappGroupInviteUrl.trim().slice(0, 300)
          : state.botConfig.whatsappGroupInviteUrl || '',
      whatsappGroupJid:
        validatedIncomingGroupJid !== undefined
          ? validatedIncomingGroupJid
          : state.botConfig.whatsappGroupJid || '',
      autoForwardAllDealsToGroup:
        typeof body.autoForwardAllDealsToGroup === 'boolean'
          ? body.autoForwardAllDealsToGroup
          : state.botConfig.autoForwardAllDealsToGroup !== false,
      autoForwardCouponsToGroup:
        typeof body.autoForwardCouponsToGroup === 'boolean'
          ? body.autoForwardCouponsToGroup
          : state.botConfig.autoForwardCouponsToGroup !== false,
      couponGroupIntervalHours:
        body.couponGroupIntervalHours !== undefined
          ? Math.max(1, Math.min(24, Number(body.couponGroupIntervalHours) || 2))
          : state.botConfig.couponGroupIntervalHours || 2,
      whatsappWebhookUrl:
        typeof body.whatsappWebhookUrl === 'string'
          ? body.whatsappWebhookUrl.trim().slice(0, 500)
          : state.botConfig.whatsappWebhookUrl,
      whatsappTemplate:
        validatedIncomingTemplate !== undefined
          ? validatedIncomingTemplate
          : resolveSafeWhatsAppTemplate(state.botConfig.whatsappTemplate, 'botConfig.patch'),
      whatsappGroupMirror:
        body.whatsappGroupMirror !== undefined
          ? sanitizeWhatsappGroupMirrorConfig(
              body.whatsappGroupMirror,
              typeof body.whatsappGroupJid === 'string'
                ? body.whatsappGroupJid
                : state.botConfig.whatsappGroupJid,
            )
          : sanitizeWhatsappGroupMirrorConfig(
              state.botConfig.whatsappGroupMirror,
              typeof body.whatsappGroupJid === 'string'
                ? body.whatsappGroupJid
                : state.botConfig.whatsappGroupJid,
            ),
      whatsappChannelMirror:
        body.whatsappChannelMirror !== undefined
          ? sanitizeWhatsappChannelMirrorConfig(body.whatsappChannelMirror)
          : sanitizeWhatsappChannelMirrorConfig(state.botConfig.whatsappChannelMirror),
      pushEnabled:
        typeof body.pushEnabled === 'boolean' ? body.pushEnabled : state.botConfig.pushEnabled,
      pushMinDiscount:
        body.pushMinDiscount !== undefined
          ? Math.max(1, Number(body.pushMinDiscount) || 5)
          : state.botConfig.pushMinDiscount,
      globalSilentMode:
        typeof body.globalSilentMode === 'boolean'
          ? body.globalSilentMode
          : Boolean(state.botConfig.globalSilentMode),
      soundAlertsEnabled:
        typeof body.soundAlertsEnabled === 'boolean'
          ? body.soundAlertsEnabled
          : (state.botConfig.soundAlertsEnabled ?? true),
      soundAlertTone:
        body.soundAlertTone === 'radar_siren' ||
        body.soundAlertTone === 'cash_register' ||
        body.soundAlertTone === 'sonar_pulse' ||
        body.soundAlertTone === 'crystal_bell' ||
        body.soundAlertTone === 'urgent_triple'
          ? body.soundAlertTone
          : (state.botConfig.soundAlertTone ?? 'radar_siren'),
      soundAlertVolume:
        body.soundAlertVolume !== undefined
          ? Math.max(10, Math.min(100, Math.round(Number(body.soundAlertVolume) || 80)))
          : (state.botConfig.soundAlertVolume ?? 80),
      soundAlertMinDiscount:
        body.soundAlertMinDiscount !== undefined
          ? Math.max(1, Math.min(90, Math.round(Number(body.soundAlertMinDiscount) || 10)))
          : (state.botConfig.soundAlertMinDiscount ?? 10),
      soundAlertCriticalOnly:
        typeof body.soundAlertCriticalOnly === 'boolean'
          ? body.soundAlertCriticalOnly
          : (state.botConfig.soundAlertCriticalOnly ?? true),
      emailAlertsEnabled:
        typeof body.emailAlertsEnabled === 'boolean'
          ? body.emailAlertsEnabled
          : Boolean(state.botConfig.emailAlertsEnabled),
      emailRecipient:
        typeof body.emailRecipient === 'string'
          ? body.emailRecipient.trim().slice(0, 160)
          : state.botConfig.emailRecipient || '',
      emailOnlyTargetPrice:
        typeof body.emailOnlyTargetPrice === 'boolean'
          ? body.emailOnlyTargetPrice
          : (state.botConfig.emailOnlyTargetPrice ?? true),
      emailWebhookUrl:
        typeof body.emailWebhookUrl === 'string'
          ? body.emailWebhookUrl.trim().slice(0, 400)
          : state.botConfig.emailWebhookUrl || '',
      diagnosticLogRetentionHours:
        typeof body.diagnosticLogRetentionHours === 'number' &&
        Number.isFinite(body.diagnosticLogRetentionHours)
          ? Math.max(1, Math.min(720, Math.round(body.diagnosticLogRetentionHours)))
          : state.botConfig.diagnosticLogRetentionHours || 24,
      performanceAlertThresholdMs:
        typeof body.performanceAlertThresholdMs === 'number' &&
        Number.isFinite(body.performanceAlertThresholdMs)
          ? Math.max(100, Math.min(30000, Math.round(body.performanceAlertThresholdMs)))
          : state.botConfig.performanceAlertThresholdMs || 2000,
      maxAcceptablePingMs:
        typeof body.maxAcceptablePingMs === 'number' && Number.isFinite(body.maxAcceptablePingMs)
          ? Math.max(20, Math.min(15000, Math.round(body.maxAcceptablePingMs)))
          : state.botConfig.maxAcceptablePingMs || 300,
      quietHoursStart:
        typeof body.quietHoursStart === 'string'
          ? body.quietHoursStart
          : state.botConfig.quietHoursStart,
      quietHoursEnd:
        typeof body.quietHoursEnd === 'string'
          ? body.quietHoursEnd
          : state.botConfig.quietHoursEnd,
      botScheduleMode:
        body.botScheduleMode === 'custom'
          ? 'custom'
          : body.botScheduleMode === '24h'
            ? '24h'
            : state.botConfig.botScheduleMode || '24h',
      botScheduleStart:
        body.botScheduleStart !== undefined
          ? sanitizeBotScheduleTime(
              body.botScheduleStart,
              state.botConfig.botScheduleStart || '08:00',
            )
          : state.botConfig.botScheduleStart || '08:00',
      botScheduleEnd:
        body.botScheduleEnd !== undefined
          ? sanitizeBotScheduleTime(
              body.botScheduleEnd,
              state.botConfig.botScheduleEnd || '22:00',
            )
          : state.botConfig.botScheduleEnd || '22:00',
      botScheduleDays:
        body.botScheduleDays !== undefined
          ? sanitizeBotScheduleDays(body.botScheduleDays)
          : sanitizeBotScheduleDays(state.botConfig.botScheduleDays),
      autoDispatchWhatsApp:
        typeof body.autoDispatchWhatsApp === 'boolean'
          ? body.autoDispatchWhatsApp
          : state.botConfig.autoDispatchWhatsApp,
      telegramGroupEnabled: nextTelegramGroupEnabled,
      telegramBotToken: nextTelegramBotToken,
      telegramBotTokenConfigured: nextTelegramBotToken.length > 0,
      telegramChatId: nextTelegramChatId,
      telegramGroupName: nextTelegramGroupName,
    };

    const templateOrGroupChanged =
      state.botConfig.whatsappTemplate !== previousTemplate ||
      state.botConfig.whatsappGroupName !== previousGroupName;

    const touchesIntegrationSettings =
      touchesTelegramSettings ||
      body.whatsappPhone !== undefined ||
      body.whatsappGroupName !== undefined ||
      body.whatsappWebhookUrl !== undefined ||
      body.scanIntervalSec !== undefined ||
      body.whatsappTemplate !== undefined ||
      body.autoDispatchWhatsApp !== undefined;

    if (touchesIntegrationSettings) {
      integrationConfigTouchedOnServer = true;
    }

    if (body.diagnosticLogRetentionHours !== undefined) {
      runAutomaticDiagnosticLogCleanup(true);
    } else {
      saveState(state);
      broadcast('bot:updated', state.botConfig);
    }
    if (touchesTelegramSettings) {
      const savedTg = await saveTelegramConfigToRedis({
        enabled: nextTelegramGroupEnabled,
        botToken: nextTelegramBotToken,
        chatId: nextTelegramChatId,
        chatName: nextTelegramGroupName,
        clearBotToken: body.clearTelegramBotToken === true,
      }).catch(() => null);
      if (savedTg?.config?.botToken && !state.botConfig.telegramBotToken && body.clearTelegramBotToken !== true) {
        state.botConfig.telegramBotToken = savedTg.config.botToken;
        state.botConfig.telegramBotTokenConfigured = true;
        saveState(state);
      }
    }
    if (
      touchesIntegrationSettings ||
      body.whatsappGroupJid !== undefined ||
      body.whatsappGroupInviteUrl !== undefined ||
      body.autoForwardAllDealsToGroup !== undefined ||
      body.autoForwardCouponsToGroup !== undefined ||
      body.emailAlertsEnabled !== undefined ||
      body.emailRecipient !== undefined ||
      body.emailWebhookUrl !== undefined
    ) {
      await saveBotPanelConfigToRedis(state.botConfig).catch(() => false);
    }
    if (
      body.whatsappGroupMirror !== undefined ||
      body.whatsappChannelMirror !== undefined ||
      body.whatsappGroupJid !== undefined ||
      body.whatsappGroupName !== undefined ||
      body.whatsappTemplate !== undefined
    ) {
      if (
        body.whatsappGroupMirror !== undefined ||
        body.whatsappChannelMirror !== undefined ||
        body.whatsappGroupJid !== undefined
      ) {
        mirrorConfigTouchedOnServer = true;
      }
      persistCurrentMirrorSnapshotToDisk(
        body.whatsappGroupMirror !== undefined || body.whatsappChannelMirror !== undefined,
      );
    }
    if (templateOrGroupChanged) {
      whatsappEngine.refreshPendingQueueWithCurrentTemplate();
    }
    const realBotChannelJids = (state.botConfig.whatsappChannelMirror?.sourceChannels || [])
      .map((c) => c.jid)
      .filter((jid) => isRealWhatsappChannelJid(jid));
    if (
      state.botConfig.whatsappChannelMirror?.enabled &&
      realBotChannelJids.length > 0 &&
      isWhatsappDirectConnected()
    ) {
      void subscribeWhatsappDirectChannels(realBotChannelJids);
    }
    if (state.botConfig.enabled && isWithinBotSchedule(state.botConfig)) {
      const qMeta = whatsappEngine.getQueueRuntimeMeta();
      if (qMeta.pendingCount > 0 && !qMeta.isWorkerRunning) {
        void whatsappEngine.runWhatsappGroupQueueWorker();
      } else {
        whatsappEngine.requeuePendingGroupDealsOnReady({forceResetRetries: true});
      }
    }
    res.json(sanitizeBotConfigForClient(state.botConfig));
  });

  app.post('/api/admin/whatsapp-queue/refresh-template', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({ok: false, error: 'Acesso restrito ao administrador.'});
      return;
    }
    const result = whatsappEngine.refreshPendingQueueWithCurrentTemplate();
    res.json({
      ok: true,
      ...result,
      whatsappQueueStatus: whatsappEngine.getWhatsappQueueStatus(),
    });
  });

  app.post('/api/admin/whatsapp-queue/clear', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({ok: false, error: 'Acesso restrito ao administrador.'});
      return;
    }
    const result = whatsappEngine.clearPendingQueue();
    res.json({
      ok: true,
      ...result,
      whatsappQueueStatus: whatsappEngine.getWhatsappQueueStatus(),
    });
  });

  app.post('/api/admin/whatsapp-queue/restart-and-reconnect', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({ok: false, error: 'Acesso restrito ao administrador.'});
      return;
    }
    try {
      const result = await whatsappEngine.restartQueueAndReconnectWhatsapp();
      res.json({
        ...result,
        whatsappQueueStatus: whatsappEngine.getWhatsappQueueStatus(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({
        ok: false,
        connected: false,
        status: 'error',
        lastError: msg,
        error: `Falha ao reiniciar fila e reconectar WhatsApp: ${msg}`,
        whatsappQueueStatus: whatsappEngine.getWhatsappQueueStatus(),
      });
    }
  });

  app.get('/api/admin/telegram-group/config', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(401).json({
        ok: false,
        error: 'Acesso restrito ao administrador autenticado.',
      });
      return;
    }

    const state = getState();
    const envDefaults = resolveBotIntegrationEnvDefaults();
    let botToken = sanitizeTelegramToken(state.botConfig.telegramBotToken);
    let chatId = sanitizeTelegramChatId(state.botConfig.telegramChatId);
    let chatName = String(state.botConfig.telegramGroupName || '').trim().slice(0, 100);
    let enabled = Boolean(state.botConfig.telegramGroupEnabled);

    if (!botToken || !chatId) {
      const redisTg = await loadTelegramConfigFromRedis().catch(() => null);
      if (redisTg) {
        if (!botToken && redisTg.botToken) botToken = redisTg.botToken;
        if (!chatId && redisTg.chatId) chatId = redisTg.chatId;
        if (!chatName && redisTg.chatName) chatName = redisTg.chatName;
        if (!enabled && redisTg.enabled) enabled = redisTg.enabled;
      }
      if (!botToken && envDefaults.telegramBotToken) botToken = envDefaults.telegramBotToken;
      if (!chatId && envDefaults.telegramChatId) chatId = envDefaults.telegramChatId;
      if (!chatName && envDefaults.telegramGroupName) chatName = envDefaults.telegramGroupName;
    }

    res.json({
      ok: true,
      enabled,
      botTokenConfigured: botToken.length > 0,
      chatId,
      chatName,
    });
  });

  app.post('/api/admin/telegram-group/test', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(401).json({
        ok: false,
        error: 'Acesso restrito ao administrador autenticado.',
        detail: 'Acesso restrito ao administrador autenticado.',
      });
      return;
    }

    const state = getState();
    const body = req.body || {};
    const typedToken = sanitizeTelegramToken(body.botToken);
    const savedToken = sanitizeTelegramToken(state.botConfig.telegramBotToken);
    const effectiveToken = typedToken || savedToken;

    const typedChatId = sanitizeTelegramChatId(body.chatId);
    const savedChatId = sanitizeTelegramChatId(state.botConfig.telegramChatId);
    const effectiveChatId = typedChatId || savedChatId;

    const effectiveGroupName =
      String(body.groupName || state.botConfig.telegramGroupName || 'Mega Achados 027')
        .trim()
        .slice(0, 100) || 'Mega Achados 027';

    if (!effectiveToken) {
      const msg =
        'Token não informado. Cole o token do @BotFather no campo ou salve um token antes de testar.';
      res.status(400).json({
        ok: false,
        errorCode: 400,
        description: 'Token não informado',
        error: msg,
        detail: msg,
      });
      return;
    }

    const chatCheck = validateTelegramChatId(effectiveChatId);
    if (!chatCheck.valid) {
      const msg = chatCheck.error || 'chat_id inválido.';
      res.status(400).json({
        ok: false,
        errorCode: 400,
        description: msg,
        error: msg,
        detail: msg,
      });
      return;
    }

    const testMessage = [
      'Teste de envio do Mega Achados 027 no Telegram!',
      `Destino: ${effectiveGroupName} (${effectiveChatId})`,
      `Horario (Brasilia): ${formatBrasiliaTimestamp()}`,
      'Integracao ativa: as ofertas aprovadas serao enviadas automaticamente aqui.',
    ].join('\n');

    const tgResult = await sendTelegramMessage({
      botToken: effectiveToken,
      chatId: effectiveChatId,
      text: testMessage,
      contextLabel: 'admin-test',
    });

    if (!tgResult.ok) {
      const httpStatus = tgResult.errorCode === 0 ? 502 : 400;
      res.status(httpStatus).json({
        ok: false,
        errorCode: tgResult.errorCode,
        description: tgResult.description,
        error: tgResult.detail,
        detail: tgResult.detail,
      });
      return;
    }

    res.json({
      ok: true,
      messageId: tgResult.messageId,
      chatTitle: tgResult.chatTitle,
      detail: `Teste enviado com sucesso no Telegram! ${tgResult.detail}`,
    });
  });

  app.post('/api/bot/cleanup-logs', (req, res) => {
    const state = getState();
    const body = req.body || {};
    if (typeof body.retentionHours === 'number' && Number.isFinite(body.retentionHours)) {
      state.botConfig = {
        ...state.botConfig,
        diagnosticLogRetentionHours: Math.max(
          1,
          Math.min(720, Math.round(body.retentionHours)),
        ),
      };
    }
    const result = runAutomaticDiagnosticLogCleanup(true);
    res.json({
      ok: true,
      ...result,
      botConfig: getState().botConfig,
    });
  });

  app.get('/api/health', async (req, res) => {
    const state = getState();
    const forceProbe = String(req.query?.probe || '') === '1';
    const strictMode = String(req.query?.strict || '') === '1';
    let waHealth = getWhatsappConnectionHealth();
    const lastCheckAgeMs = waHealth.lastHealthCheckAt
      ? Date.now() - new Date(waHealth.lastHealthCheckAt).getTime()
      : Infinity;

    if (forceProbe) {
      waHealth = await runWhatsappDirectHealthCheck({autoHeal: true, source: 'periodic'});
    } else if (lastCheckAgeMs > 30_000) {
      void runWhatsappDirectHealthCheck({autoHeal: true, source: 'periodic'});
    }

    const whatsappConnected = isWhatsappDirectConnected();
    const hasConfiguredGroup = Boolean(String(state.botConfig.whatsappGroupJid || '').trim());
    const overallHealthy = !hasConfiguredGroup || (whatsappConnected && waHealth.healthy);
    const qMeta = whatsappEngine.getQueueRuntimeMeta();

    const payload = {
      ok: true,
      healthy: overallHealthy,
      brasiliaTime: formatBrasiliaTimestamp(),
      serverTimeIso: new Date().toISOString(),
      uptimeSec: Math.round(process.uptime()),
      botEnabled: Boolean(state.botConfig.enabled),
      whatsapp: {
        connected: whatsappConnected,
        healthy: waHealth.healthy,
        status: waHealth.status,
        wsReadyState: waHealth.wsReadyState,
        isZombieSuspected: Boolean(waHealth.isZombieSuspected),
        consecutiveSendFailures: waHealth.consecutiveSendFailures ?? 0,
        consecutiveRecoveryFailures: waHealth.consecutiveRecoveryFailures ?? 0,
        autoHealCount: waHealth.autoHealCount,
        lastInboundFrameAt: waHealth.lastInboundFrameAt ?? null,
        lastActivePingOkAt: waHealth.lastActivePingOkAt ?? null,
        lastSuccessfulSendAt: waHealth.lastSuccessfulSendAt ?? null,
        lastHealthCheckAt: waHealth.lastHealthCheckAt,
      },
      queue: {
        pendingCount: qMeta.pendingCount,
        isProcessing: qMeta.isWorkerRunning,
        lastSentAt: qMeta.lastSentAt || null,
      },
    };

    if (strictMode && !overallHealthy) {
      res.status(503).json(payload);
      return;
    }
    res.json(payload);
  });

  app.get('/api/bot/ping', (_req, res) => {
    const state = getState();
    const startHr = process.hrtime.bigint();
    const whatsappConnected = isWhatsappDirectConnected();
    const waHealth = getWhatsappConnectionHealth();
    const lastCheckAgeMs = waHealth.lastHealthCheckAt
      ? Date.now() - new Date(waHealth.lastHealthCheckAt).getTime()
      : Infinity;
    if (lastCheckAgeMs > 45_000) {
      void runWhatsappDirectHealthCheck({autoHeal: true, source: 'periodic'});
    }
    const internalExecMs = Number(process.hrtime.bigint() - startHr) / 1_000_000;
    const qMeta = whatsappEngine.getQueueRuntimeMeta();
    res.json({
      ok: true,
      brasiliaTime: formatBrasiliaTimestamp(),
      serverTimeIso: new Date().toISOString(),
      botEnabled: Boolean(state.botConfig.enabled),
      lastScanAt: state.botConfig.lastScanAt || null,
      scanIntervalSec: state.botConfig.scanIntervalSec || 20,
      whatsappConnected,
      whatsappHealthy: waHealth.healthy,
      whatsappStatus: waHealth.status,
      isZombieSuspected: Boolean(waHealth.isZombieSuspected),
      consecutiveSendFailures: waHealth.consecutiveSendFailures ?? 0,
      queueSize: qMeta.pendingCount,
      wsClients: getWsClientCount(),
      serverInternalMs: Number(internalExecMs.toFixed(3)),
    });
  });

  // --- Admin WhatsApp Forwarder Broadcast Dispatch ---

  app.post('/api/whatsapp-forwarder/dispatch', async (req, res) => {
    const state = getState();
    const body = req.body || {};
    const message = String(body.message || '').trim().slice(0, 2000);
    const senderPhone = String(body.senderPhone || state.botConfig.whatsappPhone || '')
      .trim()
      .slice(0, 32);
    const senderDisplayName = String(body.senderDisplayName || 'Mega Achados 027')
      .trim()
      .slice(0, 80);
    const rawRecipients = Array.isArray(body.recipients) ? body.recipients : [];

    if (!message) {
      res
        .status(400)
        .json({error: 'Digite a mensagem ou selecione uma oferta antes de encaminhar.'});
      return;
    }

    const recipients = rawRecipients
      .slice(0, 200)
      .map((item: unknown) => {
        const rec = (item || {}) as Record<string, unknown>;
        return {
          uid: String(rec.uid || '').trim().slice(0, 128),
          displayName: String(rec.displayName || 'Cliente').trim().slice(0, 80),
          phoneNumber: String(rec.phoneNumber || '').trim().slice(0, 24),
        };
      })
      .filter((r: {phoneNumber: string}) => /^\+[0-9]{10,15}$/.test(r.phoneNumber));

    if (recipients.length === 0) {
      res.status(400).json({error: 'Nenhum cliente com número de WhatsApp válido selecionado.'});
      return;
    }

    if (isWhatsappDirectConnected()) {
      const dealIdFromBody = typeof req.body?.dealId === 'string' ? req.body.dealId.trim() : '';
      const matchedDeal = dealIdFromBody
        ? state.announcedDeals.find((d) => d.id === dealIdFromBody)
        : undefined;
      const imageUrlFromBody =
        typeof req.body?.imageUrl === 'string' && req.body.imageUrl.trim()
          ? req.body.imageUrl.trim()
          : matchedDeal?.imageUrl || '';

      const directResults: Array<{
        uid: string;
        phoneNumber: string;
        displayName: string;
        ok: boolean;
        detail?: string;
      }> = [];
      for (let i = 0; i < recipients.length; i++) {
        const recipient = recipients[i];
        const sendRes = await sendWhatsappDirectToPhone(recipient.phoneNumber, message, {
          imageUrl: imageUrlFromBody,
        });
        directResults.push({
          ...recipient,
          ok: sendRes.ok,
          detail: sendRes.detail,
        });
        if (i < recipients.length - 1) {
          await new Promise((r) => setTimeout(r, 600));
        }
      }
      const sentCount = directResults.filter((r) => r.ok).length;
      res.json({
        sentCount,
        failedCount: directResults.length - sentCount,
        totalCount: directResults.length,
        mode: 'webhook',
        deliveryChannel: 'direct_qr',
        results: directResults,
      });
      return;
    }

    const webhookUrl = String(state.botConfig.whatsappWebhookUrl || '').trim();
    if (!webhookUrl) {
      res.json({
        sentCount: 0,
        failedCount: 0,
        totalCount: recipients.length,
        mode: 'manual_only',
        results: recipients.map((r: {uid: string; phoneNumber: string; displayName: string}) => ({
          ...r,
          ok: false,
          detail: 'Conecte o WhatsApp via QR Code ou configure um Webhook para disparo automático.',
        })),
      });
      return;
    }

    const parsedUrl = parseSafePublicWebhookUrl(webhookUrl);
    if (!parsedUrl) {
      res.status(400).json({error: 'URL de Webhook inválida ou restrita.'});
      return;
    }

    const results: Array<{
      uid: string;
      phoneNumber: string;
      displayName: string;
      ok: boolean;
      detail?: string;
    }> = [];

    for (const recipient of recipients) {
      try {
        const resp = await fetch(parsedUrl.toString(), {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            event: 'megaachados027.whatsapp_forward',
            senderPhone,
            senderDisplayName,
            toPhone: recipient.phoneNumber,
            toPhoneDigits: recipient.phoneNumber.replace(/\D/g, ''),
            customerName: recipient.displayName,
            customerUid: recipient.uid,
            message,
            timestamp: new Date().toISOString(),
          }),
        });
        results.push({
          ...recipient,
          ok: resp.ok,
          detail: resp.ok ? `HTTP ${resp.status}` : `Falha HTTP ${resp.status}`,
        });
      } catch (err) {
        results.push({
          ...recipient,
          ok: false,
          detail: err instanceof Error ? err.message : 'Erro de conexão com o webhook',
        });
      }
    }

    const sentCount = results.filter((r) => r.ok).length;
    res.json({
      sentCount,
      failedCount: results.length - sentCount,
      totalCount: results.length,
      mode: 'webhook',
      results,
    });
  });

  app.get('/api/whatsapp-forwarder/queue-status', (_req, res) => {
    res.json(whatsappEngine.getWhatsappQueueStatus());
  });

  app.post('/api/whatsapp-forwarder/dispatch-group', async (req, res) => {
    const state = getState();
    const body = req.body || {};
    const dealId = typeof body.dealId === 'string' ? body.dealId.trim() : '';
    const customMessage =
      typeof body.message === 'string' ? body.message.trim().slice(0, 2000) : '';
    const forwardAllActive = Boolean(body.forwardAllActive);

    const directQrGroupReady =
      canAutoHealWhatsappDirect() && Boolean(String(state.botConfig.whatsappGroupJid || '').trim());
    const hasWebhookReady = Boolean(
      parseSafePublicWebhookUrl(state.botConfig.whatsappWebhookUrl || ''),
    );
    const mode = directQrGroupReady ? 'direct_qr' : hasWebhookReady ? 'webhook' : 'manual_only';

    if (forwardAllActive) {
      const entries = await whatsappEngine.forwardDealsToWhatsappGroup(state.announcedDeals, {
        force: true,
      });
      const sentCount = entries.filter((e) => e.status === 'webhook_sent').length;
      const queuedCount = mode === 'manual_only' ? 0 : entries.length;
      res.json({
        entries,
        sentCount,
        queuedCount,
        totalCount: entries.length,
        mode,
        whatsappQueueStatus: whatsappEngine.getWhatsappQueueStatus(),
      });
      return;
    }

    if (dealId) {
      const targetDeal = state.announcedDeals.find((d) => d.id === dealId);
      if (!targetDeal) {
        res.status(404).json({error: 'Oferta não encontrada no feed ativo.'});
        return;
      }
      const entries = await whatsappEngine.forwardDealsToWhatsappGroup([targetDeal], {force: true});
      const sentCount = entries.filter((e) => e.status === 'webhook_sent').length;
      const queuedCount = mode === 'manual_only' ? 0 : entries.length;
      res.json({
        entries,
        sentCount,
        queuedCount,
        totalCount: entries.length,
        mode,
        whatsappQueueStatus: whatsappEngine.getWhatsappQueueStatus(),
      });
      return;
    }

    if (!customMessage) {
      res
        .status(400)
        .json({error: 'Informe uma mensagem ou selecione ofertas para enviar ao grupo.'});
      return;
    }

    const groupName = (state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027').trim();
    const groupJid = String(state.botConfig.whatsappGroupJid || '').trim();
    const groupInviteUrl = String(state.botConfig.whatsappGroupInviteUrl || '').trim();
    const senderPhone = String(state.botConfig.whatsappPhone || '').trim();
    const parsedWebhook = parseSafePublicWebhookUrl(state.botConfig.whatsappWebhookUrl || '');

    let status: GroupForwardEntry['status'] = 'ready_for_group';
    let lastAttemptDetail =
      directQrGroupReady || parsedWebhook
        ? undefined
        : 'Pronto para compartilhar no grupo pelo seu WhatsApp';

    if (directQrGroupReady) {
      const directRes = await sendWhatsappDirectToGroup(groupJid, customMessage);
      status = directRes.ok ? 'webhook_sent' : 'ready_for_group';
      lastAttemptDetail = directRes.detail;
    } else if (parsedWebhook) {
      try {
        const resp = await fetch(parsedWebhook.toString(), {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            event: 'megaachados027.group_custom_message',
            targetType: 'group',
            senderPhone,
            groupName,
            groupJid,
            groupInviteUrl,
            message: customMessage,
            timestamp: new Date().toISOString(),
          }),
        });
        status = resp.ok ? 'webhook_sent' : 'ready_for_group';
        lastAttemptDetail = resp.ok
          ? `Enviado automaticamente ao grupo (HTTP ${resp.status})`
          : `Webhook retornou HTTP ${resp.status}`;
      } catch (err) {
        status = 'ready_for_group';
        lastAttemptDetail =
          err instanceof Error ? `Erro no Webhook: ${err.message}` : 'Erro no Webhook';
      }
    }

    const entry: GroupForwardEntry = {
      id: `grp-custom-${Date.now()}`,
      dealId: `custom-${Date.now()}`,
      productName: 'Aviso Personalizado para o Grupo',
      storeName: groupName,
      price: 0,
      referencePrice: 0,
      discountPercent: 0,
      affiliateUrl: groupInviteUrl || 'https://megaachados027.app',
      groupName,
      message: customMessage,
      status,
      createdAt: new Date().toISOString(),
      lastAttemptDetail,
    };

    const currentLog = Array.isArray(state.groupForwardLog) ? state.groupForwardLog : [];
    state.groupForwardLog = [entry, ...currentLog].slice(0, 60);
    saveState(state);
    broadcast('groupForwardLog:synced', state.groupForwardLog);

    res.json({
      entries: [entry],
      sentCount: status === 'webhook_sent' ? 1 : 0,
      totalCount: 1,
      mode: directQrGroupReady ? 'direct_qr' : parsedWebhook ? 'webhook' : 'manual_only',
    });
  });

  app.post('/api/whatsapp-forwarder/group-log/:id/mark-sent', (req, res) => {
    const state = getState();
    const currentLog = Array.isArray(state.groupForwardLog) ? state.groupForwardLog : [];
    const idx = currentLog.findIndex((e) => e.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({error: 'Registro de envio ao grupo não encontrado.'});
      return;
    }
    currentLog[idx] = {
      ...currentLog[idx],
      status: 'sent_manually',
      lastAttemptDetail: 'Encaminhado manualmente no grupo pelo administrador',
    };
    state.groupForwardLog = currentLog;
    saveState(state);
    broadcast('groupForwardLog:synced', state.groupForwardLog);
    res.json(currentLog[idx]);
  });

  app.post('/api/whatsapp-forwarder/test-webhook', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }

    const state = getState();
    const rawWebhookUrl = String(
      req.body?.webhookUrl || state.botConfig.whatsappWebhookUrl || '',
    ).trim();
    const parsedWebhook = parseSafePublicWebhookUrl(rawWebhookUrl);
    if (!parsedWebhook) {
      res.status(400).json({
        error:
          'URL de Webhook inválida ou bloqueada. Informe um endereço público válido (https://...).',
      });
      return;
    }

    const groupName = String(
      req.body?.groupName || state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027',
    ).trim();
    const groupJid = String(req.body?.groupJid || state.botConfig.whatsappGroupJid || '').trim();
    const senderPhone = String(state.botConfig.whatsappPhone || '').trim();
    const sampleDeal = state.announcedDeals[0];

    const sampleMessage = sampleDeal
      ? buildGroupDealMessage(sampleDeal, groupName, state.botConfig)
      : `⚡ *${groupName} · Teste de Webhook*\n\nConexão confirmada! Seu Webhook do Mega Achados 027 está pronto para receber promoções automaticamente.`;

    try {
      const resp = await fetch(parsedWebhook.toString(), {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({
          event: 'megaachados027.webhook_test',
          targetType: 'group',
          isTest: true,
          senderPhone,
          groupName,
          groupJid,
          groupInviteUrl: state.botConfig.whatsappGroupInviteUrl || '',
          deal: sampleDeal
            ? {
                id: sampleDeal.id,
                productId: sampleDeal.productId,
                productName: sampleDeal.productName,
                storeName: sampleDeal.storeName,
                price: sampleDeal.announcedPrice,
                referencePrice: sampleDeal.referencePrice,
                discountPercent: sampleDeal.announcedDiscountPercent,
                couponCode: sampleDeal.couponCode || null,
                affiliateUrl: sampleDeal.affiliateUrl,
                imageUrl: sampleDeal.imageUrl,
              }
            : {
                id: 'test-deal',
                productId: 'test-product',
                productName: 'Teste de Conexão Mega Achados 027',
                storeName: 'Amazon BR',
                price: 199.9,
                referencePrice: 299.9,
                discountPercent: 33.3,
                couponCode: null,
                affiliateUrl: 'https://www.amazon.com.br/',
                imageUrl: '',
              },
          message: sampleMessage,
          timestamp: new Date().toISOString(),
        }),
      });

      res.json({
        ok: resp.ok,
        httpStatus: resp.status,
        detail: resp.ok
          ? `Webhook validado com sucesso (HTTP ${resp.status})! Clique em "Preencher no Formulário" e depois em "Salvar Configuração".`
          : `Seu Webhook respondeu com HTTP ${resp.status}. Verifique se o fluxo no n8n/Make está ativo em modo Production e aceitando POST.`,
      });
    } catch (err) {
      res.json({
        ok: false,
        detail:
          err instanceof Error
            ? `Não foi possível conectar ao Webhook: ${err.message}`
            : 'Tempo esgotado ou erro de conexão com o Webhook.',
      });
    }
  });

  // --- Admin Manual Product Link Converter & Group Deal Publisher ---

  app.post('/api/admin/manual-deal/inspect', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }

    const state = getState();
    const rawInput = String(req.body?.url || req.body?.rawInput || '').trim();
    if (!rawInput) {
      res.status(400).json({error: 'Cole o link do produto que você encontrou.'});
      return;
    }

    const parseBrlHint = (raw: string): number | null => {
      const cleaned = raw.replace(/\./g, '').replace(',', '.').trim();
      const val = Number(cleaned);
      return Number.isFinite(val) && val > 0 ? Math.round(val * 100) / 100 : null;
    };
    const allBrlMatches = [
      ...rawInput.matchAll(/R\$\s*([0-9]{1,3}(?:\.[0-9]{3})*,[0-9]{2}|[0-9]+,[0-9]{2})/gi),
    ]
      .map((m) => parseBrlHint(m[1]))
      .filter((v): v is number => v !== null && v > 0);
    const porMatch = rawInput.match(
      /(?:por|apenas|valor|pre[cç]o)\s*:?\s*\*?R\$\s*([0-9.]+,[0-9]{2})/i,
    );
    const deMatch = rawInput.match(/\bde\s*:?\s*~?R\$\s*([0-9.]+,[0-9]{2})/i);
    const hintedPrice =
      (porMatch ? parseBrlHint(porMatch[1]) : null) ||
      (allBrlMatches.length > 0 ? Math.min(...allBrlMatches) : null);
    const hintedOldPrice =
      (deMatch ? parseBrlHint(deMatch[1]) : null) ||
      (allBrlMatches.length >= 2 ? Math.max(...allBrlMatches) : null);
    const hintedCouponMatch = rawInput.match(
      /(?:cupom|c[oó]digo|use o cupom)\s*:?\s*\*?([A-Z0-9_-]{4,20})\*?/i,
    );
    const hintedCoupon =
      hintedCouponMatch?.[1] &&
      !/^(AQUI|LINK|SITE|LOJA|HOJE|AGORA|GRATIS)$/i.test(hintedCouponMatch[1])
        ? hintedCouponMatch[1].toUpperCase()
        : null;

    const urlMatch = rawInput.match(/https?:\/\/[^\s<>"'\])]+/i);
    const candidateUrl = urlMatch
      ? urlMatch[0].replace(/[.,;:!?)]+$/, '')
      : /^https?:\/\//i.test(rawInput)
        ? rawInput
        : `https://${rawInput}`;

    if (!parseSafePublicHttpUrl(candidateUrl)) {
      res.status(400).json({
        error: 'Informe uma URL válida de produto (Amazon, Mercado Livre, Shopee, KaBuM ou Magalu).',
      });
      return;
    }

    try {
      const safeOriginalUrl = recoverCleanUrlFromCaptchaWall(candidateUrl);
      if (isCaptchaOrSecurityWallUrl(safeOriginalUrl)) {
        res.status(400).json({
          error:
            'O link informado aponta para uma página de CAPTCHA/verificação de segurança do Mercado Livre sem URL de produto recuperável. Copie o link direto do produto ou seu link meli.la.',
        });
        return;
      }

      const rawUnwrappedUrl = await unwrapPromoShortlinkUrl(safeOriginalUrl);
      const unwrappedUrl = recoverCleanUrlFromCaptchaWall(rawUnwrappedUrl, safeOriginalUrl);
      const normalizedResolved = normalizeKnownAffiliatePath(unwrappedUrl);

      // Step 1 (independent from meli.la affiliate conversion): build clean product URL for scraping
      const scrapeTargetUrl =
        isMercadoLivreUrl(normalizedResolved) && !isMercadoLivreShortlinkUrl(normalizedResolved)
          ? extractMercadoLivreUrlInfo(normalizedResolved).cleanUrl || normalizedResolved
          : normalizedResolved;

      const [meta, promobitVal] = await Promise.all([
        extractProductMetadataFromAnyUrl(scrapeTargetUrl).catch(() => null),
        fetchPromobitUrlValidation(scrapeTargetUrl).catch(() => null),
      ]);

      const recoveredFinalUrl = recoverCleanUrlFromCaptchaWall(
        meta?.finalUrl || scrapeTargetUrl,
        scrapeTargetUrl,
      );
      const finalProductUrl = normalizeKnownAffiliatePath(
        isCaptchaOrSecurityWallUrl(recoveredFinalUrl) ? safeOriginalUrl : recoveredFinalUrl,
      );
      if (isFakeProductUrl(finalProductUrl)) {
        res.status(400).json({
          error:
            'Este link aponta para um anúncio que não existe mais na loja ("O produto não existe").',
        });
        return;
      }

      let resolvedHost = '';
      try {
        resolvedHost = new URL(finalProductUrl).hostname.toLowerCase();
      } catch {
        res
          .status(400)
          .json({error: 'Não foi possível identificar o endereço da loja neste link.'});
        return;
      }

      const isShopeeHost = resolvedHost.includes('shopee.') || resolvedHost.includes('shp.ee');
      if (isShopeeHost && promobitVal && !promobitVal.productExists) {
        res.status(400).json({
          error:
            'Este produto não existe mais na Shopee ("O produto não existe"). Verifique o link informado.',
        });
        return;
      }

      const matchedStore =
        matchConfiguredStore(
          state.stores,
          meta?.sourceDomain || resolvedHost,
          meta?.sourceStoreName || resolvedHost,
        ) ||
        state.stores.find((s) =>
          resolvedHost.includes(s.domain.toLowerCase().replace(/^www\./, '')),
        ) ||
        null;

      const cleanProductUrl = matchedStore
        ? stripCompetitorAffiliateParams(finalProductUrl, matchedStore)
        : finalProductUrl;

      const effectivePromobitVal =
        promobitVal && (promobitVal.title || promobitVal.price || !promobitVal.productExists)
          ? promobitVal
          : cleanProductUrl !== normalizedResolved
            ? await fetchPromobitUrlValidation(cleanProductUrl).catch(() => promobitVal)
            : promobitVal;

      if (isShopeeHost) {
        if (
          isShopeeSearchUrl(cleanProductUrl) ||
          !isDirectShopeeProductUrl(canonicalizeShopeeProductUrl(cleanProductUrl))
        ) {
          res.status(400).json({
            error:
              'Link da Shopee inválido ou apontando para página de pesquisa (/search). Informe um link direto de produto da Shopee.',
          });
          return;
        }
      }

      if (isShopeeHost && effectivePromobitVal && !effectivePromobitVal.productExists) {
        res.status(400).json({
          error:
            'Este produto não existe mais na Shopee ("O produto não existe"). Verifique o link informado.',
        });
        return;
      }

      const isMlStore =
        matchedStore?.id === 'mercadolivre' ||
        resolvedHost.includes('mercadolivre.') ||
        resolvedHost.includes('mercadolibre.') ||
        resolvedHost === 'meli.la';

      let affiliateUrl = matchedStore
        ? buildAffiliateUrl(cleanProductUrl, matchedStore)
        : cleanProductUrl;
      affiliateUrl = recoverCleanUrlFromCaptchaWall(affiliateUrl, cleanProductUrl);
      let usedMlOfficialShortlink =
        isOfficialMlShortUrl(affiliateUrl) && !isCaptchaOrSecurityWallUrl(affiliateUrl);
      let affiliateConverted = !isMlStore && Boolean(affiliateUrl && !isCaptchaOrSecurityWallUrl(affiliateUrl));
      let mlWarning: string | undefined;
      let affiliateConversionError: string | undefined;

      if (isShopeeHost && isShopeeOpenApiConfigured()) {
        try {
          const shopeeConv = await convertShopeeUrlViaOpenApi(
            cleanProductUrl,
            matchedStore || undefined,
          );
          if (
            shopeeConv?.affiliateUrl &&
            !containsBlockedShopeeSearchUrl(shopeeConv.affiliateUrl) &&
            !isCaptchaOrSecurityWallUrl(shopeeConv.affiliateUrl)
          ) {
            affiliateUrl = shopeeConv.affiliateUrl;
            affiliateConverted = true;
          }
        } catch {
          // Keep direct affiliate link if Shopee Open API fails transiently
        }
      }

      if (isMlStore) {
        affiliateConverted = usedMlOfficialShortlink;
        if (!usedMlOfficialShortlink) {
          const cachedShort = getCachedMlShortUrl(cleanProductUrl);
          if (cachedShort && isOfficialMlShortUrl(cachedShort) && !isCaptchaOrSecurityWallUrl(cachedShort)) {
            affiliateUrl = cachedShort;
            usedMlOfficialShortlink = true;
            affiliateConverted = true;
          } else if (isMlSessionConnected()) {
            try {
              let gen = await generateMlAffiliateLinkWithSession(cleanProductUrl);
              if (!gen.ok || !gen.shortUrl) {
                gen = await generateMlAffiliateLinkWithSession(cleanProductUrl, {bypassCache: true});
              }
              if (
                gen.ok &&
                gen.shortUrl &&
                isOfficialMlShortUrl(gen.shortUrl) &&
                !isCaptchaOrSecurityWallUrl(gen.shortUrl)
              ) {
                affiliateUrl = gen.shortUrl;
                usedMlOfficialShortlink = true;
                affiliateConverted = true;
              } else {
                affiliateUrl = cleanProductUrl;
                usedMlOfficialShortlink = false;
                affiliateConverted = false;
                affiliateConversionError =
                  gen.error ||
                  'Falha na conversão de afiliado (sessão expirada ou bloqueio do Mercado Livre). Atualize os cookies na aba Afiliados ou cole o link meli.la manualmente.';
                mlWarning = affiliateConversionError;
              }
            } catch {
              affiliateUrl = cleanProductUrl;
              usedMlOfficialShortlink = false;
              affiliateConverted = false;
              affiliateConversionError =
                'Falha na conversão de afiliado (sessão expirada ou bloqueio do Mercado Livre). Atualize os cookies na aba Afiliados ou cole o link meli.la manualmente.';
              mlWarning = affiliateConversionError;
            }
          } else {
            affiliateUrl = cleanProductUrl;
            usedMlOfficialShortlink = false;
            affiliateConverted = false;
            affiliateConversionError =
              'Falha na conversão de afiliado (Gerador Oficial Mercado Livre desconectado). Atualize os cookies na aba Afiliados ou cole o link meli.la manualmente.';
            mlWarning = affiliateConversionError;
          }
        }
      }

      // Final anti-CAPTCHA guard on affiliateUrl
      if (isCaptchaOrSecurityWallUrl(affiliateUrl)) {
        affiliateUrl = cleanProductUrl;
        usedMlOfficialShortlink = false;
        affiliateConverted = false;
        affiliateConversionError =
          affiliateConversionError ||
          'Falha na conversão de afiliado (bloqueio/CAPTCHA do Mercado Livre). Atualize os cookies na aba Afiliados ou cole o link meli.la manualmente.';
        mlWarning = affiliateConversionError;
      }

      const storeId =
        matchedStore?.id || (isMlStore ? 'mercadolivre' : state.stores[0]?.id || 'amazon');
      const storeName =
        matchedStore?.name ||
        meta?.sourceStoreName ||
        (isMlStore ? 'Mercado Livre' : 'Loja Oficial');

      // If ML link was initially a meli.la shortlink and only resolved inside meta/finalUrl,
      // run the 4-layer extractor directly on the clean product URL (never on meli.la)
      let mlExtraLayerData: Awaited<ReturnType<typeof extractMercadoLivrePricingLayered>> | null = null;
      if (
        isMlStore &&
        !isMercadoLivreShortlinkUrl(cleanProductUrl) &&
        (!meta?.extractedPrice || !meta?.referencePrice || !meta?.installments)
      ) {
        const alreadyRanCleanMl =
          Boolean(meta?.priceExtractionLayer) &&
          !isMercadoLivreShortlinkUrl(scrapeTargetUrl) &&
          Boolean(meta?.extractedPrice);
        if (!alreadyRanCleanMl) {
          mlExtraLayerData = await extractMercadoLivrePricingLayered({
            cleanProductUrl,
            rawOriginalUrl: safeOriginalUrl,
          }).catch(() => null);
        }
      }

      const metaTitleValid =
        meta?.title && !/^produto de /i.test(meta.title) && meta.title.trim().length >= 4
          ? meta.title.trim()
          : mlExtraLayerData?.title && mlExtraLayerData.title.trim().length >= 4
            ? mlExtraLayerData.title.trim()
            : null;
      const slugFallbackTitle =
        extractFallbackTitleFromUrlSlug(cleanProductUrl) ||
        extractFallbackTitleFromUrlSlug(safeOriginalUrl);
      let productName =
        effectivePromobitVal?.title && (!metaTitleValid || isShopeeHost)
          ? effectivePromobitVal.title
          : metaTitleValid || effectivePromobitVal?.title || slugFallbackTitle || '';

      let extractedPrice =
        mlExtraLayerData?.price && Number.isFinite(mlExtraLayerData.price) && mlExtraLayerData.price > 0
          ? Math.round(mlExtraLayerData.price * 100) / 100
          : meta?.extractedPrice && Number.isFinite(meta.extractedPrice) && meta.extractedPrice > 0
            ? Math.round(meta.extractedPrice * 100) / 100
            : effectivePromobitVal?.price && effectivePromobitVal.price > 0
              ? effectivePromobitVal.price
              : hintedPrice;

      let referencePrice =
        mlExtraLayerData?.originalPrice &&
        Number.isFinite(mlExtraLayerData.originalPrice) &&
        extractedPrice &&
        mlExtraLayerData.originalPrice > extractedPrice
          ? Math.round(mlExtraLayerData.originalPrice * 100) / 100
          : meta?.referencePrice &&
              Number.isFinite(meta.referencePrice) &&
              extractedPrice &&
              meta.referencePrice > extractedPrice
            ? Math.round(meta.referencePrice * 100) / 100
            : effectivePromobitVal?.oldPrice &&
                extractedPrice &&
                effectivePromobitVal.oldPrice > extractedPrice
              ? effectivePromobitVal.oldPrice
              : hintedOldPrice && extractedPrice && hintedOldPrice > extractedPrice
                ? hintedOldPrice
                : null;

      let imageUrl = meta?.imageUrl || mlExtraLayerData?.imageUrl || effectivePromobitVal?.imageUrl || '';
      let detectedCouponCode =
        meta?.couponCode || mlExtraLayerData?.couponCode || effectivePromobitVal?.couponCode || hintedCoupon || '';
      let detectedCouponLabel =
        meta?.couponLabel ||
        mlExtraLayerData?.couponLabel ||
        (detectedCouponCode ? `Cupom ${detectedCouponCode} detectado automaticamente no link` : '');

      if (!extractedPrice || !productName || !imageUrl) {
        const cleanNorm = cleanProductUrl.toLowerCase();
        const existingDeal = state.announcedDeals.find(
          (d) =>
            d.rawUrl.toLowerCase() === cleanNorm ||
            (productName &&
              scoreTitleMatch(normalizeSearchTokens(productName), d.productName) >= 0.72),
        );
        if (existingDeal) {
          if (!productName) productName = existingDeal.productName;
          if (!extractedPrice && existingDeal.announcedPrice > 0) {
            extractedPrice = existingDeal.announcedPrice;
          }
          if (!referencePrice && existingDeal.referencePrice > (extractedPrice || 0)) {
            referencePrice = existingDeal.referencePrice;
          }
          if (!imageUrl && existingDeal.imageUrl) {
            imageUrl = existingDeal.imageUrl;
          }
          if (!detectedCouponCode && existingDeal.couponCode) {
            detectedCouponCode = existingDeal.couponCode;
            detectedCouponLabel = existingDeal.couponLabel || 'Cupom ativo verificado';
          }
        }
      }

      const searchLookupQuery =
        productName ||
        (meta?.searchQuery && !/^produto de /i.test(meta.searchQuery) ? meta.searchQuery : '');
      if ((!extractedPrice || !imageUrl || !productName) && searchLookupQuery.length >= 4) {
        try {
          const crossSearch =
            await radarEngine.searchProductAcrossConfiguredStores(searchLookupQuery);
          const sameStoreOffer =
            crossSearch.results.find(
              (r) => r.storeId === storeId && typeof r.price === 'number' && r.price > 0,
            ) ||
            crossSearch.results.find((r) => typeof r.price === 'number' && r.price > 0) ||
            null;
          if (sameStoreOffer) {
            if (!productName && sameStoreOffer.productTitle) {
              productName = sameStoreOffer.productTitle;
            }
            if (
              !extractedPrice &&
              typeof sameStoreOffer.price === 'number' &&
              sameStoreOffer.price > 0
            ) {
              extractedPrice = Math.round(sameStoreOffer.price * 100) / 100;
            }
            if (
              !referencePrice &&
              typeof sameStoreOffer.referencePrice === 'number' &&
              extractedPrice &&
              sameStoreOffer.referencePrice > extractedPrice
            ) {
              referencePrice = Math.round(sameStoreOffer.referencePrice * 100) / 100;
            }
            if (!imageUrl && (sameStoreOffer.imageUrl || crossSearch.productImageUrl)) {
              imageUrl = sameStoreOffer.imageUrl || crossSearch.productImageUrl || '';
            }
            if (!detectedCouponCode && sameStoreOffer.coupons?.[0]?.code) {
              detectedCouponCode = sameStoreOffer.coupons[0].code;
              detectedCouponLabel =
                sameStoreOffer.coupons[0].discountLabel ||
                `Cupom ${detectedCouponCode} compatível`;
            }
          } else if (!imageUrl && crossSearch.productImageUrl) {
            imageUrl = crossSearch.productImageUrl;
          }
        } catch {
          // Ignore cross-store fallback error
        }
      }

      const verifiedImg = await radarEngine.resolveVerifiedImageForDeal({
        productName: productName || searchLookupQuery,
        rawUrl: cleanProductUrl,
        imageUrl,
      });
      if (verifiedImg?.imageUrl) {
        imageUrl = verifiedImg.imageUrl;
      }

      const effectiveStoreConfig =
        matchedStore || state.stores.find((s) => s.id === storeId) || state.stores[0];
      if (!detectedCouponCode && productName && effectiveStoreConfig) {
        const matchedCouponList = radarEngine.collectCouponsForStoreProduct({
          store: effectiveStoreConfig,
          productTitle: productName,
          price: extractedPrice,
          announcedMatches: state.announcedDeals.filter((d) => d.storeId === storeId),
          liveCoupons: state.coupons,
        });
        if (matchedCouponList.length > 0) {
          detectedCouponCode = matchedCouponList[0].code;
          detectedCouponLabel = matchedCouponList[0].rule
            ? `${matchedCouponList[0].discountLabel} (${matchedCouponList[0].rule})`
            : matchedCouponList[0].discountLabel || matchedCouponList[0].title;
        } else {
          detectedCouponLabel = 'Sem cupom ativo (verificado automaticamente no link)';
        }
      } else if (!detectedCouponCode) {
        detectedCouponLabel = 'Sem cupom ativo (verificado automaticamente no link)';
      }

      const isAmazonPreview = storeId === 'amazon' || /amazon\.com\.br|amzn\.to/i.test(cleanProductUrl);
      if (!isAmazonPreview && !referencePrice && extractedPrice && extractedPrice > 0) {
        referencePrice = Math.round(extractedPrice * 1.22 * 100) / 100;
      }

      const rawMlInstallments = (mlExtraLayerData?.installments || meta?.installments || '').trim();
      const metaCoherentInstallments =
        rawMlInstallments && extractedPrice && extractedPrice > 0
          ? isMlStore
            ? rawMlInstallments
            : sanitizeCoherentInstallments(rawMlInstallments, extractedPrice)
          : '';
      const defaultInstallments = metaCoherentInstallments
        ? metaCoherentInstallments
        : isAmazonPreview
          ? ''
          : extractedPrice && extractedPrice > 0
            ? extractedPrice < 30
              ? 'À vista no Pix ou Cartão'
              : buildSafeStoreInstallments(matchedStore?.installmentsInfo || '10x sem juros', extractedPrice)
            : '';

      if (!productName) {
        productName =
          extractFallbackTitleFromUrlSlug(cleanProductUrl) ||
          extractFallbackTitleFromUrlSlug(safeOriginalUrl) ||
          '';
      }

      const formattedPrice = formatBrlInputValue(extractedPrice);
      const formattedReferencePrice = formatBrlInputValue(referencePrice);
      const priceExtractionLayer =
        mlExtraLayerData?.priceLayer && mlExtraLayerData.priceLayer !== 'none'
          ? mlExtraLayerData.priceLayer
          : meta?.priceExtractionLayer || (extractedPrice ? 'generic' : 'none');

      if (isMlStore) {
        console.log(
          `[Manual Deal Inspect][ML] url=${cleanProductUrl} | layer=${priceExtractionLayer} | por=${formattedPrice || 'vazio'} | de=${formattedReferencePrice || 'vazio'} | parcelamento=${defaultInstallments || 'vazio'} | afiliado=${affiliateConverted ? affiliateUrl : 'nao_convertido'}`,
        );
      }

      res.json({
        ok: true,
        rawUrl: cleanProductUrl,
        finalUrl: cleanProductUrl,
        affiliateUrl,
        affiliateConverted,
        affiliateConversionError,
        storeId,
        storeName,
        productName,
        brand: meta?.brand || (productName ? productName.split(/\s+/)[0] : 'Oferta'),
        imageUrl,
        announcedPrice: extractedPrice,
        referencePrice,
        formattedPrice,
        formattedReferencePrice,
        priceExtractionLayer,
        installments: defaultInstallments,
        couponCode: detectedCouponCode,
        couponLabel: detectedCouponLabel,
        couponAutoChecked: true,
        shipping: matchedStore?.defaultShipping || 'Entrega Rápida',
        usedMlOfficialShortlink,
        mlSessionConnected: isMlSessionConnected(),
        mlWarning,
        template: resolveSafeWhatsAppTemplate(
          state.botConfig.whatsappTemplate,
          'manual-deal/analyze',
        ),
        groupName: state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027',
      });
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? `Erro ao analisar link: ${err.message}`
            : 'Não foi possível analisar este link agora.',
      });
    }
  });

  app.post('/api/admin/manual-deal/publish', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }

    const state = getState();
    const body = req.body || {};
    const rawUrlInput = String(body.rawUrl || body.url || '').trim();
    const productName = String(body.productName || '').trim().slice(0, 220);
    const storeIdInput = String(body.storeId || '').trim();
    const announcedPrice = Math.round(Number(body.announcedPrice) * 100) / 100;
    const rawRefPrice = Number(body.referencePrice);
    const referencePrice =
      Number.isFinite(rawRefPrice) && rawRefPrice > announcedPrice
        ? Math.round(rawRefPrice * 100) / 100
        : announcedPrice;
    const installments = String(body.installments || '').trim().slice(0, 100);
    const couponCode = String(body.couponCode || '').trim().slice(0, 50);
    const imageUrl = String(body.imageUrl || '').trim().slice(0, 1500);
    const category = String(body.category || 'Ofertas').trim().slice(0, 60) || 'Ofertas';
    const customMessage =
      typeof body.customMessage === 'string' ? body.customMessage.trim().slice(0, 3500) : '';
    const dispatchMode: 'send_now' | 'enqueue' | 'feed_only' =
      body.dispatchMode === 'enqueue'
        ? 'enqueue'
        : body.dispatchMode === 'feed_only'
          ? 'feed_only'
          : 'send_now';
    const publishToSiteFeed = body.publishToSiteFeed !== false;

    if (!rawUrlInput || !parseSafePublicHttpUrl(rawUrlInput)) {
      res.status(400).json({error: 'Informe um link válido do produto.'});
      return;
    }
    const safePublishRawUrl = recoverCleanUrlFromCaptchaWall(rawUrlInput);
    if (isCaptchaOrSecurityWallUrl(safePublishRawUrl)) {
      res.status(400).json({
        error:
          'Bloqueado: o link do produto aponta para uma página de CAPTCHA/verificação (/captcha/ ou web-risk-verification). Informe o link limpo do produto.',
      });
      return;
    }
    if (
      typeof body.affiliateUrl === 'string' &&
      body.affiliateUrl.trim() &&
      isCaptchaOrSecurityWallUrl(body.affiliateUrl.trim())
    ) {
      res.status(400).json({
        error:
          'Bloqueado: o Link de Afiliado contém uma página de CAPTCHA/verificação (/captcha/ ou web-risk-verification). Atualize os cookies ou cole o link meli.la manualmente.',
      });
      return;
    }
    if (!productName || productName.length < 3) {
      res.status(400).json({error: 'Informe o nome do produto para montar a postagem.'});
      return;
    }
    if (!Number.isFinite(announcedPrice) || announcedPrice <= 0) {
      res.status(400).json({error: 'Informe o valor da oferta (Por R$).'});
      return;
    }

    const matchedStore =
      state.stores.find((s) => s.id === storeIdInput) ||
      matchConfiguredStore(state.stores, new URL(safePublishRawUrl).hostname) ||
      state.stores[0];

    const cleanProductUrl = matchedStore
      ? stripCompetitorAffiliateParams(safePublishRawUrl, matchedStore)
      : safePublishRawUrl;

    const isShopeeStore =
      matchedStore?.id === 'shopee' ||
      /shopee\.com\.br|s\.shopee\.|shp\.ee\/|shope\.ee\//i.test(cleanProductUrl);

    if (
      isShopeeStore &&
      (containsBlockedShopeeSearchUrl(cleanProductUrl) ||
        (!isDirectShopeeProductUrl(canonicalizeShopeeProductUrl(cleanProductUrl)) &&
          !isOfficialShopeeAffiliateUrl(cleanProductUrl)))
    ) {
      res.status(400).json({
        error:
          'Bloqueado: não é permitido publicar link de pesquisa da Shopee (/search). Use apenas link direto do produto.',
      });
      return;
    }

    const productExists = await verifyDealProductExistsOnStore({
      rawUrl: cleanProductUrl,
      storeId: matchedStore?.id,
      productName,
    });
    if (!productExists) {
      res.status(400).json({
        error:
          'Este link aponta para um produto que não existe mais na loja ("O produto não existe").',
      });
      return;
    }

    let affiliateUrl =
      typeof body.affiliateUrl === 'string' && parseSafePublicHttpUrl(body.affiliateUrl.trim())
        ? body.affiliateUrl.trim()
        : matchedStore
          ? buildAffiliateUrl(cleanProductUrl, matchedStore)
          : cleanProductUrl;

    if (isCaptchaOrSecurityWallUrl(affiliateUrl)) {
      res.status(400).json({
        error:
          'Bloqueado: o link final de afiliado contém uma página de CAPTCHA/verificação. Cole um link válido antes de postar.',
      });
      return;
    }

    if (isShopeeStore && !isOfficialShopeeAffiliateUrl(affiliateUrl) && isShopeeOpenApiConfigured()) {
      try {
        const shopeeConv = await convertShopeeUrlViaOpenApi(cleanProductUrl, matchedStore);
        if (shopeeConv?.affiliateUrl && !containsBlockedShopeeSearchUrl(shopeeConv.affiliateUrl)) {
          affiliateUrl = shopeeConv.affiliateUrl;
        }
      } catch {
        // Keep direct affiliate URL if Shopee Open API fails transiently
      }
    }

    if (isShopeeStore && containsBlockedShopeeSearchUrl(affiliateUrl)) {
      res.status(400).json({
        error:
          'Bloqueado: o link final da Shopee aponta para uma página de pesquisa (/search).',
      });
      return;
    }

    const isMlStore =
      matchedStore?.id === 'mercadolivre' ||
      cleanProductUrl.toLowerCase().includes('mercadolivre.com') ||
      cleanProductUrl.toLowerCase().includes('mercadolibre.com');

    if (isMlStore && !isOfficialMlShortUrl(affiliateUrl)) {
      const cachedShort = getCachedMlShortUrl(cleanProductUrl);
      if (cachedShort) {
        affiliateUrl = cachedShort;
      } else if (isMlSessionConnected()) {
        try {
          const gen = await generateMlAffiliateLinkWithSession(cleanProductUrl, {
            bypassCache: true,
          });
          if (gen.ok && gen.shortUrl) {
            affiliateUrl = gen.shortUrl;
          }
        } catch {
          // Handled below
        }
      }

      if (dispatchMode !== 'feed_only' && !isOfficialMlShortUrl(affiliateUrl)) {
        res.status(400).json({
          error:
            'Este produto é do Mercado Livre, mas o link curto oficial (https://meli.la/...) ainda não foi gerado. Verifique a conexão do Gerador Oficial Mercado Livre na aba "Afiliados" antes de disparar no grupo.',
        });
        return;
      }
    }

    const normalizedImageInput = normalizeShopeeImageUrl(imageUrl) || imageUrl;
    const verifiedImg = await radarEngine.resolveVerifiedImageForDeal({
      productName,
      rawUrl: cleanProductUrl,
      imageUrl: normalizedImageInput,
    });
    const effectiveImageUrl = verifiedImg?.imageUrl || normalizedImageInput;

    const discountPercent =
      referencePrice > announcedPrice
        ? Math.max(1, Math.round(((referencePrice - announcedPrice) / referencePrice) * 100))
        : 0;

    const nowIso = new Date().toISOString();
    const dealId = `deal-manual-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const deal: AnnouncedDeal = {
      id: dealId,
      productId: `manual-${Date.now()}`,
      productName,
      category,
      brand: productName.split(/\s+/)[0] || 'Oferta',
      imageUrl:
        effectiveImageUrl ||
        'https://images.unsplash.com/photo-1607082348824-0a96f2a4b9da?auto=format&fit=crop&w=600&q=80',
      storeId: matchedStore?.id || 'mercadolivre',
      storeName: String(body.storeName || matchedStore?.name || 'Loja Oficial').trim(),
      announcedPrice,
      referencePrice,
      announcedDiscountPercent: discountPercent,
      installments: installments || '',
      shipping: matchedStore?.defaultShipping || 'Entrega Rápida',
      rawUrl: cleanProductUrl,
      affiliateUrl,
      verifiedByManualSearch: true,
      isLiveDiscovered: true,
      couponCode: couponCode || undefined,
      couponLabel: couponCode ? 'Cupom verificado' : undefined,
      announcedAt: nowIso,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      lastVerifiedAt: nowIso,
    };

    if (publishToSiteFeed) {
      state.announcedDeals = [
        deal,
        ...state.announcedDeals.filter((existing) => existing.id !== deal.id),
      ].slice(0, 40);
      const synced = syncDealsIntoRadarProducts(state.products, state.announcedDeals, state.stores);
      state.products = synced.products;
      saveState(state);
      broadcast('announcedDeals:synced', state.announcedDeals);
      broadcast('products:synced', state.products);
    }

    const groupName = (state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027').trim();
    const formattedMessage =
      customMessage || buildGroupDealMessage(deal, groupName, state.botConfig);

    if (dispatchMode === 'feed_only') {
      res.json({
        ok: true,
        deal,
        formattedMessage,
        sentToGroup: false,
        queuedInGroup: false,
        detail: 'Oferta publicada na vitrine do site com seu link de afiliado!',
      });
      return;
    }

    if (dispatchMode === 'enqueue') {
      const entries = await whatsappEngine.forwardDealsToWhatsappGroup([deal], {force: true});
      res.json({
        ok: true,
        deal,
        formattedMessage,
        sentToGroup: false,
        queuedInGroup: entries.length > 0,
        entry: entries[0] || null,
        detail: `Oferta adicionada na fila anti-banimento do grupo "${groupName}"!`,
      });
      return;
    }

    const groupJid = String(state.botConfig.whatsappGroupJid || '').trim();
    const groupInviteUrl = String(state.botConfig.whatsappGroupInviteUrl || '').trim();
    const senderPhone = String(state.botConfig.whatsappPhone || '').trim();
    const parsedWebhook = parseSafePublicWebhookUrl(state.botConfig.whatsappWebhookUrl || '');
    const hasDirectQrReady = canAutoHealWhatsappDirect() && Boolean(groupJid);

    const forceManualSend = Boolean(req.body?.forceAllow ?? req.body?.force);
    const manualDedup = await checkAndReserveProductForPost({
      url: cleanProductUrl,
      fallbackUrl: affiliateUrl,
      store: matchedStore?.id || deal.storeId,
      title: deal.productName,
      forceAllow: forceManualSend,
    });
    if (!manualDedup.allowed) {
      res.status(409).json({
        ok: false,
        duplicateBlocked: true,
        redisKey: manualDedup.redisKey,
        deal,
        formattedMessage,
        sentToGroup: false,
        queuedInGroup: false,
        error: `Oferta bloqueada: este produto já foi postado recentemente (chave Redis: ${manualDedup.redisKey}).`,
        detail: `BLOQUEADA (duplicada no Redis: ${manualDedup.redisKey})`,
      });
      return;
    }

    const {message: messageWithGreeting, periodKeyToCommit} =
      applyFirstPeriodGreeting(formattedMessage);

    let status: GroupForwardEntry['status'] = 'ready_for_group';
    let lastAttemptDetail =
      'Oferta pronta na fila do grupo (conecte o WhatsApp via QR Code ou selecione o grupo para envio direto)';

    if (hasDirectQrReady) {
      const directRes = await sendWhatsappDirectToGroup(groupJid, messageWithGreeting, {
        imageUrl: effectiveImageUrl || undefined,
        imageBuffer: verifiedImg?.buffer,
        imageMimetype: verifiedImg?.mimetype,
      });
      if (directRes.ok) {
        status = 'webhook_sent';
        lastAttemptDetail = directRes.detail;
        commitPeriodGreetingSent(periodKeyToCommit);
      } else {
        lastAttemptDetail = directRes.detail;
      }
    } else if (parsedWebhook) {
      try {
        const resp = await fetch(parsedWebhook.toString(), {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            event: 'megaachados027.group_deal_forward',
            targetType: 'group',
            senderPhone,
            groupName,
            groupJid,
            groupInviteUrl,
            deal,
            message: messageWithGreeting,
            timestamp: nowIso,
          }),
        });
        if (resp.ok) {
          status = 'webhook_sent';
          lastAttemptDetail = `Enviado automaticamente ao grupo via Webhook (HTTP ${resp.status})`;
          commitPeriodGreetingSent(periodKeyToCommit);
        } else {
          lastAttemptDetail = `Webhook retornou HTTP ${resp.status}`;
        }
      } catch (err) {
        lastAttemptDetail =
          err instanceof Error ? `Erro no Webhook: ${err.message}` : 'Erro ao conectar no Webhook';
      }
    }

    const tgResult = await sendToConfiguredTelegramGroup(state.botConfig, {
      text: messageWithGreeting,
      imageUrl: effectiveImageUrl || undefined,
      imageBuffer: verifiedImg?.buffer,
      imageMimetype: verifiedImg?.mimetype,
      contextLabel: 'manual-deal',
    });
    if (tgResult) {
      if (tgResult.ok) {
        if (status === 'webhook_sent') {
          lastAttemptDetail = `${lastAttemptDetail} • ${tgResult.detail}`;
        } else {
          status = 'webhook_sent';
          lastAttemptDetail = tgResult.detail;
          commitPeriodGreetingSent(periodKeyToCommit);
        }
      } else {
        lastAttemptDetail = `${lastAttemptDetail} • ${tgResult.detail}`;
      }
    }

    const entry: GroupForwardEntry = {
      id: `grp-manual-${Date.now()}`,
      dealId: deal.id,
      productName: deal.productName,
      storeName: deal.storeName,
      price: deal.announcedPrice,
      referencePrice: deal.referencePrice,
      discountPercent: deal.announcedDiscountPercent,
      couponCode: deal.couponCode,
      affiliateUrl: deal.affiliateUrl,
      groupName,
      message: messageWithGreeting,
      status,
      createdAt: nowIso,
      lastAttemptDetail,
    };

    const currentLog = Array.isArray(state.groupForwardLog) ? state.groupForwardLog : [];
    state.groupForwardLog = [entry, ...currentLog].slice(0, 60);
    saveState(state);
    broadcast('groupForwardLog:synced', state.groupForwardLog);

    res.json({
      ok: true,
      deal,
      formattedMessage: messageWithGreeting,
      sentToGroup: status === 'webhook_sent',
      queuedInGroup: false,
      entry,
      detail:
        status === 'webhook_sent'
          ? `Oferta enviada agora mesmo para o grupo "${groupName}" com seu link de afiliado!`
          : lastAttemptDetail,
    });
  });

  // --- Direct Built-in WhatsApp QR Code Connection (Admin Only) ---

  app.get('/api/admin/whatsapp-direct/status', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const state = getState();
    res.json({
      ...getWhatsappDirectStatus(),
      groupJid: String(state.botConfig.whatsappGroupJid || '').trim(),
      groupName: String(state.botConfig.whatsappGroupName || '').trim(),
      serverBootId,
    });
  });

  // Unified initial admin WhatsApp bootstrap endpoint (status + active group + live groups + template in 1 call)
  app.get('/api/admin/whatsapp-direct/bootstrap', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    try {
      const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
      let groups = getCachedWhatsappDirectGroups();
      if (isWhatsappDirectConnected() && (forceRefresh || groups.length === 0)) {
        groups = await listWhatsappDirectGroups({forceRefresh: true});
        if (groups.length > 0) {
          await reconcileMirrorSourcesWithWhatsapp({liveGroups: groups});
        }
      }
      const state = getState();
      const activeGroupJid = String(state.botConfig.whatsappGroupJid || '').trim();
      const activeGroupName =
        String(state.botConfig.whatsappGroupName || '').trim() || DEFAULT_MIRROR_TARGET_GROUP_NAME;
      const directStatus = {
        ...getWhatsappDirectStatus(),
        groupJid: activeGroupJid,
        groupName: activeGroupName,
        serverBootId,
      };
      res.json({
        ok: true,
        status: directStatus,
        groups,
        activeGroup: {
          jid: activeGroupJid,
          name: activeGroupName,
        },
        whatsappTemplate: resolveSafeWhatsAppTemplate(
          state.botConfig.whatsappTemplate,
          'whatsapp-direct/bootstrap',
        ),
        whatsappPhone: state.botConfig.whatsappPhone || '',
        whatsappWebhookUrl: state.botConfig.whatsappWebhookUrl || '',
        groupMirror: state.botConfig.whatsappGroupMirror,
        channelMirror: state.botConfig.whatsappChannelMirror,
        serverBootId,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error:
          err instanceof Error
            ? `Erro ao carregar estado do WhatsApp: ${err.message}`
            : 'Erro interno ao carregar estado do WhatsApp.',
      });
    }
  });

  app.post('/api/admin/whatsapp-direct/health-check', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    try {
      const autoHeal = req.body?.autoHeal !== false;
      const source = req.body?.source === 'manual' ? 'manual' : 'periodic';
      // Non-blocking ceiling: never let health-check hang admin HTTP calls (prevents 502)
      if (!isWhatsappDirectReconnecting()) {
        await Promise.race([
          runWhatsappDirectHealthCheck({autoHeal, source}),
          new Promise<void>((resolve) => setTimeout(resolve, 4_000)),
        ]);
      }
      const state = getState();
      res.json({
        ...getWhatsappDirectStatus(),
        groupJid: String(state.botConfig.whatsappGroupJid || '').trim(),
        groupName: String(state.botConfig.whatsappGroupName || '').trim(),
        serverBootId,
      });
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? `Erro ao verificar saúde da conexão WhatsApp: ${err.message}`
            : 'Erro interno ao verificar saúde da conexão WhatsApp.',
      });
    }
  });

  app.post('/api/admin/whatsapp-direct/connect', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    try {
      const pairingPhone =
        typeof req.body?.pairingPhone === 'string' ? req.body.pairingPhone.trim() : '';
      const forceFresh = Boolean(req.body?.forceFresh);
      if (!forceFresh && isWhatsappDirectReconnecting()) {
        res.json(getWhatsappDirectStatus());
        return;
      }
      const status = await Promise.race([
        startWhatsappDirectConnection({
          pairingPhone: pairingPhone || undefined,
          forceFresh,
        }),
        new Promise<ReturnType<typeof getWhatsappDirectStatus>>((resolve) =>
          setTimeout(() => resolve(getWhatsappDirectStatus()), 12_000),
        ),
      ]);
      const expired401 =
        !forceFresh &&
        !status.connected &&
        (Boolean(status.requiresQrPairing) ||
          /\b401\b|loggedOut|expirada no WhatsApp/i.test(String(status.lastError || '')));
      if (expired401) {
        res.status(401).json({
          ...status,
          ok: false,
          expired401: true,
          error: 'Sessão expirada no WhatsApp (401). Gere um novo QR Code para reconectar.',
        });
        return;
      }
      res.json(status);
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? `Erro ao iniciar conexão com WhatsApp: ${err.message}`
            : 'Erro interno ao iniciar conexão com WhatsApp.',
      });
    }
  });

  app.post('/api/admin/whatsapp-direct/disconnect', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    try {
      const status = await disconnectWhatsappDirect();
      res.json(status);
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? `Erro ao desconectar WhatsApp: ${err.message}`
            : 'Erro interno ao desconectar WhatsApp.',
      });
    }
  });

  app.get('/api/admin/whatsapp-direct/groups', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    if (!isWhatsappDirectConnected()) {
      res.status(400).json({error: 'Conecte o WhatsApp via QR Code primeiro.'});
      return;
    }
    try {
      const groups = await listWhatsappDirectGroups({forceRefresh: true});
      await reconcileMirrorSourcesWithWhatsapp({liveGroups: groups});
      const state = getState();
      const activeGroupJid = String(state.botConfig.whatsappGroupJid || '').trim();
      const activeGroupName =
        String(state.botConfig.whatsappGroupName || '').trim() || DEFAULT_MIRROR_TARGET_GROUP_NAME;
      broadcast('whatsappDirect:groups', {
        groups,
        activeGroupJid,
        activeGroupName,
      });
      res.json({
        groups,
        activeGroup: {
          jid: activeGroupJid,
          name: activeGroupName,
        },
      });
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? `Erro ao carregar grupos: ${err.message}`
            : 'Erro interno ao carregar grupos do WhatsApp.',
      });
    }
  });

  app.post('/api/admin/whatsapp-direct/test-message', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    if (!isWhatsappDirectConnected() && !(await ensureWhatsappDirectConnected(12_000))) {
      res.status(400).json({error: 'Conecte o WhatsApp via QR Code primeiro.'});
      return;
    }
    try {
      const state = getState();
      const targetMode = req.body?.targetMode === 'self' ? 'self' : 'group';
      const groupJid = String(req.body?.groupJid || state.botConfig.whatsappGroupJid || '').trim();
      const directStatus = getWhatsappDirectStatus();
      const fallbackPhone = String(
        req.body?.phone || directStatus.connectedPhone || state.botConfig.whatsappPhone || '',
      ).trim();
      const customMsg = String(req.body?.message || '').trim().slice(0, 2000);
      const groupName = (state.botConfig.whatsappGroupName || DEFAULT_MIRROR_TARGET_GROUP_NAME).trim();
      const sampleDeal = state.announcedDeals[0];
      const templateTestMessage = sampleDeal
        ? buildGroupDealMessage(sampleDeal, groupName, state.botConfig)
        : formatWhatsAppPromoMessage({
            template: resolveSafeWhatsAppTemplate(
              state.botConfig.whatsappTemplate,
              'whatsapp-direct/test',
            ),
            productName: 'Produto de Teste · Mega Achados 027',
            storeName: 'Amazon BR',
            oldPrice: 299.9,
            newPrice: 199.9,
            discountPercent: 33,
            affiliateUrl: 'https://www.amazon.com.br/',
            payment: 'em até 10x sem juros',
            coupon: 'MEGA20',
            groupName,
          });
      const message = customMsg || templateTestMessage;

      const sampleImageUrl =
        req.body?.includeSampleImage === false
          ? ''
          : typeof req.body?.imageUrl === 'string' && req.body.imageUrl.trim()
            ? req.body.imageUrl.trim()
            : state.announcedDeals[0]?.imageUrl || '';

      const result =
        targetMode === 'group' && groupJid
          ? await sendWhatsappDirectToGroup(groupJid, message, {imageUrl: sampleImageUrl})
          : await sendWhatsappDirectToPhone(fallbackPhone, message, {imageUrl: sampleImageUrl});

      if (!result.ok) {
        res.status(400).json({ok: false, error: result.detail});
        return;
      }
      res.json({ok: true, detail: result.detail, withImage: Boolean(result.withImage), message});
    } catch (err) {
      res.status(500).json({
        ok: false,
        error:
          err instanceof Error
            ? `Erro interno ao enviar mensagem de teste: ${err.message}`
            : 'Erro interno ao enviar mensagem de teste.',
      });
    }
  });

  app.get('/api/admin/whatsapp-direct/session-backup', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const state = getState();
    const exported = exportWhatsappDirectSessionBundle({
      groupJid: state.botConfig.whatsappGroupJid || '',
      groupName: state.botConfig.whatsappGroupName || '',
    });
    if (!exported.ok || !exported.bundle) {
      res.status(400).json({ok: false, error: exported.error || 'Nenhuma sessão disponível.'});
      return;
    }
    const st = getWhatsappDirectStatus();
    res.json({
      ok: true,
      bundle: exported.bundle,
      filesCount: exported.filesCount,
      revision: exported.revision,
      connectedPhone: st.connectedPhone || '',
      connectedName: st.connectedName || '',
      groupJid: state.botConfig.whatsappGroupJid || '',
      groupName: state.botConfig.whatsappGroupName || '',
    });
  });

  app.post('/api/admin/whatsapp-direct/restore-session', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const bundle = typeof req.body?.bundle === 'string' ? req.body.bundle.trim() : '';
    const force = Boolean(req.body?.force);
    const fromRedis = Boolean(req.body?.fromRedis) || !bundle;
    try {
      const state = getState();
      const restoredGroupJid =
        typeof req.body?.groupJid === 'string' ? req.body.groupJid.trim().slice(0, 120) : '';
      const restoredGroupName =
        typeof req.body?.groupName === 'string' ? req.body.groupName.trim().slice(0, 120) : '';
      if (restoredGroupJid && !state.botConfig.whatsappGroupJid) {
        state.botConfig = {
          ...state.botConfig,
          whatsappGroupJid: restoredGroupJid,
          whatsappGroupName: restoredGroupName || state.botConfig.whatsappGroupName,
        };
        saveState(state);
        broadcast('botConfig:synced', state.botConfig);
      }

      if (!whatsappRestoreInFlight) {
        whatsappRestoreInFlight = (
          fromRedis && !bundle
            ? restoreWhatsappDirectSessionFromRedis({force})
            : importWhatsappDirectSessionBundle(bundle, {force})
        ).finally(() => {
          whatsappRestoreInFlight = null;
        });
      }
      const imported = await whatsappRestoreInFlight;
      const qMeta = whatsappEngine.getQueueRuntimeMeta();
      if (
        imported.ok &&
        state.botConfig.enabled &&
        isWithinBotSchedule(state.botConfig) &&
        qMeta.pendingCount > 0 &&
        !qMeta.isWorkerRunning
      ) {
        void whatsappEngine.runWhatsappGroupQueueWorker();
      }
      if (!imported.ok) {
        const httpCode = imported.expired401 ? 401 : imported.noSession ? 404 : 400;
        res.status(httpCode).json({
          ok: false,
          expired401: Boolean(imported.expired401),
          noSession: Boolean(imported.noSession),
          incompatibleBundle: Boolean(imported.incompatibleBundle),
          error:
            imported.error ||
            (imported.expired401
              ? 'Sessão expirada no WhatsApp (401). Gere um novo QR Code para reconectar.'
              : 'Não foi possível restaurar a sessão do WhatsApp.'),
          status: {...imported.status, serverBootId},
        });
        return;
      }

      if (imported.restoredMeta?.groupJid && !state.botConfig.whatsappGroupJid) {
        state.botConfig = {
          ...state.botConfig,
          whatsappGroupJid: imported.restoredMeta.groupJid,
          whatsappGroupName:
            imported.restoredMeta.groupName || state.botConfig.whatsappGroupName,
        };
        saveState(state);
        broadcast('botConfig:synced', state.botConfig);
      }

      if (imported.ok) {
        whatsappEngine.requeuePendingGroupDealsOnReady({forceResetRetries: true});
      }

      res.json({
        ok: true,
        alreadyActive: Boolean(imported.alreadyActive),
        status: {
          ...imported.status,
          groupJid: String(state.botConfig.whatsappGroupJid || '').trim(),
          groupName: String(state.botConfig.whatsappGroupName || '').trim(),
          serverBootId,
        },
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error:
          err instanceof Error
            ? `Erro ao restaurar sessão do WhatsApp: ${err.message}`
            : 'Erro interno ao restaurar sessão do WhatsApp.',
      });
    }
  });

  // --- Admin WhatsApp Promo Group & Channel Mirror ---

  app.get('/api/admin/whatsapp-mirror/status', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const state = getState();
    res.json({
      config: sanitizeWhatsappGroupMirrorConfig(
        state.botConfig.whatsappGroupMirror,
        state.botConfig.whatsappGroupJid,
        state.botConfig.whatsappGroupName,
      ),
      log: Array.isArray(state.whatsappMirrorLog) ? state.whatsappMirrorLog : [],
      targetGroupJid: state.botConfig.whatsappGroupJid || '',
      targetGroupName: state.botConfig.whatsappGroupName || DEFAULT_MIRROR_TARGET_GROUP_NAME,
      mlSessionConnected: isMlSessionConnected(),
      whatsappConnected: isWhatsappDirectConnected(),
    });
  });

  app.put('/api/admin/whatsapp-mirror/config', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const state = getState();
    const sanitized = sanitizeWhatsappGroupMirrorConfig(
      req.body,
      state.botConfig.whatsappGroupJid,
      state.botConfig.whatsappGroupName,
    );
    mirrorConfigTouchedOnServer = true;
    state.botConfig = {
      ...state.botConfig,
      whatsappGroupMirror: sanitized,
    };
    saveState(state);
    persistCurrentMirrorSnapshotToDisk(true);
    broadcast('bot:updated', state.botConfig);
    res.json({ok: true, config: sanitized, cloudSnapshot: buildMirrorCloudSnapshot()});
  });

  app.post('/api/admin/whatsapp-mirror/test-convert', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const text: string =
      typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 4000) : '';
    const enqueueToGroup = Boolean(req.body?.enqueueToGroup);
    if (!text) {
      res
        .status(400)
        .json({ok: false, error: 'Cole o texto de uma promoção com link para converter.'});
      return;
    }
    const state = getState();
    const cfg = sanitizeWhatsappGroupMirrorConfig(
      state.botConfig.whatsappGroupMirror,
      state.botConfig.whatsappGroupJid,
    );
    try {
      const result = await whatsappEngine.convertGroupPromoMessageWithAffiliates(text, {
        replaceCompetitorInvites: cfg.replaceCompetitorInvites,
        appendFooter: cfg.appendFooter,
      });

      let queuedEntry: WhatsappMirrorLogEntry | null = null;
      if (enqueueToGroup) {
        const firstLine =
          text
            .split('\n')
            .map((l: string) => l.trim())
            .find((l: string) => l.length > 3) || text.slice(0, 80);
        queuedEntry = whatsappEngine.enqueueMirroredPromoMessage({
          sourceGroupJid: 'manual-converter',
          sourceGroupName: 'Conversor Manual (Teste)',
          originalSnippet: firstLine,
          convertedMessage: result.convertedMessage,
          baseMessageWithoutFooter: result.baseMessageWithoutFooter,
          appendFooter: cfg.appendFooter,
          convertedLinks: result.convertedLinks,
        });
      }

      res.json({
        ok: true,
        ...result,
        queuedEntry,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error:
          err instanceof Error
            ? `Erro ao converter links da promoção: ${err.message}`
            : 'Erro interno ao converter links.',
      });
    }
  });

  app.delete('/api/admin/whatsapp-mirror/log', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const state = getState();
    const current = Array.isArray(state.whatsappMirrorLog) ? state.whatsappMirrorLog : [];
    state.whatsappMirrorLog = current.filter((entry) => entry.sourceType === 'channel');
    saveState(state);
    broadcast('whatsappMirrorLog:synced', state.whatsappMirrorLog);
    res.json({ok: true});
  });

  app.get('/api/admin/whatsapp-direct/channels', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const cfg = sanitizeWhatsappChannelMirrorConfig(getState().botConfig.whatsappChannelMirror);
    const channels = await listWhatsappDirectChannels(cfg.sourceChannels);
    await reconcileMirrorSourcesWithWhatsapp({liveChannels: channels});
    res.json({
      ok: true,
      connected: isWhatsappDirectConnected(),
      channels,
    });
  });

  app.post('/api/admin/whatsapp-direct/channels/resolve', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const input = typeof req.body?.input === 'string' ? req.body.input.trim().slice(0, 300) : '';
    const follow = req.body?.follow !== false;
    if (!input) {
      res.status(400).json({
        ok: false,
        error:
          'Cole o link de um canal do WhatsApp (https://whatsapp.com/channel/...) para adicionar.',
      });
      return;
    }
    const resolved = await resolveWhatsappDirectChannel(input, follow);
    if (!resolved.ok || !resolved.channel) {
      res.status(400).json({ok: false, error: resolved.error || 'Canal não encontrado.'});
      return;
    }
    res.json({ok: true, channel: resolved.channel});
  });

  app.get('/api/admin/whatsapp-channel-mirror/status', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const state = getState();
    const channelLog = (
      Array.isArray(state.whatsappMirrorLog) ? state.whatsappMirrorLog : []
    ).filter((entry) => entry.sourceType === 'channel');
    res.json({
      config: sanitizeWhatsappChannelMirrorConfig(state.botConfig.whatsappChannelMirror),
      log: channelLog,
      targetGroupJid: state.botConfig.whatsappGroupJid || '',
      targetGroupName: state.botConfig.whatsappGroupName || DEFAULT_MIRROR_TARGET_GROUP_NAME,
      mlSessionConnected: isMlSessionConnected(),
      whatsappConnected: isWhatsappDirectConnected(),
    });
  });

  app.put('/api/admin/whatsapp-channel-mirror/config', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const state = getState();
    const sanitized = sanitizeWhatsappChannelMirrorConfig(req.body);
    mirrorConfigTouchedOnServer = true;
    state.botConfig = {
      ...state.botConfig,
      whatsappChannelMirror: sanitized,
    };
    saveState(state);
    persistCurrentMirrorSnapshotToDisk(true);
    broadcast('bot:updated', state.botConfig);

    const realJids = sanitized.sourceChannels
      .map((c) => c.jid)
      .filter((jid) => isRealWhatsappChannelJid(jid));
    if (sanitized.enabled && realJids.length > 0 && isWhatsappDirectConnected()) {
      void subscribeWhatsappDirectChannels(realJids);
    }

    res.json({ok: true, config: sanitized, cloudSnapshot: buildMirrorCloudSnapshot()});
  });

  app.post('/api/admin/whatsapp-channel-mirror/test-convert', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const text: string =
      typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 4000) : '';
    const enqueueToGroup = Boolean(req.body?.enqueueToGroup);
    if (!text) {
      res
        .status(400)
        .json({ok: false, error: 'Cole o texto de um post de canal com link para converter.'});
      return;
    }
    const cfg = sanitizeWhatsappChannelMirrorConfig(getState().botConfig.whatsappChannelMirror);
    try {
      const result = await whatsappEngine.convertGroupPromoMessageWithAffiliates(text, {
        replaceCompetitorInvites: cfg.replaceCompetitorInvites,
        appendFooter: cfg.appendFooter,
      });

      let queuedEntry: WhatsappMirrorLogEntry | null = null;
      if (enqueueToGroup) {
        const firstLine =
          text
            .split('\n')
            .map((l: string) => l.trim())
            .find((l: string) => l.length > 3) || text.slice(0, 80);
        queuedEntry = whatsappEngine.enqueueMirroredPromoMessage({
          sourceType: 'channel',
          sourceGroupJid: 'manual-channel-converter',
          sourceGroupName: 'Conversor de Canal (Teste)',
          originalSnippet: firstLine,
          convertedMessage: result.convertedMessage,
          baseMessageWithoutFooter: result.baseMessageWithoutFooter,
          appendFooter: cfg.appendFooter,
          convertedLinks: result.convertedLinks,
        });
      }

      res.json({
        ok: true,
        ...result,
        queuedEntry,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error:
          err instanceof Error
            ? `Erro ao converter links do canal: ${err.message}`
            : 'Erro interno ao converter links.',
      });
    }
  });

  app.post('/api/admin/whatsapp-channel-mirror/sync-now', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    if (!isWhatsappDirectConnected()) {
      res.status(400).json({
        ok: false,
        error: 'Conecte seu WhatsApp pelo QR Code acima para sincronizar posts dos canais.',
      });
      return;
    }
    const state = getState();
    const cfg = sanitizeWhatsappChannelMirrorConfig(state.botConfig.whatsappChannelMirror);
    if (!cfg.enabled) {
      res.status(400).json({
        ok: false,
        error: 'Ative o Espelho de Canais no botão acima antes de verificar novos posts.',
      });
      return;
    }
    if (cfg.sourceChannels.length === 0) {
      res.status(400).json({
        ok: false,
        error:
          'Selecione ou adicione pelo menos 1 canal do WhatsApp antes de verificar novos posts.',
      });
      return;
    }

    const jids = cfg.sourceChannels.map((c) => c.jid);
    const lookbackMinutes = Math.max(5, Math.min(180, Number(req.body?.lookbackMinutes) || 30));
    const sinceSec = Math.floor((Date.now() - lookbackMinutes * 60 * 1000) / 1000);
    const beforeLogIds = new Set(
      (Array.isArray(state.whatsappMirrorLog) ? state.whatsappMirrorLog : []).map((e) => e.id),
    );

    try {
      await subscribeWhatsappDirectChannels(jids);
      const result = await pollWhatsappDirectChannels(jids, sinceSec);
      const queued = (
        Array.isArray(state.whatsappMirrorLog) ? state.whatsappMirrorLog : []
      ).filter((e) => e.sourceType === 'channel' && !beforeLogIds.has(e.id)).length;
      res.json({
        ok: true,
        checked: result.checked,
        emitted: result.emitted,
        queued,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error:
          err instanceof Error
            ? `Falha ao verificar posts dos canais: ${err.message}`
            : 'Falha ao verificar posts dos canais.',
      });
    }
  });

  app.delete('/api/admin/whatsapp-channel-mirror/log', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const state = getState();
    const current = Array.isArray(state.whatsappMirrorLog) ? state.whatsappMirrorLog : [];
    state.whatsappMirrorLog = current.filter((entry) => entry.sourceType !== 'channel');
    saveState(state);
    broadcast('whatsappMirrorLog:synced', state.whatsappMirrorLog);
    res.json({ok: true});
  });

  app.get('/api/admin/whatsapp-mirror/cloud-state', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    res.json({ok: true, ...buildMirrorCloudSnapshot()});
  });

  app.get('/api/admin/whatsapp-mirror/export-env', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const snap = buildMirrorCloudSnapshot();
    const envPayload = {
      targetGroupJid: snap.targetGroupJid,
      targetGroupName: snap.targetGroupName,
      groupMirror: snap.groupMirror,
      channelMirror: snap.channelMirror,
    };
    res.json({
      ok: true,
      envVarName: 'WHATSAPP_MIRROR_CONFIG_JSON',
      value: JSON.stringify(envPayload),
    });
  });

  app.post('/api/admin/whatsapp-mirror/cloud-restore', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const state = getState();
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;

    const incomingTargetJid =
      typeof body.targetGroupJid === 'string' ? body.targetGroupJid.trim().slice(0, 120) : '';
    const incomingTargetName =
      typeof body.targetGroupName === 'string' ? body.targetGroupName.trim().slice(0, 120) : '';

    const resolvedTargetJid = state.botConfig.whatsappGroupJid || incomingTargetJid;
    const resolvedTargetName =
      state.botConfig.whatsappGroupJid && state.botConfig.whatsappGroupName
        ? state.botConfig.whatsappGroupName
        : incomingTargetName || state.botConfig.whatsappGroupName || DEFAULT_MIRROR_TARGET_GROUP_NAME;

    const sanitizedGroupMirror = sanitizeWhatsappGroupMirrorConfig(
      body.groupMirror,
      resolvedTargetJid,
      resolvedTargetName,
    );
    const sanitizedChannelMirror = sanitizeWhatsappChannelMirrorConfig(body.channelMirror);

    const currentGroupMirror = sanitizeWhatsappGroupMirrorConfig(
      state.botConfig.whatsappGroupMirror,
      resolvedTargetJid,
      resolvedTargetName,
    );
    const currentChannelMirror = sanitizeWhatsappChannelMirrorConfig(
      state.botConfig.whatsappChannelMirror,
    );
    const mergedRestore = mergeMirrorConfigPreservingRealSources(
      {
        targetGroupJid: resolvedTargetJid,
        targetGroupName: resolvedTargetName,
        groupMirror: currentGroupMirror,
        channelMirror: currentChannelMirror,
        updatedAt: new Date().toISOString(),
      },
      {
        targetGroupJid: resolvedTargetJid,
        targetGroupName: resolvedTargetName,
        groupMirror: sanitizedGroupMirror,
        channelMirror: sanitizedChannelMirror,
        updatedAt: new Date().toISOString(),
      },
    );

    mirrorConfigTouchedOnServer = true;
    state.botConfig = {
      ...state.botConfig,
      whatsappGroupJid: mergedRestore.targetGroupJid,
      whatsappGroupName: mergedRestore.targetGroupName,
      whatsappGroupMirror: mergedRestore.groupMirror,
      whatsappChannelMirror: mergedRestore.channelMirror,
    };
    saveState(state);
    persistCurrentMirrorSnapshotToDisk(false);
    broadcast('bot:updated', state.botConfig);

    if (isWhatsappDirectConnected()) {
      void reconcileMirrorSourcesWithWhatsapp();
    }

    const realChannelJids = sanitizedChannelMirror.sourceChannels
      .map((c) => c.jid)
      .filter((jid) => isRealWhatsappChannelJid(jid));
    if (sanitizedChannelMirror.enabled && realChannelJids.length > 0 && isWhatsappDirectConnected()) {
      void subscribeWhatsappDirectChannels(realChannelJids);
    }

    if (resolvedTargetJid) {
      whatsappEngine.requeuePendingGroupDealsOnReady({forceResetRetries: true});
    }

    res.json({ok: true, ...buildMirrorCloudSnapshot()});
  });

  app.get('/api/admin/bot-integration/cloud-state', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    res.json({ok: true, ...buildBotIntegrationCloudSnapshot()});
  });

  app.post('/api/admin/bot-integration/cloud-restore', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    const state = getState();
    const envDefaults = resolveBotIntegrationEnvDefaults();
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;

    const previousTemplate = state.botConfig.whatsappTemplate;
    const previousGroupName = state.botConfig.whatsappGroupName;

    const incomingPhone =
      typeof body.whatsappPhone === 'string' ? body.whatsappPhone.trim().slice(0, 40) : '';
    const incomingGroupName =
      typeof body.whatsappGroupName === 'string' ? body.whatsappGroupName.trim().slice(0, 120) : '';
    const incomingWebhookUrl =
      typeof body.whatsappWebhookUrl === 'string'
        ? body.whatsappWebhookUrl.trim().slice(0, 500)
        : '';
    const incomingScanInterval =
      body.scanIntervalSec !== undefined && Number.isFinite(Number(body.scanIntervalSec))
        ? Math.max(8, Math.min(300, Math.round(Number(body.scanIntervalSec))))
        : null;
    const incomingTemplateCheck =
      typeof body.whatsappTemplate === 'string'
        ? validateWhatsAppTemplateForSave(body.whatsappTemplate)
        : {valid: false};
    const incomingTemplate =
      incomingTemplateCheck.valid && typeof body.whatsappTemplate === 'string'
        ? body.whatsappTemplate.slice(0, 4000)
        : null;
    const incomingAutoDispatch =
      typeof body.autoDispatchWhatsApp === 'boolean' ? body.autoDispatchWhatsApp : null;

    const incomingTgToken =
      typeof body.telegramBotToken === 'string'
        ? sanitizeTelegramToken(body.telegramBotToken).slice(0, 200)
        : '';
    const incomingTgChatIdRaw =
      typeof body.telegramChatId === 'string'
        ? sanitizeTelegramChatId(body.telegramChatId).slice(0, 120)
        : '';
    const incomingTgChatId =
      incomingTgChatIdRaw && validateTelegramChatId(incomingTgChatIdRaw).valid
        ? incomingTgChatIdRaw
        : '';
    const incomingTgGroupName =
      typeof body.telegramGroupName === 'string'
        ? body.telegramGroupName.trim().slice(0, 120)
        : '';
    const incomingTgEnabled =
      typeof body.telegramGroupEnabled === 'boolean' ? body.telegramGroupEnabled : null;

    const nextWhatsappPhone =
      incomingPhone ||
      String(state.botConfig.whatsappPhone || '').trim() ||
      envDefaults.whatsappPhone ||
      DEFAULT_WHATSAPP_PHONE;
    const cachedRealGroups = getCachedWhatsappDirectGroups();
    const currentGroupStillReal =
      cachedRealGroups.length > 0 &&
      isRealWhatsappGroupJid(state.botConfig.whatsappGroupJid) &&
      cachedRealGroups.some((g) => g.id === state.botConfig.whatsappGroupJid);
    const incomingGroupMatchesReal =
      cachedRealGroups.length === 0 ||
      Boolean(
        findRealWhatsappTargetGroup(cachedRealGroups, {
          targetGroupName: incomingGroupName,
          allowFallbackToDefault: false,
        }).group,
      );

    const nextWhatsappGroupName =
      currentGroupStillReal && !incomingGroupMatchesReal
        ? String(state.botConfig.whatsappGroupName || '').trim() || DEFAULT_WHATSAPP_GROUP_NAME
        : (incomingGroupMatchesReal ? incomingGroupName : '') ||
          String(state.botConfig.whatsappGroupName || '').trim() ||
          envDefaults.whatsappGroupName ||
          DEFAULT_WHATSAPP_GROUP_NAME;
    const nextWhatsappWebhookUrl =
      typeof body.whatsappWebhookUrl === 'string'
        ? incomingWebhookUrl
        : String(state.botConfig.whatsappWebhookUrl || '').trim();
    const nextScanIntervalSec =
      incomingScanInterval ??
      (Number(state.botConfig.scanIntervalSec) ||
        envDefaults.scanIntervalSec ||
        DEFAULT_WHATSAPP_SCAN_INTERVAL_SEC);
    const nextWhatsappTemplate = resolveSafeWhatsAppTemplate(
      incomingTemplate ?? state.botConfig.whatsappTemplate ?? envDefaults.whatsappTemplate,
      'bot-integration/cloud-restore',
    ).slice(0, 4000);
    const nextAutoDispatchWhatsApp =
      incomingAutoDispatch !== null
        ? incomingAutoDispatch
        : state.botConfig.autoDispatchWhatsApp !== false;

    const existingTgToken = sanitizeTelegramToken(state.botConfig.telegramBotToken);
    const nextTelegramBotToken =
      existingTgToken || incomingTgToken || envDefaults.telegramBotToken;
    const existingTgChatId = sanitizeTelegramChatId(state.botConfig.telegramChatId);
    const nextTelegramChatId =
      existingTgChatId || incomingTgChatId || envDefaults.telegramChatId;
    const existingTgGroupName = String(state.botConfig.telegramGroupName || '').trim();
    const nextTelegramGroupName =
      existingTgGroupName || incomingTgGroupName || envDefaults.telegramGroupName;
    const serverHasTelegramConfig = Boolean(
      existingTgToken ||
        existingTgChatId ||
        envDefaults.hasEnvTelegramEnabled ||
        envDefaults.hasEnvTelegramBotToken ||
        envDefaults.hasEnvTelegramChatId,
    );
    const nextTelegramGroupEnabled = serverHasTelegramConfig
      ? Boolean(state.botConfig.telegramGroupEnabled)
      : incomingTgEnabled !== null
        ? incomingTgEnabled
        : envDefaults.telegramGroupEnabled;

    integrationConfigTouchedOnServer = true;
    state.botConfig = {
      ...state.botConfig,
      whatsappPhone: nextWhatsappPhone,
      whatsappGroupName: nextWhatsappGroupName,
      whatsappWebhookUrl: nextWhatsappWebhookUrl,
      scanIntervalSec: nextScanIntervalSec,
      whatsappTemplate: nextWhatsappTemplate,
      autoDispatchWhatsApp: nextAutoDispatchWhatsApp,
      telegramGroupEnabled: nextTelegramGroupEnabled,
      telegramBotToken: nextTelegramBotToken,
      telegramBotTokenConfigured: nextTelegramBotToken.length > 0,
      telegramChatId: nextTelegramChatId,
      telegramGroupName: nextTelegramGroupName,
    };

    saveState(state);
    persistCurrentMirrorSnapshotToDisk();
    if (nextTelegramBotToken || nextTelegramChatId || nextTelegramGroupName) {
      void saveTelegramConfigToRedis({
        enabled: nextTelegramGroupEnabled,
        botToken: nextTelegramBotToken,
        chatId: nextTelegramChatId,
        chatName: nextTelegramGroupName,
      }).catch(() => {});
    }
    broadcast('bot:updated', state.botConfig);

    if (
      state.botConfig.whatsappTemplate !== previousTemplate ||
      state.botConfig.whatsappGroupName !== previousGroupName
    ) {
      whatsappEngine.refreshPendingQueueWithCurrentTemplate();
    }

    res.json({ok: true, ...buildBotIntegrationCloudSnapshot()});
  });

  app.post('/api/whatsapp-forwarder/dispatch-coupons', async (req, res) => {
    if (!(await verifyAdminRequest(req))) {
      res.status(403).json({error: 'Acesso restrito ao administrador.'});
      return;
    }
    try {
      const result = await whatsappEngine.forwardCouponsToWhatsappGroup({force: true});
      if (!result.ok) {
        res.status(400).json(result);
        return;
      }
      res.json(result);
    } catch (err) {
      res.status(500).json({
        ok: false,
        detail:
          err instanceof Error
            ? `Erro ao enviar cupons no grupo: ${err.message}`
            : 'Erro ao enviar cupons no grupo.',
        couponsCount: 0,
      });
    }
  });

  // --- Telegram Bot Migration ---

  app.post('/api/telegram/preview', (req, res) => {
    const raw = String(req.body?.payload || '');
    const parsed = parseTelegramMigrationPayload(raw, getState().stores);
    res.json({rules: parsed});
  });

  app.post('/api/telegram/import', (req, res) => {
    const state = getState();
    const raw = String(req.body?.payload || '');
    const parsed = parseTelegramMigrationPayload(raw, state.stores);
    if (parsed.length === 0) {
      res.status(400).json({error: 'Nenhuma regra válida encontrada no texto enviado.'});
      return;
    }

    const nowIso = new Date().toISOString();
    const createdProducts: MonitoredProduct[] = [];

    for (const rule of parsed) {
      const id = `prod-tg-${Date.now()}-${Math.floor(Math.random() * 9999)}`;
      const slug = rule.name
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');
      const basePrice = Math.round(rule.targetMaxPrice * 1.1);
      const {history, offers} = generateProductHistory(
        id,
        basePrice,
        state.stores,
        rule.storeIds,
        slug || id,
      );

      const prod = recomputeProductMetrics({
        id,
        name: rule.name,
        category: rule.category,
        brand: rule.name.split(' ')[0] || 'Telegram',
        sku: `TG-${Math.floor(10000 + Math.random() * 89999)}`,
        imageUrl: '',
        targetMinPrice: rule.targetMinPrice,
        targetMaxPrice: rule.targetMaxPrice,
        minDiscountPercent: rule.minDiscountPercent,
        notifyWhatsApp: true,
        notifyPush: true,
        active: true,
        trackedStoreIds: rule.storeIds,
        offers,
        history,
        lastCheckedAt: nowIso,
        bestPrice: basePrice,
        bestStoreId: rule.storeIds[0] || 'amazon',
        avgPrice: basePrice,
        allTimeLow: basePrice,
        allTimeHigh: basePrice,
      });

      createdProducts.push(prod);
    }

    state.products = [...createdProducts, ...state.products];
    state.botConfig.telegramImportedCount += createdProducts.length;
    saveState(state);

    for (const p of createdProducts) {
      broadcast('product:created', p);
    }
    broadcast('bot:updated', state.botConfig);

    res.status(201).json({
      importedCount: createdProducts.length,
      products: createdProducts,
    });
  });

  // --- CSV Export for Monthly Savings ---

  app.get('/api/savings/export', (_req, res) => {
    const header =
      'Mes,Economia_BRL,Compras_Realizadas,Alertas_Disparados,Desconto_Medio_Pct,Melhor_Loja';
    const rows = getState().monthlySavings.map(
      (m) =>
        `${m.monthKey},${m.savedTotal.toFixed(2)},${m.dealsPurchased},${m.alertsTriggered},${m.avgDiscount.toFixed(1)},"${m.topStore}"`,
    );
    const csv = [header, ...rows].join('\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="mega-achados-027-economia-mensal.csv"',
    );
    res.send(csv);
  });

  // --- Native Android APK Download ---

  const handleAndroidApkDownload = (req: express.Request, res: express.Response) => {
    try {
      const forwardedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
        .split(',')[0]
        .trim()
        .toLowerCase();
      const hostOnly = forwardedHost.split(':')[0];

      let targetUrl = '';
      if (
        forwardedHost &&
        /^[a-z0-9.-]+(?::\d{1,5})?$/.test(forwardedHost) &&
        isSafePublicRetailHost(hostOnly)
      ) {
        targetUrl = `https://${forwardedHost}`;
      } else if (process.env.APP_URL && /^https:\/\/[a-z0-9.-]+/i.test(process.env.APP_URL.trim())) {
        targetUrl = process.env.APP_URL.trim();
      }

      let apkBuffer: Buffer | null = null;
      if (targetUrl) {
        apkBuffer = buildSignedAndroidApkForUrl({
          rootDir,
          targetUrl,
        });
      }

      if (!apkBuffer) {
        const staticApkPath = path.join(rootDir, 'public', 'downloads', 'mega-achados-027.apk');
        if (fs.existsSync(staticApkPath)) {
          apkBuffer = fs.readFileSync(staticApkPath);
        }
      }

      if (!apkBuffer) {
        res.status(404).json({error: 'Arquivo APK não encontrado no servidor.'});
        return;
      }

      res.setHeader('Content-Type', 'application/vnd.android.package-archive');
      res.setHeader('Content-Disposition', 'attachment; filename="Mega-Achados-027.apk"');
      res.setHeader('Content-Length', String(apkBuffer.length));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(apkBuffer);
    } catch (err) {
      console.error('Error serving Android APK:', err);
      res.status(500).json({error: 'Não foi possível gerar o arquivo APK agora.'});
    }
  };

  app.get('/api/download/mega-achados-027.apk', handleAndroidApkDownload);
  app.get('/api/download/android-apk', handleAndroidApkDownload);

  return {
    runAutomaticDiagnosticLogCleanup,
  };
}
