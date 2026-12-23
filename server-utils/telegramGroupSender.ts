import type {BotConfig} from '../src/types.ts';
import {formatBrasiliaTimestamp} from './whatsappDirect.ts';

export interface TelegramSendResult {
  ok: boolean;
  errorCode?: number;
  description?: string;
  messageId?: number;
  chatTitle?: string;
  withImage?: boolean;
  detail: string;
}

const INVISIBLE_CHARS_RE = /[\u200B-\u200D\uFEFF\r\n\t]/g;
const NUMERIC_CHAT_ID_RE = /^-?\d{4,20}$/;
const PUBLIC_USERNAME_CHAT_ID_RE = /^@[A-Za-z0-9_]{3,64}$/;

/**
 * Strips leading/trailing whitespace, line breaks, and zero-width characters
 * from a Telegram Bot API token before persisting or calling api.telegram.org.
 */
export function sanitizeTelegramToken(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(INVISIBLE_CHARS_RE, '').trim().slice(0, 200);
}

/**
 * Cleans a Telegram chat_id while strictly preserving negative numeric IDs
 * (e.g. "-1004466946331") and public channel handles (e.g. "@megaachados027").
 */
export function sanitizeTelegramChatId(raw: unknown): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return String(Math.trunc(raw));
  }
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(INVISIBLE_CHARS_RE, '').trim();
  if (!cleaned) return '';

  // Allow pasting t.me/channel links and normalize to @channel
  const tmeMatch = cleaned.match(/^https?:\/\/(?:t\.me|telegram\.me)\/([A-Za-z0-9_]{3,64})\/?$/i);
  if (tmeMatch?.[1]) {
    return `@${tmeMatch[1]}`;
  }

  return cleaned.slice(0, 120);
}

export function validateTelegramChatId(chatId: string): {valid: boolean; error?: string} {
  if (!chatId) {
    return {
      valid: false,
      error: 'ID do grupo/canal (chat_id) não informado. Informe um ID numérico (ex: -1004466946331) ou @usuario.',
    };
  }
  if (/\s/.test(chatId)) {
    return {
      valid: false,
      error: `ID do Grupo/Canal inválido ("${chatId}"): não pode conter espaços. Informe apenas um ID numérico (ex: -1004466946331) ou @usuario começando com @.`,
    };
  }
  if (NUMERIC_CHAT_ID_RE.test(chatId) || PUBLIC_USERNAME_CHAT_ID_RE.test(chatId)) {
    return {valid: true};
  }
  return {
    valid: false,
    error: `ID do Grupo/Canal inválido ("${chatId}"). Aceito apenas ID numérico (ex: -1004466946331) ou @usuario começando com @ sem espaços (verifique se o preenchimento automático do navegador não alterou o campo).`,
  };
}

/**
 * Returns a client-safe copy of BotConfig with raw Telegram credentials removed
 * and telegramBotTokenConfigured accurately computed.
 */
export function sanitizeBotConfigForClient(botConfig: BotConfig): BotConfig {
  const hasToken =
    sanitizeTelegramToken(botConfig.telegramBotToken).length > 0 ||
    (botConfig.telegramBotToken === undefined && Boolean(botConfig.telegramBotTokenConfigured));
  const {telegramBotToken: _removed, ...rest} = botConfig;
  return {
    ...rest,
    telegramGroupEnabled: Boolean(botConfig.telegramGroupEnabled),
    telegramBotTokenConfigured: hasToken,
    telegramChatId: sanitizeTelegramChatId(botConfig.telegramChatId),
    telegramGroupName: String(botConfig.telegramGroupName || '').trim().slice(0, 100),
  };
}

export function isTelegramGroupReady(botConfig: BotConfig): boolean {
  if (!botConfig.telegramGroupEnabled) return false;
  const token = sanitizeTelegramToken(botConfig.telegramBotToken);
  const chatId = sanitizeTelegramChatId(botConfig.telegramChatId);
  return Boolean(token && validateTelegramChatId(chatId).valid);
}

interface TelegramApiResponse {
  ok?: boolean;
  error_code?: number;
  description?: string;
  result?: {
    message_id?: number;
    chat?: {
      id?: number;
      title?: string;
      username?: string;
    };
  };
}

async function parseTelegramResponse(
  resp: Response,
  contextLabel: string,
): Promise<TelegramSendResult> {
  let rawText = '';
  let parsed: TelegramApiResponse | null = null;
  try {
    rawText = await resp.text();
    parsed = rawText ? (JSON.parse(rawText) as TelegramApiResponse) : null;
  } catch {
    parsed = null;
  }

  if (resp.ok && parsed?.ok) {
    const messageId = parsed.result?.message_id;
    const chatTitle =
      parsed.result?.chat?.title ||
      (parsed.result?.chat?.username ? `@${parsed.result.chat.username}` : undefined);
    const targetSuffix = chatTitle ? ` em "${chatTitle}"` : '';
    const idSuffix = messageId ? ` (msg #${messageId})` : '';
    return {
      ok: true,
      messageId,
      chatTitle,
      detail: `Enviado no Telegram${targetSuffix}${idSuffix}.`,
    };
  }

  const errorCode = parsed?.error_code ?? resp.status;
  const description = (
    parsed?.description ||
    rawText.slice(0, 240) ||
    resp.statusText ||
    'Erro desconhecido na API do Telegram'
  ).trim();

  const detail = `Erro da API do Telegram (${errorCode}): ${description}`;
  console.warn(`[${formatBrasiliaTimestamp()}] [Telegram:${contextLabel}] ${detail}`);
  return {
    ok: false,
    errorCode,
    description,
    detail,
  };
}

