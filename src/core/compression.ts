import type { IncomingMessage } from 'node:http';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { BridgeError } from '../domain/commands.js';

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);
const deflateAsync = promisify(zlib.deflate);

export type ResponseEncoding = 'br' | 'gzip' | 'deflate';
export type SseEncoding = 'gzip' | 'deflate';
export type RequestEncoding = 'identity' | 'gzip' | 'deflate' | 'br';

export const SUPPORTED_RESPONSE_ENCODINGS: readonly ResponseEncoding[] = ['br', 'gzip', 'deflate'];
export const SUPPORTED_SSE_ENCODINGS: readonly SseEncoding[] = ['gzip', 'deflate'];
export const SUPPORTED_REQUEST_ENCODINGS: readonly RequestEncoding[] = [
  'gzip',
  'deflate',
  'br',
  'identity'
];

export const DEFAULT_COMPRESSION_THRESHOLD_BYTES = 512;
export const DEFAULT_MAX_WIRE_BODY_BYTES = 16 * 1024 * 1024; // 16 MiB compressed/wire ceiling
export const DEFAULT_MAX_DECOMPRESSED_BODY_BYTES = 32 * 1024 * 1024; // 32 MiB decompressed ceiling
export const DEFAULT_ADAPTIVE_BATCH_BYTES = 1_500_000; // ~1.5 MB uncompressed per ingestion batch

/**
 * Parses an HTTP `Accept-Encoding` header in strictly linear O(n) time (no backtracking regexes)
 * and selects the highest-priority mutually supported encoding, or `'identity'`.
 */
export function negotiateEncoding<T extends ResponseEncoding>(
  acceptEncodingHeader: string | string[] | undefined,
  allowed: readonly T[] = SUPPORTED_RESPONSE_ENCODINGS as readonly T[]
): T | 'identity' {
  if (!acceptEncodingHeader || allowed.length === 0) return 'identity';
  const raw = Array.isArray(acceptEncodingHeader)
    ? acceptEncodingHeader.join(',')
    : acceptEncodingHeader;
  if (!raw || raw.length > 1024) return 'identity';

  const prefs = new Map<string, number>();
  const parts = raw.split(',');
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const segments = trimmed.split(';');
    const token = segments[0]!.trim().toLowerCase();
    if (!token) continue;

    let quality = 1.0;
    for (let i = 1; i < segments.length; i++) {
      const param = segments[i]!.trim().toLowerCase();
      if (param.startsWith('q=')) {
        const parsed = Number.parseFloat(param.slice(2).trim());
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
          quality = parsed;
        } else {
          quality = 0;
        }
      }
    }

    const existing = prefs.get(token);
    if (existing === undefined || quality > existing) {
      prefs.set(token, quality);
    }
  }

  const wildcardQ = prefs.get('*');
  let best: { encoding: T; quality: number } | null = null;

  for (const candidate of allowed) {
    const explicitQ = prefs.get(candidate);
    const effectiveQ = explicitQ !== undefined ? explicitQ : wildcardQ ?? 0;
    if (effectiveQ <= 0) continue;
    if (!best || effectiveQ > best.quality) {
      best = { encoding: candidate, quality: effectiveQ };
    }
  }

  return best ? best.encoding : 'identity';
}

/**
 * Asynchronously compresses a response buffer using the negotiated encoding on Node's libuv
 * threadpool so large JSON/text payloads never block the event loop. Skips compression when
 * the payload is below `thresholdBytes` or when compression does not reduce byte size.
 */
