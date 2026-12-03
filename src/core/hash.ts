import { createHash, timingSafeEqual } from 'node:crypto';

const MAX_CANONICAL_DEPTH = 64;

function serializeCanonical(value: unknown, depth: number, inArray: boolean): string | undefined {
  if (depth > MAX_CANONICAL_DEPTH) {
    throw new Error(`canonicalJson: maximum nesting depth (${MAX_CANONICAL_DEPTH}) exceeded`);
  }

  if (value !== null && typeof value === 'object') {
    const maybeToJson = (value as { toJSON?: unknown }).toJSON;
    if (typeof maybeToJson === 'function') {
      return serializeCanonical(maybeToJson.call(value), depth + 1, inArray);
    }
  }

  if (value === null) return 'null';

  const t = typeof value;
  if (t === 'bigint') {
    throw new TypeError('canonicalJson: BigInt values are not JSON-serializable');
  }
  if (t === 'undefined' || t === 'function' || t === 'symbol') {
    return inArray ? 'null' : undefined;
  }
  if (t === 'number') {
    return Number.isFinite(value as number) ? JSON.stringify(value) : 'null';
  }
  if (t === 'boolean' || t === 'string') {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    const items = value.map((item) => serializeCanonical(item, depth + 1, true) ?? 'null');
    return '[' + items.join(',') + ']';
  }

  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs: string[] = [];
  for (const k of keys) {
    const serialized = serializeCanonical(obj[k], depth + 1, false);
    if (serialized !== undefined) {
      pairs.push(`${JSON.stringify(k)}:${serialized}`);
    }
  }
  return '{' + pairs.join(',') + '}';
}

/**
 * Deterministic canonical JSON serialization with recursively sorted object keys.
 * Matches `@shadow-software-platform/numberone` canonicalization so upstream Number One hashes
 * verify identically inside Number One Bridge.
 */
export function canonicalJson(value: unknown): string {
  const out = serializeCanonical(value, 0, false);
  if (out === undefined) {
    throw new TypeError('canonicalJson: top-level value is not JSON-serializable');
  }
  return out;
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function hashObject(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export function timingSafeHexEquals(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Constant-time UTF-8 string comparison using equal-length padded buffers so length differences
 * do not short-circuit timingSafeEqual and no intermediate fast hash is required.
 */
export function timingSafeUtf8Equals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  const maxLen = Math.max(bufA.length, bufB.length, 32);
  const paddedA = Buffer.alloc(maxLen);
  const paddedB = Buffer.alloc(maxLen);
  bufA.copy(paddedA);
  bufB.copy(paddedB);
  const equalBytes = timingSafeEqual(paddedA, paddedB);
  return equalBytes && bufA.length === bufB.length && bufA.length > 0;
}

export const GENESIS_HASH = '0'.repeat(64);
