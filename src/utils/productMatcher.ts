export interface ProductSpecs {
  storage: string[];
  memory: string[];
  dimensions: string[];
  screenSize: string[];
  volume: string[];
  weight: string[];
  voltage: string[];
  btu: string[];
  power: string[];
  generation: string[];
}

export interface ProductIdentity {
  rawText: string;
  normalizedText: string;
  brand: string | null;
  primaryNoun: string | null;
  nounGroup: string | null;
  modelCodes: string[];
  modelNumbers: string[];
  variantModifiers: string[];
  specs: ProductSpecs;
  allSpecTokens: string[];
  distinctiveTokens: string[];
  isAccessory: boolean;
  accessoryType: string | null;
}

export interface ExactProductMatchEvaluation {
  isExactMatch: boolean;
  similarity: number;
  reason?: string;
}

export interface SearchQueryMatchEvaluation {
  matches: boolean;
  score: number;
  reason?: string;
}

export const STOPWORDS = new Set([
  'de', 'da', 'do', 'das', 'dos', 'para', 'pra', 'com', 'sem', 'por',
  'em', 'no', 'na', 'nos', 'nas', 'ao', 'aos', 'as', 'os', 'um', 'uma', 'uns',
  'umas', 'e', 'ou', 'o', 'a', 'que', 'se', 'mais', 'menos', 'muito', 'sobre',
  'entre', 'ate', 'desde', 'contra', 'sob', 'pelo', 'pela', 'pelos', 'pelas',
  'the', 'and', 'for', 'with', 'from', 'in', 'on', 'at', 'to', 'of', 'by',
]);

export const GENERIC_MODIFIER_WORDS = new Set([
  'novo', 'nova', 'novos', 'novas', 'original', 'oficial', 'lacrado', 'lacrada',
  'oferta', 'ofertas', 'promocao', 'promo', 'desconto', 'frete', 'gratis',
  'envio', 'imediato', 'pronta', 'entrega', 'full', 'nota', 'fiscal', 'nf',
  'nfe', 'garantia', 'barato', 'barata', 'melhor', 'preco', 'loja', 'brasil',
  'br', 'nacional', 'importado', 'importada', 'lancamento', 'exclusivo',
  'exclusiva', 'brinde', 'kit', 'combo', 'unidade', 'unidades', 'peca', 'pecas',
  'cor', 'cores', 'preto', 'preta', 'branco', 'branca', 'azul', 'vermelho',
  'vermelha', 'rosa', 'cinza', 'prata', 'dourado', 'dourada', 'verde', 'amarelo',
  'amarela', 'bege', 'marrom', 'roxo', 'roxa', 'laranja', 'grafite', 'estelar',
  'meia-noite', 'titanio', 'natural', 'inox', 'bivolt', 'gamer', 'profissional',
  'premium', 'qualidade', 'alta', 'super', 'mega', 'top', 'uso', 'diario',
  'casa', 'escritorio', 'quarto', 'sala', 'cozinha', 'banheiro', 'moderno',
  'moderna', 'lindo', 'linda', 'portatil', 'eletrico', 'eletrica', 'digital',
  'automatico', 'automatica', 'inteligente', 'smart', 'sem-fio', 'wireless',
  'bluetooth', 'usb', 'hdmi', 'led', 'rgb', 'fullhd', 'fhd', 'uhd', 'hd',
  'adulto', 'infantil', 'masculino', 'feminino', 'unissex', 'grande', 'medio',
  'pequeno', 'compacto', 'compacta', 'resistente', 'reforcado', 'reforcada',
  'industrial', 'multiuso', 'dobravel', 'ajustavel', 'regulavel', 'ergonomico',
  'ergonomica', 'confortavel',
]);

export const VARIANT_MODIFIERS = new Set([
  'pro', 'max', 'plus', 'ultra', 'mini', 'slim', 'lite', 'fe', 'se', 'ti',
  'xt', 'xtx', 'x3d', 'gt', 'gts', 'gtx', 'rtx', 'oled', 'amoled', 'qled',
  'neo', 'edge', 'fold', 'flip', 'air', 'pad', 'studio', 'anc', 'tws',
]);

const ACCESSORY_NOUNS: Record<string, string> = {
  capa: 'case',
  capinha: 'case',
  case: 'case',
  cover: 'case',
  pelicula: 'screen_protector',
  protetor: 'protector',
  pulseira: 'strap',
  bracelete: 'strap',
  alca: 'strap',
  suporte: 'mount',
  pedestal: 'mount',
  tripe: 'mount',
  adaptador: 'adapter',
  conversor: 'adapter',
  cabo: 'cable',
  extensao: 'cable',
  carregador: 'charger',
  fonte: 'power_supply',
  bateria: 'battery',
  pilha: 'battery',
  controle: 'controller',
  refil: 'refill',
  cartucho: 'cartridge',
  toner: 'cartridge',
  adesivo: 'sticker',
  skin: 'sticker',
  manual: 'manual',
  embalagem: 'packaging',
  reposicao: 'replacement_part',
  peca: 'replacement_part',
  filtro: 'filter',
  tampa: 'lid',
};

