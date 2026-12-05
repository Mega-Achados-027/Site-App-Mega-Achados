import type {AlertNotification, BotConfig, SoundAlertTone} from '../types.ts';

export interface SoundAlertToneOption {
  id: SoundAlertTone;
  label: string;
  description: string;
}

export const SOUND_ALERT_TONES: SoundAlertToneOption[] = [
  {
    id: 'radar_siren',
    label: 'Sirene Radar Crítico',
    description: 'Alerta tático ascendente de dois tons para atenção imediata no painel.',
  },
  {
    id: 'cash_register',
    label: 'Caixa Registradora (Oferta)',
    description: 'Timbre metálico duplo estilo "ka-ching" ideal para quedas bruscas de preço.',
  },
  {
    id: 'sonar_pulse',
    label: 'Pulso Sonar 027',
    description: 'Ping de radar profundo seguido de eco harmônico cristalino.',
  },
  {
    id: 'crystal_bell',
    label: 'Sino Cristalino VIP',
    description: 'Arpejo ascendente limpo de quatro notas com decaimento suave.',
  },
  {
    id: 'urgent_triple',
    label: 'Bipe Triplo de Urgência',
    description: 'Três pulsos rápidos de alto contraste para ofertas críticas.',
  },
];

let sharedAudioCtx: AudioContext | null = null;
let unlockListenersAttached = false;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as {webkitAudioContext?: typeof AudioContext}).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioCtx) {
    sharedAudioCtx = new AudioCtx();
  }
  if (sharedAudioCtx.state === 'suspended') {
    void sharedAudioCtx.resume().catch(() => {});
  }
  return sharedAudioCtx;
}

