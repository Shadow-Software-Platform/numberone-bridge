import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { PrincipalRecord } from './types.js';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SALT_BYTES = 16;

export const MIN_LOCAL_PASSWORD_LENGTH = 6;
export const MAX_LOCAL_PASSWORD_LENGTH = 256;

function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number }
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

export function isPasswordHash(value: string): boolean {
  if (typeof value !== 'string') return false;
  return /^scrypt\$\d+\$\d+\$\d+\$[0-9a-f]{32,}\$[0-9a-f]{64,}$/i.test(value.trim());
}

/**
 * Hashes a user password asynchronously using Node.js native `scrypt` (non-blocking,
 * zero external dependencies, 128-bit random salt, 512-bit derived key).
 */
export async function hashPassword(password: string): Promise<string> {
  if (typeof password !== 'string' || password.length < MIN_LOCAL_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_LOCAL_PASSWORD_LENGTH} characters.`);
  }
  if (password.length > MAX_LOCAL_PASSWORD_LENGTH) {
    throw new Error(`Password must not exceed ${MAX_LOCAL_PASSWORD_LENGTH} characters.`);
  }
  const salt = randomBytes(SALT_BYTES);
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 64 * 1024 * 1024
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

/**
 * Verifies a plaintext password against a stored `scrypt$...` hash in constant time.
 */
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
  if (password.length === 0 || password.length > MAX_LOCAL_PASSWORD_LENGTH) return false;

  const parts = storedHash.trim().split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;

  const N = Number.parseInt(parts[1]!, 10);
  const r = Number.parseInt(parts[2]!, 10);
  const p = Number.parseInt(parts[3]!, 10);
  const saltHex = parts[4]!;
  const hashHex = parts[5]!;

  if (
    !Number.isSafeInteger(N) ||
    N < 1024 ||
    N > 131072 ||
    !Number.isSafeInteger(r) ||
    r < 1 ||
    r > 32 ||
    !Number.isSafeInteger(p) ||
    p < 1 ||
    p > 16 ||
    !/^[0-9a-f]+$/i.test(saltHex) ||
    !/^[0-9a-f]+$/i.test(hashHex)
  ) {
    return false;
  }

  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  if (salt.length < 8 || expected.length < 16) return false;

  try {
    const derived = await scryptAsync(password, salt, expected.length, {
      N,
      r,
      p,
      maxmem: 128 * 1024 * 1024
    });
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export interface SanitizedPrincipalRecord extends Omit<PrincipalRecord, 'passwordHash'> {
  hasPassword: boolean;
}

/**
 * Strips `passwordHash` before returning principals over REST or SSE snapshots.
 */
export function sanitizePrincipal(principal: PrincipalRecord): SanitizedPrincipalRecord {
  const { passwordHash, ...rest } = principal;
  return {
    ...rest,
    hasPassword: Boolean(passwordHash && isPasswordHash(passwordHash))
  };
}