const BRAND_ALIASES: Record<string, string> = {
  apple: 'apple',
  iphone: 'apple',
  ipad: 'apple',
  macbook: 'apple',
  airpods: 'apple',
  imac: 'apple',
  samsung: 'samsung',
  galaxy: 'samsung',
  xiaomi: 'xiaomi',
  redmi: 'xiaomi',
  poco: 'xiaomi',
  pocophone: 'xiaomi',
  motorola: 'motorola',
  moto: 'motorola',
  sony: 'sony',
  playstation: 'sony',
  ps5: 'sony',
  ps4: 'sony',
  dualsense: 'sony',
  lg: 'lg',
  philips: 'philips',
  walita: 'philips',
  philco: 'philco',
  mondial: 'mondial',
  britania: 'britania',
  arno: 'arno',
  electrolux: 'electrolux',
  brastemp: 'brastemp',
  consul: 'consul',
  midea: 'midea',
  springer: 'midea',
  gree: 'gree',
  daikin: 'daikin',
  elgin: 'elgin',
  tcl: 'tcl',
  hisense: 'hisense',
  toshiba: 'toshiba',
  panasonic: 'panasonic',
  asus: 'asus',
  rog: 'asus',
  tuf: 'asus',
  acer: 'acer',
  nitro: 'acer',
  predator: 'acer',
  dell: 'dell',
  alienware: 'dell',
  lenovo: 'lenovo',
  thinkpad: 'lenovo',
  ideapad: 'lenovo',
  legion: 'lenovo',
  hp: 'hp',
  msi: 'msi',
  gigabyte: 'gigabyte',
  aorus: 'gigabyte',
  asrock: 'asrock',
  galax: 'galax',
  zotac: 'zotac',
  pny: 'pny',
  xfx: 'xfx',
  sapphire: 'sapphire',
  powercolor: 'powercolor',
  amd: 'amd',
  ryzen: 'amd',
  radeon: 'amd',
  intel: 'intel',
  nvidia: 'nvidia',
  geforce: 'nvidia',
  kingston: 'kingston',
  fury: 'kingston',
  corsair: 'corsair',
  crucial: 'crucial',
  sandisk: 'sandisk',
  wd: 'wd',
  'western-digital': 'wd',
  seagate: 'seagate',
  adata: 'adata',
  xpg: 'adata',
  redragon: 'redragon',
  logitech: 'logitech',
  razer: 'razer',
  hyperx: 'hyperx',
  steelseries: 'steelseries',
  jbl: 'jbl',
  harman: 'jbl',
  bose: 'bose',
  edifier: 'edifier',
  anker: 'anker',
  soundcore: 'anker',
  qcy: 'qcy',
  baseus: 'baseus',
  ugreen: 'ugreen',
  nintendo: 'nintendo',
  microsoft: 'microsoft',
  xbox: 'microsoft',
  stanley: 'stanley',
  tramontina: 'tramontina',
  oster: 'oster',
  cadence: 'cadence',
  wap: 'wap',
  karcher: 'karcher',
  bosch: 'bosch',
  makita: 'makita',
  dewalt: 'dewalt',
  black: 'black+decker',
  decker: 'black+decker',
  nike: 'nike',
  adidas: 'adidas',
  puma: 'puma',
  olympikus: 'olympikus',
  asics: 'asics',
  fila: 'fila',
  mizuno: 'mizuno',
  casio: 'casio',
  garmin: 'garmin',
  amazfit: 'amazfit',
  huawei: 'huawei',
  realme: 'realme',
  infinix: 'infinix',
  nothing: 'nothing',
  google: 'google',
  pixel: 'google',
  meta: 'meta',
  oculus: 'meta',
  dji: 'dji',
  gopro: 'gopro',
  canon: 'canon',
  nikon: 'nikon',
  epson: 'epson',
  brother: 'brother',
  tplink: 'tp-link',
  'tp-link': 'tp-link',
  mercusys: 'mercusys',
  intelbras: 'intelbras',
  positivo: 'positivo',
  multilaser: 'multilaser',
  multi: 'multilaser',
  vaio: 'vaio',
  aoc: 'aoc',
  benq: 'benq',
  pichau: 'pichau',
  mancer: 'mancer',
  superframe: 'superframe',
  husky: 'husky',
  madesa: 'madesa',
  kappesberg: 'kappesberg',
  bartira: 'bartira',
  politorno: 'politorno',
  itatiaia: 'itatiaia',
  colormaq: 'colormaq',
  mueller: 'mueller',
  dako: 'dako',
  fischer: 'fischer',
  suggar: 'suggar',
  lorenzetti: 'lorenzetti',
  hydra: 'hydra',
  deca: 'deca',
  docol: 'docol',
  tigre: 'tigre',
  boticario: 'boticario',
  natura: 'natura',
  eudora: 'eudora',
  lattafa: 'lattafa',
  armaf: 'armaf',
  paco: 'paco-rabanne',
  rabanne: 'paco-rabanne',
  carolina: 'carolina-herrera',
  herrera: 'carolina-herrera',
  dior: 'dior',
  chanel: 'chanel',
  lancome: 'lancome',
  calvin: 'calvin-klein',
  klein: 'calvin-klein',
  versace: 'versace',
  armani: 'armani',
  gaultier: 'jean-paul-gaultier',
  nivea: 'nivea',
  loreal: 'loreal',
  pantene: 'pantene',
  elseve: 'loreal',
  garnier: 'garnier',
  cerave: 'cerave',
  principia: 'principia',
  creamy: 'creamy',
  sallve: 'sallve',
  vichy: 'vichy',
  laroche: 'la-roche-posay',
  posay: 'la-roche-posay',
  growth: 'growth',
  max: 'max-titanium',
  titanium: 'max-titanium',
  integralmedica: 'integralmedica',
  dux: 'dux',
  pampers: 'pampers',
  huggies: 'huggies',
  nespresso: 'nespresso',
  dolce: 'dolce-gusto',
  coracoes: '3-coracoes',
};

