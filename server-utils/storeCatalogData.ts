import type {AnnouncedDeal, StoreConfig, StoreCoupon} from '../src/types.ts';
import {stripAccentsLower} from './textJsonUtils.ts';

/**
 * Pure retailer catalog data, category mapping, store URL helpers, and coupon compatibility rules.
 * Extracted from server.ts to reduce context size and isolate domain constants.
 */

export const DEFAULT_ML_AFFILIATE_TAG =
  'matt_word=mh20241004134402&matt_tool=88747486&forceInApp=true';

export function createDefaultStores(): StoreConfig[] {
  return [
    {
      id: 'amazon',
      name: 'Amazon BR',
      domain: 'amazon.com.br',
      active: true,
      accentHex: '#D97706',
      affiliateMode: 'query',
      affiliateParam: 'tag',
      affiliateTag: 'megaachados027-20',
      affiliateTemplate: '{raw_url}?tag={id}',
      defaultShipping: 'Frete Grátis Prime',
      installmentsInfo: '10x sem juros',
    },
    {
      id: 'mercadolivre',
      name: 'Mercado Livre',
      domain: 'mercadolivre.com.br',
      active: true,
      accentHex: '#FACC15',
      affiliateMode: 'query',
      affiliateParam: 'matt_word',
      affiliateTag: DEFAULT_ML_AFFILIATE_TAG,
      affiliateTemplate: '{raw_url}?{id}',
      defaultShipping: 'Chega amanhã Full',
      installmentsInfo: '12x sem juros',
    },
    {
      id: 'kabum',
      name: 'KaBuM!',
      domain: 'kabum.com.br',
      active: true,
      accentHex: '#EA580C',
      affiliateMode: 'template',
      affiliateParam: 'awinaffid',
      affiliateTag: '847291',
      affiliateTemplate: 'https://www.awin1.com/cread.php?awinmid=17729&awinaffid={id}&ued={url}',
      defaultShipping: 'Sedex R$ 19,90',
      installmentsInfo: '10x sem juros',
    },
    {
      id: 'magalu',
      name: 'Magazine Luiza',
      domain: 'magazineluiza.com.br',
      active: true,
      accentHex: '#2563EB',
      affiliateMode: 'path_prefix',
      affiliateParam: 'partner_id',
      affiliateTag: 'megaachados027',
      affiliateTemplate: 'https://www.magazinevoce.com.br/{id}/{path}',
      defaultShipping: 'Retira Grátis Loja',
      installmentsInfo: '10x sem juros',
    },
    {
      id: 'shopee',
      name: 'Shopee BR',
      domain: 'shopee.com.br',
      active: true,
      accentHex: '#DC2626',
      affiliateMode: 'query',
      affiliateParam: 'af_siteid',
      affiliateTag: '18392040027',
      affiliateTemplate: '{raw_url}?af_siteid={id}&utm_medium=affiliates',
      defaultShipping: 'Cupom Frete Grátis',
      installmentsInfo: '6x sem juros',
    },
    {
      id: 'casasbahia',
      name: 'Casas Bahia',
      domain: 'casasbahia.com.br',
      active: true,
      accentHex: '#1D4ED8',
      affiliateMode: 'query',
      affiliateParam: 'utm_source',
      affiliateTag: 'megaachados027',
      affiliateTemplate: '{raw_url}?utm_source={id}',
      defaultShipping: 'Entrega Expressa R$ 24,90',
      installmentsInfo: '12x no cartão',
    },
  ];
}

export function buildValidStoreSearchUrl(store: StoreConfig, productNameOrSlug: string): string {
  const cleanDomain = store.domain.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '');
  const q = productNameOrSlug.replace(/-/g, ' ').replace(/\s+/g, ' ').trim() || 'ofertas';
  const slugQuery = stripAccentsLower(q)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

  if (cleanDomain.includes('amazon.')) return `https://www.amazon.com.br/s?k=${encodeURIComponent(q)}`;
  if (cleanDomain.includes('mercadolivre.') || cleanDomain.includes('mercadolibre.')) {
    return `https://lista.mercadolivre.com.br/${encodeURIComponent(slugQuery || q)}`;
  }
  if (cleanDomain.includes('kabum.')) return `https://www.kabum.com.br/busca/${encodeURIComponent(slugQuery || q)}`;
  if (cleanDomain.includes('magazineluiza.') || cleanDomain.includes('magalu.')) {
    return `https://www.magazineluiza.com.br/busca/${encodeURIComponent(q)}/`;
  }
  if (cleanDomain.includes('shopee.')) return `https://shopee.com.br/search?keyword=${encodeURIComponent(q)}`;
  if (cleanDomain.includes('casasbahia.')) {
    return `https://www.casasbahia.com.br/${encodeURIComponent(slugQuery || q)}/b`;
  }
  if (cleanDomain.includes('aliexpress.')) {
    return `https://pt.aliexpress.com/w/wholesale-${encodeURIComponent(slugQuery || q)}.html`;
  }
  return `https://www.${cleanDomain}/busca?q=${encodeURIComponent(q)}`;
}

export function isFakeProductUrl(url: string): boolean {
  if (!url) return true;
  if (
    /337492810/i.test(url) ||
    /\b(?:B09X1Y2Z3W|B07FMF7J8K|B07FMF3G2M|B08L5MN29P|B084G8K1R2|B084G9W2L5|B07V39K8M4|B0B8M9N1P3|B09K4L7M2N|B08H5J6K7L|B09M7P8Q9R|B07V48X7L9)\b/i.test(
      url,
    )
  ) {
    return true;
  }
  if (/kabum\.com\.br\/produto\/\d+/i.test(url)) return false;
  if (/(?:magazineluiza|magazinevoce)\.com\.br\/(?:[^/]+\/)*p\/[a-z0-9]{5,16}/i.test(url)) return false;
  return /\/produto\/[^/]+/i.test(url);
}

