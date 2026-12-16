import React, {useEffect, useMemo, useRef, useState} from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  ExternalLink,
  Link2,
  Loader2,
  MessageCircle,
  RotateCcw,
  Send,
  Sparkles,
  Tag,
} from 'lucide-react';
import type {StoreConfig} from '../types.ts';
import {useAuth} from '../contexts/AuthContext.tsx';
import {
  buildAffiliateUrl,
  DEFAULT_WHATSAPP_TEMPLATE,
  formatWhatsAppPromoMessage,
  isShortAffiliateUrl,
} from '../utils/affiliate.ts';
import {ProductImage} from './ProductImage.tsx';

interface AdminManualDealPublisherPanelProps {
  stores?: StoreConfig[];
  whatsappTemplate?: string;
  whatsappGroupName?: string;
  defaultExpanded?: boolean;
}

interface InspectManualDealResponse {
  ok?: boolean;
  rawUrl?: string;
  finalUrl?: string;
  affiliateUrl?: string;
  affiliateConverted?: boolean;
  affiliateConversionError?: string;
  storeId?: string;
  storeName?: string;
  productName?: string;
  brand?: string;
  imageUrl?: string;
  announcedPrice?: number | null;
  referencePrice?: number | null;
  formattedPrice?: string;
  formattedReferencePrice?: string;
  priceExtractionLayer?: string;
  installments?: string;
  couponCode?: string;
  couponLabel?: string;
  couponAutoChecked?: boolean;
  shipping?: string;
  usedMlOfficialShortlink?: boolean;
  mlSessionConnected?: boolean;
  mlWarning?: string;
  template?: string;
  groupName?: string;
  error?: string;
}

const CAPTCHA_URL_BLOCK_RE =
  /(?:\/captcha\/|web-risk-verification|account-verification|security-check)/i;

function isCaptchaOrBlockedUrl(value: string | null | undefined): boolean {
  return Boolean(value && CAPTCHA_URL_BLOCK_RE.test(value));
}

function isValidOfficialMlLink(value: string | null | undefined): boolean {
  return Boolean(
    value &&
      /^https?:\/\/(?:meli\.la\/[A-Za-z0-9_-]+|www\.mercadolivre\.com\/sec\/[A-Za-z0-9_-]+|mercadolivre\.com\/sec\/[A-Za-z0-9_-]+)/i.test(
        value.trim(),
      ),
  );
}

function parsePriceInput(val: string): number {
  const cleaned = val
    .replace(/[R$\s]/gi, '')
    .replace(/\.(?=\d{3}(?:[.,]|$))/g, '')
    .replace(',', '.')
    .trim();
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 100) / 100 : 0;
}

