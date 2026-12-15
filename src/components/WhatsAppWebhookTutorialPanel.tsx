import React, {useEffect, useState} from 'react';
import {
  AlertCircle,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Loader2,
  Send,
  Webhook,
} from 'lucide-react';
import {useAuth} from '../contexts/AuthContext.tsx';

interface WhatsAppWebhookTutorialPanelProps {
  currentWebhookUrl?: string;
  currentGroupJid?: string;
  currentGroupName?: string;
  defaultOpen?: boolean;
  onApplyWebhook?: (webhookUrl: string, groupJid?: string) => void;
}

interface GuideTab {
  id: 'vincular' | 'n8n-evolution' | 'zapi' | 'json';
  label: string;
  subtitle: string;
  badgeText: string;
  steps: string[];
  tip: string;
}

const SAMPLE_GROUP_WEBHOOK_JSON = `{
  "event": "megaachados027.group_deal_forward",
  "targetType": "group",
  "senderPhone": "+5527998427710",
  "groupName": "Grupo VIP Mega Achados 027",
  "groupJid": "120363012345678901@g.us",
  "groupInviteUrl": "https://chat.whatsapp.com/SeuCodigo",
  "deal": {
    "productName": "Smart TV 50\\" 4K UHD",
    "storeName": "Mercado Livre",
    "price": 1899.00,
    "referencePrice": 2699.00,
    "discountPercent": 29.6,
    "couponCode": "MELI10",
    "affiliateUrl": "https://meli.la/1LrLkbZ",
    "imageUrl": "https://..."
  },
  "message": "Texto pronto formatado para WhatsApp...",
  "timestamp": "2026-11-29T18:00:00.000Z"
}`;

const GUIDE_TABS: GuideTab[] = [
  {
    id: 'vincular',
    label: '1. Vincular WhatsApp & Grupo',
    subtitle: 'Configuração inicial sem servidor externo',
    badgeText: 'Modo 1-Clique ou Automático',
    steps: [
      'No WhatsApp do seu celular, crie (ou abra) o seu Grupo Oficial de promoções e configure em "Configurações do grupo → Enviar mensagens" apenas para Administradores.',
      'Toque em "Convidar via link" no grupo, copie o endereço (https://chat.whatsapp.com/...) e cole no campo "Link de Convite do Grupo" abaixo.',
      'Informe o seu número remetente com DDD (ex: (27) 99842-7710), mantenha ativa a opção "Encaminhar TODAS as promoções ao Grupo" e clique em Salvar Configuração.',
      'Pronto! Para disparar 100% automático SEM Webhook, use o painel "Vincular WhatsApp Direto pelo QR Code" logo acima: basta escanear o QR Code (ou usar o código de 8 dígitos) e escolher seu grupo na lista. Se preferir usar Webhook externo, siga a aba 2 (n8n/Evolution) ou 3 (Z-API).',
    ],
    tip: 'Com o QR Code direto do site conectado, você não precisa de servidor externo, n8n, Evolution API nem Webhook — as promoções vão sozinhas para o grupo e para clientes que escolheram produtos no privado.',
  },
  {
    id: 'n8n-evolution',
    label: '2. n8n / Make + Evolution API',
    subtitle: 'Disparo 100% automático no grupo a cada 5 min',
    badgeText: 'Mais recomendado',
    steps: [
      'Na Evolution API (hospedada no Render, Railway ou VPS), crie uma instância, gere o QR Code e escaneie pelo WhatsApp do celular em "Aparelhos conectados → Conectar aparelho".',
      'Pegue o ID/JID do seu grupo (termina com @g.us, ex: 120363012345678901@g.us) consultando "fetchAllGroups" na Evolution API e cole no campo "ID/JID do Grupo" aqui no painel.',
      'No n8n ou Make.com, crie um fluxo com gatilho "Webhook" (método POST) e copie a Production URL gerada (ex: https://seu-n8n.com/webhook/mega-achados).',
      'Cole a URL do Webhook no testador ao lado e clique em "Testar Webhook Agora" — isso envia um JSON real para o n8n/Make reconhecer automaticamente os campos {{ $json.message }} e {{ $json.groupJid }}.',
      'Conecte o nó de envio da Evolution API (Send Text) usando "number" = groupJid (quando targetType = "group") ou toPhoneDigits (no privado) e "text" = message. Ative o fluxo e clique em Salvar Configuração.',
    ],
    tip: 'Use sempre a URL de Produção (Production URL) do n8n — a URL de Teste (/webhook-test/) só escuta enquanto você clica em "Execute Workflow".',
  },
  {
    id: 'zapi',
    label: '3. Z-API (WhatsApp na Nuvem)',
    subtitle: 'Sem precisar instalar servidor próprio de WhatsApp',
    badgeText: 'Configuração rápida',
    steps: [
      'Crie sua conta em z-api.io, crie uma nova instância e leia o QR Code no WhatsApp do celular para vincular seu número.',
      'Na Z-API, abra a aba de Grupos (ou consulte o endpoint /chats) para copiar o ID do seu Grupo Oficial (ex: 120363012345678901-group).',
      'No Make.com ou n8n, adicione um gatilho Webhook (POST) ligado a um módulo HTTP POST apontando para https://api.z-api.io/instances/SEU_ID/token/SEU_TOKEN/send-text com o header "Client-Token".',
      'No corpo JSON para a Z-API, envie { "phone": "{{groupJid}}", "message": "{{message}}" } para grupo (ou "{{toPhoneDigits}}" para alertas privados).',
      'Cole a URL do Webhook do Make/n8n no testador ao lado, valide o retorno HTTP 200 e salve a configuração.',
    ],
    tip: 'A Z-API exige o cabeçalho Client-Token configurado em Segurança da Instância; por isso passar pelo Make ou n8n mantém seu token protegido fora do navegador.',
  },
  {
    id: 'json',
    label: '4. Payload JSON do Webhook',
    subtitle: 'Referência técnica para API própria ou scripts',
    badgeText: 'POST application/json',
    steps: [
      'Sempre que uma nova promoção entra no site (ciclo de 5 min ou busca manual), o servidor dispara um HTTP POST com Content-Type: application/json para a URL cadastrada.',
      'Para ofertas do grupo, o evento é "megaachados027.group_deal_forward" com "targetType": "group", "groupJid", "message" (texto pronto) e o objeto "deal" (preço, desconto, cupom, affiliateUrl e imageUrl).',
      'Para disparos privados, o evento é "megaachados027.whatsapp_forward" contendo "toPhone" (+55...), "toPhoneDigits" (somente dígitos), "customerName" e "message".',
      'Seu endpoint deve responder HTTP 2xx em até 8 segundos. Caso o webhook esteja offline ou retorne erro, a oferta fica salva na Fila do Grupo para envio manual sem perda.',
    ],
    tip: 'Você pode usar o campo "deal.imageUrl" junto com "message" no seu fluxo n8n/Make para enviar a foto do produto com a legenda formatada no grupo.',
  },
];

