/**
 * Zero-dependency browser Device Security Key vault for Number One Bridge.
 *
 * Primary mode (on http://localhost, http://127.0.0.1, and https://):
 *   Generates a non-extractable WebCrypto ECDSA P-256 keypair stored directly inside
 *   browser IndexedDB (`extractable: false` — private key bytes cannot be exported by JS).
 *   Only the SPKI public key is registered on Bridge; 1-click sign-in executes a server-issued
 *   single-use SHA-256 ECDSA challenge-response (`POST /api/v1/auth/device-key/challenge` + `verify`).
 *
 * Fallback / Portable mode:
 *   1. On plain LAN HTTP where `crypto.subtle` is unavailable, generates a 256-bit `n1b_dkey_...`
 *      secret key (stored strictly as SHA-256 hash on Bridge) and stores it locally on the device.
 *   2. Users can also generate & download a portable `.n1b-device-key.json` file to store on a
 *      device or USB drive and sign in with "Sign in with Key File".
 */

const DB_NAME = 'n1b_device_keys_v1';
const DB_VERSION = 1;
const STORE_NAME = 'keys';
const META_PREFIX = 'n1b_device_key_meta:';
const FALLBACK_SECRET_PREFIX = 'n1b_device_key_secret:';

function normalizeScopeKey(baseUrl) {
  const s = String(baseUrl || '').trim();
  if (!s) return 'same-origin';
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end -= 1;
  return s.slice(0, end) || 'same-origin';
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function isWebCryptoEcdsaSupported() {
  return Boolean(
    typeof window !== 'undefined' &&
      window.crypto?.subtle &&
      typeof window.crypto.subtle.generateKey === 'function' &&
      typeof window.indexedDB !== 'undefined'
  );
}

export function suggestDeviceName() {
  if (typeof navigator === 'undefined') return 'This Device';
  const ua = navigator.userAgent || '';
  let browser = 'Browser';
  if (/Edg\//.test(ua)) browser = 'Edge';
  else if (/Firefox\//.test(ua)) browser = 'Firefox';
  else if (/Chrome\//.test(ua)) browser = 'Chrome';
  else if (/Safari\//.test(ua)) browser = 'Safari';

  let os = 'Desktop';
  if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad/i.test(ua)) os = 'iOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  return `${browser} on ${os}`;
}

function openVaultDb() {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !window.indexedDB) {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = window.indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'scopeKey' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open Device Key vault'));
  });
}

async function idbPutRecord(record) {
  const db = await openVaultDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to write Device Key record'));
    });
  } finally {
    db.close();
  }
}

async function idbGetRecord(scopeKey) {
  const db = await openVaultDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(scopeKey);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error || new Error('Failed to read Device Key record'));
    });
  } finally {
    db.close();
  }
}

async function idbDeleteRecord(scopeKey) {
  const db = await openVaultDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(scopeKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to delete Device Key record'));
    });
  } finally {
    db.close();
  }
}

/**
 * Synchronous read of non-secret device key metadata for zero-flicker UI rendering.
 */
export function getStoredDeviceKeyMeta(baseUrl = '') {
  if (typeof localStorage === 'undefined') return null;
  const scopeKey = normalizeScopeKey(baseUrl);
  try {
    const raw = localStorage.getItem(`${META_PREFIX}${scopeKey}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.keyId !== 'string' || !parsed.keyId) return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveStoredDeviceKeyMeta(scopeKey, meta) {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(`${META_PREFIX}${scopeKey}`, JSON.stringify(meta));
  } catch {
    // Ignore storage quota issues
  }
}

export async function loadStoredDeviceKeyRecord(baseUrl = '') {
  const scopeKey = normalizeScopeKey(baseUrl);
  try {
    const rec = await idbGetRecord(scopeKey);
    if (rec && rec.keyId) return rec;
  } catch {
    // Fall through to localStorage fallback
  }
  if (typeof localStorage !== 'undefined') {
    try {
      const raw = localStorage.getItem(`${FALLBACK_SECRET_PREFIX}${scopeKey}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.keyId && parsed.rawDeviceKey) return parsed;
      }
    } catch {
      // Ignore malformed storage
    }
  }
  return null;
}

export async function clearStoredDeviceKey(baseUrl = '') {
  const scopeKey = normalizeScopeKey(baseUrl);
  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem(`${META_PREFIX}${scopeKey}`);
    localStorage.removeItem(`${FALLBACK_SECRET_PREFIX}${scopeKey}`);
  }
  try {
    await idbDeleteRecord(scopeKey);
  } catch {
    // Ignore IDB unavailability
  }
}

/**
 * Enrolls the current browser/device with a cryptographic Device Security Key.
 * Uses non-extractable WebCrypto ECDSA P-256 in IndexedDB when available; falls back
 * to a SHA-256-hashed 256-bit secret key on plain LAN HTTP origins.
 */
