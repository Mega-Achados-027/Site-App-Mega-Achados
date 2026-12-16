import zlib from 'node:zlib';
import type {Request, Response, NextFunction} from 'express';

const COMPRESSIBLE_CONTENT_TYPE_RE =
  /^(?:application\/(?:json|javascript|x-javascript|manifest\+json|xml|ld\+json)|text\/(?:html|css|plain|javascript|xml|csv)|image\/svg\+xml)\b/i;

const MIN_COMPRESS_BYTES = 512;

function pickEncoding(req: Request): 'br' | 'gzip' | null {
  const accept = String(req.headers['accept-encoding'] || '').toLowerCase();
  if (!accept) return null;
  if (/\bbr\b/.test(accept)) return 'br';
  if (/\bgzip\b/.test(accept)) return 'gzip';
  return null;
}

const STATIC_ASSET_PATH_RE =
  /^\/assets\/|\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|eot)$/i;

/**
 * Native Node zlib (Brotli + Gzip) Express compression middleware.
 * Compresses dynamic API/JSON/HTML responses >= 512 bytes while bypassing static assets
 * so express.static streams directly without backpressure stalls.
 */
export function httpCompressionMiddleware() {
  return (req: Request, res: Response, next: NextFunction) => {
    if (
      req.method === 'HEAD' ||
      req.headers.upgrade ||
      STATIC_ASSET_PATH_RE.test(req.path || '')
    ) {
      next();
      return;
    }

    const encoding = pickEncoding(req);
    if (!encoding) {
      next();
      return;
    }

    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    const origWriteHead = res.writeHead.bind(res);

    let decided = false;
    let shouldCompress = false;
    let compressor: zlib.BrotliCompress | zlib.Gzip | null = null;
    const bufferedChunks: Buffer[] = [];
    let bufferedBytes = 0;

    const appendVary = () => {
      if (res.headersSent) return;
      const existing = res.getHeader('Vary');
      if (!existing) {
        res.setHeader('Vary', 'Accept-Encoding');
      } else {
        const str = Array.isArray(existing) ? existing.join(', ') : String(existing);
        if (!/accept-encoding/i.test(str)) {
          res.setHeader('Vary', `${str}, Accept-Encoding`);
        }
      }
    };

    const canCompressResponse = (totalHintBytes?: number): boolean => {
      if (res.headersSent) return false;
      if (res.statusCode === 204 || res.statusCode === 304) return false;
      if (res.getHeader('Content-Encoding')) return false;
      const cc = String(res.getHeader('Cache-Control') || '');
      if (/\bno-transform\b/i.test(cc)) return false;

      const contentType = String(res.getHeader('Content-Type') || '');
      if (!COMPRESSIBLE_CONTENT_TYPE_RE.test(contentType)) return false;

      const headerLenRaw = res.getHeader('Content-Length');
      const headerLen =
        typeof headerLenRaw === 'number'
          ? headerLenRaw
          : typeof headerLenRaw === 'string'
            ? Number(headerLenRaw)
            : NaN;
      const knownLen = Number.isFinite(headerLen) ? headerLen : totalHintBytes;
      if (typeof knownLen === 'number' && knownLen < MIN_COMPRESS_BYTES) {
        return false;
      }
      return true;
    };

    const startCompression = () => {
      decided = true;
      shouldCompress = true;
      res.writeHead = origWriteHead;
      if (!res.headersSent) {
        appendVary();
        res.setHeader('Content-Encoding', encoding);
        res.removeHeader('Content-Length');
        // Weak ETag avoids stale strong ETag mismatches after encoding
        const etag = res.getHeader('ETag');
        if (typeof etag === 'string' && !etag.startsWith('W/')) {
          res.setHeader('ETag', `W/${etag}`);
        }
      }

      compressor =
        encoding === 'br'
          ? zlib.createBrotliCompress({
              params: {
                [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
              },
            })
          : zlib.createGzip({level: 6});

      compressor.on('data', (chunk: Buffer) => {
        if (!origWrite(chunk) && compressor) {
          compressor.pause();
          res.once('drain', () => {
            compressor?.resume();
          });
        }
      });
      compressor.on('drain', () => {
        res.emit('drain');
      });
      compressor.on('end', () => {
        if (!res.writableEnded) {
          origEnd();
        }
      });
      compressor.on('error', () => {
        if (!res.writableEnded) {
          origEnd();
        }
      });
      res.once('close', () => {
        if (compressor && !compressor.destroyed) {
          compressor.destroy();
        }
      });

      for (const buf of bufferedChunks) {
        compressor.write(buf);
      }
      bufferedChunks.length = 0;
    };

    const flushUncompressed = () => {
      decided = true;
      shouldCompress = false;
      res.writeHead = origWriteHead;
      for (const buf of bufferedChunks) {
        origWrite(buf);
      }
      bufferedChunks.length = 0;
    };

    res.writeHead = ((statusCode: number, ...args: unknown[]) => {
      res.statusCode = statusCode;
      let statusMessage: string | undefined;
      let headersObj: Record<string, string | number | string[]> | undefined;
      if (typeof args[0] === 'string') {
        statusMessage = args[0];
        if (args[1] && typeof args[1] === 'object') {
          headersObj = args[1] as Record<string, string | number | string[]>;
        }
      } else if (args[0] && typeof args[0] === 'object') {
        headersObj = args[0] as Record<string, string | number | string[]>;
      }
      if (statusMessage) {
        res.statusMessage = statusMessage;
      }
      if (headersObj && !Array.isArray(headersObj)) {
        for (const [k, v] of Object.entries(headersObj)) {
          if (v !== undefined) {
            res.setHeader(k, v);
          }
        }
      }
      // Defer sending headers until first write/end decides compression (unless 204/304)
      if (statusCode === 204 || statusCode === 304) {
        decided = true;
        shouldCompress = false;
        return origWriteHead(statusCode);
      }
      return res;
    }) as Response['writeHead'];

    res.write = ((chunk: unknown, enc?: BufferEncoding | (() => void), cb?: () => void) => {
      const encodingArg = typeof enc === 'string' ? enc : undefined;
      const callback = typeof enc === 'function' ? enc : cb;
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : typeof chunk === 'string'
          ? Buffer.from(chunk, encodingArg || 'utf8')
          : chunk instanceof Uint8Array
            ? Buffer.from(chunk)
            : Buffer.from(String(chunk ?? ''));

      if (decided) {
        if (shouldCompress && compressor) {
          return compressor.write(buf, callback);
        }
        return origWrite(buf, callback);
      }

      bufferedChunks.push(buf);
      bufferedBytes += buf.length;

      if (bufferedBytes >= MIN_COMPRESS_BYTES) {
        if (canCompressResponse(bufferedBytes)) {
          startCompression();
          if (callback) callback();
          return true;
        }
        flushUncompressed();
        if (callback) callback();
        return true;
      }

      if (callback) callback();
      return true;
    }) as Response['write'];

    res.end = ((chunk?: unknown, enc?: BufferEncoding | (() => void), cb?: () => void) => {
      const encodingArg = typeof enc === 'string' ? enc : undefined;
      const callback = typeof enc === 'function' ? enc : cb;

      if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') {
        const buf = Buffer.isBuffer(chunk)
          ? chunk
          : typeof chunk === 'string'
            ? Buffer.from(chunk, encodingArg || 'utf8')
            : chunk instanceof Uint8Array
              ? Buffer.from(chunk)
              : Buffer.from(String(chunk));
        if (decided) {
          if (shouldCompress && compressor) {
            compressor.write(buf);
          } else {
            origWrite(buf);
          }
        } else {
          bufferedChunks.push(buf);
          bufferedBytes += buf.length;
        }
      }

      if (!decided) {
        if (bufferedBytes >= MIN_COMPRESS_BYTES && canCompressResponse(bufferedBytes)) {
          startCompression();
        } else {
          flushUncompressed();
        }
      }

      if (shouldCompress && compressor) {
        if (callback) {
          compressor.once('end', callback);
        }
        compressor.end();
        return res;
      }

      return origEnd(typeof chunk === 'function' ? (chunk as () => void) : callback);
    }) as Response['end'];

    next();
  };
}