export function attachAudioUnlockListeners(): void {
  if (typeof window === 'undefined' || unlockListenersAttached) return;
  unlockListenersAttached = true;

  const unlock = () => {
    const ctx = getAudioContext();
    if (ctx && ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
  };

  window.addEventListener('pointerdown', unlock, {passive: true});
  window.addEventListener('keydown', unlock, {passive: true});
}

function isWithinQuietHours(start?: string, end?: string): boolean {
  if (!start || !end) return false;
  const now = new Date();
  const curMin = now.getHours() * 60 + now.getMinutes();
  const [sh, sm] = start.split(':').map(Number);
  const [eh, em] = end.split(':').map(Number);
  if ([sh, sm, eh, em].some((n) => Number.isNaN(n))) return false;
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;
  if (startMin <= endMin) {
    return curMin >= startMin && curMin <= endMin;
  }
  return curMin >= startMin || curMin <= endMin;
}

export function isCriticalProductAlert(alert: AlertNotification, botConfig?: BotConfig): boolean {
  const minDiscount = Math.max(1, Number(botConfig?.soundAlertMinDiscount ?? 10));
  const hitTargetPrice =
    Number.isFinite(alert.targetMaxPrice) &&
    alert.targetMaxPrice > 0 &&
    alert.newPrice <= alert.targetMaxPrice;
  const hitCriticalDiscount = alert.discountPercent >= minDiscount;
  return hitTargetPrice || hitCriticalDiscount;
}

export function shouldTriggerAlertSound(
  alert: AlertNotification,
  botConfig?: BotConfig,
): boolean {
  if (!botConfig) return false;
  if (botConfig.globalSilentMode) return false;
  if (botConfig.soundAlertsEnabled === false) return false;
  if (isWithinQuietHours(botConfig.quietHoursStart, botConfig.quietHoursEnd)) {
    return false;
  }
  const criticalOnly = botConfig.soundAlertCriticalOnly ?? true;
  if (criticalOnly && !isCriticalProductAlert(alert, botConfig)) {
    return false;
  }
  return true;
}

function playNote(
  ctx: AudioContext,
  opts: {
    freq: number;
    endFreq?: number;
    startTime: number;
    duration: number;
    type?: OscillatorType;
    gain: number;
  },
): void {
  const osc = ctx.createOscillator();
  const gainNode = ctx.createGain();

  osc.type = opts.type || 'sine';
  osc.frequency.setValueAtTime(opts.freq, opts.startTime);
  if (opts.endFreq && opts.endFreq !== opts.freq) {
    osc.frequency.exponentialRampToValueAtTime(
      Math.max(20, opts.endFreq),
      opts.startTime + opts.duration,
    );
  }

  const peakGain = Math.max(0.001, Math.min(1, opts.gain));
  gainNode.gain.setValueAtTime(0.0001, opts.startTime);
  gainNode.gain.linearRampToValueAtTime(peakGain, opts.startTime + Math.min(0.02, opts.duration * 0.2));
  gainNode.gain.exponentialRampToValueAtTime(0.0001, opts.startTime + opts.duration);

  osc.connect(gainNode);
  gainNode.connect(ctx.destination);

  osc.start(opts.startTime);
  osc.stop(opts.startTime + opts.duration + 0.01);
}

export function playCustomAlertSound(
  tone: SoundAlertTone = 'radar_siren',
  volumePercent = 80,
): boolean {
  const ctx = getAudioContext();
  if (!ctx) return false;

  const normalizedVol = Math.max(0.05, Math.min(1, (Number(volumePercent) || 80) / 100)) * 0.45;
  const now = ctx.currentTime + 0.01;

  try {
    switch (tone) {
      case 'radar_siren': {
        // Two rising tactical sweeps followed by a bright lock-on tone
        playNote(ctx, {
          freq: 587.33, // D5
          endFreq: 880, // A5
          startTime: now,
          duration: 0.16,
          type: 'triangle',
          gain: normalizedVol,
        });
        playNote(ctx, {
          freq: 659.25, // E5
          endFreq: 1174.66, // D6
          startTime: now + 0.18,
          duration: 0.18,
          type: 'triangle',
          gain: normalizedVol,
        });
        playNote(ctx, {
          freq: 1318.51, // E6
          startTime: now + 0.38,
          duration: 0.32,
          type: 'sine',
          gain: normalizedVol * 1.05,
        });
        break;
      }

      case 'cash_register': {
        // Classic metallic "ka-ching" two-step bell
        playNote(ctx, {
          freq: 1046.5, // C6
          startTime: now,
          duration: 0.09,
          type: 'triangle',
          gain: normalizedVol * 0.95,
        });
        playNote(ctx, {
          freq: 1567.98, // G6
          startTime: now,
          duration: 0.09,
          type: 'sine',
          gain: normalizedVol * 0.6,
        });
        playNote(ctx, {
          freq: 2093.0, // C7
          startTime: now + 0.1,
          duration: 0.42,
          type: 'sine',
          gain: normalizedVol,
        });
        playNote(ctx, {
          freq: 2637.02, // E7 harmonic shimmer
          startTime: now + 0.1,
          duration: 0.36,
          type: 'triangle',
          gain: normalizedVol * 0.55,
        });
        break;
      }

      case 'sonar_pulse': {
        // Deep radar ping + high resonant echo
        playNote(ctx, {
          freq: 740, // F#5
          endFreq: 710,
          startTime: now,
          duration: 0.24,
          type: 'sine',
          gain: normalizedVol,
        });
        playNote(ctx, {
          freq: 1480, // F#6 echo
          startTime: now + 0.16,
          duration: 0.35,
          type: 'sine',
          gain: normalizedVol * 0.75,
        });
        break;
      }

      case 'crystal_bell': {
        // 4-note ascending major arpeggio (C6 - E6 - G6 - C7)
        const notes = [1046.5, 1318.51, 1567.98, 2093.0];
        notes.forEach((freq, idx) => {
          playNote(ctx, {
            freq,
            startTime: now + idx * 0.085,
            duration: idx === notes.length - 1 ? 0.38 : 0.16,
            type: 'sine',
            gain: normalizedVol * (idx === notes.length - 1 ? 1 : 0.85),
          });
        });
        break;
      }

      case 'urgent_triple': {
        // Three rapid high-contrast alert pulses
        [0, 0.13, 0.26].forEach((offset, idx) => {
          playNote(ctx, {
            freq: idx === 2 ? 1396.91 : 1174.66, // D6, D6, F6
            startTime: now + offset,
            duration: idx === 2 ? 0.22 : 0.09,
            type: 'square',
            gain: normalizedVol * 0.65,
          });
        });
        break;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function triggerCriticalAlertSound(
  alert: AlertNotification,
  botConfig?: BotConfig,
): boolean {
  if (!shouldTriggerAlertSound(alert, botConfig)) {
    return false;
  }
  const tone: SoundAlertTone = botConfig?.soundAlertTone || 'radar_siren';
  const volume = botConfig?.soundAlertVolume ?? 80;
  return playCustomAlertSound(tone, volume);
}