export function isStoreSearchUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return true;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const p = parsed.pathname.toLowerCase();

    if (host.includes('amazon.')) {
      return !/\/(?:dp|gp\/product|gp\/aw\/d|product)\/[a-z0-9]{10}/i.test(parsed.pathname);
    }
    if (host.includes('mercadolivre.') || host.includes('mercadolibre.')) {
      if (host.startsWith('lista.') || p.startsWith('/jm/search') || p.startsWith('/social/')) return true;
      return !(/\/p\/mlb\d+/i.test(parsed.pathname) || /\/mlb-?\d{6,}/i.test(parsed.pathname));
    }
    if (host.includes('kabum.')) return !/\/produto\/\d+/i.test(parsed.pathname);
    if (host.includes('magazineluiza.') || host.includes('magazinevoce.') || host.includes('magalu.')) {
      if (p.includes('/busca/') || p.includes('/lapromotion/')) return true;
      return !/\/p\/[a-z0-9]{5,14}(?:\/|$)/i.test(parsed.pathname);
    }
    if (host.includes('shopee.')) {
      if (p.startsWith('/search') || parsed.searchParams.has('keyword')) return true;
      return !(/-i\.\d+\.\d+/i.test(parsed.pathname) || /\/product\/\d+\/\d+/i.test(parsed.pathname));
    }
    if (host.includes('casasbahia.')) {
      if (/\/b\/?$/i.test(p) || p.startsWith('/busca/')) return true;
      return !/\/p(?:\/|$)/i.test(p);
    }
    if (host.includes('aliexpress.')) {
      if (p.startsWith('/w/wholesale-')) return true;
      return !/\/item\/\d+\.html/i.test(p);
    }
    return (
      p === '/' ||
      p === '' ||
      p.includes('/busca') ||
      p.includes('/search') ||
      parsed.searchParams.has('q') ||
      parsed.searchParams.has('k') ||
      parsed.searchParams.has('keyword')
    );
  } catch {
    return true;
  }
}

export const CANONICAL_DEAL_CATEGORIES = new Set<string>([
  'Hardware',
  'Smartphones',
  'Áudio',
  'TV & Casa',
  'Eletroportáteis',
  'Monitores',
  'Notebooks',
  'Periféricos',
  'Tablets',
  'Games',
  'Wearables',
  'Beleza & Saúde',
  'Ferramentas',
  'Esporte & Lazer',
  'Bebidas & Mercado',
  'Eletrônicos',
  'Ofertas',
]);

// Ordered category priority table (e.g., Monster -> Bebidas, Watch -> Wearables, Tab -> Tablets, PS5 -> Games before Smartphones/Periféricos)
const RETAILER_CATEGORY_RULES: Array<[string, RegExp]> = [
  [
    'Bebidas & Mercado',
    /\bmonster\b|energetico|energy drink|mango loco|pipeline punch|pacific punch|aussie lemonade|dragon ice tea|red bull|bebida/,
  ],
  [
    'Wearables',
    /smartwatch|smartband|relogio inteligente|galaxy fit|galaxy watch|apple watch|amazfit|mi band|garmin|\bwatch\b/,
  ],
  ['Tablets', /tablet|ipad|galaxy tab|kindle|e-reader/],
  [
    'Games',
    /playstation|\bps[45]\b|dualsense|xbox|nintendo|switch|joystick|console|controle sem fio|\bgames?\b/,
  ],
  [
    'Smartphones',
    /celular|smartphone|iphone|\bgalaxy\s+[sazm]\d|motorola|moto g|xiaomi|redmi|poco |realme/,
  ],
  [
    'Notebooks',
    /notebook|laptop|macbook|ultrabook|chromebook|ideapad|vivobook|aspire|inspiron/,
  ],
  ['Monitores', /monitor/],
  [
    'Áudio',
    /fone|headset|headphone|earbud|airpods|buds|soundcore|soundbar|caixa de som|home theater|speaker|audio/,
  ],
  [
    'Hardware',
    /placa de video|placa[- ]mae|\brtx\b|\brx\s*\d{3,4}\b|\bgeforce\b|\bradeon\b|ssd|nvme|hd externo|hardware|processador|ryzen|intel core|memoria ram|ddr[45]|water cooler|gabinete|roteador/,
  ],
  [
    'Periféricos',
    /teclado|mouse|webcam|microfone|cadeira gamer|cadeira de escritorio|impressora|multifuncional|ecotank|perifer|carregador|power bank|base de carregamento|hub usb/,
  ],
  [
    'TV & Casa',
    /smart tv|\btv\b|televis|projetor|ar[- ]condicionado|climatizador|colchao|travesseiro|casa|jardim/,
  ],
  [
    'Eletroportáteis',
    /eletro|cozinha|cafe|nespresso|fryer|fritadeira|geladeira|refrigerador|lavadora|maquina de lavar|micro-?ondas|fogao|cooktop|forno|liquidificador|batedeira|mixer|sanduicheira|grill|torradeira|aspirador|ventilador|panela|purificador|ferro de passar/,
  ],
  [
    'Ferramentas',
    /furadeira|parafusadeira|esmerilhadeira|serra|ferramenta|makita|dewalt|bosch/,
  ],
  [
    'Beleza & Saúde',
    /perfume|secador|chapinha|barbeador|skincare|shampoo|whey|creatina|suplemento|beleza|saude/,
  ],
  ['Esporte & Lazer', /tenis|bicicleta|mochila|mala|academia|camping|esporte/],
];

export function mapRetailerCategory(rawCat: string, fallback = 'Eletrônicos'): string {
  const safeFallback = CANONICAL_DEAL_CATEGORIES.has(fallback) ? fallback : 'Eletrônicos';
  const trimmed = String(rawCat || '').trim();
  if (CANONICAL_DEAL_CATEGORIES.has(trimmed)) return trimmed;

  const lower = stripAccentsLower(trimmed);
  for (const [category, pattern] of RETAILER_CATEGORY_RULES) {
    if (pattern.test(lower)) return category;
  }
  return safeFallback;
}

