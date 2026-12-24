import {
  clearStoredDeviceKey,
  createPortableKeyFilePayload,
  downloadPortableKeyFile,
  enrollCurrentDeviceKey,
  getStoredDeviceKeyMeta,
  parsePortableKeyFileText,
  signInWithStoredDeviceKey,
  suggestDeviceName
} from './js/device-keys.js';
import { Bridge3DStage } from './js/bridge-3d-stage.js';
import { svgGlyph } from './js/formatters.js';
import { KarenStreamCanvas } from './js/karen-canvas.js';
import { BridgeRenderer } from './js/renderers.js';
import { SseTransport } from './js/sse-transport.js';
import { BridgeStreamStore } from './js/stream-store.js';
import { DEFAULT_TIME_RANGE, resolveTimeRange } from './js/time-range.js';

const $ = (id) => document.getElementById(id);

function stripTrailingSlashes(raw) {
  const s = String(raw || '').trim();
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end -= 1;
  return s.slice(0, end);
}

function sanitizeBasePath(raw) {
  const cleaned = stripTrailingSlashes(raw);
  if (!cleaned || cleaned === '/') return '';
  if (!cleaned.startsWith('/') || cleaned.startsWith('//') || cleaned.includes('..')) return '';
  return /^\/[A-Za-z0-9/_\-.]*$/.test(cleaned) ? cleaned : '';
}

function sanitizeRemoteEndpoint(raw) {
  const cleaned = stripTrailingSlashes(raw);
  if (!cleaned) return '';
  try {
    const parsed = new URL(cleaned);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
      return '';
    }
    const safePath = sanitizeBasePath(parsed.pathname);
    return `${parsed.origin}${safePath}`;
  } catch {
    return '';
  }
}