const DATA_IMAGE_RE = /^data:image\/[a-z0-9.+-]+;base64,/i;

/**
 * Ensures product/offer images are never transmitted as Base64 data URLs.
 * Keeps original retailer URLs (Amazon, Shopee, Magalu, Mercado Livre, etc.) or relative paths.
 */
export function sanitizeOfferImageUrl(raw: unknown): string {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (DATA_IMAGE_RE.test(value)) return '';
  if (value.length > 2048) return '';
  return value;
}

/**
 * Deeply strips any `data:image/...;base64,...` strings from JSON/WS payloads
 * so heavy base64 images are never sent over WebSocket or state APIs.
 */
export function stripBase64Images<T>(
  input: T,
  options?: {preserveKeys?: ReadonlySet<string>},
): T {
  const preserveKeys = options?.preserveKeys;

  const visit = (value: unknown, key?: string): unknown => {
    if (typeof value === 'string') {
      if (key && preserveKeys?.has(key)) {
        return value;
      }
      if (DATA_IMAGE_RE.test(value)) {
        return '';
      }
      return value;
    }
    if (Array.isArray(value)) {
      let changed = false;
      const mapped = value.map((item) => {
        const next = visit(item);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? mapped : value;
    }
    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(record)) {
        const next = visit(v, k);
        if (next !== v) changed = true;
        out[k] = next;
      }
      return changed ? out : value;
    }
    return value;
  };

  return visit(input) as T;
}
