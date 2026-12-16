import { getMlSessionCookieForMlHost } from './mlLinkBuilder.ts';
import {
  isCaptchaOrSecurityWallUrl,
  recoverCleanUrlFromCaptchaWall,
} from './mirrorUrlUtils.ts';

export type MlPriceExtractionLayer =
  | 'layer1_preloaded_state'
  | 'layer2_jsonld_meta'
  | 'layer3_html_selectors'
  | 'layer4_ml_api'
  | 'none';

export interface MlExtractedProductData {
  cleanProductUrl: string;
  catalogProductId: string | null;
  itemId: string | null;
  title: string | null;
  imageUrl: string | null;
  price: number | null;
  originalPrice: number | null;
  installments: string | null;
  couponCode: string | null;
  couponLabel: string | null;
  priceLayer: MlPriceExtractionLayer;
  originalPriceLayer: MlPriceExtractionLayer;
  installmentsLayer: MlPriceExtractionLayer;
  layerDiagnostics: string[];
}

export interface MlUrlIdentifiers {
  cleanUrl: string;
  catalogProductId: string | null;
  itemId: string | null;
  isCatalogPage: boolean;
  isShortlink: boolean;
}

const ML_MAX_HTML_BYTES = 3_200_000;

const ML_BOT_WALL_HTML_RE =
  /<title[^>]*>\s*(?:seguran[çc]a|verifica[çc][ãa]o|account\s+verification|access\s+denied|just\s+a\s+moment|robot\s+check|captcha)\b/i;

export function isMercadoLivreUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const host = new URL(rawUrl.trim()).hostname.toLowerCase().replace(/^www\./, '');
    return (
      host === 'meli.la' ||
      host === 'mercadolivre.com' ||
      host.includes('mercadolivre.') ||
      host.includes('mercadolibre.')
    );
  } catch {
    return /mercadolivre\.|mercadolibre\.|meli\.la/i.test(rawUrl);
  }
}

export function isMercadoLivreShortlinkUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'meli.la') return true;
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

/**
 * Extracts Mercado Livre catalog ID (/p/MLB...) and/or item ID (/MLB-... or ?wid=MLB...)
 * and builds a clean, tracking-free product URL for direct scraping (never meli.la).
 */
export function extractMercadoLivreUrlInfo(rawUrl: string): MlUrlIdentifiers {
  const recovered = recoverCleanUrlFromCaptchaWall(rawUrl.trim());
  let cleanUrl = recovered;
  let catalogProductId: string | null = null;
  let itemId: string | null = null;
  let isCatalogPage = false;
  let isShortlink = isMercadoLivreShortlinkUrl(recovered);

  try {
    const parsed = new URL(recovered);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');

    if (host === 'meli.la' || parsed.pathname.toLowerCase().startsWith('/sec/')) {
      isShortlink = true;
    }

    // 1. Check /p/MLB... catalog product ID
    const catalogMatch = parsed.pathname.match(/\/p\/(MLB\d{6,14})/i);
    if (catalogMatch?.[1]) {
      catalogProductId = catalogMatch[1].toUpperCase();
      isCatalogPage = true;
    }

    // 2. Check ?wid=MLB... or ?item_id=MLB... or #wid=MLB... (winner listing ID on catalog URLs)
    const widParam =
      parsed.searchParams.get('wid') ||
      parsed.searchParams.get('item_id') ||
      parsed.searchParams.get('itemId') ||
      parsed.hash.match(/wid=(MLB-?\d{6,14})/i)?.[1] ||
      '';
    if (widParam) {
      const normalizedWid = widParam.toUpperCase().replace(/-/g, '');
      if (/^MLB\d{6,14}$/.test(normalizedWid)) {
        itemId = normalizedWid;
      }
    }

    // 3. Check /MLB-1234567890... direct listing ID in pathname
    if (!itemId) {
      const listingMatch = parsed.pathname.match(/\/(MLB-?\d{6,14})(?:[-/?#]|$)/i);
      if (listingMatch?.[1]) {
        const normalizedListing = listingMatch[1].toUpperCase().replace(/-/g, '');
        if (!catalogProductId || normalizedListing !== catalogProductId) {
          itemId = normalizedListing;
        }
      }
    }

    // 4. Build clean product URL without tracking/affiliate query params or hash
    if (!isShortlink && (host.includes('mercadolivre.') || host.includes('mercadolibre.'))) {
      const cleanObj = new URL(parsed.origin + parsed.pathname);
      // Preserve only `pdp_filters=item_id:...`? No — strip ALL tracking & filter noise for clean SSR HTML
      // Exception: if there's an explicit `wid` on a catalog page, keep the base clean path without query params
      // so ML returns the clean canonical catalog SSR page without redirect loops.
      cleanUrl = cleanObj.toString().replace(/\/+$/, '');
      if (catalogProductId && !cleanUrl.includes(`/p/${catalogProductId}`)) {
        cleanUrl = `https://www.mercadolivre.com.br/p/${catalogProductId}`;
      }
    }
  } catch {
    // Keep recovered string
  }

  return {
    cleanUrl,
    catalogProductId,
    itemId,
    isCatalogPage,
    isShortlink,
  };
}

export function formatBrlInputValue(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '';
  return (Math.round(value * 100) / 100).toFixed(2).replace('.', ',');
}

function parseMlPriceNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0.5 && raw < 500_000) {
    return Math.round(raw * 100) / 100;
  }
  if (typeof raw === 'string') {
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
    } else if (cleaned.includes('.')) {
      const parts = cleaned.split('.');
      const last = parts[parts.length - 1] || '';
      // Brazilian thousands separator without cents: e.g. "1.888" -> 1888
      if (parts.length >= 2 && last.length === 3 && parts.slice(1).every((p) => p.length === 3)) {
        normalized = cleaned.replace(/\./g, '');
      }
    }
    const n = Number(normalized);
    if (Number.isFinite(n) && n > 0.5 && n < 500_000) {
      return Math.round(n * 100) / 100;
    }
  }
  return null;
}

function decodeBasicEntities(input: string): string {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n >= 32 && n <= 65535 ? String.fromCharCode(n) : ' ';
    });
}

