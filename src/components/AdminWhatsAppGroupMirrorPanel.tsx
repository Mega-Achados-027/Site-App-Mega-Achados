import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {
  AlertCircle,
  ArrowRightLeft,
  Check,
  CheckCircle2,
  Copy,
  Image as ImageIcon,
  Link2,
  Loader2,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  Search,
  Send,
  Trash2,
  Users,
} from 'lucide-react';
import type {
  WhatsappGroupMirrorConfig,
  WhatsappGroupMirrorSource,
  WhatsappMirrorConvertedLink,
  WhatsappMirrorLogEntry,
} from '../types.ts';
import {useAuth} from '../contexts/AuthContext.tsx';
import {useWhatsappAdmin, type WhatsappDirectGroup} from '../contexts/WhatsappAdminContext.tsx';
import {
  saveWhatsappMirrorToCloud,
  type CloudMirrorSnapshotInput,
} from '../utils/cloudSessionVault.ts';
import {formatRelativeTime} from '../utils/format.ts';

interface AdminWhatsAppGroupMirrorPanelProps {
  config?: WhatsappGroupMirrorConfig;
  targetGroupJid: string;
  targetGroupName: string;
  whatsappConnected: boolean;
  mirrorLog: WhatsappMirrorLogEntry[];
}

const DEFAULT_CONFIG: WhatsappGroupMirrorConfig = {
  enabled: true,
  sourceGroups: [
    {jid: 'pending-match:group-1@g.us', subject: '🎮 #1 OFERTAS GAMER DO BRANQUINHO 🛒🤍'},
    {jid: 'pending-match:group-2@g.us', subject: '🧊 #8 OFERTAS DO BRANQUINHO 🛒🤍'},
    {jid: 'pending-match:group-3@g.us', subject: 'BICZEIRA PROMOS 🔥🎮 #23'},
    {jid: 'pending-match:group-4@g.us', subject: 'Garimpos do Math - #12'},
  ],
  onlyWithConvertedAffiliateLink: true,
  replaceCompetitorInvites: true,
  appendFooter: true,
  preserveImage: true,
};