export async function enrollCurrentDeviceKey({ baseUrl = '', deviceName, sendCommand, actor }) {
  const scopeKey = normalizeScopeKey(baseUrl);
  const label = (deviceName || '').trim() || suggestDeviceName();

  if (isWebCryptoEcdsaSupported()) {
    const keyPair = await window.crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      false, // Non-extractable private key!
      ['sign', 'verify']
    );
    const spkiBuf = await window.crypto.subtle.exportKey('spki', keyPair.publicKey);
    const publicKeySpki = arrayBufferToBase64(spkiBuf);

    const res = await sendCommand('/api/v1/auth/device-keys', 'POST', {
      deviceName: label,
      keyType: 'ecdsa_p256',
      publicKeySpki
    });

    const dk = res.deviceKey;
    const meta = {
      scopeKey,
      keyId: dk.keyId,
      keyType: 'ecdsa_p256',
      deviceName: dk.deviceName,
      email: actor?.email || '',
      principalId: dk.principalId,
      createdAt: dk.createdAt
    };

    await idbPutRecord({
      ...meta,
      privateKey: keyPair.privateKey
    });
    saveStoredDeviceKeyMeta(scopeKey, meta);
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(`${FALLBACK_SECRET_PREFIX}${scopeKey}`);
    }
    return { deviceKey: dk, mode: 'ecdsa_p256', meta };
  }

  // Fallback for plain LAN HTTP where SubtleCrypto is restricted by browser secure-context policy
  const res = await sendCommand('/api/v1/auth/device-keys', 'POST', {
    deviceName: label,
    keyType: 'secret_key'
  });
  const dk = res.deviceKey;
  const rawDeviceKey = res.rawDeviceKey;
  const meta = {
    scopeKey,
    keyId: dk.keyId,
    keyType: 'secret_key',
    deviceName: dk.deviceName,
    email: actor?.email || '',
    principalId: dk.principalId,
    createdAt: dk.createdAt
  };
  const record = { ...meta, rawDeviceKey };
  try {
    await idbPutRecord(record);
  } catch {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(`${FALLBACK_SECRET_PREFIX}${scopeKey}`, JSON.stringify(record));
    }
  }
  saveStoredDeviceKeyMeta(scopeKey, meta);
  return { deviceKey: dk, mode: 'secret_key', meta };
}

/**
 * Executes 1-click sign-in using the Device Security Key stored on this device.
 */
export async function signInWithStoredDeviceKey({ baseUrl = '', sendCommand }) {
  const record = await loadStoredDeviceKeyRecord(baseUrl);
  if (!record || !record.keyId) {
    throw new Error('No Device Security Key is stored on this device.');
  }

  if (record.keyType === 'ecdsa_p256' && record.privateKey && window.crypto?.subtle) {
    const chalRes = await sendCommand('/api/v1/auth/device-key/challenge', 'POST', {
      keyId: record.keyId
    });
    const challenge = String(chalRes.challenge || '');
    if (!challenge) {
      throw new Error('Bridge did not return a valid device challenge.');
    }
    const sigBuf = await window.crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      record.privateKey,
      new TextEncoder().encode(challenge)
    );
    const signature = arrayBufferToBase64(sigBuf);
    return sendCommand('/api/v1/auth/device-key/verify', 'POST', {
      keyId: record.keyId,
      challenge,
      signature
    });
  }

  if (record.keyType === 'secret_key' && record.rawDeviceKey) {
    return sendCommand('/api/v1/auth/device-key/verify', 'POST', {
      deviceKey: record.rawDeviceKey
    });
  }

  throw new Error('Stored Device Security Key is unreadable. Please sign in with email & password and re-register this device.');
}

export function createPortableKeyFilePayload({ deviceKey, rawDeviceKey, actor, endpoint = '' }) {
  return {
    format: 'numberone-bridge-device-key-v1',
    keyId: deviceKey.keyId,
    deviceName: deviceKey.deviceName,
    principalId: deviceKey.principalId,
    email: actor?.email || '',
    endpoint: endpoint || (typeof window !== 'undefined' ? window.location.origin : ''),
    createdAt: deviceKey.createdAt,
    deviceKey: rawDeviceKey
  };
}

export function downloadPortableKeyFile(payload) {
  const slug = String(payload.deviceName || 'bridge-device')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'bridge-device';
  const filename = `${slug}.n1b-device-key.json`;
  const blob = new Blob([`${JSON.stringify(payload, null, 2)}\n`], {
    type: 'application/json;charset=utf-8'
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
    a.remove();
  }, 500);
  return filename;
}

export function parsePortableKeyFileText(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) {
    throw new Error('Selected key file is empty.');
  }
  if (trimmed.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('Invalid JSON in Device Security Key file.');
    }
    const raw =
      typeof parsed?.deviceKey === 'string'
        ? parsed.deviceKey.trim()
        : typeof parsed?.rawDeviceKey === 'string'
          ? parsed.rawDeviceKey.trim()
          : '';
    if (!raw || !raw.startsWith('n1b_dkey_')) {
      throw new Error('Key file does not contain a valid n1b_dkey_... security key.');
    }
    return {
      deviceKey: raw,
      deviceName: typeof parsed.deviceName === 'string' ? parsed.deviceName : 'Portable Key File',
      email: typeof parsed.email === 'string' ? parsed.email : ''
    };
  }
  const match = /\bn1b_dkey_[A-Za-z0-9_-]{24,}\b/.exec(trimmed);
  if (!match) {
    throw new Error('File does not contain a valid Number One Bridge device security key (n1b_dkey_...).');
  }
  return {
    deviceKey: match[0],
    deviceName: 'Portable Key File',
    email: ''
  };
}