const PRODUCT_NOUN_GROUPS: Record<string, string> = {
  // Furniture
  mesa: 'desk_table',
  escrivaninha: 'desk_table',
  bancada: 'desk_table',
  cadeira: 'chair',
  poltrona: 'chair',
  banqueta: 'stool',
  sofa: 'sofa',
  cama: 'bed',
  colchao: 'mattress',
  guarda: 'wardrobe',
  roupeiro: 'wardrobe',
  armario: 'cabinet',
  estante: 'bookshelf',
  prateleira: 'shelf',
  nicho: 'shelf',
  rack: 'tv_stand',
  painel: 'tv_panel',
  comoda: 'dresser',
  criado: 'nightstand',
  sapateira: 'shoe_rack',

  // Electronics & Computing
  smartphone: 'phone',
  celular: 'phone',
  iphone: 'phone',
  telefone: 'phone',
  tablet: 'tablet',
  ipad: 'tablet',
  kindle: 'ereader',
  notebook: 'laptop',
  laptop: 'laptop',
  macbook: 'laptop',
  chromebook: 'laptop',
  computador: 'desktop_pc',
  pc: 'desktop_pc',
  desktop: 'desktop_pc',
  imac: 'desktop_pc',
  mini: 'mini_pc',
  monitor: 'monitor',
  tv: 'tv',
  televisao: 'tv',
  televisor: 'tv',
  smartv: 'tv',
  projetor: 'projector',
  camera: 'camera',
  filmadora: 'camera',
  webcam: 'webcam',
  drone: 'drone',
  console: 'console',
  videogame: 'console',
  playstation: 'console',
  ps5: 'console',
  ps4: 'console',
  xbox: 'console',
  switch: 'console',
  jogo: 'game',
  game: 'game',
  relogio: 'watch',
  smartwatch: 'watch',
  smartband: 'watch',

  // PC Components & Peripherals
  processador: 'cpu',
  cpu: 'cpu',
  ryzen: 'cpu',
  placa: 'board_or_gpu',
  gpu: 'gpu',
  rtx: 'gpu',
  gtx: 'gpu',
  radeon: 'gpu',
  memoria: 'ram',
  ram: 'ram',
  ssd: 'storage',
  nvme: 'storage',
  hd: 'storage',
  pendrive: 'flash_drive',
  cartao: 'memory_card',
  gabinete: 'pc_case',
  cooler: 'cooler',
  watercooler: 'cooler',
  water: 'cooler',
  ventoinha: 'fan_cooler',
  fan: 'fan_cooler',
  teclado: 'keyboard',
  mouse: 'mouse',
  mousepad: 'mousepad',
  fone: 'headphones',
  headset: 'headphones',
  headphone: 'headphones',
  earbuds: 'headphones',
  airpods: 'headphones',
  microfone: 'microphone',
  caixa: 'speaker',
  soundbar: 'soundbar',
  alexa: 'smart_speaker',
  echo: 'smart_speaker',
  roteador: 'router',
  repetidor: 'repeater',
  modem: 'modem',
  impressora: 'printer',
  multifuncional: 'printer',
  scanner: 'scanner',
  nobreak: 'ups',
  filtro: 'power_strip',

  // Home Appliances
  geladeira: 'refrigerator',
  refrigerador: 'refrigerator',
  frigobar: 'minibar',
  freezer: 'freezer',
  cervejeira: 'beer_cooler',
  adega: 'wine_cooler',
  lavadora: 'washer',
  maquina: 'washer_or_machine',
  tanquinho: 'washer',
  lava: 'washer_dryer',
  secadora: 'dryer',
  microondas: 'microwave',
  micro: 'microwave',
  forno: 'oven',
  fogao: 'stove',
  cooktop: 'cooktop',
  coifa: 'range_hood',
  depurador: 'range_hood',
  fritadeira: 'airfryer',
  airfryer: 'airfryer',
  air: 'airfryer',
  cafeteira: 'coffee_maker',
  liquidificador: 'blender',
  mixer: 'mixer',
  processador_alimentos: 'food_processor',
  batedeira: 'stand_mixer',
  sanduicheira: 'sandwich_maker',
  grill: 'grill',
  torradeira: 'toaster',
  panela: 'cookware_pot',
  pipoqueira: 'popcorn_maker',
  chaleira: 'kettle',
  purificador: 'water_purifier',
  bebedouro: 'water_dispenser',
  aspirador: 'vacuum',
  robo: 'robot_vacuum',
  ferro: 'iron',
  vaporizador: 'steamer',
  ventilador: 'fan',
  circulador: 'fan',
  climatizador: 'air_cooler',
  ar: 'air_conditioner',
  condicionado: 'air_conditioner',
  split: 'air_conditioner',
  aquecedor: 'heater',
  umidificador: 'humidifier',
  desumidificador: 'dehumidifier',
  chuveiro: 'shower',
  ducha: 'shower',
  torneira: 'faucet',

  // Tools
  parafusadeira: 'drill',
  furadeira: 'drill',
  martelete: 'hammer_drill',
  serra: 'saw',
  esmerilhadeira: 'grinder',
  lixadeira: 'sander',
  lavadora_pressao: 'pressure_washer',
  compressor: 'compressor',
  maleta: 'tool_case',
  jogo_ferramentas: 'tool_set',

  // Fashion, Beauty, Health, Supplements
  tenis: 'shoes',
  sapato: 'shoes',
  bota: 'boots',
  chinelo: 'sandals',
  sandalia: 'sandals',
  camiseta: 'tshirt',
  camisa: 'shirt',
  jaqueta: 'jacket',
  moletom: 'hoodie',
  calca: 'pants',
  bermuda: 'shorts',
  mochila: 'backpack',
  bolsa: 'bag',
  mala: 'suitcase',
  oculos: 'glasses',
  perfume: 'perfume',
  colonia: 'perfume',
  deo: 'perfume',
  desodorante: 'deodorant',
  hidratante: 'moisturizer',
  creme: 'cream',
  serum: 'serum',
  protetor_solar: 'sunscreen',
  shampoo: 'shampoo',
  condicionador: 'conditioner',
  mascara: 'hair_mask',
  secador: 'hair_dryer',
  prancha: 'hair_straightener',
  chapinha: 'hair_straightener',
  modelador: 'hair_curler',
  barbeador: 'shaver',
  aparador: 'trimmer',
  depilador: 'epilator',
  escova: 'brush',
  whey: 'supplement_whey',
  creatina: 'supplement_creatine',
  pre: 'supplement_preworkout',
  vitamina: 'vitamin',
  fralda: 'diaper',
  copo: 'tumbler',
  garrafa: 'bottle',
  termica: 'thermal_container',
  bicicleta: 'bicycle',
  esteira: 'treadmill',
};