export function normalizeDealCategory(
  rawCategory: string | undefined,
  productName?: string,
  fallback = 'Eletrônicos',
): string {
  const cleanCat = String(rawCategory || '').trim();
  if (CANONICAL_DEAL_CATEGORIES.has(cleanCat)) return cleanCat;
  if (cleanCat.toLowerCase() === 'esporte') return 'Esporte & Lazer';
  return mapRetailerCategory(`${cleanCat} ${productName || ''}`, fallback);
}

const DISPLAY_BRAND_NAMES = [
  'Apple', 'Samsung', 'Motorola', 'Xiaomi', 'LG', 'Sony', 'JBL', 'Philips', 'Philco',
  'Mondial', 'Electrolux', 'Brastemp', 'Consul', 'Midea', 'Acer', 'Asus', 'Dell', 'Lenovo',
  'HP', 'Logitech', 'Redragon', 'HyperX', 'Corsair', 'Kingston', 'AMD', 'Intel', 'NVIDIA',
  'Nintendo', 'PlayStation', 'Xbox', 'Intelbras', 'Vonder', 'Tramontina', 'Oster', 'Arno',
  'Britânia', 'Cadence', 'Nespresso', 'Wap', 'Stanley', 'Nike', 'Adidas', 'Puma', 'Bosch',
  'Makita', 'DeWalt',
];

export function extractBrandFromProductTitle(title: string, fallbackStoreName: string): string {
  const lower = title.toLowerCase();
  const matched = DISPLAY_BRAND_NAMES.find((b) => lower.includes(b.toLowerCase()));
  if (matched) return matched;
  const firstWord = title
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .trim()
    .split(/\s+/)
    .find((w) => w.length >= 3 && !/^(kit|com|para|jogo|mini|novo|nova|super)$/i.test(w));
  return firstWord || fallbackStoreName || 'Oferta';
}

