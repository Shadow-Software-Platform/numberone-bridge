import { svgGlyph } from './js/formatters.js';
import { KarenStreamCanvas } from './js/karen-canvas.js';
import { BridgeRenderer } from './js/renderers.js';
import { SseTransport } from './js/sse-transport.js';
import { BridgeStreamStore } from './js/stream-store.js';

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

const viewerConfig = (typeof window !== 'undefined' && window.__BRIDGE_MAIN_VIEWER_CONFIG__) || {};
const defaultBasePath = sanitizeBasePath(viewerConfig.basePath || '');

const authState = {
  baseUrl: sanitizeRemoteEndpoint(sessionStorage.getItem('n1b_base_url') || '') || defaultBasePath,
  token: sessionStorage.getItem('n1b_token') || '',
  principal: 'system:admin'
};

function commandHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  if (authState.token) {
    headers.Authorization = `Bearer ${authState.token}`;
  } else if (store.server.devHeaderAuth && authState.principal) {
    headers['X-Bridge-Principal'] = authState.principal;
  }
  return headers;
}

/**
 * Strictly for event-sourced CQRS write commands (POST / PUT / PATCH / DELETE).
 * All live reads flow exclusively over Server-Sent Events (SSE).
 */
async function sendCommand(apiPath, method, bodyObj = {}) {
  if (typeof apiPath !== 'string' || !apiPath.startsWith('/api/v1/')) {
    throw new Error('Invalid Bridge API command path.');
  }
  const safeBase =
    authState.baseUrl === defaultBasePath
      ? defaultBasePath
      : sanitizeRemoteEndpoint(authState.baseUrl) || defaultBasePath;
  const targetUrl = `${safeBase}${apiPath}`;
  const res = await fetch(targetUrl, {
    method,
    headers: commandHeaders(),
    body: JSON.stringify(bodyObj)
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const msg = data?.error?.message || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

function showCommandFeedback(message, isError = false) {
  const el = $('cmd-feedback');
  if (!el) return;
  el.hidden = false;
  el.className = `cmd-feedback ${isError ? 'err' : 'ok'}`;
  el.textContent = message;
}

const renderer = new BridgeRenderer({
  onInspectStream: (repoId) => store.selectStream(repoId),
  onToggleStreamPause: (repoId) => store.toggleStreamPause(repoId),
  onFocusStream: (repoId) => store.setFocusedRepo(repoId),
  onHoverStream: (repoId) => store.setHoveredRepo(repoId),
  onUnlockPoint: () => store.setLockedPoint(null),
  onToggleBucketCollapse: (bucketKey) => store.toggleBucketCollapse(bucketKey),
  onInspectorCategoryChange: (category) => store.setInspectorCategoryFilter(category),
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
  renderer.flush(dirty, s, transport.getMetrics());
});

let karenCanvas = null;

const transport = new SseTransport({
  onTransportChange: () => store.markTransportDirty(),
  onSnapshot: (payload, kind) => store.applySnapshot(payload, kind),
  onStreamGrowth: (payload) => {
    const applied = store.applyStreamGrowth(payload);
    if (!applied) transport.reconnectFresh();
  },
  onTopologyChanged: (payload) => store.applyTopologyChanged(payload),
  onHeartbeat: (payload) => store.applyHeartbeat(payload),
  onRuntimeStatus: (payload) => store.applyRuntimeStatus(payload),
  onIntegrityVerified: (report) => store.applyIntegrityReport(report),
  onAuthRequired: () => store.markTransportDirty()
});

function connectActiveSse({ resumeCursor = true } = {}) {
  transport.connect({
    baseUrl: authState.baseUrl,
    token: authState.token,
    principal: authState.principal,
    resumeCursor
  });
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

function wireEvents() {
  // Theme toggle
  $('theme-toggle-btn').addEventListener('click', () => {
    const html = document.documentElement;
    const next = html.dataset.theme === 'dark' ? 'light' : 'dark';
    html.dataset.theme = next;
    localStorage.setItem('n1b_theme', next);
    updateThemeButton(next);
  });

  // New Event Highlight Effect toggle (default OFF)
  $('fx-toggle-btn').addEventListener('click', () => {
    store.toggleHighlightEffects();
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
      };

      const onUp = () => {
        dashSection.classList.remove('is-dragging');
        resizeHandle.removeEventListener('pointermove', onMove);
        resizeHandle.removeEventListener('pointerup', onUp);
        resizeHandle.removeEventListener('pointercancel', onUp);
        if (!dragged) {
          // Single subtle tap on handle does nothing unintended; double-click toggles
          karenCanvas?.resize();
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

  // Auth banner
  $('auth-banner-open-btn').addEventListener('click', () => {
    const ep = $('endpoint-input');
    if (ep) ep.value = authState.baseUrl === defaultBasePath ? '' : authState.baseUrl;
    $('token-input').value = authState.token;
    $('token-dialog').showModal();
  });

  // Grouping tabs (Tenant / Group / Owner — 0ms client-side + smooth sliding indicator)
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

  // Inspector close + Escape
  $('inspector-close-btn').addEventListener('click', () => store.closeInspector());
  $('inspector-backdrop').addEventListener('click', () => store.closeInspector());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (store.selectedRepoId) store.closeInspector();
      else if (store.activeBlade) store.toggleBlade(store.activeBlade);
      else if (!diagPanel.hidden) {
        diagPanel.hidden = true;
        sseStrip.setAttribute('aria-expanded', 'false');
      } else if (store.lockedPoint || store.focusedRepoId) {
        store.setLockedPoint(null);
      }
    }
  });

  // Connection & Token modal
  const dialog = $('token-dialog');
  $('auth-token-btn').addEventListener('click', () => {
    const ep = $('endpoint-input');
    if (ep) ep.value = authState.baseUrl === defaultBasePath ? '' : authState.baseUrl;
    $('token-input').value = authState.token;
    dialog.showModal();
  });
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

  // Keyboard shortcuts for bridge-main-viewer operators (Windows & Linux)
  window.addEventListener('keydown', (e) => {
    const target = e.target;
    const isTyping =
      target instanceof HTMLElement &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);

    if (e.key === 'Escape') {
      if (store.selectedRepoId) store.selectStream(null);
      else if (store.activeBlade) store.toggleBlade(null);
      return;
    }
    if (isTyping || e.metaKey || e.ctrlKey || e.altKey) return;

    if (e.key === 'd' || e.key === 'D') {
      store.toggleDashboardCollapsed();
    } else if (e.key === 'f' || e.key === 'F') {
      store.toggleHighlightEffects();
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

  const canvasEl = $('karen-stream-canvas');
  if (canvasEl) {
    karenCanvas = new KarenStreamCanvas(canvasEl, store, {
      onHoverPoint: (pt) => store.setHoveredPoint(pt),
      onHoverStream: (repoId) => store.setHoveredRepo(repoId),
      onLockPoint: (pt) => store.setLockedPoint(pt),
      onFocusStream: (repoId) => store.setFocusedRepo(repoId),
      onInspectStream: (repoId) => store.selectStream(repoId)
    });
    karenCanvas.start();
  }

  // Sync initial HUD chrome (FX OFF, dashboard expanded) & sliding perspective tab indicator
  renderer.syncHudChrome(store);
  requestAnimationFrame(() => updatePerspectiveIndicator());
  window.addEventListener('resize', () => updatePerspectiveIndicator());
  store.startClock();
  connectActiveSse({ resumeCursor: false });
}

bootstrap();