function normalizeMirrorName(raw: string): string {
  return String(raw || '')
    .normalize('NFC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase('pt-BR');
}

function isPendingJid(jid: string): boolean {
  return String(jid || '').trim().toLowerCase().startsWith('pending-match:');
}

export const AdminWhatsAppGroupMirrorPanel: React.FC<AdminWhatsAppGroupMirrorPanelProps> = ({
  config,
  targetGroupJid,
  targetGroupName,
  whatsappConnected,
  mirrorLog,
}) => {
  const {isAdmin, getAdminAuthHeaders} = useAuth();
  const {
    groups: availableGroups,
    loadingGroups,
    refreshGroups,
    status: waAdminStatus,
  } = useWhatsappAdmin();
  const isWhatsappConnected = whatsappConnected || Boolean(waAdminStatus?.connected);

  const effectiveInitial = useMemo<WhatsappGroupMirrorConfig>(
    () => ({
      ...DEFAULT_CONFIG,
      ...(config || {}),
      sourceGroups: Array.isArray(config?.sourceGroups)
        ? config.sourceGroups
        : DEFAULT_CONFIG.sourceGroups,
    }),
    [config],
  );

  const [enabled, setEnabled] = useState<boolean>(effectiveInitial.enabled);
  const [sourceGroups, setSourceGroups] = useState<WhatsappGroupMirrorSource[]>(
    effectiveInitial.sourceGroups,
  );
  const [onlyWithConvertedAffiliateLink, setOnlyWithConvertedAffiliateLink] = useState<boolean>(
    effectiveInitial.onlyWithConvertedAffiliateLink,
  );
  const [replaceCompetitorInvites, setReplaceCompetitorInvites] = useState<boolean>(
    effectiveInitial.replaceCompetitorInvites,
  );
  const [appendFooter, setAppendFooter] = useState<boolean>(effectiveInitial.appendFooter);
  const [preserveImage, setPreserveImage] = useState<boolean>(effectiveInitial.preserveImage);

  const [groupSearch, setGroupSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<{type: 'success' | 'error'; text: string} | null>(
    null,
  );

  // Instant Converter / Tester
  const [testInput, setTestInput] = useState('');
  const [testingMode, setTestingMode] = useState<'preview' | 'enqueue' | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{
    convertedMessage: string;
    convertedLinks: WhatsappMirrorConvertedLink[];
    unmatchedUrls: string[];
    enqueued?: boolean;
  } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [clearingLog, setClearingLog] = useState(false);

  // Keep local form synchronized when server config updates
  useEffect(() => {
    setEnabled(effectiveInitial.enabled);
    setSourceGroups(effectiveInitial.sourceGroups);
    setOnlyWithConvertedAffiliateLink(effectiveInitial.onlyWithConvertedAffiliateLink);
    setReplaceCompetitorInvites(effectiveInitial.replaceCompetitorInvites);
    setAppendFooter(effectiveInitial.appendFooter);
    setPreserveImage(effectiveInitial.preserveImage);
  }, [effectiveInitial]);

  // Ensure freshest persisted mirror config is loaded directly from backend when page opens
  useEffect(() => {
    if (!isAdmin) return;
    let cancelled = false;
    void (async () => {
      try {
        const headers = await getAdminAuthHeaders();
        if (cancelled || !headers.Authorization) return;
        const res = await fetch('/api/admin/whatsapp-mirror/status', {headers, cache: 'no-store'});
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as {config?: WhatsappGroupMirrorConfig};
        if (data.config && !cancelled) {
          setEnabled(data.config.enabled);
          setSourceGroups(Array.isArray(data.config.sourceGroups) ? data.config.sourceGroups : []);
          setOnlyWithConvertedAffiliateLink(data.config.onlyWithConvertedAffiliateLink);
          setReplaceCompetitorInvites(data.config.replaceCompetitorInvites);
          setAppendFooter(data.config.appendFooter);
          setPreserveImage(data.config.preserveImage);
        }
      } catch {
        // Non-fatal; WebSocket snapshot already keeps state synced
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isAdmin, getAdminAuthHeaders]);

  const loadGroups = useCallback(async () => {
    if (!isAdmin || !isWhatsappConnected) return;
    await refreshGroups();
  }, [isAdmin, isWhatsappConnected, refreshGroups]);

  useEffect(() => {
    if (isWhatsappConnected && availableGroups.length === 0 && !loadingGroups) {
      void loadGroups();
    }
  }, [isWhatsappConnected, availableGroups.length, loadingGroups, loadGroups]);

  const selectedJids = useMemo(() => new Set(sourceGroups.map((g) => g.jid)), [sourceGroups]);
  const selectedNormNames = useMemo(
    () => new Set(sourceGroups.map((g) => normalizeMirrorName(g.subject)).filter(Boolean)),
    [sourceGroups],
  );

  const mergedGroups = useMemo<WhatsappDirectGroup[]>(() => {
    const byId = new Map<string, WhatsappDirectGroup>();
    const liveNormNames = new Set<string>();
    for (const g of availableGroups) {
      byId.set(g.id, g);
      const norm = normalizeMirrorName(g.subject);
      if (norm) liveNormNames.add(norm);
    }
    for (const src of sourceGroups) {
      const norm = normalizeMirrorName(src.subject);
      if (isPendingJid(src.jid) && norm && liveNormNames.has(norm)) {
        continue;
      }
      if (!byId.has(src.jid)) {
        byId.set(src.jid, {
          id: src.jid,
          subject: src.subject,
          size: 0,
        });
      }
    }
    return Array.from(byId.values()).sort((a, b) => a.subject.localeCompare(b.subject, 'pt-BR'));
  }, [availableGroups, sourceGroups]);

  // Exclude destination group so user can never create a feedback loop
  const selectableGroups = useMemo(() => {
    const cleanTarget = targetGroupJid.trim();
    const q = groupSearch.trim().toLowerCase();
    return mergedGroups.filter((g) => {
      if (cleanTarget && g.id === cleanTarget) return false;
      if (!q) return true;
      return g.subject.toLowerCase().includes(q) || g.id.toLowerCase().includes(q);
    });
  }, [mergedGroups, targetGroupJid, groupSearch]);

  const groupMirrorLog = useMemo(
    () => mirrorLog.filter((entry) => entry.sourceType !== 'channel'),
    [mirrorLog],
  );

  if (!isAdmin) return null;

  const toggleSourceGroup = (group: {id: string; subject: string}) => {
    setSaveFeedback(null);
    const groupNorm = normalizeMirrorName(group.subject);
    setSourceGroups((prev) => {
      const exists = prev.some(
        (item) =>
          item.jid === group.id ||
          (groupNorm && normalizeMirrorName(item.subject) === groupNorm),
      );
      if (exists) {
        return prev.filter(
          (item) =>
            item.jid !== group.id &&
            (!groupNorm || normalizeMirrorName(item.subject) !== groupNorm),
        );
      }
      if (prev.length >= 15) return prev;
      return [...prev, {jid: group.id, subject: group.subject}];
    });
  };

  const persistConfig = async (override?: Partial<WhatsappGroupMirrorConfig>) => {
    setSaving(true);
    setSaveFeedback(null);
    const payload: WhatsappGroupMirrorConfig = {
      enabled: override?.enabled ?? enabled,
      sourceGroups: override?.sourceGroups ?? sourceGroups,
      onlyWithConvertedAffiliateLink:
        override?.onlyWithConvertedAffiliateLink ?? onlyWithConvertedAffiliateLink,
      replaceCompetitorInvites: override?.replaceCompetitorInvites ?? replaceCompetitorInvites,
      appendFooter: override?.appendFooter ?? appendFooter,
      preserveImage: override?.preserveImage ?? preserveImage,
    };

    try {
      const headers = await getAdminAuthHeaders();
      const res = await fetch('/api/admin/whatsapp-mirror/config', {
        method: 'PUT',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        config?: WhatsappGroupMirrorConfig;
        cloudSnapshot?: CloudMirrorSnapshotInput;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setSaveFeedback({
          type: 'error',
          text: data.error || `Falha ao salvar configuração (HTTP ${res.status}).`,
        });
        return;
      }
      if (data.config) {
        setEnabled(data.config.enabled);
        setSourceGroups(data.config.sourceGroups);
      }
      const cloudSave = await saveWhatsappMirrorToCloud(headers, data.cloudSnapshot).catch(() => ({
        ok: false,
      }));
      const count = data.config?.sourceGroups.length ?? payload.sourceGroups.length;
      const cloudSuffix = cloudSave.ok ? ' e salvo na nuvem' : '';
      setSaveFeedback({
        type: 'success',
        text: payload.enabled
          ? count > 0
            ? `Espelho ativado para ${count} grupo(s)${cloudSuffix}! Novas promoções serão convertidas para seus links de afiliado e enviadas na fila anti-banimento.`
            : `Espelho ativado${cloudSuffix}, mas selecione pelo menos 1 grupo de promoções acima para começar a monitorar.`
          : `Configuração salva${cloudSuffix} (espelho pausado no momento).`,
      });
    } catch (err) {
      setSaveFeedback({
        type: 'error',
        text:
          err instanceof Error
            ? `Erro ao salvar espelho de grupos: ${err.message}`
            : 'Erro ao salvar espelho de grupos.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleRunTestConvert = async (enqueueToGroup: boolean) => {
    const clean = testInput.trim();
    if (!clean) return;
    setTestingMode(enqueueToGroup ? 'enqueue' : 'preview');
    setTestError(null);
    try {
      const headers = await getAdminAuthHeaders();
      const res = await fetch('/api/admin/whatsapp-mirror/test-convert', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text: clean,
          enqueueToGroup,
        }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        convertedMessage?: string;
        convertedLinks?: WhatsappMirrorConvertedLink[];
        unmatchedUrls?: string[];
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setTestError(data.error || `Não foi possível converter os links (HTTP ${res.status}).`);
        return;
      }
      setTestResult({
        convertedMessage: data.convertedMessage || '',
        convertedLinks: data.convertedLinks || [],
        unmatchedUrls: data.unmatchedUrls || [],
        enqueued: enqueueToGroup,
      });
    } catch (err) {
      setTestError(
        err instanceof Error
          ? `Falha de rede ao testar conversão: ${err.message}`
          : 'Falha de rede ao testar conversão.',
      );
    } finally {
      setTestingMode(null);
    }
  };

  const handleCopyText = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === id ? null : prev));
      }, 2200);
    } catch {
      // Ignore clipboard failure in sandboxed frame
    }
  };

  const handleClearLog = async () => {
    setClearingLog(true);
    try {
      const headers = await getAdminAuthHeaders();
      await fetch('/api/admin/whatsapp-mirror/log', {method: 'DELETE', headers});
    } finally {
      setClearingLog(false);
    }
  };

  return (
    <section className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 overflow-hidden">
      {/* Header */}
      <div className="px-5 sm:px-6 py-4 border-b border-zinc-200 dark:border-zinc-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <div className="w-10 h-10 rounded-xl bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 flex items-center justify-center shrink-0">
            <ArrowRightLeft className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
              <h2 className="text-base font-bold text-zinc-950 dark:text-white">
                Espelho de Grupos de Promoções (Clonador com Seus Afiliados)
              </h2>
              <span
                className={`text-xs font-semibold ${
                  enabled && sourceGroups.length > 0
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'text-zinc-500 dark:text-zinc-400'
                }`}
              >
                ·{' '}
                {enabled
                  ? `Ativo (${sourceGroups.length} grupo${sourceGroups.length === 1 ? '' : 's'} monitorado${sourceGroups.length === 1 ? '' : 's'})`
                  : 'Pausado'}
              </span>
            </div>
            <p className="mt-0.5 text-xs text-zinc-600 dark:text-zinc-400">
              Selecione grupos de promoções que você participa: toda oferta recebida tem os links
              desencurtados, convertidos para as suas tags (Amazon, Mercado Livre{' '}
              <span className="font-mono-num">meli.la</span>, Magalu, KaBuM, Shopee) e enviada no
              seu grupo oficial pela fila anti-banimento.
            </p>
          </div>
        </div>

        <button
          type="button"
          disabled={saving}
          onClick={() => {
            const nextEnabled = !enabled;
            setEnabled(nextEnabled);
            void persistConfig({enabled: nextEnabled});
          }}
          className={`min-h-[38px] px-4 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition-colors ${
            enabled
              ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
              : 'border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-zinc-800 dark:text-zinc-200 hover:border-zinc-400'
          }`}
        >
          {enabled ? <PauseCircle className="w-4 h-4" /> : <PlayCircle className="w-4 h-4" />}
          <span>{enabled ? 'Espelho Ativado' : 'Ativar Espelho'}</span>
        </button>
      </div>

      {/* Main 2-Column Workspace */}
      <div className="p-5 sm:p-6 grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left: Source Group Selector & Conversion Rules */}
        <div className="lg:col-span-7 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-600 dark:text-zinc-400">
            <span>
              Destino:{' '}
              <strong className="text-zinc-950 dark:text-white">
                {targetGroupName || 'Mega Achados 📢'}
              </strong>
              {' · '}
              <span>Fila anti-banimento 30s–100s</span>
            </span>
            {whatsappConnected && (
              <button
                type="button"
                disabled={loadingGroups}
                onClick={() => void loadGroups()}
                className="text-xs font-medium text-emerald-700 dark:text-yellow-400 hover:underline inline-flex items-center gap-1 whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingGroups ? 'animate-spin' : ''}`} />
                <span>{loadingGroups ? 'Carregando grupos...' : 'Atualizar grupos'}</span>
              </button>
            )}
          </div>

          {!targetGroupJid && (
            <div className="p-3 rounded-xl border border-amber-300 dark:border-amber-500/35 bg-amber-50/70 dark:bg-amber-500/10 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                Selecione primeiro o seu <strong>Grupo Oficial de destino</strong> no painel do QR
                Code acima (ou reconecte o WhatsApp para vincular automaticamente{' '}
                <strong>{targetGroupName || 'Mega Achados 📢'}</strong>).
              </span>
            </div>
          )}

          {/* Group Selection Area */}
          {!whatsappConnected ? (
            <div className="space-y-2.5">
              <div className="p-5 rounded-xl border border-dashed border-zinc-300 dark:border-zinc-700 bg-zinc-50/60 dark:bg-[#0B0C10] text-center space-y-1.5">
                <Users className="w-7 h-7 text-zinc-400 mx-auto" />
                <p className="text-xs font-semibold text-zinc-800 dark:text-zinc-200">
                  Conecte seu WhatsApp pelo QR Code acima para listar seus grupos
                </p>
                <p className="text-[11px] text-zinc-500 dark:text-zinc-400 max-w-md mx-auto">
                  Assim que o WhatsApp reconectar, os grupos salvos abaixo serão vinculados
                  automaticamente pelo ID ou nome exato e voltarão a ser monitorados.
                </p>
              </div>
              {sourceGroups.length > 0 && (
                <p className="text-[11px] text-zinc-600 dark:text-zinc-400">
                  Grupos salvos ({sourceGroups.length}):{' '}
                  <span className="font-medium text-zinc-900 dark:text-zinc-200">
                    {sourceGroups.map((g) => g.subject).join(' · ')}
                  </span>
                </p>
              )}
            </div>
          ) : (
            <div className="space-y-2.5">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  name="mirror_group_search_custom"
                  autoComplete="off"
                  data-lpignore="true"
                  data-1p-ignore="true"
                  data-bwignore="true"
                  data-form-type="other"
                  value={groupSearch}
                  onChange={(e) => setGroupSearch(e.target.value)}
                  placeholder="Filtrar grupos de promoções que você participa..."
                  className="w-full min-h-[40px] pl-9 pr-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs text-zinc-950 dark:text-white placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-zinc-950 dark:focus:ring-yellow-400"
                />
              </div>

              <div className="max-h-60 overflow-y-auto rounded-xl border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-100 dark:divide-zinc-800/80 bg-zinc-50/40 dark:bg-[#0B0C10]">
                {loadingGroups && availableGroups.length === 0 ? (
                  <div className="p-6 text-center text-xs text-zinc-500 dark:text-zinc-400 inline-flex items-center justify-center gap-2 w-full">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Buscando seus grupos no WhatsApp...</span>
                  </div>
                ) : selectableGroups.length === 0 ? (
                  <div className="p-5 text-center text-xs text-zinc-500 dark:text-zinc-400">
                    {availableGroups.length === 0
                      ? 'Nenhum grupo carregado ainda. Clique em "Atualizar grupos".'
                      : 'Nenhum grupo encontrado para esse filtro (o grupo oficial de destino é ocultado automaticamente).'}
                  </div>
                ) : (
                  selectableGroups.map((g) => {
                    const checked =
                      selectedJids.has(g.id) ||
                      selectedNormNames.has(normalizeMirrorName(g.subject));
                    return (
                      <label
                        key={g.id}
                        className={`flex items-center justify-between gap-3 px-3.5 py-2.5 cursor-pointer transition-colors ${
                          checked
                            ? 'bg-emerald-50/60 dark:bg-yellow-400/[0.08]'
                            : 'hover:bg-zinc-100/70 dark:hover:bg-zinc-900/60'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleSourceGroup({id: g.id, subject: g.subject})}
                            className="w-4 h-4 rounded border-zinc-300 dark:border-zinc-600 text-emerald-600 focus:ring-emerald-600 shrink-0"
                          />
                          <div className="min-w-0">
                            <p className="text-xs font-semibold text-zinc-900 dark:text-white truncate">
                              {g.subject}
                            </p>
                            <p className="text-[11px] text-zinc-500 dark:text-zinc-400 font-mono-num">
                              {isPendingJid(g.id)
                                ? 'Aguardando sincronização do WhatsApp (vinculação automática por nome)'
                                : `${g.size} participantes`}
                            </p>
                          </div>
                        </div>
                        <span
                          className={`text-[11px] font-semibold shrink-0 ${
                            checked
                              ? 'text-emerald-700 dark:text-yellow-400'
                              : 'text-zinc-400 dark:text-zinc-600'
                          }`}
                        >
                          {checked ? 'Monitorado' : 'Selecionar'}
                        </span>
                      </label>
                    );
                  })
                )}
              </div>

              {sourceGroups.length > 0 && (
                <p className="text-[11px] text-zinc-600 dark:text-zinc-400">
                  Selecionados ({sourceGroups.length}):{' '}
                  <span className="font-medium text-zinc-900 dark:text-zinc-200">
                    {sourceGroups.map((g) => g.subject).join(' · ')}
                  </span>
                </p>
              )}
            </div>
          )}

          {/* Rules checkboxes */}
          <div className="pt-3 border-t border-zinc-100 dark:border-zinc-800 space-y-2.5">
            <p className="text-xs font-semibold text-zinc-900 dark:text-white">
              Regras de conversão automática
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <label className="flex items-start gap-2 text-xs text-zinc-700 dark:text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={onlyWithConvertedAffiliateLink}
                  onChange={(e) => setOnlyWithConvertedAffiliateLink(e.target.checked)}
                  className="mt-0.5 w-4 h-4 rounded border-zinc-300 dark:border-zinc-600 shrink-0"
                />
                <span>Só enviar se tiver link de loja convertido (ignora conversas)</span>
              </label>

              <label className="flex items-start gap-2 text-xs text-zinc-700 dark:text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={preserveImage}
                  onChange={(e) => setPreserveImage(e.target.checked)}
                  className="mt-0.5 w-4 h-4 rounded border-zinc-300 dark:border-zinc-600 shrink-0"
                />
                <span>Manter e reenviar a imagem original do produto</span>
              </label>

              <label className="flex items-start gap-2 text-xs text-zinc-700 dark:text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={replaceCompetitorInvites}
                  onChange={(e) => setReplaceCompetitorInvites(e.target.checked)}
                  className="mt-0.5 w-4 h-4 rounded border-zinc-300 dark:border-zinc-600 shrink-0"
                />
                <span>Trocar/remover links de convite de outros grupos</span>
              </label>

              <label className="flex items-start gap-2 text-xs text-zinc-700 dark:text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={appendFooter}
                  onChange={(e) => setAppendFooter(e.target.checked)}
                  className="mt-0.5 w-4 h-4 rounded border-zinc-300 dark:border-zinc-600 shrink-0"
                />
                <span>
                  Adicionar rodapé do Mega Achados 027 ao final (sincronizado com o Modelo da Mensagem WhatsApp)
                </span>
              </label>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 pt-1">
            <button
              type="button"
              disabled={saving}
              onClick={() => void persistConfig()}
              className="min-h-[40px] px-5 rounded-xl bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 text-xs font-semibold inline-flex items-center gap-2 hover:opacity-90 disabled:opacity-50 transition-opacity"
            >
              {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
              <span>{saving ? 'Salvando...' : 'Salvar Configuração do Espelho'}</span>
            </button>
          </div>

          {saveFeedback && (
            <div
              className={`p-3 rounded-xl border text-xs leading-relaxed flex items-start gap-2 ${
                saveFeedback.type === 'success'
                  ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300'
                  : 'bg-red-50 dark:bg-red-500/10 border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-300'
              }`}
            >
              {saveFeedback.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              )}
              <span>{saveFeedback.text}</span>
            </div>
          )}
        </div>

        {/* Right: Instant Promo Message Converter & Tester */}
        <div className="lg:col-span-5 rounded-xl bg-zinc-50 dark:bg-[#0B0C10] border border-zinc-200 dark:border-zinc-800 p-4 space-y-3">
          <div>
            <h3 className="text-xs font-bold text-zinc-950 dark:text-white flex items-center gap-1.5">
              <Link2 className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
              <span>Testar / Converter Promoção Agora</span>
            </h3>
            <p className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400 leading-relaxed">
              Cole qualquer mensagem copiada de outro grupo (mesmo com links encurtados como{' '}
              <span className="font-mono-num">amzn.to</span>,{' '}
              <span className="font-mono-num">meli.la</span>,{' '}
              <span className="font-mono-num">magalu.lu</span>) para converter para seus links de
              afiliado.
            </p>
          </div>

          <textarea
            rows={4}
            name="mirror_group_test_message_custom"
            autoComplete="off"
            data-lpignore="true"
            data-1p-ignore="true"
            data-bwignore="true"
            data-form-type="other"
            value={testInput}
            onChange={(e) => setTestInput(e.target.value)}
            placeholder="Ex: 🔥 PlayStation 5 Slim por R$ 3.499&#10;👉 https://www.amazon.com.br/dp/B0C6SPNVF5?tag=outro-20"
            className="w-full p-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-xs text-zinc-950 dark:text-white placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-zinc-950 dark:focus:ring-yellow-400 resize-y"
          />

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={!testInput.trim() || testingMode !== null}
              onClick={() => void handleRunTestConvert(false)}
              className="flex-1 min-h-[38px] px-3 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-xs font-semibold text-zinc-800 dark:text-zinc-200 hover:border-zinc-400 disabled:opacity-50 inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap"
            >
              {testingMode === 'preview' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <ArrowRightLeft className="w-3.5 h-3.5" />
              )}
              <span>Converter Links</span>
            </button>

            <button
              type="button"
              disabled={!testInput.trim() || testingMode !== null}
              onClick={() => void handleRunTestConvert(true)}
              className="flex-1 min-h-[38px] px-3 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap"
            >
              {testingMode === 'enqueue' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Send className="w-3.5 h-3.5" />
              )}
              <span>Enviar na Fila</span>
            </button>
          </div>

          {testError && (
            <p className="text-xs text-red-600 dark:text-red-400 flex items-start gap-1.5">
              <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>{testError}</span>
            </p>
          )}

          {testResult && (
            <div className="pt-3 border-t border-zinc-200 dark:border-zinc-800 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                  {testResult.convertedLinks.length} link(s) convertido(s)
                  {testResult.enqueued ? ' · Enviado para a fila anti-banimento' : ''}
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopyText('test-preview', testResult.convertedMessage)}
                  className="text-[11px] font-medium text-zinc-700 dark:text-zinc-300 hover:underline inline-flex items-center gap-1"
                >
                  {copiedId === 'test-preview' ? (
                    <>
                      <Check className="w-3 h-3 text-emerald-600" />
                      <span>Copiado</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3" />
                      <span>Copiar texto</span>
                    </>
                  )}
                </button>
              </div>

              {testResult.convertedLinks.length > 0 && (
                <ul className="space-y-1.5 text-[11px]">
                  {testResult.convertedLinks.map((lnk, idx) => (
                    <li
                      key={`${lnk.storeId}-${idx}`}
                      className="p-2 rounded-lg bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 space-y-0.5"
                    >
                      <div className="flex items-center justify-between gap-2 text-zinc-900 dark:text-zinc-100 font-semibold">
                        <span>{lnk.storeName}</span>
                        <span className="text-[10px] font-normal text-emerald-700 dark:text-emerald-400">
                          {lnk.usedMlLinkBuilder ? 'Gerador ML oficial' : 'Tag de afiliado aplicada'}
                        </span>
                      </div>
                      <p className="font-mono-num text-[10px] text-zinc-500 dark:text-zinc-400 truncate">
                        {lnk.convertedUrl}
                      </p>
                    </li>
                  ))}
                </ul>
              )}

              <pre className="p-3 rounded-lg bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 text-[11px] text-zinc-800 dark:text-zinc-200 whitespace-pre-wrap break-words font-sans max-h-44 overflow-y-auto">
                {testResult.convertedMessage}
              </pre>
            </div>
          )}
        </div>
      </div>

      {/* Bottom History Section */}
      <div className="px-5 sm:px-6 py-4 border-t border-zinc-200 dark:border-zinc-800 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="text-xs font-bold text-zinc-950 dark:text-white">
              Histórico de Promoções Clonadas & Convertidas
            </h3>
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
              {groupMirrorLog.length} registro(s) recente(s) recebidos dos grupos monitorados
            </p>
          </div>
          {groupMirrorLog.length > 0 && (
            <button
              type="button"
              disabled={clearingLog}
              onClick={() => void handleClearLog()}
              className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400 hover:text-red-600 dark:hover:text-red-400 inline-flex items-center gap-1 transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Limpar histórico</span>
            </button>
          )}
        </div>

        {groupMirrorLog.length === 0 ? (
          <div className="py-6 text-center text-xs text-zinc-500 dark:text-zinc-400">
            Nenhuma promoção clonada ainda. Assim que uma oferta com link de loja chegar em um dos
            grupos selecionados acima, ela aparecerá aqui com seu link de afiliado já convertido.
          </div>
        ) : (
          <div className="divide-y divide-zinc-100 dark:divide-zinc-800/80 max-h-72 overflow-y-auto">
            {groupMirrorLog.slice(0, 20).map((entry) => {
              const storesText =
                Array.from(new Set(entry.convertedLinks.map((l) => l.storeName))).join(', ') ||
                'Sem loja';
              const statusLabel =
                entry.status === 'sent'
                  ? 'Enviado'
                  : entry.status === 'queued'
                    ? 'Na fila'
                    : entry.status === 'failed'
                      ? 'Falhou'
                      : 'Ignorado';
              const statusClass =
                entry.status === 'sent'
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : entry.status === 'queued'
                    ? 'text-amber-700 dark:text-yellow-400'
                    : entry.status === 'failed'
                      ? 'text-red-600 dark:text-red-400'
                      : 'text-zinc-500 dark:text-zinc-400';

              return (
                <div
                  key={entry.id}
                  className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                      <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                        {entry.sourceGroupName}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{storesText}</span>
                      {entry.hasImage && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="inline-flex items-center gap-1">
                            <ImageIcon className="w-3 h-3" />
                            <span>Com imagem</span>
                          </span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-num">{formatRelativeTime(entry.createdAt)}</span>
                    </div>
                    <p className="text-xs text-zinc-800 dark:text-zinc-200 truncate">
                      {entry.originalSnippet}
                    </p>
                    {entry.detail && (
                      <p className="text-[11px] text-zinc-500 dark:text-zinc-400">{entry.detail}</p>
                    )}
                  </div>

                  <div className="flex items-center gap-3 shrink-0">
                    <span className={`text-[11px] font-semibold ${statusClass}`}>
                      {statusLabel}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopyText(entry.id, entry.convertedMessage)}
                      className="min-h-[32px] px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-[11px] font-medium text-zinc-700 dark:text-zinc-300 hover:border-zinc-400 inline-flex items-center gap-1 transition-colors"
                    >
                      {copiedId === entry.id ? (
                        <>
                          <Check className="w-3 h-3 text-emerald-600" />
                          <span>Copiado</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3 h-3" />
                          <span>Copiar</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
};
