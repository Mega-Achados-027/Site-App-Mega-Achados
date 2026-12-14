import type {
  AnnouncedDeal,
  AppStateSnapshot,
  CrossStoreProductOffer,
  GroupForwardEntry,
  StoreCoupon,
  WhatsappMirrorConvertedLink,
  WhatsappMirrorLogEntry,
  WhatsappQueueStatus,
} from '../src/types.ts';
import {extractFooterFromWhatsAppTemplate} from '../src/utils/affiliate.ts';
import {extractProductMetadataFromAnyUrl} from './customerLinkCompare.ts';
import {parseSafePublicWebhookUrl} from './emailWebhookAlerts.ts';
import {
  extractHintTitleFromPromoMessage,
  isBlockedOrUnwrappedCompetitorUrl,
  isCompetitorInviteOrChannelUrl,
  normalizeKnownAffiliatePath,
  splitMultiOfferPromoMessage,
  stripCompetitorAffiliateParams,
  stripCompetitorBrandingLines,
  unwrapPromoShortlinkUrl,
  validateSingleOfferMirroredMessage,
} from './mirrorUrlUtils.ts';
import {
  generateMlAffiliateLinkWithSession,
  getCachedMlShortUrl,
  isMlSessionConnected,
  isOfficialMlShortUrl,
} from './mlLinkBuilder.ts';
import {
  DEFAULT_WHATSAPP_CHANNEL_MIRROR_CONFIG,
  DEFAULT_WHATSAPP_GROUP_MIRROR_CONFIG,
  buildAffiliateUrl,
  buildGroupDealMessage,
  isWithinBotSchedule,
} from './radarStateUtils.ts';
import {matchConfiguredStore} from './storeCatalogData.ts';
import {verifyAndReconcileDealBeforeQueue} from './storeScrapers.ts';
import {isTelegramGroupReady, sendToConfiguredTelegramGroup} from './telegramGroupSender.ts';
import {
  canAutoHealWhatsappDirect,
  ensureWhatsappDirectConnected,
  fetchSafeWhatsappImage,
  formatBrasiliaTimestamp,
  getWhatsappGroupSubjectFromCache,
  isWhatsappDirectConnected,
  recoverWhatsappDirectAfterSocketError,
  runWhatsappDirectHealthCheck,
  sendWhatsappDirectToGroup,
  type IncomingWhatsappChannelMessage,
  type IncomingWhatsappGroupMessage,
  type IncomingWhatsappMediaBuffer,
} from './whatsappDirect.ts';
import {isPendingMirrorJid, mirrorNamesMatch} from './whatsappMirrorConfigStore.ts';

export interface WhatsappDispatchEngineDeps {
  getState: () => AppStateSnapshot;
  saveState: (nextState: AppStateSnapshot) => void;
  broadcast: (type: string, payload: unknown) => void;
  applyFirstPeriodGreeting: (baseMessage: string) => {
    message: string;
    periodKeyToCommit: string | null;
  };
  commitPeriodGreetingSent: (periodKey: string | null) => void;
  resolveVerifiedImageForDeal: (
    deal: AnnouncedDeal,
  ) => Promise<{imageUrl: string; buffer: Buffer; mimetype: string} | null>;
  searchProductAcrossConfiguredStores: (
    query: string,
  ) => Promise<{productImageUrl?: string | null; results: CrossStoreProductOffer[]}>;
  refreshStoreCoupons: () => Promise<StoreCoupon[]>;
}

type WhatsappQueuedGroupItem =
  | {
      kind: 'deal';
      queueKey: string;
      deal: AnnouncedDeal;
      entryId: string;
    }
  | {
      kind: 'mirror';
      queueKey: string;
      mirrorEntryId: string;
      sourceMessageId: string;
      title: string;
      message: string;
      baseMessageWithoutFooter?: string;
      appendFooter?: boolean;
      imageBuffer?: Buffer | null;
      imageMimetype?: string | null;
      mediaOwnerMessageId?: string | null;
    };

const WHATSAPP_QUEUE_MIN_DELAY_SEC = 30;
const WHATSAPP_QUEUE_MAX_DELAY_SEC = 100;

function getActiveMirrorFooter(state: AppStateSnapshot): string {
  return extractFooterFromWhatsAppTemplate(
    state.botConfig?.whatsappTemplate,
    state.botConfig?.whatsappGroupName,
  );
}

function applyMirrorFooter(
  bodyWithoutFooter: string,
  appendFooter: boolean,
  state: AppStateSnapshot,
): string {
  const cleanBody = String(bodyWithoutFooter || '').trim();
  if (!cleanBody || !appendFooter) return cleanBody;

  const activeFooter = getActiveMirrorFooter(state);
  if (!activeFooter) return cleanBody;

  const normalizedBody = cleanBody.toLowerCase();
  const normalizedFooter = activeFooter.toLowerCase();
  if (normalizedBody.includes(normalizedFooter)) {
    return cleanBody;
  }

  // Also avoid duplicating if the last informative line of the footer (e.g. site URL or CTA) is already present
  const signatureLines = activeFooter
    .split(/\r?\n/)
    .map((l) => l.trim().toLowerCase())
    .filter((l) => l.length >= 12 && !/^[━─═\-_]+$/.test(l));
  if (
    signatureLines.length > 0 &&
    signatureLines.every((sigLine) => normalizedBody.includes(sigLine))
  ) {
    return cleanBody;
  }

  return `${cleanBody}\n\n${activeFooter}`;
}

const MIRROR_DEDUPE_TTL_MS = 6 * 60 * 60 * 1000;