export function cleanProductTitleForStoreSearch(rawTitle: string): string {
  const cleaned = rawTitle
    .replace(
      /\b(com cupom|cupom|em at[eé]\s*\d+x|sem juros|frete gr[aá]tis|no pix|menor pre[çc]o|promo[çc][aã]o)\b/gi,
      '',
    )
    .replace(/[|•–—()[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = cleaned.split(' ').filter(Boolean);
  return words.slice(0, 8).join(' ') || rawTitle.slice(0, 60);
}

export function matchConfiguredStore(
  activeStores: StoreConfig[],
  rawDomain?: string | null,
  rawName?: string | null,
): StoreConfig | undefined {
  const dom = String(rawDomain || '')
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .trim();
  const name = stripAccentsLower(rawName || '').trim();

  return activeStores.find((s) => {
    const sDom = s.domain.toLowerCase().replace(/^www\./, '');
    const sName = stripAccentsLower(s.name);
    if (dom && (sDom === dom || sDom.includes(dom) || dom.includes(sDom))) return true;
    if (dom.includes('magalu') && sDom.includes('magazineluiza')) return true;
    if (dom.includes('mercadolibre') && sDom.includes('mercadolivre')) return true;
    if (name && (sName.includes(name) || name.includes(sName.replace(/\s+br$/, '')))) return true;
    return false;
  });
}

const PROMOBIT_SLUG_BY_DOMAIN: Array<[RegExp, string]> = [
  [/amazon\./, 'amazon'],
  [/mercadolivre\.|mercadolibre\./, 'mercado-livre'],
  [/kabum\./, 'kabum'],
  [/magazineluiza\.|magalu\./, 'magazine-luiza'],
  [/shopee\./, 'shopee'],
  [/casasbahia\./, 'casas-bahia'],
  [/aliexpress\./, 'aliexpress'],
  [/americanas\./, 'americanas'],
  [/carrefour\./, 'carrefour'],
  [/netshoes\./, 'netshoes'],
  [/centauro\./, 'centauro'],
  [/nike\./, 'nike'],
  [/adidas\./, 'adidas'],
  [/pichau\./, 'pichau'],
  [/terabyte/, 'terabyteshop'],
];

export function resolvePromobitStoreSlug(store: StoreConfig): string {
  const cleanDomain = store.domain.toLowerCase().replace(/^www\./, '');
  const found = PROMOBIT_SLUG_BY_DOMAIN.find(([re]) => re.test(cleanDomain));
  if (found) return found[1];
  return stripAccentsLower(store.name)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

export function getStoreCouponLandingUrl(store: StoreConfig): string {
  const d = store.domain.toLowerCase().replace(/^www\./, '');
  if (d.includes('amazon.')) return 'https://www.amazon.com.br/gp/goldbox';
  if (d.includes('mercadolivre.')) return 'https://www.mercadolivre.com.br/ofertas';
  if (d.includes('kabum.')) return 'https://www.kabum.com.br/promocao/CUPONS';
  if (d.includes('magazineluiza.')) return 'https://www.magazineluiza.com.br/selecao/ofertasdodia/';
  if (d.includes('shopee.')) return 'https://shopee.com.br/m/cupons-diarios';
  if (d.includes('casasbahia.')) return 'https://www.casasbahia.com.br/';
  if (d.includes('aliexpress.')) return 'https://pt.aliexpress.com/';
  return `https://www.${d}/`;
}

export const PROMOBIT_COUPON_ROUTES: Array<{path: string; category: string; keywords: string[]}> = [
  {path: '/', category: 'Destaques', keywords: []},
  {path: '/promocoes/smartphones-tablets-e-telefones/', category: 'Smartphones', keywords: ['celular', 'smartphone', 'samsung', 'galaxy', 'iphone', 'motorola', 'xiaomi', 'redmi', 'poco', 'tablet']},
  {path: '/promocoes/informatica/', category: 'Hardware', keywords: ['ryzen', 'intel', 'placa', 'rtx', 'rx', 'ssd', 'nvme', 'memoria', 'ram', 'monitor', 'pc', 'gamer', 'impressora', 'notebook']},
  {path: '/promocoes/tv/s/', category: 'TV & Casa', keywords: ['tv', 'smart tv', 'oled', 'qled', 'tcl', 'lg', 'samsung', '4k', '55', '65', '50', '43']},
  {path: '/promocoes/fone-de-ouvido/s/', category: 'Áudio', keywords: ['fone', 'bluetooth', 'headset', 'jbl', 'sony', 'anker', 'soundcore', 'airpods', 'buds', 'earbuds', 'audio']},
  {path: '/promocoes/eletrodomesticos/', category: 'Eletroportáteis', keywords: ['geladeira', 'lavadora', 'maquina', 'microondas', 'fogao', 'air fryer', 'fritadeira', 'eletro', 'electrolux', 'brastemp', 'consul']},
  {path: '/promocoes/games/', category: 'Games', keywords: ['game', 'ps5', 'playstation', 'xbox', 'nintendo', 'switch', 'controle', 'jogo', 'console']},
  {path: '/promocoes/notebooks/s/', category: 'Notebooks', keywords: ['notebook', 'laptop', 'macbook', 'vivobook', 'ideapad', 'nitro', 'loq', 'dell', 'asus', 'acer', 'lenovo']},
  {path: '/promocoes/eletronicos-audio-e-video/', category: 'Áudio', keywords: ['caixa de som', 'soundbar', 'projetor', 'home theater', 'eletronico', 'camera', 'drone']},
  {path: '/promocoes/cafeteiras/s/', category: 'Eletroportáteis', keywords: ['cafeteira', 'cafe', 'espresso', 'nespresso', 'dolce gusto', 'oster', 'tres']},
  {path: '/promocoes/caixa-de-som/s/', category: 'Áudio', keywords: ['caixa de som', 'jbl', 'boombox', 'flip', 'charge', 'partybox', 'torre']},
  {path: '/promocoes/smartwatch-smartband/s/', category: 'Wearables', keywords: ['smartwatch', 'relogio', 'watch', 'smartband', 'amazfit', 'garmin', 'huawei']},
  {path: '/promocoes/teclado/s/', category: 'Periféricos', keywords: ['teclado', 'mecanico', 'redragon', 'logitech', 'hyperx', 'razer', 'corsair']},
  {path: '/promocoes/mouse/s/', category: 'Periféricos', keywords: ['mouse', 'gamer', 'logitech', 'razer', 'hyperx', 'sem fio']},
  {path: '/promocoes/tablets/s/', category: 'Tablets', keywords: ['tablet', 'ipad', 'tab', 'kindle', 'e-reader']},
  {path: '/promocoes/eletroportateis/', category: 'Eletroportáteis', keywords: ['liquidificador', 'batedeira', 'mixer', 'sanduicheira', 'torradeira', 'ferro', 'panela', 'ventilador']},
  {path: '/promocoes/casa-e-jardim/', category: 'TV & Casa', keywords: ['casa', 'cozinha', 'aspirador', 'robo', 'colchao', 'travesseiro', 'panela', 'purificador']},
  {path: '/promocoes/beleza-e-saude/', category: 'Beleza & Saúde', keywords: ['perfume', 'secador', 'chapinha', 'escova', 'barbeador', 'skincare', 'shampoo']},
  {path: '/promocoes/esporte-e-lazer/', category: 'Esporte & Lazer', keywords: ['tenis', 'corrida', 'bicicleta', 'academia', 'suplemento', 'whey', 'creatina', 'mochila']},
  {path: '/promocoes/ferramentas/', category: 'Ferramentas', keywords: ['furadeira', 'parafusadeira', 'bosch', 'makita', 'dewalt', 'lavadora de alta pressao', 'ferramenta']},
  {path: '/promocoes/monitor/s/', category: 'Monitores', keywords: ['monitor', '144hz', '180hz', '240hz', 'ultrawide', 'ips', 'lg', 'samsung', 'aoc', 'dell']},
  {path: '/promocoes/ssd/s/', category: 'Hardware', keywords: ['ssd', 'nvme', 'm2', 'kingston', 'sandisk', 'wd', 'samsung', 'armazenamento']},
  {path: '/promocoes/geladeira/s/', category: 'Eletroportáteis', keywords: ['geladeira', 'refrigerador', 'frost free', 'duplex', 'inverse', 'brastemp', 'electrolux', 'consul']},
  {path: '/promocoes/ar-condicionado/s/', category: 'TV & Casa', keywords: ['ar condicionado', 'inverter', 'btu', 'split', 'midea', 'lg', 'samsung', 'daikin']},
  {path: '/promocoes/aspirador/s/', category: 'Eletroportáteis', keywords: ['aspirador', 'robo', 'vertical', 'wap', 'electrolux', 'mondial', 'kabum smart']},
  {path: '/promocoes/fritadeira/s/', category: 'Eletroportáteis', keywords: ['air fryer', 'fritadeira', 'mondial', 'philips', 'walita', 'oster', 'rita lobo', 'electrolux']},
  {path: '/promocoes/cadeira/s/', category: 'Periféricos', keywords: ['cadeira', 'gamer', 'escritorio', 'ergonomica', 'elements', 'dt3', 'husky', 'thunderx3']},
  {path: '/promocoes/impressora/s/', category: 'Periféricos', keywords: ['impressora', 'multifuncional', 'ecotank', 'epson', 'hp', 'canon', 'brother']},
  {path: '/promocoes/processador/s/', category: 'Hardware', keywords: ['processador', 'ryzen', 'intel', 'core', 'i5', 'i7', 'amd']},
  {path: '/promocoes/placa-de-video/s/', category: 'Hardware', keywords: ['placa de video', 'rtx', 'rx', 'geforce', 'radeon', 'gpu', 'nvidia', 'amd']},
  {path: '/promocoes/microondas/s/', category: 'Eletroportáteis', keywords: ['microondas', 'micro-ondas', 'electrolux', 'panasonic', 'brastemp', 'consul', 'philco']},
  {path: '/promocoes/iphone/s/', category: 'Smartphones', keywords: ['iphone', 'apple', 'ios', 'airpods', 'ipad', 'macbook']},
  {path: '/promocoes/bebidas/', category: 'Bebidas & Mercado', keywords: ['monster', 'monster energy', 'energetico', 'energético', 'mango loco', 'ultra', 'pipeline punch', 'pacific punch', 'aussie lemonade', 'dragon ice tea', 'khaotic']},
  {path: '/promocoes/sem-alcool/s/', category: 'Bebidas & Mercado', keywords: ['energetico', 'energético', 'monster', 'monster energy', '473ml', 'fardo', 'pack']},
  {path: '/promocoes/loja/shopee/', category: 'Destaques', keywords: ['shopee', 'monster', 'energetico', 'cupom shopee']},
  {path: '/cupons/loja/shopee/', category: 'Destaques', keywords: ['shopee', 'monster', 'energetico', 'cupom shopee']},
  {path: '/cupons/loja/mercado-livre/', category: 'Destaques', keywords: ['mercado livre', 'mercadolivre', 'meli', 'full']},
];

export interface VerifiedMonsterFlavorListing {
  idKey: string;
  flavorSlug: string;
  title: string;
  storeId: 'amazon' | 'shopee';
  rawUrl: string;
  imageUrl: string;
  announcedPrice: number;
  referencePrice: number;
  couponCode?: string;
}

export const VERIFIED_MONSTER_FLAVOR_CATALOG: VerifiedMonsterFlavorListing[] = [
  {idKey: 'monster-shp-pack6-khaotic-473-v2', flavorSlug: 'pack 6x khaotic tropical laranja', title: 'Pack Fechado 6x Latas Energético Monster Energy Khaotic 473ml', storeId: 'shopee', rawUrl: 'https://shopee.com.br/Energ%C3%A9tico-Monster-Khaotic-473Ml-6Un-i.943292360.26242968270', imageUrl: 'https://i.promobit.com.br/300/197966933917967003958615277179.jpg', announcedPrice: 49.57, referencePrice: 61.97},
  {idKey: 'monster-amz-pack6-mango-loco-fiesta-473-v2', flavorSlug: 'pack 6x mango loco ultra fiesta zero acucar', title: 'Pack Fechado 6x Latas Monster Energy Mango Loco Ultra Fiesta Zero Açúcar 473ml', storeId: 'amazon', rawUrl: 'https://www.amazon.com.br/dp/B0F63PQS88', imageUrl: 'https://m.media-amazon.com/images/I/71y6uDVolQL._AC_UL320_.jpg', announcedPrice: 44.94, referencePrice: 70.09},
  {idKey: 'monster-shp-pack6-pacific-punch-473-v2', flavorSlug: 'pack 6x pacific punch frutas tropicais', title: 'Pack Fechado 6x Latas Energético Monster Energy Pacific Punch 473ml', storeId: 'shopee', rawUrl: 'https://shopee.com.br/Energ%C3%A9tico-Monster-Pacific-Punch-473Ml-6Un-i.943292360.41324350515', imageUrl: 'https://i.promobit.com.br/300/912016867717962131985803200955.png', announcedPrice: 46.0, referencePrice: 61.97},
  {idKey: 'monster-amz-pack6-mango-loco-473-v2', flavorSlug: 'pack 6x mango loco juice', title: 'Pack Fechado 6x Latas Energético Monster Energy Mango Loco 473ml', storeId: 'amazon', rawUrl: 'https://www.amazon.com.br/dp/B0BYTLPHBC', imageUrl: 'https://m.media-amazon.com/images/I/61zJofTCTnL._AC_UL320_.jpg', announcedPrice: 51.99, referencePrice: 64.48},
  {idKey: 'monster-amz-pack6-ultra-zero-white-473-v2', flavorSlug: 'pack 6x ultra zero white sem acucar', title: 'Pack Fechado 6x Latas Energético Monster Ultra Zero Açúcar 473ml', storeId: 'amazon', rawUrl: 'https://www.amazon.com.br/dp/B0CQD3CQHY', imageUrl: 'https://m.media-amazon.com/images/I/71yc08pWN4L._AC_UL320_.jpg', announcedPrice: 53.94, referencePrice: 64.9},
  {idKey: 'monster-amz-pack6-tradicional-green-473-v2', flavorSlug: 'pack 6x green tradicional original', title: 'Pack Fechado 6x Latas Bebida Energética Monster Energy Tradicional 473ml', storeId: 'amazon', rawUrl: 'https://www.amazon.com.br/dp/B0DSGJ3P61', imageUrl: 'https://m.media-amazon.com/images/I/51631xl97GL._AC_UL320_.jpg', announcedPrice: 48.0, referencePrice: 70.2},
  {idKey: 'monster-amz-pack6-ultra-peachy-keen-473-v2', flavorSlug: 'pack 6x ultra peachy keen pessego zero acucar', title: 'Pack Fechado 6x Latas Energético Monster Ultra Peachy Keen Zero Açúcar 473ml', storeId: 'amazon', rawUrl: 'https://www.amazon.com.br/dp/B0DSGJH9L7', imageUrl: 'https://m.media-amazon.com/images/I/51I3YX53qxL._AC_UL320_.jpg', announcedPrice: 52.9, referencePrice: 62.94},
  {idKey: 'monster-amz-pack6-ultra-violet-473-v2', flavorSlug: 'pack 6x ultra violet uva zero acucar', title: 'Pack Fechado 6x Latas Energético Monster Ultra Violet Zero Açúcar 473ml', storeId: 'amazon', rawUrl: 'https://www.amazon.com.br/dp/B0BYTLNLFH', imageUrl: 'https://m.media-amazon.com/images/I/81DBI9E2xlL._AC_UL320_.jpg', announcedPrice: 54.9, referencePrice: 66.4},
  {idKey: 'monster-amz-pack6-absolutely-zero-473-v2', flavorSlug: 'pack 6x absolutely zero sem acucar', title: 'Pack Fechado 6x Latas Energético Monster Absolutely Zero 473ml', storeId: 'amazon', rawUrl: 'https://www.amazon.com.br/dp/B0BYTLY4K1', imageUrl: 'https://m.media-amazon.com/images/I/61nygMB+VTL._AC_UL320_.jpg', announcedPrice: 52.9, referencePrice: 63.34},
  {idKey: 'monster-amz-pack6-pacific-punch-473-v2', flavorSlug: 'pack 6x pacific punch juice', title: 'Pack Fechado 6x Latas Energético Monster Pacific Punch Lata 473ml', storeId: 'amazon', rawUrl: 'https://www.amazon.com.br/dp/B0BVRVP2MM', imageUrl: 'https://m.media-amazon.com/images/I/6183uVOHkTL._AC_UL320_.jpg', announcedPrice: 58.9, referencePrice: 75.04},
  {idKey: 'monster-amz-pack6-ultra-watermelon-473-v2', flavorSlug: 'pack 6x ultra watermelon melancia zero acucar', title: 'Pack Fechado 6x Latas Energético Monster Ultra Watermelon Melancia 473ml', storeId: 'amazon', rawUrl: 'https://www.amazon.com.br/dp/B0CQD3TY4T', imageUrl: 'https://m.media-amazon.com/images/I/91UlNafSFmL._AC_UL320_.jpg', announcedPrice: 53.9, referencePrice: 64.28},
  {idKey: 'monster-amz-pack6-original-green-473-v2', flavorSlug: 'pack 6x original green tradicional', title: 'Pack Fechado 6x Latas Bebida Energética Monster Energy Original Green 473ml', storeId: 'amazon', rawUrl: 'https://www.amazon.com.br/dp/B0BYTMYXBJ', imageUrl: 'https://m.media-amazon.com/images/I/71fUxeTKG9L._AC_UL320_.jpg', announcedPrice: 54.9, referencePrice: 66.4},
  {idKey: 'monster-amz-pack6-ultra-strawberry-dreams-473-v2', flavorSlug: 'pack 6x ultra strawberry dreams morango zero acucar', title: 'Pack Fechado 6x Latas Energético Monster Ultra Strawberry Dreams 473ml', storeId: 'amazon', rawUrl: 'https://www.amazon.com.br/dp/B0HF9JH62R', imageUrl: 'https://m.media-amazon.com/images/I/71Aw0-WG5-L._AC_UL320_.jpg', announcedPrice: 62.9, referencePrice: 78.9},
];

export const KNOWN_BRAND_TOKENS = [
  'monster', 'jbl', 'samsung', 'lg', 'sony', 'apple', 'iphone', 'logitech', 'asus', 'acer',
  'lenovo', 'motorola', 'xiaomi', 'redmi', 'philco', 'britania', 'electrolux', 'brastemp',
  'consul', 'nintendo', 'playstation', 'xbox', 'hyperx', 'corsair', 'razer', 'redragon',
  'dell', 'hp', 'epson', 'tcl', 'anker', 'soundcore', 'philips', 'mondial', 'oster',
  'nespresso', 'nike', 'adidas', 'amd', 'ryzen', 'nvidia', 'intel', 'kingston', 'sandisk',
  'husky', 'kabum', 'edifier', 'ps5', 'natura', 'boticario', 'wap', 'midea', 'aoc', 'karcher',
  'garmin', 'tp-link', 'ugreen', 'baseus', 'qcy', 'haylou', 'amazfit', 'bosch', 'makita',
  'dewalt', 'canon', 'brother', 'multilaser', 'positivo', 'vaio', 'elgin', 'intelbras',
  'seagate', 'crucial', 'gigabyte', 'msi', 'asrock', 'galax', 'zotac', 'xpg', 'sennheiser',
  'bose', 'marshall', 'stanley', 'tramontina', 'arno', 'walita', 'roborock', 'poco', 'realme',
  'huawei',
];

const PT_MONTH_NUMBERS: Record<string, number> = {
  janeiro: 1, fevereiro: 2, marco: 3, abril: 4, maio: 5, junho: 6,
  julho: 7, agosto: 8, setembro: 9, outubro: 10, novembro: 11, dezembro: 12,
};

export function getBrasiliaDateParts(nowMs = Date.now()): {year: number; month: number; day: number} {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(nowMs));
    const year = Number(parts.find((p) => p.type === 'year')?.value);
    const month = Number(parts.find((p) => p.type === 'month')?.value);
    const day = Number(parts.find((p) => p.type === 'day')?.value);
    if (Number.isFinite(year) && Number.isFinite(month) && Number.isFinite(day)) {
      return {year, month, day};
    }
  } catch {
    // fallback
  }
  const d = new Date(nowMs);
  return {year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate()};
}

export function isCouponTextExpired(text: string, nowMs = Date.now()): boolean {
  const norm = stripAccentsLower(text);
  if (!norm.trim()) return false;
  if (/\b(expirad[oa]|esgotad[oa]|encerrad[oa]|finalizad[oa]|acabou|inativ[oa]|indisponivel)\b/.test(norm)) {
    return true;
  }

  const today = getBrasiliaDateParts(nowMs);
  const todaySerial = today.year * 10000 + today.month * 100 + today.day;

  for (const m of norm.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(20\d{2})\b/g)) {
    const [dd, mm, yyyy] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31 && yyyy * 10000 + mm * 100 + dd < todaySerial) {
      return true;
    }
  }

  const shortDate = norm.match(/\b(?:valido|valido\s+somente|ate(?:\s+o)?\s+dia|ate)\s+(?:dia\s+)?(\d{1,2})\/(\d{1,2})(?!\/\d)\b/);
  if (shortDate) {
    const [dd, mm] = [Number(shortDate[1]), Number(shortDate[2])];
    if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
      const effectiveYear = today.month >= 11 && mm <= 2 ? today.year + 1 : today.year;
      if (effectiveYear * 10000 + mm * 100 + dd < todaySerial) return true;
    }
  }

  const namedDate = norm.match(
    /\b(?:valido|ate(?:\s+o)?\s+dia|ate)\s+(\d{1,2})\s+de\s+(janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\b/,
  );
  if (namedDate) {
    const dd = Number(namedDate[1]);
    const mm = PT_MONTH_NUMBERS[namedDate[2]] || 0;
    if (mm >= 1 && dd >= 1 && dd <= 31) {
      const effectiveYear = today.month >= 11 && mm <= 2 ? today.year + 1 : today.year;
      if (effectiveYear * 10000 + mm * 100 + dd < todaySerial) return true;
    }
  }
  return false;
}