function stripTagsToReadableText(fragment: string): string {
  // Remove hidden screen-reader duplicates inside andes-money-amount so values aren't doubled
  const withoutHidden = fragment
    .replace(/<span[^>]*class=["'][^"']*andes-visually-hidden[^"']*["'][^>]*>[\s\S]*?<\/span>/gi, ' ')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ');

  // Collapse fraction + comma + cents spans cleanly before stripping remaining tags
  const normalizedMoney = withoutHidden.replace(
    /<span[^>]*class=["'][^"']*andes-money-amount__fraction[^"']*["'][^>]*>([\d.]+)<\/span>(?:\s*<span[^>]*class=["'][^"']*andes-money-amount__comma[^"']*["'][^>]*>\s*,\s*<\/span>)?(?:\s*<span[^>]*class=["'][^"']*andes-money-amount__cents[^"']*["'][^>]*>(\d{2})<\/span>)?/gi,
    (_m, frac: string, cents?: string) => (cents ? `${frac},${cents}` : frac),
  );

  return decodeBasicEntities(normalizedMoney.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .replace(/R\$\s+/g, 'R$ ')
    .replace(/(\d)\s*,\s*(\d{2})\b/g, '$1,$2')
    .trim();
}

export function formatInstallmentsText(
  quantity: number,
  amount: number | null,
  interestFree: boolean,
): string | null {
  if (!Number.isFinite(quantity) || quantity < 1 || quantity > 36) return null;
  if (quantity === 1 && (!amount || amount <= 0)) return 'À vista no Pix ou Cartão';
  if (amount && Number.isFinite(amount) && amount > 0) {
    const formattedAmt = formatBrlInputValue(amount);
    return interestFree
      ? `${quantity}x de R$ ${formattedAmt} sem juros`
      : `${quantity}x de R$ ${formattedAmt}`;
  }
  return interestFree ? `em até ${quantity}x sem juros` : `em até ${quantity}x`;
}

function parseInstallmentsFromText(rawText: string, refPrice: number | null): string | null {
  const cleaned = rawText
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;

  const patterns = [
    /(?:em\s+(?:at[ée]\s+)?)?(\d{1,2})\s*x\s*(?:de\s+)?R\$\s*([0-9.]+(?:,[0-9]{2})?)\s*(sem\s+juros)?/i,
    /(?:em\s+(?:at[ée]\s+)?)?(\d{1,2})\s*x\s*(sem\s+juros)\s*(?:de\s+)?R\$\s*([0-9.]+(?:,[0-9]{2})?)/i,
  ];

  for (let idx = 0; idx < patterns.length; idx++) {
    const m = cleaned.match(patterns[idx]);
    if (!m) continue;
    const qty = Number.parseInt(m[1], 10);
    const amountStr = idx === 0 ? m[2] : m[3];
    const hasSemJuros =
      Boolean(idx === 0 ? m[3] : m[2]) || /sem\s+juros/i.test(cleaned);
    const amount = parseMlPriceNumber(amountStr);
    if (!qty || qty < 1 || qty > 36 || !amount) continue;

    if (refPrice && refPrice > 0) {
      const total = qty * amount;
      // Guard against picking an unrelated accessory/shipping installment from the page:
      // - sem juros: total is normally ≈ price or up to ~20% higher (when Pix discount is active)
      // - with interest: total can be between 0.95x and 1.85x the cash price
      const maxFactor = hasSemJuros ? 1.25 : 1.85;
      if (total < refPrice * 0.85 || total > refPrice * maxFactor) {
        continue;
      }
    }

    return formatInstallmentsText(qty, amount, hasSemJuros);
  }

  const countOnly = cleaned.match(/(?:em\s+at[ée]\s+)?(\d{1,2})\s*x\s*(sem\s+juros)/i);
  if (countOnly?.[1]) {
    const qty = Number.parseInt(countOnly[1], 10);
    if (qty >= 2 && qty <= 24) {
      const perInst = refPrice && refPrice > 0 ? Math.round((refPrice / qty) * 100) / 100 : null;
      return formatInstallmentsText(qty, perInst, true);
    }
  }

  return null;
}

function extractBalancedJsonObjectAt(source: string, startIndex: number): string | null {
  const openIdx = source.indexOf('{', startIndex);
  if (openIdx === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openIdx; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return source.slice(openIdx, i + 1);
      }
    }
  }
  return null;
}

function extractPreloadedStateObjects(html: string): Array<Record<string, unknown>> {
  const results: Array<Record<string, unknown>> = [];

  // 1. Modern ML SSR <script id="__PRELOADED_STATE__" type="application/json">{...}</script>
  const scriptTagRe =
    /<script[^>]+id=["'](?:__PRELOADED_STATE__|__NORDIC_PRELOADED_STATE__|__INITIAL_STATE__)["'][^>]*>([\s\S]*?)<\/script>/gi;
  let scriptMatch: RegExpExecArray | null;
  while ((scriptMatch = scriptTagRe.exec(html)) !== null) {
    const raw = (scriptMatch[1] || '').trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        results.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Ignore malformed JSON script block
    }
  }

  // 2. Classic window.__PRELOADED_STATE__ = {...} or JSON.parse("...")
  const windowAssignRe = /window\.__PRELOADED_STATE__\s*=\s*/gi;
  let assignMatch: RegExpExecArray | null;
  while ((assignMatch = windowAssignRe.exec(html)) !== null) {
    const afterIdx = assignMatch.index + assignMatch[0].length;
    const ahead = html.slice(afterIdx, afterIdx + 40).trimStart();
    if (ahead.startsWith('JSON.parse(')) {
      const quoteStart = html.indexOf('(', afterIdx) + 1;
      const quoteChar = html[quoteStart];
      if (quoteChar === '"' || quoteChar === "'") {
        let i = quoteStart + 1;
        let escaped = false;
        while (i < html.length) {
          const ch = html[i];
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === quoteChar) {
            break;
          }
          i++;
        }
        const literal = html.slice(quoteStart, i + 1);
        try {
          const unescaped =
            quoteChar === '"'
              ? JSON.parse(literal)
              : JSON.parse(`"${literal.slice(1, -1).replace(/"/g, '\\"')}"`);
          const parsed = JSON.parse(String(unescaped));
          if (parsed && typeof parsed === 'object') {
            results.push(parsed as Record<string, unknown>);
          }
        } catch {
          // Ignore parse failure
        }
      }
    } else if (ahead.startsWith('{')) {
      const rawObj = extractBalancedJsonObjectAt(html, afterIdx);
      if (rawObj) {
        try {
          const parsed = JSON.parse(rawObj);
          if (parsed && typeof parsed === 'object') {
            results.push(parsed as Record<string, unknown>);
          }
        } catch {
          // Ignore parse failure
        }
      }
    }
  }

  return results;
}

function formatSubtitleNodeText(subtitle: Record<string, unknown>): string {
  let text = typeof subtitle.text === 'string' ? subtitle.text : '';
  const values =
    subtitle.values && typeof subtitle.values === 'object'
      ? (subtitle.values as Record<string, unknown>)
      : null;
  if (text && values) {
    for (const [placeholderKey, valRaw] of Object.entries(values)) {
      if (!valRaw || typeof valRaw !== 'object') {
        text = text.replace(new RegExp(`\\{${placeholderKey}\\}`, 'g'), String(valRaw ?? ''));
        continue;
      }
      const valObj = valRaw as Record<string, unknown>;
      if (typeof valObj.value === 'number') {
        const formatted =
          valObj.currency_symbol || valObj.currency_id === 'BRL' || /price|amount/i.test(placeholderKey)
            ? `R$ ${formatBrlInputValue(valObj.value)}`
            : String(valObj.value);
        text = text.replace(new RegExp(`\\{${placeholderKey}\\}`, 'g'), formatted);
      } else if (typeof valObj.text === 'string') {
        text = text.replace(new RegExp(`\\{${placeholderKey}\\}`, 'g'), valObj.text);
      }
    }
  }
  return text.trim();
}