export async function sendTelegramMessage(opts: {
  botToken: string;
  chatId: string;
  text: string;
  imageUrl?: string | null;
  imageBuffer?: Buffer | null;
  imageMimetype?: string | null;
  disableWebPagePreview?: boolean;
  contextLabel?: string;
}): Promise<TelegramSendResult> {
  const token = sanitizeTelegramToken(opts.botToken);
  if (!token) {
    return {
      ok: false,
      errorCode: 400,
      description: 'Token não informado',
      detail: 'Token não informado. Cole o token do @BotFather ou salve um token antes de enviar.',
    };
  }

  const chatId = sanitizeTelegramChatId(opts.chatId);
  const chatCheck = validateTelegramChatId(chatId);
  if (!chatCheck.valid) {
    return {
      ok: false,
      errorCode: 400,
      description: chatCheck.error || 'chat_id inválido',
      detail: chatCheck.error || 'chat_id inválido.',
    };
  }

  const text = String(opts.text || '').trim();
  if (!text) {
    return {
      ok: false,
      errorCode: 400,
      description: 'Mensagem vazia',
      detail: 'Mensagem vazia para envio no Telegram.',
    };
  }

  if (/[\s/?#\\]/.test(token)) {
    return {
      ok: false,
      errorCode: 400,
      description: 'Token com caracteres inválidos',
      detail:
        'Token do bot do Telegram contém caracteres inválidos. Copie exatamente o token fornecido pelo @BotFather (formato 123456789:AAH...).',
    };
  }

  const label = opts.contextLabel || 'sendMessage';
  const apiBase = `https://api.telegram.org/bot${token}`;
  const hasImage = Boolean(
    (opts.imageBuffer && opts.imageBuffer.length > 0) ||
      (opts.imageUrl && /^https?:\/\//i.test(opts.imageUrl.trim())),
  );

  // When an offer has an image and caption fits Telegram's 1024-char limit, try sendPhoto without parse_mode.
  // If sendPhoto fails (e.g. image blocked by store CDN), fall back to plain sendMessage so the offer still goes out.
  if (hasImage && text.length <= 1024) {
    try {
      let photoResp: Response;
      if (opts.imageBuffer && opts.imageBuffer.length > 0) {
        const form = new FormData();
        form.append('chat_id', chatId);
        form.append('caption', text);
        const mime = opts.imageMimetype || 'image/jpeg';
        const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg';
        const blob = new Blob([new Uint8Array(opts.imageBuffer)], {type: mime});
        form.append('photo', blob, `oferta.${ext}`);
        photoResp = await fetch(`${apiBase}/sendPhoto`, {
          method: 'POST',
          signal: AbortSignal.timeout(12_000),
          body: form,
        });
      } else {
        photoResp = await fetch(`${apiBase}/sendPhoto`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          signal: AbortSignal.timeout(12_000),
          body: JSON.stringify({
            chat_id: chatId,
            photo: opts.imageUrl!.trim(),
            caption: text,
          }),
        });
      }
      const photoResult = await parseTelegramResponse(photoResp, `${label}:sendPhoto`);
      if (photoResult.ok) {
        return {...photoResult, withImage: true};
      }
      // For auth/permission/chat errors, do NOT mask with a second request — return exact Telegram error immediately
      if (photoResult.errorCode === 401 || photoResult.errorCode === 403) {
        return photoResult;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[${formatBrasiliaTimestamp()}] [Telegram:${label}:sendPhoto] Falha ao enviar imagem, tentando texto: ${msg}`,
      );
    }
  }

  // Send plain text without parse_mode so special characters (_, *, [, ], <, >) never break formatting
  try {
    const resp = await fetch(`${apiBase}/sendMessage`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      signal: AbortSignal.timeout(12_000),
      body: JSON.stringify({
        chat_id: chatId,
        text: text.slice(0, 4096),
        ...(opts.disableWebPagePreview ? {disable_web_page_preview: true} : {}),
      }),
    });
    const result = await parseTelegramResponse(resp, label);
    return {...result, withImage: false};
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err || 'Erro de rede');
    const detail = `Erro de rede ao conectar na API do Telegram: ${errMsg}`;
    console.warn(`[${formatBrasiliaTimestamp()}] [Telegram:${label}] ${detail}`);
    return {
      ok: false,
      errorCode: 0,
      description: errMsg,
      detail,
    };
  }
}

/**
 * Convenience helper used by automatic deal/mirror/coupon dispatchers.
 * No-ops silently if Telegram group dispatch is disabled or unconfigured.
 */
export async function sendToConfiguredTelegramGroup(
  botConfig: BotConfig,
  opts: {
    text: string;
    imageUrl?: string | null;
    imageBuffer?: Buffer | null;
    imageMimetype?: string | null;
    contextLabel?: string;
  },
): Promise<TelegramSendResult | null> {
  if (!isTelegramGroupReady(botConfig)) return null;
  return sendTelegramMessage({
    botToken: botConfig.telegramBotToken || '',
    chatId: botConfig.telegramChatId || '',
    text: opts.text,
    imageUrl: opts.imageUrl,
    imageBuffer: opts.imageBuffer,
    imageMimetype: opts.imageMimetype,
    contextLabel: opts.contextLabel,
  });
}
