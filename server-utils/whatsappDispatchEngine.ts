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
  canonicalizeShopeeProductUrl,
  containsBlockedShopeeSearchUrl,
  extractHintTitleFromPromoMessage,
  isBlockedOrUnwrappedCompetitorUrl,
  isCompetitorInviteOrChannelUrl,
  isDirectShopeeProductUrl,
  isShopeeSearchUrl,
  normalizeKnownAffiliatePath,
  normalizeShopeeImageUrl,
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
import {
  convertShopeeUrlViaOpenApi,
  fetchShopeeProductImageByItemId,
  isOfficialShopeeAffiliateUrl,
  isShopeeOpenApiConfigured,
} from './shopeeOpenApi.ts';
import {matchConfiguredStore} from './storeCatalogData.ts';
import {
  fetchPromobitUrlValidation,
  verifyAndReconcileDealBeforeQueue,
} from './storeScrapers.ts';
import {isTelegramGroupReady, sendToConfiguredTelegramGroup} from './telegramGroupSender.ts';
import {
  canAutoHealWhatsappDirect,
  ensureWhatsappDirectConnected,
  fetchSafeWhatsappImage,
  forceReconnectWhatsappDirect,
  formatBrasiliaTimestamp,
  getWhatsappDirectStatus,
  getWhatsappGroupSubjectFromCache,
  isSignalOrSenderKeyError,
  isWhatsappDirectConnected,
  isWhatsappDirectReconnecting,
  recoverWhatsappDirectAfterSocketError,
  runWhatsappDirectHealthCheck,
  sendWhatsappDirectToGroup,
  type IncomingWhatsappChannelMessage,
  type IncomingWhatsappGroupMessage,
  type IncomingWhatsappMediaBuffer,
} from './whatsappDirect.ts';
import {
  checkAndReserveProductForPost,
  initPostedProductDedupStore,
  isProductPostedInRedis,
} from './postedProductDedupStore.ts';
import {saveWhatsappMirrorConfigToRedis} from './redisConfigStore.ts';
import {
  DEFAULT_MIRROR_TARGET_GROUP_NAME,
  isPendingMirrorJid,
  isRealWhatsappChannelJid,
  isRealWhatsappGroupJid,
  mirrorNamesMatch,
  normalizeMirrorNameLoose,
} from './whatsappMirrorConfigStore.ts';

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
      enqueuedAtMs: number;
      consecutiveFailures: number;
      telegramAlreadySent?: boolean;
      dedupLockAcquired?: boolean;
      forceAllow?: boolean;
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
      primaryProductUrl?: string;
      fallbackProductUrl?: string;
      storeName?: string;
      imageBuffer?: Buffer | null;
      imageMimetype?: string | null;
      mediaOwnerMessageId?: string | null;
      enqueuedAtMs: number;
      consecutiveFailures: number;
      telegramAlreadySent?: boolean;
      dedupLockAcquired?: boolean;
    };

interface SingleDispatchOutcome {
  whatsappConfigured: boolean;
  whatsappSent: boolean;
  whatsappError?: string;
  whatsappErrorCode?: number | null;
  telegramSent: boolean;
  discardImmediately?: boolean;
  isCryptoGroupError?: boolean;
  dedupBlocked?: boolean;
  dedupLockAcquired?: boolean;
}