function extractInstallmentsFromPreloadedNode(
  node: Record<string, unknown>,
  refPrice: number | null,
): string | null {
  // Direct installments object: { quantity, amount, rate }
  const directInst = node.installments;
  if (directInst && typeof directInst === 'object' && !Array.isArray(directInst)) {
    const instObj = directInst as Record<string, unknown>;
    const qty = Number(instObj.quantity ?? instObj.installments ?? instObj.count);
    const amt = parseMlPriceNumber(instObj.amount ?? instObj.value ?? instObj.installment_amount);
    const rate = instObj.rate !== undefined ? Number(instObj.rate) : null;
    const textHint = typeof instObj.text === 'string' ? instObj.text : '';
    const interestFree =
      instObj.no_interest === true ||
      instObj.without_interest === true ||
      (rate !== null && Number.isFinite(rate) && rate === 0) ||
      /sem\s+juros/i.test(textHint);
    if (Number.isFinite(qty) && qty >= 2 && qty <= 36 && amt) {
      return formatInstallmentsText(qty, amt, interestFree);
    }
    if (textHint) {
      const fromHint = parseInstallmentsFromText(textHint, refPrice);
      if (fromHint) return fromHint;
    }
  }

  // ML Nordic subtitles array inside price component: components.price.subtitles[]
  const subtitles = node.subtitles;
  if (Array.isArray(subtitles)) {
    for (const sub of subtitles) {
      if (!sub || typeof sub !== 'object') continue;
      const subText = formatSubtitleNodeText(sub as Record<string, unknown>);
      const parsed = parseInstallmentsFromText(subText, refPrice);
      if (parsed) return parsed;
    }
  }

  // Single subtitle object
  if (node.subtitle && typeof node.subtitle === 'object') {
    const subText = formatSubtitleNodeText(node.subtitle as Record<string, unknown>);
    const parsed = parseInstallmentsFromText(subText, refPrice);
    if (parsed) return parsed;
  }

  return null;
}

/**
 * Layer 1: Extract price, original_price, installments, title, image, and coupon
 * from window.__PRELOADED_STATE__ / embedded JSON state inside ML HTML.
 */
