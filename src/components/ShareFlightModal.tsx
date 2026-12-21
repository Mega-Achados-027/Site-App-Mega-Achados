import React, {useMemo, useState} from 'react';
import {
  Check,
  Clock,
  Copy,
  Link2,
  MessageCircle,
  Plane,
  Share2,
  Sparkles,
  X,
} from 'lucide-react';
import type {BotConfig, FlightComparisonResult, FlightFareOffer} from '../types.ts';
import {buildWhatsAppDeepLink} from '../utils/affiliate.ts';
import {formatBRL} from '../utils/format.ts';

interface ShareFlightModalProps {
  result: FlightComparisonResult;
  offer: FlightFareOffer;
  bookingUrl: string;
  botConfig: BotConfig;
  onClose: () => void;
}

const BRAND_LOGO = '/assets/aistudio/ChatGPT_Image_17_de_set._de_2026__08_48_50_36447620.png';

function formatShortBrDate(iso?: string): string {
  if (!iso) return '';
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : iso;
}

function formatDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h}h ${String(m).padStart(2, '0')}m`;
}

export const ShareFlightModal: React.FC<ShareFlightModalProps> = ({
  result,
  offer,
  bookingUrl,
  botConfig,
  onClose,
}) => {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const savingsPct = useMemo(() => {
    if (!result.avgPrice || result.avgPrice <= offer.roundTripTotal) return 0;
    return Math.round(((result.avgPrice - offer.roundTripTotal) / result.avgPrice) * 100);
  }, [result.avgPrice, offer.roundTripTotal]);

  const defaultCopy = useMemo(() => {
    const tripLabel =
      result.tripType === 'roundtrip'
        ? 'Ida e volta'
        : result.tripType === 'returnonly'
          ? 'Só volta'
          : 'Só ida';

    const lines: string[] = [
      `✈️ *ACHADO DE PASSAGEM · MEGA ACHADOS 027*`,
      ``,
      `📍 *Rota:* ${result.origin.city} (${result.origin.iata}) → ${result.destination.city} (${result.destination.iata})`,
      `🏷️ *Companhia:* ${offer.airlineName} (${tripLabel} · ${offer.cabinClass})`,
      `🛫 *Ida${result.departureDate ? ` (${formatShortBrDate(result.departureDate)})` : ''}:* Voo ${offer.flightNumber} · ${offer.departureTime} → ${offer.arrivalTime} (${offer.stopLabel})`,
    ];

    if (result.tripType === 'roundtrip' && offer.returnLeg) {
      lines.push(
        `🛬 *Volta${result.returnDate ? ` (${formatShortBrDate(result.returnDate)})` : ''}:* Voo ${offer.returnLeg.flightNumber} · ${offer.returnLeg.departureTime} → ${offer.returnLeg.arrivalTime} (${offer.returnLeg.stopLabel})`,
      );
    }

    lines.push(
      ``,
      `💰 *Total real c/ taxas:* *${formatBRL(offer.roundTripTotal)}* (${result.passengers} ${result.passengers === 1 ? 'adulto' : 'adultos'})`,
    );

    if (savingsPct >= 5) {
      lines.push(`🔥 *${savingsPct}% abaixo da média da rota* (${formatBRL(result.avgPrice)})`);
    }

    lines.push(``, `🔗 *Ver e reservar agora:*`, bookingUrl);

    if (botConfig.whatsappGroupInviteUrl?.trim()) {
      lines.push(``, `📲 Mais achados no grupo VIP: ${botConfig.whatsappGroupInviteUrl.trim()}`);
    }

    return lines.join('\n');
  }, [result, offer, bookingUrl, savingsPct, botConfig.whatsappGroupInviteUrl]);

  const [messageText, setMessageText] = useState<string>(defaultCopy);

  const whatsappUrl = useMemo(() => buildWhatsAppDeepLink('', messageText), [messageText]);

  const copyValue = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((c) => (c === key ? null : c)), 1800);
    } catch {
      // Clipboard blocked
    }
  };

  const handleNativeShare = async () => {
    if (typeof navigator !== 'undefined' && 'share' in navigator) {
      try {
        await navigator.share({
          title: `Passagem ${result.origin.iata} → ${result.destination.iata} por ${formatBRL(offer.roundTripTotal)}`,
          text: messageText,
          url: bookingUrl,
        });
      } catch {
        // User cancelled share
      }
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/75 backdrop-blur-sm p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full sm:max-w-xl rounded-t-3xl sm:rounded-2xl bg-white dark:bg-[#13141A] border border-zinc-200 dark:border-zinc-800 p-5 sm:p-6 shadow-2xl max-h-[92vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="w-10 h-1.5 bg-zinc-300 dark:bg-zinc-700 rounded-full mx-auto mb-4 sm:hidden" />

        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="text-lg font-semibold text-zinc-950 dark:text-white flex items-center gap-2">
              <MessageCircle className="w-5 h-5 text-emerald-500 shrink-0" />
              <span>Compartilhar Passagem no WhatsApp</span>
            </h3>
            <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
              Card pronto com voos exatos, preço real com taxas e link direto para enviar em grupos ou amigos.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar"
            className="min-h-[36px] min-w-[36px] rounded-lg flex items-center justify-center text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* High-Conversion Visual Flight Preview Card */}
        <div className="mt-4 rounded-2xl bg-[#07070A] text-white p-4 sm:p-5 border border-yellow-400/35 space-y-3.5">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              <img
                src={BRAND_LOGO}
                alt="Mega Achados 027"
                loading="lazy"
                decoding="async"
                className="w-6 h-6 rounded-md object-cover shrink-0"
              />
              <span className="text-[11px] font-semibold text-yellow-400 truncate">
                Mega Achados 027 · Alerta de Passagem
              </span>
            </div>
            {savingsPct >= 5 && (
              <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-400 bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 rounded-md shrink-0">
                <Sparkles className="w-3 h-3" />
                <span>-{savingsPct}% vs média</span>
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div
                className="w-10 h-10 rounded-xl flex items-center justify-center font-mono-num text-xs font-bold text-white shrink-0"
                style={{backgroundColor: offer.airlineAccent}}
              >
                {offer.airlineCode}
              </div>
              <div className="min-w-0">
                <p className="text-base font-bold font-mono-num text-white flex items-center gap-2">
                  <span>{result.origin.iata}</span>
                  <Plane className="w-3.5 h-3.5 text-yellow-400" />
                  <span>{result.destination.iata}</span>
                </p>
                <p className="text-xs text-zinc-400 truncate">
                  {result.origin.city} → {result.destination.city} · {offer.airlineName}
                </p>
              </div>
            </div>

            <div className="text-right">
              <p className="text-xl font-bold font-mono-num text-yellow-400 leading-none">
                {formatBRL(offer.roundTripTotal)}
              </p>
              <p className="mt-1 text-[10px] text-zinc-400">
                Total real c/ taxas ·{' '}
                {result.tripType === 'roundtrip'
                  ? 'Ida e volta'
                  : result.tripType === 'returnonly'
                    ? 'Só volta'
                    : 'Só ida'}
              </p>
            </div>
          </div>

          <div className="pt-3 border-t border-zinc-800 space-y-1.5 text-xs font-mono-num">
            <div className="flex flex-wrap items-center justify-between gap-2 text-zinc-200">
              <span>
                <strong className="text-yellow-400">IDA</strong>{' '}
                {formatShortBrDate(result.departureDate)} · {offer.flightNumber} ({offer.departureTime}{' '}
                → {offer.arrivalTime})
              </span>
              <span className="text-zinc-400 inline-flex items-center gap-1 text-[11px]">
                <Clock className="w-3 h-3" />
                {formatDuration(offer.durationMinutes)} · {offer.stopLabel}
              </span>
            </div>
            {result.tripType === 'roundtrip' && offer.returnLeg && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-zinc-200">
                <span>
                  <strong className="text-sky-400">VOLTA</strong>{' '}
                  {formatShortBrDate(result.returnDate)} · {offer.returnLeg.flightNumber} (
                  {offer.returnLeg.departureTime} → {offer.returnLeg.arrivalTime})
                </span>
                <span className="text-zinc-400 inline-flex items-center gap-1 text-[11px]">
                  <Clock className="w-3 h-3" />
                  {formatDuration(offer.returnLeg.durationMinutes)} · {offer.returnLeg.stopLabel}
                </span>
              </div>
            )}
          </div>
        </div>

        {/* Direct Link Box */}
        <div className="mt-4">
          <div className="flex items-center justify-between text-xs mb-1">
            <span className="font-medium text-zinc-700 dark:text-zinc-300 inline-flex items-center gap-1">
              <Link2 className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
              Link direto da tarifa
            </span>
            <button
              type="button"
              onClick={() => void copyValue('link', bookingUrl)}
              className="text-red-600 dark:text-yellow-400 hover:underline font-medium inline-flex items-center gap-1"
            >
              {copiedKey === 'link' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedKey === 'link' ? 'Link copiado' : 'Copiar link'}</span>
            </button>
          </div>
          <div className="px-3 py-2 rounded-xl bg-zinc-50 dark:bg-[#0B0C10] border border-zinc-200 dark:border-zinc-800 text-[11px] font-mono text-amber-700 dark:text-yellow-400 break-all max-h-16 overflow-y-auto">
            {bookingUrl}
          </div>
        </div>

        {/* Editable WhatsApp Copy */}
        <div className="mt-4">
          <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1">
            Mensagem pronta para WhatsApp (editável)
          </label>
          <textarea
            rows={7}
            value={messageText}
            onChange={(e) => setMessageText(e.target.value)}
            className="w-full p-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-[#0B0C10] text-xs text-zinc-800 dark:text-zinc-200 leading-relaxed focus:outline-none focus:ring-2 focus:ring-red-600 dark:focus:ring-yellow-400"
          />
        </div>

        {/* Action Buttons */}
        <div className="mt-5 flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-zinc-100 dark:border-zinc-800">
          <button
            type="button"
            onClick={() => void copyValue('copy', messageText)}
            className="min-h-[42px] px-4 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800 inline-flex items-center gap-1.5"
          >
            {copiedKey === 'copy' ? <Check className="w-4 h-4 text-emerald-500" /> : <Copy className="w-4 h-4" />}
            <span>{copiedKey === 'copy' ? 'Mensagem Copiada!' : 'Copiar Mensagem'}</span>
          </button>

          <div className="flex flex-wrap items-center gap-2">
            {typeof navigator !== 'undefined' && 'share' in navigator && (
              <button
                type="button"
                onClick={() => void handleNativeShare()}
                className="min-h-[42px] px-3.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800 inline-flex items-center gap-1.5"
              >
                <Share2 className="w-3.5 h-3.5" />
                <span>Compartilhar</span>
              </button>
            )}

            <a
              href={whatsappUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="min-h-[42px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"
            >
              <MessageCircle className="w-4 h-4" />
              <span>Enviar no WhatsApp</span>
            </a>
          </div>
        </div>
      </div>
    </div>
  );
};
