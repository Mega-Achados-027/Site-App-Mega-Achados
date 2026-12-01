import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  RefreshCw,
  Search,
  ShieldCheck,
  Store,
  Ticket,
  X,
  XCircle,
} from 'lucide-react';
import type {
  CouponRefreshResult,
  CouponSyncMeta,
  CouponVerificationResult,
  StoreConfig,
  StoreCoupon,
} from '../types.ts';
import {formatRelativeTime} from '../utils/format.ts';

interface CouponsViewProps {
  coupons: StoreCoupon[];
  stores: StoreConfig[];
  couponMeta?: CouponSyncMeta;
  onRefreshCoupons: () => Promise<CouponRefreshResult | void>;
  onVerifyCoupon?: (couponId: string, reportInvalid?: boolean) => Promise<CouponVerificationResult>;
}

interface ExpiredCouponFeedback {
  coupon: StoreCoupon;
  reason: string;
  affectedDealsCount: number;
  fading: boolean;
}

interface StatusBanner {
  tone: 'expired' | 'valid' | 'info';
  message: string;
}

function formatCountdown(targetIso?: string, nowMs = Date.now()): string {
  if (!targetIso) return '30m 00s';
  const diffSec = Math.max(0, Math.floor((new Date(targetIso).getTime() - nowMs) / 1000));
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return `${String(mins).padStart(2, '0')}m ${String(secs).padStart(2, '0')}s`;
}

const CouponRenewalCountdown: React.FC<{targetIso?: string}> = ({targetIso}) => {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [targetIso]);

  return (
    <span className="font-mono-num font-bold text-amber-700 dark:text-yellow-400">
      {formatCountdown(targetIso, nowMs)}
    </span>
  );
};