export function normalizeText(raw: string): string {
  if (!raw) return '';
  let text = String(raw)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  // Normalize common multi-word expressions and units before splitting
  text = text
    .replace(/\bair\s+fryer\b/g, 'airfryer')
    .replace(/\bmicro\s*-\s*ondas\b/g, 'microondas')
    .replace(/\bguarda\s*-\s*roupas?\b/g, 'guardaroupa')
    .replace(/\bar\s*-\s*condicionado\b/g, 'ar condicionado')
    .replace(/\bsmart\s+tv\b/g, 'smartv')
    .replace(/\bplay\s*station\s*(\d)\b/g, 'ps$1')
    .replace(/\bgta\s+vi\b/g, 'gta6')
    .replace(/\bgta\s+v\b/g, 'gta5')
    .replace(/(\d+)\s*[.,]\s*(\d{3})\s*btus?\b/g, '$1$2btu')
    .replace(/(\d{4,5})\s*btus?\b/g, '$1btu')
    .replace(/(\d+)\s*(gb|tb|mb)\b/g, '$1$2')
    .replace(/(\d+)\s*(cm|mm|ml|kg|hz|mah|w|watts)\b/g, (_m, n, u) => `${n}${u === 'watts' ? 'w' : u}`)
    .replace(/(\d+)[.,](\d+)\s*m\b/g, (_m, mPart, cmPart) => {
      const meters = parseInt(mPart, 10);
      const dec = cmPart.length === 1 ? parseInt(cmPart, 10) * 10 : parseInt(cmPart.slice(0, 2), 10);
      if (meters >= 0 && meters <= 4) {
        return `${meters * 100 + dec}cm`;
      }
      return `${mPart}.${cmPart}m`;
    })
    .replace(/(\d+(?:[.,]\d+)?)\s*(?:pol|polegadas|")\b/g, (_m, n) => `${n.replace(',', '.')}pol`)
    .replace(/(\d+(?:[.,]\d+)?)\s*(?:l|litros?)\b/g, (_m, n) => `${n.replace(',', '.')}l`)
    .replace(/\b(110|127|220)\s*(?:v|volts?)\b/g, (_m, v) => `${v === '127' ? '110' : v}v`)
    .replace(/[^a-z0-9.+/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return text;
}

export function tokenizeNormalized(normText: string): string[] {
  if (!normText) return [];
  return normText
    .split(' ')
    .map((t) => t.replace(/^[./+-]+|[./+-]+$/g, '').trim())
    .filter((t) => t.length >= 1);
}

function singularizePt(token: string): string {
  if (token.length <= 3) return token;
  if (token.endsWith('oes')) return token.slice(0, -3) + 'ao';
  if (token.endsWith('aes')) return token.slice(0, -3) + 'ao';
  if (token.endsWith('ais') && token.length > 4) return token.slice(0, -2) + 'l';
  if (token.endsWith('eis') && token.length > 4) return token.slice(0, -3) + 'el';
  if (token.endsWith('res') && token.length > 4) return token.slice(0, -2);
  if (token.endsWith('s') && !token.endsWith('ss') && !token.endsWith('us') && !token.endsWith('is')) {
    return token.slice(0, -1);
  }
  return token;
}

export function damerauLevenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  const lenA = a.length;
  const lenB = b.length;
  if (lenA === 0) return lenB;
  if (lenB === 0) return lenA;

  const dp: number[][] = Array.from({ length: lenA + 1 }, () => new Array(lenB + 1).fill(0));
  for (let i = 0; i <= lenA; i++) dp[i][0] = i;
  for (let j = 0; j <= lenB; j++) dp[0][j] = j;

  for (let i = 1; i <= lenA; i++) {
    for (let j = 1; j <= lenB; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,      // deletion
        dp[i][j - 1] + 1,      // insertion
        dp[i - 1][j - 1] + cost // substitution
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        dp[i][j] = Math.min(dp[i][j], dp[i - 2][j - 2] + 1); // transposition
      }
    }
  }
  return dp[lenA][lenB];
}

/**
 * Controlled token similarity that tolerates minor typos and singular/plural
 * while strictly blocking substring illusions (e.g. "cama" vs "camera") and
 * number/model mutations (e.g. "14" vs "15", "128gb" vs "256gb").
 */
export function tokenSimilarity(tokenA: string, tokenB: string): number {
  if (!tokenA || !tokenB) return 0;
  const a = tokenA.toLowerCase();
  const b = tokenB.toLowerCase();
  if (a === b) return 1.0;

  // Check synonym equivalence in noun groups (only for tight synonyms like airfryer <-> fritadeira, mesa <-> escrivaninha)
  const TIGHT_SYNONYMS: Record<string, string> = {
    mesa: 'desk',
    escrivaninha: 'desk',
    fritadeira: 'airfryer',
    airfryer: 'airfryer',
    celular: 'smartphone',
    smartphone: 'smartphone',
    tv: 'tv',
    smartv: 'tv',
    televisao: 'tv',
    televisor: 'tv',
    geladeira: 'refrigerator',
    refrigerador: 'refrigerator',
    notebook: 'laptop',
    laptop: 'laptop',
    fone: 'headphone',
    headset: 'headphone',
    headphone: 'headphone',
  };
  if (TIGHT_SYNONYMS[a] && TIGHT_SYNONYMS[a] === TIGHT_SYNONYMS[b]) {
    return 0.96;
  }

  // Never allow fuzzy match if either token contains digits and the digits differ!
  const digitsA = a.replace(/\D+/g, '');
  const digitsB = b.replace(/\D+/g, '');
  if ((digitsA.length > 0 || digitsB.length > 0) && digitsA !== digitsB) {
    return 0;
  }

  // Singular / plural match
  const singA = singularizePt(a);
  const singB = singularizePt(b);
  if (singA === singB && singA.length >= 3) {
    return 0.97;
  }

  // Short tokens (< 4 chars) require exact match
  const minLen = Math.min(a.length, b.length);
  const maxLen = Math.max(a.length, b.length);
  if (minLen < 4) return 0;
  if (maxLen - minLen > 2) return 0;

  // Require matching first character (or transposed first 2 characters) to avoid false friends like "cama" vs "camera" or "mesa" vs "mala"
  const sameFirstChar = a[0] === b[0];
  const transposedFirstTwo = a.length >= 2 && b.length >= 2 && a[0] === b[1] && a[1] === b[0];
  if (!sameFirstChar && !transposedFirstTwo) return 0;

  // Hard block known confusable pairs with different meanings
  if (
    (singA === 'cama' && singB.startsWith('camer')) ||
    (singB === 'cama' && singA.startsWith('camer'))
  ) {
    return 0;
  }

  const dist = damerauLevenshteinDistance(a, b);
  const maxAllowedDist = maxLen >= 7 ? 2 : 1;
  if (dist > maxAllowedDist) return 0;

  const sim = 1 - dist / maxLen;
  return sim >= 0.75 ? sim : 0;
}

export function extractProductIdentity(
  rawText: string,
  extraMeta?: { brand?: string; sku?: string; model?: string }
): ProductIdentity {
  const normalizedText = normalizeText(rawText);
  const tokens = tokenizeNormalized(normalizedText);

  const specs: ProductSpecs = {
    storage: [],
    memory: [],
    dimensions: [],
    screenSize: [],
    volume: [],
    weight: [],
    voltage: [],
    btu: [],
    power: [],
    generation: [],
  };

  let brand: string | null = null;
  if (extraMeta?.brand) {
    const normBrand = normalizeText(extraMeta.brand);
    brand = BRAND_ALIASES[normBrand] || normBrand || null;
  }

  let primaryNoun: string | null = null;
  let nounGroup: string | null = null;
  let isAccessory = false;
  let accessoryType: string | null = null;

  const modelCodes: string[] = [];
  const modelNumbers: string[] = [];
  const variantModifiers: string[] = [];
  const distinctiveTokens: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (STOPWORDS.has(tok)) continue;

    // Detect accessory keywords in the first 3 meaningful tokens (before "para"/"p/")
    if (i <= 4 && ACCESSORY_NOUNS[tok]) {
      const prevTok = i > 0 ? tokens[i - 1] : '';
      if (prevTok !== 'com' && prevTok !== 'inclui' && prevTok !== 'acompanha' && prevTok !== 'sem') {
        // Exception: "fonte" for PC power supply ("fonte 600w", "fonte atx", "fonte gamer") is a core component
        if (tok === 'fonte' && /\b(\d{3,4}w|atx|modular|80\s*plus|corsair|msi|xpg|pichau)\b/.test(normalizedText)) {
          // Not a phone charger accessory
        } else if (tok === 'caixa' && /\b(som|jbl|bluetooth|acustica|amplificada|boombox)\b/.test(normalizedText)) {
          // Speaker, not empty box
        } else {
          isAccessory = true;
          accessoryType = ACCESSORY_NOUNS[tok];
        }
      }
    }

    // Detect brand
    if (!brand && BRAND_ALIASES[tok]) {
      brand = BRAND_ALIASES[tok];
    }

    // Detect primary noun (first core product noun in title)
    const singTok = singularizePt(tok);
    const detectedNounGroup = PRODUCT_NOUN_GROUPS[tok] || PRODUCT_NOUN_GROUPS[singTok];
    if (!primaryNoun && detectedNounGroup) {
      // Avoid picking a secondary noun after "para" (e.g. "Suporte para Monitor")
      const beforeSlice = tokens.slice(0, i);
      const isAfterTargetPreposition = beforeSlice.includes('para') || beforeSlice.includes('pra');
      if (!isAfterTargetPreposition) {
        primaryNoun = singTok;
        nounGroup = detectedNounGroup;
      }
    }

    // Detect specs
    if (/^\d+(?:gb|tb)$/.test(tok)) {
      const num = parseInt(tok, 10);
      const isTb = tok.endsWith('tb');
      const nextTok = tokens[i + 1] || '';
      const prevTok = tokens[i - 1] || '';
      if (!isTb && num <= 64 && (nextTok === 'ram' || prevTok === 'ram' || nextTok === 'ddr4' || nextTok === 'ddr5')) {
        if (!specs.memory.includes(tok)) specs.memory.push(tok);
      } else if (isTb || num >= 64) {
        if (!specs.storage.includes(tok)) specs.storage.push(tok);
      } else {
        // 4GB, 8GB, 12GB, 16GB, 24GB, 32GB could be RAM or VRAM
        if (!specs.memory.includes(tok)) specs.memory.push(tok);
      }
      continue;
    }

    if (/^\d+(?:\.\d+)?cm$/.test(tok) || /^\d+mm$/.test(tok)) {
      if (!specs.dimensions.includes(tok)) specs.dimensions.push(tok);
      continue;
    }

    if (/^\d+(?:\.\d+)?pol$/.test(tok)) {
      if (!specs.screenSize.includes(tok)) specs.screenSize.push(tok);
      continue;
    }

    if (/^\d+(?:\.\d+)?(?:l|ml)$/.test(tok)) {
      if (!specs.volume.includes(tok)) specs.volume.push(tok);
      continue;
    }

    if (/^\d+(?:\.\d+)?kg$/.test(tok)) {
      if (!specs.weight.includes(tok)) specs.weight.push(tok);
      continue;
    }

    if (/^(?:110v|220v|bivolt)$/.test(tok)) {
      if (!specs.voltage.includes(tok)) specs.voltage.push(tok);
      continue;
    }

    if (/^\d{4,5}btu$/.test(tok)) {
      if (!specs.btu.includes(tok)) specs.btu.push(tok);
      continue;
    }

    if (/^\d{2,4}w$/.test(tok)) {
      if (!specs.power.includes(tok)) specs.power.push(tok);
      continue;
    }

    if (/^(?:ddr4|ddr5|am4|am5|4g|5g|wifi6)$/.test(tok)) {
      if (!specs.generation.includes(tok)) specs.generation.push(tok);
      continue;
    }

    if (VARIANT_MODIFIERS.has(tok)) {
      if (!variantModifiers.includes(tok)) variantModifiers.push(tok);
    }

    // Alphanumeric model codes (e.g., s24, a55, g502, 5800x3d, i5-13400f, wh-1000xm5, ps5, rtx4060)
    const hasLetter = /[a-z]/.test(tok);
    const hasDigit = /\d/.test(tok);
    if (hasLetter && hasDigit && tok.length >= 2) {
      if (!modelCodes.includes(tok)) modelCodes.push(tok);
      if (!distinctiveTokens.includes(tok)) distinctiveTokens.push(tok);
      continue;
    }

    // Pure numeric model identifiers (e.g. iPhone "15", Ryzen 7 "5700", RTX "4060", "3060")
    if (/^\d{1,5}$/.test(tok)) {
      if (!modelNumbers.includes(tok)) modelNumbers.push(tok);
      if (!distinctiveTokens.includes(tok)) distinctiveTokens.push(tok);
      continue;
    }

    if (!GENERIC_MODIFIER_WORDS.has(tok) && !GENERIC_MODIFIER_WORDS.has(singTok) && tok.length >= 2) {
      if (!distinctiveTokens.includes(tok)) {
        distinctiveTokens.push(tok);
      }
    }
  }

  if (extraMeta?.sku) {
    const normSku = normalizeText(extraMeta.sku).replace(/\s+/g, '');
    if (normSku && normSku.length >= 3 && !modelCodes.includes(normSku)) {
      modelCodes.push(normSku);
    }
  }
  if (extraMeta?.model) {
    const normModelTokens = tokenizeNormalized(normalizeText(extraMeta.model));
    for (const mt of normModelTokens) {
      if (mt.length >= 2 && !STOPWORDS.has(mt) && !modelCodes.includes(mt)) {
        modelCodes.push(mt);
      }
    }
  }

  const allSpecTokens = [
    ...specs.storage,
    ...specs.memory,
    ...specs.dimensions,
    ...specs.screenSize,
    ...specs.volume,
    ...specs.weight,
    ...specs.voltage,
    ...specs.btu,
    ...specs.power,
    ...specs.generation,
  ];

  return {
    rawText,
    normalizedText,
    brand,
    primaryNoun,
    nounGroup,
    modelCodes,
    modelNumbers,
    variantModifiers,
    specs,
    allSpecTokens,
    distinctiveTokens,
    isAccessory,
    accessoryType,
  };
}

function hasAnyConflictInSpecArray(sourceSpecs: string[], candidateSpecs: string[], requirePresence: boolean): boolean {
  if (sourceSpecs.length === 0) return false;
  if (candidateSpecs.length === 0) {
    return requirePresence;
  }
  // Every spec in sourceSpecs should appear in candidateSpecs
  for (const s of sourceSpecs) {
    if (!candidateSpecs.includes(s)) {
      return true;
    }
  }
  return false;
}

/**
 * Strict exact-product verification for the Comparador de Links.
 * Ensures two product titles refer to the exact same product (same category/head noun,
 * brand, model code/generation, variant tier, and key specifications).
 */
export function evaluateExactProductMatch(
  sourceInput: string | ProductIdentity,
  candidateInput: string | ProductIdentity,
  extraSourceMeta?: { brand?: string; sku?: string; model?: string }
): ExactProductMatchEvaluation {
  const src = typeof sourceInput === 'string'
    ? extractProductIdentity(sourceInput, extraSourceMeta)
    : sourceInput;
  const cand = typeof candidateInput === 'string'
    ? extractProductIdentity(candidateInput)
    : candidateInput;

  if (!src.normalizedText || !cand.normalizedText) {
    return { isExactMatch: false, similarity: 0, reason: 'empty_title' };
  }

  // 1. Block accessories if source is not an accessory (and vice-versa)
  if (src.isAccessory !== cand.isAccessory) {
    return { isExactMatch: false, similarity: 0, reason: 'accessory_mismatch' };
  }
  if (src.isAccessory && cand.isAccessory && src.accessoryType !== cand.accessoryType) {
    return { isExactMatch: false, similarity: 0, reason: 'accessory_type_mismatch' };
  }

  // 2. Primary Noun / Category Group compatibility (e.g., "mesa" MUST NOT match "camera", "cadeira", etc.)
  if (src.nounGroup && cand.nounGroup && src.nounGroup !== cand.nounGroup) {
    return { isExactMatch: false, similarity: 0, reason: `category_conflict:${src.nounGroup}_vs_${cand.nounGroup}` };
  }
  if (src.primaryNoun && !cand.nounGroup) {
    // Source has a known primary product noun (e.g. "mesa"), candidate must contain that noun or a tight synonym
    const candTokens = tokenizeNormalized(cand.normalizedText);
    const hasPrimaryNoun = candTokens.some((ct) => tokenSimilarity(src.primaryNoun!, ct) >= 0.85);
    if (!hasPrimaryNoun) {
      return { isExactMatch: false, similarity: 0, reason: `missing_primary_noun:${src.primaryNoun}` };
    }
  }

  // 3. Brand match
  if (src.brand && cand.brand && src.brand !== cand.brand) {
    return { isExactMatch: false, similarity: 0, reason: `brand_conflict:${src.brand}_vs_${cand.brand}` };
  }
  if (src.brand && !cand.brand) {
    // Check if candidate contains the brand token with typo tolerance
    const candTokens = tokenizeNormalized(cand.normalizedText);
    const hasBrandFuzzy = candTokens.some((ct) => tokenSimilarity(src.brand!, ct) >= 0.85);
    if (!hasBrandFuzzy) {
      return { isExactMatch: false, similarity: 0, reason: `missing_brand:${src.brand}` };
    }
  }

  // 4. Alphanumeric Model Codes (e.g., "s24", "a55", "5800x3d", "g502", "rtx4060")
  const candNorm = cand.normalizedText;
  const candTokens = tokenizeNormalized(candNorm);
  for (const code of src.modelCodes) {
    // Ignore internal Mercado Livre / store listing IDs like mlb12345678
    if (/^mlb\d+$/i.test(code)) continue;
    const exactCodeMatch = candTokens.includes(code) || candNorm.includes(code);
    if (!exactCodeMatch) {
      return { isExactMatch: false, similarity: 0, reason: `missing_model_code:${code}` };
    }
  }

  // 5. Pure Model Numbers (e.g., iPhone "15" vs "14" or "16", RTX "4060" vs "4070")
  for (const num of src.modelNumbers) {
    if (!cand.modelNumbers.includes(num) && !candTokens.includes(num)) {
      return { isExactMatch: false, similarity: 0, reason: `missing_model_number:${num}` };
    }
  }
  // Also reject if candidate introduces a conflicting 1-4 digit model number for phones/GPUs/CPUs/consoles
  if (src.modelNumbers.length > 0 && cand.modelNumbers.length > 0) {
    for (const candNum of cand.modelNumbers) {
      if (!src.modelNumbers.includes(candNum)) {
        // Check if this number is a core generation/model number (11-26 for phones, 1000-9999 for CPUs/GPUs)
        const n = parseInt(candNum, 10);
        if ((n >= 11 && n <= 26) || (n >= 1000 && n <= 9999)) {
          return { isExactMatch: false, similarity: 0, reason: `conflicting_model_number:${candNum}` };
        }
      }
    }
  }

  // 6. Variant Modifiers (Pro, Max, Plus, Ultra, FE, Mini, Slim, Ti, X3D) must not conflict
  const STRICT_TIER_VARIANTS = ['pro', 'max', 'plus', 'ultra', 'fe', 'mini', 'slim', 'lite', 'ti', 'x3d', 'oled'];
  for (const mod of STRICT_TIER_VARIANTS) {
    const inSrc = src.variantModifiers.includes(mod);
    const inCand = cand.variantModifiers.includes(mod);
    if (inSrc !== inCand) {
      return { isExactMatch: false, similarity: 0, reason: `variant_tier_mismatch:${mod}` };
    }
  }

  // 7. Key Technical Specifications (Storage, Dimensions, Screen Size, Volume, Weight, BTU)
  if (hasAnyConflictInSpecArray(src.specs.storage, cand.specs.storage, true)) {
    return { isExactMatch: false, similarity: 0, reason: 'storage_mismatch' };
  }
  if (hasAnyConflictInSpecArray(src.specs.btu, cand.specs.btu, true)) {
    return { isExactMatch: false, similarity: 0, reason: 'btu_mismatch' };
  }
  if (hasAnyConflictInSpecArray(src.specs.screenSize, cand.specs.screenSize, true)) {
    return { isExactMatch: false, similarity: 0, reason: 'screen_size_mismatch' };
  }
  if (hasAnyConflictInSpecArray(src.specs.dimensions, cand.specs.dimensions, true)) {
    return { isExactMatch: false, similarity: 0, reason: 'dimension_mismatch' };
  }
  if (hasAnyConflictInSpecArray(src.specs.volume, cand.specs.volume, false)) {
    return { isExactMatch: false, similarity: 0, reason: 'volume_mismatch' };
  }
  if (hasAnyConflictInSpecArray(src.specs.weight, cand.specs.weight, false)) {
    return { isExactMatch: false, similarity: 0, reason: 'weight_mismatch' };
  }
  if (hasAnyConflictInSpecArray(src.specs.memory, cand.specs.memory, false)) {
    return { isExactMatch: false, similarity: 0, reason: 'memory_mismatch' };
  }
  if (
    src.specs.voltage.length === 1 &&
    cand.specs.voltage.length === 1 &&
    src.specs.voltage[0] !== 'bivolt' &&
    cand.specs.voltage[0] !== 'bivolt' &&
    src.specs.voltage[0] !== cand.specs.voltage[0]
  ) {
    return { isExactMatch: false, similarity: 0, reason: 'voltage_mismatch' };
  }

  // 8. Calculate token-level identity similarity across distinctive tokens
  const srcCoreTokens = src.distinctiveTokens.filter((t) => ! /^mlb\d+$/i.test(t));
  const candCoreTokens = cand.distinctiveTokens.filter((t) => ! /^mlb\d+$/i.test(t));

  if (srcCoreTokens.length === 0) {
    return { isExactMatch: false, similarity: 0, reason: 'no_distinctive_tokens' };
  }

  let matchedWeight = 0;
  let totalWeight = 0;
  let matchedCount = 0;

  for (let i = 0; i < srcCoreTokens.length; i++) {
    const sTok = srcCoreTokens[i];
    // Give higher weight to brand, primary noun, model codes, and earlier tokens
    const isHighPriority =
      sTok === src.brand ||
      singularizePt(sTok) === src.primaryNoun ||
      src.modelCodes.includes(sTok) ||
      src.modelNumbers.includes(sTok) ||
      i < 4;
    const weight = isHighPriority ? 2.0 : 1.0;
    totalWeight += weight;

    let bestTokSim = 0;
    for (const cTok of [...candCoreTokens, ...cand.allSpecTokens]) {
      const sim = tokenSimilarity(sTok, cTok);
      if (sim > bestTokSim) bestTokSim = sim;
      if (bestTokSim === 1) break;
    }

    if (bestTokSim >= 0.78) {
      matchedWeight += weight * bestTokSim;
      matchedCount++;
    }
  }

  // First 2 distinctive tokens of the source product (usually Product Type + Brand or Brand + Model) MUST match
  const criticalHeadTokens = srcCoreTokens.slice(0, Math.min(2, srcCoreTokens.length));
  for (const headTok of criticalHeadTokens) {
    const hasHeadMatch = [...candCoreTokens, ...cand.allSpecTokens].some(
      (cTok) => tokenSimilarity(headTok, cTok) >= 0.80
    );
    if (!hasHeadMatch) {
      return { isExactMatch: false, similarity: totalWeight > 0 ? matchedWeight / totalWeight : 0, reason: `missing_head_token:${headTok}` };
    }
  }

  const coverage = totalWeight > 0 ? matchedWeight / totalWeight : 0;
  const minRequiredCoverage = srcCoreTokens.length <= 3 ? 0.85 : 0.76;

  if (coverage < minRequiredCoverage) {
    return { isExactMatch: false, similarity: coverage, reason: 'low_token_similarity' };
  }

  return {
    isExactMatch: true,
    similarity: Math.min(1, Number(coverage.toFixed(3))),
  };
}

/**
 * High-precision search matcher for the Campo de Pesquisa (minimum similarity >= 0.75).
 * - Prioritizes Brand + Model + Primary Noun.
 * - Requires all primary search terms (or >= 80% for long 5+ word queries) to be present with controlled typo tolerance.
 * - Blocks single generic words (e.g. "preto", "novo", "gamer", "original", "oferta") and substring false positives ("cama" != "camera").
 */
export function evaluateSearchQueryMatch(
  rawQuery: string,
  candidate: {
    title: string;
    brand?: string | null;
    category?: string | null;
    sku?: string | null;
  },
  minSimilarity = 0.75
): SearchQueryMatchEvaluation {
  const normQuery = normalizeText(rawQuery);
  if (!normQuery) {
    return { matches: true, score: 1.0 };
  }

  const rawQueryTokens = tokenizeNormalized(normQuery).filter((t) => !STOPWORDS.has(t));
  if (rawQueryTokens.length === 0) {
    return { matches: false, score: 0, reason: 'only_stopwords' };
  }

  // Block queries or matches that consist ONLY of 1 generic modifier word (e.g. "preto", "gamer", "novo", "oferta", "kit")
  const nonGenericQueryTokens = rawQueryTokens.filter(
    (t) => !GENERIC_MODIFIER_WORDS.has(t) && !GENERIC_MODIFIER_WORDS.has(singularizePt(t))
  );
  if (rawQueryTokens.length === 1 && nonGenericQueryTokens.length === 0) {
    return { matches: false, score: 0, reason: 'single_generic_word_blocked' };
  }

  const queryIdentity = extractProductIdentity(rawQuery);
  const candidateCombinedText = [
    candidate.title || '',
    candidate.brand || '',
    candidate.sku || '',
  ]
    .filter(Boolean)
    .join(' ');

  const candIdentity = extractProductIdentity(candidateCombinedText, {
    brand: candidate.brand || undefined,
    sku: candidate.sku || undefined,
  });

  const candNorm = candIdentity.normalizedText;
  const candTokens = tokenizeNormalized(candNorm);
  if (candTokens.length === 0) {
    return { matches: false, score: 0, reason: 'empty_candidate' };
  }

  // 1. If the query specifies a primary product category/noun (e.g., "mesa", "iphone", "cadeira", "ps5"),
  // block candidates whose primary noun belongs to a conflicting category or is an accessory (when query is not an accessory)
  if (!queryIdentity.isAccessory && candIdentity.isAccessory) {
    return { matches: false, score: 0, reason: 'candidate_is_accessory' };
  }
  if (
    queryIdentity.nounGroup &&
    candIdentity.nounGroup &&
    queryIdentity.nounGroup !== candIdentity.nounGroup
  ) {
    return { matches: false, score: 0, reason: `category_mismatch:${queryIdentity.nounGroup}_vs_${candIdentity.nounGroup}` };
  }

  // 2. If query specifies a brand, candidate MUST match that brand
  if (queryIdentity.brand) {
    const brandMatches =
      candIdentity.brand === queryIdentity.brand ||
      candTokens.some((ct) => tokenSimilarity(queryIdentity.brand!, ct) >= 0.82);
    if (!brandMatches) {
      return { matches: false, score: 0, reason: `missing_query_brand:${queryIdentity.brand}` };
    }
  }

  // 3. Every model code, number, and technical spec in the query MUST match in the candidate
  for (const code of queryIdentity.modelCodes) {
    const codeFound =
      candTokens.includes(code) ||
      candIdentity.modelCodes.includes(code) ||
      candTokens.some((ct) => tokenSimilarity(code, ct) >= 0.85);
    if (!codeFound) {
      return { matches: false, score: 0, reason: `missing_query_model_code:${code}` };
    }
  }

  for (const num of queryIdentity.modelNumbers) {
    if (!candTokens.includes(num) && !candIdentity.modelNumbers.includes(num)) {
      return { matches: false, score: 0, reason: `missing_query_number:${num}` };
    }
  }

  for (const specTok of queryIdentity.allSpecTokens) {
    if (!candIdentity.allSpecTokens.includes(specTok) && !candTokens.includes(specTok)) {
      return { matches: false, score: 0, reason: `missing_query_spec:${specTok}` };
    }
  }

  // Check variant modifiers in query (e.g., if user searches "iPhone 15 Pro", must have "Pro"; if user searches "iPhone 15", still allow or prefer exact, wait: if user explicitly typed "pro"/"max"/"ultra"/"ti", require it!)
  for (const mod of queryIdentity.variantModifiers) {
    if (!candIdentity.variantModifiers.includes(mod) && !candTokens.includes(mod)) {
      return { matches: false, score: 0, reason: `missing_query_variant:${mod}` };
    }
  }

  // 4. Token-by-token precision matching with controlled fuzzy matching
  let weightedScoreSum = 0;
  let totalWeight = 0;
  let matchedCoreTokens = 0;
  let matchedDistinctiveNonGeneric = 0;

  for (let i = 0; i < rawQueryTokens.length; i++) {
    const qTok = rawQueryTokens[i];
    const isGeneric = GENERIC_MODIFIER_WORDS.has(qTok) || GENERIC_MODIFIER_WORDS.has(singularizePt(qTok));
    const isModelOrBrand =
      qTok === queryIdentity.brand ||
      queryIdentity.modelCodes.includes(qTok) ||
      queryIdentity.modelNumbers.includes(qTok) ||
      queryIdentity.allSpecTokens.includes(qTok);
    const isHeadNoun = singularizePt(qTok) === queryIdentity.primaryNoun || i === 0;

    const weight = isModelOrBrand ? 2.5 : isHeadNoun ? 2.0 : isGeneric ? 0.6 : 1.5;
    totalWeight += weight;

    let bestSim = 0;
    for (const cTok of candTokens) {
      const sim = tokenSimilarity(qTok, cTok);
      if (sim > bestSim) bestSim = sim;
      if (bestSim === 1.0) break;
    }

    if (bestSim >= 0.75) {
      weightedScoreSum += weight * bestSim;
      matchedCoreTokens++;
      if (!isGeneric) {
        matchedDistinctiveNonGeneric++;
      }
    } else if (!isGeneric) {
      // If a core distinctive search term is completely missing in a 1-3 word query, reject immediately
      if (nonGenericQueryTokens.length <= 3) {
        return { matches: false, score: 0, reason: `missing_core_term:${qTok}` };
      }
    }
  }

  // Block results that matched ONLY generic words and 0 distinctive words
  if (nonGenericQueryTokens.length > 0 && matchedDistinctiveNonGeneric === 0) {
    return { matches: false, score: 0, reason: 'only_generic_words_matched' };
  }

  // Block results that matched only 1 generic/isolated word when the user searched for multiple terms
  if (nonGenericQueryTokens.length >= 2 && matchedDistinctiveNonGeneric < 2) {
    return { matches: false, score: 0, reason: 'single_word_match_blocked' };
  }

  // For 4+ core tokens, require at least 80% of distinctive tokens to match
  if (
    nonGenericQueryTokens.length >= 4 &&
    matchedDistinctiveNonGeneric / nonGenericQueryTokens.length < 0.8
  ) {
    return { matches: false, score: 0, reason: 'insufficient_core_term_coverage' };
  }

  const baseSimilarity = totalWeight > 0 ? weightedScoreSum / totalWeight : 0;

  // Small phrase/order bonus if normalized candidate contains the normalized query phrase directly
  const phraseBonus = candNorm.includes(normQuery) ? 0.05 : 0;
  const finalScore = Math.min(1, Number((baseSimilarity + phraseBonus).toFixed(3)));

  if (finalScore < minSimilarity) {
    return { matches: false, score: finalScore, reason: 'below_similarity_threshold' };
  }

  return {
    matches: true,
    score: finalScore,
  };
}