function toLocalDateInputValue(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function toLocalDateTimeInputValue(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const viewerConfig = (typeof window !== 'undefined' && window.__BRIDGE_MAIN_VIEWER_CONFIG__) || {};
const defaultBasePath = sanitizeBasePath(viewerConfig.basePath || '');

const authState = {
  baseUrl: sanitizeRemoteEndpoint(sessionStorage.getItem('n1b_base_url') || '') || defaultBasePath,
  token: sessionStorage.getItem('n1b_token') || '',
  principal: 'system:admin'
};

function getSafeApiBase() {
  return authState.baseUrl === defaultBasePath
    ? defaultBasePath
    : sanitizeRemoteEndpoint(authState.baseUrl) || defaultBasePath;
}

function commandHeaders() {
  const headers = {
    'Content-Type': 'application/json',
    'X-Requested-With': 'numberone-bridge'
  };
  if (authState.token) {
    headers.Authorization = `Bearer ${authState.token}`;
  } else if (store.server.devHeaderAuth && authState.principal) {
    headers['X-Bridge-Principal'] = authState.principal;
  }
  return headers;
}

/**
 * Strictly for event-sourced CQRS write commands (POST / PUT / PATCH / DELETE).
 * All live & historical reads flow exclusively over Server-Sent Events (SSE).
 */
async function sendCommand(apiPath, method, bodyObj = {}) {
  if (typeof apiPath !== 'string' || !apiPath.startsWith('/api/v1/')) {
    throw new Error('Invalid Bridge API command path.');
  }
  const safeBase = getSafeApiBase();
  const isCrossOrigin = safeBase.startsWith('http://') || safeBase.startsWith('https://');
  const targetUrl = `${safeBase}${apiPath}`;
  const init = {
    method,
    headers: commandHeaders(),
    credentials: isCrossOrigin ? 'include' : 'same-origin'
  };
  if (method !== 'DELETE' || (bodyObj && Object.keys(bodyObj).length > 0)) {
    init.body = JSON.stringify(bodyObj);
  }
  const res = await fetch(targetUrl, init);
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const msg = data?.error?.message || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

function getLocalAuthMeta() {
  const tm = typeof transport !== 'undefined' ? transport.getMetrics() : null;
  const enabled =
    store?.server?.localAuthEnabled !== undefined
      ? Boolean(store.server.localAuthEnabled)
      : tm?.serverLocalAuthEnabled !== undefined
        ? Boolean(tm.serverLocalAuthEnabled)
        : viewerConfig.localAuthEnabled !== undefined
          ? Boolean(viewerConfig.localAuthEnabled)
          : true;
  const needsSetup =
    store?.server?.localNeedsSetup !== undefined
      ? Boolean(store.server.localNeedsSetup)
      : tm?.serverLocalNeedsSetup !== undefined
        ? Boolean(tm.serverLocalNeedsSetup)
        : Boolean(viewerConfig.localNeedsSetup);
  const adminEmail =
    store?.server?.localAdminEmail ??
    tm?.serverLocalAdminEmail ??
    viewerConfig.localAdminEmail ??
    'onimurasame@gmail.com';
  return { enabled, needsSetup, adminEmail };
}

function getGoogleOAuthMeta() {
  const tm = typeof transport !== 'undefined' ? transport.getMetrics() : null;
  const enabled = Boolean(
    store?.server?.googleOAuthEnabled ||
      tm?.serverGoogleOAuthEnabled ||
      viewerConfig.googleOAuthEnabled
  );
  const mode =
    store?.server?.googleOAuthMode ||
    tm?.serverGoogleOAuthMode ||
    viewerConfig.googleOAuthMode ||
    (enabled ? 'oauth_code' : null);
  const clientId =
    store?.server?.googleClientId ||
    tm?.serverGoogleClientId ||
    viewerConfig.googleClientId ||
    null;
  return { enabled, mode, clientId };
}

let gisScriptPromise = null;
let gisInitInFlight = null;
let gisInitializedClientId = null;

function ensureGisScriptLoaded() {
  if (typeof window !== 'undefined' && window.google?.accounts?.id) {
    return Promise.resolve(true);
  }
  if (gisScriptPromise) return gisScriptPromise;
  gisScriptPromise = new Promise((resolve) => {
    const existing = document.querySelector('script[data-n1b-gis="1"]');
    if (existing) {
      existing.addEventListener('load', () => resolve(Boolean(window.google?.accounts?.id)), { once: true });
      existing.addEventListener('error', () => resolve(false), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.dataset.n1bGis = '1';
    script.onload = () => resolve(Boolean(window.google?.accounts?.id));
    script.onerror = () => resolve(false);
    document.head.appendChild(script);
  });
  return gisScriptPromise;
}

async function handleGisCredentialResponse(response) {
  const credential = typeof response?.credential === 'string' ? response.credential.trim() : '';
  if (!credential) {
    store.setAuthError('oauth_failed');
    return;
  }
  const modalFb = $('modal-oauth-feedback');
  if (modalFb) modalFb.hidden = true;
  try {
    await sendCommand('/api/v1/auth/google/id-token', 'POST', { credential });
    const dlg = $('token-dialog');
    if (dlg?.open) dlg.close();
    gisInitializedClientId = null;
    store.setAuthError(null);
    renderer.resetCaches();
    store.resetForPrincipalSwitch();
    connectActiveSse({ resumeCursor: false });
  } catch (err) {
    const msg = err?.message || 'Google sign-in failed.';
    if (/not authorized|email/i.test(msg)) {
      store.setAuthError('email_not_allowed');
    } else {
      store.setAuthError('oauth_failed');
    }
    const bannerMsg = $('auth-banner-msg');
    if (bannerMsg) bannerMsg.textContent = msg;
    if (modalFb) {
      modalFb.hidden = false;
      modalFb.className = 'cmd-feedback err';
      modalFb.textContent = msg;
    }
  }
}

async function renderGisButtons({ forceRefresh = false } = {}) {
  const { enabled, mode, clientId } = getGoogleOAuthMeta();
  if (!enabled || mode !== 'gis' || !clientId) return false;
  if (gisInitInFlight) return gisInitInFlight;

  gisInitInFlight = (async () => {
    const loaded = await ensureGisScriptLoaded();
    if (!loaded || !window.google?.accounts?.id) return false;

    const safeBase = getSafeApiBase();
    const isCrossOrigin = safeBase.startsWith('http://') || safeBase.startsWith('https://');
    let nonce;
    if (forceRefresh || gisInitializedClientId !== clientId) {
      try {
        const res = await fetch(`${safeBase}/api/v1/auth/google/nonce`, {
          cache: 'no-store',
          credentials: isCrossOrigin ? 'include' : 'same-origin'
        });
        if (res.ok) {
          const data = await res.json();
          if (typeof data?.nonce === 'string' && data.nonce) nonce = data.nonce;
        }
      } catch {
        // Proceed cleanly even if nonce endpoint had transient network issue
      }

      window.google.accounts.id.initialize({
        client_id: clientId,
        ...(nonce ? { nonce } : {}),
        callback: (resp) => {
          void handleGisCredentialResponse(resp);
        },
        auto_select: false,
        ux_mode: 'popup'
      });
      gisInitializedClientId = clientId;
    }

    const theme = document.documentElement.dataset.theme === 'light' ? 'outline' : 'filled_black';
    const slots = [
      { slotId: 'gis-banner-btn-slot', fallbackId: 'auth-banner-google-btn', size: 'medium', width: 200 },
      { slotId: 'gis-modal-btn-slot', fallbackId: 'modal-google-login-btn', size: 'large', width: 320 }
    ];
    for (const s of slots) {
      const slot = $(s.slotId);
      const fallback = $(s.fallbackId);
      if (!slot) continue;
      slot.hidden = false;
      if (forceRefresh || slot.childElementCount === 0) {
        slot.innerHTML = '';
        window.google.accounts.id.renderButton(slot, {
          type: 'standard',
          theme,
          size: s.size,
          text: 'signin_with',
          shape: 'rectangular',
          width: s.width
        });
      }
      if (fallback && slot.childElementCount > 0) {
        fallback.hidden = true;
      }
    }
    return true;
  })().finally(() => {
    gisInitInFlight = null;
  });

  return gisInitInFlight;
}

function startGoogleLogin() {
  const { mode } = getGoogleOAuthMeta();
  if (mode === 'gis') {
    void (async () => {
      const ok = await renderGisButtons({ forceRefresh: true });
      if (ok && typeof window.google?.accounts?.id?.prompt === 'function') {
        window.google.accounts.id.prompt();
      }
      const dlg = $('token-dialog');
      if (dlg && !dlg.open) {
        $('auth-token-btn')?.click();
      }
    })();
    return;
  }
  const safeBase = getSafeApiBase();
  const returnTo = `${window.location.pathname}${window.location.search}`;
  const loginUrl = `${safeBase}/api/v1/auth/google/login?returnTo=${encodeURIComponent(returnTo)}`;
  window.location.assign(loginUrl);
}

function showModalAuthFeedback(message, isError = false) {
  const el = $('modal-oauth-feedback');
  if (!el) return;
  if (!message) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  el.className = `cmd-feedback ${isError ? 'err' : 'ok'}`;
  el.textContent = message;
}

function completeSessionSignIn() {
  const dlg = $('token-dialog');
  if (dlg?.open) dlg.close();
  gisInitializedClientId = null;
  store.setAuthError(null);
  store.setLocalAuthConfig({ needsSetup: false });
  renderer.resetCaches();
  store.resetForPrincipalSwitch();
  connectActiveSse({ resumeCursor: false });
}

async function handleOneClickDeviceLogin() {
  showModalAuthFeedback('');
  const bannerBtn = $('auth-banner-device-btn');
  const modalBtn = $('modal-device-login-btn');
  if (bannerBtn) bannerBtn.disabled = true;
  if (modalBtn) modalBtn.disabled = true;
  try {
    await signInWithStoredDeviceKey({
      baseUrl: getSafeApiBase(),
      sendCommand
    });
    completeSessionSignIn();
  } catch (err) {
    const msg = err?.message || 'Device security key sign-in failed.';
    if (/revoked|unknown|not found|no longer active/i.test(msg)) {
      await clearStoredDeviceKey(getSafeApiBase());
      store.markTransportDirty();
    }
    const bannerMsg = $('auth-banner-msg');
    if (bannerMsg) bannerMsg.textContent = msg;
    showModalAuthFeedback(msg, true);
  } finally {
    if (bannerBtn) bannerBtn.disabled = false;
    if (modalBtn) modalBtn.disabled = false;
  }
}

async function handleKeyFileLogin(file) {
  if (!file) return;
  showModalAuthFeedback('');
  try {
    const text = await file.text();
    const parsed = parsePortableKeyFileText(text);
    await sendCommand('/api/v1/auth/device-key/verify', 'POST', {
      deviceKey: parsed.deviceKey
    });
    completeSessionSignIn();
  } catch (err) {
    const msg = err?.message || 'Portable device key sign-in failed.';
    const bannerMsg = $('auth-banner-msg');
    if (bannerMsg) bannerMsg.textContent = msg;
    showModalAuthFeedback(msg, true);
  }
}

async function signOutOAuth() {
  try {
    await sendCommand('/api/v1/auth/logout', 'POST', {});
  } catch {
    // Even if server logout returned an error, clear local session state and reconnect
  }
  gisInitializedClientId = null;
  const dialog = $('token-dialog');
  if (dialog?.open) dialog.close();
  const settingsDialog = $('settings-dialog');
  if (settingsDialog?.open) settingsDialog.close();
  store.setAuthError(null);
  renderer.resetCaches();
  store.resetForPrincipalSwitch();
  connectActiveSse({ resumeCursor: false });
}

function showCommandFeedback(message, isError = false) {
  const el = $('cmd-feedback');
  if (!el) return;
  el.hidden = false;
  el.className = `cmd-feedback ${isError ? 'err' : 'ok'}`;
  el.textContent = message;
}

function showSettingsFeedback(message, isError = false) {
  const el = $('settings-feedback');
  if (!el) return;
  if (!message) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  el.className = `cmd-feedback ${isError ? 'err' : 'ok'}`;
  el.textContent = message;
}

const renderer = new BridgeRenderer({
  getStoredDeviceKey: () => getStoredDeviceKeyMeta(getSafeApiBase()),
  getSuggestedDeviceName: () => suggestDeviceName(),
  onAuthBannerVisible: () => {
    const { mode } = getGoogleOAuthMeta();
    if (mode === 'gis') {
      void renderGisButtons();
    }
  },
  onInspectStream: (repoId, taskStreamId = '') => store.selectStream(repoId, taskStreamId),
  onToggleStreamPause: (repoId) => store.toggleStreamPause(repoId),
  onToggleStreamTasks: (repoId, currentlyExpanded) =>
    store.toggleStreamTasksExpanded(repoId, currentlyExpanded),
  onFocusStream: (repoId) => store.setFocusedRepo(repoId),
  onClearFocus: () => {
    if (store.focusedRepoId) store.setFocusedRepo(null);
    bridge3DStage?.flyOverview(true);
  },
  onSimQuake: (repoId) => bridge3DStage?.triggerEarthquake(repoId, true),
  onSimTsunami: (repoId) => bridge3DStage?.triggerTsunami(repoId, true),
  get3DState: () => bridge3DStage?.getState() || { mode: '2d', waterPct: 70 },
  get3DStreamMeta: (repoId) => bridge3DStage?.getStreamVisualMeta(repoId) || null,
  onHoverStream: (repoId) => store.setHoveredRepo(repoId),
  onUnlockPoint: () => store.setLockedPoint(null),
  onToggleBucketCollapse: (bucketKey) => store.toggleBucketCollapse(bucketKey),
  onInspectorCategoryChange: (category) => store.setInspectorCategoryFilter(category),
  onInspectorTaskFilterChange: (taskStreamId) => store.setInspectorTaskFilter(taskStreamId),
  onOpenMoveStream: (repoId) => store.setCategoryAction({ mode: 'move-stream', repoId }),
  onArchiveStream: async (repoId) => {
    const stream = store.streamsById.get(repoId);
    if (!stream) return { ok: false };
    const archivedGroup = store.getArchivedGroupForTenant(stream.tenantId);
    if (!archivedGroup) {
      store.showCategoryNotice('Persistent Archived category not found for this tenant.', true);
      return { ok: false };
    }
    try {
      await sendCommand(`/api/v1/repos/${encodeURIComponent(repoId)}/move`, 'POST', {
        targetGroupId: archivedGroup.groupId
      });
      store.showCategoryNotice(`Archived ${stream.name} (hidden in Archived)`);
      return { ok: true };
    } catch (err) {
      store.showCategoryNotice(err.message, true);
      return { ok: false, message: err.message };
    }
  },
  onOpenMergeStream: (repoId) => store.setCategoryAction({ mode: 'merge-stream', repoId }),
  onOpenDeleteStream: (repoId) => store.setCategoryAction({ mode: 'delete-stream', repoId }),
  onCreateCategory: async (tenantId, { name, slug, description }) => {
    try {
      const res = await sendCommand(`/api/v1/tenants/${encodeURIComponent(tenantId)}/groups`, 'POST', {
        name,
        slug,
        description: description || ''
      });
      store.showCategoryNotice(`Category created · ${res.group?.name || name}`);
      return { ok: true };
    } catch (err) {
      store.showCategoryNotice(err.message, true);
      return { ok: false, message: err.message };
    }
  },
  onUpdateCategory: async (groupId, { name, description }) => {
    try {
      const res = await sendCommand(`/api/v1/groups/${encodeURIComponent(groupId)}`, 'PATCH', {
        name,
        description
      });
      store.showCategoryNotice(`Category updated · ${res.group?.name || name}`);
      return { ok: true };
    } catch (err) {
      store.showCategoryNotice(err.message, true);
      return { ok: false, message: err.message };
    }
  },
  onArchiveCategory: async (groupId, reassignToGroupId) => {
    try {
      const groupName = store.groupsById.get(groupId)?.name || groupId;
      if (reassignToGroupId) {
        const toMove = Array.from(store.streamsById.values()).filter((s) => s.groupId === groupId);
        for (const stream of toMove) {
          await sendCommand(`/api/v1/repos/${encodeURIComponent(stream.repoId)}/move`, 'POST', {
            targetGroupId: reassignToGroupId
          });
        }
      }
      await sendCommand(`/api/v1/groups/${encodeURIComponent(groupId)}`, 'DELETE', {});
      store.showCategoryNotice(`Category archived · ${groupName}`);
      return { ok: true };
    } catch (err) {
      const msg =
        typeof err.message === 'string' && err.message.startsWith('Route not found:')
          ? `${err.message} (restart numberone-bridge service to load updated backend routes)`
          : err.message;
      store.showCategoryNotice(msg, true);
      return { ok: false, message: msg };
    }
  },
  onMoveStreamCategory: async (repoId, targetGroupId) => {
    try {
      const targetName = store.groupsById.get(targetGroupId)?.name || targetGroupId;
      const streamName = store.streamsById.get(repoId)?.name || repoId;
      await sendCommand(`/api/v1/repos/${encodeURIComponent(repoId)}/move`, 'POST', {
        targetGroupId
      });
      store.showCategoryNotice(`Moved ${streamName} → ${targetName}`);
      return { ok: true };
    } catch (err) {
      const msg =
        typeof err.message === 'string' && err.message.startsWith('Route not found:')
          ? `${err.message} (restart numberone-bridge service to load updated backend routes)`
          : err.message;
      store.showCategoryNotice(msg, true);
      return { ok: false, message: msg };
    }
  },
  onMergeStream: async (sourceRepoId, targetRepoId) => {
    try {
      const srcName = store.streamsById.get(sourceRepoId)?.name || sourceRepoId;
      const tgtName = store.streamsById.get(targetRepoId)?.name || targetRepoId;
      const res = await sendCommand(`/api/v1/repos/${encodeURIComponent(sourceRepoId)}/merge`, 'POST', {
        targetRepoId
      });
      const copied = typeof res.mergedEventsCount === 'number' ? res.mergedEventsCount : 0;
      const skipped = typeof res.duplicateEventsSkipped === 'number' ? res.duplicateEventsSkipped : 0;
      const dupSuffix = skipped > 0 ? `, ${skipped} dup skipped` : '';
      store.showCategoryNotice(`Merged ${srcName} → ${tgtName} (+${copied} ev${dupSuffix})`);
      return { ok: true, result: res };
    } catch (err) {
      const msg =
        typeof err.message === 'string' && err.message.startsWith('Route not found:')
          ? `${err.message} (restart numberone-bridge service to load updated backend routes)`
          : err.message;
      store.showCategoryNotice(msg, true);
      return { ok: false, message: msg };
    }
  },
  onDeleteStream: async (repoId) => {
    try {
      const streamName = store.streamsById.get(repoId)?.name || repoId;
      await sendCommand(`/api/v1/repos/${encodeURIComponent(repoId)}`, 'DELETE', {});
      store.showCategoryNotice(`Deleted stream · ${streamName}`);
      return { ok: true };
    } catch (err) {
      const msg =
        typeof err.message === 'string' && err.message.startsWith('Route not found:')
          ? `${err.message} (restart numberone-bridge service to load updated backend routes)`
          : err.message;
      store.showCategoryNotice(msg, true);
      return { ok: false, message: msg };
    }
  },
  // ---- Settings -> Maintenance CRUD Actions ----
  onSettingsAddUser: async ({ displayName, email, kind, isAdmin, password }) => {
    try {
      const res = await sendCommand('/api/v1/users', 'POST', {
        displayName,
        email,
        kind,
        isAdmin: Boolean(isAdmin),
        ...(password ? { password } : {})
      });
      showSettingsFeedback(`User added · ${res.principal?.displayName || displayName}`);
      return { ok: true };
    } catch (err) {
      showSettingsFeedback(err.message, true);
      return { ok: false, message: err.message };
    }
  },
  onSettingsUpdateUser: async (principalId, payload) => {
    try {
      const res = await sendCommand(`/api/v1/users/${encodeURIComponent(principalId)}`, 'PATCH', payload);
      showSettingsFeedback(`User updated · ${res.principal?.displayName || principalId}`);
      return { ok: true };
    } catch (err) {
      showSettingsFeedback(err.message, true);
      return { ok: false, message: err.message };
    }
  },
  onSettingsDeleteUser: async (principalId, displayName) => {
    try {
      await sendCommand(`/api/v1/users/${encodeURIComponent(principalId)}`, 'DELETE', {});
      showSettingsFeedback(`User deleted · ${displayName || principalId}`);
      return { ok: true };
    } catch (err) {
      showSettingsFeedback(err.message, true);
      return { ok: false, message: err.message };
    }
  },
  onSettingsEnrollThisDevice: async (deviceName) => {
    try {
      const res = await enrollCurrentDeviceKey({
        baseUrl: getSafeApiBase(),
        deviceName,
        sendCommand,
        actor: store.actor
      });
      showSettingsFeedback(
        `Device Security Key saved on this device · ${res.deviceKey.deviceName} (${res.mode === 'ecdsa_p256' ? 'ECDSA P-256' : 'Secret Key'})`
      );
      store.markTransportDirty();
      renderer.renderSettingsMaintenance(store, true);
      return { ok: true };
    } catch (err) {
      showSettingsFeedback(err.message || 'Could not save device security key.', true);
      return { ok: false, message: err.message };
    }
  },
  onSettingsGeneratePortableKey: async (deviceName) => {
    try {
      const res = await sendCommand('/api/v1/auth/device-keys', 'POST', {
        deviceName: deviceName || 'Portable Device Key',
        keyType: 'secret_key'
      });
      const payload = createPortableKeyFilePayload({
        deviceKey: res.deviceKey,
        rawDeviceKey: res.rawDeviceKey,
        actor: store.actor,
        endpoint: getSafeApiBase()
      });
      const filename = downloadPortableKeyFile(payload);
      showSettingsFeedback(
        `Portable Security Key generated & downloaded (${filename}) — keep this file safe on your device or USB.`
      );
      return { ok: true, filename };
    } catch (err) {
      showSettingsFeedback(err.message || 'Could not generate portable key file.', true);
      return { ok: false, message: err.message };
    }
  },
  onSettingsRevokeDeviceKey: async (keyId, deviceName, isThisDevice) => {
    try {
      await sendCommand(`/api/v1/auth/device-keys/${encodeURIComponent(keyId)}`, 'DELETE', {});
      if (isThisDevice) {
        await clearStoredDeviceKey(getSafeApiBase());
      }
      showSettingsFeedback(`Device Security Key revoked · ${deviceName || keyId}`);
      store.markTransportDirty();
      renderer.renderSettingsMaintenance(store, true);
      return { ok: true };
    } catch (err) {
      showSettingsFeedback(err.message || 'Could not revoke device key.', true);
      return { ok: false, message: err.message };
    }
  },
  onSettingsAddTenant: async ({ name, slug, description }) => {
    try {
      const res = await sendCommand('/api/v1/tenants', 'POST', {
        name,
        slug,
        description: description || ''
      });
      showSettingsFeedback(`Tenant created · ${res.tenant?.name || name} (with persistent Archived category)`);
      return { ok: true };
    } catch (err) {
      showSettingsFeedback(err.message, true);
      return { ok: false, message: err.message };
    }
  },
  onSettingsUpdateTenant: async (tenantId, { name, description }) => {
    try {
      const res = await sendCommand(`/api/v1/tenants/${encodeURIComponent(tenantId)}`, 'PATCH', {
        name,
        description
      });
      showSettingsFeedback(`Tenant updated · ${res.tenant?.name || name}`);
      return { ok: true };
    } catch (err) {
      showSettingsFeedback(err.message, true);
      return { ok: false, message: err.message };
    }
  },
  onSettingsDeleteTenant: async (tenantId, name) => {
    try {
      await sendCommand(`/api/v1/tenants/${encodeURIComponent(tenantId)}`, 'DELETE', {});
      showSettingsFeedback(`Tenant deleted · ${name || tenantId}`);
      return { ok: true };
    } catch (err) {
      showSettingsFeedback(err.message, true);
      return { ok: false, message: err.message };
    }
  },
  onSettingsMergeTenant: async (sourceTenantId, targetTenantId, sourceName) => {
    try {
      const targetName = store.tenantsById.get(targetTenantId)?.name || targetTenantId;
      const res = await sendCommand(
        `/api/v1/tenants/${encodeURIComponent(sourceTenantId)}/merge`,
        'POST',
        { targetTenantId }
      );
      const movedRepos = (res.reposMerged || 0) + (res.reposMigrated || 0);
      showSettingsFeedback(
        `Merged ${sourceName || sourceTenantId} → ${targetName} (${movedRepos} stream${movedRepos === 1 ? '' : 's'}, +${res.mergedEventsCount || 0} ev)`
      );
      return { ok: true, result: res };
    } catch (err) {
      showSettingsFeedback(err.message, true);
      return { ok: false, message: err.message };
    }
  },
  onSettingsAddCategory: async (tenantId, { name, slug, description }) => {
    try {
      const res = await sendCommand(`/api/v1/tenants/${encodeURIComponent(tenantId)}/groups`, 'POST', {
        name,
        slug,
        description: description || ''
      });
      showSettingsFeedback(`Category created · ${res.group?.name || name}`);
      return { ok: true };
    } catch (err) {
      showSettingsFeedback(err.message, true);
      return { ok: false, message: err.message };
    }
  },
  onSettingsUpdateCategory: async (groupId, { name, description }) => {
    try {
      const res = await sendCommand(`/api/v1/groups/${encodeURIComponent(groupId)}`, 'PATCH', {
        name,
        description
      });
      showSettingsFeedback(`Category updated · ${res.group?.name || name}`);
      return { ok: true };
    } catch (err) {
      showSettingsFeedback(err.message, true);
      return { ok: false, message: err.message };
    }
  },
  onSettingsDeleteCategory: async (groupId, name, reassignToGroupId) => {
    try {
      if (reassignToGroupId) {
        const toMove = Array.from(store.streamsById.values()).filter((s) => s.groupId === groupId);
        for (const stream of toMove) {
          await sendCommand(`/api/v1/repos/${encodeURIComponent(stream.repoId)}/move`, 'POST', {
            targetGroupId: reassignToGroupId
          });
        }
      }
      await sendCommand(`/api/v1/groups/${encodeURIComponent(groupId)}`, 'DELETE', {});
      showSettingsFeedback(`Category deleted · ${name || groupId}`);
      return { ok: true };
    } catch (err) {
      showSettingsFeedback(err.message, true);
      return { ok: false, message: err.message };
    }
  },
  onEmitStreamEvent: async (repoId, { type, harness, summary }) => {
    try {
      await sendCommand(`/api/v1/repos/${encodeURIComponent(repoId)}/streams/events`, 'POST', {
        type,
        harness,
        summary,
        tags: ['manual-ui'],
        payload: { triggeredFrom: 'bridge-ui-karen' }
      });
      return { ok: true, message: '202 Accepted — streaming via SSE' };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  },
  onGrantRepoRole: async (repoId, principalId, role) => {
    if (!principalId) return { ok: false, message: 'Principal ID required.' };
    try {
      await sendCommand(
        `/api/v1/repos/${encodeURIComponent(repoId)}/members/${encodeURIComponent(principalId)}`,
        'PUT',
        { role }
      );
      return { ok: true, message: `Granted ${role} to ${principalId}` };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  },
  onTransferRepoOwnership: async (repoId, newOwnerId) => {
    if (!newOwnerId) return { ok: false, message: 'New owner ID required.' };
    try {
      await sendCommand(`/api/v1/repos/${encodeURIComponent(repoId)}/transfer-ownership`, 'POST', {
        newOwnerId,
        previousOwnerRole: 'reader'
      });
      return { ok: true, message: `Transferred to ${newOwnerId}` };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  }
});

const store = new BridgeStreamStore((dirty, s) => {
  const tm = transport.getMetrics();
  bridge3DStage?.syncFromStore(Date.now(), tm);
  renderer.flush(dirty, s, tm);
});

let karenCanvas = null;
let bridge3DStage = null;
let pendingCliAuthCode = null;
let cliAuthPromptedSignIn = false;
let cliAuthDialogShownForCode = null;
let openAuthDialogRef = null;

function normalizeCliAuthCodeParam(raw) {
  if (typeof raw !== 'string') return null;
  const compact = raw.trim().toUpperCase().replace(/[\s-]+/g, '');
  if (!/^[A-HJ-NP-Z2-9]{8}$/.test(compact)) return null;
  return `${compact.slice(0, 4)}-${compact.slice(4)}`;
}

function clearCliAuthFromUrl() {
  try {
    const curUrl = new URL(window.location.href);
    if (!curUrl.searchParams.has('cliAuth')) return;
    curUrl.searchParams.delete('cliAuth');
    const cleaned = `${curUrl.pathname}${curUrl.searchParams.toString() ? `?${curUrl.searchParams.toString()}` : ''}${curUrl.hash}`;
    window.history.replaceState({}, '', cleaned);
  } catch {
    // Ignore URL update errors
  }
}

function showCliAuthFeedback(message, isError = false) {
  const el = $('cli-auth-feedback');
  if (!el) return;
  if (!message) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  el.className = `cmd-feedback ${isError ? 'err' : 'ok'}`;
  el.textContent = message;
}

async function openCliAuthApprovalDialog(userCode) {
  const dlg = $('cli-auth-dialog');
  if (!dlg) return;
  const codeEl = $('cli-auth-code-val');
  const devEl = $('cli-auth-device');
  const hostEl = $('cli-auth-host');
  const acctEl = $('cli-auth-account');
  const labelIn = $('cli-auth-label-input');
  const approveBtn = $('cli-auth-approve-btn');
  const denyBtn = $('cli-auth-deny-btn');

  if (codeEl) codeEl.textContent = userCode;
  if (devEl) devEl.textContent = 'Loading…';
  if (hostEl) hostEl.textContent = '—';
  if (acctEl && store.actor) {
    const roleTag = store.actor.isSystemAdmin ? ' (System Admin)' : '';
    acctEl.textContent = `${store.actor.displayName || store.actor.principalId} · ${store.actor.email || store.actor.principalId}${roleTag}`;
  }
  showCliAuthFeedback('');
  if (approveBtn) approveBtn.disabled = true;
  if (denyBtn) denyBtn.disabled = true;

  const tokenDlg = $('token-dialog');
  if (tokenDlg?.open) tokenDlg.close();
  if (!dlg.open) dlg.showModal();

  try {
    const safeBase = getSafeApiBase();
    const isCrossOrigin = safeBase.startsWith('http://') || safeBase.startsWith('https://');
    const res = await fetch(`${safeBase}/api/v1/auth/cli/pending/${encodeURIComponent(userCode)}`, {
      headers: commandHeaders(),
      credentials: isCrossOrigin ? 'include' : 'same-origin',
      cache: 'no-store'
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    if (!res.ok || !data.pending) {
      throw new Error(data?.error?.message || `HTTP ${res.status}`);
    }
    const p = data.pending;
    if (codeEl) codeEl.textContent = p.userCode || userCode;
    if (devEl) devEl.textContent = p.deviceName || p.client || 'numberone-cli';
    if (hostEl) hostEl.textContent = p.hostname || 'workstation';
    if (labelIn) labelIn.value = p.label || `n1-cli:${p.hostname || 'workstation'}`;
    if (p.status !== 'pending') {
      showCliAuthFeedback(`This CLI login request is already ${p.status}.`, p.status !== 'approved');
      return;
    }
    if (approveBtn) approveBtn.disabled = false;
    if (denyBtn) denyBtn.disabled = false;
  } catch (err) {
    showCliAuthFeedback(err?.message || 'Could not load CLI login request.', true);
  }
}

const transport = new SseTransport({
  onTransportChange: () => store.markTransportDirty(),
  onSnapshot: (payload, kind) => {
    store.applySnapshot(payload, kind);
    if (pendingCliAuthCode && store.actor && cliAuthDialogShownForCode !== pendingCliAuthCode) {
      cliAuthDialogShownForCode = pendingCliAuthCode;
      void openCliAuthApprovalDialog(pendingCliAuthCode);
    }
  },
  onHistoryBatch: (payload) => store.applyHistoryBatch(payload),
  onHistoryComplete: (payload) => store.applyHistoryComplete(payload),
  onStreamGrowth: (payload) => {
    const applied = store.applyStreamGrowth(payload);
    if (!applied) transport.reconnectFresh();
  },
  onTopologyChanged: (payload) => {
    store.applyTopologyChanged(payload);
    if (
      (payload?.type === 'repo.merged' || payload?.type === 'tenant.merged') &&
      store.historyStatus.hydratedSinceMs !== null
    ) {
      transport.reconnectWithHistory(store.getHistoryQueryForCurrentRange());
    }
  },
  onHeartbeat: (payload) => store.applyHeartbeat(payload),
  onRuntimeStatus: (payload) => store.applyRuntimeStatus(payload),
  onIntegrityVerified: (report) => store.applyIntegrityReport(report),
  onAuthRequired: (_msg, info) => {
    if (info) {
      store.setLocalAuthConfig({
        enabled: info.localAuthEnabled,
        needsSetup: info.localNeedsSetup,
        adminEmail: info.localAdminEmail
      });
      store.setGoogleOAuthConfig({
        enabled: info.googleOAuthEnabled,
        mode: info.googleOAuthMode,
        clientId: info.googleClientId
      });
    }
    store.markTransportDirty();
    if (pendingCliAuthCode && !cliAuthPromptedSignIn && typeof openAuthDialogRef === 'function') {
      cliAuthPromptedSignIn = true;
      void openAuthDialogRef();
    }
  }
});

function connectActiveSse({ resumeCursor = true } = {}) {
  const history = store.getHistoryQueryForCurrentRange();
  transport.connect({
    baseUrl: authState.baseUrl,
    token: authState.token,
    principal: authState.principal,
    resumeCursor,
    history
  });
}

function applyTimeRangeSpec(spec) {
  const res = store.setTimeRange(spec);
  if (res.needsFetch) {
    transport.reconnectWithHistory(res.historyQuery);
  }
  karenCanvas?.draw(Date.now());
}

function updateThemeButton(theme) {
  const btn = $('theme-toggle-btn');
  if (!btn) return;
  btn.innerHTML = svgGlyph(theme === 'dark' ? 'sun' : 'moon', 'glyph glyph-sm');
  btn.title = theme === 'dark' ? 'Switch to light blueprint theme' : 'Switch to dark optical HUD theme';
}

function initTheme() {
  const saved = localStorage.getItem('n1b_theme');
  const initial = saved === 'light' || saved === 'dark' ? saved : 'dark';
  document.documentElement.dataset.theme = initial;
  updateThemeButton(initial);
}

function updatePerspectiveIndicator(activeBtn = null) {
  const tabs = $('perspective-tabs');
  const ind = $('htab-indicator');
  if (!tabs || !ind) return;
  const target = activeBtn || tabs.querySelector('.htab.active');
  if (!target) return;
  const tabsRect = tabs.getBoundingClientRect();
  const btnRect = target.getBoundingClientRect();
  if (btnRect.width <= 0) return;
  ind.style.width = `${btnRect.width}px`;
  ind.style.transform = `translateX(${btnRect.left - tabsRect.left}px)`;
}

function wireTimeRangePicker() {
  const wrap = $('time-range-wrap');
  const btn = $('time-range-btn');
  const resetBtn = $('time-range-reset-btn');
  const popover = $('time-range-popover');
  if (!wrap || !btn || !popover) return { isOpen: () => false, close: () => {}, toggle: () => {} };

  const syncDateDefaults = () => {
    const now = Date.now();
    const dStart = $('tr-date-start');
    const dEnd = $('tr-date-end');
    const dtStart = $('tr-dt-start');
    const dtEnd = $('tr-dt-end');
    if (dStart && !dStart.value) dStart.value = toLocalDateInputValue(now);
    if (dEnd && !dEnd.value) dEnd.value = toLocalDateInputValue(now);
    if (dtStart && !dtStart.value) dtStart.value = toLocalDateTimeInputValue(now - 3_600_000);
    if (dtEnd && !dtEnd.value) dtEnd.value = toLocalDateTimeInputValue(now);
  };

  const setOpen = (open) => {
    popover.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    if (open) {
      syncDateDefaults();
      renderer.renderTimeRangeChrome(store, store.getTimeWindowBounds(Date.now()));
    }
  };

  const toggle = () => setOpen(popover.hidden);
  const close = () => setOpen(false);
  const isOpen = () => !popover.hidden;

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggle();
  });

  resetBtn?.addEventListener('click', () => {
    applyTimeRangeSpec(DEFAULT_TIME_RANGE);
    close();
  });

  document.addEventListener('click', (e) => {
    if (!popover.hidden && !wrap.contains(e.target)) {
      close();
    }
  });

  // Splunk Popover Tabs
  popover.querySelectorAll('[data-tr-tab]').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      const mode = tabBtn.dataset.trTab;
      popover.querySelectorAll('[data-tr-tab]').forEach((b) => {
        const active = b.dataset.trTab === mode;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      popover.querySelectorAll('[data-tr-panel]').forEach((p) => {
        p.classList.toggle('active', p.dataset.trPanel === mode);
      });
      if (mode === 'date-range' || mode === 'datetime-range') {
        syncDateDefaults();
        updateDatePreview();
        updateDateTimePreview();
      } else if (mode === 'relative') {
        updateRelativePreview();
      }
    });
  });

  // Tab 1: Presets
  popover.querySelectorAll('.tr-preset-item[data-preset-id]').forEach((item) => {
    item.addEventListener('click', () => {
      applyTimeRangeSpec({ kind: 'preset', presetId: item.dataset.presetId });
      close();
    });
  });

  // Tab 2: Relative Builder
  const relForm = $('tr-panel-relative');
  const buildRelativeSpec = () => {
    const earliestMode = relForm?.querySelector('[name="relEarliestMode"]:checked')?.value || 'relative';
    const latestMode = relForm?.querySelector('[name="relLatestMode"]:checked')?.value || 'now';
    return {
      kind: 'relative',
      earliestMode,
      earliestAmount: Number($('tr-rel-e-amt')?.value || 15),
      earliestUnit: $('tr-rel-e-unit')?.value || 'm',
      earliestSnap: $('tr-rel-e-snap')?.value || 'none',
      latestMode,
      latestAmount: Number($('tr-rel-l-amt')?.value || 1),
      latestUnit: $('tr-rel-l-unit')?.value || 'm',
      latestSnap: $('tr-rel-l-snap')?.value || 'none'
    };
  };
  const updateRelativePreview = () => {
    const spec = buildRelativeSpec();
    const eInputs = $('tr-rel-earliest-inputs');
    const lInputs = $('tr-rel-latest-inputs');
    if (eInputs) eInputs.hidden = spec.earliestMode === 'beginning';
    if (lInputs) lInputs.hidden = spec.latestMode !== 'relative';
    const resolved = resolveTimeRange(spec, Date.now(), store.getEffectiveJournalBounds());
    const prev = $('tr-rel-preview');
    if (prev) prev.textContent = `${resolved.token} (${resolved.rangeDescription})`;
  };
  relForm?.addEventListener('input', updateRelativePreview);
  relForm?.addEventListener('change', updateRelativePreview);
  relForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    applyTimeRangeSpec(buildRelativeSpec());
    close();
  });

  // Tab 3: Date Range
  const dateForm = $('tr-panel-date-range');
  const buildDateSpec = () => ({
    kind: 'date-range',
    mode: $('tr-date-mode')?.value || 'between',
    startDate: $('tr-date-start')?.value || toLocalDateInputValue(Date.now()),
    endDate: $('tr-date-end')?.value || toLocalDateInputValue(Date.now())
  });
  const updateDatePreview = () => {
    const spec = buildDateSpec();
    const sWrap = $('tr-date-start-wrap');
    const eWrap = $('tr-date-end-wrap');
    if (sWrap) sWrap.hidden = spec.mode === 'before';
    if (eWrap) eWrap.hidden = spec.mode === 'since';
    const resolved = resolveTimeRange(spec, Date.now(), store.getEffectiveJournalBounds());
    const prev = $('tr-date-preview');
    if (prev) prev.textContent = resolved.rangeDescription;
  };
  dateForm?.addEventListener('input', updateDatePreview);
  dateForm?.addEventListener('change', updateDatePreview);
  dateForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    applyTimeRangeSpec(buildDateSpec());
    close();
  });

  // Tab 4: Date & Time Range
  const dtForm = $('tr-panel-datetime-range');
  const buildDateTimeSpec = () => ({
    kind: 'datetime-range',
    startIso: $('tr-dt-start')?.value ? new Date($('tr-dt-start').value).toISOString() : '',
    endIso: $('tr-dt-end')?.value ? new Date($('tr-dt-end').value).toISOString() : '',
    latestNow: Boolean($('tr-dt-latest-now')?.checked)
  });
  const updateDateTimePreview = () => {
    const latestNow = Boolean($('tr-dt-latest-now')?.checked);
    const dtEnd = $('tr-dt-end');
    if (dtEnd) dtEnd.disabled = latestNow;
    const resolved = resolveTimeRange(buildDateTimeSpec(), Date.now(), store.getEffectiveJournalBounds());
    const prev = $('tr-dt-preview');
    if (prev) prev.textContent = resolved.rangeDescription;
  };
  dtForm?.addEventListener('input', updateDateTimePreview);
  dtForm?.addEventListener('change', updateDateTimePreview);
  dtForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    applyTimeRangeSpec(buildDateTimeSpec());
    close();
  });

  return { isOpen, close, toggle };
}