function parsePurchaseBound(text: string, pattern: RegExp): number {
  const m = text.match(pattern);
  return m ? Number(m[1].replace(/\./g, '').replace(',', '.')) || 0 : 0;
}

export function parseMinPurchaseValue(text: string): number {
  return parsePurchaseBound(
    text,
    /(?:acima\s+de|compra\s+m[ií]nima(?:\s+de)?|m[ií]nim[oa](?:\s+de)?)\s*R\$\s*([0-9.]+(?:,[0-9]{2})?)/i,
  );
}

export function parseMaxPurchaseValue(text: string): number {
  return parsePurchaseBound(
    text,
    /(?:compras?|pedidos?|v[aá]lid[oa]\s+para\s+compras?)\s+(?:de\s+)?at[eé]\s*R\$\s*([0-9.]+(?:,[0-9]{2})?)/i,
  );
}

const COUPON_CATEGORY_CHECKS: Array<{cpnPattern: RegExp; prodPattern: RegExp}> = [
  {cpnPattern: /\b(tv|tvs|televisor|televisores|smart\s*tv|telona\d*|diatv\d*)\b/, prodPattern: /\b(tv|smart\s*tv|oled|qled|televisor)\b/},
  {cpnPattern: /\b(smartphone|smartphones|celular|celulares)\b/, prodPattern: /\b(smartphone|celular|galaxy|iphone|moto|redmi|xiaomi|poco|realme)\b/},
  {cpnPattern: /\b(notebook|notebooks|laptop|laptops)\b/, prodPattern: /\b(notebook|laptop|macbook|ideapad|vivobook|thinkpad|inspiron|nitro)\b/},
  {cpnPattern: /\b(gamer|periferico|perifericos|headset|teclado|mouse|streamgg\d*)\b/, prodPattern: /\b(gamer|periferico|headset|teclado|mouse|monitor|cadeira|microfone|webcam|capture)\b/},
  {cpnPattern: /\b(ps5|playstation|xbox|nintendo|switch|console|games?)\b/, prodPattern: /\b(ps5|playstation|xbox|nintendo|switch|console|dualsense|joystick)\b/},
  {cpnPattern: /\b(hardware|placa|processador|ssd|memoria|gpu|cpu)\b/, prodPattern: /\b(hardware|placa|rtx|rx|processador|ryzen|intel|ssd|nvme|memoria|ram|gabinete|fonte)\b/},
  {cpnPattern: /\b(audio|fone|fones|caixa\s+de\s+som|soundbar)\b/, prodPattern: /\b(audio|fone|bluetooth|headset|caixa\s+de\s+som|earbuds|buds|headphone|soundbar|jbl|edifier)\b/},
  {cpnPattern: /\b(eletro|eletroportateis|eletrodomesticos|cozinha|fryer|cafeteira)\b/, prodPattern: /\b(eletro|fryer|fritadeira|cafeteira|geladeira|refrigerador|lavadora|microondas|micro-ondas|aspirador|liquidificador|panela|batedeira|air\s*fryer)\b/},
  {cpnPattern: /\b(moveis|movel|moveisblack)\b/, prodPattern: /\b(movel|moveis|sofa|guarda-roupa|guarda\s+roupa|mesa|cadeira|estante|armario|rack|escrivaninha|poltrona|comoda)\b/},
  {cpnPattern: /\b(colchao|colchoes)\b/, prodPattern: /\b(colchao|colchoes|cama\s+box|ortobom|emma)\b/},
  {cpnPattern: /\b(cama|mesa\s+e\s+banho|banho|enxoval)\b/, prodPattern: /\b(cama|lencol|edredom|travesseiro|toalha|banho|cobertor|fronha)\b/},
  {cpnPattern: /\b(bebe|bebes|infantil|brinquedo|brinquedos|mundoinfantil)\b/, prodPattern: /\b(bebe|infantil|brinquedo|fralda|carrinho\s+de\s+bebe|berco|lego|boneca)\b/},
  {cpnPattern: /\b(limpeza|lavanderia)\b/, prodPattern: /\b(limpeza|sabao|detergente|amaciante|desinfetante|agua\s+sanitaria|lava\s+roupas)\b/},
  {cpnPattern: /\b(beleza|perfume|perfumaria|maquiagem|skincare|glowup)\b/, prodPattern: /\b(beleza|perfume|parfum|colonia|deo|hidratante|shampoo|condicionador|maquiagem|protetor\s+solar|creme|skincare|natura|boticario)\b/},
  {cpnPattern: /\b(moda|vestuario|calcado|calcados|tenis|roupa|roupas)\b/, prodPattern: /\b(moda|tenis|camiseta|camisa|calca|legging|jaqueta|vestido|calcado|sapato|sandalia|bermuda|cueca)\b/},
  {cpnPattern: /\b(ferramenta|ferramentas|construcao|obrapro)\b/, prodPattern: /\b(ferramenta|furadeira|parafusadeira|serra|lixadeira|esmerilhadeira|makita|bosch|dewalt|wap|lavadora\s+de\s+alta)\b/},
  {cpnPattern: /\b(esporte|suplemento|suplementos|whey|creatina)\b/, prodPattern: /\b(esporte|suplemento|whey|creatina|bicicleta|esteira|halter|academia)\b/},
  {cpnPattern: /\b(livro|livros|papelaria|pet|mercado|automotivo|pneu)\b/, prodPattern: /\b(livro|kindle|hq|manga|racao|pet|pneu|automotivo|cafe|azeite)\b/},
];