export function extractMlLayer1PreloadedState(html: string): {
  price: number | null;
  originalPrice: number | null;
  installments: string | null;
  title: string | null;
  imageUrl: string | null;
  couponCode: string | null;
  couponLabel: string | null;
  itemId: string | null;
  foundState: boolean;
} {
  let price: number | null = null;
  let originalPrice: number | null = null;
  let installments: string | null = null;
  let title: string | null = null;
  let imageUrl: string | null = null;
  let couponCode: string | null = null;
  let couponLabel: string | null = null;
  let itemId: string | null = null;

  const states = extractPreloadedStateObjects(html);
  const foundState = states.length > 0;

  const inspectPriceComponent = (comp: Record<string, unknown>) => {
    const innerPrice =
      comp.price && typeof comp.price === 'object'
        ? (comp.price as Record<string, unknown>)
        : comp;

    const candPrice =
      parseMlPriceNumber(innerPrice.value) ??
      parseMlPriceNumber(innerPrice.amount) ??
      parseMlPriceNumber(comp.price) ??
      parseMlPriceNumber(comp.value);
    if (price === null && candPrice !== null) {
      price = candPrice;
    }

    const candOrig =
      parseMlPriceNumber(innerPrice.original_value) ??
      parseMlPriceNumber(innerPrice.original_price) ??
      parseMlPriceNumber(innerPrice.originalPrice) ??
      parseMlPriceNumber(innerPrice.previous_price) ??
      parseMlPriceNumber(innerPrice.crossed_out_price) ??
      parseMlPriceNumber(comp.original_value) ??
      parseMlPriceNumber(comp.original_price) ??
      parseMlPriceNumber(comp.originalPrice) ??
      parseMlPriceNumber(comp.previous_price);
    if (originalPrice === null && candOrig !== null && (!price || candOrig > price * 1.01)) {
      originalPrice = candOrig;
    }

    if (!installments) {
      installments =
        extractInstallmentsFromPreloadedNode(comp, price ?? candPrice) ||
        extractInstallmentsFromPreloadedNode(innerPrice, price ?? candPrice);
    }
  };

  for (const state of states) {
    const pageState = (state.pageState || state) as Record<string, unknown>;
    const initialState = (pageState.initialState || pageState) as Record<string, unknown>;
    const components = (initialState.components || {}) as Record<string, unknown>;

    // 1a. Primary ML Nordic price component (`components.price`)
    if (components.price && typeof components.price === 'object') {
      inspectPriceComponent(components.price as Record<string, unknown>);
    }

    // 1b. Sometimes components is an array or nested under `short_description` / `fixed` / `buybox`
    if (Array.isArray(components)) {
      for (const comp of components) {
        if (!comp || typeof comp !== 'object') continue;
        const cObj = comp as Record<string, unknown>;
        if (cObj.id === 'price' || cObj.type === 'price') {
          inspectPriceComponent(cObj);
        }
      }
    }

    // 1c. Header title & gallery image
    const header = components.header as Record<string, unknown> | undefined;
    if (!title && typeof header?.title === 'string' && header.title.trim().length >= 4) {
      title = header.title.trim();
    }
    if (!title && typeof initialState.title === 'string' && initialState.title.trim().length >= 4) {
      title = initialState.title.trim();
    }
    const gallery = components.gallery as Record<string, unknown> | undefined;
    const pictures = Array.isArray(gallery?.pictures) ? gallery.pictures : [];
    if (!imageUrl && pictures.length > 0) {
      const firstPic = pictures[0] as Record<string, unknown> | undefined;
      const picId = typeof firstPic?.id === 'string' ? firstPic.id : '';
      const picUrl =
        typeof firstPic?.url === 'string'
          ? firstPic.url
          : picId
            ? `https://http2.mlstatic.com/D_NQ_NP_${picId}-O.webp`
            : '';
      if (/^https?:\/\//i.test(picUrl)) {
        imageUrl = picUrl;
      }
    }

    // 1d. Winner / buy_box_winner / item ID inside initialState
    const buyBox = (initialState.buy_box_winner || pageState.buy_box_winner) as
      | Record<string, unknown>
      | undefined;
    if (buyBox && typeof buyBox === 'object') {
      inspectPriceComponent(buyBox);
      if (!itemId && typeof buyBox.item_id === 'string' && /^MLB\d+/i.test(buyBox.item_id)) {
        itemId = buyBox.item_id.toUpperCase();
      }
    }
    if (!itemId && typeof initialState.id === 'string' && /^MLB\d+/i.test(initialState.id)) {
      itemId = initialState.id.toUpperCase();
    }

    // 1e. Melidata tracking payload (`components.track.melidata_event.event_data` or `initialState.track`)
    const track = (components.track || initialState.track) as Record<string, unknown> | undefined;
    const melidata = (track?.melidata_event || track?.melidata) as Record<string, unknown> | undefined;
    const eventData = (melidata?.event_data || {}) as Record<string, unknown>;
    if (eventData && typeof eventData === 'object') {
      if (price === null) {
        price =
          parseMlPriceNumber(eventData.price) ??
          parseMlPriceNumber(eventData.item_price) ??
          parseMlPriceNumber(eventData.sale_price);
      }
      if (originalPrice === null) {
        const candOrig =
          parseMlPriceNumber(eventData.original_price) ??
          parseMlPriceNumber(eventData.base_price);
        if (candOrig && (!price || candOrig > price * 1.01)) {
          originalPrice = candOrig;
        }
      }
      if (!installments) {
        installments = extractInstallmentsFromPreloadedNode(eventData, price);
      }
      if (!itemId && typeof eventData.item_id === 'string' && /^MLB\d+/i.test(eventData.item_id)) {
        itemId = eventData.item_id.toUpperCase();
      }
    }

    // 1f. Coupon component inside preloaded state
    const couponComp = (components.coupons || components.coupon || components.coupon_summary) as
      | Record<string, unknown>
      | undefined;
    if (!couponCode && couponComp && typeof couponComp === 'object') {
      const couponText = JSON.stringify(couponComp);
      const badgeMatch = couponText.match(
        /(?:Aplicar\s+cupom\s+de|Cupom\s+de|OFF\s+com\s+cupom)\s*(R\$\s*[0-9.]+(?:,[0-9]{2})?|\d+%)/i,
      );
      if (badgeMatch?.[1]) {
        const cleanVal = badgeMatch[1].replace(/\s+/g, ' ').trim();
        couponCode = `ATIVAR NA PÁGINA (${cleanVal} OFF)`;
        couponLabel = `Cupom de ${cleanVal} disponível na página do Mercado Livre`;
      }
    }

    // 1g. Targeted DFS if price, originalPrice or installments still missing inside preloaded state
    if (price === null || originalPrice === null || !installments) {
      const queue: Array<{ node: unknown; depth: number }> = [{ node: initialState, depth: 0 }];
      let visited = 0;
      while (queue.length > 0 && visited < 2500) {
        const current = queue.shift()!;
        visited++;
        if (!current.node || typeof current.node !== 'object' || current.depth > 12) continue;
        if (Array.isArray(current.node)) {
          for (const el of current.node.slice(0, 60)) {
            queue.push({ node: el, depth: current.depth + 1 });
          }
          continue;
        }
        const obj = current.node as Record<string, unknown>;
        if (
          obj.type === 'price' ||
          obj.type === 'price_summary' ||
          obj.id === 'price' ||
          obj.id === 'pricing_price' ||
          obj.id === 'price_summary' ||
          obj.id === 'pdp_price'
        ) {
          inspectPriceComponent(obj);
        }
        if (
          !installments &&
          (obj.id === 'payment_methods' ||
            obj.type === 'installments' ||
            obj.id === 'pricing_price_subtitle' ||
            obj.subtitles)
        ) {
          const foundInst = extractInstallmentsFromPreloadedNode(obj, price);
          if (foundInst) installments = foundInst;
        }
        for (const [k, v] of Object.entries(obj)) {
          if (
            k === 'recommendations' ||
            k === 'reviews' ||
            k === 'questions' ||
            k === 'carousel' ||
            k === 'similar_products' ||
            k === 'other_sellers' ||
            k === 'related_searches' ||
            k === 'footer'
          ) {
            continue;
          }
          if (v && typeof v === 'object') {
            queue.push({ node: v, depth: current.depth + 1 });
          }
        }
      }
    }
  }

  // 1h. Embedded JSON regex safety net inside HTML scripts (if preloaded JSON failed strict parse)
  if (price === null) {
    const embeddedPriceMatch =
      html.match(/"price"\s*:\s*\{\s*"type"\s*:\s*"price"[\s\S]{0,450}?"value"\s*:\s*([0-9]+(?:\.[0-9]{1,2})?)/i) ||
      html.match(/"id"\s*:\s*"price"[\s\S]{0,300}?"value"\s*:\s*([0-9]+(?:\.[0-9]{1,2})?)/i) ||
      html.match(/"price"\s*:\s*([0-9]{1,6}(?:\.[0-9]{1,2})?)\s*,\s*"(?:currency_id|original_price)"/i) ||
      html.match(/"price"\s*:\s*\{\s*"amount"\s*:\s*([0-9]{1,6}(?:\.[0-9]{1,2})?)/i);
    if (embeddedPriceMatch?.[1]) {
      price = parseMlPriceNumber(embeddedPriceMatch[1]);
    }
  }

  if (originalPrice === null) {
    const embeddedOrigMatch =
      html.match(/"original_value"\s*:\s*([0-9]{1,6}(?:\.[0-9]{1,2})?)/i) ||
      html.match(/"original_price"\s*:\s*([0-9]{1,6}(?:\.[0-9]{1,2})?)/i) ||
      html.match(/"originalPrice"\s*:\s*([0-9]{1,6}(?:\.[0-9]{1,2})?)/i);
    const candOrig = parseMlPriceNumber(embeddedOrigMatch?.[1]);
    if (candOrig && (!price || candOrig > price * 1.01)) {
      originalPrice = candOrig;
    }
  }

  if (!installments) {
    const embeddedInstMatch = html.match(
      /"installments"\s*:\s*\{\s*[^}]*"quantity"\s*:\s*(\d{1,2})[^}]*"amount"\s*:\s*([0-9]+(?:\.[0-9]{1,2})?)(?:[^}]*"rate"\s*:\s*([0-9.]+))?/i,
    );
    if (embeddedInstMatch?.[1] && embeddedInstMatch?.[2]) {
      const qty = Number.parseInt(embeddedInstMatch[1], 10);
      const amt = parseMlPriceNumber(embeddedInstMatch[2]);
      const rate = embeddedInstMatch[3] !== undefined ? Number(embeddedInstMatch[3]) : null;
      if (qty >= 2 && amt) {
        installments = formatInstallmentsText(qty, amt, rate === 0);
      }
    }
  }

  return {
    price,
    originalPrice,
    installments,
    title,
    imageUrl,
    couponCode,
    couponLabel,
    itemId,
    foundState,
  };
}

function extractMetaTagAnyOrder(html: string, attrName: string, attrValue: string): string {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re1 = new RegExp(
    `<meta[^>]+${attrName}=["']${escaped}["'][^>]+content=["']([^"']+)["']`,
    'i',
  );
  const m1 = html.match(re1);
  if (m1?.[1]) return decodeBasicEntities(m1[1]).trim();

  const re2 = new RegExp(
    `<meta[^>]+content=["']([^"']+)["'][^>]+${attrName}=["']${escaped}["']`,
    'i',
  );
  const m2 = html.match(re2);
  if (m2?.[1]) return decodeBasicEntities(m2[1]).trim();
  return '';
}

