import type {AffiliateMode, StoreConfig} from '../types.ts';

const ML_TRACKING_PARAMS = [
  'matt_word',
  'matt_tool',
  'matt_source',
  'matt_campaign',
  'matt_campaign_id',
  'matt_ad_group',
  'matt_ad_group_id',
  'matt_ad',
  'matt_match_type',
  'matt_network',
  'matt_device',
  'matt_creative',
  'matt_keyword',
  'matt_ad_position',
  'matt_ad_type',
  'matt_merchant_id',
  'matt_product_id',
  'matt_product_partition_id',
  'matt_target_id',
  'forceInApp',
  'ref',
  'reco_item_pos',
  'reco_backend',
  'reco_backend_type',
  'reco_client',
  'reco_id',
  'c_id',
  'c_uid',
  'polycard_client',
  'tracking_id',
  'deal_print_id',
  'promotion_type',
  'is_advertising',
  'ad_domain',
  'ad_position',
  'ad_click_id',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
  'fbclid',
  'gclid',
];

const SHORT_AFFILIATE_HOSTS = new Set([
  'meli.la',
  'amzn.to',
  'a.co',
  'shp.ee',
  's.shopee.com.br',
  'divulgador.magalu.com',
  'magalu.lu',
]);

export function isShortAffiliateUrl(inputUrl: string): boolean {
  const trimmed = inputUrl.trim();
  if (!trimmed) return false;
  const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(normalized);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (SHORT_AFFILIATE_HOSTS.has(host)) return true;
    if (
      (host === 'mercadolivre.com' || host === 'mercadolivre.com.br') &&
      parsed.pathname.toLowerCase().startsWith('/sec/')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isAlreadyOfficialMlAffiliateUrl(parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'meli.la') return true;
  if (
    (host === 'mercadolivre.com' || host === 'mercadolivre.com.br') &&
    parsed.pathname.toLowerCase().startsWith('/sec/')
  ) {
    return true;
  }
  if (
    (host.includes('mercadolivre.') || host.includes('mercadolibre.')) &&
    parsed.pathname.toLowerCase().startsWith('/social/') &&
    parsed.searchParams.has('ref')
  ) {
    return true;
  }
  return false;
}

const AMAZON_SHORT_HOSTS = new Set(['amzn.to', 'a.co', 'amzn.eu', 'amzn.asia']);

const AMAZON_TRACKING_PARAM_RE =
  /^(tag|ascsubtag|asc_contentid|asc_campaign|asc_refurl|asc_source|linkCode|linkId|camp|creative|creativeASIN|ref|ref_|pf_rd_.*|pd_rd_.*|spLa|dib|dib_tag|qid|sr|sprefix|crid|social_share|starsLeft|skipTwisterOG|utm_.*|fbclid|gclid)$/i;

export function isAmazonShortUrl(inputUrl: string): boolean {
  const trimmed = String(inputUrl || '').trim();
  if (!trimmed) return false;
  const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(normalized);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    return AMAZON_SHORT_HOSTS.has(host);
  } catch {
    return false;
  }
}

export function extractCleanAmazonTag(rawTag: string): string {
  let cleanTag = String(rawTag || '').trim();
  if (!cleanTag) return '';

  if (/^https?:\/\//i.test(cleanTag)) {
    try {
      const tagUrl = new URL(cleanTag);
      cleanTag =
        tagUrl.searchParams.get('tag') ||
        tagUrl.searchParams.get('ascsubtag') ||
        '';
    } catch {
      return '';
    }
  } else if (cleanTag.includes('=')) {
    const cleanedParams = new URLSearchParams(cleanTag.replace(/^[?&]+/, ''));
    cleanTag = cleanedParams.get('tag') || '';
  }

  return cleanTag.replace(/^[?&]+/, '').trim();
}

/**
 * Normalizes and converts any Amazon BR (amazon.com.br) URL using the native URL API:
 * - Removes any pre-existing `tag` (case-insensitive) and affiliate/tracking parameters
 *   (`linkCode`, `ref`, `ascsubtag`, `camp`, `creative`, `creativeASIN`, `pf_rd_*`, etc.).
 * - When a 10-char ASIN is found in `/dp/ASIN` or `/gp/product/ASIN` (etc.), builds the
 *   clean canonical URL `https://www.amazon.com.br/dp/{ASIN}`.
 * - Sets the configured `tag` via `url.searchParams.set('tag', cleanTag)` so `?tag=` is never duplicated.
 * - Never appends `?tag=` onto an unexpanded shortlink (`amzn.to` / `a.co`); expand redirects first.
 */