export const CouponsView: React.FC<CouponsViewProps> = ({
  coupons,
  stores,
  couponMeta,
  onRefreshCoupons,
  onVerifyCoupon,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedStoreId, setSelectedStoreId] = useState<string>('all');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [verifiedValidIds, setVerifiedValidIds] = useState<Record<string, boolean>>({});
  const [expiredCards, setExpiredCards] = useState<Record<string, ExpiredCouponFeedback>>({});
  const [statusBanner, setStatusBanner] = useState<StatusBanner | null>(null);

  const timersRef = useRef<Set<number>>(new Set());
  const prevCouponsRef = useRef<StoreCoupon[]>(coupons);
  const manuallyHandledIdsRef = useRef<Set<string>>(new Set());

  const scheduleTimeout = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timersRef.current.delete(id);
      fn();
    }, ms);
    timersRef.current.add(id);
    return id;
  }, []);

  useEffect(() => {
    const activeTimers = timersRef.current;
    return () => {
      for (const id of activeTimers) {
        window.clearTimeout(id);
      }
      activeTimers.clear();
    };
  }, []);

  const dismissExpiredCard = useCallback((couponId: string) => {
    setExpiredCards((prev) => {
      if (!(couponId in prev)) return prev;
      const next = {...prev};
      delete next[couponId];
      return next;
    });
  }, []);

  const triggerExpiredCardTransition = useCallback(
    (coupon: StoreCoupon, reason: string, affectedDealsCount = 0) => {
      setExpiredCards((prev) => ({
        ...prev,
        [coupon.id]: {
          coupon,
          reason,
          affectedDealsCount,
          fading: false,
        },
      }));

      scheduleTimeout(() => {
        setExpiredCards((prev) => {
          const entry = prev[coupon.id];
          if (!entry) return prev;
          return {
            ...prev,
            [coupon.id]: {...entry, fading: true},
          };
        });
      }, 3200);

      scheduleTimeout(() => {
        dismissExpiredCard(coupon.id);
      }, 3600);
    },
    [dismissExpiredCard, scheduleTimeout],
  );

  // Detect coupons removed asynchronously by live sync or background verification
  useEffect(() => {
    const prevList = prevCouponsRef.current;
    prevCouponsRef.current = coupons;
    if (prevList.length === 0) return;

    const currentIds = new Set(coupons.map((c) => c.id));
    const disappeared = prevList.filter(
      (prev) =>
        prev.active &&
        !currentIds.has(prev.id) &&
        !manuallyHandledIdsRef.current.has(prev.id),
    );

    if (disappeared.length > 0 && disappeared.length <= 6) {
      for (const gone of disappeared) {
        triggerExpiredCardTransition(
          gone,
          'Cupom expirado na última verificação e removido automaticamente.',
          0,
        );
      }
      setStatusBanner({
        tone: 'expired',
        message:
          disappeared.length === 1
            ? `Cupom ${disappeared[0].code} (${disappeared[0].storeName}) expirou e foi removido automaticamente da lista ativa.`
            : `${disappeared.length} cupons expirados foram detectados e removidos automaticamente da lista ativa.`,
      });
    }
  }, [coupons, triggerExpiredCardTransition]);

  const activeStores = useMemo(() => stores.filter((s) => s.active), [stores]);
  const activeStoreIds = useMemo(() => new Set(activeStores.map((s) => s.id)), [activeStores]);

  const matchesFilters = useCallback(
    (c: StoreCoupon) => {
      if (!activeStoreIds.has(c.storeId)) return false;
      if (selectedStoreId !== 'all' && c.storeId !== selectedStoreId) return false;
      const q = searchQuery.trim().toLowerCase();
      if (!q) return true;
      return (
        c.code.toLowerCase().includes(q) ||
        c.storeName.toLowerCase().includes(q) ||
        c.title.toLowerCase().includes(q) ||
        c.description.toLowerCase().includes(q) ||
        c.category.toLowerCase().includes(q)
      );
    },
    [activeStoreIds, selectedStoreId, searchQuery],
  );

  const activeCoupons = useMemo(() => {
    return coupons.filter((c) => c.active && matchesFilters(c));
  }, [coupons, matchesFilters]);

  // Combine active coupons + transitioning expired coupons so expired items highlight in-place before vanishing
  const visibleEntries = useMemo(() => {
    const entries: Array<{coupon: StoreCoupon; expired?: ExpiredCouponFeedback}> = [];
    const seenIds = new Set<string>();

    for (const exp of Object.values(expiredCards) as ExpiredCouponFeedback[]) {
      if (matchesFilters(exp.coupon)) {
        entries.push({coupon: exp.coupon, expired: exp});
        seenIds.add(exp.coupon.id);
      }
    }

    for (const c of activeCoupons) {
      if (!seenIds.has(c.id)) {
        entries.push({coupon: c});
      }
    }

    return entries;
  }, [activeCoupons, expiredCards, matchesFilters]);

  const couponCountByStore = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of coupons) {
      if (c.active && activeStoreIds.has(c.storeId)) {
        map.set(c.storeId, (map.get(c.storeId) || 0) + 1);
      }
    }
    return map;
  }, [coupons, activeStoreIds]);

  const handleCopyCode = async (coupon: StoreCoupon) => {
    try {
      await navigator.clipboard.writeText(coupon.code);
      setCopiedId(coupon.id);
      scheduleTimeout(() => {
        setCopiedId((prev) => (prev === coupon.id ? null : prev));
      }, 2500);
    } catch {
      // Clipboard fallback ignored safely inside sandboxed contexts
    }
  };

  const handleVerifyCoupon = async (coupon: StoreCoupon, reportInvalid: boolean) => {
    if (!onVerifyCoupon || verifyingId === coupon.id) return;
    setVerifyingId(coupon.id);
    if (reportInvalid) {
      manuallyHandledIdsRef.current.add(coupon.id);
    }
    try {
      const result = await onVerifyCoupon(coupon.id, reportInvalid);
      if (!result.valid || result.status === 'expired') {
        manuallyHandledIdsRef.current.add(coupon.id);
        triggerExpiredCardTransition(coupon, result.detail, result.affectedDealsCount);
        setStatusBanner({
          tone: 'expired',
          message: result.detail,
        });
      } else {
        setVerifiedValidIds((prev) => ({...prev, [coupon.id]: true}));
        setStatusBanner({
          tone: 'valid',
          message: result.detail,
        });
        scheduleTimeout(() => {
          setVerifiedValidIds((prev) => {
            if (!(coupon.id in prev)) return prev;
            const next = {...prev};
            delete next[coupon.id];
            return next;
          });
        }, 4000);
      }
    } catch {
      manuallyHandledIdsRef.current.delete(coupon.id);
      setStatusBanner({
        tone: 'info',
        message: 'Não foi possível verificar este cupom agora. Tente novamente em instantes.',
      });
    } finally {
      setVerifyingId((prev) => (prev === coupon.id ? null : prev));
    }
  };

  const handleManualRefresh = async () => {
    setRefreshing(true);
    try {
      const result = await onRefreshCoupons();
      const removed = result?.removedExpired || [];
      const affectedDeals = result?.affectedDealsCount || 0;
      if (removed.length > 0) {
        const codesLabel = removed
          .slice(0, 3)
          .map((r) => r.code)
          .join(', ');
        const extraDeals =
          affectedDeals > 0
            ? ` e limpo de ${affectedDeals} ${affectedDeals === 1 ? 'oferta ativa' : 'ofertas ativas'}`
            : '';
        setStatusBanner({
          tone: 'expired',
          message:
            removed.length === 1
              ? `Cupom expirado detectado (${codesLabel}) e removido automaticamente da lista ativa${extraDeals}.`
              : `${removed.length} cupons expirados detectados (${codesLabel}${removed.length > 3 ? '...' : ''}) e removidos da lista ativa${extraDeals}.`,
        });
      } else {
        setStatusBanner({
          tone: 'valid',
          message: 'Todos os cupons exibidos foram revalidados ao vivo e continuam ativos.',
        });
      }
    } catch {
      setStatusBanner({
        tone: 'info',
        message: 'Não foi possível concluir a renovação de cupons agora. Tente novamente.',
      });
    } finally {
      setRefreshing(false);
    }
  };

  const isBusy = refreshing || Boolean(couponMeta?.isRefreshing);
  const expiredTransitionCount = Object.keys(expiredCards).length;

  return (
    <div className="space-y-6">
      {/* Header & 30-Min Authenticity Renewal Status */}
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div className="space-y-1.5">
          <h1 className="text-2xl sm:text-3xl font-extrabold text-zinc-950 dark:text-white tracking-normal">
            Cupons de <span className="text-red-600 dark:text-yellow-400">Desconto</span>
          </h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400 leading-relaxed">
            Cupons exclusivos das {activeStores.length} lojas configuradas, renovados e validados automaticamente a cada 30 minutos para garantir autenticidade.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 self-start lg:self-auto">
          <div className="min-h-[40px] px-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#13141A] flex items-center gap-2 text-xs text-zinc-700 dark:text-zinc-300">
            <Clock className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400 shrink-0" />
            <span>Próxima renovação:</span>
            <CouponRenewalCountdown targetIso={couponMeta?.nextRefreshAt} />
          </div>

          <button
            type="button"
            disabled={isBusy}
            onClick={() => void handleManualRefresh()}
            className="min-h-[40px] px-4 rounded-xl bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 text-xs font-semibold inline-flex items-center gap-2 hover:opacity-90 disabled:opacity-60 transition-opacity whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isBusy ? 'animate-spin' : ''}`} />
            <span>{isBusy ? 'Verificando cupons...' : 'Renovar Agora'}</span>
          </button>
        </div>
      </div>

      {/* Authenticity Strip */}
      <div className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 px-4 py-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-zinc-600 dark:text-zinc-300">
          <span className="inline-flex items-center gap-1.5 font-semibold text-zinc-950 dark:text-white">
            <ShieldCheck className="w-4 h-4 text-amber-600 dark:text-yellow-400 shrink-0" />
            <span>Autenticidade verificada a cada 30 min</span>
          </span>
          <span className="text-zinc-300 dark:text-zinc-700" aria-hidden="true">
            ·
          </span>
          <span>
            Última validação:{' '}
            <strong className="text-zinc-900 dark:text-white">
              {couponMeta?.lastRefreshedAt ? formatRelativeTime(couponMeta.lastRefreshedAt) : 'agora'}
            </strong>
          </span>
          <span className="text-zinc-300 dark:text-zinc-700" aria-hidden="true">
            ·
          </span>
          <span className="tabular-nums">
            {activeCoupons.length} {activeCoupons.length === 1 ? 'cupom ativo' : 'cupons ativos'}
          </span>
          {expiredTransitionCount > 0 && (
            <>
              <span className="text-zinc-300 dark:text-zinc-700" aria-hidden="true">
                ·
              </span>
              <span className="inline-flex items-center gap-1 font-semibold text-red-600 dark:text-red-400">
                <XCircle className="w-3.5 h-3.5 shrink-0" />
                <span>
                  {expiredTransitionCount}{' '}
                  {expiredTransitionCount === 1 ? 'expirado removendo' : 'expirados removendo'}
                </span>
              </span>
            </>
          )}
        </div>

        <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
          Cupons inválidos são removidos automaticamente das ofertas ativas
        </span>
      </div>

      {/* Verification & Invalid Coupon Feedback Banner */}
      {statusBanner && (
        <div
          role="status"
          aria-live="polite"
          className={`rounded-xl border px-4 py-3 text-xs font-medium flex items-center justify-between gap-3 transition-colors ${
            statusBanner.tone === 'expired'
              ? 'bg-red-50 dark:bg-red-950/35 border-red-300 dark:border-red-500/45 text-red-800 dark:text-red-200'
              : statusBanner.tone === 'valid'
                ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-300 dark:border-emerald-500/40 text-emerald-800 dark:text-emerald-200'
                : 'bg-amber-50 dark:bg-yellow-400/10 border-amber-300 dark:border-yellow-400/40 text-amber-900 dark:text-yellow-200'
          }`}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            {statusBanner.tone === 'expired' ? (
              <XCircle className="w-4 h-4 shrink-0 text-red-600 dark:text-red-400" />
            ) : statusBanner.tone === 'valid' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0 text-amber-600 dark:text-yellow-400" />
            )}
            <span className="leading-relaxed">{statusBanner.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setStatusBanner(null)}
            aria-label="Fechar aviso"
            className="p-1 rounded-lg opacity-75 hover:opacity-100 transition-opacity shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Search & Configured Store Filter */}
      <div className="space-y-3">
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Buscar código de cupom, loja ou categoria..."
              className="w-full min-h-[42px] pl-10 pr-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#13141A] text-sm text-zinc-950 dark:text-white placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
            />
          </div>

          <select
            aria-label="Filtrar loja configurada"
            value={selectedStoreId}
            onChange={(e) => setSelectedStoreId(e.target.value)}
            className="min-h-[42px] px-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#13141A] text-xs font-medium text-zinc-700 dark:text-zinc-200"
          >
            <option value="all">Todas as lojas configuradas ({activeStores.length})</option>
            {activeStores.map((store) => (
              <option key={store.id} value={store.id}>
                {store.name} ({couponCountByStore.get(store.id) || 0})
              </option>
            ))}
          </select>
        </div>

        {/* Store Quick Switcher */}
        {activeStores.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setSelectedStoreId('all')}
              className={`min-h-[34px] px-3 rounded-lg text-xs font-semibold border transition-colors whitespace-nowrap ${
                selectedStoreId === 'all'
                  ? 'bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 border-transparent'
                  : 'border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#13141A] text-zinc-600 dark:text-zinc-300 hover:border-zinc-400'
              }`}
            >
              Todas ({coupons.filter((c) => c.active && activeStoreIds.has(c.storeId)).length})
            </button>
            {activeStores.map((store) => {
              const active = selectedStoreId === store.id;
              return (
                <button
                  key={store.id}
                  type="button"
                  onClick={() => setSelectedStoreId(store.id)}
                  className={`min-h-[34px] px-3 rounded-lg text-xs font-medium border inline-flex items-center gap-1.5 transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 border-transparent font-semibold'
                      : 'border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#13141A] text-zinc-600 dark:text-zinc-300 hover:border-zinc-400'
                  }`}
                >
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{backgroundColor: store.accentHex || '#EAB308'}}
                  />
                  <span>{store.name}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Coupons Grid */}
      {activeStores.length === 0 ? (
        <div className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-10 text-center space-y-2">
          <Store className="w-8 h-8 text-zinc-400 mx-auto" />
          <p className="text-sm font-semibold text-zinc-900 dark:text-white">
            Nenhuma loja configurada está ativa no momento
          </p>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            Ative ou cadastre lojas parceiras no painel para liberar cupons verificados.
          </p>
        </div>
      ) : visibleEntries.length === 0 ? (
        <div className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-10 text-center space-y-2">
          <Ticket className="w-8 h-8 text-zinc-400 mx-auto" />
          <p className="text-sm font-semibold text-zinc-900 dark:text-white">
            Nenhum cupom encontrado para este filtro
          </p>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            Limpe a busca ou clique em &ldquo;Renovar Agora&rdquo; para revalidar os cupons das lojas configuradas.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
          {visibleEntries.map(({coupon, expired}) => {
            const isCopied = copiedId === coupon.id;
            const isVerifying = verifyingId === coupon.id;
            const isConfirmedValid = Boolean(verifiedValidIds[coupon.id]);

            if (expired) {
              return (
                <article
                  key={`expired-${coupon.id}`}
                  aria-live="polite"
                  className={`rounded-2xl border border-red-300 dark:border-red-500/45 bg-red-50/80 dark:bg-red-950/25 p-5 flex flex-col justify-between gap-4 transition-all duration-300 ${
                    expired.fading ? 'opacity-0 scale-[0.98]' : 'opacity-100 scale-100'
                  }`}
                >
                  <div className="space-y-3.5">
                    {/* Explicit Expired Status Row */}
                    <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-red-200/80 dark:border-red-500/25">
                      <span className="inline-flex items-center gap-1.5 text-xs font-bold text-red-700 dark:text-red-300">
                        <XCircle className="w-4 h-4 shrink-0" />
                        <span>Cupom expirado</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => dismissExpiredCard(coupon.id)}
                        className="text-[11px] font-medium text-red-700/80 dark:text-red-300/80 hover:text-red-900 dark:hover:text-red-100 underline-offset-2 hover:underline whitespace-nowrap"
                      >
                        Ocultar agora
                      </button>
                    </div>

                    {/* Store + Struck Discount */}
                    <div className="flex items-start justify-between gap-3 opacity-80">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="w-9 h-9 rounded-xl flex items-center justify-center bg-red-200/80 dark:bg-red-900/50 text-red-800 dark:text-red-200 text-xs font-bold shrink-0">
                          {coupon.storeName.slice(0, 2).toUpperCase()}
                        </span>
                        <div className="min-w-0">
                          <p className="text-xs font-bold text-zinc-900 dark:text-zinc-100 truncate">
                            {coupon.storeName}
                          </p>
                          <p className="text-[11px] text-zinc-600 dark:text-zinc-400 truncate">
                            {coupon.category} · {coupon.minPurchaseLabel}
                          </p>
                        </div>
                      </div>

                      <span className="px-2.5 py-1 rounded-lg bg-red-200/80 dark:bg-red-900/60 text-red-800 dark:text-red-200 font-mono-num text-xs font-bold line-through shrink-0">
                        {coupon.discountLabel}
                      </span>
                    </div>

                    <div className="space-y-1">
                      <h2 className="text-sm font-bold text-zinc-800 dark:text-zinc-200 line-through decoration-red-500/70 leading-snug">
                        {coupon.title}
                      </h2>
                      <p className="text-xs text-red-800 dark:text-red-200/90 leading-relaxed">
                        {expired.reason}
                      </p>
                      {expired.affectedDealsCount > 0 && (
                        <p className="text-[11px] font-semibold text-red-700 dark:text-red-300">
                          Também removido de {expired.affectedDealsCount}{' '}
                          {expired.affectedDealsCount === 1 ? 'oferta ativa' : 'ofertas ativas'}.
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Disabled Struck-Through Code & Auto-Removal Indicator */}
                  <div className="space-y-2.5 pt-3 border-t border-red-200/80 dark:border-red-500/25">
                    <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl border border-dashed border-red-400/70 dark:border-red-500/45 bg-white/60 dark:bg-zinc-950/40">
                      <span className="font-mono-num text-sm font-extrabold tracking-wider text-red-700/80 dark:text-red-300/80 line-through decoration-2">
                        {coupon.code}
                      </span>
                      <span className="text-[11px] font-bold text-red-700 dark:text-red-300 whitespace-nowrap">
                        Inválido
                      </span>
                    </div>

                    <div className="w-full min-h-[40px] px-4 rounded-xl bg-red-100/90 dark:bg-red-950/60 border border-red-200 dark:border-red-500/35 text-red-800 dark:text-red-200 text-xs font-semibold inline-flex items-center justify-center gap-2">
                      <XCircle className="w-3.5 h-3.5 shrink-0" />
                      <span>Removendo automaticamente da lista ativa...</span>
                    </div>
                  </div>
                </article>
              );
            }

            return (
              <article
                key={coupon.id}
                className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-5 flex flex-col justify-between gap-4 hover:border-yellow-400/60 transition-colors"
              >
                <div className="space-y-3.5">
                  {/* Top Store + Discount Row */}
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        className="w-9 h-9 rounded-xl flex items-center justify-center text-white text-xs font-bold shrink-0"
                        style={{backgroundColor: coupon.storeAccentHex || '#EAB308'}}
                      >
                        {coupon.storeName.slice(0, 2).toUpperCase()}
                      </span>
                      <div className="min-w-0">
                        <p className="text-xs font-bold text-zinc-950 dark:text-white truncate">
                          {coupon.storeName}
                        </p>
                        <p className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate">
                          {coupon.category} · {coupon.minPurchaseLabel}
                        </p>
                      </div>
                    </div>

                    <span className="px-2.5 py-1 rounded-lg bg-red-600 text-white font-mono-num text-xs font-bold shrink-0">
                      {coupon.discountLabel}
                    </span>
                  </div>

                  {/* Title & Rules */}
                  <div className="space-y-1">
                    <h2 className="text-sm font-bold text-zinc-950 dark:text-white leading-snug">
                      {coupon.title}
                    </h2>
                    <p className="text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed">
                      {coupon.description}
                    </p>
                  </div>

                  {/* Authenticity Meta */}
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                    {isConfirmedValid ? (
                      <span className="inline-flex items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-400">
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                        <span>Confirmado ativo agora</span>
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 font-semibold text-amber-700 dark:text-yellow-400">
                        <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                        <span>
                          {coupon.verificationSource === 'google_search'
                            ? 'Validado ao vivo'
                            : 'Autenticado'}
                        </span>
                      </span>
                    )}
                    <span aria-hidden="true">·</span>
                    <span>Verificado {formatRelativeTime(coupon.verifiedAt)}</span>
                  </div>
                </div>

                {/* Coupon Code Box & Actions */}
                <div className="space-y-2.5 pt-3 border-t border-zinc-100 dark:border-zinc-800/80">
                  <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl border border-dashed border-amber-500/60 dark:border-yellow-400/50 bg-amber-50/50 dark:bg-yellow-400/[0.06]">
                    <span className="font-mono-num text-sm font-extrabold tracking-wider text-zinc-950 dark:text-yellow-300 select-all">
                      {coupon.code}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopyCode(coupon)}
                      className={`min-h-[32px] px-3 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition-colors shrink-0 ${
                        isCopied
                          ? 'bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950'
                          : 'bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 text-zinc-800 dark:text-zinc-100 hover:border-yellow-400'
                      }`}
                    >
                      {isCopied ? (
                        <>
                          <Check className="w-3.5 h-3.5" />
                          <span>Copiado</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          <span>Copiar</span>
                        </>
                      )}
                    </button>
                  </div>

                  <a
                    href={coupon.affiliateUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="w-full min-h-[40px] px-4 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold inline-flex items-center justify-center gap-2 transition-colors"
                  >
                    <span>Usar Cupom na {coupon.storeName}</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>

                  {onVerifyCoupon && (
                    <div className="flex items-center justify-between gap-2 pt-0.5 text-[11px]">
                      <button
                        type="button"
                        disabled={isVerifying}
                        onClick={() => void handleVerifyCoupon(coupon, false)}
                        className="min-h-[32px] px-2 -ml-2 rounded-lg text-zinc-600 dark:text-zinc-400 hover:text-zinc-950 dark:hover:text-white inline-flex items-center gap-1.5 font-medium disabled:opacity-50 transition-colors whitespace-nowrap"
                      >
                        <RefreshCw className={`w-3 h-3 shrink-0 ${isVerifying ? 'animate-spin' : ''}`} />
                        <span>{isVerifying ? 'Verificando...' : 'Verificar validade'}</span>
                      </button>

                      <button
                        type="button"
                        disabled={isVerifying}
                        onClick={() => void handleVerifyCoupon(coupon, true)}
                        className="min-h-[32px] px-2 -mr-2 rounded-lg text-zinc-500 dark:text-zinc-400 hover:text-red-600 dark:hover:text-red-400 inline-flex items-center gap-1 font-medium disabled:opacity-50 transition-colors whitespace-nowrap"
                      >
                        <XCircle className="w-3 h-3 shrink-0" />
                        <span>Cupom inválido?</span>
                      </button>
                    </div>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
};
