import type {ParsedTelegramRule, StoreConfig} from '../src/types.ts';

/**
 * Pure parser for migrating Telegram bot JSON rules, slash-commands, or price lists into radar monitors.
 */
export function parseTelegramMigrationPayload(
  rawInput: string,
  stores: StoreConfig[],
): ParsedTelegramRule[] {
  const trimmed = rawInput.trim();
  if (!trimmed) return [];

  const availableIds = stores.map((s) => s.id);
  const resolveStoreIds = (input?: string[] | string): string[] => {
    if (!input) return availableIds.slice(0, 4);
    const list = Array.isArray(input) ? input : String(input).split(/[,;|/\s]+/);
    const matched = list
      .map((item) => item.toLowerCase().trim())
      .map((item) => {
        if (item.includes('amaz')) return 'amazon';
        if (item.includes('ml') || item.includes('mercado')) return 'mercadolivre';
        if (item.includes('kabum')) return 'kabum';
        if (item.includes('magalu') || item.includes('magazine')) return 'magalu';
        if (item.includes('shopee')) return 'shopee';
        if (item.includes('bahia')) return 'casasbahia';
        const custom = stores.find((s) => s.id === item || s.name.toLowerCase().includes(item));
        return custom ? custom.id : '';
      })
      .filter(Boolean);
    return matched.length > 0 ? Array.from(new Set(matched)) : availableIds.slice(0, 4);
  };

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const arr = Array.isArray(parsed)
      ? parsed
      : typeof parsed === 'object' && parsed !== null
        ? ((parsed as Record<string, unknown>).rules ||
            (parsed as Record<string, unknown>).products ||
            (parsed as Record<string, unknown>).alerts ||
            (parsed as Record<string, unknown>).monitors ||
            [parsed])
        : [];

    if (Array.isArray(arr) && arr.length > 0) {
      const results: ParsedTelegramRule[] = [];
      for (const item of arr) {
        if (typeof item !== 'object' || item === null) continue;
        const rec = item as Record<string, unknown>;
        const name = String(rec.name || rec.product || rec.produto || rec.keyword || rec.title || '').trim();
        if (!name) continue;
        const maxPrice = Number(rec.max_price || rec.targetMaxPrice || rec.preco_max || rec.max || rec.price || 2000);
        const minPrice = Number(rec.min_price || rec.targetMinPrice || rec.preco_min || rec.min || Math.round(maxPrice * 0.72));
        const minDiscount = Number(rec.min_discount || rec.desconto || rec.minDiscountPercent || 10);
        const category = String(rec.category || rec.categoria || 'Importado Telegram');
        const storeIds = resolveStoreIds((rec.stores || rec.lojas || rec.retailers) as string[] | string | undefined);
        results.push({
          name,
          category,
          targetMinPrice: Number.isFinite(minPrice) && minPrice > 0 ? Math.round(minPrice) : 500,
          targetMaxPrice: Number.isFinite(maxPrice) && maxPrice > 0 ? Math.round(maxPrice) : 2000,
          minDiscountPercent: Number.isFinite(minDiscount) ? minDiscount : 10,
          storeIds,
          sourceFormat: 'JSON Telegram Bot',
        });
      }
      if (results.length > 0) return results;
    }
  } catch {
    // Fall through to command / line parser
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('//'));

  const rules: ParsedTelegramRule[] = [];
  for (const line of lines) {
    const cleaned = line.replace(/^\/(monitorar|add|watch|alert|promo|track)\s+/i, '').trim();
    const rangeMatch = cleaned.match(/(\d{2,6}(?:[.,]\d{1,2})?)\s*[-a–]\s*(\d{2,6}(?:[.,]\d{1,2})?)/);
    const singlePriceMatch = cleaned.match(/(?:R\$\s*|<=?\s*|ate\s+|até\s+)(\d{2,6})/i);

    if (rangeMatch || singlePriceMatch || line.includes('|')) {
      const parts = cleaned.split('|').map((p) => p.trim());
      let name = parts[0] || cleaned;
      let minP = 1250;
      let maxP = 1800;
      let storePart = parts[2] || '';

      if (rangeMatch) {
        minP = Math.round(Number(rangeMatch[1].replace(',', '.')));
        maxP = Math.round(Number(rangeMatch[2].replace(',', '.')));
        if (parts.length === 1) {
          name = cleaned.slice(0, rangeMatch.index).trim();
          storePart = cleaned.slice((rangeMatch.index || 0) + rangeMatch[0].length).trim();
        }
      } else if (singlePriceMatch) {
        maxP = Math.round(Number(singlePriceMatch[1]));
        minP = Math.round(maxP * 0.72);
        if (parts.length === 1) {
          name = cleaned.slice(0, singlePriceMatch.index).trim();
          storePart = cleaned.slice((singlePriceMatch.index || 0) + singlePriceMatch[0].length).trim();
        }
      }

      name = name.replace(/["'{}[\]]/g, '').trim();
      if (name.length >= 2) {
        rules.push({
          name,
          category: 'Migrado do Telegram',
          targetMinPrice: Math.min(minP, maxP),
          targetMaxPrice: Math.max(minP, maxP),
          minDiscountPercent: 10,
          storeIds: resolveStoreIds(storePart),
          sourceFormat: line.startsWith('/') ? 'Comando Telegram' : 'Script / Lista',
        });
      }
    }
  }

  return rules;
}