function syncHydrologyReadout(stress) {
  const el = $('viz3d-hydro-readout');
  const slider = $('viz3d-stress-slider');
  const clamped = Math.max(0, Math.min(1, Number(stress || 0)));
  const waterPct = Math.round(70 - clamped * 55);
  if (el) {
    el.textContent =
      clamped < 0.15 ? `WATER ${waterPct}% · GREEN` : clamped < 0.55 ? `WATER ${waterPct}% · STRAIN` : `WATER ${waterPct}% · DROUGHT`;
    el.className = clamped < 0.15 ? 'viz3d-hydro-ok' : clamped < 0.55 ? 'viz3d-hydro-warn' : 'viz3d-hydro-err';
  }
  if (slider && Math.abs(Number(slider.value) - Math.round(clamped * 100)) > 2) {
    slider.value = String(Math.round(clamped * 100));
  }
}

function sync3DModeUi(mode, webglReady) {
  document.querySelectorAll('[data-viz-mode]').forEach((btn) => {
    const isActive = btn.dataset.vizMode === mode;
    btn.classList.toggle('is-active', isActive);
    btn.setAttribute('aria-selected', String(isActive));
    if (!webglReady && btn.dataset.vizMode !== '2d') {
      btn.disabled = true;
      btn.title = 'WebGL unavailable in current browser context (2D Optical active)';
    }
  });
  const geoBar = $('viz3d-biosphere-controls');
  if (geoBar) geoBar.hidden = !webglReady || mode !== 'planets';
  const navBar = $('viz3d-nav-bar');
  if (navBar) navBar.hidden = !webglReady || mode === '2d';
  const fpsPill = $('viz3d-fps-readout');
  if (fpsPill) fpsPill.hidden = !webglReady || mode === '2d';
  const legend2d = $('karen-2d-legend');
  if (legend2d) legend2d.hidden = webglReady && mode !== '2d';
}