export function evaluateCouponCompatibilityForProduct(
  cpn: StoreCoupon,
  opts: {
    productTitle: string;
    brand?: string;
    category?: string;
    price: number | null;
    nowMs?: number;
    deadCouponKeys?: ReadonlySet<string>;
  },
): {eligible: boolean; score: number; isSpecific: boolean} {
  const reject = {eligible: false, score: 0, isSpecific: false};
  if (!cpn.active || cpn.verificationSource !== 'google_search') return reject;
  if (opts.deadCouponKeys?.has(`${cpn.storeId}:${cpn.code.trim().toUpperCase()}`)) return reject;

  const nowMs = opts.nowMs ?? Date.now();
  if (isCouponTextExpired(`${cpn.title} ${cpn.description} ${cpn.minPurchaseLabel}`, nowMs)) {
    return reject;
  }

  const cpnText = stripAccentsLower(
    `${cpn.code} ${cpn.title} ${cpn.description} ${cpn.minPurchaseLabel} ${cpn.category}`,
  );
  const codeNorm = stripAccentsLower(cpn.code);

  if (
    codeNorm.includes('prime') ||
    /\b(1[ªa]\s*compra|primeira\s+compra|novos?\s+usu[aá]rios?|novos?\s+clientes?|somente\s+no\s+app|apenas\s+no\s+app|exclusiv[oa]\s+no\s+app|assinantes?|meli\+|amazon\s*prime|banqi|cart[aã]o\s+(?:da\s+loja|magazine|luiza|casas\s+bahia|mercado\s+pago)|clube|compre\s+e\s+retire|retire\s+na\s+loja|retirada\s+em\s+loja)\b/.test(
      cpnText,
    ) ||
    /\b(produtos?\s+selecionad[oa]s?|ofertas?\s+selecionad[oa]s?|itens?\s+selecionad[oa]s?|selecionad[oa]s|lista\s+selecionada|p[aá]gina\s+da\s+campanha)\b/.test(
      cpnText,
    )
  ) {
    return reject;
  }

  const minVal = parseMinPurchaseValue(cpnText);
  if (minVal > 0 && (opts.price === null || opts.price < minVal)) return reject;

  const maxVal = parseMaxPurchaseValue(cpnText);
  if (maxVal > 0 && (opts.price === null || opts.price > maxVal)) return reject;

  const prodHay = stripAccentsLower(`${opts.productTitle} ${opts.brand || ''} ${opts.category || ''}`);

  const couponBrands = KNOWN_BRAND_TOKENS.filter(
    (b) =>
      new RegExp(`\\b${b}\\b`, 'i').test(cpnText) ||
      ((b.length >= 4 || b === 'jbl' || b === 'ps5') && codeNorm.includes(b)),
  );
  if (couponBrands.length > 0) {
    return couponBrands.some((b) => new RegExp(`\\b${b}\\b`, 'i').test(prodHay))
      ? {eligible: true, score: 100, isSpecific: true}
      : reject;
  }

  let hasCategoryRestriction = false;
  let matchesCategory = false;
  for (const rule of COUPON_CATEGORY_CHECKS) {
    if (rule.cpnPattern.test(cpnText)) {
      hasCategoryRestriction = true;
      if (rule.prodPattern.test(prodHay)) matchesCategory = true;
    }
  }
  if (hasCategoryRestriction) {
    return matchesCategory ? {eligible: true, score: 80, isSpecific: true} : reject;
  }

  const isExplicitSitewide =
    /\b(todo\s+o\s+site|em\s+todo\s+o\s+site|site\s+inteiro|sem\s+restri[cç][oõ]es|qualquer\s+produto)\b/.test(
      cpnText,
    );
  return isExplicitSitewide ? {eligible: true, score: 60, isSpecific: false} : reject;
}