export async function compressPayload(
  input: Buffer | string,
  encoding: ResponseEncoding | 'identity',
  thresholdBytes = DEFAULT_COMPRESSION_THRESHOLD_BYTES
): Promise<{ body: Buffer; encoding: ResponseEncoding | 'identity' }> {
  const rawBuf = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  if (encoding === 'identity' || rawBuf.length < thresholdBytes) {
    return { body: rawBuf, encoding: 'identity' };
  }

  let compressed: Buffer;
  if (encoding === 'br') {
    compressed = await brotliCompressAsync(rawBuf, {
      params: {
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
        [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: rawBuf.length
      }
    });
  } else if (encoding === 'gzip') {
    compressed = await gzipAsync(rawBuf, { level: 6 });
  } else {
    compressed = await deflateAsync(rawBuf, { level: 6 });
  }

  if (compressed.length >= rawBuf.length) {
    return { body: rawBuf, encoding: 'identity' };
  }
  return { body: compressed, encoding };
}

/**
 * Creates a low-latency streaming compressor for live SSE connections. Callers should flush
 * with `zlib.constants.Z_SYNC_FLUSH` after every frame so frames reach clients immediately.
 */
export function createSseCompressionStream(encoding: SseEncoding): zlib.Gzip | zlib.Deflate {
  if (encoding === 'gzip') {
    return zlib.createGzip({
      level: zlib.constants.Z_BEST_SPEED
    });
  }
  return zlib.createDeflate({
    level: zlib.constants.Z_BEST_SPEED
  });
}

function parseSingleRequestEncoding(
  headerValue: string | string[] | undefined
): RequestEncoding {
  if (!headerValue) return 'identity';
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue;
  const tokens = raw
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  if (tokens.length === 0) return 'identity';
  if (tokens.length > 1) {
    throw new BridgeError(
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      'Stacked Content-Encoding values are not supported.'
    );
  }
  const encoding = tokens[0]!;
  if (
    encoding === 'identity' ||
    encoding === 'gzip' ||
    encoding === 'deflate' ||
    encoding === 'br'
  ) {
    return encoding;
  }
  if (encoding === 'x-gzip') return 'gzip';
  throw new BridgeError(
    415,
    'UNSUPPORTED_MEDIA_TYPE',
    `Unsupported Content-Encoding "${encoding}". Supported encodings: gzip, deflate, br, identity.`
  );
}

export interface BoundedBodyReadOptions {
  maxWireBytes: number;
  maxDecompressedBytes: number;
}

/**
 * Reads and (if compressed) streams-decompresses an HTTP request body while enforcing BOTH:
 *  - `maxWireBytes` on raw bytes read from the socket, and
 *  - `maxDecompressedBytes` on expanded bytes emitted by the decompressor (CWE-409 zip-bomb defense).
 */
export async function readAndDecompressRequestBody(
  req: IncomingMessage,
  options: BoundedBodyReadOptions
): Promise<Buffer> {
  const maxWireBytes = Math.max(1, Math.floor(options.maxWireBytes));
  const maxDecompressedBytes = Math.max(maxWireBytes, Math.floor(options.maxDecompressedBytes));
  const encoding = parseSingleRequestEncoding(req.headers['content-encoding']);

  if (encoding === 'identity') {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxWireBytes) {
        throw new BridgeError(
          413,
          'PAYLOAD_TOO_LARGE',
          `Request body exceeds ${maxWireBytes} bytes.`
        );
      }
      chunks.push(buf);
    }
    return total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
  }

  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    let wireBytes = 0;
    let decompressedBytes = 0;
    const outChunks: Buffer[] = [];

    const decompressor: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress =
      encoding === 'gzip'
        ? zlib.createGunzip({ chunkSize: 16 * 1024 })
        : encoding === 'deflate'
          ? zlib.createInflate({ chunkSize: 16 * 1024 })
          : zlib.createBrotliDecompress({ chunkSize: 16 * 1024 });

    const cleanupListeners = () => {
      req.removeListener('data', onReqData);
      req.removeListener('end', onReqEnd);
      req.removeListener('error', onReqError);
      req.removeListener('aborted', onReqAborted);
      decompressor.removeListener('data', onDecompData);
      decompressor.removeListener('end', onDecompEnd);
      decompressor.removeListener('drain', onDecompDrain);
      decompressor.removeListener('error', onDecompError);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      // Attach no-op error listener so late zlib errors after destroy cannot crash process
      decompressor.on('error', () => {});
      decompressor.destroy();
      req.pause();
      reject(err);
    };

    const onDecompDrain = () => {
      if (!settled) req.resume();
    };

    const onDecompData = (chunk: Buffer) => {
      if (settled) return;
      decompressedBytes += chunk.length;
      if (decompressedBytes > maxDecompressedBytes) {
        fail(
          new BridgeError(
            413,
            'PAYLOAD_TOO_LARGE',
            `Decompressed request body exceeds ${maxDecompressedBytes} bytes.`
          )
        );
        return;
      }
      outChunks.push(chunk);
    };

    const onDecompEnd = () => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve(decompressedBytes === 0 ? Buffer.alloc(0) : Buffer.concat(outChunks, decompressedBytes));
    };

    const onDecompError = () => {
      fail(
        new BridgeError(
          400,
          'INVALID_COMPRESSED_BODY',
          `Request body could not be decompressed as valid ${encoding}.`
        )
      );
    };

    const onReqData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      wireBytes += buf.length;
      if (wireBytes > maxWireBytes) {
        fail(
          new BridgeError(
            413,
            'PAYLOAD_TOO_LARGE',
            `Compressed request body exceeds ${maxWireBytes} bytes.`
          )
        );
        return;
      }
      const ok = decompressor.write(buf);
      if (!ok && !settled) {
        req.pause();
      }
    };

    const onReqEnd = () => {
      if (settled) return;
      if (wireBytes === 0) {
        settled = true;
        cleanupListeners();
        decompressor.on('error', () => {});
        decompressor.destroy();
        resolve(Buffer.alloc(0));
        return;
      }
      decompressor.end();
    };

    const onReqError = (err: Error) => {
      fail(err);
    };

    const onReqAborted = () => {
      fail(new BridgeError(400, 'REQUEST_ABORTED', 'Client aborted request before completion.'));
    };

    decompressor.on('data', onDecompData);
    decompressor.on('end', onDecompEnd);
    decompressor.on('drain', onDecompDrain);
    decompressor.on('error', onDecompError);

    req.on('data', onReqData);
    req.on('end', onReqEnd);
    req.on('error', onReqError);
    req.on('aborted', onReqAborted);
  });
}