/**
 * Layer 2: Extract price & original price from JSON-LD (<script type="application/ld+json">)
 * and Meta Tags (meta[itemprop="price"], og:price:amount, product:price:amount).
 */
export function extractMlLayer2JsonLdAndMeta(html: string): {
  price: number | null;
  originalPrice: number | null;
  title: string | null;
  imageUrl: string | null;
} {
  let price: number | null = null;
  let originalPrice: number | null = null;
  let title: string | null = null;
  let imageUrl: string | null = null;

  const scriptRegex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;

  const inspectOffer = (offRaw: unknown) => {
    if (!offRaw || typeof offRaw !== 'object') return;
    if (Array.isArray(offRaw)) {
      for (const item of offRaw) inspectOffer(item);
      return;
    }
    const offObj = offRaw as Record<string, unknown>;
    const priceSpec =
      offObj.priceSpecification && typeof offObj.priceSpecification === 'object'
        ? (offObj.priceSpecification as Record<string, unknown>)
        : null;
    const candPrice =
      parseMlPriceNumber(offObj.price) ??
      parseMlPriceNumber(offObj.lowPrice) ??
      parseMlPriceNumber(priceSpec?.price) ??
      parseMlPriceNumber(priceSpec?.minPrice);
    if (price === null && candPrice !== null) {
      price = candPrice;
    }
    const candHigh =
      parseMlPriceNumber(offObj.highPrice) ??
      parseMlPriceNumber(offObj.listPrice) ??
      parseMlPriceNumber(priceSpec?.maxPrice);
    if (originalPrice === null && candHigh !== null && (!price || candHigh > price * 1.01)) {
      originalPrice = candHigh;
    }
    if (offObj.offers) {
      inspectOffer(offObj.offers);
    }
  };

  const inspectNode = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const el of node) inspectNode(el);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj['@graph'])) inspectNode(obj['@graph']);
    const rawType = obj['@type'];
    const types = Array.isArray(rawType) ? rawType.map(String) : [String(rawType || '')];
    if (types.some((t) => /product|offer/i.test(t))) {
      if (!title && typeof obj.name === 'string' && obj.name.trim().length >= 4) {
        title = decodeBasicEntities(obj.name).trim();
      }
      if (!imageUrl) {
        const img = obj.image;
        if (typeof img === 'string' && /^https?:\/\//i.test(img)) imageUrl = img.trim();
        else if (Array.isArray(img) && typeof img[0] === 'string' && /^https?:\/\//i.test(img[0])) {
          imageUrl = img[0].trim();
        }
      }
      if (obj.offers) inspectOffer(obj.offers);
      else inspectOffer(obj);
    }
  };

  while ((match = scriptRegex.exec(html)) !== null) {
    const raw = (match[1] || '').trim();
    if (!raw) continue;
    try {
      inspectNode(JSON.parse(raw));
    } catch {
      // Ignore invalid JSON-LD script
    }
  }

  // Meta tags fallback (supports both attribute orders)
  if (price === null) {
    const metaPriceCandidates = [
      extractMetaTagAnyOrder(html, 'itemprop', 'price'),
      extractMetaTagAnyOrder(html, 'property', 'og:price:amount'),
      extractMetaTagAnyOrder(html, 'property', 'product:price:amount'),
      extractMetaTagAnyOrder(html, 'name', 'twitter:data1'),
    ];
    for (const rawMeta of metaPriceCandidates) {
      const parsed = parseMlPriceNumber(rawMeta);
      if (parsed !== null) {
        price = parsed;
        break;
      }
    }
  }

  if (originalPrice === null) {
    const metaOrigCandidates = [
      extractMetaTagAnyOrder(html, 'itemprop', 'highPrice'),
      extractMetaTagAnyOrder(html, 'property', 'product:original_price:amount'),
    ];
    for (const rawOrig of metaOrigCandidates) {
      const parsed = parseMlPriceNumber(rawOrig);
      if (parsed !== null && (!price || parsed > price * 1.01)) {
        originalPrice = parsed;
        break;
      }
    }
  }

  return { price, originalPrice, title, imageUrl };
}