export const WhatsAppWebhookTutorialPanel: React.FC<WhatsAppWebhookTutorialPanelProps> = ({
  currentWebhookUrl = '',
  currentGroupJid = '',
  currentGroupName = 'Grupo VIP Mega Achados 027',
  defaultOpen = false,
  onApplyWebhook,
}) => {
  const {getAdminAuthHeaders} = useAuth();
  const [isOpen, setIsOpen] = useState(defaultOpen);
  const [activeTabId, setActiveTabId] = useState<GuideTab['id']>('vincular');

  const [testWebhookUrl, setTestWebhookUrl] = useState(currentWebhookUrl);
  const [testGroupJid, setTestGroupJid] = useState(currentGroupJid);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
    httpStatus?: number;
  } | null>(null);
  const [copiedJson, setCopiedJson] = useState(false);
  const [appliedNotice, setAppliedNotice] = useState(false);

  useEffect(() => {
    if (currentWebhookUrl && !testWebhookUrl) {
      setTestWebhookUrl(currentWebhookUrl);
    }
  }, [currentWebhookUrl, testWebhookUrl]);

  useEffect(() => {
    if (currentGroupJid && !testGroupJid) {
      setTestGroupJid(currentGroupJid);
    }
  }, [currentGroupJid, testGroupJid]);

  const activeTab = GUIDE_TABS.find((t) => t.id === activeTabId) || GUIDE_TABS[0];

  const handleCopySampleJson = async () => {
    try {
      await navigator.clipboard.writeText(SAMPLE_GROUP_WEBHOOK_JSON);
      setCopiedJson(true);
      window.setTimeout(() => setCopiedJson(false), 2000);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleTestWebhook = async () => {
    const cleanUrl = testWebhookUrl.trim();
    if (!cleanUrl) {
      setTestResult({
        ok: false,
        message: 'Cole primeiro a URL HTTPS do seu Webhook (n8n, Make, Zapier ou API própria).',
      });
      return;
    }

    setTesting(true);
    setTestResult(null);
    try {
      const authHeaders = await getAdminAuthHeaders();
      const resp = await fetch('/api/whatsapp-forwarder/test-webhook', {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          webhookUrl: cleanUrl,
          groupJid: testGroupJid.trim(),
          groupName: currentGroupName,
        }),
      });
      const data = (await resp.json()) as {
        ok?: boolean;
        httpStatus?: number;
        detail?: string;
        error?: string;
      };
      if (!resp.ok) {
        setTestResult({
          ok: false,
          message: data.error || 'Falha ao testar o Webhook.',
          httpStatus: data.httpStatus,
        });
        return;
      }
      setTestResult({
        ok: Boolean(data.ok),
        httpStatus: data.httpStatus,
        message:
          data.detail ||
          (data.ok
            ? `Webhook respondeu com sucesso (HTTP ${data.httpStatus ?? 200})!`
            : `Webhook retornou HTTP ${data.httpStatus ?? 'erro'}. Verifique se o fluxo está ativo.`),
      });
    } catch {
      setTestResult({
        ok: false,
        message: 'Erro de rede ao tentar acionar o teste do Webhook.',
      });
    } finally {
      setTesting(false);
    }
  };

  const handleApplyToForm = () => {
    if (!onApplyWebhook || !testWebhookUrl.trim()) return;
    onApplyWebhook(testWebhookUrl.trim(), testGroupJid.trim());
    setAppliedNotice(true);
    window.setTimeout(() => setAppliedNotice(false), 2500);
  };

  return (
    <section className="rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 overflow-hidden">
      <button
        type="button"
        onClick={() => setIsOpen((v) => !v)}
        className="w-full px-5 sm:px-6 py-4 flex items-center justify-between gap-4 text-left hover:bg-zinc-50 dark:hover:bg-zinc-900/60 transition-colors"
      >
        <div className="flex items-start gap-3 min-w-0">
          <BookOpen className="w-5 h-5 text-emerald-600 dark:text-yellow-400 mt-0.5 shrink-0" />
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-zinc-950 dark:text-white">
              Tutorial: Como Vincular o WhatsApp e Registrar o Webhook Automático
            </h2>
            <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
              Passo a passo completo (Grupo Oficial, Evolution API, n8n, Make, Z-API, Payload JSON) + testador ao vivo de Webhook.
            </p>
          </div>
        </div>

        <span className="min-h-[34px] px-3 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-medium text-zinc-700 dark:text-zinc-300 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
          <span>{isOpen ? 'Ocultar guia' : 'Abrir tutorial'}</span>
          {isOpen ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </span>
      </button>

      {isOpen && (
        <div className="px-5 sm:px-6 pb-6 pt-3 border-t border-zinc-100 dark:border-zinc-800/80 space-y-5">
          {/* Segmented Tutorial Tabs */}
          <div className="flex flex-wrap items-center gap-1.5 p-1 rounded-xl bg-zinc-100 dark:bg-[#0B0C10]">
            {GUIDE_TABS.map((tab) => {
              const active = tab.id === activeTabId;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTabId(tab.id)}
                  className={`min-h-[36px] px-3 text-xs font-medium rounded-lg transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-zinc-950 dark:bg-yellow-400 text-white dark:text-zinc-950 font-semibold'
                      : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-950 dark:hover:text-white'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* Left: Editorial Numbered Step-by-Step Guide */}
            <div className="lg:col-span-7 space-y-4">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-500 dark:text-zinc-400">
                <span className="font-semibold text-zinc-950 dark:text-white">
                  {activeTab.label}
                </span>
                <span aria-hidden="true">·</span>
                <span>{activeTab.subtitle}</span>
                <span aria-hidden="true">·</span>
                <span className="text-emerald-700 dark:text-yellow-400 font-medium">
                  {activeTab.badgeText}
                </span>
              </div>

              <ol className="space-y-3 text-xs sm:text-sm text-zinc-700 dark:text-zinc-300 leading-relaxed">
                {activeTab.steps.map((step, idx) => (
                  <li key={`${activeTab.id}-step-${idx}`} className="flex items-start gap-2.5">
                    <span className="font-mono-num font-bold text-red-600 dark:text-yellow-400 shrink-0 w-6">
                      0{idx + 1}.
                    </span>
                    <span>{step}</span>
                  </li>
                ))}
              </ol>

              {activeTab.id === 'json' && (
                <div className="space-y-2 pt-1">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                      Exemplo real do JSON enviado via POST ao seu Webhook:
                    </p>
                    <button
                      type="button"
                      onClick={() => void handleCopySampleJson()}
                      className="min-h-[30px] px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-[11px] font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 inline-flex items-center gap-1.5"
                    >
                      {copiedJson ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-emerald-500" />
                          <span>JSON Copiado</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          <span>Copiar JSON</span>
                        </>
                      )}
                    </button>
                  </div>
                  <pre className="p-3.5 rounded-xl bg-zinc-50 dark:bg-[#0B0C10] border border-zinc-200 dark:border-zinc-800 text-[11px] font-mono text-zinc-800 dark:text-yellow-300 overflow-x-auto leading-relaxed">
                    {SAMPLE_GROUP_WEBHOOK_JSON}
                  </pre>
                </div>
              )}

              <p className="text-xs text-zinc-600 dark:text-zinc-400 pt-2 border-t border-zinc-100 dark:border-zinc-800/80 leading-relaxed">
                <strong className="text-zinc-900 dark:text-zinc-200">Dica:</strong> {activeTab.tip}
              </p>
            </div>

            {/* Right: Interactive Live Webhook Tester */}
            <div className="lg:col-span-5 rounded-xl bg-zinc-50 dark:bg-[#0B0C10] border border-zinc-200 dark:border-zinc-800 p-4 flex flex-col justify-between gap-4">
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <Webhook className="w-4 h-4 text-emerald-600 dark:text-yellow-400 shrink-0" />
                  <h3 className="text-sm font-semibold text-zinc-950 dark:text-white">
                    Testar & Registrar Webhook Agora
                  </h3>
                </div>

                <p className="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
                  Cole a URL POST do seu fluxo (n8n, Make, Zapier ou servidor próprio) para enviar uma oferta de teste real e confirmar que o retorno é <strong>HTTP 200</strong>.
                </p>

                <div className="space-y-2.5">
                  <div>
                    <label className="block text-[11px] font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                      URL do Webhook (POST)
                    </label>
                    <input
                      type="url"
                      name="tutorial_whatsapp_webhook_custom"
                      autoComplete="off"
                      data-lpignore="true"
                      data-1p-ignore="true"
                      data-bwignore="true"
                      data-form-type="other"
                      value={testWebhookUrl}
                      onChange={(e) => {
                        setTestWebhookUrl(e.target.value);
                        setTestResult(null);
                      }}
                      placeholder="https://seu-n8n.com/webhook/mega-achados"
                      className="w-full min-h-[40px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-xs font-mono text-zinc-900 dark:text-white placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                      ID / JID do Grupo (opcional para o teste)
                    </label>
                    <input
                      type="text"
                      name="tutorial_whatsapp_group_jid_custom"
                      autoComplete="off"
                      data-lpignore="true"
                      data-1p-ignore="true"
                      data-bwignore="true"
                      data-form-type="other"
                      value={testGroupJid}
                      onChange={(e) => setTestGroupJid(e.target.value)}
                      placeholder="120363012345678901@g.us"
                      className="w-full min-h-[38px] px-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-xs font-mono text-zinc-900 dark:text-white placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    disabled={testing}
                    onClick={() => void handleTestWebhook()}
                    className="min-h-[40px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"
                  >
                    {testing ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        <span>Enviando teste...</span>
                      </>
                    ) : (
                      <>
                        <Send className="w-3.5 h-3.5" />
                        <span>Testar Webhook Agora</span>
                      </>
                    )}
                  </button>

                  {onApplyWebhook && testWebhookUrl.trim() && (
                    <button
                      type="button"
                      onClick={handleApplyToForm}
                      className="min-h-[40px] px-3.5 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-[#13141A] text-xs font-semibold text-zinc-800 dark:text-zinc-200 hover:border-amber-400 inline-flex items-center gap-1.5 transition-colors"
                    >
                      <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-yellow-400" />
                      <span>{appliedNotice ? 'Aplicado abaixo!' : 'Preencher no Formulário'}</span>
                    </button>
                  )}
                </div>

                {testResult && (
                  <div
                    className={`p-3 rounded-xl border text-xs leading-relaxed flex items-start gap-2 ${
                      testResult.ok
                        ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300'
                        : 'bg-red-50 dark:bg-red-500/10 border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-300'
                    }`}
                  >
                    {testResult.ok ? (
                      <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                    ) : (
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    )}
                    <span className="break-words">{testResult.message}</span>
                  </div>
                )}
              </div>

              <p className="text-[11px] text-zinc-500 dark:text-zinc-400 pt-2 border-t border-zinc-200/80 dark:border-zinc-800 leading-relaxed">
                Por segurança, o servidor só aceita URLs públicas <strong>HTTPS/HTTP</strong> (endereços locais como localhost ou IPs internos são bloqueados).
              </p>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