function wire3DControls() {
  document.querySelectorAll('[data-viz-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.vizMode;
      bridge3DStage?.setMode(m);
      if (m === '2d') karenCanvas?.resize();
      store.markTransportDirty();
    });
  });

  $('viz3d-overview-btn')?.addEventListener('click', () => {
    if (store.focusedRepoId) store.setFocusedRepo(null);
    bridge3DStage?.flyOverview(true);
  });

  $('viz3d-clear-focus-btn')?.addEventListener('click', () => {
    if (store.focusedRepoId) store.setFocusedRepo(null);
    bridge3DStage?.flyOverview(true);
  });

  const stepFocus = (delta) => {
    const view = store.getCachedView(Date.now());
    const list = view?.visibleStreams || [];
    if (list.length === 0) return;
    const idx = list.findIndex((s) => s.repoId === store.focusedRepoId);
    const next = list[(idx + delta + list.length) % list.length];
    if (next) store.setFocusedRepo(next.repoId);
  };
  $('viz3d-prev-btn')?.addEventListener('click', () => stepFocus(-1));
  $('viz3d-next-btn')?.addEventListener('click', () => stepFocus(1));

  $('viz3d-stress-slider')?.addEventListener('input', (e) => {
    const v = Number(e.target.value) / 100;
    bridge3DStage?.setStressOverride(v);
    syncHydrologyReadout(v);
    renderer.renderFocusDetailsPanel(store.getCachedView(Date.now()), store, transport.getMetrics());
  });
  $('viz3d-btn-green')?.addEventListener('click', () => {
    bridge3DStage?.setStressOverride(null);
    if (bridge3DStage) {
      bridge3DStage.quakeActive = null;
      bridge3DStage.tsunamiActive = null;
    }
    syncHydrologyReadout(0);
    renderer.renderFocusDetailsPanel(store.getCachedView(Date.now()), store, transport.getMetrics());
  });
  $('viz3d-btn-drought')?.addEventListener('click', () => {
    bridge3DStage?.setStressOverride(0.8);
    syncHydrologyReadout(0.8);
    renderer.renderFocusDetailsPanel(store.getCachedView(Date.now()), store, transport.getMetrics());
  });
  $('viz3d-btn-quake')?.addEventListener('click', () => {
    bridge3DStage?.triggerEarthquake(store.focusedRepoId || null, true);
  });
  $('viz3d-btn-tsunami')?.addEventListener('click', () => {
    bridge3DStage?.triggerTsunami(store.focusedRepoId || null, true);
  });
}