/**
 * Compresses an outbound JSON request body using gzip when it meets the threshold and strictly
 * reduces payload size.
 */
export function compressRequestBodyGzip(
  serialized: string,
  thresholdBytes = 1024
): { body: Buffer | string; compressed: boolean; uncompressedBytes: number; wireBytes: number } {
  const uncompressedBytes = Buffer.byteLength(serialized, 'utf8');
  if (uncompressedBytes < thresholdBytes) {
    return { body: serialized, compressed: false, uncompressedBytes, wireBytes: uncompressedBytes };
  }
  const gzipped = zlib.gzipSync(Buffer.from(serialized, 'utf8'), { level: 6 });
  if (gzipped.length >= uncompressedBytes) {
    return { body: serialized, compressed: false, uncompressedBytes, wireBytes: uncompressedBytes };
  }
  return { body: gzipped, compressed: true, uncompressedBytes, wireBytes: gzipped.length };
}

/**
 * Deterministically splits an array of events into batches bounded by BOTH event count and
 * serialized UTF-8 byte budget, always guaranteeing at least one event per batch so oversized
 * individual events are transmitted cleanly (and compressed) rather than dropped.
 */
export function splitBatchesByByteBudget<T>(
  items: readonly T[],
  maxCount = 200,
  maxBytes = DEFAULT_ADAPTIVE_BATCH_BYTES
): T[][] {
  if (items.length === 0) return [];
  const safeMaxCount = Math.max(1, Math.floor(maxCount));
  const safeMaxBytes = Math.max(1024, Math.floor(maxBytes));

  const batches: T[][] = [];
  let current: T[] = [];
  let currentBytes = 16; // JSON envelope `{"events":[]}`

  for (const item of items) {
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
    if (
      current.length > 0 &&
      (current.length >= safeMaxCount || currentBytes + itemBytes > safeMaxBytes)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 16;
    }
    current.push(item);
    currentBytes += itemBytes;
  }

  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}