export function attachEligibleLiveCouponToDeal(
  deal: AnnouncedDeal,
  liveCoupons: StoreCoupon[],
  deadCouponKeys?: ReadonlySet<string>,
): AnnouncedDeal {
  if (deal.couponCode) return deal;
  const storeCoupons = liveCoupons.filter((c) => c.active && c.storeId === deal.storeId);
  if (storeCoupons.length === 0) return deal;

  const nowMs = Date.now();
  let bestMatch: {coupon: StoreCoupon; score: number; isSpecific: boolean} | null = null;

  for (const cpn of storeCoupons) {
    const compat = evaluateCouponCompatibilityForProduct(cpn, {
      productTitle: deal.productName,
      brand: deal.brand,
      category: deal.category,
      price: deal.announcedPrice,
      nowMs,
      deadCouponKeys,
    });
    if (compat.eligible && (!bestMatch || compat.score > bestMatch.score)) {
      bestMatch = {coupon: cpn, score: compat.score, isSpecific: compat.isSpecific};
    }
  }

  if (!bestMatch) return deal;
  const cpn = bestMatch.coupon;
  return {
    ...deal,
    couponCode: cpn.code,
    couponLabel: bestMatch.isSpecific
      ? `Cupom ${cpn.discountLabel} compatível com este produto`
      : `Cupom ${cpn.discountLabel} válido nesta loja`,
    couponRule: `${cpn.title}${
      cpn.minPurchaseLabel && cpn.minPurchaseLabel !== 'Ver regras na loja'
        ? ` · ${cpn.minPurchaseLabel}`
        : ''
    }`.slice(0, 140),
    couponIsPageActivation: false,
  };
}