function wireEvents() {
  const timePicker = wireTimeRangePicker();
  wire3DControls();

  // Theme toggle
  $('theme-toggle-btn').addEventListener('click', () => {
    const html = document.documentElement;
    const next = html.dataset.theme === 'dark' ? 'light' : 'dark';
    html.dataset.theme = next;
    localStorage.setItem('n1b_theme', next);
    updateThemeButton(next);
    bridge3DStage?.syncTheme();
  });

  // New Event Highlight Effect toggle (default OFF)
  $('fx-toggle-btn').addEventListener('click', () => {
    store.toggleHighlightEffects();
  });

  // Quick-add Category glyph on Dashboard Bar
  $('dash-add-category-btn')?.addEventListener('click', () => {
    const owned = store.getOwnedTenants();
    if (owned.length === 0) return;
    const targetTenantId =
      store.tenantFilter && store.canCreateCategory(store.tenantFilter)
        ? store.tenantFilter
        : owned[0].tenantId;

    // Ensure Tenant view is active so the inline Create Category bar opens right inside the Tenant
    if (store.groupBy !== 'tenant') {
      const tenantTab = $('tab-group-tenant');
      if (tenantTab) tenantTab.click();
    }
    if (store.dashboardCollapsed) {
      store.setDashboardCollapsed(false);
    }
    const bKey = `tenant:${targetTenantId}`;
    if (store.collapsedBuckets.has(bKey)) {
      store.toggleBucketCollapse(bKey);
    }
    store.setCategoryAction({ mode: 'create', tenantId: targetTenantId });
  });

  // Lower-half Collapsible Tenant Dashboard toggle + interactive vertical drag-to-resize
  $('dashboard-collapse-btn').addEventListener('click', () => {
    store.toggleDashboardCollapsed();
  });

  const dashSection = $('tenant-dashboard-section');
  const resizeHandle = $('dashboard-resize-handle');
  if (dashSection && resizeHandle) {
    resizeHandle.addEventListener('dblclick', () => {
      store.toggleDashboardCollapsed();
    });
    resizeHandle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      resizeHandle.setPointerCapture(e.pointerId);
      const viewportH = Math.max(320, window.innerHeight - 44);
      const startY = e.clientY;
      const startRect = dashSection.getBoundingClientRect();
      const startHeight = startRect.height;
      let dragged = false;

      dashSection.classList.add('is-dragging');
      if (store.dashboardCollapsed) {
        store.setDashboardCollapsed(false);
      }

      const onMove = (ev) => {
        const deltaY = startY - ev.clientY;
        if (Math.abs(deltaY) > 3) dragged = true;
        const nextPx = Math.max(48, Math.min(viewportH * 0.74, startHeight + deltaY));
        const pct = Math.round((nextPx / viewportH) * 1000) / 10;
        dashSection.style.setProperty('--dash-basis', `${Math.max(20, Math.min(72, pct))}%`);
        if (nextPx < 74) {
          if (!store.dashboardCollapsed) store.setDashboardCollapsed(true);
        } else if (store.dashboardCollapsed) {
          store.setDashboardCollapsed(false);
        }
        karenCanvas?.resize();
        bridge3DStage?.resize();
      };

      const onUp = () => {
        dashSection.classList.remove('is-dragging');
        resizeHandle.removeEventListener('pointermove', onMove);
        resizeHandle.removeEventListener('pointerup', onUp);
        resizeHandle.removeEventListener('pointercancel', onUp);
        if (!dragged) {
          karenCanvas?.resize();
          bridge3DStage?.resize();
        }
      };

      resizeHandle.addEventListener('pointermove', onMove);
      resizeHandle.addEventListener('pointerup', onUp);
      resizeHandle.addEventListener('pointercancel', onUp);
    });
  }

  // SSE Transport Diagnostics drawer
  const sseStrip = $('sse-status-strip');
  const diagPanel = $('sse-diagnostics-panel');
  sseStrip.addEventListener('click', () => {
    const opening = diagPanel.hidden;
    diagPanel.hidden = !opening;
    sseStrip.setAttribute('aria-expanded', String(opening));
    store.markTransportDirty();
    setTimeout(() => karenCanvas?.resize(), 40);
  });
  $('diag-resync-btn').addEventListener('click', () => transport.reconnectFresh());

  // Auth banner, topbar & modal controls (Local Auth, Device Security Keys, Optional Google OAuth, Bearer Token)
  const openAuthDialog = () => {
    const dialogEl = $('token-dialog');
    const ep = $('endpoint-input');
    if (ep) ep.value = authState.baseUrl === defaultBasePath ? '' : authState.baseUrl;
    $('token-input').value = authState.token;

    const localMeta = getLocalAuthMeta();
    const oauthMeta = getGoogleOAuthMeta();
    const storedKey = getStoredDeviceKeyMeta(getSafeApiBase());
    const isCookieSignedIn = Boolean(
      store.actor &&
        (store.actor.authMethod === 'google_oauth' ||
          store.actor.authMethod === 'local_password' ||
          store.actor.authMethod === 'device_key')
    );

    const localSetupEl = $('modal-local-setup');
    const localLoginEl = $('modal-local-login');
    const deviceKeyCard = $('modal-device-key-card');
    const deviceKeyDesc = $('modal-device-key-desc');
    const oauthSec = $('modal-oauth-section');
    const oauthDiv = $('modal-oauth-divider');
    const signedOutEl = $('modal-oauth-signedout');
    const signedInEl = $('modal-oauth-signedin');
    const issuedBox = $('modal-issued-token-box');
    const oauthFb = $('modal-oauth-feedback');
    const cliNotice = $('modal-cli-auth-notice');

    if (issuedBox) issuedBox.hidden = true;
    if (oauthFb) oauthFb.hidden = true;
    if (cliNotice) {
      if (pendingCliAuthCode && !isCookieSignedIn) {
        cliNotice.hidden = false;
        cliNotice.textContent = `Sign in to approve CLI login ${pendingCliAuthCode}.`;
      } else {
        cliNotice.hidden = true;
      }
    }

    const showLocalSetup = localMeta.enabled && localMeta.needsSetup && !isCookieSignedIn;
    const showLocalLogin = localMeta.enabled && !localMeta.needsSetup && !isCookieSignedIn;

    if (localSetupEl) {
      localSetupEl.hidden = !showLocalSetup;
      if (showLocalSetup) {
        const emailIn = $('local-setup-email');
        if (emailIn && !emailIn.value) emailIn.value = localMeta.adminEmail || 'onimurasame@gmail.com';
        const pwIn = $('local-setup-password');
        const cfIn = $('local-setup-confirm');
        if (pwIn) pwIn.value = '';
        if (cfIn) cfIn.value = '';
      }
    }

    if (localLoginEl) {
      localLoginEl.hidden = !showLocalLogin;
      if (showLocalLogin) {
        const hasDeviceKey = Boolean(storedKey?.keyId);
        if (deviceKeyCard) deviceKeyCard.hidden = !hasDeviceKey;
        if (hasDeviceKey && deviceKeyDesc) {
          deviceKeyDesc.textContent = `${storedKey.deviceName || 'This Device'}${storedKey.email ? ` · ${storedKey.email}` : ''}`;
        }
        const emailIn = $('local-login-email');
        if (emailIn && !emailIn.value && storedKey?.email) {
          emailIn.value = storedKey.email;
        }
        const pwIn = $('local-login-password');
        if (pwIn) pwIn.value = '';
      }
    }

    if (signedInEl) {
      signedInEl.hidden = !isCookieSignedIn;
      if (isCookieSignedIn) {
        const nameEl = $('modal-oauth-name');
        const emailEl = $('modal-oauth-email');
        const roleEl = $('modal-oauth-role');
        const methodEl = $('modal-auth-method-pill');
        const switchBtn = $('modal-oauth-switch-btn');
        const saveDevBtn = $('modal-save-device-key-btn');
        if (nameEl) nameEl.textContent = store.actor.displayName || store.actor.principalId;
        if (emailEl) emailEl.textContent = store.actor.email || store.actor.principalId;
        if (roleEl) {
          roleEl.textContent = store.actor.isSystemAdmin ? 'SYSTEM ADMIN' : 'MEMBER';
          roleEl.classList.toggle('is-member', !store.actor.isSystemAdmin);
        }
        if (methodEl) {
          methodEl.textContent =
            store.actor.authMethod === 'device_key'
              ? 'DEVICE KEY'
              : store.actor.authMethod === 'google_oauth'
                ? 'GOOGLE'
                : 'LOCAL';
        }
        if (switchBtn) {
          switchBtn.hidden = store.actor.authMethod !== 'google_oauth';
        }
        if (saveDevBtn) {
          const enrolled = Boolean(storedKey?.keyId && store.deviceKeysById.has(storedKey.keyId));
          saveDevBtn.textContent = enrolled ? 'Manage Device Keys' : 'Save Device Key';
        }
      }
    }

    if (oauthSec) oauthSec.hidden = !oauthMeta.enabled || isCookieSignedIn;
    if (signedOutEl) signedOutEl.hidden = isCookieSignedIn;
    if (oauthDiv) oauthDiv.hidden = !(localMeta.enabled || oauthMeta.enabled || isCookieSignedIn);

    if (dialogEl && !dialogEl.open) {
      dialogEl.showModal();
    }
    if (oauthMeta.enabled && !isCookieSignedIn && oauthMeta.mode === 'gis') {
      void renderGisButtons();
    }
  };
  openAuthDialogRef = openAuthDialog;

  // CLI Login Approval Modal controls
  const cliAuthDialog = $('cli-auth-dialog');
  $('cli-auth-close-btn')?.addEventListener('click', () => {
    cliAuthDialog?.close();
    pendingCliAuthCode = null;
    clearCliAuthFromUrl();
  });
  $('cli-auth-approve-btn')?.addEventListener('click', async () => {
    const code = pendingCliAuthCode || normalizeCliAuthCodeParam($('cli-auth-code-val')?.textContent || '');
    if (!code) return;
    const approveBtn = $('cli-auth-approve-btn');
    const denyBtn = $('cli-auth-deny-btn');
    const labelVal = ($('cli-auth-label-input')?.value || '').trim();
    if (approveBtn) approveBtn.disabled = true;
    if (denyBtn) denyBtn.disabled = true;
    try {
      const res = await sendCommand('/api/v1/auth/cli/approve', 'POST', {
        userCode: code,
        ...(labelVal ? { label: labelVal } : {})
      });
      showCliAuthFeedback(
        `Approved ${res.userCode || code} (${res.label || 'CLI'})! You can return to your terminal — credentials are saved automatically.`
      );
      pendingCliAuthCode = null;
      clearCliAuthFromUrl();
    } catch (err) {
      showCliAuthFeedback(err?.message || 'Could not approve CLI login.', true);
      if (approveBtn) approveBtn.disabled = false;
      if (denyBtn) denyBtn.disabled = false;
    }
  });
  $('cli-auth-deny-btn')?.addEventListener('click', async () => {
    const code = pendingCliAuthCode || normalizeCliAuthCodeParam($('cli-auth-code-val')?.textContent || '');
    if (!code) return;
    const approveBtn = $('cli-auth-approve-btn');
    const denyBtn = $('cli-auth-deny-btn');
    if (approveBtn) approveBtn.disabled = true;
    if (denyBtn) denyBtn.disabled = true;
    try {
      await sendCommand('/api/v1/auth/cli/deny', 'POST', { userCode: code });
      showCliAuthFeedback(`Denied CLI login request ${code}.`, true);
      pendingCliAuthCode = null;
      clearCliAuthFromUrl();
    } catch (err) {
      showCliAuthFeedback(err?.message || 'Could not deny CLI login.', true);
      if (approveBtn) approveBtn.disabled = false;
      if (denyBtn) denyBtn.disabled = false;
    }
  });

  // Settings -> Maintenance Modal controls
  const settingsDialog = $('settings-dialog');
  const openSettingsDialog = (initialTab = null) => {
    if (!store.actor) return;
    showSettingsFeedback('');
    store.setSettingsEdit(null);
    if (initialTab) {
      store.setSettingsTab(initialTab);
    }
    renderer.renderSettingsMaintenance(store, true);
    if (settingsDialog && !settingsDialog.open) {
      settingsDialog.showModal();
    }
  };
  $('settings-btn')?.addEventListener('click', () => openSettingsDialog());
  $('settings-close-btn')?.addEventListener('click', () => settingsDialog?.close());
  document.querySelectorAll('[data-settings-tab]').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      showSettingsFeedback('');
      store.setSettingsTab(tabBtn.dataset.settingsTab);
      renderer.renderSettingsMaintenance(store, true);
    });
  });

  // Persistent Archived category visibility toggle (0ms client-side, zero REST reads)
  $('toggle-archived-btn')?.addEventListener('click', () => {
    if (store.dashboardCollapsed) {
      store.setDashboardCollapsed(false);
    }
    store.toggleShowArchived();
  });

  $('token-dialog-close-btn')?.addEventListener('click', () => $('token-dialog')?.close());
  $('auth-banner-open-btn').addEventListener('click', openAuthDialog);
  $('auth-banner-local-btn')?.addEventListener('click', openAuthDialog);
  $('topbar-signin-btn')?.addEventListener('click', openAuthDialog);
  $('auth-banner-device-btn')?.addEventListener('click', () => void handleOneClickDeviceLogin());
  $('modal-device-login-btn')?.addEventListener('click', () => void handleOneClickDeviceLogin());
  $('auth-banner-google-btn')?.addEventListener('click', startGoogleLogin);
  $('topbar-google-signin-btn')?.addEventListener('click', startGoogleLogin);
  $('auth-user-chip-btn')?.addEventListener('click', openAuthDialog);
  $('auth-signout-btn')?.addEventListener('click', () => void signOutOAuth());
  $('modal-google-login-btn')?.addEventListener('click', startGoogleLogin);
  $('modal-oauth-switch-btn')?.addEventListener('click', startGoogleLogin);
  $('modal-oauth-logout-btn')?.addEventListener('click', () => void signOutOAuth());

  $('local-setup-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    showModalAuthFeedback('');
    const email = ($('local-setup-email')?.value || '').trim();
    const password = $('local-setup-password')?.value || '';
    const confirm = $('local-setup-confirm')?.value || '';
    const saveDevice = Boolean($('local-setup-save-device')?.checked);
    if (password.length < 6) {
      showModalAuthFeedback('Password must be at least 6 characters.', true);
      return;
    }
    if (password !== confirm) {
      showModalAuthFeedback('Passwords do not match.', true);
      return;
    }
    const btn = $('local-setup-submit-btn');
    if (btn) btn.disabled = true;
    try {
      const setupRes = await sendCommand('/api/v1/auth/local/setup', 'POST', { email, password });
      if (saveDevice) {
        try {
          await enrollCurrentDeviceKey({
            baseUrl: getSafeApiBase(),
            deviceName: suggestDeviceName(),
            sendCommand,
            actor: setupRes.actor
          });
        } catch {
          // Local setup succeeded even if browser storage restricted device key persistence
        }
      }
      completeSessionSignIn();
    } catch (err) {
      showModalAuthFeedback(err?.message || 'Could not complete first-time admin setup.', true);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $('local-login-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    showModalAuthFeedback('');
    const email = ($('local-login-email')?.value || '').trim();
    const password = $('local-login-password')?.value || '';
    const saveDevice = Boolean($('local-login-save-device')?.checked);
    const btn = $('local-login-submit-btn');
    if (btn) btn.disabled = true;
    try {
      const loginRes = await sendCommand('/api/v1/auth/local/login', 'POST', { email, password });
      if (saveDevice) {
        try {
          await enrollCurrentDeviceKey({
            baseUrl: getSafeApiBase(),
            deviceName: suggestDeviceName(),
            sendCommand,
            actor: loginRes.actor
          });
        } catch {
          // Sign-in succeeded even if device key enrollment was skipped
        }
      }
      completeSessionSignIn();
    } catch (err) {
      showModalAuthFeedback(err?.message || 'Invalid email or password.', true);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $('modal-keyfile-login-btn')?.addEventListener('click', () => {
    const fileInput = $('device-key-file-input');
    if (fileInput) {
      fileInput.value = '';
      fileInput.click();
    }
  });
  $('device-key-file-input')?.addEventListener('change', (e) => {
    const file = e.target?.files?.[0];
    if (file) {
      void handleKeyFileLogin(file);
    }
  });

  $('modal-save-device-key-btn')?.addEventListener('click', async () => {
    const storedKey = getStoredDeviceKeyMeta(getSafeApiBase());
    const alreadyEnrolled = Boolean(storedKey?.keyId && store.deviceKeysById.has(storedKey.keyId));
    if (alreadyEnrolled) {
      $('token-dialog')?.close();
      openSettingsDialog('devices');
      return;
    }
    const btn = $('modal-save-device-key-btn');
    if (btn) btn.disabled = true;
    try {
      const res = await enrollCurrentDeviceKey({
        baseUrl: getSafeApiBase(),
        deviceName: suggestDeviceName(),
        sendCommand,
        actor: store.actor
      });
      showModalAuthFeedback(
        `Saved Device Security Key (${res.deviceKey.deviceName}) — next time sign in with 1 click!`
      );
      if (btn) btn.textContent = 'Manage Device Keys';
      store.markTransportDirty();
    } catch (err) {
      showModalAuthFeedback(err?.message || 'Could not save Device Security Key.', true);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $('modal-issue-token-btn')?.addEventListener('click', async () => {
    const fb = $('modal-oauth-feedback');
    const box = $('modal-issued-token-box');
    const val = $('modal-issued-token-val');
    if (fb) fb.hidden = true;
    try {
      const targetPrincipal = store.actor?.isSystemAdmin
        ? 'system:admin'
        : store.actor?.principalId;
      if (!targetPrincipal) throw new Error('Sign in before issuing a CLI token.');
      const res = await sendCommand('/api/v1/tokens', 'POST', {
        principalId: targetPrincipal,
        label: `cli-${new Date().toISOString().slice(0, 10)}`
      });
      if (val) val.textContent = res.rawToken || '';
      if (box) box.hidden = false;
    } catch (err) {
      if (fb) {
        fb.hidden = false;
        fb.className = 'cmd-feedback err';
        fb.textContent = err.message || 'Could not issue API token.';
      }
    }
  });
  $('modal-copy-token-btn')?.addEventListener('click', async () => {
    const val = $('modal-issued-token-val')?.textContent || '';
    const btn = $('modal-copy-token-btn');
    if (!val || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(val);
      if (btn) {
        btn.textContent = 'Copied';
        setTimeout(() => {
          btn.textContent = 'Copy';
        }, 1600);
      }
    } catch {
      // Clipboard unavailable in insecure contexts; token remains selectable in <code>
    }
  });

  // Grouping tabs (Tenant / Category / Owner — 0ms client-side + smooth sliding indicator)
  document.querySelectorAll('[data-groupby]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-groupby]').forEach((b) => {
        b.classList.remove('active');
        b.setAttribute('aria-selected', 'false');
      });
      btn.classList.add('active');
      btn.setAttribute('aria-selected', 'true');
      updatePerspectiveIndicator(btn);
      if (store.dashboardCollapsed) {
        store.setDashboardCollapsed(false);
      }
      store.setGroupBy(btn.dataset.groupby);
    });
  });

  // Instant 0ms filters
  $('filter-tenant').addEventListener('change', (e) => store.setTenantFilter(e.target.value));
  $('filter-status').addEventListener('change', (e) => store.setStatusFilter(e.target.value));
  $('filter-search').addEventListener('input', (e) => store.setSearch(e.target.value));

  // On-demand right utility blade toggles (Wire / RBAC / Journal)
  document.querySelectorAll('[data-blade-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => store.toggleBlade(btn.dataset.bladeToggle));
  });
  document.querySelectorAll('[data-blade-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (store.activeBlade !== btn.dataset.bladeTab) {
        store.toggleBlade(btn.dataset.bladeTab);
      }
    });
  });
  $('blade-close-btn').addEventListener('click', () => store.toggleBlade(store.activeBlade));

  // Principal switcher
  $('principal-select').addEventListener('change', (e) => {
    authState.principal = e.target.value;
    renderer.resetCaches();
    store.resetForPrincipalSwitch();
    connectActiveSse({ resumeCursor: false });
  });

  // Wire controls
  $('wire-pause-btn').addEventListener('click', () => store.toggleWirePause());
  $('wire-clear-btn').addEventListener('click', () => store.clearWire());
  $('wire-filter-select').addEventListener('change', (e) => store.setWireFilter(e.target.value));

  // Simulator write controls
  $('sim-toggle-btn').addEventListener('click', async () => {
    try {
      const endpoint = store.server.simulatorRunning
        ? '/api/v1/simulator/stop'
        : '/api/v1/simulator/start';
      const res = await sendCommand(endpoint, 'POST', {});
      store.applyRuntimeStatus({ simulatorRunning: Boolean(res.running) });
    } catch (err) {
      showCommandFeedback(err.message, true);
    }
  });
  $('sim-burst-btn').addEventListener('click', async () => {
    try {
      await sendCommand('/api/v1/simulator/burst', 'POST', { count: 6 });
    } catch (err) {
      showCommandFeedback(err.message, true);
    }
  });
  $('sim-stress-btn').addEventListener('click', async () => {
    try {
      await sendCommand('/api/v1/simulator/burst', 'POST', { count: 24 });
    } catch (err) {
      showCommandFeedback(err.message, true);
    }
  });

  // Chain verify write command
  $('verify-chain-btn').addEventListener('click', async () => {
    const btn = $('verify-chain-btn');
    btn.disabled = true;
    btn.textContent = '…';
    try {
      const report = await sendCommand('/api/v1/integrity/verify', 'POST', {});
      store.applyIntegrityReport(report);
    } catch (err) {
      store.applyIntegrityReport({ valid: false, errors: [err.message] });
    } finally {
      btn.disabled = false;
      btn.textContent = 'Verify';
    }
  });

  // Inspector close
  $('inspector-close-btn').addEventListener('click', () => store.closeInspector());
  $('inspector-backdrop').addEventListener('click', () => store.closeInspector());

  // Connection & Authentication modal
  const dialog = $('token-dialog');
  $('auth-token-btn').addEventListener('click', openAuthDialog);
  $('token-clear-btn').addEventListener('click', () => {
    authState.token = '';
    authState.baseUrl = defaultBasePath;
    sessionStorage.removeItem('n1b_token');
    sessionStorage.removeItem('n1b_base_url');
    const ep = $('endpoint-input');
    if (ep) ep.value = '';
    $('token-input').value = '';
    dialog.close();
    renderer.resetCaches();
    store.resetForPrincipalSwitch();
    connectActiveSse({ resumeCursor: false });
  });
  $('token-form').addEventListener('submit', () => {
    const epSafe = sanitizeRemoteEndpoint($('endpoint-input')?.value || '');
    authState.baseUrl = epSafe || defaultBasePath;
    if (epSafe) sessionStorage.setItem('n1b_base_url', epSafe);
    else sessionStorage.removeItem('n1b_base_url');

    authState.token = $('token-input').value.trim();
    if (authState.token) sessionStorage.setItem('n1b_token', authState.token);
    else sessionStorage.removeItem('n1b_token');

    renderer.resetCaches();
    store.resetForPrincipalSwitch();
    connectActiveSse({ resumeCursor: false });
  });

  // Unified keyboard shortcuts for bridge-main-viewer operators (Windows & Linux)
  window.addEventListener('keydown', (e) => {
    const target = e.target;
    const isTyping =
      target instanceof HTMLElement &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);

    if (e.key === 'Escape') {
      if (timePicker.isOpen()) {
        timePicker.close();
      } else if (store.categoryAction) {
        store.setCategoryAction(null);
      } else if (store.selectedRepoId) {
        store.closeInspector();
      } else if (store.activeBlade) {
        store.toggleBlade(store.activeBlade);
      } else if (!diagPanel.hidden) {
        diagPanel.hidden = true;
        sseStrip.setAttribute('aria-expanded', 'false');
      } else if (store.lockedPoint || store.focusedRepoId) {
        store.setLockedPoint(null);
        if (store.focusedRepoId) store.setFocusedRepo(null);
        bridge3DStage?.flyOverview(true);
      }
      return;
    }
    if (isTyping || e.metaKey || e.ctrlKey || e.altKey) return;

    if (e.key === 'd' || e.key === 'D') {
      store.toggleDashboardCollapsed();
    } else if (e.key === 'f' || e.key === 'F') {
      store.toggleHighlightEffects();
    } else if (e.key === 't' || e.key === 'T') {
      e.preventDefault();
      timePicker.toggle();
    } else if (e.key === '/') {
      e.preventDefault();
      if (store.dashboardCollapsed) store.setDashboardCollapsed(false);
      $('filter-search')?.focus();
    } else if (e.key === '1' || e.key === '2' || e.key === '3') {
      const map = { '1': 'tenant', '2': 'group', '3': 'owner' };
      const btn = document.querySelector(`[data-groupby="${map[e.key]}"]`);
      if (btn instanceof HTMLElement) btn.click();
    }
  });

  // Event-Sourced Governance Forms
  $('form-create-tenant').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      const res = await sendCommand('/api/v1/tenants', 'POST', {
        name: fd.get('name'),
        slug: fd.get('slug'),
        description: fd.get('description') || ''
      });
      showCommandFeedback(`tenant.created · ${res.tenant.name}`);
      e.target.reset();
    } catch (err) {
      showCommandFeedback(err.message, true);
    }
  });

  $('form-create-group').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const tenantId = String(fd.get('tenantId') || '');
    const ownerId = String(fd.get('ownerId') || '').trim();
    try {
      const res = await sendCommand(`/api/v1/tenants/${encodeURIComponent(tenantId)}/groups`, 'POST', {
        name: fd.get('name'),
        slug: fd.get('slug'),
        ...(ownerId ? { ownerId } : {})
      });
      showCommandFeedback(`group.created · ${res.group.name}`);
      e.target.reset();
    } catch (err) {
      showCommandFeedback(err.message, true);
    }
  });

  $('form-register-repo').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const groupId = String(fd.get('groupId') || '');
    const ownerId = String(fd.get('ownerId') || '').trim();
    try {
      const res = await sendCommand(`/api/v1/groups/${encodeURIComponent(groupId)}/repos`, 'POST', {
        name: fd.get('name'),
        slug: fd.get('slug'),
        ...(ownerId ? { ownerId } : {})
      });
      showCommandFeedback(`repo.registered · ${res.repo.name}`);
      e.target.reset();
    } catch (err) {
      showCommandFeedback(err.message, true);
    }
  });

  $('form-grant-group-role').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const groupId = String(fd.get('groupId') || '');
    const principalId = String(fd.get('principalId') || '').trim();
    const role = String(fd.get('role') || 'reader');
    try {
      await sendCommand(
        `/api/v1/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(principalId)}`,
        'PUT',
        { role }
      );
      showCommandFeedback(`group.role.granted · ${principalId}`);
      e.target.reset();
    } catch (err) {
      showCommandFeedback(err.message, true);
    }
  });

  $('form-grant-repo-role').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const repoId = String(fd.get('repoId') || '');
    const principalId = String(fd.get('principalId') || '').trim();
    const role = String(fd.get('role') || 'reader');
    try {
      await sendCommand(
        `/api/v1/repos/${encodeURIComponent(repoId)}/members/${encodeURIComponent(principalId)}`,
        'PUT',
        { role }
      );
      showCommandFeedback(`repo.role.granted · ${principalId}`);
      e.target.reset();
    } catch (err) {
      showCommandFeedback(err.message, true);
    }
  });
}

