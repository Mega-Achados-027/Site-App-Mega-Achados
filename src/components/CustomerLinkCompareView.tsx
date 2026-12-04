import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  AlertCircle,
  Bell,
  BellRing,
  Check,
  CheckCircle2,
  ClipboardPaste,
  Copy,
  ExternalLink,
  Link2,
  Loader2,
  LogIn,
  MessageCircle,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  Store,
  Ticket,
  Trash2,
  TrendingDown,
  X,
} from 'lucide-react';
import type {
  CustomerLinkCompareResult,
  CustomerPriceWatch,
  LinkCompareStoreOffer,
  StoreConfig,
} from '../types.ts';
import {useAuth} from '../contexts/AuthContext.tsx';
import {formatBRL, formatRelativeTime} from '../utils/format.ts';
import {formatPhoneDisplay, normalizePhoneE164} from '../utils/phone.ts';
import {ProductImage} from './ProductImage.tsx';

interface CustomerLinkCompareViewProps {
  stores: StoreConfig[];
  onRequireAuth: (mode?: 'login' | 'signup') => void;
}

const EXAMPLE_SEARCHES = [
  'iPhone 15 128GB',
  'PlayStation 5 Slim',
  'Air Fryer Mondial 5L',
  'Fone Sony WH-1000XM5',
];

function parseTargetInput(raw: string): number | null {
  const cleaned = raw.trim().replace(/[^\d.,]/g, '');
  if (!cleaned) return null;
  let normalized = cleaned;
  if (cleaned.includes(',') && cleaned.includes('.')) {
    normalized =
      cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')
        ? cleaned.replace(/\./g, '').replace(',', '.')
        : cleaned.replace(/,/g, '');
  } else if (cleaned.includes(',')) {
    const dec = cleaned.split(',').pop() || '';
    normalized = dec.length <= 2 ? cleaned.replace(',', '.') : cleaned.replace(/,/g, '');
  }
  const n = Number(normalized);
  if (!Number.isFinite(n) || n < 1 || n > 500_000) return null;
  return Math.round(n * 100) / 100;
}

function formatInputPrice(value: number): string {
  return value.toFixed(2).replace('.', ',');
}

interface StoreHistoryChartCardProps {
  offer: LinkCompareStoreOffer;
  rankIndex: number;
  isCheapest: boolean;
  lowestGlobalPrice: number | null;
  targetMaxPrice: number | null;
  copiedCoupon: string | null;
  onCopyCoupon: (code: string) => void;
}

