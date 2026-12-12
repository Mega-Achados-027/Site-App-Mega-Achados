import fs from 'fs';
import path from 'path';
import type {AlertNotification, AppStateSnapshot} from '../src/types.ts';
import {
  canAutoHealWhatsappDirect,
  sendWhatsappDirectToGroup,
  sendWhatsappDirectToPhone,
} from './whatsappDirect.ts';

export function parseSafePublicWebhookUrl(rawUrl: string): URL | null {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;
  try {
    const parsedUrl = new URL(trimmed);
    const host = parsedUrl.hostname.toLowerCase();
    const isPrivateHost =
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host.endsWith('.local') ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host);
    if (!['https:', 'http:'].includes(parsedUrl.protocol) || isPrivateHost) {
      return null;
    }
    return parsedUrl;
  } catch {
    return null;
  }
}

function escapeHtmlForEmail(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface AlertDispatchDeps {
  dataDir: string;
  getState: () => AppStateSnapshot;
  applyFirstPeriodGreeting: (rawMessage: string) => {
    message: string;
    periodKeyToCommit: string | null;
  };
  commitPeriodGreetingSent: (periodKey: string | null) => void;
}

export function createAlertDispatcher(deps: AlertDispatchDeps) {
  const emailOutboxFile = path.join(deps.dataDir, 'email-alerts-outbox.json');

  async function dispatchTargetPriceEmailAlert(
    alert: AlertNotification,
    options?: {recipientOverride?: string; webhookOverride?: string},
  ): Promise<{ok: boolean; detail: string}> {
    const state = deps.getState();
    const recipient = String(
      options?.recipientOverride || state.botConfig.emailRecipient || '',
    ).trim();
    if (!recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
      return {ok: false, detail: 'E-mail de destino não configurado ou inválido.'};
    }

    const subject = `🎯 Preço Alvo Atingido: ${alert.productName} por R$ ${alert.newPrice.toFixed(2)} (-${alert.discountPercent.toFixed(0)}%)`;
    const plainText = [
      `Mega Achados 027 · Alerta de Preço Alvo Atingido`,
      ``,
      `Produto: ${alert.productName}`,
      `Loja: ${alert.storeName}`,
      `Preço Anterior: R$ ${alert.oldPrice.toFixed(2)}`,
      `Novo Preço no Alvo: R$ ${alert.newPrice.toFixed(2)} (-${alert.discountPercent.toFixed(1)}%)`,
      `Seu Preço Alvo Máximo: R$ ${alert.targetMaxPrice.toFixed(2)}`,
      ``,
      `Link com Afiliado: ${alert.affiliateUrl}`,
    ].join('\n');

    const safeProduct = escapeHtmlForEmail(alert.productName);
    const safeStore = escapeHtmlForEmail(alert.storeName);
    const safeUrl = escapeHtmlForEmail(alert.affiliateUrl);
    const htmlBody = `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:20px;background:#13141A;color:#F4F4F5;border-radius:16px;border:1px solid #27272A;">
    <p style="margin:0 0 6px;font-size:12px;font-weight:700;color:#FACC15;text-transform:uppercase;">Mega Achados 027 · Preço Alvo Atingido</p>
    <h2 style="margin:0 0 12px;font-size:18px;color:#FFFFFF;">${safeProduct}</h2>
    <p style="margin:0 0 8px;font-size:14px;color:#A1A1AA;">Loja: <strong style="color:#FFFFFF;">${safeStore}</strong></p>
    <p style="margin:0 0 8px;font-size:22px;font-weight:800;color:#10B981;">R$ ${alert.newPrice.toFixed(2)} <span style="font-size:13px;color:#F87171;">(-${alert.discountPercent.toFixed(0)}%)</span></p>
    <p style="margin:0 0 18px;font-size:12px;color:#A1A1AA;">Preço anterior: R$ ${alert.oldPrice.toFixed(2)} · Seu alvo máximo: R$ ${alert.targetMaxPrice.toFixed(2)}</p>
    <a href="${safeUrl}" style="display:inline-block;padding:12px 20px;background:#FACC15;color:#09090B;font-weight:700;font-size:14px;text-decoration:none;border-radius:10px;">Acessar Oferta Agora</a>
  </div>`;

    const nowIso = new Date().toISOString();
    let sentViaProvider = false;
    let providerDetail = '';

    const resendKey = (process.env.RESEND_API_KEY || '').trim();
    const emailFrom = (process.env.EMAIL_FROM || 'Mega Achados 027 <onboarding@resend.dev>').trim();
    if (resendKey) {
      try {
        const resp = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${resendKey}`,
            'Content-Type': 'application/json',
          },
          signal: AbortSignal.timeout(6000),
          body: JSON.stringify({
            from: emailFrom,
            to: [recipient],
            subject,
            text: plainText,
            html: htmlBody,
          }),
        });
        if (resp.ok) {
          sentViaProvider = true;
          providerDetail = `E-mail enviado para ${recipient} via Resend API.`;
        }
      } catch {
        // Fall through to next provider
      }
    }

    const rawWebhook = (
      options?.webhookOverride ??
      state.botConfig.emailWebhookUrl ??
      process.env.EMAIL_WEBHOOK_URL ??
      ''
    ).trim();
    const safeWebhook = rawWebhook ? parseSafePublicWebhookUrl(rawWebhook) : null;
    if (!sentViaProvider && safeWebhook) {
      try {
        const resp = await fetch(safeWebhook.toString(), {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          signal: AbortSignal.timeout(6000),
          body: JSON.stringify({
            event: 'megaachados027.target_price_email',
            to: recipient,
            subject,
            text: plainText,
            html: htmlBody,
            product: alert.productName,
            store: alert.storeName,
            oldPrice: alert.oldPrice,
            newPrice: alert.newPrice,
            targetMaxPrice: alert.targetMaxPrice,
            discountPercent: alert.discountPercent,
            affiliateUrl: alert.affiliateUrl,
            createdAt: nowIso,
          }),
        });
        if (resp.ok) {
          sentViaProvider = true;
          providerDetail = `Alerta de preço alvo disparado para ${recipient} via Webhook de E-mail.`;
        }
      } catch {
        // Fall through to server outbox record
      }
    }

    try {
      if (!fs.existsSync(deps.dataDir)) {
        fs.mkdirSync(deps.dataDir, {recursive: true});
      }
      const existingOutbox = fs.existsSync(emailOutboxFile)
        ? (JSON.parse(fs.readFileSync(emailOutboxFile, 'utf-8')) as unknown[])
        : [];
      const nextOutbox = [
        {
          id: alert.id,
          to: recipient,
          subject,
          productName: alert.productName,
          storeName: alert.storeName,
          newPrice: alert.newPrice,
          targetMaxPrice: alert.targetMaxPrice,
          discountPercent: alert.discountPercent,
          affiliateUrl: alert.affiliateUrl,
          dispatchedExternal: sentViaProvider,
          createdAt: nowIso,
        },
        ...(Array.isArray(existingOutbox) ? existingOutbox : []),
      ].slice(0, 100);
      fs.writeFileSync(emailOutboxFile, JSON.stringify(nextOutbox, null, 2), 'utf-8');
    } catch {
      // Non-fatal outbox write
    }

    const finalDetail =
      providerDetail ||
      `Alerta por e-mail registrado pelo servidor em segundo plano para ${recipient} (${alert.productName} por R$ ${alert.newPrice.toFixed(2)}).`;

    state.botConfig.lastEmailSentAt = nowIso;
    state.botConfig.lastEmailStatus = finalDetail;

    return {ok: true, detail: finalDetail};
  }

  async function dispatchOptionalWebhook(
    webhookUrl: string,
    alert: AlertNotification,
  ): Promise<boolean> {
    const state = deps.getState();
    const {message: messageToSend, periodKeyToCommit} = deps.applyFirstPeriodGreeting(
      alert.whatsappMessage,
    );
    if (canAutoHealWhatsappDirect()) {
      const matchingProduct = state.products.find((p) => p.id === alert.productId);
      const matchingDeal = state.announcedDeals.find((d) => d.productId === alert.productId);
      const alertImageUrl = matchingDeal?.imageUrl || matchingProduct?.imageUrl || '';
      const groupJid = String(state.botConfig.whatsappGroupJid || '').trim();
      if (groupJid) {
        const res = await sendWhatsappDirectToGroup(groupJid, messageToSend, {
          imageUrl: alertImageUrl,
        });
        if (res.ok) {
          deps.commitPeriodGreetingSent(periodKeyToCommit);
          return true;
        }
      } else if (state.botConfig.whatsappPhone) {
        const res = await sendWhatsappDirectToPhone(state.botConfig.whatsappPhone, messageToSend, {
          imageUrl: alertImageUrl,
        });
        if (res.ok) {
          deps.commitPeriodGreetingSent(periodKeyToCommit);
          return true;
        }
      }
    }
    if (!webhookUrl.trim()) return false;
    try {
      const resp = await fetch(webhookUrl.trim(), {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          event: 'ofertaradar.alert',
          phone: state.botConfig.whatsappPhone,
          group: state.botConfig.whatsappGroupName,
          message: messageToSend,
          product: alert.productName,
          store: alert.storeName,
          price: alert.newPrice,
          oldPrice: alert.oldPrice,
          discountPercent: alert.discountPercent,
          affiliateUrl: alert.affiliateUrl,
        }),
        signal: AbortSignal.timeout(4000),
      });
      if (resp.ok) {
        deps.commitPeriodGreetingSent(periodKeyToCommit);
      }
      return resp.ok;
    } catch {
      return false;
    }
  }

  return {dispatchTargetPriceEmailAlert, dispatchOptionalWebhook};
}