function bootstrap() {
  initTheme();
  wireEvents();

  // Extract any allowlisted OAuth callback error code and optional CLI device-code login param
  try {
    const curUrl = new URL(window.location.href);
    const cliCode = normalizeCliAuthCodeParam(curUrl.searchParams.get('cliAuth'));
    if (cliCode) {
      pendingCliAuthCode = cliCode;
    }
    const errCode = curUrl.searchParams.get('authError');
    if (errCode === 'email_not_allowed' || errCode === 'oauth_cancelled' || errCode === 'oauth_failed') {
      store.setAuthError(errCode);
      curUrl.searchParams.delete('authError');
      const cleaned = `${curUrl.pathname}${curUrl.searchParams.toString() ? `?${curUrl.searchParams.toString()}` : ''}${curUrl.hash}`;
      window.history.replaceState({}, '', cleaned);
    }
  } catch {
    // Ignore URL parsing issues
  }

  const canvasEl = $('karen-stream-canvas');
  if (canvasEl) {
    karenCanvas = new KarenStreamCanvas(canvasEl, store, {
      onHoverPoint: (pt) => store.setHoveredPoint(pt),
      onHoverStream: (repoId) => store.setHoveredRepo(repoId),
      onLockPoint: (pt) => store.setLockedPoint(pt),
      onFocusStream: (repoId) => store.setFocusedRepo(repoId),
      onInspectStream: (repoId, taskStreamId = '') => store.selectStream(repoId, taskStreamId)
    });
    karenCanvas.start();
  }

  const mount3D = $('bridge-3d-viewport');
  const labelLayer = $('hud-label-layer');
  if (mount3D && canvasEl) {
    bridge3DStage = new Bridge3DStage(mount3D, canvasEl, labelLayer, store, {
      onFocusStream: (repoId) => store.setFocusedRepo(repoId),
      onModeChanged: ({ mode, webglReady }) => {
        sync3DModeUi(mode, webglReady);
        renderer.renderFocusDetailsPanel(store.getCachedView(Date.now()), store, transport.getMetrics());
      },
      onFpsUpdate: (fpsText, stress) => {
        const fpsEl = $('viz3d-fps-readout');
        if (fpsEl) fpsEl.textContent = fpsText;
        syncHydrologyReadout(stress);
      },
      onFallback2D: () => {
        sync3DModeUi('2d', false);
        karenCanvas?.resize();
      }
    });
    window.__BRIDGE_3D__ = bridge3DStage;
    void bridge3DStage.init().then(() => {
      bridge3DStage?.syncFromStore(Date.now(), transport.getMetrics());
    });
  }

  renderer.syncHudChrome(store);
  renderer.renderRuntimeControls(store, transport.getMetrics());
  renderer.renderTimeRangeChrome(store, store.getTimeWindowBounds(Date.now()));
  requestAnimationFrame(() => updatePerspectiveIndicator());
  window.addEventListener('resize', () => updatePerspectiveIndicator());
  store.startClock();
  connectActiveSse({ resumeCursor: false });
}

bootstrap();
