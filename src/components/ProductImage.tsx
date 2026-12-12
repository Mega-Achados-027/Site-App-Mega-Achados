import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Package} from 'lucide-react';

export type ProductImageStatus = 'checking' | 'valid' | 'broken';

interface ProductImageProps {
  src?: string | null;
  alt: string;
  className?: string;
  verifyAccessibility?: boolean;
  onStatusChange?: (status: ProductImageStatus) => void;
}

const INVALID_LITERAL_VALUES = new Set([
  'null',
  'undefined',
  'none',
  'nan',
  'n/a',
  'na',
  'false',
  'true',
  'about:blank',
  'data:,',
  '-',
]);

const TINY_PIXEL_PATTERN =
  /(?:^|[/_-])(1x1|spacer|pixel|blank|transparent)\.(gif|png|jpe?g|webp)(?:$|\?)/i;
const TINY_DATA_GIF_PREFIX = /^data:image\/gif;base64,R0lGODlhAQAB/i;
const DATA_IMAGE_RASTER_PATTERN =
  /^data:image\/(png|jpe?g|webp|gif|avif);base64,[A-Za-z0-9+/=]{32,}$/i;
const OBJECT_FIT_REGEX = /\bobject-(contain|cover|fill|none|scale-down)\b/g;

export function normalizeImageUrl(rawSrc?: string | null): string | null {
  if (typeof rawSrc !== 'string') return null;
  const trimmed = rawSrc.trim();
  if (!trimmed || INVALID_LITERAL_VALUES.has(trimmed.toLowerCase())) {
    return null;
  }

  if (TINY_PIXEL_PATTERN.test(trimmed) || TINY_DATA_GIF_PREFIX.test(trimmed)) {
    return null;
  }

  if (trimmed.startsWith('data:')) {
    return DATA_IMAGE_RASTER_PATTERN.test(trimmed) ? trimmed : null;
  }

  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    if (trimmed.length <= 1 || /\s/.test(trimmed)) return null;
    return trimmed;
  }

  const candidateUrl = trimmed.startsWith('//')
    ? `https:${trimmed}`
    : trimmed.replace(/^http:\/\//i, 'https://');

  if (!/^https:\/\//i.test(candidateUrl)) {
    return null;
  }

  try {
    const parsed = new URL(candidateUrl);
    if (parsed.protocol !== 'https:') return null;
    const hostname = parsed.hostname.trim().toLowerCase();
    if (
      !hostname ||
      INVALID_LITERAL_VALUES.has(hostname) ||
      (!hostname.includes('.') && hostname !== 'localhost')
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function isValidImageUrl(rawSrc?: string | null): boolean {
  return normalizeImageUrl(rawSrc) !== null;
}

export function buildImageCandidateChain(rawSrc?: string | null): string[] {
  const normalized = normalizeImageUrl(rawSrc);
  if (!normalized) return [];

  if (normalized.startsWith('/') || normalized.startsWith('data:')) {
    return [normalized];
  }

  const proxyOf = (url: string) => `/api/image-proxy?url=${encodeURIComponent(url)}`;
  const candidates: string[] = [];

  if (/^https:\/\/i\.promobit\.com\.br\//i.test(normalized)) {
    const url300 = normalized.replace(
      /^https:\/\/i\.promobit\.com\.br\/(520|268)\//i,
      'https://i.promobit.com.br/300/',
    );
    const url268 = url300.replace(
      /^https:\/\/i\.promobit\.com\.br\/300\//i,
      'https://i.promobit.com.br/268/',
    );
    const urlOrig = url268.replace(
      /^https:\/\/i\.promobit\.com\.br\/268\//i,
      'https://i.promobit.com.br/',
    );
    candidates.push(url300, proxyOf(url300), proxyOf(url268), proxyOf(urlOrig));
  } else {
    candidates.push(normalized, proxyOf(normalized));
  }

  return Array.from(new Set(candidates));
}

export const ProductImage: React.FC<ProductImageProps> = React.memo(
  ({src, alt, className = '', verifyAccessibility = true, onStatusChange}) => {
    const candidates = useMemo(() => buildImageCandidateChain(src), [src]);
    const containerRef = useRef<HTMLDivElement | null>(null);
    const imgRef = useRef<HTMLImageElement | null>(null);
    const onStatusChangeRef = useRef(onStatusChange);
    onStatusChangeRef.current = onStatusChange;

    const [attemptIndex, setAttemptIndex] = useState(0);
    const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
    const [isVisible, setIsVisible] = useState(
      () => !verifyAccessibility || typeof IntersectionObserver === 'undefined',
    );

    useEffect(() => {
      setAttemptIndex(0);
      setLoadedSrc(null);
    }, [src]);

    const currentSrc = candidates[attemptIndex] || '';
    const isBroken = candidates.length === 0 || attemptIndex >= candidates.length;
    const isLoaded = Boolean(currentSrc && loadedSrc === currentSrc);
    const status: ProductImageStatus = isBroken
      ? 'broken'
      : isLoaded
        ? 'valid'
        : 'checking';

    useEffect(() => {
      onStatusChangeRef.current?.(status);
    }, [status]);

    useEffect(() => {
      if (!verifyAccessibility || isVisible) return;
      const node = containerRef.current;
      if (!node || typeof IntersectionObserver === 'undefined') {
        setIsVisible(true);
        return;
      }

      const observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            setIsVisible(true);
            observer.disconnect();
          }
        },
        {rootMargin: '200px'},
      );

      observer.observe(node);
      return () => observer.disconnect();
    }, [verifyAccessibility, isVisible]);

    const advanceCandidate = useCallback(() => {
      setLoadedSrc(null);
      setAttemptIndex((prev) => prev + 1);
    }, []);

    // Verify already-cached valid images synchronously once visible
    useEffect(() => {
      if (!currentSrc || isBroken || !isVisible) return;
      const imgEl = imgRef.current;
      if (imgEl && imgEl.complete && imgEl.naturalWidth >= 10 && imgEl.naturalHeight >= 10) {
        setLoadedSrc(currentSrc);
      }
    }, [currentSrc, isBroken, isVisible]);

    // Guard against stalled or unreachable image URLs hanging in the viewport
    useEffect(() => {
      if (!verifyAccessibility || !isVisible || !currentSrc || isLoaded || isBroken) {
        return;
      }
      const timeoutId = window.setTimeout(() => {
        advanceCandidate();
      }, 6500);

      return () => window.clearTimeout(timeoutId);
    }, [verifyAccessibility, isVisible, currentSrc, isLoaded, isBroken, advanceCandidate]);

    const handleImageLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
      const imgEl = e.currentTarget;
      if (imgEl.naturalWidth < 10 || imgEl.naturalHeight < 10) {
        advanceCandidate();
        return;
      }
      setLoadedSrc(currentSrc);
    };

    const {containerClassName, imgObjectClass} = useMemo(() => {
      const objectMatches = className.match(OBJECT_FIT_REGEX);
      const imgFit = objectMatches && objectMatches.length > 0 ? objectMatches.join(' ') : 'object-cover';
      const cleanedContainer = className.replace(OBJECT_FIT_REGEX, '').replace(/\s+/g, ' ').trim();
      return {
        containerClassName: cleanedContainer,
        imgObjectClass: imgFit,
      };
    }, [className]);

    return (
      <div
        ref={containerRef}
        className={`relative overflow-hidden flex items-center justify-center bg-zinc-100 dark:bg-zinc-800/80 text-zinc-400 dark:text-zinc-500 ${containerClassName}`}
        role={isBroken ? 'img' : undefined}
        aria-label={isBroken ? `${alt} (imagem indisponível)` : undefined}
        title={isBroken ? 'Imagem do produto indisponível' : undefined}
      >
        {!isLoaded && (
          <div
            className="absolute inset-0 flex items-center justify-center pointer-events-none"
            aria-hidden="true"
          >
            <Package
              className={`w-1/2 h-1/2 max-w-7 max-h-7 min-w-4 min-h-4 stroke-[1.5] ${
                status === 'checking' ? 'animate-pulse' : ''
              }`}
            />
          </div>
        )}
        {!isBroken && currentSrc && (
          <img
            ref={imgRef}
            key={currentSrc}
            src={currentSrc}
            alt={alt}
            loading={verifyAccessibility && isVisible ? 'eager' : 'lazy'}
            decoding="async"
            referrerPolicy="no-referrer"
            onError={advanceCandidate}
            onLoad={handleImageLoad}
            className={`w-full h-full ${imgObjectClass} transition-opacity duration-150 ${
              isLoaded ? 'opacity-100' : 'opacity-0'
            }`}
          />
        )}
      </div>
    );
  },
);
