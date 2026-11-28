import { BridgeRenderer } from './js/renderers.js';
import { SseTransport } from './js/sse-transport.js';
import { BridgeStreamStore } from './js/stream-store.js';

const $ = (id) => document.getElementById(id);

const authState = {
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
 * All reads flow exclusively over Server-Sent Events (SSE).
 */
async function sendCommand(path, method, bodyObj = {}) {
  const res = await fetch(path, {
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
  onInspectStream: (repoId) => {
    store.selectStream(repoId);
  },
  onToggleStreamPause: (repoId) => {
    store.toggleStreamPause(repoId);
  },
  onToggleStreamPin: (repoId) => {
    store.toggleStreamPin(repoId);
  },
  onToggleBucketCollapse: (bucketKey) => {
    store.toggleBucketCollapse(bucketKey);
  },
  onStreamWallCategoryChange: (repoId, category) => {
    store.setStreamWallCategoryFilter(repoId, category);
  },
  onInspectorCategoryChange: (category) => {
    store.setInspectorCategoryFilter(category);
  },
  onEmitStreamEvent: async (repoId, { type, harness, summary }) => {
    try {
      await sendCommand(`/api/v1/repos/${encodeURIComponent(repoId)}/streams/events`, 'POST', {
        type,
        harness,
        summary,
        tags: ['manual-ui'],
        payload: { triggeredFrom: 'bridge-ui-sse' }
      });
      return { ok: true, message: '202 Accepted — streaming back over SSE' };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  },
  onGrantRepoRole: async (repoId, principalId, role) => {
    if (!principalId) return { ok: false, message: 'Principal ID is required.' };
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
    if (!newOwnerId) return { ok: false, message: 'New owner principal ID is required.' };
    try {
      await sendCommand(`/api/v1/repos/${encodeURIComponent(repoId)}/transfer-ownership`, 'POST', {
        newOwnerId,
        previousOwnerRole: 'reader'
      });
      return { ok: true, message: `Transferred ownership to ${newOwnerId}` };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  }
});

const store = new BridgeStreamStore((dirty, s) => {
  renderer.flush(dirty, s, transport.getMetrics());
});

const transport = new SseTransport({
  onTransportChange: () => {
    store.markTransportDirty();
  },
  onSnapshot: (payload, kind) => {
    store.applySnapshot(payload, kind);
  },
  onStreamGrowth: (payload) => {
    const applied = store.applyStreamGrowth(payload);
    if (!applied) {
      // Unknown repo arrived before snapshot — request clean resync via SSE
      transport.reconnectFresh();
    }
  },
  onTopologyChanged: (payload) => {
    store.applyTopologyChanged(payload);
  },
  onHeartbeat: (payload) => {
    store.applyHeartbeat(payload);
  },
  onRuntimeStatus: (payload) => {
    store.applyRuntimeStatus(payload);
  },
  onIntegrityVerified: (report) => {
    store.applyIntegrityReport(report);
  },
  onAuthRequired: () => {
    store.markTransportDirty();
  }
});

function connectActiveSse({ resumeCursor = true } = {}) {
  transport.connect({
    token: authState.token,
    principal: authState.principal,
    resumeCursor
  });
}

function initTheme() {
  const saved = localStorage.getItem('n1b_theme');
  const initial = saved === 'light' || saved === 'dark' ? saved : 'dark';
  document.documentElement.dataset.theme = initial;
  $('theme-toggle-btn').textContent = initial === 'dark' ? 'Light' : 'Dark';
}

function wireEvents() {
  // Theme toggle (persisted)
  $('theme-toggle-btn').addEventListener('click', () => {
    const html = document.documentElement;
    const next = html.dataset.theme === 'dark' ? 'light' : 'dark';
    html.dataset.theme = next;
    localStorage.setItem('n1b_theme', next);
    $('theme-toggle-btn').textContent = next === 'dark' ? 'Light' : 'Dark';
  });

  // SSE Transport Diagnostics drawer toggle
  const sseStrip = $('sse-status-strip');
  const diagPanel = $('sse-diagnostics-panel');
  sseStrip.addEventListener('click', () => {
    const opening = diagPanel.hidden;
    diagPanel.hidden = !opening;
    sseStrip.setAttribute('aria-expanded', String(opening));
    store.markTransportDirty();
  });

  $('diag-resync-btn').addEventListener('click', () => {
    transport.reconnectFresh();
  });

  // Auth required quick-open button
  $('auth-banner-open-btn').addEventListener('click', () => {
    $('token-input').value = authState.token;
    $('token-dialog').showModal();
  });

  // View Mode Switcher (Grouped Deck vs Live Stream Wall — 0ms client-side!)
  document.querySelectorAll('[data-viewmode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-viewmode]').forEach((b) => {
        b.classList.remove('active');
        b.setAttribute('aria-selected', 'false');
      });
      btn.classList.add('active');
      btn.setAttribute('aria-selected', 'true');
      const mode = btn.dataset.viewmode;
      $('groupby-control').hidden = mode === 'wall';
      store.setViewMode(mode);
    });
  });

  // GroupBy perspective tabs (0ms client-side, ZERO SSE reconnects!)
  document.querySelectorAll('[data-groupby]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-groupby]').forEach((b) => {
        b.classList.remove('active');
        b.setAttribute('aria-selected', 'false');
      });
      btn.classList.add('active');
      btn.setAttribute('aria-selected', 'true');
      store.setGroupBy(btn.dataset.groupby);
    });
  });

  // Instant 0ms client-side filters & sort
  $('filter-tenant').addEventListener('change', (e) => {
    store.setTenantFilter(e.target.value);
  });
  $('filter-group').addEventListener('change', (e) => {
    store.setGroupFilter(e.target.value);
  });
  $('filter-status').addEventListener('change', (e) => {
    store.setStatusFilter(e.target.value);
  });
  $('filter-sort').addEventListener('change', (e) => {
    store.setSortBy(e.target.value);
  });
  $('filter-search').addEventListener('input', (e) => {
    store.setSearch(e.target.value);
  });

  // Clear all pinned streams
  $('pinned-clear-btn').addEventListener('click', () => {
    for (const s of store.getPinnedStreams()) {
      store.toggleStreamPin(s.repoId);
    }
  });

  // Principal switcher (only switches SSE auth identity)
  $('principal-select').addEventListener('change', (e) => {
    authState.principal = e.target.value;
    renderer.resetCaches();
    store.resetForPrincipalSwitch();
    connectActiveSse({ resumeCursor: false });
  });

  // Rail tabs
  document.querySelectorAll('.rail-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.rail-tab').forEach((t) => {
        t.classList.remove('active');
        t.setAttribute('aria-selected', 'false');
      });
      document.querySelectorAll('.rail-panel').forEach((p) => p.classList.remove('active'));
      tab.classList.add('active');
      tab.setAttribute('aria-selected', 'true');
      $(`rail-panel-${tab.dataset.rail}`).classList.add('active');
    });
  });

  // Wire controls
  $('wire-pause-btn').addEventListener('click', () => {
    store.toggleWirePause();
  });
  $('wire-clear-btn').addEventListener('click', () => {
    store.clearWire();
  });
  $('wire-filter-select').addEventListener('change', (e) => {
    store.setWireFilter(e.target.value);
  });

  // Simulator write commands (UI reflects server state back over SSE runtime.status!)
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

  // Cryptographic SHA-256 Chain Verify write command (also broadcasts over SSE integrity.verified)
  $('verify-chain-btn').addEventListener('click', async () => {
    const btn = $('verify-chain-btn');
    btn.disabled = true;
    btn.textContent = 'Verifying…';
    try {
      const report = await sendCommand('/api/v1/integrity/verify', 'POST', {});
      store.applyIntegrityReport(report);
    } catch (err) {
      store.applyIntegrityReport({
        valid: false,
        errors: [err.message]
      });
    } finally {
      btn.disabled = false;
      btn.textContent = 'Verify Chain';
    }
  });

  // Inspector close + Escape key
  $('inspector-close-btn').addEventListener('click', () => store.closeInspector());
  $('inspector-backdrop').addEventListener('click', () => store.closeInspector());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (store.selectedRepoId) {
        store.closeInspector();
      } else if (!diagPanel.hidden) {
        diagPanel.hidden = true;
        sseStrip.setAttribute('aria-expanded', 'false');
      }
    }
  });

  // Token modal
  const dialog = $('token-dialog');
  $('auth-token-btn').addEventListener('click', () => {
    $('token-input').value = authState.token;
    dialog.showModal();
  });
  $('token-clear-btn').addEventListener('click', () => {
    authState.token = '';
    sessionStorage.removeItem('n1b_token');
    $('token-input').value = '';
    dialog.close();
    renderer.resetCaches();
    store.resetForPrincipalSwitch();
    connectActiveSse({ resumeCursor: false });
  });
  $('token-form').addEventListener('submit', () => {
    authState.token = $('token-input').value.trim();
    if (authState.token) {
      sessionStorage.setItem('n1b_token', authState.token);
    } else {
      sessionStorage.removeItem('n1b_token');
    }
    renderer.resetCaches();
    store.resetForPrincipalSwitch();
    connectActiveSse({ resumeCursor: false });
  });

  // Event-Sourced Governance Command Forms (POST/PUT writes only; SSE pushes resulting topology.changed!)
  $('form-create-tenant').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      const res = await sendCommand('/api/v1/tenants', 'POST', {
        name: fd.get('name'),
        slug: fd.get('slug'),
        description: fd.get('description') || ''
      });
      showCommandFeedback(`Appended tenant.created for "${res.tenant.name}"`);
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
      showCommandFeedback(`Appended group.created for "${res.group.name}"`);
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
      showCommandFeedback(`Appended repo.registered for "${res.repo.name}"`);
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
      showCommandFeedback(`Granted ${role} to ${principalId}`);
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
      showCommandFeedback(`Granted repo ${role} to ${principalId}`);
      e.target.reset();
    } catch (err) {
      showCommandFeedback(err.message, true);
    }
  });
}

function bootstrap() {
  initTheme();
  wireEvents();
  store.startClock();
  // Pure SSE bootstrap: connect immediately with zero preliminary REST GET calls
  connectActiveSse({ resumeCursor: false });
}

bootstrap();
