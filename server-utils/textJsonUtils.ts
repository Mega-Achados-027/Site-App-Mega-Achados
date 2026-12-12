/**
 * Shared pure text, HTML entity, and balanced JSON extraction helpers.
 * Keeps string normalization DRY across server modules.
 */

export function stripAccentsLower(input: string): string {
  return String(input || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
}

export function stripHtmlTags(input: string): string {
  return decodeHtmlEntities(input.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractBalancedJson(
  source: string,
  startIndex = 0,
  expectedOpen?: '{' | '[',
): string | null {
  let idx = startIndex;
  while (idx < source.length) {
    const ch = source[idx];
    if (expectedOpen) {
      if (ch === expectedOpen) break;
    } else if (ch === '{' || ch === '[') {
      break;
    }
    idx++;
  }
  if (idx >= source.length) return null;

  const openChar = source[idx];
  const closeChar = openChar === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = idx; i < source.length; i++) {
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
    } else if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        return source.slice(idx, i + 1);
      }
    }
  }
  return null;
}

export function parseFirstBalancedJsonObject<T>(rawText: string): T | null {
  let cursor = 0;
  while (cursor < rawText.length) {
    const bracePos = rawText.indexOf('{', cursor);
    if (bracePos === -1) return null;
    const candidate = extractBalancedJson(rawText, bracePos, '{');
    if (!candidate) return null;
    try {
      return JSON.parse(candidate) as T;
    } catch {
      cursor = bracePos + 1;
    }
  }
  return null;
}