const StoreHistoryChartCard: React.FC<StoreHistoryChartCardProps> = ({
  offer,
  rankIndex,
  isCheapest,
  lowestGlobalPrice,
  targetMaxPrice,
  copiedCoupon,
  onCopyCoupon,
}) => {
  const chartGradientId = useMemo(
    () => `hist-grad-${offer.storeId.replace(/[^a-zA-Z0-9_-]/g, '')}-${rankIndex}`,
    [offer.storeId, rankIndex],
  );

  const strokeColor = isCheapest ? '#10B981' : offer.storeAccentHex || '#F59E0B';
  const currentPrice = offer.price ?? 0;
  const diffFromBest =
    lowestGlobalPrice !== null && currentPrice > lowestGlobalPrice
      ? currentPrice - lowestGlobalPrice
      : 0;
  const isTargetMet =
    targetMaxPrice !== null && currentPrice > 0 && currentPrice <= targetMaxPrice;

  const yDomain = useMemo((): [number, number] => {
    const vals = offer.history.map((h) => h.price);
    if (targetMaxPrice !== null && targetMaxPrice > 0) {
      // Only expand Y axis toward target if target is reasonably within 45% of price range
      const minHist = Math.min(...vals);
      const maxHist = Math.max(...vals);
      if (targetMaxPrice >= minHist * 0.55 && targetMaxPrice <= maxHist * 1.45) {
        vals.push(targetMaxPrice);
      }
    }
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const pad = Math.max((max - min) * 0.14, min * 0.03, 1);
    return [Math.max(0, Math.floor(min - pad)), Math.ceil(max + pad)];
  }, [offer.history, targetMaxPrice]);

  return (
    <article
      className={`rounded-2xl bg-white dark:bg-[#13141A] border transition-all flex flex-col overflow-hidden ${
        isCheapest
          ? 'border-emerald-500/70 dark:border-emerald-400/60 shadow-lg shadow-emerald-500/5'
          : 'border-zinc-200 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700'
      }`}
    >
      {/* Card Header: Store + Live Price */}
      <div className="p-4 sm:p-5 border-b border-zinc-100 dark:border-zinc-800/80">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className="w-2.5 h-2.5 rounded-full shrink-0"
                style={{backgroundColor: offer.storeAccentHex || '#F59E0B'}}
              />
              <h3 className="text-base font-bold text-zinc-950 dark:text-white truncate">
                {offer.storeName}
              </h3>
              {isCheapest && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[11px] font-bold">
                  <TrendingDown className="w-3 h-3" />
                  Melhor Preço
                </span>
              )}
              {isTargetMet && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-yellow-400/20 text-amber-800 dark:text-yellow-300 text-[11px] font-bold">
                  <CheckCircle2 className="w-3 h-3" />
                  No seu alvo
                </span>
              )}
            </div>
            {offer.productTitle && (
              <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400 line-clamp-1">
                {offer.productTitle}
              </p>
            )}
          </div>

          <div className="text-right shrink-0">
            <p
              className={`text-xl sm:text-2xl font-extrabold font-mono-num tracking-tight ${
                isCheapest
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-zinc-950 dark:text-white'
              }`}
            >
              {formatBRL(currentPrice)}
            </p>
            {offer.referencePrice && offer.referencePrice > currentPrice ? (
              <p className="text-[11px] font-mono-num text-zinc-400 line-through">
                {formatBRL(offer.referencePrice)}
              </p>
            ) : diffFromBest >= 1 ? (
              <p className="text-[11px] font-mono-num text-zinc-500 dark:text-zinc-400">
                +{formatBRL(diffFromBest)} vs menor
              </p>
            ) : (
              <p className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                Menor valor hoje
              </p>
            )}
          </div>
        </div>

        {/* Historical Stats Strip */}
        <div className="mt-3.5 grid grid-cols-3 gap-2 rounded-xl bg-zinc-50 dark:bg-[#0D0E12] border border-zinc-200/70 dark:border-zinc-800/80 p-2.5">
          <div>
            <p className="text-[10px] uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
              Menor hist.
            </p>
            <p className="text-xs sm:text-sm font-bold font-mono-num text-emerald-600 dark:text-emerald-400">
              {offer.lowestHistoricalPrice !== null ? formatBRL(offer.lowestHistoricalPrice) : '—'}
            </p>
          </div>
          <div>
            <p className="text-[10px] uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
              Média
            </p>
            <p className="text-xs sm:text-sm font-bold font-mono-num text-zinc-900 dark:text-zinc-100">
              {offer.averageHistoricalPrice !== null ? formatBRL(offer.averageHistoricalPrice) : '—'}
            </p>
          </div>
          <div>
            <p className="text-[10px] uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
              Maior hist.
            </p>
            <p className="text-xs sm:text-sm font-bold font-mono-num text-zinc-600 dark:text-zinc-400">
              {offer.highestHistoricalPrice !== null ? formatBRL(offer.highestHistoricalPrice) : '—'}
            </p>
          </div>
        </div>
      </div>

      {/* Per-Store Price History Chart */}
      <div className="px-3 sm:px-4 pt-3.5 pb-2 flex-1 flex flex-col">
        <div className="flex items-center justify-between gap-2 px-1 mb-2">
          <span className="text-[11px] font-semibold text-zinc-700 dark:text-zinc-300">
            Histórico de preços · {offer.storeName}
          </span>
          {offer.pricePositionLabel && (
            <span
              className={`text-[10px] font-semibold ${
                offer.pricePositionLabel === 'Menor preço recente' ||
                offer.pricePositionLabel === 'Abaixo da média'
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : offer.pricePositionLabel === 'Acima da média'
                    ? 'text-red-600 dark:text-red-400'
                    : 'text-zinc-500 dark:text-zinc-400'
              }`}
            >
              {offer.pricePositionLabel}
            </span>
          )}
        </div>

        <div className="h-[168px] w-full">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={offer.history} margin={{top: 8, right: 8, left: -12, bottom: 0}}>
              <defs>
                <linearGradient id={chartGradientId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor={strokeColor} stopOpacity={0.28} />
                  <stop offset="95%" stopColor={strokeColor} stopOpacity={0.01} />
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.16)" vertical={false} />
              <XAxis
                dataKey="label"
                tick={{fontSize: 10, fill: '#94A3B8'}}
                tickLine={false}
                axisLine={false}
                interval="preserveStartEnd"
              />
              <YAxis
                domain={yDomain}
                tick={{fontSize: 10, fill: '#94A3B8'}}
                tickLine={false}
                axisLine={false}
                width={58}
                tickFormatter={(v: number) =>
                  v >= 1000 ? `R$${(v / 1000).toFixed(1)}k` : `R$${Math.round(v)}`
                }
              />
              <Tooltip
                content={({active, payload}) => {
                  if (!active || !payload?.length) return null;
                  const pt = payload[0].payload as {label: string; price: number; isLive?: boolean};
                  return (
                    <div className="rounded-xl bg-zinc-950/95 border border-zinc-700 px-3 py-2 text-xs text-white shadow-xl">
                      <p className="text-[11px] text-zinc-400">
                        {pt.label} {pt.isLive ? '· Ao vivo' : '· Referência'}
                      </p>
                      <p className="mt-0.5 font-mono-num text-sm font-bold text-yellow-400">
                        {formatBRL(pt.price)}
                      </p>
                    </div>
                  );
                }}
              />
              {targetMaxPrice !== null &&
                targetMaxPrice >= yDomain[0] &&
                targetMaxPrice <= yDomain[1] && (
                  <ReferenceLine
                    y={targetMaxPrice}
                    stroke="#FACC15"
                    strokeDasharray="4 4"
                    strokeWidth={1.5}
                    label={{
                      value: `Alvo ${formatBRL(targetMaxPrice)}`,
                      position: 'insideTopRight',
                      fill: '#FACC15',
                      fontSize: 10,
                    }}
                  />
                )}
              <Area
                type="monotone"
                dataKey="price"
                stroke={strokeColor}
                strokeWidth={2.2}
                fill={`url(#${chartGradientId})`}
                activeDot={{r: 4.5, strokeWidth: 2, stroke: '#fff', fill: strokeColor}}
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>

        <p className="px-1 mt-1 text-[10px] text-zinc-400 dark:text-zinc-500">
          {offer.isEstimatedHistory
            ? 'Curva de referência dos últimos 60 dias ancorada no preço real de hoje.'
            : 'Série histórica baseada em preços reais coletados nesta loja.'}
        </p>
      </div>

      {/* Store Coupons (if available) + Direct CTA */}
      <div className="p-4 pt-2.5 space-y-2.5 mt-auto">
        {offer.coupons && offer.coupons.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {offer.coupons.slice(0, 2).map((cp) => (
              <button
                key={cp.code}
                type="button"
                onClick={() => onCopyCoupon(cp.code)}
                className="min-h-[30px] px-2.5 rounded-lg border border-dashed border-amber-500/60 bg-amber-50/70 dark:bg-yellow-400/10 text-[11px] font-mono-num font-semibold text-amber-800 dark:text-yellow-300 inline-flex items-center gap-1.5 hover:bg-amber-100/70 dark:hover:bg-yellow-400/20 transition-colors"
                title={cp.title || cp.discountLabel || 'Clique para copiar o cupom'}
              >
                <Ticket className="w-3 h-3 shrink-0" />
                <span>{cp.code}</span>
                {copiedCoupon === cp.code ? (
                  <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                ) : (
                  <Copy className="w-3 h-3 opacity-70" />
                )}
              </button>
            ))}
          </div>
        )}

        <a
          href={offer.affiliateUrl}
          target="_blank"
          rel="noopener noreferrer"
          className={`w-full min-h-[42px] px-4 rounded-xl text-xs font-bold inline-flex items-center justify-center gap-2 transition-colors ${
            isCheapest
              ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
              : 'bg-zinc-950 hover:bg-zinc-800 dark:bg-yellow-400 dark:hover:bg-yellow-300 text-white dark:text-zinc-950'
          }`}
        >
          <span>Ir para {offer.storeName}</span>
          <ExternalLink className="w-3.5 h-3.5" />
        </a>
      </div>
    </article>
  );
};