export const AdminManualDealPublisherPanel: React.FC<AdminManualDealPublisherPanelProps> = ({
  stores = [],
  whatsappTemplate,
  whatsappGroupName,
  defaultExpanded = false,
}) => {
  const {isAdmin, getAdminAuthHeaders} = useAuth();
  const [expanded, setExpanded] = useState(defaultExpanded);

  const [urlInput, setUrlInput] = useState('');
  const [inspecting, setInspecting] = useState(false);
  const [hasInspected, setHasInspected] = useState(false);

  const [rawUrl, setRawUrl] = useState('');
  const [affiliateUrl, setAffiliateUrl] = useState('');
  const [storeId, setStoreId] = useState('mercadolivre');
  const [storeName, setStoreName] = useState('Mercado Livre');
  const [productName, setProductName] = useState('');
  const [priceInput, setPriceInput] = useState('');
  const [oldPriceInput, setOldPriceInput] = useState('');
  const [installmentsInput, setInstallmentsInput] = useState('');
  const [couponInput, setCouponInput] = useState('');
  const [couponStatusLabel, setCouponStatusLabel] = useState('');
  const [imageUrlInput, setImageUrlInput] = useState('');
  const [publishToSiteFeed, setPublishToSiteFeed] = useState(true);

  const [serverTemplate, setServerTemplate] = useState<string>(
    whatsappTemplate || DEFAULT_WHATSAPP_TEMPLATE,
  );
  const [serverGroupName, setServerGroupName] = useState<string>(
    whatsappGroupName || 'Grupo VIP Mega Achados 027',
  );
  const [usedMlOfficialShortlink, setUsedMlOfficialShortlink] = useState(false);
  const [affiliateConverted, setAffiliateConverted] = useState(false);
  const [affiliateConversionError, setAffiliateConversionError] = useState<string | null>(null);
  const [mlWarning, setMlWarning] = useState<string | null>(null);
  const affiliateInputRef = useRef<HTMLInputElement | null>(null);

  const [customMessageOverride, setCustomMessageOverride] = useState<string | null>(null);
  const [publishingMode, setPublishingMode] = useState<'send_now' | 'enqueue' | null>(null);
  const [copiedField, setCopiedField] = useState<'link' | 'message' | null>(null);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error' | 'warning';
    text: string;
  } | null>(null);

  useEffect(() => {
    if (whatsappTemplate) setServerTemplate(whatsappTemplate);
  }, [whatsappTemplate]);

  useEffect(() => {
    if (whatsappGroupName) setServerGroupName(whatsappGroupName);
  }, [whatsappGroupName]);

  const activeStore = useMemo(
    () => stores.find((s) => s.id === storeId) || null,
    [stores, storeId],
  );

  const numericPrice = useMemo(() => parsePriceInput(priceInput), [priceInput]);
  const numericOldPrice = useMemo(() => parsePriceInput(oldPriceInput), [oldPriceInput]);

  const computedDiscount = useMemo(() => {
    if (numericPrice > 0 && numericOldPrice > numericPrice) {
      return Math.max(1, Math.round(((numericOldPrice - numericPrice) / numericOldPrice) * 100));
    }
    return 0;
  }, [numericPrice, numericOldPrice]);

  const autoFormattedMessage = useMemo(() => {
    const effectiveProduct = productName.trim() || 'Nome do Produto em Oferta';
    const effectiveStore = storeName.trim() || activeStore?.name || 'Loja Oficial';
    const effectiveLink = affiliateUrl.trim() || rawUrl.trim() || 'https://meli.la/seu-link';

    return formatWhatsAppPromoMessage({
      template: serverTemplate || whatsappTemplate || DEFAULT_WHATSAPP_TEMPLATE,
      productName: effectiveProduct,
      storeName: effectiveStore,
      oldPrice: numericOldPrice > numericPrice ? numericOldPrice : null,
      newPrice: numericPrice > 0 ? numericPrice : 199.9,
      discountPercent: computedDiscount > 0 ? computedDiscount : null,
      affiliateUrl: effectiveLink,
      payment: installmentsInput.trim(),
      coupon: couponInput.trim(),
      groupName: serverGroupName || whatsappGroupName || 'Grupo VIP Mega Achados 027',
    });
  }, [
    productName,
    storeName,
    activeStore,
    affiliateUrl,
    rawUrl,
    serverTemplate,
    whatsappTemplate,
    numericOldPrice,
    numericPrice,
    computedDiscount,
    installmentsInput,
    couponInput,
    serverGroupName,
    whatsappGroupName,
  ]);

  const effectiveMessage =
    customMessageOverride !== null ? customMessageOverride : autoFormattedMessage;

  const hasBlockedCaptchaLink = useMemo(
    () =>
      isCaptchaOrBlockedUrl(affiliateUrl) ||
      isCaptchaOrBlockedUrl(rawUrl) ||
      isCaptchaOrBlockedUrl(effectiveMessage),
    [affiliateUrl, rawUrl, effectiveMessage],
  );

  const isEffectivelyConverted = useMemo(() => {
    const trimmed = affiliateUrl.trim();
    if (!trimmed || isCaptchaOrBlockedUrl(trimmed)) return false;
    if (storeId === 'mercadolivre') {
      return isValidOfficialMlLink(trimmed) || (affiliateConverted && usedMlOfficialShortlink);
    }
    return affiliateConverted;
  }, [affiliateUrl, storeId, affiliateConverted, usedMlOfficialShortlink]);

  if (!isAdmin) {
    return null;
  }

  const runInspectLink = async (rawUrlToInspect: string) => {
    const trimmed = rawUrlToInspect.trim();
    if (!trimmed) {
      setFeedback({
        type: 'error',
        text: 'Cole o link do produto (Amazon, Mercado Livre, Shopee, KaBuM ou Magalu) para converter.',
      });
      return;
    }

    setInspecting(true);
    setFeedback(null);
    setMlWarning(null);
    setAffiliateConversionError(null);

    try {
      const headers = await getAdminAuthHeaders();
      const res = await fetch('/api/admin/manual-deal/inspect', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({url: trimmed}),
      });
      const data = (await res.json()) as InspectManualDealResponse;
      if (!res.ok || !data.ok) {
        setFeedback({
          type: 'error',
          text: data.error || 'Não foi possível analisar e converter este link agora.',
        });
        return;
      }

      const nextStoreId = data.storeId || 'mercadolivre';
      const nextRawUrl = data.rawUrl || trimmed;
      const nextAffiliateUrl = data.affiliateUrl || nextRawUrl;
      const nextHasCaptcha = isCaptchaOrBlockedUrl(nextAffiliateUrl);
      const nextUsedMlShort =
        !nextHasCaptcha &&
        (Boolean(data.usedMlOfficialShortlink) || isValidOfficialMlLink(nextAffiliateUrl));
      const nextConverted =
        !nextHasCaptcha &&
        (typeof data.affiliateConverted === 'boolean'
          ? data.affiliateConverted
          : nextStoreId === 'mercadolivre'
            ? nextUsedMlShort
            : true);
      const nextConversionErr = nextHasCaptcha
        ? 'Link de CAPTCHA/verificação detectado. Atualize os cookies na aba Afiliados ou cole o link meli.la manualmente.'
        : data.affiliateConversionError || data.mlWarning || null;

      setHasInspected(true);
      setExpanded(true);
      setCustomMessageOverride(null);
      setRawUrl(nextRawUrl);
      setAffiliateUrl(nextHasCaptcha ? nextRawUrl : nextAffiliateUrl);
      if (data.storeId) setStoreId(data.storeId);
      if (data.storeName) setStoreName(data.storeName);
      setProductName(data.productName || '');
      setImageUrlInput(data.imageUrl || '');
      const formattedOfferPrice =
        data.formattedPrice && data.formattedPrice.trim()
          ? data.formattedPrice.trim()
          : typeof data.announcedPrice === 'number' && data.announcedPrice > 0
            ? data.announcedPrice.toFixed(2).replace('.', ',')
            : '';
      const formattedPrevPrice =
        data.formattedReferencePrice && data.formattedReferencePrice.trim()
          ? data.formattedReferencePrice.trim()
          : typeof data.referencePrice === 'number' && data.referencePrice > 0
            ? data.referencePrice.toFixed(2).replace('.', ',')
            : '';
      setPriceInput(formattedOfferPrice);
      setOldPriceInput(formattedPrevPrice);
      setInstallmentsInput((data.installments || '').trim());
      setCouponInput((data.couponCode || '').trim().toUpperCase());
      setCouponStatusLabel(
        data.couponLabel ||
          (data.couponCode
            ? `Cupom ${data.couponCode} preenchido automaticamente`
            : 'Sem cupom ativo (verificado no link)'),
      );
      if (data.template) setServerTemplate(data.template);
      if (data.groupName) setServerGroupName(data.groupName);

      setUsedMlOfficialShortlink(nextUsedMlShort);
      setAffiliateConverted(nextConverted);
      setAffiliateConversionError(nextConverted ? null : nextConversionErr);
      setMlWarning(nextConverted ? null : nextConversionErr);

      setFeedback({
        type: !nextConverted ? 'error' : nextConversionErr ? 'warning' : 'success',
        text: !nextConverted
          ? nextConversionErr ||
            'Falha na conversão de afiliado (sessão expirada ou bloqueio do Mercado Livre). Atualize os cookies na aba Afiliados ou cole o link meli.la manualmente.'
          : `Tudo preenchido automaticamente (${data.storeName || 'Loja'}) — valor, foto, cupom e seu link de afiliado já estão prontos! É só clicar em Postar Agora no Grupo.`,
      });
    } catch {
      setFeedback({
        type: 'error',
        text: 'Falha de conexão ao analisar o link. Tente novamente.',
      });
    } finally {
      setInspecting(false);
    }
  };

  const handleInspectLink = async (e: React.FormEvent) => {
    e.preventDefault();
    await runInspectLink(urlInput);
  };

  const handleUrlPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData?.getData('text') || '';
    if (pasted && /https?:\/\/|meli\.la|amzn\.to|shp\.ee|shopee\.com|mercadolivre\.com|amazon\.com|kabum\.com|magalu|magazineluiza/i.test(pasted)) {
      e.preventDefault();
      const cleanPasted = pasted.trim();
      setUrlInput(cleanPasted);
      void runInspectLink(cleanPasted);
    }
  };

  const handleStoreChange = (nextStoreId: string) => {
    setStoreId(nextStoreId);
    const matched = stores.find((s) => s.id === nextStoreId);
    if (matched) {
      setStoreName(matched.name);
      if (rawUrl && !isShortAffiliateUrl(affiliateUrl)) {
        setAffiliateUrl(buildAffiliateUrl(rawUrl, matched));
      }
    }
  };

  const handlePriceInputChange = (val: string) => {
    setPriceInput(val);
    const parsed = parsePriceInput(val);
    if (parsed > 0 && (!installmentsInput || /de R\$\s*[\d.,]+/i.test(installmentsInput))) {
      const prefix = activeStore?.installmentsInfo || '10x sem juros';
      const countMatch = prefix.match(/(\d+)\s*x/i);
      const count = countMatch ? Math.max(1, Number(countMatch[1])) : 10;
      const perInstallment = (parsed / count).toFixed(2).replace('.', ',');
      setInstallmentsInput(`${prefix} de R$ ${perInstallment}`);
    }
  };

  const handleCopyText = async (field: 'link' | 'message', text: string) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      window.setTimeout(() => {
        setCopiedField((prev) => (prev === field ? null : prev));
      }, 2200);
    } catch {
      // Ignore clipboard error
    }
  };

  const handlePublish = async (dispatchMode: 'send_now' | 'enqueue') => {
    const cleanRaw = rawUrl.trim() || urlInput.trim();
    if (!cleanRaw) {
      setFeedback({type: 'error', text: 'Cole e converta o link do produto primeiro.'});
      return;
    }
    if (
      isCaptchaOrBlockedUrl(affiliateUrl) ||
      isCaptchaOrBlockedUrl(cleanRaw) ||
      isCaptchaOrBlockedUrl(effectiveMessage)
    ) {
      setFeedback({
        type: 'error',
        text: 'Envio bloqueado: o link contém uma página de CAPTCHA/verificação do Mercado Livre (/captcha/ ou web-risk-verification). Cole o link meli.la válido no campo "Link de Afiliado no Anúncio".',
      });
      affiliateInputRef.current?.focus();
      return;
    }
    if (!productName.trim() || productName.trim().length < 3) {
      setFeedback({type: 'error', text: 'Informe o nome do produto antes de postar no grupo.'});
      return;
    }
    if (numericPrice <= 0) {
      setFeedback({
        type: 'error',
        text: 'Informe o valor da oferta no campo "Por (R$)" antes de postar.',
      });
      return;
    }

    setPublishingMode(dispatchMode);
    setFeedback(null);

    try {
      const headers = await getAdminAuthHeaders();
      const res = await fetch('/api/admin/manual-deal/publish', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          rawUrl: cleanRaw,
          affiliateUrl: affiliateUrl.trim(),
          storeId,
          storeName,
          productName: productName.trim(),
          announcedPrice: numericPrice,
          referencePrice: numericOldPrice > numericPrice ? numericOldPrice : numericPrice,
          installments: installmentsInput.trim(),
          couponCode: couponInput.trim(),
          imageUrl: imageUrlInput.trim(),
          customMessage: customMessageOverride !== null ? customMessageOverride.trim() : undefined,
          dispatchMode,
          publishToSiteFeed,
        }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        sentToGroup?: boolean;
        queuedInGroup?: boolean;
        detail?: string;
        error?: string;
      };

      if (!res.ok || !data.ok) {
        setFeedback({
          type: 'error',
          text: data.error || 'Não foi possível postar a oferta no grupo agora.',
        });
        return;
      }

      setFeedback({
        type: data.sentToGroup || data.queuedInGroup ? 'success' : 'warning',
        text:
          data.detail ||
          (dispatchMode === 'send_now'
            ? 'Oferta enviada para o grupo do WhatsApp com seu link de afiliado!'
            : 'Oferta colocada na fila do grupo!'),
      });
    } catch {
      setFeedback({
        type: 'error',
        text: 'Erro de conexão ao enviar oferta para o servidor.',
      });
    } finally {
      setPublishingMode(null);
    }
  };

  return (
    <div className="rounded-2xl bg-white dark:bg-[#13141A] border-2 border-amber-500/40 dark:border-yellow-400/35 shadow-sm overflow-hidden">
      {/* Header / Quick Link Input Bar */}
      <div className="p-4 sm:p-5 bg-gradient-to-r from-amber-500/10 via-red-500/5 to-transparent dark:from-yellow-400/10 dark:via-amber-500/5 dark:to-transparent">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-500/15 dark:bg-yellow-400/15 border border-amber-500/30 dark:border-yellow-400/30 flex items-center justify-center shrink-0">
              <Sparkles className="w-5 h-5 text-amber-600 dark:text-yellow-400" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm sm:text-base font-extrabold text-zinc-950 dark:text-white">
                  Achou uma Oferta Boa? Converter Link & Postar no Grupo
                </h2>
                <span className="px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider bg-amber-500/15 text-amber-700 dark:bg-yellow-400/15 dark:text-yellow-300 border border-amber-500/30 dark:border-yellow-400/30">
                  Mesma Formatação do Bot
                </span>
              </div>
              <p className="mt-0.5 text-xs text-zinc-600 dark:text-zinc-400">
                Cole o link de qualquer produto (Mercado Livre, Amazon, Shopee, KaBuM ou Magalu). O
                sistema converte para o seu afiliado (<span className="font-mono-num">meli.la</span>{' '}
                / tag oficial), puxa foto e título e posta no grupo com a mesma formatação do bot.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="self-end sm:self-center min-h-[36px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#0B0C10] hover:bg-zinc-50 dark:hover:bg-zinc-900 text-xs font-semibold text-zinc-700 dark:text-zinc-300 inline-flex items-center gap-1.5 shrink-0 transition-colors"
          >
            <span>{expanded ? 'Recolher Editor' : 'Abrir Editor Completo'}</span>
            {expanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>
        </div>

        {/* Always-Visible Paste URL Form */}
        <form onSubmit={handleInspectLink} className="mt-3.5 flex flex-col sm:flex-row gap-2.5">
          <div className="relative flex-1">
            <Link2 className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              onPaste={handleUrlPaste}
              placeholder="Cole aqui o link do produto (preenche valor, foto, cupom e afiliado sozinho!)"
              className="w-full min-h-[44px] pl-10 pr-3.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#0B0C10] text-xs sm:text-sm text-zinc-950 dark:text-white placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-amber-500 dark:focus:ring-yellow-400"
            />
          </div>
          <button
            type="submit"
            disabled={inspecting}
            className="min-h-[44px] px-5 rounded-xl bg-red-600 hover:bg-red-700 dark:bg-yellow-400 dark:hover:bg-yellow-300 disabled:opacity-60 text-white dark:text-zinc-950 text-xs sm:text-sm font-extrabold inline-flex items-center justify-center gap-2 shrink-0 transition-colors shadow-sm"
          >
            {inspecting ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Buscando Dados no Link...</span>
              </>
            ) : (
              <>
                <Sparkles className="w-4 h-4" />
                <span>Converter para Meu Afiliado</span>
              </>
            )}
          </button>
        </form>

        {feedback && !expanded && (
          <div
            className={`mt-3 rounded-xl px-3.5 py-2.5 text-xs font-medium flex items-center gap-2 ${
              feedback.type === 'success'
                ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25'
                : feedback.type === 'warning'
                  ? 'bg-amber-500/10 text-amber-800 dark:text-yellow-300 border border-amber-500/25'
                  : 'bg-red-500/10 text-red-600 dark:text-red-400 border border-red-500/25'
            }`}
          >
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{feedback.text}</span>
          </div>
        )}
      </div>

      {/* Expanded Deal Composer + Formatted Group Preview */}
      {(expanded || hasInspected) && (
        <div className="p-4 sm:p-5 border-t border-zinc-200 dark:border-zinc-800 space-y-4">
          {feedback && (
            <div
              className={`rounded-xl px-3.5 py-2.5 text-xs font-medium flex items-center gap-2 ${
                feedback.type === 'success'
                  ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25'
                  : feedback.type === 'warning'
                    ? 'bg-amber-500/10 text-amber-800 dark:text-yellow-300 border border-amber-500/25'
                    : 'bg-red-500/10 text-red-600 dark:text-red-400 border border-red-500/25'
              }`}
            >
              {feedback.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0" />
              )}
              <span>{feedback.text}</span>
            </div>
          )}

          {/* Converted Affiliate Link Banner — Green ONLY when actually converted and free of CAPTCHA */}
          {affiliateUrl && isEffectivelyConverted && !hasBlockedCaptchaLink && (
            <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 dark:bg-emerald-950/20 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700 dark:text-emerald-400">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    Seu Link de Afiliado Convertido ({storeName})
                  </span>
                  {storeId === 'mercadolivre' && (
                    <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/20 text-emerald-700 dark:text-emerald-300">
                      Prefixo Oficial meli.la Ativo
                    </span>
                  )}
                </div>
                <p className="text-xs font-mono-num text-zinc-800 dark:text-zinc-200 truncate">
                  {affiliateUrl}
                </p>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void handleCopyText('link', affiliateUrl)}
                  className="min-h-[36px] px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5 transition-colors"
                >
                  {copiedField === 'link' ? (
                    <>
                      <Check className="w-3.5 h-3.5" />
                      <span>Link Copiado!</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      <span>Copiar Link Afiliado</span>
                    </>
                  )}
                </button>
                <a
                  href={affiliateUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="min-h-[36px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#0B0C10] text-xs font-semibold text-zinc-700 dark:text-zinc-300 inline-flex items-center gap-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-900"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Abrir</span>
                </a>
              </div>
            </div>
          )}

          {/* Failed / Pending Conversion Warning Banner */}
          {hasInspected && (!isEffectivelyConverted || hasBlockedCaptchaLink) && (
            <div className="rounded-xl border border-red-500/35 bg-red-500/5 dark:bg-red-950/25 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-red-700 dark:text-red-400">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                    {hasBlockedCaptchaLink
                      ? 'Link Bloqueado por CAPTCHA / Verificação de Segurança'
                      : `Link de Afiliado NÃO Convertido (${storeName})`}
                  </span>
                </div>
                <p className="text-xs text-red-700 dark:text-red-300 leading-relaxed">
                  {hasBlockedCaptchaLink
                    ? 'O link atual aponta para uma tela de CAPTCHA/verificação (/captcha/ ou web-risk-verification) e o envio no WhatsApp está bloqueado. Cole seu link meli.la válido manualmente abaixo.'
                    : affiliateConversionError ||
                      mlWarning ||
                      'Falha na conversão de afiliado (sessão expirada ou bloqueio do Mercado Livre). Atualize os cookies na aba Afiliados ou cole o link meli.la manualmente.'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  affiliateInputRef.current?.focus();
                  affiliateInputRef.current?.select();
                }}
                className="min-h-[36px] px-3.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 shrink-0 transition-colors"
              >
                <Link2 className="w-3.5 h-3.5" />
                <span>Colar meli.la Manualmente</span>
              </button>
            </div>
          )}

          {/* 2-Column Layout: Product Details Left | Formatted WhatsApp Preview Right */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
            {/* Left: Editable Product Fields */}
            <div className="lg:col-span-7 space-y-3.5">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1">
                    Nome do Produto *
                  </label>
                  <input
                    type="text"
                    value={productName}
                    onChange={(e) => setProductName(e.target.value)}
                    placeholder="Ex: Tênis Jada Feminino Puma"
                    className="w-full min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs sm:text-sm text-zinc-950 dark:text-white focus:outline-none focus:ring-2 focus:ring-amber-500 dark:focus:ring-yellow-400"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1">
                    Loja
                  </label>
                  {stores.length > 0 ? (
                    <select
                      value={storeId}
                      onChange={(e) => handleStoreChange(e.target.value)}
                      className="w-full min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs sm:text-sm text-zinc-950 dark:text-white focus:outline-none focus:ring-2 focus:ring-amber-500 dark:focus:ring-yellow-400"
                    >
                      {stores.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type="text"
                      value={storeName}
                      onChange={(e) => setStoreName(e.target.value)}
                      className="w-full min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs sm:text-sm text-zinc-950 dark:text-white"
                    />
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1">
                    Valor da Oferta (Por R$) · Auto
                  </label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={priceInput}
                    onChange={(e) => handlePriceInputChange(e.target.value)}
                    placeholder="Preenchido pelo link"
                    className="w-full min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-sm font-mono-num font-bold text-emerald-700 dark:text-emerald-400 focus:outline-none focus:ring-2 focus:ring-amber-500 dark:focus:ring-yellow-400"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1">
                    Preço Anterior (De R$) · Auto
                  </label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={oldPriceInput}
                    onChange={(e) => setOldPriceInput(e.target.value)}
                    placeholder="Preenchido pelo link"
                    className="w-full min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-sm font-mono-num text-zinc-700 dark:text-zinc-300 focus:outline-none focus:ring-2 focus:ring-amber-500 dark:focus:ring-yellow-400"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1 flex items-center gap-1">
                    <Tag className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
                    <span>Cupom · Auto</span>
                  </label>
                  <input
                    type="text"
                    value={couponInput}
                    onChange={(e) => setCouponInput(e.target.value.toUpperCase())}
                    placeholder="Sem cupom ativo no link"
                    className="w-full min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs sm:text-sm font-mono-num uppercase text-zinc-950 dark:text-white focus:outline-none focus:ring-2 focus:ring-amber-500 dark:focus:ring-yellow-400"
                  />
                  {couponStatusLabel && (
                    <p className="mt-1 text-[10px] text-zinc-500 dark:text-zinc-400 truncate">
                      {couponStatusLabel}
                    </p>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1">
                    Parcelamento / Pagamento (Opcional)
                  </label>
                  <input
                    type="text"
                    value={installmentsInput}
                    onChange={(e) => setInstallmentsInput(e.target.value)}
                    placeholder="Ex: 12x sem juros de R$ 19,65 ou à vista no Pix"
                    className="w-full min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs text-zinc-950 dark:text-white focus:outline-none focus:ring-2 focus:ring-amber-500 dark:focus:ring-yellow-400"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1">
                    Link de Afiliado no Anúncio
                  </label>
                  <input
                    ref={affiliateInputRef}
                    type="text"
                    value={affiliateUrl}
                    onChange={(e) => {
                      const nextVal = e.target.value;
                      setAffiliateUrl(nextVal);
                      if (isCaptchaOrBlockedUrl(nextVal)) {
                        setAffiliateConverted(false);
                        setUsedMlOfficialShortlink(false);
                      } else if (storeId === 'mercadolivre' && isValidOfficialMlLink(nextVal)) {
                        setAffiliateConverted(true);
                        setUsedMlOfficialShortlink(true);
                        setAffiliateConversionError(null);
                        setMlWarning(null);
                      }
                    }}
                    placeholder="https://meli.la/..."
                    className={`w-full min-h-[40px] px-3 rounded-xl border bg-zinc-50 dark:bg-[#0B0C10] text-xs font-mono-num text-zinc-950 dark:text-white focus:outline-none focus:ring-2 ${
                      hasBlockedCaptchaLink || (hasInspected && !isEffectivelyConverted)
                        ? 'border-red-500/70 focus:ring-red-500'
                        : 'border-zinc-200 dark:border-zinc-700 focus:ring-amber-500 dark:focus:ring-yellow-400'
                    }`}
                  />
                </div>
              </div>

              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
                <div className="flex-1">
                  <label className="block text-xs font-semibold text-zinc-700 dark:text-zinc-300 mb-1">
                    URL da Imagem do Produto (enviada junto no WhatsApp)
                  </label>
                  <input
                    type="text"
                    value={imageUrlInput}
                    onChange={(e) => setImageUrlInput(e.target.value)}
                    placeholder="https://..."
                    className="w-full min-h-[38px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs text-zinc-950 dark:text-white focus:outline-none focus:ring-2 focus:ring-amber-500 dark:focus:ring-yellow-400"
                  />
                </div>
                {imageUrlInput && (
                  <div className="w-14 h-14 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#0B0C10] p-1 shrink-0 flex items-center justify-center overflow-hidden">
                    <ProductImage
                      src={imageUrlInput}
                      alt={productName || 'Foto do produto'}
                      className="w-full h-full object-contain"
                    />
                  </div>
                )}
              </div>

              <label className="inline-flex items-center gap-2 text-xs text-zinc-700 dark:text-zinc-300 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={publishToSiteFeed}
                  onChange={(e) => setPublishToSiteFeed(e.target.checked)}
                  className="rounded border-zinc-300 text-red-600 focus:ring-red-500"
                />
                <span>
                  Publicar também na vitrine de <strong>Promoções de Produtos</strong> do site
                </span>
              </label>
            </div>

            {/* Right: Formatted WhatsApp Group Message Preview & Send Actions */}
            <div className="lg:col-span-5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-[#0B0C10] p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-zinc-900 dark:text-white flex items-center gap-1.5">
                  <MessageCircle className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                  <span>Prévia da Mensagem (Formatação Oficial do Bot)</span>
                </span>
                {customMessageOverride !== null && (
                  <button
                    type="button"
                    onClick={() => setCustomMessageOverride(null)}
                    className="text-[11px] font-semibold text-amber-700 dark:text-yellow-400 hover:underline inline-flex items-center gap-1"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Restaurar Padrão</span>
                  </button>
                )}
              </div>

              <textarea
                rows={9}
                value={effectiveMessage}
                onChange={(e) => setCustomMessageOverride(e.target.value)}
                className="w-full p-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-xs font-mono-num text-zinc-900 dark:text-zinc-100 leading-relaxed focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />

              <div className="flex flex-col gap-2">
                {hasBlockedCaptchaLink && (
                  <p className="text-[11px] font-semibold text-red-600 dark:text-red-400 flex items-center gap-1.5">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                    <span>
                      Envio bloqueado: remova a URL de CAPTCHA/verificação antes de postar no grupo.
                    </span>
                  </p>
                )}

                <button
                  type="button"
                  disabled={publishingMode !== null || hasBlockedCaptchaLink}
                  onClick={() => void handlePublish('send_now')}
                  className="w-full min-h-[44px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs sm:text-sm font-extrabold inline-flex items-center justify-center gap-2 transition-colors shadow-sm"
                >
                  {publishingMode === 'send_now' ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Enviando para o Grupo WhatsApp...</span>
                    </>
                  ) : (
                    <>
                      <Send className="w-4 h-4" />
                      <span>Postar Agora no Grupo WhatsApp (Com Foto)</span>
                    </>
                  )}
                </button>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={publishingMode !== null || hasBlockedCaptchaLink}
                    onClick={() => void handlePublish('enqueue')}
                    className="min-h-[38px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50 disabled:cursor-not-allowed text-xs font-bold text-zinc-800 dark:text-zinc-200 inline-flex items-center justify-center gap-1.5 transition-colors"
                  >
                    {publishingMode === 'enqueue' ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Clock className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
                    )}
                    <span>Por na Fila Anti-Ban</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => void handleCopyText('message', effectiveMessage)}
                    className="min-h-[38px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] hover:bg-zinc-100 dark:hover:bg-zinc-800 text-xs font-bold text-zinc-800 dark:text-zinc-200 inline-flex items-center justify-center gap-1.5 transition-colors"
                  >
                    {copiedField === 'message' ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-500" />
                        <span>Mensagem Copiada!</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        <span>Copiar Mensagem</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