const WHATSAPP_QUEUE_MIN_DELAY_SEC = 30;
const WHATSAPP_QUEUE_MAX_DELAY_SEC = 100;
const WHATSAPP_SEND_TIMEOUT_MS = 30_000;
const TELEGRAM_SEND_TIMEOUT_MS = 30_000;
const STAGE_STEP_TIMEOUT_MS = 30_000;
const WHATSAPP_ITEM_TOTAL_TIMEOUT_MS = 75_000;
const QUEUE_WORKER_STUCK_MS = 3 * 60 * 1000;
const MIRROR_INGRESS_JOB_TIMEOUT_MS = 90_000;
const MIRROR_INGRESS_STUCK_MS = 2 * 60 * 1000;
const COUPON_DIGEST_STUCK_MS = 3 * 60 * 1000;
const MAX_CONSECUTIVE_ITEM_FAILURES = 2;
const QUEUE_WATCHDOG_INTERVAL_MS = 2 * 60 * 1000;
const QUEUE_STALL_WITHOUT_WA_SEND_MS = 5 * 60 * 1000;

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
  let mirrorIngressStartedAtMs = 0;
  let activeMirrorIngressToken = 0;

  let isWhatsappQueueWorkerRunning = false;
  let isSendingCurrentItem = false;
  let activeQueueWorkerToken = 0;
  let whatsappQueueWorkerStartedAtMs = 0;
  let whatsappQueueItemStartedAtMs = 0;
  let lastWhatsappQueueDispatchMs = 0;
  let lastWhatsappSuccessfulSendAtMs = 0;
  let queuePendingSinceMs = 0;
  let lastPendingGroupRequeueMs = 0;
  let consecutiveWhatsappQueueFailures = 0;
  let isSendingCouponGroupDigest = false;
  let couponDigestStartedAtMs = 0;
  let isQueueWatchdogRunning = false;
  let queueWatchdogStartedAtMs = 0;
  let queueWatchdogInterval: ReturnType<typeof setInterval> | null = null;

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

  initPostedProductDedupStore();

  function rollWhatsappQueueDelaySec(): number {
    return (
      WHATSAPP_QUEUE_MIN_DELAY_SEC +
      Math.floor(Math.random() * (WHATSAPP_QUEUE_MAX_DELAY_SEC - WHATSAPP_QUEUE_MIN_DELAY_SEC + 1))
    );
  }

  function raceWithSendTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timeout (${Math.round(timeoutMs / 1000)}s) excedido em ${label}`));
      }, timeoutMs);
      promise.then(
        (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }

  function markQueueHasPendingItem(nowMs = Date.now()) {
    if (whatsappGroupQueue.length > 0 && queuePendingSinceMs === 0) {
      queuePendingSinceMs = nowMs;
    } else if (whatsappGroupQueue.length === 0) {
      queuePendingSinceMs = 0;
    }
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
      mirrorIngressPendingCount: mirrorIngressQueue.length,
      isMirrorIngressRunning,
      isProcessing: whatsappQueueStatus.isProcessing,
      isSending: isSendingCurrentItem,
      isWorkerRunning: isWhatsappQueueWorkerRunning,
      workerStartedAtMs: whatsappQueueWorkerStartedAtMs,
      itemStartedAtMs: whatsappQueueItemStartedAtMs,
      lastDispatchMs: lastWhatsappQueueDispatchMs,
      lastWhatsappSuccessfulSendAtMs,
      queuePendingSinceMs,
      lastSentAt: whatsappQueueStatus.lastSentAt,
      isSendingCouponGroupDigest,
    };
  }

  function enqueueDealIfAbsent(deal: AnnouncedDeal, entryId: string): boolean {
    if (whatsappGroupQueueIds.has(deal.id)) return false;
    const nowMs = Date.now();
    whatsappGroupQueueIds.add(deal.id);
    whatsappGroupQueue.push({
      kind: 'deal',
      queueKey: deal.id,
      deal,
      entryId,
      enqueuedAtMs: nowMs,
      consecutiveFailures: 0,
      telegramAlreadySent: false,
    });
    markQueueHasPendingItem(nowMs);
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
    options?: {
      skipTelegram?: boolean;
      attemptNumber?: number;
      dedupLockAcquired?: boolean;
      forceAllow?: boolean;
    },
  ): Promise<SingleDispatchOutcome> {
    const state = getState();
    const groupName = (state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027').trim();
    const groupJid = String(state.botConfig.whatsappGroupJid || '').trim();
    const groupInviteUrl = String(state.botConfig.whatsappGroupInviteUrl || '').trim();
    const senderPhone = String(state.botConfig.whatsappPhone || '').trim();
    const parsedWebhook = parseSafePublicWebhookUrl(state.botConfig.whatsappWebhookUrl || '');
    const attemptNumber = options?.attemptNumber ?? 1;

    let effectiveDeal = state.announcedDeals.find((item) => item.id === deal.id) || deal;

    // 1. Confirm live BuyBox price (for Amazon BR), product existence, and coherent installments before sending
    try {
      const matchedStoreForVerify =
        state.stores.find((s) => s.id === effectiveDeal.storeId) || null;
      const verification = await raceWithSendTimeout(
        verifyAndReconcileDealBeforeQueue(effectiveDeal, {
          bypassCache: true,
          store: matchedStoreForVerify,
        }),
        18_000,
        'verificação pré-envio da oferta',
      );
      if (!verification.valid || !verification.deal) {
        state.announcedDeals = state.announcedDeals.filter((item) => item.id !== effectiveDeal.id);
        state.groupForwardLog = (state.groupForwardLog || []).filter(
          (e) => e.id !== entryId && e.dealId !== effectiveDeal.id,
        );
        saveState(state);
        broadcast('announcedDeals:synced', state.announcedDeals);
        broadcast('groupForwardLog:synced', state.groupForwardLog);
        return {
          whatsappConfigured: Boolean(groupJid || parsedWebhook),
          whatsappSent: false,
          whatsappError: 'Oferta inválida ou expirada antes do envio.',
          telegramSent: Boolean(options?.skipTelegram),
          discardImmediately: true,
        };
      }

      effectiveDeal = verification.deal;
      if (matchedStoreForVerify && effectiveDeal.rawUrl) {
        const isAmazonDeal =
          effectiveDeal.storeId === 'amazon' || /amazon\.com\.br/i.test(effectiveDeal.rawUrl);
        if (isAmazonDeal) {
          effectiveDeal = {
            ...effectiveDeal,
            affiliateUrl: buildAffiliateUrl(effectiveDeal.rawUrl, matchedStoreForVerify),
          };
        }
      }
      const verifiedDealIdx = state.announcedDeals.findIndex((item) => item.id === effectiveDeal.id);
      if (verifiedDealIdx !== -1) {
        state.announcedDeals[verifiedDealIdx] = {
          ...state.announcedDeals[verifiedDealIdx],
          ...effectiveDeal,
        };
        broadcast('announcedDeals:synced', state.announcedDeals);
      }
    } catch (verifyErr) {
      const verifyMsg = verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
      console.warn(
        `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] Aviso na verificação pré-envio de "${effectiveDeal.productName}" (prosseguindo com dados atuais): ${verifyMsg}`,
      );
    }

    // 2. Verify and auto-heal the product image (never allow image download error/timeout to crash or hang queue!)
    let verifiedImage: {imageUrl: string; buffer: Buffer; mimetype: string} | null = null;
    try {
      verifiedImage = await raceWithSendTimeout(
        resolveVerifiedImageForDeal(effectiveDeal),
        12_000,
        'download de imagem da oferta',
      );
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
    } catch (imgErr) {
      const imgMsg = imgErr instanceof Error ? imgErr.message : String(imgErr);
      console.warn(
        `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] Falha/timeout ao baixar imagem de "${effectiveDeal.productName}" (enviando sem imagem): ${imgMsg}`,
      );
      verifiedImage = null;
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
          let gen = await raceWithSendTimeout(
            generateMlAffiliateLinkWithSession(sourceUrl),
            10_000,
            'geração de link curto ML',
          );
          if ((!gen.ok || !gen.shortUrl) && effectiveDeal.affiliateUrl !== sourceUrl) {
            gen = await raceWithSendTimeout(
              generateMlAffiliateLinkWithSession(effectiveDeal.affiliateUrl, {bypassCache: true}),
              10_000,
              'geração de link curto ML (bypass)',
            );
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

    if (
      effectiveDeal.storeId === 'shopee' &&
      !isOfficialShopeeAffiliateUrl(effectiveDeal.affiliateUrl) &&
      isShopeeOpenApiConfigured()
    ) {
      const shopeeStore = state.stores.find((s) => s.id === 'shopee');
      try {
        const converted = await raceWithSendTimeout(
          convertShopeeUrlViaOpenApi(effectiveDeal.rawUrl || effectiveDeal.affiliateUrl, shopeeStore),
          10_000,
          'geração de link de afiliado Shopee',
        );
        if (converted?.affiliateUrl && !containsBlockedShopeeSearchUrl(converted.affiliateUrl)) {
          effectiveDeal = {
            ...effectiveDeal,
            rawUrl: converted.rawUrl || effectiveDeal.rawUrl,
            affiliateUrl: converted.affiliateUrl,
            imageUrl: effectiveDeal.imageUrl || converted.imageUrl || effectiveDeal.imageUrl,
          };
          const idx = state.announcedDeals.findIndex((item) => item.id === effectiveDeal.id);
          if (idx !== -1) {
            state.announcedDeals[idx] = {
              ...state.announcedDeals[idx],
              rawUrl: effectiveDeal.rawUrl,
              affiliateUrl: effectiveDeal.affiliateUrl,
              imageUrl: effectiveDeal.imageUrl,
            };
            broadcast('announcedDeals:synced', state.announcedDeals);
          }
        }
      } catch {
        // Keep existing direct product URL if Shopee Open API fails transiently
      }
    }

    const isUnshortenedMlDeal =
      effectiveDeal.storeId === 'mercadolivre' &&
      !isOfficialMlShortUrl(effectiveDeal.affiliateUrl);

    const baseMessage = buildGroupDealMessage(effectiveDeal, groupName, state.botConfig);
    if (
      containsBlockedShopeeSearchUrl(effectiveDeal.rawUrl) ||
      containsBlockedShopeeSearchUrl(effectiveDeal.affiliateUrl) ||
      containsBlockedShopeeSearchUrl(baseMessage)
    ) {
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Shopee Pre-Send Guard] Envio bloqueado e descartado (${effectiveDeal.productName}): link de pesquisa /search detectado.`,
      );
      state.announcedDeals = state.announcedDeals.filter((item) => item.id !== effectiveDeal.id);
      state.groupForwardLog = (state.groupForwardLog || []).filter(
        (e) => e.id !== entryId && e.dealId !== effectiveDeal.id,
      );
      saveState(state);
      broadcast('announcedDeals:synced', state.announcedDeals);
      broadcast('groupForwardLog:synced', state.groupForwardLog);
      return {
        whatsappConfigured: Boolean(groupJid || parsedWebhook),
        whatsappSent: false,
        whatsappError: 'Bloqueado: link de pesquisa da Shopee (/search?keyword=...).',
        telegramSent: Boolean(options?.skipTelegram),
        discardImmediately: true,
      };
    }

    let dedupLockAcquired = Boolean(options?.dedupLockAcquired);
    if (!isUnshortenedMlDeal && !dedupLockAcquired) {
      const atomicLock = await checkAndReserveProductForPost({
        url: effectiveDeal.rawUrl,
        fallbackUrl: effectiveDeal.affiliateUrl,
        store: effectiveDeal.storeId || effectiveDeal.storeName,
        title: effectiveDeal.productName,
        forceAllow: Boolean(options?.forceAllow),
      });
      if (!atomicLock.allowed) {
        state.groupForwardLog = (state.groupForwardLog || []).filter(
          (e) => e.id !== entryId && e.dealId !== effectiveDeal.id,
        );
        saveState(state);
        broadcast('groupForwardLog:synced', state.groupForwardLog);
        return {
          whatsappConfigured: Boolean(groupJid || parsedWebhook),
          whatsappSent: false,
          whatsappError: `BLOQUEADA (duplicada no Redis: ${atomicLock.redisKey || 'n/a'})`,
          telegramSent: false,
          discardImmediately: true,
          dedupBlocked: true,
        };
      }
      dedupLockAcquired = true;
    }

    const {message, periodKeyToCommit} = applyFirstPeriodGreeting(baseMessage);
    let status: GroupForwardEntry['status'] = 'ready_for_group';
    const hasDirectQrReady = canAutoHealWhatsappDirect() && Boolean(groupJid);
    const whatsappConfigured = hasDirectQrReady || Boolean(parsedWebhook);
    let waSentOk = false;
    let waErrorMsg = '';
    let waErrorCode: number | null = null;
    let lastAttemptDetail = isUnshortenedMlDeal
      ? 'Aguardando prefixo oficial meli.la (verifique a conexão do Gerador Oficial Mercado Livre na aba Lojas & Afiliados)'
      : hasDirectQrReady
        ? undefined
        : parsedWebhook
          ? undefined
          : canAutoHealWhatsappDirect()
            ? 'WhatsApp conectado via QR Code — selecione o Grupo no painel acima para envio automático'
            : 'Pronto na fila do grupo (conecte o WhatsApp via QR Code ou Webhook para envio automático)';

    let waIsCryptoGroupError = false;
    if (!isUnshortenedMlDeal && hasDirectQrReady) {
      try {
        const directRes = await raceWithSendTimeout(
          sendWhatsappDirectToGroup(groupJid, message, {
            imageUrl: verifiedImage?.imageUrl || effectiveDeal.imageUrl,
            imageBuffer: verifiedImage?.buffer,
            imageMimetype: verifiedImage?.mimetype,
          }),
          WHATSAPP_SEND_TIMEOUT_MS,
          `sendMessage WhatsApp ("${effectiveDeal.productName.slice(0, 50)}")`,
        );
        if (directRes.ok) {
          waSentOk = true;
          status = 'webhook_sent';
          lastAttemptDetail = directRes.detail;
          commitPeriodGreetingSent(periodKeyToCommit);
        } else {
          waErrorMsg = directRes.detail || 'Falha desconhecida no envio direto do WhatsApp.';
          waErrorCode = directRes.errorCode ?? null;
          waIsCryptoGroupError =
            Boolean(directRes.isCryptoGroupError) || isSignalOrSenderKeyError(waErrorMsg);
          lastAttemptDetail = waErrorMsg;
          console.error(
            `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] Falha no envio WhatsApp (tentativa ${attemptNumber}/${MAX_CONSECUTIVE_ITEM_FAILURES}, cryptoSignal=${waIsCryptoGroupError}) para "${effectiveDeal.productName}": ${waErrorMsg}`,
          );
        }
      } catch (waErr) {
        waErrorMsg = waErr instanceof Error ? waErr.message : String(waErr || 'Timeout 25s no envio WhatsApp');
        waIsCryptoGroupError = isSignalOrSenderKeyError(waErrorMsg);
        lastAttemptDetail = waErrorMsg;
        console.error(
          `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] Erro/Timeout no envio WhatsApp (tentativa ${attemptNumber}/${MAX_CONSECUTIVE_ITEM_FAILURES}, cryptoSignal=${waIsCryptoGroupError}) para "${effectiveDeal.productName}": ${waErrorMsg}`,
        );
        if (!waIsCryptoGroupError) {
          recoverWhatsappDirectAfterSocketError(`deal-send-timeout:${waErrorMsg.slice(0, 60)}`, {
            force: true,
          });
        }
      }
    }

    if (!isUnshortenedMlDeal && !waSentOk && parsedWebhook) {
      try {
        const resp = await fetch(parsedWebhook.toString(), {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          signal: AbortSignal.timeout(10_000),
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
          waSentOk = true;
          status = 'webhook_sent';
          lastAttemptDetail = `Enviado automaticamente ao grupo (HTTP ${resp.status})`;
          commitPeriodGreetingSent(periodKeyToCommit);
        } else {
          waErrorMsg = `Webhook retornou HTTP ${resp.status}`;
          status = 'ready_for_group';
          lastAttemptDetail = `${waErrorMsg} — disponível para envio manual`;
          console.error(
            `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] Falha no Webhook WhatsApp para "${effectiveDeal.productName}": ${waErrorMsg}`,
          );
        }
      } catch (err) {
        waErrorMsg =
          err instanceof Error ? `Erro no Webhook: ${err.message}` : 'Erro ao conectar no Webhook';
        status = 'ready_for_group';
        lastAttemptDetail = waErrorMsg;
        console.error(
          `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] Exceção no Webhook WhatsApp para "${effectiveDeal.productName}": ${waErrorMsg}`,
        );
      }
    }

    let telegramSent = Boolean(options?.skipTelegram);
    if (!isUnshortenedMlDeal && !telegramSent) {
      try {
        const tgResult = await raceWithSendTimeout(
          sendToConfiguredTelegramGroup(state.botConfig, {
            text: message,
            imageUrl: verifiedImage?.imageUrl || effectiveDeal.imageUrl,
            imageBuffer: verifiedImage?.buffer,
            imageMimetype: verifiedImage?.mimetype,
            contextLabel: 'deal',
          }),
          TELEGRAM_SEND_TIMEOUT_MS,
          `sendMessage Telegram ("${effectiveDeal.productName.slice(0, 50)}")`,
        );
        if (tgResult) {
          if (tgResult.ok) {
            telegramSent = true;
            if (waSentOk || !whatsappConfigured) {
              status = 'webhook_sent';
              commitPeriodGreetingSent(periodKeyToCommit);
            }
            lastAttemptDetail = lastAttemptDetail
              ? `${lastAttemptDetail} • ${tgResult.detail}`
              : tgResult.detail;
          } else {
            lastAttemptDetail = lastAttemptDetail
              ? `${lastAttemptDetail} • ${tgResult.detail}`
              : tgResult.detail;
          }
        }
      } catch (tgErr) {
        const tgErrMsg = tgErr instanceof Error ? tgErr.message : String(tgErr);
        console.error(
          `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] Timeout/erro no envio Telegram para "${effectiveDeal.productName}": ${tgErrMsg}`,
        );
        lastAttemptDetail = lastAttemptDetail
          ? `${lastAttemptDetail} • Erro Telegram: ${tgErrMsg}`
          : `Erro Telegram: ${tgErrMsg}`;
      }
    }

    // If this was the final allowed WhatsApp attempt and WhatsApp still failed, record discard note clearly
    if (!isUnshortenedMlDeal && whatsappConfigured && !waSentOk && attemptNumber >= MAX_CONSECUTIVE_ITEM_FAILURES) {
      const discardNote = `Descartado da fila do WhatsApp após ${MAX_CONSECUTIVE_ITEM_FAILURES} falhas seguidas (${waErrorMsg || 'sem resposta'}).`;
      lastAttemptDetail = lastAttemptDetail ? `${lastAttemptDetail} • ${discardNote}` : discardNote;
      if (telegramSent) {
        status = 'webhook_sent';
      }
    }

    // Atomic Redis lock (SET key "1" NX EX 604800) was already acquired BEFORE channel dispatch.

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
    return {
      whatsappConfigured,
      whatsappSent: waSentOk,
      whatsappError: waErrorMsg || undefined,
      whatsappErrorCode: waErrorCode,
      telegramSent,
      isCryptoGroupError: waIsCryptoGroupError,
      discardImmediately:
        isUnshortenedMlDeal ||
        waIsCryptoGroupError ||
        waErrorCode === 401 ||
        waErrorCode === 403 ||
        waErrorCode === 404,
      dedupLockAcquired,
    };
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
        /Sem permissão|HTTP 403|removido do grupo|Descartado da fila/i.test(entry.lastAttemptDetail)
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
      if (retries >= MAX_CONSECUTIVE_ITEM_FAILURES) continue;

      whatsappDealAutoRetryCount.set(deal.id, retries + 1);
      whatsappGroupQueueIds.add(deal.id);
      whatsappGroupQueue.push({
        kind: 'deal',
        queueKey: deal.id,
        deal,
        entryId: entry.id,
        enqueuedAtMs: nowMs,
        consecutiveFailures: 0,
        telegramAlreadySent: false,
      });
      requeuedCount += 1;
    }

    if (requeuedCount > 0) {
      markQueueHasPendingItem(nowMs);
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
        Date.now() - whatsappQueueWorkerStartedAtMs > 180_000
      ) {
        console.warn(
          `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] Lock antigo detectado (>3min); invalidando worker anterior e reiniciando fila.`,
        );
        activeQueueWorkerToken += 1;
        isWhatsappQueueWorkerRunning = false;
        isSendingCurrentItem = false;
        whatsappQueueWorkerStartedAtMs = 0;
        whatsappQueueItemStartedAtMs = 0;
        void runWhatsappDirectHealthCheck({autoHeal: true, source: 'watchdog'});
      } else {
        return;
      }
    }
    if (whatsappGroupQueue.length === 0) {
      queuePendingSinceMs = 0;
      return;
    }
    const initialBotConfig = getState().botConfig;
    if (!initialBotConfig.enabled || !isWithinBotSchedule(initialBotConfig)) return;

    const myWorkerToken = ++activeQueueWorkerToken;
    isWhatsappQueueWorkerRunning = true;
    whatsappQueueWorkerStartedAtMs = Date.now();
    markQueueHasPendingItem(whatsappQueueWorkerStartedAtMs);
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
            try {
              await raceWithSendTimeout(
                ensureWhatsappDirectConnected(15_000),
                20_000,
                'reconexão pré-envio do WhatsApp',
              );
            } catch (recErr) {
              console.warn(
                `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] Timeout/erro ao aguardar reconexão pré-envio: ${recErr instanceof Error ? recErr.message : String(recErr)}`,
              );
            }
            if (myWorkerToken !== activeQueueWorkerToken) return;
          }
          if (!isWhatsappDirectConnected() && !hasWebhookForQueue && !hasTelegramForQueue) {
            console.warn(
              `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] Socket WhatsApp offline sem Webhook/Telegram alternativo; mantendo ${whatsappGroupQueue.length} item(ns) na fila até reconexão.`,
            );
            break;
          }
        }

        const item = whatsappGroupQueue.shift();
        if (!item) break;
        whatsappGroupQueueIds.delete(item.queueKey);
        const itemTitle = item.kind === 'deal' ? item.deal.productName : item.title;
        const attemptNumber = item.consecutiveFailures + 1;

        isSendingCurrentItem = true;
        whatsappQueueItemStartedAtMs = Date.now();
        whatsappQueueWorkerStartedAtMs = whatsappQueueItemStartedAtMs;
        whatsappQueueStatus = {
          ...whatsappQueueStatus,
          isProcessing: true,
          currentDealTitle: itemTitle,
          nextDelaySec: null,
          nextSendAt: null,
          pendingCount: whatsappGroupQueue.length,
        };
        broadcastWhatsappQueueStatus();

        let itemOutcome: SingleDispatchOutcome | null = null;
        let thrownErrorMsg: string | null = null;

        try {
          const dispatchPromise =
            item.kind === 'deal'
              ? dispatchSingleDealToWhatsappGroup(item.deal, item.entryId, {
                  skipTelegram: item.telegramAlreadySent,
                  attemptNumber,
                  dedupLockAcquired: item.dedupLockAcquired,
                  forceAllow: item.forceAllow,
                })
              : dispatchMirroredPromoToWhatsappGroup({
                  mirrorEntryId: item.mirrorEntryId,
                  sourceMessageId: item.sourceMessageId,
                  title: item.title,
                  message: item.message,
                  baseMessageWithoutFooter: item.baseMessageWithoutFooter,
                  appendFooter: item.appendFooter,
                  primaryProductUrl: item.primaryProductUrl,
                  fallbackProductUrl: item.fallbackProductUrl,
                  storeName: item.storeName,
                  imageBuffer: item.imageBuffer,
                  imageMimetype: item.imageMimetype,
                  mediaOwnerMessageId: item.mediaOwnerMessageId,
                  skipTelegram: item.telegramAlreadySent,
                  attemptNumber,
                  dedupLockAcquired: item.dedupLockAcquired,
                });

          itemOutcome = await raceWithSendTimeout<SingleDispatchOutcome>(
            dispatchPromise,
            WHATSAPP_ITEM_TOTAL_TIMEOUT_MS,
            `envio completo da oferta "${itemTitle.slice(0, 50)}"`,
          );
        } catch (err) {
          thrownErrorMsg =
            err instanceof Error ? err.message : String(err || 'erro desconhecido no envio');
          console.error(
            `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] Exceção/timeout ao processar "${itemTitle}" (tentativa ${attemptNumber}/${MAX_CONSECUTIVE_ITEM_FAILURES}): ${thrownErrorMsg}`,
          );
          if (
            !isSignalOrSenderKeyError(thrownErrorMsg) &&
            /timeout|tempo esgotado|connection closed|408|428|515/i.test(thrownErrorMsg)
          ) {
            recoverWhatsappDirectAfterSocketError(
              `queue-item-timeout:${thrownErrorMsg.slice(0, 60)}`,
              {force: true},
            );
          }
        } finally {
          // ALWAYS release per-item lock even on image download or send error
          if (myWorkerToken === activeQueueWorkerToken) {
            isSendingCurrentItem = false;
            whatsappQueueItemStartedAtMs = 0;
          }
        }

        if (myWorkerToken !== activeQueueWorkerToken) return;

        const waSucceeded = Boolean(itemOutcome?.whatsappSent);
        const waConfigured = itemOutcome ? itemOutcome.whatsappConfigured : Boolean(groupJidForQueue || hasWebhookForQueue);
        const tgSucceeded = Boolean(itemOutcome?.telegramSent);
        const overallSuccess = waConfigured ? waSucceeded : tgSucceeded;

        if (itemOutcome?.dedupBlocked) {
          // Product already locked in Redis (SET NX returned null) — abort cleanly without counting as socket error
          whatsappQueueStatus = {
            ...whatsappQueueStatus,
            pendingCount: whatsappGroupQueue.length,
          };
          broadcastWhatsappQueueStatus();
        } else if (overallSuccess) {
          consecutiveWhatsappQueueFailures = 0;
          if (item.kind === 'deal') {
            whatsappDealAutoRetryCount.delete(item.deal.id);
          }
          const nowOk = Date.now();
          lastWhatsappQueueDispatchMs = nowOk;
          if (waSucceeded) {
            lastWhatsappSuccessfulSendAtMs = nowOk;
            queuePendingSinceMs = whatsappGroupQueue.length > 0 ? nowOk : 0;
          }
          whatsappQueueStatus = {
            ...whatsappQueueStatus,
            lastSentAt: new Date(nowOk).toISOString(),
            lastSentTitle: itemTitle,
            pendingCount: whatsappGroupQueue.length,
          };
          broadcastWhatsappQueueStatus();
        } else {
          const failureReason =
            thrownErrorMsg || itemOutcome?.whatsappError || 'Falha no envio do WhatsApp sem confirmação.';
          const isCryptoGroupError =
            Boolean(itemOutcome?.isCryptoGroupError) || isSignalOrSenderKeyError(failureReason);
          const nextFailures = item.consecutiveFailures + 1;

          // Signal/sender-key errors are isolated to that item/group — never poison socket failure counters!
          if (!isCryptoGroupError) {
            consecutiveWhatsappQueueFailures += 1;
          }

          // If Telegram succeeded on attempt 1 while WhatsApp failed, remember it so retry #2 never duplicates Telegram!
          if (tgSucceeded) {
            lastWhatsappQueueDispatchMs = Date.now();
          }

          console.error(
            `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] Falha no WhatsApp para "${itemTitle}" (tentativa ${nextFailures}/${MAX_CONSECUTIVE_ITEM_FAILURES}, falhas seguidas na fila=${consecutiveWhatsappQueueFailures}, cryptoSignal=${isCryptoGroupError}, telegramOk=${tgSucceeded}): ${failureReason}`,
          );

          const shouldDiscard =
            isCryptoGroupError ||
            Boolean(itemOutcome?.discardImmediately) ||
            nextFailures >= MAX_CONSECUTIVE_ITEM_FAILURES;

          if (shouldDiscard) {
            console.warn(
              `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] Oferta "${itemTitle}" marcada com erro e removida da fila para avançar imediatamente ao próximo item (motivo: ${failureReason}).`,
            );
            if (item.kind === 'deal') {
              whatsappDealAutoRetryCount.set(item.deal.id, MAX_CONSECUTIVE_ITEM_FAILURES);
            }
            // Refresh queuePendingSinceMs so remaining items aren't falsely flagged as stalled
            if (whatsappGroupQueue.length > 0) {
              queuePendingSinceMs = Date.now();
            }
          } else {
            // Re-enqueue once at the tail so the next item isn't blocked and this item gets 1 clean retry
            const retriedItem: WhatsappQueuedGroupItem = {
              ...item,
              consecutiveFailures: nextFailures,
              telegramAlreadySent: item.telegramAlreadySent || tgSucceeded,
              dedupLockAcquired: Boolean(item.dedupLockAcquired || itemOutcome?.dedupLockAcquired),
            };
            if (!whatsappGroupQueueIds.has(retriedItem.queueKey)) {
              whatsappGroupQueueIds.add(retriedItem.queueKey);
              whatsappGroupQueue.push(retriedItem);
              markQueueHasPendingItem(Date.now());
            }
          }

          if (
            !isCryptoGroupError &&
            itemOutcome?.whatsappErrorCode !== 401 &&
            consecutiveWhatsappQueueFailures >= 2 &&
            !isWhatsappDirectReconnecting()
          ) {
            consecutiveWhatsappQueueFailures = 0;
            console.warn(
              `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] 2+ falhas seguidas no WhatsApp — acionando verificação de saúde do socket.`,
            );
            try {
              await raceWithSendTimeout(
                runWhatsappDirectHealthCheck({autoHeal: true, source: 'watchdog'}),
                20_000,
                'health-check pós-falhas da fila',
              );
            } catch (hcErr) {
              console.warn(
                `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] Timeout/erro no health-check pós-falhas: ${hcErr instanceof Error ? hcErr.message : String(hcErr)}`,
              );
            }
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
    } catch (workerErr) {
      const msg = workerErr instanceof Error ? workerErr.message : String(workerErr);
      console.error(
        `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] Erro inesperado no loop da fila (liberando lock no finally): ${msg}`,
      );
    } finally {
      // ALWAYS release worker lock so the queue can never stay deadlocked
      if (myWorkerToken === activeQueueWorkerToken) {
        isWhatsappQueueWorkerRunning = false;
        isSendingCurrentItem = false;
        whatsappQueueWorkerStartedAtMs = 0;
        whatsappQueueItemStartedAtMs = 0;
        if (whatsappGroupQueue.length === 0) {
          queuePendingSinceMs = 0;
        }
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

  function discardStuckHeadQueueItem(reason: string): WhatsappQueuedGroupItem | null {
    const stuck = whatsappGroupQueue.shift();
    if (!stuck) return null;
    whatsappGroupQueueIds.delete(stuck.queueKey);
    const stuckTitle = stuck.kind === 'deal' ? stuck.deal.productName : stuck.title;
    console.warn(
      `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] Descartando item travado no topo da fila ("${stuckTitle}"): ${reason}`,
    );
    if (stuck.kind === 'deal') {
      whatsappDealAutoRetryCount.set(stuck.deal.id, MAX_CONSECUTIVE_ITEM_FAILURES);
      const state = getState();
      const existingLog = Array.isArray(state.groupForwardLog) ? state.groupForwardLog : [];
      const logIdx = existingLog.findIndex(
        (e) => e.id === stuck.entryId || e.dealId === stuck.deal.id,
      );
      if (logIdx !== -1) {
        const nextLog = [...existingLog];
        nextLog[logIdx] = {
          ...nextLog[logIdx],
          lastAttemptDetail: `${reason} (item removido da fila para destravar próximos envios)`,
        };
        state.groupForwardLog = nextLog;
        saveState(state);
        broadcast('groupForwardLog:synced', state.groupForwardLog);
      }
    } else {
      updateWhatsappMirrorLogEntry(stuck.mirrorEntryId, {
        status: stuck.telegramAlreadySent ? 'sent' : 'failed',
        detail: `${reason} (item removido da fila para destravar próximos envios)`,
      });
    }
    return stuck;
  }

  /**
   * 2-minute Watchdog: verifies if the queue has pending items for >5 minutes without any
   * successful WhatsApp send, or if an item is hung >60s, or if the socket is genuinely unresponsive.
   * Unlocks and discards the stuck item FIRST; only triggers non-blocking socket recovery if the
   * WebSocket is actually disconnected/unhealthy (never tears down a healthy open WebSocket!).
   */
  async function runWhatsappQueueStallWatchdog(): Promise<void> {
    const nowAtStart = Date.now();
    if (isQueueWatchdogRunning) {
      if (queueWatchdogStartedAtMs > 0 && nowAtStart - queueWatchdogStartedAtMs > 90_000) {
        console.warn(
          `[${formatBrasiliaTimestamp()}] [Watchdog] Lock anterior do watchdog preso (>90s) — liberando para nova verificação.`,
        );
        isQueueWatchdogRunning = false;
        queueWatchdogStartedAtMs = 0;
      } else {
        return;
      }
    }

    // Always inspect mirror ingress & coupon digest locks even if WhatsApp groupJid is absent
    if (
      isMirrorIngressRunning &&
      mirrorIngressStartedAtMs > 0 &&
      nowAtStart - mirrorIngressStartedAtMs > MIRROR_INGRESS_STUCK_MS
    ) {
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Watchdog] Fila de entrada do espelhamento travada (>2min) — destravando e retomando (${mirrorIngressQueue.length} pendente(s)).`,
      );
      activeMirrorIngressToken += 1;
      isMirrorIngressRunning = false;
      mirrorIngressStartedAtMs = 0;
      if (mirrorIngressQueue.length > 0) {
        void drainMirrorIngressQueue();
      }
    }

    if (
      isSendingCouponGroupDigest &&
      couponDigestStartedAtMs > 0 &&
      nowAtStart - couponDigestStartedAtMs > COUPON_DIGEST_STUCK_MS
    ) {
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Watchdog] Envio de resumo de cupons travado (>3min) — liberando flag.`,
      );
      isSendingCouponGroupDigest = false;
      couponDigestStartedAtMs = 0;
    }

    const state = getState();
    if (!state.botConfig.enabled || !isWithinBotSchedule(state.botConfig)) return;

    const groupJid = String(state.botConfig.whatsappGroupJid || '').trim();
    const hasWebhook = Boolean(parseSafePublicWebhookUrl(state.botConfig.whatsappWebhookUrl || ''));
    const hasTelegram = isTelegramGroupReady(state.botConfig);
    if (!groupJid && !hasWebhook && !hasTelegram) return;

    const waStatus = getWhatsappDirectStatus();
    const waExplicitlyLoggedOut =
      waStatus.status === 'disconnected' && /401|deslogada/i.test(waStatus.lastError || '');

    isQueueWatchdogRunning = true;
    queueWatchdogStartedAtMs = nowAtStart;
    try {
      const now = Date.now();
      const pendingCount = whatsappGroupQueue.length;
      const oldestItemAgeMs =
        pendingCount > 0 && whatsappGroupQueue[0]?.enqueuedAtMs
          ? now - whatsappGroupQueue[0].enqueuedAtMs
          : 0;
      const pendingDurationMs = queuePendingSinceMs > 0 ? now - queuePendingSinceMs : oldestItemAgeMs;
      const sinceLastWaSendMs =
        lastWhatsappSuccessfulSendAtMs > 0 ? now - lastWhatsappSuccessfulSendAtMs : pendingDurationMs;

      const workerStuckOver3Min =
        (isWhatsappQueueWorkerRunning || whatsappQueueStatus.isProcessing) &&
        whatsappQueueWorkerStartedAtMs > 0 &&
        now - whatsappQueueWorkerStartedAtMs > QUEUE_WORKER_STUCK_MS;

      const queueStalledOver5Min =
        pendingCount > 0 &&
        pendingDurationMs >= QUEUE_STALL_WITHOUT_WA_SEND_MS &&
        sinceLastWaSendMs >= QUEUE_STALL_WITHOUT_WA_SEND_MS;

      const itemHungOver60s =
        isSendingCurrentItem &&
        whatsappQueueItemStartedAtMs > 0 &&
        now - whatsappQueueItemStartedAtMs > 70_000;

      let health: Awaited<ReturnType<typeof runWhatsappDirectHealthCheck>> | null = null;
      if (groupJid && !waExplicitlyLoggedOut) {
        try {
          health = await raceWithSendTimeout(
            runWhatsappDirectHealthCheck({autoHeal: true, source: 'watchdog'}),
            20_000,
            'watchdog health-check WhatsApp',
          );
        } catch (hcErr) {
          console.warn(
            `[${formatBrasiliaTimestamp()}] [Watchdog] Timeout/erro no health-check do WhatsApp: ${hcErr instanceof Error ? hcErr.message : String(hcErr)}`,
          );
        }
      }

      const socketUnresponsive =
        Boolean(groupJid) &&
        !waExplicitlyLoggedOut &&
        canAutoHealWhatsappDirect() &&
        (!isWhatsappDirectConnected() ||
          (health !== null && (!health.healthy || Boolean(health.isZombieSuspected))));

      if (workerStuckOver3Min || queueStalledOver5Min || itemHungOver60s) {
        const stalledMin = Math.round(pendingDurationMs / 60_000);
        const reason = workerStuckOver3Min
          ? 'watchdog-isProcessing-stuck-3min'
          : queueStalledOver5Min
            ? `watchdog-queue-stalled-${stalledMin}min`
            : 'watchdog-item-hung-70s';
        console.warn(
          `[${formatBrasiliaTimestamp()}] [Watchdog] Fila travada (${reason}, pendentes=${pendingCount}, workerPreso=${workerStuckOver3Min}, itemPreso=${itemHungOver60s}, socketHealthy=${health?.healthy ?? 'n/a'}, zombie=${Boolean(health?.isZombieSuspected)}). Forçando destravamento e retomando fila.`,
        );

        activeQueueWorkerToken += 1;
        isWhatsappQueueWorkerRunning = false;
        isSendingCurrentItem = false;
        whatsappQueueWorkerStartedAtMs = 0;
        whatsappQueueItemStartedAtMs = 0;
        consecutiveWhatsappQueueFailures = 0;

        // Only discard head item if socket is healthy/not needed — if socket is offline, preserve item for reconnect!
        if (!socketUnresponsive || hasWebhook || hasTelegram) {
          discardStuckHeadQueueItem(`Watchdog detectou travamento (${reason})`);
        }

        whatsappQueueStatus = {
          ...whatsappQueueStatus,
          isProcessing: false,
          currentDealTitle: null,
          nextDelaySec: null,
          nextSendAt: null,
          pendingCount: whatsappGroupQueue.length,
        };
        broadcastWhatsappQueueStatus();

        // ONLY trigger non-blocking reconnect if the socket is ACTUALLY disconnected or unhealthy!
        if (socketUnresponsive && !isWhatsappDirectReconnecting()) {
          recoverWhatsappDirectAfterSocketError(reason, {force: true});
        }

        queuePendingSinceMs = whatsappGroupQueue.length > 0 ? Date.now() : 0;
        if (whatsappGroupQueue.length > 0) {
          void runWhatsappGroupQueueWorker();
        }
      } else if (pendingCount > 0 && socketUnresponsive && !isWhatsappDirectReconnecting()) {
        console.warn(
          `[${formatBrasiliaTimestamp()}] [Watchdog] Socket WhatsApp indisponível com ${pendingCount} item(ns) pendente(s) — acionando reconexão não-bloqueante.`,
        );
        recoverWhatsappDirectAfterSocketError('watchdog-socket-unresponsive', {force: true});
      } else if (pendingCount > 0 && !isWhatsappQueueWorkerRunning) {
        console.log(
          `[${formatBrasiliaTimestamp()}] [Watchdog] Retomando worker ocioso com ${pendingCount} item(ns) na fila.`,
        );
        void runWhatsappGroupQueueWorker();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `[${formatBrasiliaTimestamp()}] [Watchdog] Erro ao executar verificação da fila/socket: ${msg}`,
      );
    } finally {
      isQueueWatchdogRunning = false;
      queueWatchdogStartedAtMs = 0;
    }
  }

  if (!queueWatchdogInterval) {
    queueWatchdogInterval = setInterval(() => {
      void runWhatsappQueueStallWatchdog();
    }, QUEUE_WATCHDOG_INTERVAL_MS);
    if (typeof queueWatchdogInterval.unref === 'function') {
      queueWatchdogInterval.unref();
    }
  }

  /**
   * Manual admin action ("Reiniciar Fila / Reconectar WhatsApp"):
   * Force-releases any stuck queue locks immediately and kicks off socket reconnection
   * asynchronously in the background so the HTTP admin request NEVER blocks or times out (no 502).
   */
  async function restartQueueAndReconnectWhatsapp(): Promise<{
    ok: boolean;
    connected: boolean;
    status: string;
    lastError: string | null;
    pendingCount: number;
    requeuedCount: number;
    detail: string;
  }> {
    console.warn(
      `[${formatBrasiliaTimestamp()}] [WhatsApp Queue] Reinício manual da fila e reconexão do WhatsApp solicitado pelo administrador.`,
    );

    activeQueueWorkerToken += 1;
    isWhatsappQueueWorkerRunning = false;
    isSendingCurrentItem = false;
    whatsappQueueWorkerStartedAtMs = 0;
    whatsappQueueItemStartedAtMs = 0;
    consecutiveWhatsappQueueFailures = 0;
    whatsappDealAutoRetryCount.clear();
    lastWhatsappQueueDispatchMs = 0;
    queuePendingSinceMs = whatsappGroupQueue.length > 0 ? Date.now() : 0;

    // Reset per-item retry counters so queued items get a fresh shot
    for (let i = 0; i < whatsappGroupQueue.length; i++) {
      whatsappGroupQueue[i] = {
        ...whatsappGroupQueue[i],
        consecutiveFailures: 0,
        enqueuedAtMs: Date.now(),
      };
    }

    whatsappQueueStatus = {
      ...whatsappQueueStatus,
      isProcessing: false,
      currentDealTitle: null,
      nextDelaySec: null,
      nextSendAt: null,
      pendingCount: whatsappGroupQueue.length,
    };
    broadcastWhatsappQueueStatus();

    const requeuedCount = requeuePendingGroupDealsOnReady({forceResetRetries: true});

    // Fire reconnect in background so admin HTTP endpoint responds immediately without 502!
    if (!isWhatsappDirectReconnecting()) {
      void forceReconnectWhatsappDirect('manual-admin-restart-queue')
        .then(() => {
          if (whatsappGroupQueue.length > 0 && !isWhatsappQueueWorkerRunning) {
            queuePendingSinceMs = Date.now();
            void runWhatsappGroupQueueWorker();
          }
        })
        .catch(() => {});
    } else if (whatsappGroupQueue.length > 0 && !isWhatsappQueueWorkerRunning) {
      queuePendingSinceMs = Date.now();
      void runWhatsappGroupQueueWorker();
    }

    const waStatus = getWhatsappDirectStatus();
    const detail = `Fila destravada e reconexão do WhatsApp iniciada em segundo plano (${whatsappGroupQueue.length} item(ns) na fila${requeuedCount > 0 ? `, +${requeuedCount} reenfileirado(s)` : ''}).`;

    return {
      ok: true,
      connected: waStatus.connected,
      status: waStatus.status,
      lastError: waStatus.lastError,
      pendingCount: whatsappGroupQueue.length,
      requeuedCount,
      detail,
    };
  }

  function tickWhatsappQueue(botActiveNow: boolean) {
    const now = Date.now();
    // Always protect mirror ingress queue against stuck locks
    if (
      isMirrorIngressRunning &&
      mirrorIngressStartedAtMs > 0 &&
      now - mirrorIngressStartedAtMs > MIRROR_INGRESS_STUCK_MS
    ) {
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Scheduler Watchdog] Mirror ingress travado (>2min) — liberando lock e retomando.`,
      );
      activeMirrorIngressToken += 1;
      isMirrorIngressRunning = false;
      mirrorIngressStartedAtMs = 0;
      if (mirrorIngressQueue.length > 0) {
        void drainMirrorIngressQueue();
      }
    }

    if (!botActiveNow) return;
    if (
      (isWhatsappQueueWorkerRunning &&
        whatsappQueueItemStartedAtMs > 0 &&
        now - whatsappQueueItemStartedAtMs > 80_000) ||
      ((isWhatsappQueueWorkerRunning || whatsappQueueStatus.isProcessing) &&
        whatsappQueueWorkerStartedAtMs > 0 &&
        now - whatsappQueueWorkerStartedAtMs > QUEUE_WORKER_STUCK_MS)
    ) {
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Scheduler Watchdog] Worker da fila travado (item>80s ou isProcessing>3min) — liberando lock e retomando fila.`,
      );
      activeQueueWorkerToken += 1;
      isWhatsappQueueWorkerRunning = false;
      isSendingCurrentItem = false;
      whatsappQueueWorkerStartedAtMs = 0;
      whatsappQueueItemStartedAtMs = 0;
      if (isWhatsappDirectConnected()) {
        discardStuckHeadQueueItem('Timeout no processamento do item na fila');
      }
      whatsappQueueStatus = {
        ...whatsappQueueStatus,
        isProcessing: false,
        currentDealTitle: null,
        pendingCount: whatsappGroupQueue.length,
      };
      broadcastWhatsappQueueStatus();
      if (!isWhatsappDirectConnected() && !isWhatsappDirectReconnecting()) {
        recoverWhatsappDirectAfterSocketError('scheduler-queue-stall', {force: true});
      }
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
      const matchedStoreForPreCheck =
        state.stores.find((s) => s.id === rawDeal.storeId) || null;
      const preCheck = await verifyAndReconcileDealBeforeQueue(rawDeal, {
        store: matchedStoreForPreCheck,
      });
      if (!preCheck.valid || !preCheck.deal) {
        discardedDealIds.add(rawDeal.id);
        continue;
      }

      let deal = preCheck.deal;
      if (matchedStoreForPreCheck && deal.rawUrl) {
        const isAmazonDeal =
          deal.storeId === 'amazon' || /amazon\.com\.br/i.test(deal.rawUrl);
        if (isAmazonDeal) {
          deal = {
            ...deal,
            affiliateUrl: buildAffiliateUrl(deal.rawUrl, matchedStoreForPreCheck),
          };
        }
      }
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
      if (
        containsBlockedShopeeSearchUrl(deal.rawUrl) ||
        containsBlockedShopeeSearchUrl(deal.affiliateUrl) ||
        containsBlockedShopeeSearchUrl(message)
      ) {
        console.warn(
          `[${formatBrasiliaTimestamp()}] [Shopee Pre-Queue Guard] Oferta "${deal.productName}" bloqueada antes de entrar na fila por conter link de pesquisa /search.`,
        );
        discardedDealIds.add(deal.id);
        continue;
      }

      // Non-mutating Redis pre-check before queueing (the atomic SET NX EX 604800 runs right before dispatch)
      if (!options?.force) {
        const preCheck = await isProductPostedInRedis({
          url: deal.rawUrl,
          fallbackUrl: deal.affiliateUrl,
          store: deal.storeId || deal.storeName,
        });
        if (preCheck.posted) {
          console.log(
            `[DEDUP] Chave=${preCheck.redisKey} | BLOQUEADA (duplicada — filtro pré-fila Radar) | Oferta="${deal.productName.slice(0, 60)}"`,
          );
          continue;
        }
      }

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
        const enqNow = Date.now();
        whatsappGroupQueueIds.add(deal.id);
        whatsappGroupQueue.push({
          kind: 'deal',
          queueKey: deal.id,
          deal,
          entryId,
          enqueuedAtMs: enqNow,
          consecutiveFailures: 0,
          telegramAlreadySent: false,
          dedupLockAcquired: false,
          forceAllow: Boolean(options?.force),
        });
        markQueueHasPendingItem(enqNow);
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

  type MirrorLinkRejection = {
    kind: 'unsupported_store' | 'blocked_filter' | 'conversion_error';
    url: string;
    domain: string;
    reason: string;
  };

  async function convertSinglePromoUrlDetailed(
    rawUrl: string,
    hintTitle?: string,
  ): Promise<
    | {ok: true; link: WhatsappMirrorConvertedLink}
    | {ok: false; rejection: MirrorLinkRejection}
  > {
    const activeStores = getState().stores.filter((s) => s.active);
    let resolvedUrl = rawUrl;
    try {
      resolvedUrl = await unwrapPromoShortlinkUrl(rawUrl, hintTitle);
    } catch (unwrapErr) {
      const errMsg = unwrapErr instanceof Error ? unwrapErr.message : String(unwrapErr);
      return {
        ok: false,
        rejection: {
          kind: 'conversion_error',
          url: rawUrl,
          domain: (() => {
            try {
              return new URL(rawUrl).hostname;
            } catch {
              return 'url-invalida';
            }
          })(),
          reason: `falha ao expandir link encurtado: ${errMsg}`,
        },
      };
    }

    const normalizedResolved = normalizeKnownAffiliatePath(resolvedUrl);
    let resolvedHostname = '';
    try {
      resolvedHostname = new URL(normalizedResolved).hostname;
    } catch {
      return {
        ok: false,
        rejection: {
          kind: 'conversion_error',
          url: rawUrl,
          domain: 'url-invalida',
          reason: `URL resolvida inválida (${normalizedResolved.slice(0, 120)})`,
        },
      };
    }

    if (isBlockedOrUnwrappedCompetitorUrl(normalizedResolved)) {
      return {
        ok: false,
        rejection: {
          kind: 'blocked_filter',
          url: normalizedResolved,
          domain: resolvedHostname,
          reason: `URL bloqueada/concorrente não expandida (${resolvedHostname})`,
        },
      };
    }

    const matchedStore = matchConfiguredStore(activeStores, resolvedHostname);
    if (!matchedStore) {
      return {
        ok: false,
        rejection: {
          kind: 'unsupported_store',
          url: normalizedResolved,
          domain: resolvedHostname,
          reason: `domínio não pertence a nenhuma loja ativa configurada (${resolvedHostname})`,
        },
      };
    }

    const cleanProductUrl = stripCompetitorAffiliateParams(normalizedResolved, matchedStore);
    if (isBlockedOrUnwrappedCompetitorUrl(cleanProductUrl)) {
      return {
        ok: false,
        rejection: {
          kind: 'blocked_filter',
          url: cleanProductUrl,
          domain: resolvedHostname,
          reason: `URL bloqueada após limpeza de parâmetros (${resolvedHostname})`,
        },
      };
    }

    const cleanDomain = matchedStore.domain.toLowerCase().replace(/^www\./, '');
    const isMlStore =
      matchedStore.id === 'mercadolivre' ||
      cleanDomain.includes('mercadolivre.') ||
      cleanDomain.includes('mercadolibre.');
    const isShopeeStore =
      matchedStore.id === 'shopee' ||
      cleanDomain.includes('shopee.');

    let finalProductUrl = cleanProductUrl;
    let convertedUrl = buildAffiliateUrl(cleanProductUrl, matchedStore);
    let usedMlLinkBuilder = isOfficialMlShortUrl(convertedUrl);

    if (isShopeeStore) {
      const canonicalShopee = canonicalizeShopeeProductUrl(cleanProductUrl);
      if (
        !canonicalShopee ||
        isShopeeSearchUrl(canonicalShopee) ||
        !isDirectShopeeProductUrl(canonicalShopee)
      ) {
        console.warn(
          `[${formatBrasiliaTimestamp()}] [Shopee Mirror Guard] Link descartado (não resolveu para página direta de produto): ${rawUrl} -> ${canonicalShopee}`,
        );
        return {
          ok: false,
          rejection: {
            kind: 'blocked_filter',
            url: canonicalShopee || rawUrl,
            domain: resolvedHostname,
            reason: 'link da Shopee não resolveu para página direta de produto (/search ou inválido)',
          },
        };
      }

      finalProductUrl = canonicalShopee;
      let shopeeAffiliateUrl = '';

      if (isShopeeOpenApiConfigured()) {
        try {
          const converted = await convertShopeeUrlViaOpenApi(canonicalShopee, matchedStore);
          if (
            converted?.affiliateUrl &&
            !containsBlockedShopeeSearchUrl(converted.affiliateUrl)
          ) {
            shopeeAffiliateUrl = converted.affiliateUrl;
            if (converted.rawUrl && isDirectShopeeProductUrl(converted.rawUrl)) {
              finalProductUrl = converted.rawUrl;
            }
          }
        } catch (spErr) {
          console.warn(
            `[${formatBrasiliaTimestamp()}] [Mirror] erro na conversão de link/tag Shopee OpenAPI (${canonicalShopee}): ${spErr instanceof Error ? spErr.message : String(spErr)}`,
          );
        }
      }

      if (!shopeeAffiliateUrl) {
        const hasTag = Boolean(String(matchedStore.affiliateTag || '').trim());
        const fallbackTagged = hasTag ? buildAffiliateUrl(finalProductUrl, matchedStore) : '';
        if (
          fallbackTagged &&
          !containsBlockedShopeeSearchUrl(fallbackTagged) &&
          (isDirectShopeeProductUrl(fallbackTagged) || isOfficialShopeeAffiliateUrl(fallbackTagged))
        ) {
          shopeeAffiliateUrl = fallbackTagged;
        }
      }

      if (!shopeeAffiliateUrl || containsBlockedShopeeSearchUrl(shopeeAffiliateUrl)) {
        console.warn(
          `[${formatBrasiliaTimestamp()}] [Shopee Mirror Guard] Não foi possível gerar link de afiliado direto da Shopee para ${finalProductUrl} — oferta descartada.`,
        );
        return {
          ok: false,
          rejection: {
            kind: 'conversion_error',
            url: finalProductUrl,
            domain: resolvedHostname,
            reason: 'não foi possível gerar link de afiliado direto da Shopee (OpenAPI/tag)',
          },
        };
      }

      convertedUrl = shopeeAffiliateUrl;
    }

    if (isMlStore && !usedMlLinkBuilder) {
      let mlErrorDetail = '';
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
          } else {
            mlErrorDetail = gen.error || 'Gerador Oficial ML não retornou shortlink meli.la';
          }
        } catch (mlErr) {
          mlErrorDetail = mlErr instanceof Error ? mlErr.message : String(mlErr);
        }
      } else {
        mlErrorDetail = 'Sessão do Gerador Oficial Mercado Livre não conectada (sem meli.la)';
      }

      if (!isOfficialMlShortUrl(convertedUrl)) {
        return {
          ok: false,
          rejection: {
            kind: 'conversion_error',
            url: cleanProductUrl,
            domain: resolvedHostname,
            reason: mlErrorDetail || 'link do Mercado Livre sem shortlink oficial meli.la',
          },
        };
      }
    }

    if (containsBlockedShopeeSearchUrl(finalProductUrl) || containsBlockedShopeeSearchUrl(convertedUrl)) {
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Shopee Mirror Guard] URL de pesquisa bloqueada na conversão: ${convertedUrl}`,
      );
      return {
        ok: false,
        rejection: {
          kind: 'blocked_filter',
          url: convertedUrl,
          domain: resolvedHostname,
          reason: 'URL de pesquisa da Shopee (/search) bloqueada na conversão',
        },
      };
    }

    return {
      ok: true,
      link: {
        storeId: matchedStore.id,
        storeName: matchedStore.name,
        originalUrl: rawUrl,
        resolvedUrl: finalProductUrl,
        convertedUrl,
        usedMlLinkBuilder,
      },
    };
  }

  async function convertSinglePromoUrlToUserAffiliate(
    rawUrl: string,
    hintTitle?: string,
  ): Promise<WhatsappMirrorConvertedLink | null> {
    const detailed = await convertSinglePromoUrlDetailed(rawUrl, hintTitle);
    return detailed.ok ? detailed.link : null;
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
    rejectedLinks: MirrorLinkRejection[];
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
    const rejectedLinks: MirrorLinkRejection[] = [];
    const ownInviteUrl = String(state.botConfig.whatsappGroupInviteUrl || '').trim();

    await Promise.all(
      uniqueUrls.slice(0, 8).map(async (urlStr) => {
        if (isCompetitorInviteOrChannelUrl(urlStr, state.botConfig.whatsappPhone)) {
          if (replaceCompetitorInvites) {
            replacements.set(urlStr, ownInviteUrl || '');
          }
          return;
        }

        const detailed = await convertSinglePromoUrlDetailed(urlStr, hintTitle);
        if (detailed.ok) {
          replacements.set(urlStr, detailed.link.convertedUrl);
          convertedLinks.push(detailed.link);
        } else {
          unmatchedUrls.push(urlStr);
          rejectedLinks.push(detailed.rejection);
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
      rejectedLinks,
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

    const tryDownloadImageUrl = async (
      candidateUrl: string | null | undefined,
    ): Promise<IncomingWhatsappMediaBuffer | null> => {
      const normalized =
        normalizeShopeeImageUrl(candidateUrl) || String(candidateUrl || '').trim();
      if (!normalized) return null;
      const directImg = await fetchSafeWhatsappImage(normalized);
      if (!directImg) return null;
      return {
        buffer: Buffer.from(directImg.buffer),
        mimetype: directImg.mimetype,
        ownerMessageId,
      };
    };

    const isShopeeLink =
      primaryLink.storeId === 'shopee' ||
      /shopee\.com\.br|s\.shopee\.|shp\.ee|shope\.ee/i.test(primaryLink.resolvedUrl);

    // 1. For Shopee links, query Shopee Open API productOfferV2(itemId) first (HTML scraping is often blocked)
    if (isShopeeLink) {
      try {
        const shopeeImgUrl = await fetchShopeeProductImageByItemId(primaryLink.resolvedUrl);
        const downloaded = await tryDownloadImageUrl(shopeeImgUrl);
        if (downloaded) return downloaded;
      } catch {
        // Continue to next fallback
      }
    }

    // 2. Try Promobit URL validator (returns verified product image even when retailer blocks HTML)
    try {
      const pbVal = await fetchPromobitUrlValidation(primaryLink.resolvedUrl);
      if (pbVal?.imageUrl) {
        const downloaded = await tryDownloadImageUrl(pbVal.imageUrl);
        if (downloaded) return downloaded;
      }
    } catch {
      // Continue to direct page metadata fallback
    }

    // 3. Direct page metadata (og:image / product schema)
    try {
      const meta = await extractProductMetadataFromAnyUrl(primaryLink.resolvedUrl);
      if (meta.imageUrl) {
        const downloaded = await tryDownloadImageUrl(meta.imageUrl);
        if (downloaded) return downloaded;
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
    title?: string;
    message: string;
    baseMessageWithoutFooter?: string;
    appendFooter?: boolean;
    primaryProductUrl?: string;
    fallbackProductUrl?: string;
    storeName?: string;
    imageBuffer?: Buffer | null;
    imageMimetype?: string | null;
    mediaOwnerMessageId?: string | null;
    skipTelegram?: boolean;
    attemptNumber?: number;
    dedupLockAcquired?: boolean;
  }): Promise<SingleDispatchOutcome> {
    const state = getState();
    const groupJid = String(state.botConfig.whatsappGroupJid || '').trim();
    const groupName = (state.botConfig.whatsappGroupName || 'Grupo VIP Mega Achados 027').trim();
    const parsedWebhook = parseSafePublicWebhookUrl(state.botConfig.whatsappWebhookUrl || '');
    const attemptNumber = opts.attemptNumber ?? 1;
    const whatsappConfigured = (canAutoHealWhatsappDirect() && Boolean(groupJid)) || Boolean(parsedWebhook);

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
      return {
        whatsappConfigured,
        whatsappSent: false,
        whatsappError: reason,
        telegramSent: Boolean(opts.skipTelegram),
        discardImmediately: true,
      };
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

    let upgraded: {text: string; hasUnconvertedMlUrl: boolean};
    try {
      upgraded = await raceWithSendTimeout(
        upgradeMlUrlsInTextToOfficialShortlinks(effectiveMessage),
        STAGE_STEP_TIMEOUT_MS,
        `conversão de link ML (${opts.sourceMessageId})`,
      );
    } catch (upgradeErr) {
      const errMsg = upgradeErr instanceof Error ? upgradeErr.message : String(upgradeErr);
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Mirror Queue] Timeout/erro na conversão ML (${opts.sourceMessageId}): ${errMsg}`,
      );
      upgraded = {text: effectiveMessage, hasUnconvertedMlUrl: /mercadolivre\.com\.br/i.test(effectiveMessage)};
    }
    if (upgraded.hasUnconvertedMlUrl) {
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: bloqueada por filtro/BuyBox (link do Mercado Livre sem prefixo oficial meli.la) | msg=${opts.sourceMessageId}`,
      );
      updateWhatsappMirrorLogEntry(opts.mirrorEntryId, {
        status: 'failed',
        detail:
          'Bloqueado: link do Mercado Livre sem prefixo oficial meli.la (verifique a conexão do Gerador Oficial Mercado Livre na aba Lojas & Afiliados)',
      });
      return {
        whatsappConfigured,
        whatsappSent: false,
        whatsappError: 'Link do Mercado Livre sem prefixo oficial meli.la',
        telegramSent: Boolean(opts.skipTelegram),
        discardImmediately: true,
      };
    }

    // Atomic Redis lock (SET key "1" NX EX 604800) IMMEDIATELY before sending to any channel
    let dedupLockAcquired = Boolean(opts.dedupLockAcquired);
    if (!dedupLockAcquired) {
      const atomicLock = await checkAndReserveProductForPost({
        url: opts.primaryProductUrl,
        fallbackUrl: opts.fallbackProductUrl,
        store: opts.storeName,
        title: opts.title || opts.sourceMessageId,
        textFallback: upgraded.text,
      });
      if (!atomicLock.allowed) {
        console.log(
          `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: duplicada no Redis (chave=${atomicLock.redisKey || 'n/a'}) | msg=${opts.sourceMessageId}`,
        );
        updateWhatsappMirrorLogEntry(opts.mirrorEntryId, {
          status: 'failed',
          detail: `BLOQUEADA (duplicada no Redis: ${atomicLock.redisKey || 'n/a'})`,
        });
        return {
          whatsappConfigured,
          whatsappSent: false,
          whatsappError: `BLOQUEADA (duplicada no Redis: ${atomicLock.redisKey || 'n/a'})`,
          telegramSent: false,
          discardImmediately: true,
          dedupBlocked: true,
        };
      }
      dedupLockAcquired = true;
    }

    const {message: messageToSend, periodKeyToCommit} = applyFirstPeriodGreeting(upgraded.text);

    let waSentOk = false;
    let waDetail = '';
    let waErrorCode: number | null = null;
    let waIsCryptoGroupError = false;

    if (canAutoHealWhatsappDirect() && groupJid) {
      try {
        console.log(
          `[${formatBrasiliaTimestamp()}] [Mirror] Enviando para destino "${groupName}" (${groupJid}) | msg=${opts.sourceMessageId} | tentativa=${attemptNumber}/${MAX_CONSECUTIVE_ITEM_FAILURES} | imagem=${verifiedImageBuffer ? 'sim' : 'não'}`,
        );
        const directRes = await raceWithSendTimeout(
          sendWhatsappDirectToGroup(groupJid, messageToSend, {
            imageBuffer: verifiedImageBuffer,
            imageMimetype: verifiedImageMimetype,
          }),
          WHATSAPP_SEND_TIMEOUT_MS,
          `sendMessage Espelho (${opts.sourceMessageId})`,
        );
        waSentOk = directRes.ok;
        waErrorCode = directRes.errorCode ?? null;
        waDetail = directRes.ok
          ? directRes.withImage
            ? `Enviado com imagem para "${groupName}"`
            : `Enviado para "${groupName}"`
          : directRes.detail;
        waIsCryptoGroupError =
          !directRes.ok &&
          (Boolean(directRes.isCryptoGroupError) || isSignalOrSenderKeyError(waDetail));
        if (directRes.ok) {
          console.log(
            `[${formatBrasiliaTimestamp()}] [Mirror] Enviada com sucesso para destino "${groupName}" (${groupJid}) | msg=${opts.sourceMessageId} | ${waDetail}`,
          );
        } else {
          console.error(
            `[${formatBrasiliaTimestamp()}] [Mirror] Falha no envio para destino "${groupName}" (${groupJid}) | tentativa=${attemptNumber}/${MAX_CONSECUTIVE_ITEM_FAILURES} | code=${waErrorCode ?? 'n/a'} | cryptoSignal=${waIsCryptoGroupError} | msg=${opts.sourceMessageId} | erro=${waDetail}`,
          );
        }
      } catch (waErr) {
        waDetail =
          waErr instanceof Error
            ? `${waErr.message}${waErr.stack ? ` | ${waErr.stack.split('\n')[0]}` : ''}`
            : String(waErr || 'Timeout 25s no envio WhatsApp');
        waIsCryptoGroupError = isSignalOrSenderKeyError(waDetail);
        console.error(
          `[${formatBrasiliaTimestamp()}] [Mirror] Exceção/Timeout no envio para destino "${groupName}" (${groupJid}) | tentativa=${attemptNumber}/${MAX_CONSECUTIVE_ITEM_FAILURES} | cryptoSignal=${waIsCryptoGroupError} | msg=${opts.sourceMessageId} | erro=${waDetail}`,
        );
        if (!waIsCryptoGroupError) {
          recoverWhatsappDirectAfterSocketError(`mirror-send-timeout:${waDetail.slice(0, 60)}`, {
            force: true,
          });
        }
      }
    } else if (parsedWebhook) {
      try {
        const resp = await fetch(parsedWebhook.toString(), {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          signal: AbortSignal.timeout(10_000),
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
        if (waSentOk) {
          console.log(
            `[${formatBrasiliaTimestamp()}] [Mirror] Enviada via Webhook para "${groupName}" | msg=${opts.sourceMessageId}`,
          );
        } else {
          console.error(
            `[${formatBrasiliaTimestamp()}] [Mirror] Falha no Webhook WhatsApp para "${groupName}" | msg=${opts.sourceMessageId} | ${waDetail}`,
          );
        }
      } catch (err) {
        waDetail = err instanceof Error ? err.message : 'Erro ao enviar via Webhook';
        console.error(
          `[${formatBrasiliaTimestamp()}] [Mirror] Erro no Webhook WhatsApp (msg=${opts.sourceMessageId}): ${waDetail}`,
        );
      }
    } else {
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Mirror] Não enviada ao WhatsApp: destino não vinculado ou WhatsApp desconectado (groupJid="${groupJid || 'vazio'}") | msg=${opts.sourceMessageId}`,
      );
    }

    let telegramSent = Boolean(opts.skipTelegram);
    let tgDetail = '';
    if (!telegramSent) {
      try {
        const tgResult = await raceWithSendTimeout(
          sendToConfiguredTelegramGroup(state.botConfig, {
            text: messageToSend,
            imageBuffer: verifiedImageBuffer,
            imageMimetype: verifiedImageMimetype,
            contextLabel: 'mirror',
          }),
          TELEGRAM_SEND_TIMEOUT_MS,
          `sendMessage Telegram Espelho (${opts.sourceMessageId})`,
        );
        if (tgResult) {
          telegramSent = Boolean(tgResult.ok);
          tgDetail = tgResult.detail || '';
        }
      } catch (tgErr) {
        const errMsg = tgErr instanceof Error ? tgErr.message : String(tgErr);
        console.error(
          `[${formatBrasiliaTimestamp()}] [Mirror Queue] Timeout/erro no envio Telegram (${opts.sourceMessageId}): ${errMsg}`,
        );
        tgDetail = `Erro Telegram: ${errMsg}`;
      }
    }

    const detailParts = [waDetail, tgDetail].filter(Boolean);
    if (whatsappConfigured && !waSentOk && attemptNumber >= MAX_CONSECUTIVE_ITEM_FAILURES) {
      detailParts.push(`Descartado da fila WhatsApp após ${MAX_CONSECUTIVE_ITEM_FAILURES} falhas seguidas.`);
    }
    const combinedDetail =
      detailParts.join(' • ') ||
      'Grupo oficial de destino não vinculado ou WhatsApp desconectado.';

    if (waSentOk || (!whatsappConfigured && telegramSent)) {
      commitPeriodGreetingSent(periodKeyToCommit);
      updateWhatsappMirrorLogEntry(opts.mirrorEntryId, {
        status: 'sent',
        detail: combinedDetail,
      });
    } else if (
      waIsCryptoGroupError ||
      attemptNumber >= MAX_CONSECUTIVE_ITEM_FAILURES ||
      waErrorCode === 401 ||
      waErrorCode === 403
    ) {
      updateWhatsappMirrorLogEntry(opts.mirrorEntryId, {
        status: telegramSent ? 'sent' : 'failed',
        detail: combinedDetail,
      });
    } else {
      updateWhatsappMirrorLogEntry(opts.mirrorEntryId, {
        status: 'queued',
        detail: `Tentativa 1 falhou no WhatsApp (${waDetail || 'erro'}) — reenfileirado para 2ª tentativa`,
      });
    }

    return {
      whatsappConfigured,
      whatsappSent: waSentOk,
      whatsappError: waSentOk ? undefined : waDetail || 'Falha no envio do WhatsApp',
      whatsappErrorCode: waErrorCode,
      telegramSent,
      isCryptoGroupError: waIsCryptoGroupError,
      discardImmediately:
        waIsCryptoGroupError || waErrorCode === 401 || waErrorCode === 403 || waErrorCode === 404,
      dedupLockAcquired,
    };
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

    const hasBlockedShopeeSearch =
      containsBlockedShopeeSearchUrl(opts.convertedMessage) ||
      opts.convertedLinks.some(
        (l) =>
          containsBlockedShopeeSearchUrl(l.resolvedUrl) ||
          containsBlockedShopeeSearchUrl(l.convertedUrl),
      );
    if (hasBlockedShopeeSearch) {
      const blockedReason =
        'Bloqueado antes da fila: link de pesquisa da Shopee (/search?keyword=...) não é permitido.';
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Shopee Pre-Queue Guard] ${blockedReason} (source=${opts.sourceGroupName}, msg=${effectiveSourceMsgId})`,
      );
      const blockedEntry: WhatsappMirrorLogEntry = {
        id: entryId,
        sourceType: opts.sourceType || 'group',
        sourceGroupJid: opts.sourceGroupJid,
        sourceGroupName: opts.sourceGroupName,
        targetGroupName,
        originalSnippet: opts.originalSnippet.slice(0, 140),
        convertedMessage: opts.convertedMessage,
        convertedLinks: opts.convertedLinks,
        hasImage: Boolean(isolatedImageBuffer),
        status: 'failed',
        detail: blockedReason,
        createdAt: new Date().toISOString(),
      };
      prependWhatsappMirrorLogEntry(blockedEntry);
      return blockedEntry;
    }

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
      const enqNow = Date.now();
      const primaryLink = opts.convertedLinks[0];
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
        primaryProductUrl: primaryLink?.resolvedUrl,
        fallbackProductUrl: primaryLink?.originalUrl || primaryLink?.convertedUrl,
        storeName: primaryLink?.storeName,
        imageBuffer: isolatedImageBuffer,
        imageMimetype: isolatedImageBuffer ? opts.imageMimetype || 'image/jpeg' : null,
        mediaOwnerMessageId: isolatedMediaOwnerId,
        enqueuedAtMs: enqNow,
        consecutiveFailures: 0,
        telegramAlreadySent: false,
        dedupLockAcquired: false,
      });
      markQueueHasPendingItem(enqNow);
      whatsappQueueStatus = {
        ...whatsappQueueStatus,
        pendingCount: whatsappGroupQueue.length,
      };
      console.log(
        `[${formatBrasiliaTimestamp()}] [Mirror] Enfileirada para envio ao destino "${targetGroupName}" (${String(getState().botConfig.whatsappGroupJid || '').trim() || 'sem JID'}) | origem="${opts.sourceGroupName}" (${opts.sourceGroupJid}) | msg=${effectiveSourceMsgId} | links=${opts.convertedLinks.length} | imagem=${isolatedImageBuffer ? 'sim' : 'não'} | fila=${whatsappGroupQueue.length}`,
      );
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

  async function processIncomingMirrorSource(opts: IncomingMirrorJob): Promise<void> {
    const rawIncomingText = String(opts.text || '').trim();
    if (!rawIncomingText) {
      console.log(
        `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: sem texto ou sem URL | origem="${opts.sourceName}" (${opts.sourceJid}) | msg=${opts.messageId}`,
      );
      return;
    }
    if (opts.onlyWithConvertedAffiliateLink && !/https?:\/\//i.test(rawIncomingText)) {
      console.log(
        `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: sem texto ou sem URL (nenhum link http/https encontrado) | origem="${opts.sourceName}" (${opts.sourceJid}) | msg=${opts.messageId}`,
      );
      return;
    }

    // Split multi-offer digest messages into isolated single-offer blocks before processing
    const {blocks: offerBlocks, wasSplit} = splitMultiOfferPromoMessage(rawIncomingText);
    if (offerBlocks.length === 0) {
      console.log(
        `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: sem texto ou sem URL (nenhum bloco de oferta extraído) | origem="${opts.sourceName}" | msg=${opts.messageId}`,
      );
      return;
    }

    // Download the incoming WhatsApp media immediately (strictly in-memory Buffer bound to opts.messageId)
    // ONLY when the message represents a single offer — if the source message bundled multiple offers,
    // we never copy a single ambiguous image onto multiple unrelated products.
    let nativeIncomingMedia: IncomingWhatsappMediaBuffer | null = null;
    if (opts.preserveImage !== false && opts.hasImage && !wasSplit) {
      let downloaded: IncomingWhatsappMediaBuffer | null = null;
      try {
        downloaded = await raceWithSendTimeout(
          opts.downloadImage(),
          STAGE_STEP_TIMEOUT_MS,
          `download de imagem recebida (${opts.messageId})`,
        );
        if (!downloaded) {
          // Retry once after short delay in case of transient WhatsApp media CDN hiccup
          await new Promise((resolve) => setTimeout(resolve, 650));
          downloaded = await raceWithSendTimeout(
            opts.downloadImage(),
            15_000,
            `retry download imagem (${opts.messageId})`,
          );
        }
      } catch (dlErr) {
        console.warn(
          `[${formatBrasiliaTimestamp()}] [Mirror] Timeout/erro ao baixar imagem da mensagem ${opts.messageId} (prosseguindo com fallback): ${dlErr instanceof Error ? dlErr.message : String(dlErr)}`,
        );
        downloaded = null;
      }
      if (
        downloaded &&
        downloaded.ownerMessageId === opts.messageId &&
        Buffer.isBuffer(downloaded.buffer) &&
        downloaded.buffer.length >= 300
      ) {
        nativeIncomingMedia = {
          buffer: Buffer.from(downloaded.buffer),
          mimetype: downloaded.mimetype || 'image/jpeg',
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
        console.log(
          `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: sem texto ou sem URL | origem="${opts.sourceName}" | msg=${isolatedOfferId}`,
        );
        continue;
      }

      let conversion: Awaited<ReturnType<typeof convertGroupPromoMessageWithAffiliates>>;
      try {
        conversion = await raceWithSendTimeout(
          convertGroupPromoMessageWithAffiliates(isolatedBlockText, {
            replaceCompetitorInvites: opts.replaceCompetitorInvites,
            appendFooter: opts.appendFooter,
            sourceName: opts.sourceName,
          }),
          STAGE_STEP_TIMEOUT_MS,
          `conversão de links do espelho (${isolatedOfferId})`,
        );
      } catch (convErr) {
        console.warn(
          `[${formatBrasiliaTimestamp()}] [Mirror] erro na conversão de link/tag | origem="${opts.sourceName}" | msg=${isolatedOfferId} | erro=${convErr instanceof Error ? convErr.message : String(convErr)}`,
        );
        continue;
      }

      if (opts.onlyWithConvertedAffiliateLink && conversion.convertedLinks.length === 0) {
        if (conversion.rejectedLinks.length > 0) {
          for (const rej of conversion.rejectedLinks) {
            if (rej.kind === 'unsupported_store') {
              console.log(
                `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: loja não suportada (domínio=${rej.domain} | url=${rej.url}) | origem="${opts.sourceName}" | msg=${isolatedOfferId}`,
              );
            } else if (rej.kind === 'blocked_filter') {
              console.log(
                `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: bloqueada por filtro/BuyBox (${rej.reason} | url=${rej.url}) | origem="${opts.sourceName}" | msg=${isolatedOfferId}`,
              );
            } else {
              console.warn(
                `[${formatBrasiliaTimestamp()}] [Mirror] erro na conversão de link/tag (url=${rej.url} | erro=${rej.reason}) | origem="${opts.sourceName}" | msg=${isolatedOfferId}`,
              );
            }
          }
        } else {
          console.log(
            `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: sem texto ou sem URL de loja suportada (apenas links de convite/descartados) | origem="${opts.sourceName}" | msg=${isolatedOfferId}`,
          );
        }
        continue;
      }

      const validation = validateSingleOfferMirroredMessage(conversion.convertedMessage);
      if (!validation.valid) {
        console.warn(
          `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: bloqueada por filtro/BuyBox (${validation.reason}) | origem="${opts.sourceName}" | msg=${isolatedOfferId}`,
        );
        continue;
      }

      // Non-mutating Redis pre-check BEFORE downloading fallback images or queueing
      // (atomic SET key "1" NX EX 604800 runs right before dispatching to channels)
      const primaryLink = conversion.convertedLinks[0];
      const firstLine =
        conversion.convertedMessage
          .split('\n')
          .map((l) => l.trim())
          .find((l) => l.length > 3) || isolatedBlockText.trim();

      const preCheck = await isProductPostedInRedis({
        url: primaryLink?.resolvedUrl,
        fallbackUrl: primaryLink?.originalUrl || primaryLink?.convertedUrl,
        store: primaryLink?.storeName,
        textFallback: conversion.convertedMessage,
      });
      if (preCheck.posted) {
        console.log(
          `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: duplicada no Redis (chave=${preCheck.redisKey}) | origem="${opts.sourceName}" | msg=${isolatedOfferId} | oferta="${firstLine.slice(0, 60)}"`,
        );
        continue;
      }

      let offerMedia: IncomingWhatsappMediaBuffer | null = null;
      if (opts.preserveImage !== false) {
        if (!wasSplit && nativeIncomingMedia && nativeIncomingMedia.ownerMessageId === opts.messageId) {
          offerMedia = {
            buffer: Buffer.from(nativeIncomingMedia.buffer),
            mimetype: nativeIncomingMedia.mimetype,
            ownerMessageId: isolatedOfferId,
          };
        } else if (conversion.convertedLinks.length > 0) {
          try {
            offerMedia = await raceWithSendTimeout(
              resolveFallbackProductImageForMirror(conversion.convertedLinks, isolatedOfferId),
              STAGE_STEP_TIMEOUT_MS,
              `download de imagem fallback do espelho (${isolatedOfferId})`,
            );
          } catch (fbImgErr) {
            console.warn(
              `[${formatBrasiliaTimestamp()}] [Mirror] Timeout/erro na imagem fallback de ${isolatedOfferId} (seguindo sem imagem): ${fbImgErr instanceof Error ? fbImgErr.message : String(fbImgErr)}`,
            );
            offerMedia = null;
          }
        }
      }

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
    if (isMirrorIngressRunning) {
      if (
        mirrorIngressStartedAtMs > 0 &&
        Date.now() - mirrorIngressStartedAtMs > MIRROR_INGRESS_STUCK_MS
      ) {
        console.warn(
          `[${formatBrasiliaTimestamp()}] [Mirror Ingress] Lock travado (>2min); forçando liberação e retomando processamento.`,
        );
        activeMirrorIngressToken += 1;
        isMirrorIngressRunning = false;
        mirrorIngressStartedAtMs = 0;
      } else {
        return;
      }
    }
    const myIngressToken = ++activeMirrorIngressToken;
    isMirrorIngressRunning = true;
    mirrorIngressStartedAtMs = Date.now();
    try {
      while (mirrorIngressQueue.length > 0) {
        if (myIngressToken !== activeMirrorIngressToken) return;
        const nextJob = mirrorIngressQueue.shift();
        if (!nextJob) break;
        const ingressKey = `${nextJob.sourceJid}:${nextJob.messageId}`;
        mirrorIngressQueuedIds.delete(ingressKey);
        mirrorIngressStartedAtMs = Date.now();
        try {
          await raceWithSendTimeout(
            processIncomingMirrorSource(nextJob),
            MIRROR_INGRESS_JOB_TIMEOUT_MS,
            `processamento de espelho (${nextJob.messageId})`,
          );
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          console.warn(
            `[${formatBrasiliaTimestamp()}] [Mirror Ingress] Falha/timeout ao processar mensagem ${nextJob.messageId} (pulando para próxima): ${errMsg}`,
          );
        }
      }
    } finally {
      if (myIngressToken === activeMirrorIngressToken) {
        isMirrorIngressRunning = false;
        mirrorIngressStartedAtMs = 0;
        if (mirrorIngressQueue.length > 0) {
          void drainMirrorIngressQueue();
        }
      }
    }
  }

  function enqueueMirrorIngressJob(job: IncomingMirrorJob): void {
    const ingressKey = `${job.sourceJid}:${job.messageId}`;
    if (mirrorIngressQueuedIds.has(ingressKey)) return;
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
    const cfg = state.botConfig.whatsappGroupMirror || DEFAULT_WHATSAPP_GROUP_MIRROR_CONFIG;
    const targetGroupJid = String(state.botConfig.whatsappGroupJid || '').trim();

    // Never mirror messages sent inside our own destination group
    if (targetGroupJid && (msg.groupJid === targetGroupJid || msg.remoteJidAlt === targetGroupJid)) {
      return;
    }

    const sourceGroups = Array.isArray(cfg.sourceGroups) ? cfg.sourceGroups : [];
    let sourceMatch = sourceGroups.find(
      (g) => g.jid === msg.groupJid || (msg.remoteJidAlt && g.jid === msg.remoteJidAlt),
    );
    if (!sourceMatch && sourceGroups.some((g) => isPendingMirrorJid(g.jid))) {
      const incomingSubject = getWhatsappGroupSubjectFromCache(msg.groupJid);
      if (incomingSubject) {
        const incomingLoose = normalizeMirrorNameLoose(incomingSubject);
        const pendingIdx = sourceGroups.findIndex(
          (g) =>
            isPendingMirrorJid(g.jid) &&
            (mirrorNamesMatch(g.subject, incomingSubject) ||
              (incomingLoose && normalizeMirrorNameLoose(g.subject) === incomingLoose)),
        );
        if (pendingIdx >= 0) {
          const updatedSourceGroups = sourceGroups.map((g, idx) =>
            idx === pendingIdx ? {jid: msg.groupJid, subject: incomingSubject.slice(0, 120)} : g,
          );
          const nextGroupMirror = {
            ...cfg,
            sourceGroups: updatedSourceGroups,
          };
          state.botConfig = {
            ...state.botConfig,
            whatsappGroupMirror: nextGroupMirror,
          };
          saveState(state);
          void saveWhatsappMirrorConfigToRedis(
            {
              targetGroupJid: state.botConfig.whatsappGroupJid || '',
              targetGroupName:
                state.botConfig.whatsappGroupName || DEFAULT_MIRROR_TARGET_GROUP_NAME,
              whatsappTemplate: state.botConfig.whatsappTemplate,
              groupMirror: nextGroupMirror,
              channelMirror:
                state.botConfig.whatsappChannelMirror || DEFAULT_WHATSAPP_CHANNEL_MIRROR_CONFIG,
              updatedAt: new Date().toISOString(),
            },
            {explicitUserEdit: false},
          ).catch(() => {});
          broadcast('bot:updated', state.botConfig);
          sourceMatch = updatedSourceGroups[pendingIdx];
          console.log(
            `[${formatBrasiliaTimestamp()}] [MirrorSync] Grupo vinculado por nome exato ao receber mensagem: "${sourceMatch.subject}" -> ${sourceMatch.jid}`,
          );
        }
      }
    }

    if (!sourceMatch) {
      if (!msg.fromMe && msg.upsertType === 'notify') {
        const linkedCount = sourceGroups.filter((g) => isRealWhatsappGroupJid(g.jid)).length;
        const knownSubject = getWhatsappGroupSubjectFromCache(msg.groupJid) || 'desconhecido';
        console.log(
          `[${formatBrasiliaTimestamp()}] [Mirror] Mensagem de grupo @g.us NÃO vinculado: jid=${msg.groupJid}${msg.remoteJidAlt ? ` (alt=${msg.remoteJidAlt})` : ''} | nome="${knownSubject}" | match=NÃO (vinculados=${linkedCount}/${sourceGroups.length})`,
        );
      }
      return;
    }

    console.log(
      `[${formatBrasiliaTimestamp()}] [Mirror] Mensagem recebida de grupo @g.us vinculado: "${sourceMatch.subject}" (${msg.groupJid}) | match=SIM | msg=${msg.messageId} | fromMe=${Boolean(msg.fromMe)} | type=${msg.upsertType || 'notify'} | chars=${(msg.text || '').length}`,
    );

    if (msg.fromMe) {
      console.log(
        `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: fromMe | origem="${sourceMatch.subject}" (${msg.groupJid}) | msg=${msg.messageId}`,
      );
      return;
    }
    if (msg.upsertType && msg.upsertType !== 'notify') {
      console.log(
        `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: evento de histórico (type=${msg.upsertType}) | origem="${sourceMatch.subject}" | msg=${msg.messageId}`,
      );
      return;
    }
    if (typeof msg.staleAgeSec === 'number' && msg.staleAgeSec > 5 * 60) {
      console.log(
        `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: mensagem antiga (${msg.staleAgeSec}s > 300s) | origem="${sourceMatch.subject}" | msg=${msg.messageId}`,
      );
      return;
    }
    if (!state.botConfig.enabled || !isWithinBotSchedule(state.botConfig)) {
      console.log(
        `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: bloqueada por filtro/BuyBox (bot desativado ou fora do horário configurado) | origem="${sourceMatch.subject}" | msg=${msg.messageId}`,
      );
      return;
    }
    if (!cfg.enabled) {
      console.log(
        `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: bloqueada por filtro/BuyBox (espelho de grupos desativado) | origem="${sourceMatch.subject}" | msg=${msg.messageId}`,
      );
      return;
    }
    if (!msg.text || !msg.text.trim()) {
      console.log(
        `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: sem texto ou sem URL | origem="${sourceMatch.subject}" | msg=${msg.messageId}`,
      );
      return;
    }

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
    const cfg = state.botConfig.whatsappChannelMirror || DEFAULT_WHATSAPP_CHANNEL_MIRROR_CONFIG;
    const sourceChannels = Array.isArray(cfg.sourceChannels) ? cfg.sourceChannels : [];

    let sourceMatch = sourceChannels.find(
      (ch) => ch.jid === msg.channelJid || (msg.remoteJidAlt && ch.jid === msg.remoteJidAlt),
    );
    if (
      !sourceMatch &&
      msg.channelName &&
      msg.channelName !== msg.channelJid &&
      sourceChannels.some((ch) => isPendingMirrorJid(ch.jid))
    ) {
      const incomingLoose = normalizeMirrorNameLoose(msg.channelName);
      const pendingIdx = sourceChannels.findIndex(
        (ch) =>
          isPendingMirrorJid(ch.jid) &&
          (mirrorNamesMatch(ch.name, msg.channelName) ||
            (incomingLoose && normalizeMirrorNameLoose(ch.name) === incomingLoose)),
      );
      if (pendingIdx >= 0) {
        const updatedSourceChannels = sourceChannels.map((ch, idx) =>
          idx === pendingIdx
            ? {...ch, jid: msg.channelJid, name: msg.channelName!.slice(0, 120)}
            : ch,
        );
        const nextChannelMirror = {
          ...cfg,
          sourceChannels: updatedSourceChannels,
        };
        state.botConfig = {
          ...state.botConfig,
          whatsappChannelMirror: nextChannelMirror,
        };
        saveState(state);
        void saveWhatsappMirrorConfigToRedis(
          {
            targetGroupJid: state.botConfig.whatsappGroupJid || '',
            targetGroupName:
              state.botConfig.whatsappGroupName || DEFAULT_MIRROR_TARGET_GROUP_NAME,
            whatsappTemplate: state.botConfig.whatsappTemplate,
            groupMirror:
              state.botConfig.whatsappGroupMirror || DEFAULT_WHATSAPP_GROUP_MIRROR_CONFIG,
            channelMirror: nextChannelMirror,
            updatedAt: new Date().toISOString(),
          },
          {explicitUserEdit: false},
        ).catch(() => {});
        broadcast('bot:updated', state.botConfig);
        sourceMatch = updatedSourceChannels[pendingIdx];
        console.log(
          `[${formatBrasiliaTimestamp()}] [MirrorSync] Canal vinculado por nome exato ao receber post: "${sourceMatch.name}" -> ${sourceMatch.jid}`,
        );
      }
    }

    if (!sourceMatch) {
      const linkedCount = sourceChannels.filter((ch) => isRealWhatsappChannelJid(ch.jid)).length;
      console.log(
        `[${formatBrasiliaTimestamp()}] [Mirror] Post de canal @newsletter NÃO vinculado: jid=${msg.channelJid}${msg.remoteJidAlt ? ` (alt=${msg.remoteJidAlt})` : ''} | nome="${msg.channelName || 'desconhecido'}" | match=NÃO (vinculados=${linkedCount}/${sourceChannels.length})`,
      );
      return;
    }

    console.log(
      `[${formatBrasiliaTimestamp()}] [Mirror] Post recebido de canal @newsletter vinculado: "${sourceMatch.name}" (${msg.channelJid}) | match=SIM | msg=${msg.messageId} | type=${msg.upsertType || 'poll/notify'} | chars=${(msg.text || '').length}`,
    );

    if (typeof msg.staleAgeSec === 'number' && msg.staleAgeSec > 5 * 60) {
      console.log(
        `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: mensagem antiga (${msg.staleAgeSec}s > 300s) | origem="${sourceMatch.name}" | msg=${msg.messageId}`,
      );
      return;
    }
    if (!state.botConfig.enabled || !isWithinBotSchedule(state.botConfig)) {
      console.log(
        `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: bloqueada por filtro/BuyBox (bot desativado ou fora do horário configurado) | origem="${sourceMatch.name}" | msg=${msg.messageId}`,
      );
      return;
    }
    if (!cfg.enabled) {
      console.log(
        `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: bloqueada por filtro/BuyBox (espelho de canais desativado) | origem="${sourceMatch.name}" | msg=${msg.messageId}`,
      );
      return;
    }
    if (!msg.text || !msg.text.trim()) {
      console.log(
        `[${formatBrasiliaTimestamp()}] [Mirror] ignorada: sem texto ou sem URL | origem="${sourceMatch.name}" | msg=${msg.messageId}`,
      );
      return;
    }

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
    couponDigestStartedAtMs = Date.now();
    try {
      const activeCoupons = state.coupons.filter((c) => c.active);
      if (activeCoupons.length === 0) {
        await raceWithSendTimeout(
          refreshStoreCoupons(),
          STAGE_STEP_TIMEOUT_MS,
          'atualização de cupons antes do resumo',
        ).catch(() => []);
      }
      const finalCoupons = getState().coupons.filter((c) => c.active);
      if (finalCoupons.length === 0) {
        return {ok: false, detail: 'Nenhum cupom ativo encontrado no momento.', couponsCount: 0};
      }

      const baseMessage = await raceWithSendTimeout(
        buildGroupCouponsDigestMessage(finalCoupons, groupName),
        STAGE_STEP_TIMEOUT_MS,
        'montagem da mensagem de cupons',
      );
      const {message, periodKeyToCommit} = applyFirstPeriodGreeting(baseMessage);
      let sentOk = false;
      let detail = '';

      if (hasDirectQrReady) {
        try {
          const directRes = await raceWithSendTimeout(
            sendWhatsappDirectToGroup(groupJid, message),
            WHATSAPP_SEND_TIMEOUT_MS,
            'envio de cupons no WhatsApp',
          );
          sentOk = directRes.ok;
          detail = directRes.detail;
        } catch (waErr) {
          detail = waErr instanceof Error ? waErr.message : String(waErr);
        }
      }

      if (!sentOk && parsedWebhook) {
        try {
          const resp = await fetch(parsedWebhook.toString(), {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            signal: AbortSignal.timeout(10_000),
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

      try {
        const tgResult = await raceWithSendTimeout(
          sendToConfiguredTelegramGroup(state.botConfig, {
            text: message,
            contextLabel: 'coupons',
          }),
          TELEGRAM_SEND_TIMEOUT_MS,
          'envio de cupons no Telegram',
        );
        if (tgResult) {
          if (tgResult.ok) {
            sentOk = true;
            detail = detail ? `${detail} • ${tgResult.detail}` : tgResult.detail;
          } else {
            detail = detail ? `${detail} • ${tgResult.detail}` : tgResult.detail;
          }
        }
      } catch (tgErr) {
        const tgErrMsg = tgErr instanceof Error ? tgErr.message : String(tgErr);
        detail = detail ? `${detail} • Erro Telegram: ${tgErrMsg}` : `Erro Telegram: ${tgErrMsg}`;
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
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(
        `[${formatBrasiliaTimestamp()}] [WhatsApp Coupons] Erro/timeout ao enviar resumo de cupons: ${errMsg}`,
      );
      return {ok: false, detail: `Erro ao enviar cupons: ${errMsg}`, couponsCount: 0};
    } finally {
      isSendingCouponGroupDigest = false;
      couponDigestStartedAtMs = 0;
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
    restartQueueAndReconnectWhatsapp,
    runWhatsappQueueStallWatchdog,
    handleIncomingGroupMessageForMirror,
    handleIncomingChannelMessageForMirror,
    buildGroupCouponsDigestMessage,
    forwardCouponsToWhatsappGroup,
    isSendingCouponGroupDigest: () => isSendingCouponGroupDigest,
  };
}

export type WhatsappDispatchEngine = ReturnType<typeof createWhatsappDispatchEngine>;