export const CustomerLinkCompareView: React.FC<CustomerLinkCompareViewProps> = ({
  stores,
  onRequireAuth,
}) => {
  const {user, whatsappSubscription, getAdminAuthHeaders} = useAuth();

  const [inputValue, setInputValue] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [result, setResult] = useState<CustomerLinkCompareResult | null>(null);
  const [copiedCoupon, setCopiedCoupon] = useState<string | null>(null);

  // Price Watch Form State
  const [targetPriceText, setTargetPriceText] = useState('');
  const [phoneInput, setPhoneInput] = useState('');
  const [savingWatch, setSavingWatch] = useState(false);
  const [watchFeedback, setWatchFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  // Customer's Saved Price Watches
  const [watches, setWatches] = useState<CustomerPriceWatch[]>([]);
  const [loadingWatches, setLoadingWatches] = useState(false);
  const [checkingWatchId, setCheckingWatchId] = useState<string | null>(null);
  const [editingWatchId, setEditingWatchId] = useState<string | null>(null);
  const [editingPriceText, setEditingPriceText] = useState('');
  const [watchActionMsg, setWatchActionMsg] = useState<Record<string, string>>({});

  // Pre-fill customer's saved WhatsApp phone number automatically
  useEffect(() => {
    const knownPhone = whatsappSubscription?.phoneNumber || user?.phoneNumber || '';
    if (knownPhone && !phoneInput) {
      setPhoneInput(formatPhoneDisplay(knownPhone));
    }
  }, [whatsappSubscription?.phoneNumber, user?.phoneNumber, phoneInput]);

  const fetchMyWatches = useCallback(async () => {
    if (!user) {
      setWatches([]);
      return;
    }
    setLoadingWatches(true);
    try {
      const headers = await getAdminAuthHeaders();
      const res = await fetch('/api/customer/price-watches', {headers});
      if (!res.ok) return;
      const data = (await res.json()) as {watches?: CustomerPriceWatch[]};
      if (Array.isArray(data.watches)) {
        setWatches(data.watches);
      }
    } catch {
      // Keep previous list on transient error
    } finally {
      setLoadingWatches(false);
    }
  }, [user, getAdminAuthHeaders]);

  useEffect(() => {
    void fetchMyWatches();
  }, [fetchMyWatches]);

  const runComparison = useCallback(async (rawQuery: string) => {
    const trimmed = rawQuery.trim();
    if (trimmed.length < 3) {
      setSearchError('Cole o link de um produto ou digite o nome com pelo menos 3 caracteres.');
      return;
    }

    setSearching(true);
    setSearchError(null);
    setWatchFeedback(null);

    try {
      const res = await fetch('/api/customer/compare-link', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({input: trimmed}),
      });
      const data = (await res.json()) as CustomerLinkCompareResult & {error?: string};
      if (!res.ok) {
        setSearchError(data.error || 'Não foi possível analisar este link nas lojas agora.');
        return;
      }
      setResult(data);
      // Pre-fill target max price to ~5% below today's best price for convenient editing
      const refLowest = data.lowestPrice ?? data.sourceExtractedPrice ?? null;
      if (refLowest && refLowest > 1) {
        const suggested = Math.max(1, Math.round(refLowest * 0.95 * 100) / 100);
        setTargetPriceText(formatInputPrice(suggested));
      } else {
        setTargetPriceText('');
      }
    } catch {
      setSearchError('Falha de conexão ao comparar preços. Tente novamente em instantes.');
    } finally {
      setSearching(false);
    }
  }, []);

  const handleSubmitSearch = (e: React.FormEvent) => {
    e.preventDefault();
    void runComparison(inputValue);
  };

  const handlePasteFromClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text && text.trim()) {
        setInputValue(text.trim());
        void runComparison(text.trim());
      }
    } catch {
      setSearchError('Use Ctrl+V (ou toque e segure no campo) para colar o link do produto.');
    }
  };

  const handleCopyCoupon = (code: string) => {
    void navigator.clipboard?.writeText(code).catch(() => {});
    setCopiedCoupon(code);
    setTimeout(() => setCopiedCoupon((prev) => (prev === code ? null : prev)), 2200);
  };

  const parsedTargetPrice = useMemo(() => parseTargetInput(targetPriceText), [targetPriceText]);

  const pricedOffers = useMemo(
    () =>
      (result?.results || []).filter(
        (r) => r.foundLivePrice && r.price !== null && r.price > 0 && r.history.length > 0,
      ),
    [result],
  );

  const fallbackOffers = useMemo(
    () =>
      (result?.results || []).filter(
        (r) => !r.foundLivePrice || r.price === null || r.price <= 0,
      ),
    [result],
  );

  const bestOffer = pricedOffers[0] || null;
  const activeStoresCount = useMemo(() => stores.filter((s) => s.active).length, [stores]);

  const handleCreateWatch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!result) return;
    if (!user) {
      onRequireAuth('signup');
      return;
    }

    const target = parseTargetInput(targetPriceText);
    if (!target) {
      setWatchFeedback({
        type: 'error',
        text: 'Informe um valor máximo válido em reais (ex: 1899,90).',
      });
      return;
    }

    const normalizedPhone = normalizePhoneE164(phoneInput);
    if (!normalizedPhone) {
      setWatchFeedback({
        type: 'error',
        text: 'Informe um número de WhatsApp válido com DDD (ex: (27) 99999-9999).',
      });
      return;
    }

    setSavingWatch(true);
    setWatchFeedback(null);
    try {
      const headers = await getAdminAuthHeaders();
      const res = await fetch('/api/customer/price-watches', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          productName: result.resolvedTitle,
          searchQuery: result.resolvedQuery,
          sourceUrl: result.isUrlInput ? result.inputRaw : undefined,
          imageUrl: result.resolvedImageUrl,
          targetMaxPrice: target,
          phoneNumber: normalizedPhone,
          currentBestPrice: bestOffer?.price ?? result.lowestPrice ?? null,
          currentBestStoreId: bestOffer?.storeId,
          currentBestStoreName: bestOffer?.storeName,
          currentBestAffiliateUrl: bestOffer?.affiliateUrl,
          couponCode: bestOffer?.coupons?.[0]?.code,
        }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        watch?: CustomerPriceWatch;
        detail?: string;
        error?: string;
      };
      if (!res.ok || !data.watch) {
        setWatchFeedback({
          type: 'error',
          text: data.error || 'Não foi possível criar o alerta agora.',
        });
        return;
      }

      setWatches((prev) => [data.watch as CustomerPriceWatch, ...prev]);
      setWatchFeedback({
        type: 'success',
        text:
          data.detail ||
          'Alerta ativado! Quando chegar nesse valor ou menor, avisaremos no seu WhatsApp privado.',
      });
    } catch {
      setWatchFeedback({
        type: 'error',
        text: 'Erro de conexão ao salvar seu alerta. Tente novamente.',
      });
    } finally {
      setSavingWatch(false);
    }
  };

  const handleCheckWatchNow = async (watchId: string) => {
    setCheckingWatchId(watchId);
    try {
      const headers = await getAdminAuthHeaders();
      const res = await fetch(`/api/customer/price-watches/${encodeURIComponent(watchId)}/check-now`, {
        method: 'POST',
        headers,
      });
      const data = (await res.json()) as {
        ok?: boolean;
        watch?: CustomerPriceWatch;
        detail?: string;
        error?: string;
      };
      if (res.ok && data.watch) {
        setWatches((prev) => prev.map((w) => (w.id === watchId ? (data.watch as CustomerPriceWatch) : w)));
        if (data.detail) {
          setWatchActionMsg((prev) => ({...prev, [watchId]: data.detail as string}));
        }
      } else {
        setWatchActionMsg((prev) => ({
          ...prev,
          [watchId]: data.error || 'Falha ao verificar agora.',
        }));
      }
    } catch {
      setWatchActionMsg((prev) => ({
        ...prev,
        [watchId]: 'Erro de rede ao verificar preço.',
      }));
    } finally {
      setCheckingWatchId(null);
    }
  };

  const handleToggleWatchStatus = async (watch: CustomerPriceWatch) => {
    const nextStatus = watch.status === 'paused' ? 'watching' : 'paused';
    try {
      const headers = await getAdminAuthHeaders();
      const res = await fetch(`/api/customer/price-watches/${encodeURIComponent(watch.id)}`, {
        method: 'PATCH',
        headers: {...headers, 'Content-Type': 'application/json'},
        body: JSON.stringify({status: nextStatus}),
      });
      const data = (await res.json()) as {ok?: boolean; watch?: CustomerPriceWatch};
      if (res.ok && data.watch) {
        setWatches((prev) => prev.map((w) => (w.id === watch.id ? (data.watch as CustomerPriceWatch) : w)));
      }
    } catch {
      // Ignore transient error
    }
  };

  const handleSaveEditedPrice = async (watchId: string) => {
    const parsed = parseTargetInput(editingPriceText);
    if (!parsed) return;
    try {
      const headers = await getAdminAuthHeaders();
      const res = await fetch(`/api/customer/price-watches/${encodeURIComponent(watchId)}`, {
        method: 'PATCH',
        headers: {...headers, 'Content-Type': 'application/json'},
        body: JSON.stringify({targetMaxPrice: parsed, status: 'watching'}),
      });
      const data = (await res.json()) as {ok?: boolean; watch?: CustomerPriceWatch};
      if (res.ok && data.watch) {
        setWatches((prev) => prev.map((w) => (w.id === watchId ? (data.watch as CustomerPriceWatch) : w)));
        setEditingWatchId(null);
        setWatchActionMsg((prev) => ({
          ...prev,
          [watchId]: `Valor máximo atualizado para ${formatBRL(parsed)}.`,
        }));
      }
    } catch {
      // Ignore
    }
  };

  const handleDeleteWatch = async (watchId: string) => {
    try {
      const headers = await getAdminAuthHeaders();
      const res = await fetch(`/api/customer/price-watches/${encodeURIComponent(watchId)}`, {
        method: 'DELETE',
        headers,
      });
      if (res.ok) {
        setWatches((prev) => prev.filter((w) => w.id !== watchId));
      }
    } catch {
      // Ignore
    }
  };

  return (
    <div className="space-y-6">
      {/* Hero + Universal Link Search Bar */}
      <section className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-5 sm:p-7">
        <div className="max-w-3xl">
          <div className="inline-flex items-center gap-2 text-xs font-semibold text-red-600 dark:text-yellow-400">
            <Link2 className="w-4 h-4" />
            <span>Comparador Universal de Links · {activeStoresCount} lojas parceiras</span>
          </div>
          <h1 className="mt-1.5 text-2xl sm:text-3xl font-extrabold text-zinc-950 dark:text-white tracking-tight">
            Cole o link de qualquer produto e ache o{' '}
            <span className="text-red-600 dark:text-yellow-400">menor preço</span>
          </h1>
          <p className="mt-1.5 text-sm text-zinc-600 dark:text-zinc-400">
            Aceita links de qualquer loja (Amazon, Mercado Livre, Shopee, Magalu, KaBuM!, Casas
            Bahia e outras). Veja o gráfico de preços passados em cada loja e defina seu valor
            máximo para ser avisado no privado do WhatsApp.
          </p>
        </div>

        <form onSubmit={handleSubmitSearch} className="mt-5 flex flex-col sm:flex-row gap-2.5">
          <div className="relative flex-1 min-w-0">
            <Search className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              placeholder="Cole aqui o link do produto (https://...) ou digite o nome..."
              className="w-full min-h-[48px] pl-10 pr-24 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0D0E12] text-sm text-zinc-950 dark:text-white placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
            />
            <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1">
              {inputValue && (
                <button
                  type="button"
                  onClick={() => {
                    setInputValue('');
                    setSearchError(null);
                  }}
                  aria-label="Limpar campo"
                  className="min-h-[32px] min-w-[32px] rounded-lg flex items-center justify-center text-zinc-400 hover:text-zinc-700 dark:hover:text-white hover:bg-zinc-200/70 dark:hover:bg-zinc-800"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
              <button
                type="button"
                onClick={() => void handlePasteFromClipboard()}
                className="min-h-[32px] px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-[11px] font-semibold text-zinc-700 dark:text-zinc-200 hover:border-yellow-400/60 inline-flex items-center gap-1"
                title="Colar link copiado"
              >
                <ClipboardPaste className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
                <span>Colar</span>
              </button>
            </div>
          </div>

          <button
            type="submit"
            disabled={searching}
            className="min-h-[48px] px-6 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-60 text-white text-sm font-bold inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0"
          >
            {searching ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Comparando lojas...</span>
              </>
            ) : (
              <>
                <Search className="w-4 h-4" />
                <span>Comparar Preços</span>
              </>
            )}
          </button>
        </form>

        {/* Quick Examples when idle */}
        {!result && !searching && (
          <div className="mt-4 flex flex-wrap items-center gap-2 text-xs">
            <span className="text-zinc-500 dark:text-zinc-400 font-medium">Testar busca rápida:</span>
            {EXAMPLE_SEARCHES.map((sample) => (
              <button
                key={sample}
                type="button"
                onClick={() => {
                  setInputValue(sample);
                  void runComparison(sample);
                }}
                className="min-h-[30px] px-3 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-[#0D0E12] text-zinc-700 dark:text-zinc-300 hover:border-yellow-400/70 hover:text-zinc-950 dark:hover:text-white transition-colors"
              >
                {sample}
              </button>
            ))}
          </div>
        )}

        {searchError && (
          <div className="mt-4 rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-xs font-medium text-red-700 dark:text-red-300 flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{searchError}</span>
          </div>
        )}
      </section>

      {/* Loading Skeleton */}
      {searching && (
        <section className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-6 space-y-5">
          <div className="flex items-center gap-3 text-sm font-semibold text-zinc-800 dark:text-zinc-200">
            <Loader2 className="w-5 h-5 animate-spin text-red-600 dark:text-yellow-400" />
            <span>
              Analisando o link e buscando preços reais + histórico em todas as lojas do site...
            </span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {[1, 2, 3].map((n) => (
              <div
                key={n}
                className="h-80 rounded-2xl bg-zinc-100 dark:bg-[#0D0E12] border border-zinc-200/70 dark:border-zinc-800 animate-pulse"
              />
            ))}
          </div>
        </section>
      )}

      {/* Comparison Results + Private WhatsApp Target Price Alert Panel */}
      {result && !searching && (
        <div className="space-y-6">
          {result.productNotFound || pricedOffers.length === 0 ? (
            <section className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-6 sm:p-8 text-center">
              <div className="w-12 h-12 rounded-2xl bg-red-500/10 border border-red-500/20 text-red-600 dark:text-yellow-400 mx-auto flex items-center justify-center">
                <AlertCircle className="w-6 h-6" />
              </div>
              <h2 className="mt-3 text-xl font-extrabold text-zinc-950 dark:text-white">
                Produto não encontrado
              </h2>
              <p className="mt-1.5 max-w-xl mx-auto text-sm text-zinc-600 dark:text-zinc-400">
                Não encontramos nenhuma oferta correspondente exatamente a este mesmo produto
                (marca, modelo e especificações) nas lojas parceiras no momento. Não exibimos itens
                parecidos para evitar comparações incorretas.
              </p>
              {result.resolvedTitle &&
                result.resolvedTitle !== 'Produto não encontrado' && (
                  <div className="mt-4 inline-flex flex-wrap items-center justify-center gap-2 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-[#0D0E12] px-4 py-2.5 text-xs text-zinc-700 dark:text-zinc-300">
                    <span className="font-semibold text-zinc-900 dark:text-white">
                      Identidade extraída:
                    </span>
                    <span>{result.resolvedTitle}</span>
                    {result.extractedIdentity?.brand && (
                      <span className="px-2 py-0.5 rounded-md bg-zinc-200/70 dark:bg-zinc-800 font-semibold uppercase">
                        Marca: {result.extractedIdentity.brand}
                      </span>
                    )}
                    {result.extractedIdentity?.model && (
                      <span className="px-2 py-0.5 rounded-md bg-zinc-200/70 dark:bg-zinc-800 font-mono-num font-semibold uppercase">
                        Modelo: {result.extractedIdentity.model}
                      </span>
                    )}
                  </div>
                )}
            </section>
          ) : (
            <>
              {/* Top Summary + WhatsApp Alert Creator Grid */}
              <section className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
                {/* Left: Resolved Product Overview */}
                <div className="lg:col-span-7 rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-5 flex flex-col justify-between gap-4">
                  <div className="flex flex-col sm:flex-row gap-4">
                    <div className="w-24 h-24 sm:w-28 sm:h-28 rounded-xl bg-zinc-100 dark:bg-[#0D0E12] border border-zinc-200 dark:border-zinc-800 overflow-hidden shrink-0 flex items-center justify-center">
                      <ProductImage
                        src={result.resolvedImageUrl}
                        alt={result.resolvedTitle}
                        className="w-full h-full object-contain p-1.5"
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2 text-[11px] font-semibold">
                        {result.isUrlInput && result.sourceStoreName && (
                          <span className="px-2 py-0.5 rounded-md bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300">
                            Link analisado: {result.sourceStoreName}
                          </span>
                        )}
                        <span className="px-2 py-0.5 rounded-md bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20">
                          Correspondência Exata Verificada
                        </span>
                        <span className="text-zinc-500 dark:text-zinc-400">
                          {pricedOffers.length}{' '}
                          {pricedOffers.length === 1
                            ? 'loja com o produto exato'
                            : 'lojas com o produto exato'}
                        </span>
                      </div>

                      <h2 className="mt-1.5 text-lg sm:text-xl font-bold text-zinc-950 dark:text-white leading-snug line-clamp-2">
                        {result.resolvedTitle}
                      </h2>

                      {result.extractedIdentity &&
                        (result.extractedIdentity.brand ||
                          result.extractedIdentity.model ||
                          result.extractedIdentity.sku ||
                          (result.extractedIdentity.specs &&
                            result.extractedIdentity.specs.length > 0)) && (
                          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
                            {result.extractedIdentity.brand && (
                              <span className="px-2 py-0.5 rounded-md bg-zinc-100 dark:bg-zinc-800/90 text-zinc-700 dark:text-zinc-300 font-semibold uppercase">
                                Marca: {result.extractedIdentity.brand}
                              </span>
                            )}
                            {result.extractedIdentity.model && (
                              <span className="px-2 py-0.5 rounded-md bg-zinc-100 dark:bg-zinc-800/90 text-zinc-700 dark:text-zinc-300 font-mono-num font-semibold uppercase">
                                Modelo: {result.extractedIdentity.model}
                              </span>
                            )}
                            {result.extractedIdentity.sku &&
                              result.extractedIdentity.sku !== result.extractedIdentity.model && (
                                <span className="px-2 py-0.5 rounded-md bg-zinc-100 dark:bg-zinc-800/90 text-zinc-700 dark:text-zinc-300 font-mono-num">
                                  SKU: {result.extractedIdentity.sku}
                                </span>
                              )}
                            {result.extractedIdentity.specs?.slice(0, 4).map((spec) => (
                              <span
                                key={spec}
                                className="px-2 py-0.5 rounded-md bg-amber-500/10 text-amber-800 dark:text-yellow-300 border border-amber-500/20 font-mono-num font-semibold uppercase"
                              >
                                {spec}
                              </span>
                            ))}
                          </div>
                        )}

                      {bestOffer && bestOffer.price !== null && (
                        <div className="mt-3 flex flex-wrap items-end gap-x-4 gap-y-2">
                          <div>
                            <p className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                              Melhor preço agora na {bestOffer.storeName}
                            </p>
                            <p className="text-2xl sm:text-3xl font-extrabold font-mono-num text-emerald-600 dark:text-emerald-400">
                              {formatBRL(bestOffer.price)}
                            </p>
                          </div>
                          {result.potentialSavings && result.potentialSavings >= 5 && (
                            <div className="pb-1">
                              <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                                Economia vs maior preço
                              </p>
                              <p className="text-sm font-bold font-mono-num text-amber-700 dark:text-yellow-400">
                                Até {formatBRL(result.potentialSavings)} mais barato
                              </p>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  {bestOffer && (
                    <div className="pt-3 border-t border-zinc-100 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs text-zinc-500 dark:text-zinc-400">
                        Atualizado {formatRelativeTime(result.searchedAt)}
                      </span>
                      <a
                        href={bestOffer.affiliateUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="min-h-[38px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5 transition-colors"
                      >
                        <span>Comprar no menor preço ({bestOffer.storeName})</span>
                        <ExternalLink className="w-3.5 h-3.5" />
                      </a>
                    </div>
                  )}
                </div>

                {/* Right: Private WhatsApp Max Price Alert Creator */}
                <form
                  onSubmit={handleCreateWatch}
                  className="lg:col-span-5 rounded-2xl bg-gradient-to-b from-amber-50/70 to-white dark:from-[#171923] dark:to-[#13141A] border border-amber-400/50 dark:border-yellow-400/35 p-5 flex flex-col justify-between gap-3.5"
                >
                  <div>
                    <div className="flex items-center gap-2 text-amber-800 dark:text-yellow-400">
                      <BellRing className="w-4 h-4 shrink-0" />
                      <h3 className="text-sm font-bold">
                        Avisar no privado do WhatsApp quando baixar
                      </h3>
                    </div>
                    <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
                      Coloque o valor máximo que você pagaria. A linha tracejada nos gráficos abaixo
                      mostra seu alvo em tempo real.
                    </p>

                    <div className="mt-3.5 grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div>
                        <label
                          htmlFor="watch-target-price"
                          className="block text-[11px] font-semibold text-zinc-700 dark:text-zinc-300 mb-1"
                        >
                          Valor máximo que pago (R$)
                        </label>
                        <input
                          id="watch-target-price"
                          type="text"
                          inputMode="decimal"
                          value={targetPriceText}
                          onChange={(e) => setTargetPriceText(e.target.value)}
                          placeholder="Ex: 1899,90"
                          className="w-full min-h-[42px] px-3 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-[#0D0E12] font-mono-num text-sm font-bold text-zinc-950 dark:text-white focus:outline-none focus:ring-2 focus:ring-amber-500 dark:focus:ring-yellow-400"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="watch-whatsapp-phone"
                          className="block text-[11px] font-semibold text-zinc-700 dark:text-zinc-300 mb-1"
                        >
                          Seu WhatsApp (com DDD)
                        </label>
                        <input
                          id="watch-whatsapp-phone"
                          type="tel"
                          value={phoneInput}
                          onChange={(e) => setPhoneInput(e.target.value)}
                          placeholder="(27) 99999-9999"
                          className="w-full min-h-[42px] px-3 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-[#0D0E12] text-sm text-zinc-950 dark:text-white focus:outline-none focus:ring-2 focus:ring-amber-500 dark:focus:ring-yellow-400"
                        />
                      </div>
                    </div>

                    {/* Quick Discount Presets based on current lowest price */}
                    {bestOffer?.price && bestOffer.price > 10 && (
                      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] text-zinc-500 dark:text-zinc-400">Atalhos:</span>
                        {[
                          {label: '-5%', factor: 0.95},
                          {label: '-10%', factor: 0.9},
                          {label: '-15%', factor: 0.85},
                          {label: '-20%', factor: 0.8},
                        ].map((preset) => {
                          const val = Math.max(
                            1,
                            Math.round((bestOffer.price as number) * preset.factor * 100) / 100,
                          );
                          return (
                            <button
                              key={preset.label}
                              type="button"
                              onClick={() => setTargetPriceText(formatInputPrice(val))}
                              className="min-h-[26px] px-2 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#0D0E12] text-[11px] font-mono-num font-semibold text-zinc-700 dark:text-zinc-300 hover:border-yellow-400 transition-colors"
                            >
                              {preset.label} ({formatBRL(val)})
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {watchFeedback && (
                    <div
                      className={`rounded-xl px-3 py-2 text-xs font-medium flex items-start gap-2 ${
                        watchFeedback.type === 'success'
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30'
                          : 'bg-red-500/15 text-red-700 dark:text-red-300 border border-red-500/30'
                      }`}
                    >
                      {watchFeedback.type === 'success' ? (
                        <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                      ) : (
                        <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                      )}
                      <span>{watchFeedback.text}</span>
                    </div>
                  )}

                  {user ? (
                    <button
                      type="submit"
                      disabled={savingWatch}
                      className="w-full min-h-[44px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-2 transition-colors"
                    >
                      {savingWatch ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>Ativando alerta...</span>
                        </>
                      ) : (
                        <>
                          <MessageCircle className="w-4 h-4" />
                          <span>Me Avisar no WhatsApp Privado</span>
                        </>
                      )}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onRequireAuth('signup')}
                      className="w-full min-h-[44px] px-4 rounded-xl bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-2 hover:opacity-90 transition-opacity"
                    >
                      <LogIn className="w-4 h-4" />
                      <span>Entrar ou Criar Conta para Ativar Alerta</span>
                    </button>
                  )}
                </form>
              </section>

              {/* Per-Store Comparison Grid (EACH store has its own historical price chart!) */}
              <section className="space-y-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-lg font-bold text-zinc-950 dark:text-white">
                      Ofertas do mesmo produto exato + gráfico de preços passados
                    </h2>
                    <p className="text-xs text-zinc-500 dark:text-zinc-400">
                      Exibindo apenas ofertas com correspondência exata de marca, modelo e
                      especificações.
                    </p>
                  </div>
                  {parsedTargetPrice && (
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-700 dark:text-yellow-400">
                      <Sparkles className="w-3.5 h-3.5" />
                      Linha amarela nos gráficos: seu alvo ({formatBRL(parsedTargetPrice)})
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                  {pricedOffers.map((offer, idx) => (
                    <StoreHistoryChartCard
                      key={offer.storeId}
                      offer={offer}
                      rankIndex={idx}
                      isCheapest={idx === 0}
                      lowestGlobalPrice={result.lowestPrice ?? bestOffer?.price ?? null}
                      targetMaxPrice={parsedTargetPrice}
                      copiedCoupon={copiedCoupon}
                      onCopyCoupon={handleCopyCoupon}
                    />
                  ))}
                </div>
              </section>
            </>
          )}
        </div>
      )}

      {/* My Active Private WhatsApp Price Alerts Section */}
      <section className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div>
            <div className="flex items-center gap-2">
              <Bell className="w-4 h-4 text-red-600 dark:text-yellow-400" />
              <h2 className="text-base sm:text-lg font-bold text-zinc-950 dark:text-white">
                Meus Alertas de Preço no WhatsApp Privado
              </h2>
              {watches.length > 0 && (
                <span className="font-mono-num text-xs font-bold text-amber-700 dark:text-yellow-400">
                  ({watches.length})
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
              Monitoramento automático nas lojas do site — assim que atingir o valor máximo que você
              definiu ou menor, enviamos uma mensagem privada no seu WhatsApp.
            </p>
          </div>

          {user && (
            <button
              type="button"
              onClick={() => void fetchMyWatches()}
              disabled={loadingWatches}
              className="min-h-[36px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800 inline-flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingWatches ? 'animate-spin' : ''}`} />
              <span>Atualizar</span>
            </button>
          )}
        </div>

        {!user ? (
          <div className="rounded-xl border border-dashed border-zinc-300 dark:border-zinc-700 bg-zinc-50/70 dark:bg-[#0D0E12] p-6 text-center">
            <MessageCircle className="w-8 h-8 mx-auto text-emerald-600 dark:text-emerald-400" />
            <p className="mt-2 text-sm font-semibold text-zinc-900 dark:text-white">
              Entre na sua conta para salvar alertas de preço no WhatsApp
            </p>
            <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400 max-w-md mx-auto">
              Você pode comparar links livremente acima. Para receber aviso automático no privado do
              WhatsApp quando o produto baixar, faça login ou crie sua conta grátis.
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => onRequireAuth('login')}
                className="min-h-[38px] px-4 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-xs font-semibold text-zinc-800 dark:text-zinc-100"
              >
                Entrar
              </button>
              <button
                type="button"
                onClick={() => onRequireAuth('signup')}
                className="min-h-[38px] px-4 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold"
              >
                Criar Conta Grátis
              </button>
            </div>
          </div>
        ) : watches.length === 0 ? (
          <div className="rounded-xl border border-dashed border-zinc-200 dark:border-zinc-800 bg-zinc-50/60 dark:bg-[#0D0E12] p-6 text-center">
            <p className="text-sm font-medium text-zinc-700 dark:text-zinc-300">
              Você ainda não cadastrou nenhum alerta de preço.
            </p>
            <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
              Cole o link de um produto na busca acima, escolha o valor máximo que pagaria e clique
              em &ldquo;Me Avisar no WhatsApp Privado&rdquo;.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {watches.map((w) => {
              const isEditing = editingWatchId === w.id;
              const isChecking = checkingWatchId === w.id;
              const isHit =
                w.currentBestPrice !== null && w.currentBestPrice <= w.targetMaxPrice;

              return (
                <div
                  key={w.id}
                  className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-[#0D0E12] p-4 flex flex-col md:flex-row md:items-center justify-between gap-4"
                >
                  <div className="flex items-start gap-3.5 min-w-0 flex-1">
                    <div className="w-14 h-14 rounded-lg bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 overflow-hidden shrink-0">
                      <ProductImage
                        src={w.imageUrl}
                        alt={w.productName}
                        className="w-full h-full object-contain p-1"
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wide ${
                            w.status === 'notified'
                              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              : w.status === 'paused'
                                ? 'bg-zinc-200 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400'
                                : 'bg-yellow-400/20 text-amber-800 dark:text-yellow-300'
                          }`}
                        >
                          {w.status === 'notified'
                            ? 'Avisado no WhatsApp'
                            : w.status === 'paused'
                              ? 'Pausado'
                              : 'Monitorando'}
                        </span>
                        <span className="text-[11px] text-zinc-500 dark:text-zinc-400 inline-flex items-center gap-1">
                          <MessageCircle className="w-3 h-3 text-emerald-500" />
                          {formatPhoneDisplay(w.phoneNumber)}
                        </span>
                        {w.lastCheckedAt && (
                          <span className="text-[11px] text-zinc-400">
                            · Checado {formatRelativeTime(w.lastCheckedAt)}
                          </span>
                        )}
                      </div>

                      <p className="mt-1 text-sm font-bold text-zinc-950 dark:text-white line-clamp-1">
                        {w.productName}
                      </p>

                      <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                        {isEditing ? (
                          <div className="inline-flex items-center gap-1.5">
                            <span className="text-zinc-500 dark:text-zinc-400">Novo alvo R$:</span>
                            <input
                              type="text"
                              inputMode="decimal"
                              value={editingPriceText}
                              onChange={(e) => setEditingPriceText(e.target.value)}
                              className="w-28 min-h-[30px] px-2 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-[#13141A] font-mono-num text-xs font-bold text-zinc-950 dark:text-white"
                            />
                            <button
                              type="button"
                              onClick={() => void handleSaveEditedPrice(w.id)}
                              className="min-h-[30px] px-2.5 rounded-lg bg-emerald-600 text-white text-[11px] font-bold"
                            >
                              Salvar
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingWatchId(null)}
                              className="min-h-[30px] px-2 rounded-lg text-zinc-500 hover:text-zinc-800 dark:hover:text-white text-[11px]"
                            >
                              Cancelar
                            </button>
                          </div>
                        ) : (
                          <span className="text-zinc-600 dark:text-zinc-300">
                            Seu valor máximo:{' '}
                            <strong className="font-mono-num text-amber-700 dark:text-yellow-400">
                              {formatBRL(w.targetMaxPrice)}
                            </strong>
                          </span>
                        )}

                        {w.currentBestPrice !== null && (
                          <span className="text-zinc-600 dark:text-zinc-300">
                            Menor atual:{' '}
                            <strong
                              className={`font-mono-num ${
                                isHit
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : 'text-zinc-950 dark:text-white'
                              }`}
                            >
                              {formatBRL(w.currentBestPrice)}
                            </strong>
                            {w.currentBestStoreName ? ` (${w.currentBestStoreName})` : ''}
                          </span>
                        )}
                      </div>

                      {(watchActionMsg[w.id] || w.lastNotifyDetail) && (
                        <p className="mt-1 text-[11px] text-emerald-700 dark:text-emerald-400">
                          {watchActionMsg[w.id] || w.lastNotifyDetail}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Watch Actions */}
                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleCheckWatchNow(w.id)}
                      disabled={isChecking}
                      className="min-h-[34px] px-3 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-[11px] font-semibold text-zinc-800 dark:text-zinc-200 hover:border-yellow-400 inline-flex items-center gap-1.5 disabled:opacity-60"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${isChecking ? 'animate-spin' : ''}`} />
                      <span>{isChecking ? 'Checando...' : 'Checar agora'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setEditingWatchId(w.id);
                        setEditingPriceText(formatInputPrice(w.targetMaxPrice));
                      }}
                      title="Alterar valor máximo"
                      className="min-h-[34px] min-w-[34px] rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-zinc-600 dark:text-zinc-300 hover:text-zinc-950 dark:hover:text-white inline-flex items-center justify-center"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleToggleWatchStatus(w)}
                      title={w.status === 'paused' ? 'Reativar alerta' : 'Pausar alerta'}
                      className="min-h-[34px] min-w-[34px] rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-zinc-600 dark:text-zinc-300 hover:text-zinc-950 dark:hover:text-white inline-flex items-center justify-center"
                    >
                      {w.status === 'paused' ? (
                        <Play className="w-3.5 h-3.5 text-emerald-500" />
                      ) : (
                        <Pause className="w-3.5 h-3.5" />
                      )}
                    </button>

                    {w.currentBestAffiliateUrl && (
                      <a
                        href={w.currentBestAffiliateUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        title="Abrir menor oferta atual"
                        className="min-h-[34px] px-2.5 rounded-lg bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 text-[11px] font-bold inline-flex items-center gap-1"
                      >
                        <span>Oferta</span>
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    )}

                    <button
                      type="button"
                      onClick={() => void handleDeleteWatch(w.id)}
                      title="Remover alerta"
                      className="min-h-[34px] min-w-[34px] rounded-lg border border-red-200 dark:border-red-900/50 bg-white dark:bg-[#13141A] text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 inline-flex items-center justify-center"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};