export function createWhatsappDispatchEngine(deps: WhatsappDispatchEngineDeps) {
  const {
    getState,
    saveState,
    broadcast,
    applyFirstPeriodGreeting,
    commitPeriodGreetingSent,
    resolveVerifiedImageForDeal,
    refreshStoreCoupons,
  } = deps;

  const whatsappGroupQueue: WhatsappQueuedGroupItem[] = [];
  const whatsappGroupQueueIds = new Set<string>();
  const whatsappDealAutoRetryCount = new Map<string, number>();
  const mirroredPromoDedupeMap = new Map<string, number>();

  // Strict FIFO sequential ingress queue for incoming mirrored messages (1 message processed at a time)
  type IncomingMirrorJob = {
    sourceType: 'group' | 'channel';
    sourceJid: string;
    sourceName: string;
    messageId: string;
    text: string;
    hasImage: boolean;
    downloadImage: () => Promise<IncomingWhatsappMediaBuffer | null>;
    onlyWithConvertedAffiliateLink: boolean;
    replaceCompetitorInvites: boolean;
    appendFooter: boolean;
    preserveImage: boolean;
  };
  const mirrorIngressQueue: IncomingMirrorJob[] = [];
  const mirrorIngressQueuedIds = new Set<string>();
  let isMirrorIngressRunning = false;

  let isWhatsappQueueWorkerRunning = false;
  let activeQueueWorkerToken = 0;
  let whatsappQueueWorkerStartedAtMs = 0;
  let whatsappQueueItemStartedAtMs = 0;
  let lastWhatsappQueueDispatchMs = 0;
  let lastPendingGroupRequeueMs = 0;
  let consecutiveWhatsappQueueFailures = 0;
  let isSendingCouponGroupDigest = false;

  let whatsappQueueStatus: WhatsappQueueStatus = {
    pendingCount: 0,
    isProcessing: false,
    currentDealTitle: null,
    nextDelaySec: null,
    nextSendAt: null,
    lastSentAt: null,
    lastSentTitle: null,
    minDelaySec: WHATSAPP_QUEUE_MIN_DELAY_SEC,
    maxDelaySec: WHATSAPP_QUEUE_MAX_DELAY_SEC,
  };

  function rollWhatsappQueueDelaySec(): number {
    return (
      WHATSAPP_QUEUE_MIN_DELAY_SEC +
      Math.floor(Math.random() * (WHATSAPP_QUEUE_MAX_DELAY_SEC - WHATSAPP_QUEUE_MIN_DELAY_SEC + 1))
    );
  }

  function getWhatsappQueueStatus(): WhatsappQueueStatus {
    let remainingSec: number | null = null;
    if (whatsappQueueStatus.nextSendAt) {
      const rawSec = Math.ceil(
        (new Date(whatsappQueueStatus.nextSendAt).getTime() - Date.now()) / 1000,
      );
      const capSec = whatsappQueueStatus.nextDelaySec || WHATSAPP_QUEUE_MAX_DELAY_SEC;
      remainingSec = Math.max(0, Math.min(capSec, rawSec));
    }
    return {
      ...whatsappQueueStatus,
      remainingSec,
      pendingCount: whatsappGroupQueue.length,
    };
  }

  function broadcastWhatsappQueueStatus() {
    broadcast('whatsappQueue:synced', getWhatsappQueueStatus());
  }

  function getQueueRuntimeMeta() {
    return {
      pendingCount: whatsappGroupQueue.length,
      isProcessing: whatsappQueueStatus.isProcessing,
      isWorkerRunning: isWhatsappQueueWorkerRunning,
      workerStartedAtMs: whatsappQueueWorkerStartedAtMs,
      itemStartedAtMs: whatsappQueueItemStartedAtMs,
      lastDispatchMs: lastWhatsappQueueDispatchMs,
      lastSentAt: whatsappQueueStatus.lastSentAt,
      isSendingCouponGroupDigest,
    };
  }

  function enqueueDealIfAbsent(deal: AnnouncedDeal, entryId: string): boolean {
    if (whatsappGroupQueueIds.has(deal.id)) return false;
    whatsappGroupQueueIds.add(deal.id);
    whatsappGroupQueue.push({
      kind: 'deal',
      queueKey: deal.id,
      deal,
      entryId,
    });
    whatsappQueueStatus = {
      ...whatsappQueueStatus,
      pendingCount: whatsappGroupQueue.length,
    };
    broadcastWhatsappQueueStatus();
    void runWhatsappGroupQueueWorker();
    return true;
  }

  async function dispatchSingleDealToWhatsappGroup(
    deal: AnnouncedDeal,
    entryId: string,
  ): Promise<boolean> {
    const state = getState();
    const groupName = (state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027').trim();
    const groupJid = String(state.botConfig.whatsappGroupJid || '').trim();
    const groupInviteUrl = String(state.botConfig.whatsappGroupInviteUrl || '').trim();
    const senderPhone = String(state.botConfig.whatsappPhone || '').trim();
    const parsedWebhook = parseSafePublicWebhookUrl(state.botConfig.whatsappWebhookUrl || '');

    let effectiveDeal = state.announcedDeals.find((item) => item.id === deal.id) || deal;

    // 1. Confirm live BuyBox price (for Amazon BR), product existence, and coherent installments before sending
    const verification = await verifyAndReconcileDealBeforeQueue(effectiveDeal, {
      bypassCache: true,
    });
    if (!verification.valid || !verification.deal) {
      state.announcedDeals = state.announcedDeals.filter((item) => item.id !== effectiveDeal.id);
      state.groupForwardLog = (state.groupForwardLog || []).filter(
        (e) => e.id !== entryId && e.dealId !== effectiveDeal.id,
      );
      saveState(state);
      broadcast('announcedDeals:synced', state.announcedDeals);
      broadcast('groupForwardLog:synced', state.groupForwardLog);
      return false;
    }

    effectiveDeal = verification.deal;
    const verifiedDealIdx = state.announcedDeals.findIndex((item) => item.id === effectiveDeal.id);
    if (verifiedDealIdx !== -1) {
      state.announcedDeals[verifiedDealIdx] = {
        ...state.announcedDeals[verifiedDealIdx],
        ...effectiveDeal,
      };
      broadcast('announcedDeals:synced', state.announcedDeals);
    }

    // 2. Verify and auto-heal the product image so every WhatsApp group post includes a working product photo
    const verifiedImage = await resolveVerifiedImageForDeal(effectiveDeal);
    if (verifiedImage && verifiedImage.imageUrl !== effectiveDeal.imageUrl) {
      effectiveDeal = {...effectiveDeal, imageUrl: verifiedImage.imageUrl};
      const dealIdx = state.announcedDeals.findIndex((item) => item.id === effectiveDeal.id);
      if (dealIdx !== -1) {
        state.announcedDeals[dealIdx] = {
          ...state.announcedDeals[dealIdx],
          imageUrl: verifiedImage.imageUrl,
        };
        broadcast('announcedDeals:synced', state.announcedDeals);
      }
    }

    if (
      effectiveDeal.storeId === 'mercadolivre' &&
      !isOfficialMlShortUrl(effectiveDeal.affiliateUrl)
    ) {
      const sourceUrl = effectiveDeal.rawUrl || effectiveDeal.affiliateUrl;
      const cachedShort =
        getCachedMlShortUrl(sourceUrl) || getCachedMlShortUrl(effectiveDeal.affiliateUrl);
      if (cachedShort) {
        effectiveDeal = {...effectiveDeal, affiliateUrl: cachedShort};
      } else if (isMlSessionConnected()) {
        try {
          let gen = await generateMlAffiliateLinkWithSession(sourceUrl);
          if ((!gen.ok || !gen.shortUrl) && effectiveDeal.affiliateUrl !== sourceUrl) {
            gen = await generateMlAffiliateLinkWithSession(effectiveDeal.affiliateUrl, {
              bypassCache: true,
            });
          }
          if (gen.ok && gen.shortUrl) {
            effectiveDeal = {...effectiveDeal, affiliateUrl: gen.shortUrl};
          }
        } catch {
          // Keep existing affiliateUrl if ML API failed transiently
        }
      }
      if (effectiveDeal.affiliateUrl !== deal.affiliateUrl) {
        const idx = state.announcedDeals.findIndex((item) => item.id === effectiveDeal.id);
        if (idx !== -1) {
          state.announcedDeals[idx] = {
            ...state.announcedDeals[idx],
            affiliateUrl: effectiveDeal.affiliateUrl,
          };
          broadcast('announcedDeals:synced', state.announcedDeals);
        }
      }
    }

    const isUnshortenedMlDeal =
      effectiveDeal.storeId === 'mercadolivre' &&
      !isOfficialMlShortUrl(effectiveDeal.affiliateUrl);

    const baseMessage = buildGroupDealMessage(effectiveDeal, groupName, state.botConfig);
    const {message, periodKeyToCommit} = applyFirstPeriodGreeting(baseMessage);
    let status: GroupForwardEntry['status'] = 'ready_for_group';
    const hasDirectQrReady = canAutoHealWhatsappDirect() && Boolean(groupJid);
    let lastAttemptDetail = isUnshortenedMlDeal
      ? 'Aguardando prefixo oficial meli.la (verifique a conexão do Gerador Oficial Mercado Livre na aba Lojas & Afiliados)'
      : hasDirectQrReady
        ? undefined
        : parsedWebhook
          ? undefined
          : canAutoHealWhatsappDirect()
            ? 'WhatsApp conectado via QR Code — selecione o Grupo no painel acima para envio automático'
            : 'Pronto na fila do grupo (conecte o WhatsApp via QR Code ou Webhook para envio automático)';

    if (!isUnshortenedMlDeal && hasDirectQrReady) {
      const directRes = await sendWhatsappDirectToGroup(groupJid, message, {
        imageUrl: verifiedImage?.imageUrl || effectiveDeal.imageUrl,
        imageBuffer: verifiedImage?.buffer,
        imageMimetype: verifiedImage?.mimetype,
      });
      if (directRes.ok) {
        status = 'webhook_sent';
        lastAttemptDetail = directRes.detail;
        commitPeriodGreetingSent(periodKeyToCommit);
      } else {
        lastAttemptDetail = directRes.detail;
      }
    }

    if (!isUnshortenedMlDeal && status !== 'webhook_sent' && parsedWebhook) {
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
            deal: {
              id: effectiveDeal.id,
              productId: effectiveDeal.productId,
              productName: effectiveDeal.productName,
              storeName: effectiveDeal.storeName,
              price: effectiveDeal.announcedPrice,
              referencePrice: effectiveDeal.referencePrice,
              discountPercent: effectiveDeal.announcedDiscountPercent,
              couponCode: effectiveDeal.couponCode || null,
              installments: effectiveDeal.installments || null,
              affiliateUrl: effectiveDeal.affiliateUrl,
              imageUrl: effectiveDeal.imageUrl,
            },
            message,
            timestamp: new Date().toISOString(),
          }),
        });
        if (resp.ok) {
          status = 'webhook_sent';
          lastAttemptDetail = `Enviado automaticamente ao grupo (HTTP ${resp.status})`;
          commitPeriodGreetingSent(periodKeyToCommit);
        } else {
          status = 'ready_for_group';
          lastAttemptDetail = `Webhook retornou HTTP ${resp.status} — disponível para envio manual`;
        }
      } catch (err) {
        status = 'ready_for_group';
        lastAttemptDetail =
          err instanceof Error ? `Erro no Webhook: ${err.message}` : 'Erro ao conectar no Webhook';
      }
    }

    if (!isUnshortenedMlDeal) {
      const tgResult = await sendToConfiguredTelegramGroup(state.botConfig, {
        text: message,
        imageUrl: verifiedImage?.imageUrl || effectiveDeal.imageUrl,
        imageBuffer: verifiedImage?.buffer,
        imageMimetype: verifiedImage?.mimetype,
        contextLabel: 'deal',
      });
      if (tgResult) {
        if (tgResult.ok) {
          if (status === 'webhook_sent') {
            lastAttemptDetail = lastAttemptDetail
              ? `${lastAttemptDetail} • ${tgResult.detail}`
              : tgResult.detail;
          } else {
            status = 'webhook_sent';
            lastAttemptDetail = tgResult.detail;
            commitPeriodGreetingSent(periodKeyToCommit);
          }
        } else {
          lastAttemptDetail = lastAttemptDetail
            ? `${lastAttemptDetail} • ${tgResult.detail}`
            : tgResult.detail;
        }
      }
    }

    const currentLog = Array.isArray(state.groupForwardLog) ? state.groupForwardLog : [];
    const logIdx = currentLog.findIndex((e) => e.id === entryId || e.dealId === effectiveDeal.id);
    if (logIdx !== -1) {
      currentLog[logIdx] = {
        ...currentLog[logIdx],
        affiliateUrl: effectiveDeal.affiliateUrl,
        couponCode: effectiveDeal.couponCode,
        groupName,
        message,
        status,
        lastAttemptDetail,
      };
      state.groupForwardLog = [...currentLog];
    } else {
      state.groupForwardLog = [
        {
          id: entryId,
          dealId: effectiveDeal.id,
          productName: effectiveDeal.productName,
          storeName: effectiveDeal.storeName,
          price: effectiveDeal.announcedPrice,
          referencePrice: effectiveDeal.referencePrice,
          discountPercent: effectiveDeal.announcedDiscountPercent,
          couponCode: effectiveDeal.couponCode,
          affiliateUrl: effectiveDeal.affiliateUrl,
          groupName,
          message,
          status,
          createdAt: new Date().toISOString(),
          lastAttemptDetail,
        },
        ...currentLog,
      ].slice(0, 60);
    }

    saveState(state);
    broadcast('groupForwardLog:synced', state.groupForwardLog);
    return status === 'webhook_sent';
  }

  function requeuePendingGroupDealsOnReady(options?: {forceResetRetries?: boolean}): number {
    const state = getState();
    if (!state.botConfig.enabled || !isWithinBotSchedule(state.botConfig)) return 0;
    if (state.botConfig.autoForwardAllDealsToGroup === false) return 0;

    const groupJid = String(state.botConfig.whatsappGroupJid || '').trim();
    const parsedWebhook = parseSafePublicWebhookUrl(state.botConfig.whatsappWebhookUrl || '');
    const hasDirectQrReady =
      Boolean(groupJid) && (isWhatsappDirectConnected() || canAutoHealWhatsappDirect());
    const hasTelegramReady = isTelegramGroupReady(state.botConfig);
    if (!hasDirectQrReady && !parsedWebhook && !hasTelegramReady) return 0;

    if (options?.forceResetRetries) {
      whatsappDealAutoRetryCount.clear();
    }

    const nowMs = Date.now();
    const dealById = new Map<string, AnnouncedDeal>();
    for (const d of state.announcedDeals) {
      if (d.expiresAt && new Date(d.expiresAt).getTime() <= nowMs) continue;
      dealById.set(d.id, d);
    }
    for (const trackedId of whatsappDealAutoRetryCount.keys()) {
      if (!dealById.has(trackedId)) {
        whatsappDealAutoRetryCount.delete(trackedId);
      }
    }

    const mlConnected = isMlSessionConnected();
    const entries = [...(Array.isArray(state.groupForwardLog) ? state.groupForwardLog : [])].reverse();
    let requeuedCount = 0;

    for (const entry of entries) {
      if (entry.status !== 'ready_for_group') continue;
      const deal = dealById.get(entry.dealId);
      if (!deal || whatsappGroupQueueIds.has(deal.id)) continue;

      if (
        entry.lastAttemptDetail &&
        /Sem permissão|HTTP 403|removido do grupo/i.test(entry.lastAttemptDetail)
      ) {
        continue;
      }
      if (
        deal.storeId === 'mercadolivre' &&
        !isOfficialMlShortUrl(deal.affiliateUrl) &&
        !mlConnected
      ) {
        continue;
      }

      const retries = whatsappDealAutoRetryCount.get(deal.id) || 0;
      if (retries >= 3) continue;

      whatsappDealAutoRetryCount.set(deal.id, retries + 1);
      whatsappGroupQueueIds.add(deal.id);
      whatsappGroupQueue.push({
        kind: 'deal',
        queueKey: deal.id,
        deal,
        entryId: entry.id,
      });
      requeuedCount += 1;
    }

    if (requeuedCount > 0) {
      whatsappQueueStatus = {
        ...whatsappQueueStatus,
        pendingCount: whatsappGroupQueue.length,
      };
      broadcastWhatsappQueueStatus();
      void runWhatsappGroupQueueWorker();
    }
    return requeuedCount;
  }

  async function runWhatsappGroupQueueWorker(): Promise<void> {
    if (isWhatsappQueueWorkerRunning) {
      if (
        whatsappQueueWorkerStartedAtMs > 0 &&
        Date.now() - whatsappQueueWorkerStartedAtMs > 240_000
      ) {
        console.warn(
          `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] Lock antigo detectado (>4min); invalidando worker anterior e reiniciando fila.`,
        );
        activeQueueWorkerToken += 1;
        isWhatsappQueueWorkerRunning = false;
        whatsappQueueWorkerStartedAtMs = 0;
        whatsappQueueItemStartedAtMs = 0;
        void runWhatsappDirectHealthCheck({autoHeal: true, source: 'watchdog'});
      } else {
        return;
      }
    }
    if (whatsappGroupQueue.length === 0) return;
    const initialBotConfig = getState().botConfig;
    if (!initialBotConfig.enabled || !isWithinBotSchedule(initialBotConfig)) return;

    const myWorkerToken = ++activeQueueWorkerToken;
    isWhatsappQueueWorkerRunning = true;
    whatsappQueueWorkerStartedAtMs = Date.now();
    whatsappQueueStatus = {
      ...whatsappQueueStatus,
      isProcessing: true,
      pendingCount: whatsappGroupQueue.length,
    };
    broadcastWhatsappQueueStatus();

    try {
      while (whatsappGroupQueue.length > 0) {
        if (myWorkerToken !== activeQueueWorkerToken) return;
        whatsappQueueWorkerStartedAtMs = Date.now();
        const botConfig = getState().botConfig;
        if (!botConfig.enabled || !isWithinBotSchedule(botConfig)) {
          break;
        }
        const elapsedSinceLastMs =
          lastWhatsappQueueDispatchMs > 0 ? Date.now() - lastWhatsappQueueDispatchMs : Infinity;
        if (elapsedSinceLastMs < WHATSAPP_QUEUE_MIN_DELAY_SEC * 1000) {
          const cooldownSec = rollWhatsappQueueDelaySec();
          whatsappQueueStatus = {
            ...whatsappQueueStatus,
            isProcessing: true,
            currentDealTitle: null,
            nextDelaySec: cooldownSec,
            nextSendAt: new Date(Date.now() + cooldownSec * 1000).toISOString(),
            pendingCount: whatsappGroupQueue.length,
          };
          broadcastWhatsappQueueStatus();
          await new Promise((resolve) => setTimeout(resolve, cooldownSec * 1000));
          if (myWorkerToken !== activeQueueWorkerToken) return;
          whatsappQueueWorkerStartedAtMs = Date.now();
          if (whatsappGroupQueue.length === 0) break;
        }

        const latestBotConfig = getState().botConfig;
        const groupJidForQueue = String(latestBotConfig.whatsappGroupJid || '').trim();
        const hasWebhookForQueue = Boolean(
          parseSafePublicWebhookUrl(latestBotConfig.whatsappWebhookUrl || ''),
        );
        const hasTelegramForQueue = isTelegramGroupReady(latestBotConfig);
        if (groupJidForQueue && !isWhatsappDirectConnected()) {
          if (canAutoHealWhatsappDirect()) {
            await ensureWhatsappDirectConnected(15_000);
            if (myWorkerToken !== activeQueueWorkerToken) return;
          }
          if (!isWhatsappDirectConnected() && !hasWebhookForQueue && !hasTelegramForQueue) {
            break;
          }
        }

        const item = whatsappGroupQueue.shift();
        if (!item) break;
        whatsappGroupQueueIds.delete(item.queueKey);
        whatsappQueueItemStartedAtMs = Date.now();
        whatsappQueueWorkerStartedAtMs = whatsappQueueItemStartedAtMs;

        const itemTitle = item.kind === 'deal' ? item.deal.productName : item.title;

        whatsappQueueStatus = {
          ...whatsappQueueStatus,
          isProcessing: true,
          currentDealTitle: itemTitle,
          nextDelaySec: null,
          nextSendAt: null,
          pendingCount: whatsappGroupQueue.length,
        };
        broadcastWhatsappQueueStatus();

        try {
          const dispatchPromise =
            item.kind === 'deal'
              ? dispatchSingleDealToWhatsappGroup(item.deal, item.entryId)
              : dispatchMirroredPromoToWhatsappGroup({
                  mirrorEntryId: item.mirrorEntryId,
                  sourceMessageId: item.sourceMessageId,
                  message: item.message,
                  baseMessageWithoutFooter: item.baseMessageWithoutFooter,
                  appendFooter: item.appendFooter,
                  imageBuffer: item.imageBuffer,
                  imageMimetype: item.imageMimetype,
                  mediaOwnerMessageId: item.mediaOwnerMessageId,
                });
          const sent = await Promise.race<boolean>([
            dispatchPromise,
            new Promise<boolean>((_, reject) =>
              setTimeout(
                () => reject(new Error('Tempo limite (75s) excedido no disparo do item')),
                75_000,
              ),
            ),
          ]);
          if (myWorkerToken !== activeQueueWorkerToken) return;
          if (sent) {
            consecutiveWhatsappQueueFailures = 0;
            if (item.kind === 'deal') {
              whatsappDealAutoRetryCount.delete(item.deal.id);
            }
            lastWhatsappQueueDispatchMs = Date.now();
            whatsappQueueStatus = {
              ...whatsappQueueStatus,
              lastSentAt: new Date(lastWhatsappQueueDispatchMs).toISOString(),
              lastSentTitle: itemTitle,
            };
          } else {
            consecutiveWhatsappQueueFailures += 1;
            console.warn(
              `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] Envio sem confirmação para "${itemTitle}" (falhas consecutivas na fila=${consecutiveWhatsappQueueFailures}).`,
            );
            if (consecutiveWhatsappQueueFailures >= 3) {
              consecutiveWhatsappQueueFailures = 0;
              console.warn(
                `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] 3 falhas consecutivas na fila — executando verificação real de saúde e auto-recuperação do WhatsApp.`,
              );
              await runWhatsappDirectHealthCheck({autoHeal: true, source: 'watchdog'});
            }
          }
        } catch (err) {
          consecutiveWhatsappQueueFailures += 1;
          const errMsg = err instanceof Error ? err.message : String(err || 'erro desconhecido');
          console.warn(
            `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] Falha #${consecutiveWhatsappQueueFailures} ao disparar "${itemTitle}": ${errMsg}`,
          );
          if (/Tempo limite|timeout|esgotado/i.test(errMsg)) {
            recoverWhatsappDirectAfterSocketError('queue-dispatch-timeout', {force: true});
          } else if (consecutiveWhatsappQueueFailures >= 3) {
            consecutiveWhatsappQueueFailures = 0;
            await runWhatsappDirectHealthCheck({autoHeal: true, source: 'watchdog'});
          }
        } finally {
          if (myWorkerToken === activeQueueWorkerToken) {
            whatsappQueueItemStartedAtMs = 0;
          }
        }

        if (myWorkerToken !== activeQueueWorkerToken) return;
        if (whatsappGroupQueue.length > 0) {
          const delaySec = rollWhatsappQueueDelaySec();
          whatsappQueueStatus = {
            ...whatsappQueueStatus,
            isProcessing: true,
            currentDealTitle: null,
            nextDelaySec: delaySec,
            nextSendAt: new Date(Date.now() + delaySec * 1000).toISOString(),
            pendingCount: whatsappGroupQueue.length,
          };
          broadcastWhatsappQueueStatus();
          await new Promise((resolve) => setTimeout(resolve, delaySec * 1000));
          if (myWorkerToken !== activeQueueWorkerToken) return;
          whatsappQueueWorkerStartedAtMs = Date.now();
        }
      }
    } finally {
      if (myWorkerToken === activeQueueWorkerToken) {
        isWhatsappQueueWorkerRunning = false;
        whatsappQueueWorkerStartedAtMs = 0;
        whatsappQueueItemStartedAtMs = 0;
        whatsappQueueStatus = {
          ...whatsappQueueStatus,
          isProcessing: false,
          currentDealTitle: null,
          nextDelaySec: null,
          nextSendAt: null,
          pendingCount: whatsappGroupQueue.length,
        };
        broadcastWhatsappQueueStatus();
      }
    }
  }

  function tickWhatsappQueue(botActiveNow: boolean) {
    if (!botActiveNow) return;
    const now = Date.now();
    if (
      isWhatsappQueueWorkerRunning &&
      whatsappQueueItemStartedAtMs > 0 &&
      now - whatsappQueueItemStartedAtMs > 120_000
    ) {
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Scheduler Watchdog] Worker da fila travado em um item há >120s — forçando recuperação da conexão WhatsApp.`,
      );
      isWhatsappQueueWorkerRunning = false;
      whatsappQueueWorkerStartedAtMs = 0;
      whatsappQueueItemStartedAtMs = 0;
      recoverWhatsappDirectAfterSocketError('scheduler-queue-stall', {force: true});
    }
    if (whatsappGroupQueue.length > 0 && !isWhatsappQueueWorkerRunning) {
      void runWhatsappGroupQueueWorker();
    }
    if (now - lastPendingGroupRequeueMs >= 45_000) {
      lastPendingGroupRequeueMs = now;
      requeuePendingGroupDealsOnReady();
    }
  }

  async function forwardDealsToWhatsappGroup(
    deals: AnnouncedDeal[],
    options?: {force?: boolean},
  ): Promise<GroupForwardEntry[]> {
    const state = getState();
    if (!Array.isArray(deals) || deals.length === 0) return [];
    if (!options?.force && state.botConfig.autoForwardAllDealsToGroup === false) {
      return [];
    }

    const currentLog = Array.isArray(state.groupForwardLog) ? state.groupForwardLog : [];
    const existingDealIds = new Set(currentLog.map((entry) => entry.dealId));
    const groupName = (state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027').trim();
    const groupJid = String(state.botConfig.whatsappGroupJid || '').trim();
    const parsedWebhook = parseSafePublicWebhookUrl(state.botConfig.whatsappWebhookUrl || '');
    const hasDirectQrReady = canAutoHealWhatsappDirect() && Boolean(groupJid);
    const canAutoDispatch = hasDirectQrReady || Boolean(parsedWebhook);

    const createdEntries: GroupForwardEntry[] = [];
    const discardedDealIds = new Set<string>();
    let enqueuedCount = 0;
    let announcedDealsChanged = false;

    for (const rawDeal of deals) {
      if (!options?.force && (existingDealIds.has(rawDeal.id) || whatsappGroupQueueIds.has(rawDeal.id))) {
        continue;
      }

      // Mandatory pre-queue sanity check (confirms real One-Time BuyBox price on Amazon & coherent installments)
      const preCheck = await verifyAndReconcileDealBeforeQueue(rawDeal);
      if (!preCheck.valid || !preCheck.deal) {
        discardedDealIds.add(rawDeal.id);
        continue;
      }

      const deal = preCheck.deal;
      const dealIdx = state.announcedDeals.findIndex((item) => item.id === deal.id);
      if (dealIdx !== -1) {
        state.announcedDeals[dealIdx] = {
          ...state.announcedDeals[dealIdx],
          ...deal,
        };
        announcedDealsChanged = true;
      }

      const entryId = `grp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const message = buildGroupDealMessage(deal, groupName, state.botConfig);
      const lastAttemptDetail = canAutoDispatch
        ? `Na fila anti-banimento do WhatsApp (delay aleatório de ${WHATSAPP_QUEUE_MIN_DELAY_SEC}s–${WHATSAPP_QUEUE_MAX_DELAY_SEC}s)`
        : canAutoHealWhatsappDirect()
          ? 'WhatsApp conectado via QR Code — selecione o Grupo no painel acima para envio automático'
          : 'Pronto na fila do grupo (conecte o WhatsApp via QR Code ou Webhook para envio automático)';

      createdEntries.push({
        id: entryId,
        dealId: deal.id,
        productName: deal.productName,
        storeName: deal.storeName,
        price: deal.announcedPrice,
        referencePrice: deal.referencePrice,
        discountPercent: deal.announcedDiscountPercent,
        couponCode: deal.couponCode,
        affiliateUrl: deal.affiliateUrl,
        groupName,
        message,
        status: 'ready_for_group',
        createdAt: new Date().toISOString(),
        lastAttemptDetail,
      });

      if (canAutoDispatch && !whatsappGroupQueueIds.has(deal.id)) {
        whatsappGroupQueueIds.add(deal.id);
        whatsappGroupQueue.push({kind: 'deal', queueKey: deal.id, deal, entryId});
        enqueuedCount++;
      }
    }

    if (discardedDealIds.size > 0) {
      state.announcedDeals = state.announcedDeals.filter((item) => !discardedDealIds.has(item.id));
      announcedDealsChanged = true;
    }

    if (announcedDealsChanged) {
      saveState(state);
      broadcast('announcedDeals:synced', state.announcedDeals);
    }

    if (createdEntries.length > 0) {
      const newIds = new Set(createdEntries.map((e) => e.dealId));
      const retained = currentLog.filter((e) => !newIds.has(e.dealId));
      state.groupForwardLog = [...createdEntries, ...retained].slice(0, 60);
      saveState(state);
      broadcast('groupForwardLog:synced', state.groupForwardLog);
    }

    if (enqueuedCount > 0) {
      whatsappQueueStatus = {
        ...whatsappQueueStatus,
        pendingCount: whatsappGroupQueue.length,
      };
      broadcastWhatsappQueueStatus();
      void runWhatsappGroupQueueWorker();
    }

    return createdEntries;
  }

  async function convertSinglePromoUrlToUserAffiliate(
    rawUrl: string,
    hintTitle?: string,
  ): Promise<WhatsappMirrorConvertedLink | null> {
    const activeStores = getState().stores.filter((s) => s.active);
    const resolvedUrl = await unwrapPromoShortlinkUrl(rawUrl, hintTitle);
    const normalizedResolved = normalizeKnownAffiliatePath(resolvedUrl);

    if (isBlockedOrUnwrappedCompetitorUrl(normalizedResolved)) {
      return null;
    }

    let resolvedHostname = '';
    try {
      resolvedHostname = new URL(normalizedResolved).hostname;
    } catch {
      return null;
    }

    const matchedStore = matchConfiguredStore(activeStores, resolvedHostname);
    if (!matchedStore) return null;

    const cleanProductUrl = stripCompetitorAffiliateParams(normalizedResolved, matchedStore);
    if (isBlockedOrUnwrappedCompetitorUrl(cleanProductUrl)) {
      return null;
    }

    const cleanDomain = matchedStore.domain.toLowerCase().replace(/^www\./, '');
    const isMlStore =
      matchedStore.id === 'mercadolivre' ||
      cleanDomain.includes('mercadolivre.') ||
      cleanDomain.includes('mercadolibre.');

    let convertedUrl = buildAffiliateUrl(cleanProductUrl, matchedStore);
    let usedMlLinkBuilder = isOfficialMlShortUrl(convertedUrl);

    if (isMlStore && !usedMlLinkBuilder) {
      const cachedShort = getCachedMlShortUrl(cleanProductUrl);
      if (cachedShort) {
        convertedUrl = cachedShort;
        usedMlLinkBuilder = true;
      } else if (isMlSessionConnected()) {
        try {
          let gen = await generateMlAffiliateLinkWithSession(cleanProductUrl);
          if (!gen.ok || !gen.shortUrl) {
            gen = await generateMlAffiliateLinkWithSession(cleanProductUrl, {bypassCache: true});
          }
          if (gen.ok && gen.shortUrl) {
            convertedUrl = gen.shortUrl;
            usedMlLinkBuilder = true;
          }
        } catch {
          // Handled below by official shortlink check
        }
      }

      if (!isOfficialMlShortUrl(convertedUrl)) {
        return null;
      }
    }

    return {
      storeId: matchedStore.id,
      storeName: matchedStore.name,
      originalUrl: rawUrl,
      resolvedUrl: cleanProductUrl,
      convertedUrl,
      usedMlLinkBuilder,
    };
  }

  async function convertGroupPromoMessageWithAffiliates(
    rawText: string,
    options?: {
      replaceCompetitorInvites?: boolean;
      appendFooter?: boolean;
      sourceName?: string;
    },
  ): Promise<{
    convertedMessage: string;
    baseMessageWithoutFooter: string;
    convertedLinks: WhatsappMirrorConvertedLink[];
    unmatchedUrls: string[];
  }> {
    const state = getState();
    const replaceCompetitorInvites = options?.replaceCompetitorInvites !== false;
    const appendFooter = options?.appendFooter !== false;

    const urlRegex = /https?:\/\/[^\s<>"'\])]+/gi;
    const rawMatches = rawText.match(urlRegex) || [];
    const uniqueUrls: string[] = [];
    const seen = new Set<string>();

    for (const m of rawMatches) {
      const cleaned = m.replace(/[.,;!?)]+$/, '');
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      uniqueUrls.push(cleaned);
    }

    const hintTitle = extractHintTitleFromPromoMessage(rawText);
    const replacements = new Map<string, string>();
    const convertedLinks: WhatsappMirrorConvertedLink[] = [];
    const unmatchedUrls: string[] = [];
    const ownInviteUrl = String(state.botConfig.whatsappGroupInviteUrl || '').trim();

    await Promise.all(
      uniqueUrls.slice(0, 8).map(async (urlStr) => {
        if (isCompetitorInviteOrChannelUrl(urlStr, state.botConfig.whatsappPhone)) {
          if (replaceCompetitorInvites) {
            replacements.set(urlStr, ownInviteUrl || '');
          }
          return;
        }

        const converted = await convertSinglePromoUrlToUserAffiliate(urlStr, hintTitle);
        if (converted) {
          replacements.set(urlStr, converted.convertedUrl);
          convertedLinks.push(converted);
        } else {
          unmatchedUrls.push(urlStr);
          if (replaceCompetitorInvites && isBlockedOrUnwrappedCompetitorUrl(urlStr)) {
            replacements.set(urlStr, '');
          }
        }
      }),
    );

    let rewritten = rawText;
    const sortedKeys = Array.from(replacements.keys()).sort((a, b) => b.length - a.length);
    for (const orig of sortedKeys) {
      const nextVal = replacements.get(orig) ?? '';
      rewritten = rewritten.split(orig).join(nextVal);
    }

    if (replaceCompetitorInvites) {
      rewritten = stripCompetitorBrandingLines(rewritten, options?.sourceName);
    } else {
      rewritten = rewritten.replace(/\n{3,}/g, '\n\n').trim();
    }

    const baseMessageWithoutFooter = rewritten.trim();
    const convertedMessage = applyMirrorFooter(baseMessageWithoutFooter, appendFooter, state);

    return {
      convertedMessage,
      baseMessageWithoutFooter,
      convertedLinks,
      unmatchedUrls,
    };
  }

  /**
   * Resolves a fallback product image strictly from the exact converted product URL's own page metadata.
   * Never searches unrelated catalog/announcedDeals by generic keywords so a mismatched photo
   * (e.g. a Ryzen CPU photo on a gamepad offer) can never be attached to a mirrored message.
   */
  async function resolveFallbackProductImageForMirror(
    convertedLinks: WhatsappMirrorConvertedLink[],
    ownerMessageId: string,
  ): Promise<IncomingWhatsappMediaBuffer | null> {
    const primaryLink = convertedLinks[0];
    if (!primaryLink?.resolvedUrl) return null;

    try {
      const meta = await extractProductMetadataFromAnyUrl(primaryLink.resolvedUrl);
      if (meta.imageUrl) {
        const directImg = await fetchSafeWhatsappImage(meta.imageUrl);
        if (directImg) {
          return {
            buffer: Buffer.from(directImg.buffer),
            mimetype: directImg.mimetype,
            ownerMessageId,
          };
        }
      }
    } catch {
      // Non-fatal: prefer text-only over attaching a potentially mismatched product photo
    }

    return null;
  }

  function updateWhatsappMirrorLogEntry(
    entryId: string,
    patch: Partial<WhatsappMirrorLogEntry>,
  ) {
    const state = getState();
    const current = Array.isArray(state.whatsappMirrorLog) ? state.whatsappMirrorLog : [];
    const idx = current.findIndex((e) => e.id === entryId);
    if (idx === -1) return;
    current[idx] = {...current[idx], ...patch};
    state.whatsappMirrorLog = [...current];
    saveState(state);
    broadcast('whatsappMirrorLog:synced', state.whatsappMirrorLog);
  }

  function prependWhatsappMirrorLogEntry(entry: WhatsappMirrorLogEntry) {
    const state = getState();
    const current = Array.isArray(state.whatsappMirrorLog) ? state.whatsappMirrorLog : [];
    state.whatsappMirrorLog = [entry, ...current].slice(0, 50);
    saveState(state);
    broadcast('whatsappMirrorLog:synced', state.whatsappMirrorLog);
  }

  async function upgradeMlUrlsInTextToOfficialShortlinks(text: string): Promise<{
    text: string;
    hasUnconvertedMlUrl: boolean;
  }> {
    const mlUrlRegex =
      /https?:\/\/(?:www\.|produto\.|lista\.|ofertas\.)?mercadolivre\.com\.br\/[^\s<>"'\])]+/gi;
    const matches = Array.from(new Set(text.match(mlUrlRegex) || []));
    if (matches.length === 0) {
      return {text, hasUnconvertedMlUrl: false};
    }

    let updatedText = text;
    let hasUnconvertedMlUrl = false;

    for (const rawMatch of matches) {
      const cleanMatch = rawMatch.replace(/[.,;:!?)]+$/, '');
      if (isOfficialMlShortUrl(cleanMatch)) continue;

      let shortUrl = getCachedMlShortUrl(cleanMatch);
      if (!shortUrl && isMlSessionConnected()) {
        try {
          const gen = await generateMlAffiliateLinkWithSession(cleanMatch);
          if (gen.ok && gen.shortUrl) {
            shortUrl = gen.shortUrl;
          }
        } catch {
          // Handled below
        }
      }

      if (shortUrl && isOfficialMlShortUrl(shortUrl)) {
        updatedText = updatedText.split(cleanMatch).join(shortUrl);
      } else {
        hasUnconvertedMlUrl = true;
      }
    }

    return {text: updatedText, hasUnconvertedMlUrl};
  }

  async function dispatchMirroredPromoToWhatsappGroup(opts: {
    mirrorEntryId: string;
    sourceMessageId: string;
    message: string;
    baseMessageWithoutFooter?: string;
    appendFooter?: boolean;
    imageBuffer?: Buffer | null;
    imageMimetype?: string | null;
    mediaOwnerMessageId?: string | null;
  }): Promise<boolean> {
    const state = getState();
    const groupJid = String(state.botConfig.whatsappGroupJid || '').trim();
    const groupName = (state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027').trim();
    const parsedWebhook = parseSafePublicWebhookUrl(state.botConfig.whatsappWebhookUrl || '');

    // Dynamically re-apply the latest template footer at send time so edits take effect immediately
    const effectiveMessage =
      opts.baseMessageWithoutFooter !== undefined
        ? applyMirrorFooter(opts.baseMessageWithoutFooter, opts.appendFooter !== false, state)
        : opts.message;
    if (effectiveMessage !== opts.message) {
      updateWhatsappMirrorLogEntry(opts.mirrorEntryId, {convertedMessage: effectiveMessage});
    }

    // Pre-send validation #1: guarantee strictly 1 offer per dispatched message (no stacked captions)
    const preSendCheck = validateSingleOfferMirroredMessage(effectiveMessage);
    if (!preSendCheck.valid) {
      const reason = preSendCheck.reason || 'Validação pré-envio reprovada (múltiplas ofertas).';
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Mirror Pre-Send Guard] Bloqueado (${opts.sourceMessageId}): ${reason}`,
      );
      updateWhatsappMirrorLogEntry(opts.mirrorEntryId, {
        status: 'failed',
        detail: `Bloqueado antes do envio: ${reason}`,
      });
      return false;
    }

    // Pre-send validation #2: verify attached media strictly belongs to the exact same messageId
    let verifiedImageBuffer: Buffer | null = null;
    let verifiedImageMimetype: string | null = null;
    if (opts.imageBuffer && Buffer.isBuffer(opts.imageBuffer) && opts.imageBuffer.length >= 300) {
      if (opts.mediaOwnerMessageId && opts.mediaOwnerMessageId === opts.sourceMessageId) {
        verifiedImageBuffer = Buffer.from(opts.imageBuffer);
        verifiedImageMimetype = opts.imageMimetype || 'image/jpeg';
      } else {
        console.warn(
          `[${formatBrasiliaTimestamp()}] [Mirror Pre-Send Guard] Imagem descartada por divergência de ownerMessageId (${opts.mediaOwnerMessageId || 'none'} !== ${opts.sourceMessageId}).`,
        );
      }
    }

    const upgraded = await upgradeMlUrlsInTextToOfficialShortlinks(effectiveMessage);
    if (upgraded.hasUnconvertedMlUrl) {
      updateWhatsappMirrorLogEntry(opts.mirrorEntryId, {
        status: 'failed',
        detail:
          'Bloqueado: link do Mercado Livre sem prefixo oficial meli.la (verifique a conexão do Gerador Oficial Mercado Livre na aba Lojas & Afiliados)',
      });
      return false;
    }

    const {message: messageToSend, periodKeyToCommit} = applyFirstPeriodGreeting(upgraded.text);

    let waSentOk = false;
    let waDetail = '';

    if (canAutoHealWhatsappDirect() && groupJid) {
      const directRes = await sendWhatsappDirectToGroup(groupJid, messageToSend, {
        imageBuffer: verifiedImageBuffer,
        imageMimetype: verifiedImageMimetype,
      });
      waSentOk = directRes.ok;
      waDetail = directRes.ok
        ? directRes.withImage
          ? `Enviado com imagem para "${groupName}"`
          : `Enviado para "${groupName}"`
        : directRes.detail;
    } else if (parsedWebhook) {
      try {
        const resp = await fetch(parsedWebhook.toString(), {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            event: 'megaachados027.group_mirror_forward',
            targetType: 'group',
            groupName,
            groupJid,
            sourceMessageId: opts.sourceMessageId,
            message: messageToSend,
            timestamp: new Date().toISOString(),
          }),
        });
        waSentOk = resp.ok;
        waDetail = resp.ok
          ? `Enviado via Webhook (HTTP ${resp.status})`
          : `Webhook retornou HTTP ${resp.status}`;
      } catch (err) {
        waDetail = err instanceof Error ? err.message : 'Erro ao enviar via Webhook';
      }
    }

    const tgResult = await sendToConfiguredTelegramGroup(state.botConfig, {
      text: messageToSend,
      imageBuffer: verifiedImageBuffer,
      imageMimetype: verifiedImageMimetype,
      contextLabel: 'mirror',
    });

    const anySent = waSentOk || Boolean(tgResult?.ok);
    const detailParts = [waDetail, tgResult?.detail].filter(Boolean);
    const combinedDetail =
      detailParts.join(' • ') ||
      'Grupo oficial de destino não vinculado ou WhatsApp desconectado.';

    if (anySent) {
      commitPeriodGreetingSent(periodKeyToCommit);
      updateWhatsappMirrorLogEntry(opts.mirrorEntryId, {
        status: 'sent',
        detail: combinedDetail,
      });
      return true;
    }

    updateWhatsappMirrorLogEntry(opts.mirrorEntryId, {
      status: 'failed',
      detail: combinedDetail,
    });
    return false;
  }

  function enqueueMirroredPromoMessage(opts: {
    sourceType?: 'group' | 'channel' | 'manual';
    sourceGroupJid: string;
    sourceGroupName: string;
    sourceMessageId?: string;
    originalSnippet: string;
    convertedMessage: string;
    baseMessageWithoutFooter?: string;
    appendFooter?: boolean;
    convertedLinks: WhatsappMirrorConvertedLink[];
    imageBuffer?: Buffer | null;
    imageMimetype?: string | null;
    mediaOwnerMessageId?: string | null;
  }): WhatsappMirrorLogEntry {
    const targetGroupName = (
      getState().botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027'
    ).trim();
    const entryId = `mir-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const effectiveSourceMsgId = String(opts.sourceMessageId || entryId).trim();
    const storesLabel =
      Array.from(new Set(opts.convertedLinks.map((l) => l.storeName))).join(', ') || 'Promoção';
    const sourcePrefix = opts.sourceType === 'channel' ? 'Canal' : 'Espelho';
    const title = `[${sourcePrefix} · ${storesLabel}] ${opts.originalSnippet.slice(0, 65)}`;

    // Defensive Buffer copy & ownership binding so queued media is 100% immutable and tied to this item
    const isolatedImageBuffer =
      opts.imageBuffer && Buffer.isBuffer(opts.imageBuffer) && opts.imageBuffer.length >= 300
        ? Buffer.from(opts.imageBuffer)
        : null;
    const isolatedMediaOwnerId = isolatedImageBuffer
      ? opts.mediaOwnerMessageId || effectiveSourceMsgId
      : null;

    const entry: WhatsappMirrorLogEntry = {
      id: entryId,
      sourceType: opts.sourceType || 'group',
      sourceGroupJid: opts.sourceGroupJid,
      sourceGroupName: opts.sourceGroupName,
      targetGroupName,
      originalSnippet: opts.originalSnippet.slice(0, 140),
      convertedMessage: opts.convertedMessage,
      convertedLinks: opts.convertedLinks,
      hasImage: Boolean(isolatedImageBuffer),
      status: 'queued',
      detail: `Na fila anti-banimento (${WHATSAPP_QUEUE_MIN_DELAY_SEC}s–${WHATSAPP_QUEUE_MAX_DELAY_SEC}s)`,
      createdAt: new Date().toISOString(),
    };

    prependWhatsappMirrorLogEntry(entry);

    if (!whatsappGroupQueueIds.has(entryId)) {
      whatsappGroupQueueIds.add(entryId);
      whatsappGroupQueue.push({
        kind: 'mirror',
        queueKey: entryId,
        mirrorEntryId: entryId,
        sourceMessageId: effectiveSourceMsgId,
        title,
        message: opts.convertedMessage,
        baseMessageWithoutFooter: opts.baseMessageWithoutFooter,
        appendFooter: opts.appendFooter,
        imageBuffer: isolatedImageBuffer,
        imageMimetype: isolatedImageBuffer ? opts.imageMimetype || 'image/jpeg' : null,
        mediaOwnerMessageId: isolatedMediaOwnerId,
      });
      whatsappQueueStatus = {
        ...whatsappQueueStatus,
        pendingCount: whatsappGroupQueue.length,
      };
      broadcastWhatsappQueueStatus();
      void runWhatsappGroupQueueWorker();
    }

    return entry;
  }

  function refreshPendingQueueWithCurrentTemplate(): {
    updatedQueuedMirrors: number;
    updatedForwardLogDeals: number;
    totalUpdated: number;
  } {
    const state = getState();
    const groupName = (state.botConfig.whatsappGroupName || 'Mega Achados 📢').trim();
    let updatedQueuedMirrors = 0;
    let updatedForwardLogDeals = 0;
    let mirrorLogChanged = false;
    let forwardLogChanged = false;

    const mirrorLog = Array.isArray(state.whatsappMirrorLog) ? [...state.whatsappMirrorLog] : [];
    for (let i = 0; i < whatsappGroupQueue.length; i++) {
      const item = whatsappGroupQueue[i];
      if (item.kind === 'mirror' && item.baseMessageWithoutFooter !== undefined) {
        const refreshedMsg = applyMirrorFooter(
          item.baseMessageWithoutFooter,
          item.appendFooter !== false,
          state,
        );
        if (refreshedMsg !== item.message) {
          whatsappGroupQueue[i] = {...item, message: refreshedMsg};
          updatedQueuedMirrors += 1;
          const logIdx = mirrorLog.findIndex((entry) => entry.id === item.mirrorEntryId);
          if (logIdx !== -1) {
            mirrorLog[logIdx] = {
              ...mirrorLog[logIdx],
              targetGroupName: groupName,
              convertedMessage: refreshedMsg,
            };
            mirrorLogChanged = true;
          }
        }
      }
    }

    const dealById = new Map<string, AnnouncedDeal>();
    for (const d of state.announcedDeals || []) {
      dealById.set(d.id, d);
    }
    const forwardLog = Array.isArray(state.groupForwardLog) ? [...state.groupForwardLog] : [];
    for (let i = 0; i < forwardLog.length; i++) {
      const entry = forwardLog[i];
      if (entry.status !== 'ready_for_group') continue;
      const deal = dealById.get(entry.dealId);
      if (!deal) continue;
      const refreshedMsg = buildGroupDealMessage(deal, groupName, state.botConfig);
      if (refreshedMsg !== entry.message || entry.groupName !== groupName) {
        forwardLog[i] = {
          ...entry,
          groupName,
          message: refreshedMsg,
        };
        updatedForwardLogDeals += 1;
        forwardLogChanged = true;
      }
    }

    if (mirrorLogChanged) {
      state.whatsappMirrorLog = mirrorLog;
    }
    if (forwardLogChanged) {
      state.groupForwardLog = forwardLog;
    }
    if (mirrorLogChanged || forwardLogChanged) {
      saveState(state);
      if (forwardLogChanged) {
        broadcast('groupForwardLog:synced', state.groupForwardLog);
      }
      if (mirrorLogChanged) {
        broadcast('whatsappMirrorLog:synced', state.whatsappMirrorLog);
      }
    }
    broadcastWhatsappQueueStatus();

    return {
      updatedQueuedMirrors,
      updatedForwardLogDeals,
      totalUpdated: updatedQueuedMirrors + updatedForwardLogDeals,
    };
  }

  function clearPendingQueue(): {clearedCount: number} {
    const clearedCount = whatsappGroupQueue.length;
    if (clearedCount === 0) {
      broadcastWhatsappQueueStatus();
      return {clearedCount: 0};
    }

    const clearedMirrorIds = new Set<string>();
    for (const item of whatsappGroupQueue) {
      if (item.kind === 'mirror') {
        clearedMirrorIds.add(item.mirrorEntryId);
      }
    }

    whatsappGroupQueue.length = 0;
    whatsappGroupQueueIds.clear();

    const state = getState();
    let mirrorLogChanged = false;
    if (clearedMirrorIds.size > 0 && Array.isArray(state.whatsappMirrorLog)) {
      state.whatsappMirrorLog = state.whatsappMirrorLog.map((entry) => {
        if (clearedMirrorIds.has(entry.id) && entry.status === 'queued') {
          mirrorLogChanged = true;
          return {
            ...entry,
            status: 'skipped',
            detail: 'Removido da fila anti-banimento pelo administrador',
          };
        }
        return entry;
      });
    }

    whatsappQueueStatus = {
      ...whatsappQueueStatus,
      pendingCount: 0,
      nextDelaySec: null,
      nextSendAt: null,
    };

    if (mirrorLogChanged) {
      saveState(state);
      broadcast('whatsappMirrorLog:synced', state.whatsappMirrorLog);
    }
    broadcastWhatsappQueueStatus();

    return {clearedCount};
  }

  function pruneMirrorDedupeMap(now: number) {
    for (const [key, ts] of mirroredPromoDedupeMap.entries()) {
      if (now - ts > MIRROR_DEDUPE_TTL_MS) {
        mirroredPromoDedupeMap.delete(key);
      }
    }
    while (mirroredPromoDedupeMap.size > 2000) {
      const oldestKey = mirroredPromoDedupeMap.keys().next().value;
      if (oldestKey === undefined) break;
      mirroredPromoDedupeMap.delete(oldestKey);
    }
  }

  async function processIncomingMirrorSource(opts: IncomingMirrorJob): Promise<void> {
    const now = Date.now();
    pruneMirrorDedupeMap(now);

    const msgDedupeKey = `msgid:${opts.sourceJid}:${opts.messageId}`;
    if (mirroredPromoDedupeMap.has(msgDedupeKey)) return;
    mirroredPromoDedupeMap.set(msgDedupeKey, now);

    const rawIncomingText = String(opts.text || '').trim();
    if (!rawIncomingText) return;
    if (opts.onlyWithConvertedAffiliateLink && !/https?:\/\//i.test(rawIncomingText)) {
      return;
    }

    // Split multi-offer digest messages into isolated single-offer blocks before processing
    const {blocks: offerBlocks, wasSplit} = splitMultiOfferPromoMessage(rawIncomingText);
    if (offerBlocks.length === 0) return;

    // Download the incoming WhatsApp media immediately (strictly in-memory Buffer bound to opts.messageId)
    // ONLY when the message represents a single offer — if the source message bundled multiple offers,
    // we never copy a single ambiguous image onto multiple unrelated products.
    let nativeIncomingMedia: IncomingWhatsappMediaBuffer | null = null;
    if (opts.preserveImage !== false && opts.hasImage && !wasSplit) {
      const downloaded = await opts.downloadImage();
      if (downloaded && downloaded.ownerMessageId === opts.messageId) {
        nativeIncomingMedia = {
          buffer: Buffer.from(downloaded.buffer),
          mimetype: downloaded.mimetype,
          ownerMessageId: opts.messageId,
        };
      }
    }

    if (wasSplit) {
      console.log(
        `[${formatBrasiliaTimestamp()}] [Mirror] Mensagem ${opts.messageId} continha ${offerBlocks.length} ofertas agrupadas — separando em envios individuais isolados.`,
      );
    }

    for (let blockIdx = 0; blockIdx < offerBlocks.length; blockIdx++) {
      const isolatedBlockText = offerBlocks[blockIdx];
      const isolatedOfferId = wasSplit ? `${opts.messageId}#offer-${blockIdx + 1}` : opts.messageId;

      if (opts.onlyWithConvertedAffiliateLink && !/https?:\/\//i.test(isolatedBlockText)) {
        continue;
      }

      const conversion = await convertGroupPromoMessageWithAffiliates(isolatedBlockText, {
        replaceCompetitorInvites: opts.replaceCompetitorInvites,
        appendFooter: opts.appendFooter,
        sourceName: opts.sourceName,
      });

      if (opts.onlyWithConvertedAffiliateLink && conversion.convertedLinks.length === 0) {
        continue;
      }

      const validation = validateSingleOfferMirroredMessage(conversion.convertedMessage);
      if (!validation.valid) {
        console.warn(
          `[${formatBrasiliaTimestamp()}] [Mirror] Bloco ${isolatedOfferId} descartado na validação: ${validation.reason}`,
        );
        continue;
      }

      const promoFingerprint =
        conversion.convertedLinks.length > 0
          ? `urls:${conversion.convertedLinks
              .map((l) => l.resolvedUrl.toLowerCase())
              .sort()
              .join('|')}`
          : `txt:${conversion.convertedMessage.slice(0, 120).toLowerCase()}`;
      if (mirroredPromoDedupeMap.has(promoFingerprint)) {
        continue;
      }
      mirroredPromoDedupeMap.set(promoFingerprint, Date.now());

      let offerMedia: IncomingWhatsappMediaBuffer | null = null;
      if (opts.preserveImage !== false) {
        if (!wasSplit && nativeIncomingMedia && nativeIncomingMedia.ownerMessageId === opts.messageId) {
          offerMedia = {
            buffer: Buffer.from(nativeIncomingMedia.buffer),
            mimetype: nativeIncomingMedia.mimetype,
            ownerMessageId: isolatedOfferId,
          };
        } else if (conversion.convertedLinks.length > 0) {
          offerMedia = await resolveFallbackProductImageForMirror(
            conversion.convertedLinks,
            isolatedOfferId,
          );
        }
      }

      const firstLine =
        conversion.convertedMessage
          .split('\n')
          .map((l) => l.trim())
          .find((l) => l.length > 3) || isolatedBlockText.trim();

      enqueueMirroredPromoMessage({
        sourceType: opts.sourceType,
        sourceGroupJid: opts.sourceJid,
        sourceGroupName: opts.sourceName,
        sourceMessageId: isolatedOfferId,
        originalSnippet: firstLine,
        convertedMessage: conversion.convertedMessage,
        baseMessageWithoutFooter: conversion.baseMessageWithoutFooter,
        appendFooter: opts.appendFooter,
        convertedLinks: conversion.convertedLinks,
        imageBuffer: offerMedia?.buffer || null,
        imageMimetype: offerMedia?.mimetype || null,
        mediaOwnerMessageId: offerMedia?.ownerMessageId || null,
      });
    }
  }

  async function drainMirrorIngressQueue(): Promise<void> {
    if (isMirrorIngressRunning) return;
    isMirrorIngressRunning = true;
    try {
      while (mirrorIngressQueue.length > 0) {
        const nextJob = mirrorIngressQueue.shift();
        if (!nextJob) break;
        const ingressKey = `${nextJob.sourceJid}:${nextJob.messageId}`;
        mirrorIngressQueuedIds.delete(ingressKey);
        try {
          await processIncomingMirrorSource(nextJob);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          console.warn(
            `[${formatBrasiliaTimestamp()}] [Mirror Ingress] Falha ao processar mensagem ${nextJob.messageId}: ${errMsg}`,
          );
        }
      }
    } finally {
      isMirrorIngressRunning = false;
      if (mirrorIngressQueue.length > 0) {
        void drainMirrorIngressQueue();
      }
    }
  }

  function enqueueMirrorIngressJob(job: IncomingMirrorJob): void {
    const ingressKey = `${job.sourceJid}:${job.messageId}`;
    if (mirrorIngressQueuedIds.has(ingressKey)) return;
    if (mirroredPromoDedupeMap.has(`msgid:${ingressKey}`)) return;
    // Cap backlog to prevent unbounded memory growth during massive reconnect history bursts
    if (mirrorIngressQueue.length >= 60) {
      const dropped = mirrorIngressQueue.shift();
      if (dropped) {
        mirrorIngressQueuedIds.delete(`${dropped.sourceJid}:${dropped.messageId}`);
      }
    }
    mirrorIngressQueuedIds.add(ingressKey);
    mirrorIngressQueue.push(job);
    void drainMirrorIngressQueue();
  }

  async function handleIncomingGroupMessageForMirror(
    msg: IncomingWhatsappGroupMessage,
  ): Promise<void> {
    const state = getState();
    if (!state.botConfig.enabled || !isWithinBotSchedule(state.botConfig)) {
      return;
    }
    const cfg = state.botConfig.whatsappGroupMirror || DEFAULT_WHATSAPP_GROUP_MIRROR_CONFIG;
    if (!cfg.enabled || !Array.isArray(cfg.sourceGroups) || cfg.sourceGroups.length === 0) {
      return;
    }

    const targetGroupJid = String(state.botConfig.whatsappGroupJid || '').trim();
    if (targetGroupJid && msg.groupJid === targetGroupJid) return;

    let sourceMatch = cfg.sourceGroups.find((g) => g.jid === msg.groupJid);
    if (!sourceMatch && cfg.sourceGroups.some((g) => isPendingMirrorJid(g.jid))) {
      const incomingSubject = getWhatsappGroupSubjectFromCache(msg.groupJid);
      if (incomingSubject) {
        const pendingIdx = cfg.sourceGroups.findIndex(
          (g) => isPendingMirrorJid(g.jid) && mirrorNamesMatch(g.subject, incomingSubject),
        );
        if (pendingIdx >= 0) {
          const updatedSourceGroups = cfg.sourceGroups.map((g, idx) =>
            idx === pendingIdx ? {jid: msg.groupJid, subject: incomingSubject.slice(0, 120)} : g,
          );
          state.botConfig = {
            ...state.botConfig,
            whatsappGroupMirror: {
              ...cfg,
              sourceGroups: updatedSourceGroups,
            },
          };
          saveState(state);
          broadcast('bot:updated', state.botConfig);
          sourceMatch = updatedSourceGroups[pendingIdx];
          console.log(
            `[${formatBrasiliaTimestamp()}] [MirrorSync] Grupo vinculado por nome exato ao receber mensagem: "${sourceMatch.subject}" -> ${sourceMatch.jid}`,
          );
        }
      }
    }
    if (!sourceMatch) return;

    enqueueMirrorIngressJob({
      sourceType: 'group',
      sourceJid: sourceMatch.jid,
      sourceName: sourceMatch.subject || sourceMatch.jid,
      messageId: msg.messageId,
      text: msg.text,
      hasImage: msg.hasImage,
      downloadImage: msg.downloadImage,
      onlyWithConvertedAffiliateLink: cfg.onlyWithConvertedAffiliateLink,
      replaceCompetitorInvites: cfg.replaceCompetitorInvites,
      appendFooter: cfg.appendFooter,
      preserveImage: cfg.preserveImage !== false,
    });
  }

  async function handleIncomingChannelMessageForMirror(
    msg: IncomingWhatsappChannelMessage,
  ): Promise<void> {
    const state = getState();
    if (!state.botConfig.enabled || !isWithinBotSchedule(state.botConfig)) {
      return;
    }
    const cfg = state.botConfig.whatsappChannelMirror || DEFAULT_WHATSAPP_CHANNEL_MIRROR_CONFIG;
    if (!cfg.enabled || !Array.isArray(cfg.sourceChannels) || cfg.sourceChannels.length === 0) {
      return;
    }

    let sourceMatch = cfg.sourceChannels.find((ch) => ch.jid === msg.channelJid);
    if (
      !sourceMatch &&
      msg.channelName &&
      msg.channelName !== msg.channelJid &&
      cfg.sourceChannels.some((ch) => isPendingMirrorJid(ch.jid))
    ) {
      const pendingIdx = cfg.sourceChannels.findIndex(
        (ch) => isPendingMirrorJid(ch.jid) && mirrorNamesMatch(ch.name, msg.channelName),
      );
      if (pendingIdx >= 0) {
        const updatedSourceChannels = cfg.sourceChannels.map((ch, idx) =>
          idx === pendingIdx
            ? {...ch, jid: msg.channelJid, name: msg.channelName!.slice(0, 120)}
            : ch,
        );
        state.botConfig = {
          ...state.botConfig,
          whatsappChannelMirror: {
            ...cfg,
            sourceChannels: updatedSourceChannels,
          },
        };
        saveState(state);
        broadcast('bot:updated', state.botConfig);
        sourceMatch = updatedSourceChannels[pendingIdx];
        console.log(
          `[${formatBrasiliaTimestamp()}] [MirrorSync] Canal vinculado por nome exato ao receber post: "${sourceMatch.name}" -> ${sourceMatch.jid}`,
        );
      }
    }
    if (!sourceMatch) return;

    enqueueMirrorIngressJob({
      sourceType: 'channel',
      sourceJid: sourceMatch.jid,
      sourceName: sourceMatch.name || msg.channelName || sourceMatch.jid,
      messageId: msg.messageId,
      text: msg.text,
      hasImage: msg.hasImage,
      downloadImage: msg.downloadImage,
      onlyWithConvertedAffiliateLink: cfg.onlyWithConvertedAffiliateLink,
      replaceCompetitorInvites: cfg.replaceCompetitorInvites,
      appendFooter: cfg.appendFooter,
      preserveImage: cfg.preserveImage !== false,
    });
  }

  async function buildGroupCouponsDigestMessage(
    coupons: StoreCoupon[],
    groupName: string,
  ): Promise<string> {
    const activeCoupons = coupons.filter((c) => c.active && c.code && c.code.trim().length >= 3);
    const byStore = new Map<string, StoreCoupon[]>();
    for (const coupon of activeCoupons) {
      const list = byStore.get(coupon.storeId) || [];
      list.push(coupon);
      byStore.set(coupon.storeId, list);
    }

    const selected: StoreCoupon[] = [];
    let round = 0;
    while (selected.length < 8 && round < 5) {
      let addedInRound = false;
      for (const list of byStore.values()) {
        if (selected.length >= 8) break;
        if (list[round]) {
          selected.push(list[round]);
          addedInRound = true;
        }
      }
      if (!addedInRound) break;
      round += 1;
    }

    const lines: string[] = [
      `🎟️ *CUPONS ATIVOS AGORA · ${groupName}*`,
      `Seleção atualizada a cada 2h para economizar ainda mais:`,
      '',
    ];

    for (const coupon of selected) {
      let targetUrl = coupon.affiliateUrl;
      if (
        coupon.storeId === 'mercadolivre' &&
        !isOfficialMlShortUrl(targetUrl) &&
        isMlSessionConnected()
      ) {
        const cached = getCachedMlShortUrl(targetUrl);
        if (cached) {
          targetUrl = cached;
        } else {
          try {
            const gen = await generateMlAffiliateLinkWithSession(targetUrl);
            if (gen.ok && gen.shortUrl) targetUrl = gen.shortUrl;
          } catch {
            // Keep existing coupon link
          }
        }
      }

      lines.push(`🏷️ *${coupon.storeName}* — ${coupon.discountLabel}`);
      lines.push(`• Cupom: *${coupon.code}*`);
      if (coupon.minPurchaseLabel) {
        lines.push(`• Regra: ${coupon.minPurchaseLabel}`);
      }
      lines.push(`🔗 ${targetUrl}`);
      lines.push('');
    }

    lines.push(`⚡ _Mega Achados 027 · Envio automático de cupons (a cada 2h)_`);
    return lines.join('\n').trim();
  }

  async function forwardCouponsToWhatsappGroup(options?: {
    force?: boolean;
  }): Promise<{ok: boolean; detail: string; couponsCount: number}> {
    const state = getState();
    if (isSendingCouponGroupDigest) {
      return {ok: false, detail: 'Envio de cupons já está em andamento.', couponsCount: 0};
    }
    if (!options?.force && state.botConfig.autoForwardCouponsToGroup === false) {
      return {ok: false, detail: 'Envio automático de cupons está desativado.', couponsCount: 0};
    }

    const groupName = (state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027').trim();
    const groupJid = String(state.botConfig.whatsappGroupJid || '').trim();
    const groupInviteUrl = String(state.botConfig.whatsappGroupInviteUrl || '').trim();
    const senderPhone = String(state.botConfig.whatsappPhone || '').trim();
    const parsedWebhook = parseSafePublicWebhookUrl(state.botConfig.whatsappWebhookUrl || '');
    const hasDirectQrReady = canAutoHealWhatsappDirect() && Boolean(groupJid);
    const hasTelegramReady = isTelegramGroupReady(state.botConfig);

    if (!hasDirectQrReady && !parsedWebhook && !hasTelegramReady) {
      return {
        ok: false,
        detail:
          'Conecte o WhatsApp via QR Code e selecione um Grupo (ou configure Webhook/Telegram) para enviar cupons.',
        couponsCount: 0,
      };
    }

    isSendingCouponGroupDigest = true;
    try {
      const activeCoupons = state.coupons.filter((c) => c.active);
      if (activeCoupons.length === 0) {
        await refreshStoreCoupons();
      }
      const finalCoupons = getState().coupons.filter((c) => c.active);
      if (finalCoupons.length === 0) {
        return {ok: false, detail: 'Nenhum cupom ativo encontrado no momento.', couponsCount: 0};
      }

      const baseMessage = await buildGroupCouponsDigestMessage(finalCoupons, groupName);
      const {message, periodKeyToCommit} = applyFirstPeriodGreeting(baseMessage);
      let sentOk = false;
      let detail = '';

      if (hasDirectQrReady) {
        const directRes = await sendWhatsappDirectToGroup(groupJid, message);
        sentOk = directRes.ok;
        detail = directRes.detail;
      }

      if (!sentOk && parsedWebhook) {
        try {
          const resp = await fetch(parsedWebhook.toString(), {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            signal: AbortSignal.timeout(8000),
            body: JSON.stringify({
              event: 'megaachados027.group_coupons_digest',
              targetType: 'group',
              senderPhone,
              groupName,
              groupJid,
              groupInviteUrl,
              couponsCount: finalCoupons.length,
              message,
              timestamp: new Date().toISOString(),
            }),
          });
          sentOk = resp.ok;
          detail = resp.ok
            ? `Cupons enviados via Webhook (HTTP ${resp.status})`
            : `Webhook retornou HTTP ${resp.status}`;
        } catch (err) {
          detail = err instanceof Error ? `Erro no Webhook: ${err.message}` : 'Erro no Webhook';
        }
      }

      const tgResult = await sendToConfiguredTelegramGroup(state.botConfig, {
        text: message,
        contextLabel: 'coupons',
      });
      if (tgResult) {
        if (tgResult.ok) {
          sentOk = true;
          detail = detail ? `${detail} • ${tgResult.detail}` : tgResult.detail;
        } else {
          detail = detail ? `${detail} • ${tgResult.detail}` : tgResult.detail;
        }
      }

      const nowMs = Date.now();
      const latestState = getState();
      const intervalHours = Math.max(1, Number(latestState.botConfig.couponGroupIntervalHours) || 2);
      if (sentOk) {
        commitPeriodGreetingSent(periodKeyToCommit);
        latestState.botConfig = {
          ...latestState.botConfig,
          lastCouponGroupSentAt: new Date(nowMs).toISOString(),
          nextCouponGroupSendAt: new Date(nowMs + intervalHours * 60 * 60 * 1000).toISOString(),
        };
        const entry: GroupForwardEntry = {
          id: `grp-coupons-${nowMs}`,
          dealId: `coupons-${nowMs}`,
          productName: `Resumo de Cupons Ativos (${Math.min(8, finalCoupons.length)} cupons)`,
          storeName: 'Cupons das Lojas',
          price: 0,
          referencePrice: 0,
          discountPercent: 0,
          affiliateUrl: groupInviteUrl || 'https://megaachados027.app',
          groupName,
          message,
          status: 'webhook_sent',
          createdAt: new Date(nowMs).toISOString(),
          lastAttemptDetail: detail,
        };
        const currentLog = Array.isArray(latestState.groupForwardLog)
          ? latestState.groupForwardLog
          : [];
        latestState.groupForwardLog = [entry, ...currentLog].slice(0, 60);
        saveState(latestState);
        broadcast('botConfig:synced', latestState.botConfig);
        broadcast('groupForwardLog:synced', latestState.groupForwardLog);
      }

      return {
        ok: sentOk,
        detail:
          detail || (sentOk ? 'Cupons enviados no grupo!' : 'Falha ao enviar cupons no grupo.'),
        couponsCount: Math.min(8, finalCoupons.length),
      };
    } finally {
      isSendingCouponGroupDigest = false;
    }
  }

  return {
    getWhatsappQueueStatus,
    broadcastWhatsappQueueStatus,
    getQueueRuntimeMeta,
    enqueueDealIfAbsent,
    dispatchSingleDealToWhatsappGroup,
    requeuePendingGroupDealsOnReady,
    runWhatsappGroupQueueWorker,
    tickWhatsappQueue,
    forwardDealsToWhatsappGroup,
    convertSinglePromoUrlToUserAffiliate,
    convertGroupPromoMessageWithAffiliates,
    resolveFallbackProductImageForMirror,
    updateWhatsappMirrorLogEntry,
    prependWhatsappMirrorLogEntry,
    upgradeMlUrlsInTextToOfficialShortlinks,
    dispatchMirroredPromoToWhatsappGroup,
    enqueueMirroredPromoMessage,
    refreshPendingQueueWithCurrentTemplate,
    clearPendingQueue,
    handleIncomingGroupMessageForMirror,
    handleIncomingChannelMessageForMirror,
    buildGroupCouponsDigestMessage,
    forwardCouponsToWhatsappGroup,
    isSendingCouponGroupDigest: () => isSendingCouponGroupDigest,
  };
}

export type WhatsappDispatchEngine = ReturnType<typeof createWhatsappDispatchEngine>;