function parseMoneyAmountFromHtmlBlock(block: string): number | null {
  // Prefer fraction + cents spans
  const fracCentsMatch = block.match(
    /andes-money-amount__fraction[^>]*>\s*([0-9.]+)\s*<\/span>(?:[\s\S]{0,280}?andes-money-amount__cents[^>]*>\s*([0-9]{2})\s*<\/span>)?/i,
  );
  if (fracCentsMatch?.[1]) {
    const frac = fracCentsMatch[1].replace(/\./g, '');
    const cents = fracCentsMatch[2] || '00';
    const parsed = parseMlPriceNumber(`${frac},${cents}`);
    if (parsed !== null) return parsed;
  }

  // Fallback to aria-label="1888 reais com 20 centavos" or "Antes: 2299 reais"
  const ariaMatch = block.match(
    /aria-label=["'][^"']*?(\d[\d.]*)\s*reais(?:\s+com\s+(\d{1,2})\s*centavos)?/i,
  );
  if (ariaMatch?.[1]) {
    const frac = ariaMatch[1].replace(/\./g, '');
    const cents = (ariaMatch[2] || '00').padStart(2, '0');
    const parsed = parseMlPriceNumber(`${frac},${cents}`);
    if (parsed !== null) return parsed;
  }

  // Fallback to itemprop="price" inside block
  const itemprop = extractMetaTagAnyOrder(block, 'itemprop', 'price');
  if (itemprop) {
    return parseMlPriceNumber(itemprop);
  }

  return null;
}

/**
 * Layer 3: Extract current price, original price, and installments using Mercado Livre CSS/HTML containers.
 */
export function extractMlLayer3HtmlSelectors(
  html: string,
  knownPrice: number | null = null,
): {
  price: number | null;
  originalPrice: number | null;
  installments: string | null;
  title: string | null;
} {
  let price: number | null = null;
  let originalPrice: number | null = null;
  let installments: string | null = null;
  let title: string | null = null;

  const h1Match = html.match(/<h1[^>]+class=["'][^"']*ui-pdp-title[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i);
  if (h1Match?.[1]) {
    const cleanedTitle = stripTagsToReadableText(h1Match[1]);
    if (cleanedTitle.length >= 4) title = cleanedTitle;
  }

  // 3a. Current price inside `.ui-pdp-price__second-line` (generous 2200-char slice)
  const secondLineIdx = html.search(/ui-pdp-price__second-line/i);
  if (secondLineIdx !== -1) {
    const slice = html.slice(secondLineIdx, secondLineIdx + 2400);
    price = parseMoneyAmountFromHtmlBlock(slice);
  }

  // Fallback to `.ui-pdp-price__main-container` excluding crossed-out original value
  if (price === null) {
    const mainPriceIdx = html.search(/ui-pdp-price__main-container/i);
    if (mainPriceIdx !== -1) {
      const slice = html
        .slice(mainPriceIdx, mainPriceIdx + 3000)
        .replace(/<s[^>]*ui-pdp-price__original-value[\s\S]*?<\/s>/gi, ' ')
        .replace(/<s[^>]*andes-money-amount--previous[\s\S]*?<\/s>/gi, ' ');
      price = parseMoneyAmountFromHtmlBlock(slice);
    }
  }

  const effectivePrice = knownPrice ?? price;

  // 3b. Original / previous price inside `.ui-pdp-price__original-value` or `.andes-money-amount--previous`
  const origMarkers = [/ui-pdp-price__original-value/i, /andes-money-amount--previous/i];
  for (const marker of origMarkers) {
    const idx = html.search(marker);
    if (idx === -1) continue;
    const slice = html.slice(Math.max(0, idx - 120), idx + 1200);
    const candOrig = parseMoneyAmountFromHtmlBlock(slice);
    if (candOrig !== null && (!effectivePrice || candOrig > effectivePrice * 1.01)) {
      originalPrice = candOrig;
      break;
    }
  }

  // 3c. Installments inside `.ui-pdp-payment--md`, `.ui-pdp-price__subtitles`, `#pricing_price_subtitle`
  const instMarkers = [
    /id=["']pricing_price_subtitle["']/gi,
    /class=["'][^"']*ui-pdp-price__subtitles[^"']*["']/gi,
    /class=["'][^"']*ui-pdp-payment--md[^"']*["']/gi,
    /class=["'][^"']*ui-pdp-price__second-line__text[^"']*["']/gi,
  ];
  for (const re of instMarkers) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
      const slice = html.slice(m.index, m.index + 1600);
      const readable = stripTagsToReadableText(slice);
      const parsedInst = parseInstallmentsFromText(readable, effectivePrice);
      if (parsedInst) {
        installments = parsedInst;
        break;
      }
    }
    if (installments) break;
  }

  return { price, originalPrice, installments, title };
}

/**
 * Layer 4: Official Mercado Livre API fallback (`/products/{MLB_ID}` and `/items/{MLB_ID}`).
 */
export async function extractMlLayer4ApiFallback(params: {
  catalogProductId: string | null;
  itemId: string | null;
  knownPrice: number | null;
}): Promise<{
  price: number | null;
  originalPrice: number | null;
  installments: string | null;
  title: string | null;
  imageUrl: string | null;
  diagnostics: string[];
}> {
  let price: number | null = null;
  let originalPrice: number | null = null;
  let installments: string | null = null;
  let title: string | null = null;
  let imageUrl: string | null = null;
  const diagnostics: string[] = [];

  const apiHeaders: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept-Language': 'pt-BR,pt;q=0.9',
  };
  const mlToken = (process.env.ML_ACCESS_TOKEN || process.env.MERCADOLIVRE_ACCESS_TOKEN || '').trim();
  if (mlToken) {
    apiHeaders.Authorization = `Bearer ${mlToken}`;
  }

  let resolvedItemId = params.itemId;

  // 4a. Catalog product endpoint: https://api.mercadolibre.com/products/{MLB_ID}
  if (params.catalogProductId) {
    const productEndpoint = `https://api.mercadolibre.com/products/${encodeURIComponent(params.catalogProductId)}`;
    try {
      const res = await fetch(productEndpoint, {
        headers: apiHeaders,
        signal: AbortSignal.timeout(6000),
      });
      if (res.ok) {
        const data = (await res.json()) as Record<string, unknown>;
        if (!title && typeof data.name === 'string' && data.name.trim().length >= 4) {
          title = data.name.trim();
        }
        const pics = Array.isArray(data.pictures) ? data.pictures : [];
        if (!imageUrl && pics.length > 0) {
          const p0 = pics[0] as Record<string, unknown>;
          const u = String(p0?.url || p0?.secure_url || '');
          if (/^https?:\/\//i.test(u)) imageUrl = u;
        }
        const winner =
          data.buy_box_winner && typeof data.buy_box_winner === 'object'
            ? (data.buy_box_winner as Record<string, unknown>)
            : null;
        if (winner) {
          const wPrice = parseMlPriceNumber(winner.price);
          if (wPrice !== null) price = wPrice;
          const wOrig =
            parseMlPriceNumber(winner.original_price) ??
            parseMlPriceNumber(winner.base_price);
          if (wOrig !== null && (!price || wOrig > price * 1.01)) {
            originalPrice = wOrig;
          }
          if (!installments) {
            installments = extractInstallmentsFromPreloadedNode(winner, price ?? params.knownPrice);
          }
          if (typeof winner.item_id === 'string' && /^MLB\d+/i.test(winner.item_id)) {
            resolvedItemId = winner.item_id.toUpperCase();
          }
          diagnostics.push(
            `API /products/${params.catalogProductId} OK (price=${price ?? 'null'}, orig=${originalPrice ?? 'null'}, item_id=${resolvedItemId ?? 'null'})`,
          );
        } else {
          diagnostics.push(`API /products/${params.catalogProductId} OK sem buy_box_winner`);
        }
      } else {
        diagnostics.push(`API /products/${params.catalogProductId} HTTP ${res.status}`);
      }
    } catch (err) {
      diagnostics.push(
        `API /products/${params.catalogProductId} erro: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // 4b. Item endpoint: https://api.mercadolibre.com/items/{MLB_ID}
  const itemIdsToTry = Array.from(
    new Set(
      [resolvedItemId, !params.catalogProductId ? null : null]
        .filter((v): v is string => Boolean(v)),
    ),
  );
  if (itemIdsToTry.length === 0 && params.catalogProductId && price === null) {
    // Some MLB IDs work directly on /items/ even when linked via /p/
    itemIdsToTry.push(params.catalogProductId);
  }

  for (const targetItemId of itemIdsToTry) {
    if (price !== null && originalPrice !== null && installments) break;
    const itemEndpoint = `https://api.mercadolibre.com/items/${encodeURIComponent(targetItemId)}`;
    try {
      const res = await fetch(itemEndpoint, {
        headers: apiHeaders,
        signal: AbortSignal.timeout(6000),
      });
      if (res.ok) {
        const data = (await res.json()) as Record<string, unknown>;
        if (!title && typeof data.title === 'string' && data.title.trim().length >= 4) {
          title = data.title.trim();
        }
        const pics = Array.isArray(data.pictures) ? data.pictures : [];
        if (!imageUrl && pics.length > 0) {
          const p0 = pics[0] as Record<string, unknown>;
          const u = String(p0?.secure_url || p0?.url || '');
          if (/^https?:\/\//i.test(u)) imageUrl = u;
        }
        if (!imageUrl && typeof data.thumbnail === 'string' && /^https?:\/\//i.test(data.thumbnail)) {
          imageUrl = data.thumbnail.replace('-I.jpg', '-O.jpg');
        }
        const iPrice = parseMlPriceNumber(data.price);
        if (price === null && iPrice !== null) price = iPrice;
        const iOrig =
          parseMlPriceNumber(data.original_price) ??
          parseMlPriceNumber(data.base_price);
        if (originalPrice === null && iOrig !== null && (!(price ?? params.knownPrice) || iOrig > (price ?? params.knownPrice ?? 0) * 1.01)) {
          originalPrice = iOrig;
        }
        if (!installments) {
          installments = extractInstallmentsFromPreloadedNode(data, price ?? params.knownPrice);
        }
        diagnostics.push(
          `API /items/${targetItemId} OK (price=${price ?? 'null'}, orig=${originalPrice ?? 'null'})`,
        );
      } else {
        diagnostics.push(`API /items/${targetItemId} HTTP ${res.status}`);
      }
    } catch (err) {
      diagnostics.push(
        `API /items/${targetItemId} erro: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // 4c. Public search endpoint by catalog_product_id if price is still missing
  if (price === null && params.catalogProductId) {
    const searchEndpoint = `https://api.mercadolibre.com/sites/MLB/search?catalog_product_id=${encodeURIComponent(params.catalogProductId)}&limit=3`;
    try {
      const res = await fetch(searchEndpoint, {
        headers: apiHeaders,
        signal: AbortSignal.timeout(6000),
      });
      if (res.ok) {
        const data = (await res.json()) as { results?: Array<Record<string, unknown>> };
        const hit = data.results?.[0];
        if (hit) {
          const sPrice = parseMlPriceNumber(hit.price);
          if (sPrice !== null) price = sPrice;
          const sOrig = parseMlPriceNumber(hit.original_price);
          if (sOrig !== null && (!price || sOrig > price * 1.01)) {
            originalPrice = sOrig;
          }
          if (!installments) {
            installments = extractInstallmentsFromPreloadedNode(hit, price ?? params.knownPrice);
          }
          if (!title && typeof hit.title === 'string') title = hit.title.trim();
          if (!imageUrl && typeof hit.thumbnail === 'string') {
            imageUrl = hit.thumbnail.replace('-I.jpg', '-O.jpg');
          }
          diagnostics.push(
            `API /sites/MLB/search OK (price=${price ?? 'null'}, orig=${originalPrice ?? 'null'}, inst=${installments ?? 'null'})`,
          );
        } else {
          diagnostics.push('API /sites/MLB/search sem resultados');
        }
      } else {
        diagnostics.push(`API /sites/MLB/search HTTP ${res.status}`);
      }
    } catch (err) {
      diagnostics.push(
        `API /sites/MLB/search erro: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return { price, originalPrice, installments, title, imageUrl, diagnostics };
}

async function fetchCleanMlProductHtml(cleanUrl: string, useSessionCookie: boolean): Promise<{
  html: string;
  finalUrl: string;
  status: number;
  blocked: boolean;
  reason?: string;
}> {
  let currentUrl = cleanUrl;
  for (let hop = 0; hop < 4; hop++) {
    let parsed: URL;
    try {
      parsed = new URL(currentUrl);
    } catch {
      return { html: '', finalUrl: currentUrl, status: 0, blocked: true, reason: 'URL inválida' };
    }
    if (isCaptchaOrSecurityWallUrl(currentUrl)) {
      return { html: '', finalUrl: currentUrl, status: 403, blocked: true, reason: 'CAPTCHA/Security wall' };
    }

    const headers: Record<string, string> = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
      'Cache-Control': 'no-cache',
      'Upgrade-Insecure-Requests': '1',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
    };

    if (useSessionCookie) {
      const mlCookie = getMlSessionCookieForMlHost(parsed.hostname);
      if (mlCookie?.cookie) {
        headers.Cookie = mlCookie.cookie;
        if (mlCookie.userAgent) {
          headers['User-Agent'] = mlCookie.userAgent;
        }
      }
    }

    try {
      const res = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers,
        signal: AbortSignal.timeout(9000),
      });

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) {
          return { html: '', finalUrl: currentUrl, status: res.status, blocked: true, reason: `HTTP ${res.status} sem Location` };
        }
        const nextUrl = new URL(loc, parsed).toString();
        if (isCaptchaOrSecurityWallUrl(nextUrl)) {
          return {
            html: '',
            finalUrl: currentUrl,
            status: res.status,
            blocked: true,
            reason: `Redirect para verificação/CAPTCHA (${nextUrl.slice(0, 90)})`,
          };
        }
        currentUrl = nextUrl;
        continue;
      }

      if (!res.ok) {
        return {
          html: '',
          finalUrl: currentUrl,
          status: res.status,
          blocked: res.status === 403 || res.status === 429,
          reason: `HTTP ${res.status}`,
        };
      }

      const reader = res.body?.getReader();
      let html = '';
      if (reader) {
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (total < ML_MAX_HTML_BYTES) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            chunks.push(value);
            total += value.byteLength;
          }
        }
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        html = Buffer.concat(chunks).toString('utf8');
      } else {
        html = (await res.text()).slice(0, ML_MAX_HTML_BYTES);
      }

      const blocked =
        html.length < 4000 ||
        ML_BOT_WALL_HTML_RE.test(html.slice(0, 8000)) ||
        /web-risk-verification|account-verification/i.test(html.slice(0, 4000));

      return {
        html,
        finalUrl: currentUrl,
        status: res.status,
        blocked,
        reason: blocked ? 'HTML retornou parede de segurança/CAPTCHA ou vazio' : undefined,
      };
    } catch (err) {
      return {
        html: '',
        finalUrl: currentUrl,
        status: 0,
        blocked: true,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return { html: '', finalUrl: currentUrl, status: 0, blocked: true, reason: 'Excesso de redirects' };
}

/**
 * Full 4-layer Mercado Livre price, original price & installments extractor.
 * Always operates on the clean ML product URL (never meli.la).
 * Accepts optional pre-fetched HTML (from an already-clean URL fetch) to avoid duplicate HTTP calls.
 */
export async function extractMercadoLivrePricingLayered(params: {
  cleanProductUrl: string;
  rawOriginalUrl?: string;
  prefetchedHtml?: string;
}): Promise<MlExtractedProductData> {
  const urlInfo = extractMercadoLivreUrlInfo(params.cleanProductUrl);
  const rawInfo = params.rawOriginalUrl ? extractMercadoLivreUrlInfo(params.rawOriginalUrl) : null;

  const cleanProductUrl = !urlInfo.isShortlink
    ? urlInfo.cleanUrl
    : rawInfo && !rawInfo.isShortlink
      ? rawInfo.cleanUrl
      : urlInfo.cleanUrl;
  const catalogProductId = urlInfo.catalogProductId || rawInfo?.catalogProductId || null;
  let itemId = urlInfo.itemId || rawInfo?.itemId || null;

  const diagnostics: string[] = [];
  let html = params.prefetchedHtml || '';
  let htmlUsable =
    Boolean(html) &&
    html.length >= 4000 &&
    !ML_BOT_WALL_HTML_RE.test(html.slice(0, 8000));

  // If no usable HTML was pre-fetched, fetch directly from the CLEAN ML product URL (never meli.la!)
  if (!htmlUsable && !isMercadoLivreShortlinkUrl(cleanProductUrl) && !isCaptchaOrSecurityWallUrl(cleanProductUrl)) {
    const hasCookie = Boolean(
      (() => {
        try {
          return getMlSessionCookieForMlHost(new URL(cleanProductUrl).hostname)?.cookie;
        } catch {
          return null;
        }
      })(),
    );

    const attempt1 = await fetchCleanMlProductHtml(cleanProductUrl, hasCookie);
    if (!attempt1.blocked && attempt1.html.length >= 4000) {
      html = attempt1.html;
      htmlUsable = true;
      diagnostics.push(`HTML limpo OK (${hasCookie ? 'com sessão ML' : 'anônimo'}, ${html.length} bytes)`);
    } else {
      diagnostics.push(
        `HTML tentativa 1 (${hasCookie ? 'com sessão ML' : 'anônimo'}) falhou: ${attempt1.reason || `HTTP ${attempt1.status}`}`,
      );
      // If authenticated fetch hit verification wall, retry once cleanly WITHOUT cookies
      if (hasCookie) {
        const attempt2 = await fetchCleanMlProductHtml(cleanProductUrl, false);
        if (!attempt2.blocked && attempt2.html.length >= 4000) {
          html = attempt2.html;
          htmlUsable = true;
          diagnostics.push(`HTML limpo retry anônimo OK (${html.length} bytes)`);
        } else {
          diagnostics.push(
            `HTML tentativa 2 (anônimo) falhou: ${attempt2.reason || `HTTP ${attempt2.status}`}`,
          );
        }
      }
    }
  } else if (htmlUsable) {
    diagnostics.push(`HTML pré-carregado reaproveitado (${html.length} bytes)`);
  }

  let price: number | null = null;
  let originalPrice: number | null = null;
  let installments: string | null = null;
  let title: string | null = null;
  let imageUrl: string | null = null;
  let couponCode: string | null = null;
  let couponLabel: string | null = null;

  let priceLayer: MlPriceExtractionLayer = 'none';
  let originalPriceLayer: MlPriceExtractionLayer = 'none';
  let installmentsLayer: MlPriceExtractionLayer = 'none';

  if (htmlUsable && html) {
    // --- CAMADA 1: window.__PRELOADED_STATE__ / embedded JSON state ---
    const l1 = extractMlLayer1PreloadedState(html);
    if (l1.itemId && !itemId) itemId = l1.itemId;
    if (l1.title) title = l1.title;
    if (l1.imageUrl) imageUrl = l1.imageUrl;
    if (l1.couponCode) {
      couponCode = l1.couponCode;
      couponLabel = l1.couponLabel;
    }
    if (l1.price !== null) {
      price = l1.price;
      priceLayer = 'layer1_preloaded_state';
    }
    if (l1.originalPrice !== null && (!price || l1.originalPrice > price * 1.01)) {
      originalPrice = l1.originalPrice;
      originalPriceLayer = 'layer1_preloaded_state';
    }
    if (l1.installments) {
      installments = l1.installments;
      installmentsLayer = 'layer1_preloaded_state';
    }
    diagnostics.push(
      `Camada 1 (__PRELOADED_STATE__=${l1.foundState ? 'sim' : 'nao'}): price=${l1.price ?? 'null'}, orig=${l1.originalPrice ?? 'null'}, inst=${l1.installments ?? 'null'}`,
    );

    // --- CAMADA 2: JSON-LD (<script type="application/ld+json">) & Meta Tags ---
    if (price === null || originalPrice === null || !title || !imageUrl) {
      const l2 = extractMlLayer2JsonLdAndMeta(html);
      if (!title && l2.title) title = l2.title;
      if (!imageUrl && l2.imageUrl) imageUrl = l2.imageUrl;
      if (price === null && l2.price !== null) {
        price = l2.price;
        priceLayer = 'layer2_jsonld_meta';
      }
      if (originalPrice === null && l2.originalPrice !== null && (!price || l2.originalPrice > price * 1.01)) {
        originalPrice = l2.originalPrice;
        originalPriceLayer = 'layer2_jsonld_meta';
      }
      diagnostics.push(
        `Camada 2 (JSON-LD/Meta): price=${l2.price ?? 'null'}, orig=${l2.originalPrice ?? 'null'}`,
      );
    }

    // --- CAMADA 3: Seletores CSS do HTML do ML ---
    if (price === null || originalPrice === null || !installments || !title) {
      const l3 = extractMlLayer3HtmlSelectors(html, price);
      if (!title && l3.title) title = l3.title;
      if (price === null && l3.price !== null) {
        price = l3.price;
        priceLayer = 'layer3_html_selectors';
      }
      if (originalPrice === null && l3.originalPrice !== null && (!price || l3.originalPrice > price * 1.01)) {
        originalPrice = l3.originalPrice;
        originalPriceLayer = 'layer3_html_selectors';
      }
      if (!installments && l3.installments) {
        installments = l3.installments;
        installmentsLayer = 'layer3_html_selectors';
      }
      diagnostics.push(
        `Camada 3 (HTML CSS): price=${l3.price ?? 'null'}, orig=${l3.originalPrice ?? 'null'}, inst=${l3.installments ?? 'null'}`,
      );
    }
  }

  // --- CAMADA 4: API oficial do Mercado Livre como fallback ---
  if ((price === null || originalPrice === null || !installments) && (catalogProductId || itemId)) {
    const l4 = await extractMlLayer4ApiFallback({
      catalogProductId,
      itemId,
      knownPrice: price,
    });
    diagnostics.push(...l4.diagnostics);
    if (!title && l4.title) title = l4.title;
    if (!imageUrl && l4.imageUrl) imageUrl = l4.imageUrl;
    if (price === null && l4.price !== null) {
      price = l4.price;
      priceLayer = 'layer4_ml_api';
    }
    if (originalPrice === null && l4.originalPrice !== null && (!price || l4.originalPrice > price * 1.01)) {
      originalPrice = l4.originalPrice;
      originalPriceLayer = 'layer4_ml_api';
    }
    if (!installments && l4.installments) {
      installments = l4.installments;
      installmentsLayer = 'layer4_ml_api';
    }
  }

  if (price !== null) {
    console.log(
      `[ML Price Extract] SUCESSO (${priceLayer}) | url=${cleanProductUrl} | por=R$ ${formatBrlInputValue(price)} | de=${originalPrice ? `R$ ${formatBrlInputValue(originalPrice)} (${originalPriceLayer})` : 'n/d'} | parcelamento=${installments ? `"${installments}" (${installmentsLayer})` : 'n/d'}`,
    );
  } else {
    console.warn(
      `[ML Price Extract] FALHA em todas as camadas | url=${cleanProductUrl} | catalogId=${catalogProductId ?? 'n/d'} | itemId=${itemId ?? 'n/d'} | detalhes=${diagnostics.join(' ; ')}`,
    );
  }

  return {
    cleanProductUrl,
    catalogProductId,
    itemId,
    title,
    imageUrl,
    price,
    originalPrice,
    installments,
    couponCode,
    couponLabel,
    priceLayer,
    originalPriceLayer,
    installmentsLayer,
    layerDiagnostics: diagnostics,
  };
}