export function convertAmazonAffiliateUrl(rawUrl: string, rawAffiliateTag: string): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';

  const normalizedInput = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(normalizedInput);
  } catch {
    return trimmed;
  }

  const host = parsed.hostname.toLowerCase();
  const bareHost = host.replace(/^www\./, '');

  // Never corrupt unexpanded shortlinks (amzn.to / a.co) with query params; caller expands redirects first
  if (AMAZON_SHORT_HOSTS.has(bareHost)) {
    parsed.protocol = 'https:';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  }

  const cleanTag = extractCleanAmazonTag(rawAffiliateTag);
  const isAmazonBr = bareHost === 'amazon.com.br' || bareHost.endsWith('.amazon.com.br');
  const canonicalHost = isAmazonBr ? 'www.amazon.com.br' : parsed.hostname;

  const asinMatch = parsed.pathname.match(
    /\/(?:dp|gp\/product|gp\/aw\/d|gp\/offer-listing|product|exec\/obidos\/ASIN|d)\/([A-Z0-9]{10})(?:[/?#]|$)/i,
  );
  const creativeAsin =
    !asinMatch && /\/(?:dp|gp)\//i.test(parsed.pathname)
      ? (parsed.searchParams.get('creativeASIN') || '').trim()
      : '';
  const detectedAsin =
    asinMatch?.[1] || (/^[A-Z0-9]{10}$/i.test(creativeAsin) ? creativeAsin : '');

  let cleanUrl: URL;
  if (detectedAsin) {
    cleanUrl = new URL(`https://${canonicalHost}/dp/${detectedAsin.toUpperCase()}`);
  } else {
    cleanUrl = new URL(parsed.toString());
    cleanUrl.protocol = 'https:';
    cleanUrl.hostname = canonicalHost;
    cleanUrl.pathname = cleanUrl.pathname.replace(/\/ref=[^/?#]+/gi, '') || '/';
    cleanUrl.hash = '';

    const keysToDelete: string[] = [];
    cleanUrl.searchParams.forEach((_value, key) => {
      if (AMAZON_TRACKING_PARAM_RE.test(key)) {
        keysToDelete.push(key);
      }
    });
    for (const key of keysToDelete) {
      cleanUrl.searchParams.delete(key);
    }
  }

  if (cleanTag) {
    cleanUrl.searchParams.set('tag', cleanTag);
  }

  return cleanUrl.toString();
}

/**
 * Generates an affiliate-tagged URL for a given raw product URL and store configuration.
 * Ensures every link dispatched via WhatsApp, Push, Social Share, or direct clicks
 * always carries the user's configured affiliate tag/ID.
 */
export function buildAffiliateUrl(rawUrl: string, store?: StoreConfig | null): string {
  if (!rawUrl) return '';
  if (!store || !store.affiliateTag.trim()) {
    return rawUrl;
  }

  const tag = store.affiliateTag.trim();
  const param = (store.affiliateParam || 'ref').trim();
  const trimmedRaw = rawUrl.trim();
  const normalizedForParse = /^https?:\/\//i.test(trimmedRaw)
    ? trimmedRaw
    : /^(?:www\.|m\.|smile\.)?(?:amazon\.com(?:\.br)?|amzn\.to|a\.co|amzn\.eu|amzn\.asia)(?:[/?#]|$)/i.test(
          trimmedRaw,
        )
      ? `https://${trimmedRaw}`
      : trimmedRaw;

  try {
    const parsed = new URL(normalizedForParse);
    const host = parsed.hostname.toLowerCase();

    // Preserve official Mercado Livre affiliate links (meli.la, /sec/, or /social/...&ref=...) untouched
    if (isAlreadyOfficialMlAffiliateUrl(parsed)) {
      return parsed.toString();
    }

    const isAmazon =
      store.id === 'amazon' ||
      host.includes('amazon.') ||
      AMAZON_SHORT_HOSTS.has(host.replace(/^www\./, ''));

    if (isAmazon) {
      return convertAmazonAffiliateUrl(parsed.toString(), tag);
    }

    if (store.affiliateMode === 'template' && store.affiliateTemplate.trim()) {
      const hasQuery = rawUrl.includes('?');
      const safeTemplate = hasQuery
        ? store.affiliateTemplate.replace(/\{raw_url\}\?/g, '{raw_url}&')
        : store.affiliateTemplate;
      return safeTemplate
        .replace(/\{url\}/g, encodeURIComponent(rawUrl))
        .replace(/\{raw_url\}/g, rawUrl)
        .replace(/\{id\}/g, encodeURIComponent(tag))
        .replace(/\{tag\}/g, encodeURIComponent(tag))
        .replace(/\{path\}/g, parsed.pathname.replace(/^\//, ''));
    }

    if (store.affiliateMode === 'path_prefix') {
      if (store.affiliateTemplate.trim()) {
        return store.affiliateTemplate
          .replace(/\{id\}/g, encodeURIComponent(tag))
          .replace(/\{tag\}/g, encodeURIComponent(tag))
          .replace(/\{path\}/g, parsed.pathname.replace(/^\//, ''));
      }
      const cleanPath = parsed.pathname.replace(/^\//, '');
      parsed.pathname = `/${encodeURIComponent(tag)}/${cleanPath}`;
      return parsed.toString();
    }

    const isMercadoLivre =
      store.id === 'mercadolivre' ||
      host.includes('mercadolivre.') ||
      host.includes('mercadolibre.');

    if (isMercadoLivre) {
      // Remove any stale or third-party Mercado Livre tracking parameters before injecting our own
      for (const key of ML_TRACKING_PARAMS) {
        parsed.searchParams.delete(key);
      }

      // If user pasted a full ML /social/ or product URL directly into affiliateTag, extract params safely
      if (/^https?:\/\//i.test(tag)) {
        try {
          const tagUrl = new URL(tag);
          const mlWord =
            tagUrl.searchParams.get('matt_word') ||
            tagUrl.pathname.match(/^\/social\/([^/?#]+)/i)?.[1] ||
            '';
          const mlTool = tagUrl.searchParams.get('matt_tool') || '';
          const forceInApp = tagUrl.searchParams.get('forceInApp') || 'true';
          if (mlWord) parsed.searchParams.set('matt_word', mlWord);
          if (mlTool) parsed.searchParams.set('matt_tool', mlTool);
          if (mlWord || mlTool) parsed.searchParams.set('forceInApp', forceInApp);
          return parsed.toString();
        } catch {
          // Fall through to standard parsing
        }
      }

      if (tag.includes('=')) {
        const extraParams = new URLSearchParams(tag);
        extraParams.forEach((value, key) => {
          // Never copy a single-product encrypted `ref` token onto other products
          if (key.toLowerCase() === 'ref') return;
          if (value.trim()) {
            parsed.searchParams.set(key, value.trim());
          }
        });
      } else {
        parsed.searchParams.set(param || 'matt_word', tag);
      }

      if (
        (parsed.searchParams.has('matt_word') || parsed.searchParams.has('matt_tool')) &&
        !parsed.searchParams.has('forceInApp')
      ) {
        parsed.searchParams.set('forceInApp', 'true');
      }

      return parsed.toString();
    }

    const isShopee = store.id === 'shopee' || host.includes('shopee.') || host === 'shp.ee' || host === 'shope.ee';
    if (isShopee) {
      if (host === 's.shopee.com.br' || host === 'shp.ee' || host === 'shope.ee') {
        return parsed.toString();
      }
      // Canonicalize Shopee /universal-link/ and /opaanlp/ product links & wipe dirty competitor tracking params
      const opaanlpMatch = parsed.pathname.match(/\/opaanlp\/(\d+)\/(\d+)/i);
      const prodMatch = parsed.pathname.match(/\/(?:universal-link\/)?product\/(\d+)\/(\d+)/i);
      const iDotMatch = parsed.pathname.match(/^\/(?:universal-link\/)?(.+-i\.\d+\.\d+)/i);
      if (opaanlpMatch) {
        parsed.pathname = `/product/${opaanlpMatch[1]}/${opaanlpMatch[2]}`;
        parsed.search = '';
        parsed.hash = '';
      } else if (prodMatch) {
        parsed.pathname = `/product/${prodMatch[1]}/${prodMatch[2]}`;
        parsed.search = '';
        parsed.hash = '';
      } else if (iDotMatch) {
        parsed.pathname = `/${iDotMatch[1].replace(/^\/+/, '')}`;
        parsed.search = '';
        parsed.hash = '';
      } else {
        for (const key of [
          'gads_t_sig',
          'uls_trackid',
          'sp_atk',
          'xptdk',
          'mmp_pid',
          'af_siteid',
          'af_sub_siteid',
          'af_click_lookback',
          'deep_and_web',
          'exp_group',
          'origin_link',
          'is_from_login',
          'redir',
          '__mobile__',
          'utm_source',
          'utm_medium',
          'utm_campaign',
          'utm_content',
          'utm_term',
          'sub_id',
          'sub_id1',
          'sub_id2',
          'sub_id3',
          'aff_short_key',
          'smtt',
          'evcode',
          'publish_id',
          'fbclid',
          'gclid',
        ]) {
          parsed.searchParams.delete(key);
        }
      }
    }

    // Default: query parameter injection (supports multi-param strings like "matt_tool=123&matt_word=abc")
    if (tag.includes('=')) {
      const extraParams = new URLSearchParams(tag.replace(/^\?/, ''));
      extraParams.forEach((value, key) => {
        parsed.searchParams.set(key, value);
      });
    } else {
      parsed.searchParams.set(param, tag);
    }

    return parsed.toString();
  } catch {
    const sep = rawUrl.includes('?') ? '&' : '?';
    return `${rawUrl}${sep}${encodeURIComponent(param)}=${encodeURIComponent(tag)}`;
  }
}

export interface DetectedAffiliateInfo {
  storeId: string | null;
  storeName: string;
  affiliateMode: AffiliateMode;
  affiliateParam: string;
  affiliateTag: string;
  affiliateTemplate?: string;
  explanation: string;
}

/**
 * Inspects an existing affiliate URL pasted by the user and automatically extracts
 * the store, parameter name, affiliate tag/ID, and conversion mode.
 */
export function extractAffiliateInfoFromUrl(inputUrl: string): DetectedAffiliateInfo | null {
  const trimmed = inputUrl.trim();
  if (!trimmed) return null;

  const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;

  try {
    const parsed = new URL(normalized);
    const host = parsed.hostname.toLowerCase();
    const params = parsed.searchParams;

    // 1. Amazon Associados
    if (host.includes('amazon.')) {
      const tag = params.get('tag') || params.get('ascsubtag');
      if (tag) {
        return {
          storeId: 'amazon',
          storeName: 'Amazon BR',
          affiliateMode: 'query',
          affiliateParam: 'tag',
          affiliateTag: tag,
          explanation: `Tag Amazon Associados encontrada no parâmetro "?tag=${tag}".`,
        };
      }
    }

    // 2. Magazine Você (Parceiro Magalu)
    if (host.includes('magazinevoce.com.br')) {
      const firstSegment = parsed.pathname.split('/').filter(Boolean)[0];
      if (firstSegment) {
        return {
          storeId: 'magalu',
          storeName: 'Magazine Luiza',
          affiliateMode: 'path_prefix',
          affiliateParam: 'partner_id',
          affiliateTag: firstSegment,
          affiliateTemplate: 'https://www.magazinevoce.com.br/{id}/{path}',
          explanation: `Nome da sua vitrine Parceiro Magalu detectado após magazinevoce.com.br/: "${firstSegment}".`,
        };
      }
    }

    // 3. Awin (KaBuM! / grandes varejistas)
    if (host.includes('awin1.com') || params.has('awinaffid')) {
      const affId = params.get('awinaffid');
      const mid = params.get('awinmid') || '17729';
      if (affId) {
        return {
          storeId: mid === '17729' ? 'kabum' : null,
          storeName: mid === '17729' ? 'KaBuM!' : 'Rede Awin',
          affiliateMode: 'template',
          affiliateParam: 'awinaffid',
          affiliateTag: affId,
          affiliateTemplate: `https://www.awin1.com/cread.php?awinmid=${mid}&awinaffid={id}&ued={url}`,
          explanation: `Publisher ID da rede Awin extraído ("${affId}") com anunciante awinmid=${mid}.`,
        };
      }
    }

    // 4. Mercado Livre Afiliados (suporta links diretos, /social/{etiqueta} e meli.la expandidos)
    if (host.includes('mercadolivre.') || host.includes('mercadolibre.')) {
      const socialSlug = parsed.pathname.match(/^\/social\/([^/?#]+)/i)?.[1] || null;
      const mattWord = params.get('matt_word') || socialSlug;
      const mattTool = params.get('matt_tool');
      const forceInApp = params.get('forceInApp') || 'true';
      if (mattTool && mattWord) {
        return {
          storeId: 'mercadolivre',
          storeName: 'Mercado Livre',
          affiliateMode: 'query',
          affiliateParam: 'matt_word',
          affiliateTag: `matt_word=${mattWord}&matt_tool=${mattTool}&forceInApp=${forceInApp}`,
          affiliateTemplate: '{raw_url}?{id}',
          explanation: `Parâmetros completos do Mercado Livre Afiliados detectados (matt_word=${mattWord}, matt_tool=${mattTool} e forceInApp=${forceInApp}).`,
        };
      }
      if (mattWord || mattTool) {
        const paramKey = mattWord ? 'matt_word' : 'matt_tool';
        const val = (mattWord || mattTool) as string;
        return {
          storeId: 'mercadolivre',
          storeName: 'Mercado Livre',
          affiliateMode: 'query',
          affiliateParam: paramKey,
          affiliateTag: `${paramKey}=${val}&forceInApp=${forceInApp}`,
          affiliateTemplate: '{raw_url}?{id}',
          explanation: `Identificador do Mercado Livre detectado ("${paramKey}=${val}"). Dica: cole um link gerado pelo Gerador de Links (meli.la ou /social/) para incluir também o matt_tool.`,
        };
      }
    }

    // 5. Shopee Afiliados
    if (host.includes('shopee.')) {
      const afSiteId = params.get('af_siteid') || params.get('utm_source') || params.get('aff_id');
      const key = params.has('af_siteid')
        ? 'af_siteid'
        : params.has('aff_id')
          ? 'aff_id'
          : 'utm_source';
      if (afSiteId) {
        return {
          storeId: 'shopee',
          storeName: 'Shopee BR',
          affiliateMode: 'query',
          affiliateParam: key,
          affiliateTag: afSiteId,
          explanation: `ID de afiliado Shopee extraído de "${key}=${afSiteId}".`,
        };
      }
    }

    // 6. Casas Bahia / Genérico
    const genericKeys = ['utm_source', 'ref', 'aff_id', 'afiliado', 'partner_id', 'tag', 'id', 'p'];
    for (const key of genericKeys) {
      const val = params.get(key);
      if (val) {
        const isCB = host.includes('casasbahia.');
        return {
          storeId: isCB ? 'casasbahia' : null,
          storeName: isCB ? 'Casas Bahia' : host.replace(/^www\./, ''),
          affiliateMode: 'query',
          affiliateParam: key,
          affiliateTag: val,
          explanation: `Parâmetro de rastreio encontrado automaticamente: "${key}=${val}".`,
        };
      }
    }

    return null;
  } catch {
    return null;
  }
}

export const DEFAULT_WHATSAPP_PHONE = '+55 27 99842-7710';
export const DEFAULT_WHATSAPP_GROUP_NAME = 'Mega Achados 📢';
export const DEFAULT_WHATSAPP_SCAN_INTERVAL_SEC = 20;

export const LEGACY_RENDER_DEFAULT_WHATSAPP_TEMPLATE = [
  '[{loja}] {produto}',
  '',
  '🔥 De ~{preco_anterior}~ por *{preco}* ({desconto} OFF)',
  '💳 {pagamento}',
  '🎟️ Cupom: {cupom}',
  '',
  '👉 Conferir oferta: {link}',
  '',
  '━━━━━━━━━━━━━━━',
  '',
  '🚨 Receba as melhores ofertas e cupons de desconto no Mega Achados 027 👇',
  'https://megaachados027.onrender.com/',
].join('\n');

export const DEFAULT_WHATSAPP_TEMPLATE = [
  '[{loja}] {produto}',
  '',
  '🔥 De ~{preco_anterior}~ por *{preco}* ({desconto} OFF)',
  '💳 {pagamento}',
  '🎟️ Cupom: {cupom}',
  '',
  '👉 Conferir oferta: {link}',
  '',
  '________________',
  '',
  '🚨 Receba as melhores ofertas e cupons de desconto no Mega Achados 027 👇',
  'https://megaachados027.com.br/',
].join('\n');

const WHATSAPP_TEMPLATE_PLACEHOLDER_RE =
  /\{(loja|produto|preco_anterior|preco|desconto|pagamento|cupom|link|grupo)\}/i;

export const MIN_WHATSAPP_TEMPLATE_LENGTH = 20;

export interface WhatsAppTemplateValidationResult {
  valid: boolean;
  error?: string;
  missingVariables: string[];
}

/**
 * Strict validation used when saving "Modelo da Mensagem WhatsApp" (frontend + backend).
 * Requires at least `{produto}`, `{link}`, and more than 20 characters to prevent
 * accidental password autofill or truncated strings from overwriting the template.
 */
export function validateWhatsAppTemplateForSave(
  template: unknown,
): WhatsAppTemplateValidationResult {
  const trimmed = typeof template === 'string' ? template.trim() : '';
  const missingVariables: string[] = [];

  if (!trimmed.includes('{produto}')) {
    missingVariables.push('{produto}');
  }
  if (!trimmed.includes('{link}')) {
    missingVariables.push('{link}');
  }

  if (missingVariables.length > 0) {
    return {
      valid: false,
      missingVariables,
      error: `O Modelo da Mensagem WhatsApp precisa conter obrigatoriamente as variáveis {produto} e {link} (faltando: ${missingVariables.join(', ')}).`,
    };
  }

  if (trimmed.length <= MIN_WHATSAPP_TEMPLATE_LENGTH) {
    return {
      valid: false,
      missingVariables: [],
      error: `O Modelo da Mensagem WhatsApp está muito curto (${trimmed.length} caracteres). Ele precisa ter mais de ${MIN_WHATSAPP_TEMPLATE_LENGTH} caracteres e conter {produto} e {link}.`,
    };
  }

  return {valid: true, missingVariables: []};
}

/**
 * Runtime dispatch validation guard: ensures a saved template is structurally valid
 * (contains `{link}` and has more than 20 characters) before formatting or sending any message.
 */
export function isValidWhatsAppTemplateForDispatch(template: unknown): template is string {
  if (typeof template !== 'string') return false;
  const trimmed = template.trim();
  return trimmed.length > MIN_WHATSAPP_TEMPLATE_LENGTH && trimmed.includes('{link}');
}

/**
 * Returns the given template only if it passes runtime dispatch validation;
 * otherwise logs a sanitized warning (never logging the corrupted content itself)
 * and falls back automatically to DEFAULT_WHATSAPP_TEMPLATE.
 */
export function resolveSafeWhatsAppTemplate(
  template: unknown,
  contextLabel?: string,
): string {
  if (isValidWhatsAppTemplateForDispatch(template)) {
    return template;
  }
  const rawLen = typeof template === 'string' ? template.trim().length : 0;
  if (rawLen > 0) {
    const hasLink = typeof template === 'string' && template.includes('{link}');
    console.warn(
      `[WhatsApp Template Guard] Modelo salvo inválido/corrompido detectado${contextLabel ? ` (${contextLabel})` : ''} (len=${rawLen}, hasLink=${hasLink}) — aplicando fallback automático para o modelo padrão.`,
    );
  }
  return DEFAULT_WHATSAPP_TEMPLATE;
}

/**
 * Extracts the footer block from the end of the configured WhatsApp message template
 * (everything after the last line containing a deal placeholder such as {link}),
 * so Group/Channel Mirror footers stay automatically synchronized with "Modelo da Mensagem WhatsApp".
 */
export function extractFooterFromWhatsAppTemplate(
  template?: string | null,
  groupName?: string | null,
): string {
  const source = resolveSafeWhatsAppTemplate(template, 'extractFooter');
  const lines = source.split(/\r?\n/);

  let lastPlaceholderIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (WHATSAPP_TEMPLATE_PLACEHOLDER_RE.test(lines[i])) {
      lastPlaceholderIdx = i;
    }
  }

  let footerLines: string[];
  if (lastPlaceholderIdx >= 0) {
    footerLines = lines.slice(lastPlaceholderIdx + 1);
  } else {
    // Fallback if a custom template contains no placeholders at all: look for a visual divider line
    const dividerIdx = lines.findIndex((l) => /^[━─═\-_]{4,}\s*$/.test(l.trim()));
    if (dividerIdx >= 0) {
      footerLines = lines.slice(dividerIdx);
    } else {
      return '';
    }
  }

  const groupText = (groupName || 'Mega Achados 027').trim();
  const joined = footerLines
    .map((line) => line.replace(/\{grupo\}/gi, groupText))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return joined;
}

export const DEFAULT_MIRROR_FOOTER = extractFooterFromWhatsAppTemplate(DEFAULT_WHATSAPP_TEMPLATE);

function parseBrlCurrencyAmount(raw: string): number | null {
  const cleaned = String(raw || '').replace(/[^\d.,]/g, '').trim();
  if (!cleaned) return null;
  let normalized = cleaned;
  if (cleaned.includes(',') && cleaned.includes('.')) {
    normalized = cleaned.replace(/\./g, '').replace(',', '.');
  } else if (cleaned.includes(',')) {
    normalized = cleaned.replace(',', '.');
  }
  const num = Number(normalized);
  return Number.isFinite(num) && num > 0 ? num : null;
}

/**
 * Validates that an installment text (e.g. "10x sem juros de R$ 5,29" or "em até 3x de R$ 20,98 sem juros")
 * is mathematically coherent with the current product price within a few cents of rounding tolerance.
 * If incoherent (e.g. "10x sem juros de R$ 8,82" for a R$ 52,90 item), returns an empty string
 * so the message template automatically hides the {pagamento} line.
 */
export function sanitizeCoherentInstallments(
  rawInstallments: string | null | undefined,
  price: number,
): string {
  const cleaned = String(rawInstallments || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (!Number.isFinite(price) || price <= 0) return '';

  const matchWithAmount = cleaned.match(
    /(\d{1,2})\s*x(?:\s+sem\s+juros|\s+no\s+cart[ãa]o)?\s+(?:de\s+)?R\$\s*([0-9.]+,[0-9]{2}|[0-9]+(?:\.[0-9]{2})?)/i,
  );
  if (matchWithAmount) {
    const count = Number.parseInt(matchWithAmount[1], 10);
    const installmentVal = parseBrlCurrencyAmount(matchWithAmount[2]);
    if (!Number.isFinite(count) || count < 1 || count > 24 || installmentVal === null) {
      return '';
    }
    const total = count * installmentVal;
    // Allow only a few cents of rounding drift (e.g. R$ 0.01-0.02 per installment, min R$ 0.15)
    const maxTolerance = Math.max(0.15, count * 0.02);
    if (Math.abs(total - price) > maxTolerance) {
      return '';
    }
    return cleaned;
  }

  // Reject installment strings with a currency value that failed the structured regex above
  if (/\d+\s*x/i.test(cleaned) && /R\$/i.test(cleaned)) {
    return '';
  }

  // Allow non-installment payment labels (e.g. "À vista no Pix ou Cartão") or bare labels without misleading math
  if (/\d+\s*x/i.test(cleaned) && price < 20) {
    return '';
  }

  return cleaned;
}

/**
 * Safely computes a mathematically coherent installment string from a store's installmentsInfo label
 * (e.g. "10x sem juros", "6x sem juros", "12x sem juros") by using the EXACT installment count
 * declared in the label instead of a hardcoded divisor.
 */
export function buildSafeStoreInstallments(
  storeInstallmentsInfo: string | null | undefined,
  price: number,
): string {
  if (!Number.isFinite(price) || price < 20) return '';
  const info = String(storeInstallmentsInfo || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!info) return '';

  const countMatch = info.match(/(\d{1,2})\s*x/i);
  if (!countMatch) {
    return sanitizeCoherentInstallments(info, price);
  }

  const count = Number.parseInt(countMatch[1], 10);
  if (!Number.isFinite(count) || count < 2 || count > 24) {
    return '';
  }

  const perInstallment = Math.round((price / count) * 100) / 100;
  if (perInstallment < 5) {
    return '';
  }

  const candidate = `${info} de R$ ${perInstallment.toFixed(2).replace('.', ',')}`;
  return sanitizeCoherentInstallments(candidate, price);
}

/**
 * Formats a WhatsApp promotional alert message using the user's template and affiliate URL.
 * Supports optional fields ({pagamento}, {cupom}, {preco_anterior}) with clean conditional line removal.
 */
export function formatWhatsAppPromoMessage(params: {
  template?: string;
  productName: string;
  storeName: string;
  oldPrice?: number | null;
  newPrice: number;
  discountPercent?: number | null;
  affiliateUrl: string;
  payment?: string | null;
  coupon?: string | null;
  groupName?: string | null;
}): string {
  const fmtBRL = (val: number) =>
    val.toLocaleString('pt-BR', {style: 'currency', currency: 'BRL'});

  const rawTemplate = resolveSafeWhatsAppTemplate(
    params.template,
    'formatWhatsAppPromoMessage',
  );

  const oldPriceNum = typeof params.oldPrice === 'number' ? params.oldPrice : 0;
  const newPriceNum = Number.isFinite(params.newPrice) ? params.newPrice : 0;
  const hasPreviousPrice = Number.isFinite(oldPriceNum) && oldPriceNum > 0 && oldPriceNum > newPriceNum;
  const computedDiscount =
    hasPreviousPrice
      ? typeof params.discountPercent === 'number' && params.discountPercent > 0
        ? Math.round(params.discountPercent)
        : Math.max(1, Math.round(((oldPriceNum - newPriceNum) / oldPriceNum) * 100))
      : 0;

  const paymentText = sanitizeCoherentInstallments(params.payment, newPriceNum);
  const couponText = (params.coupon || '').trim();
  const groupText = (params.groupName || 'Mega Achados 027').trim();
  const formattedPrice = fmtBRL(newPriceNum);
  const formattedOldPrice = hasPreviousPrice ? fmtBRL(oldPriceNum) : '';
  const formattedDiscount = computedDiscount > 0 ? `${computedDiscount}%` : '';

  const processedLines: string[] = [];
  for (const originalLine of rawTemplate.split(/\r?\n/)) {
    let line = originalLine;

    // Rule 1: Only show payment line if coherent payment/installments info exists
    if (line.includes('{pagamento}') && !paymentText) {
      continue;
    }

    // Rule 2: Only show coupon line if a valid coupon exists
    if (line.includes('{cupom}') && !couponText) {
      continue;
    }

    // Rule 3: If there is no previous price, collapse "De ~{preco_anterior}~ por *{preco}* ({desconto} OFF)" into "*{preco}*"
    if (line.includes('{preco_anterior}') && !hasPreviousPrice) {
      line = line
        .replace(
          /De\s*~?\{preco_anterior\}~?\s*por\s*\*?\{preco\}\*?(?:\s*\(\s*\{desconto\}[^)]*\))?/gi,
          `*{preco}*`,
        )
        .replace(/~?\{preco_anterior\}~?/g, '')
        .replace(/\(\s*\{desconto\}[^)]*\)/gi, '')
        .replace(/\s{2,}/g, ' ')
        .trimEnd();
    }

    line = line
      .replace(/\{produto\}/g, params.productName)
      .replace(/\{loja\}/g, params.storeName)
      .replace(/\{preco_anterior\}/g, formattedOldPrice)
      .replace(/\{preco\}/g, formattedPrice)
      .replace(/\{desconto\}/g, formattedDiscount)
      .replace(/\{pagamento\}/g, paymentText)
      .replace(/\{cupom\}/g, couponText)
      .replace(/\{link\}/g, params.affiliateUrl)
      .replace(/\{grupo\}/g, groupText);

    processedLines.push(line);
  }

  return processedLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Builds a clean wa.me deep link for sending or sharing a promotional alert in WhatsApp.
 */
export function buildWhatsAppDeepLink(phone: string, message: string): string {
  const digits = phone.replace(/\D/g, '');
  const encodedText = encodeURIComponent(message);
  if (digits.length >= 10) {
    return `https://wa.me/${digits}?text=${encodedText}`;
  }
  return `https://wa.me/?text=${encodedText}`;
}
