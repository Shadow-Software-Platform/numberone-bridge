const state = {
  groupBy: 'tenant',
  tenantFilter: '',
  groupFilter: '',
  search: '',
  principal: 'system:admin',
  token: sessionStorage.getItem('n1b_token') || '',
  devHeaderAuth: false,
  simulatorAvailable: false,
  simulatorRunning: false,
  bridgeSeq: 0,
  eventLoopLagMs: 0,
  aggregated: null,
  tenants: [],
  groups: [],
  principals: [],
  wirePaused: false,
  wireFrames: [],
  selectedRepoId: null,
  eventSource: null,
  lastPulsedRepoId: null
};

const CATEGORY_ORDER = [
  'filesystem',
  'git',
  'execution',
  'chat',
  'memory',
  'authority',
  'crew',
  'kpi',
  'issues',
  'sync',
  'workspace'
];

const $ = (id) => document.getElementById(id);

function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatRelativeTime(iso) {
  if (!iso) return 'never';
  const deltaSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (deltaSec < 5) return 'just now';
  if (deltaSec < 60) return `${deltaSec}s ago`;
  if (deltaSec < 3600) return `${Math.floor(deltaSec / 60)}m ago`;
  if (deltaSec < 86400) return `${Math.floor(deltaSec / 3600)}h ago`;
  return `${Math.floor(deltaSec / 86400)}d ago`;
}

function authHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  if (state.token) {
    headers.Authorization = `Bearer ${state.token}`;
  } else if (state.devHeaderAuth && state.principal) {
    headers['X-Bridge-Principal'] = state.principal;
  }
  return headers;
}

async function apiRequest(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      ...authHeaders(),
      ...(options.headers || {})
    }
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const msg = data?.error?.message || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

function buildSparklineSvg(series, accentVar = 'var(--accent-amber)') {
  const items = Array.isArray(series) && series.length > 0 ? series : [];
  if (items.length === 0) {
    return `<svg class="sparkline-svg" viewBox="0 0 180 30" preserveAspectRatio="none"><line x1="0" y1="28" x2="180" y2="28" stroke="var(--border-subtle)" stroke-width="1"/></svg>`;
  }

  const width = 180;
  const height = 30;
  const maxVal = Math.max(1, ...items.map((b) => b.events || 0));
  const stepX = items.length > 1 ? width / (items.length - 1) : width;

  const points = items.map((b, idx) => {
    const x = Math.round(idx * stepX * 10) / 10;
    const ratio = (b.events || 0) / maxVal;
    const y = Math.round((height - 3 - ratio * (height - 7)) * 10) / 10;
    return [x, y];
  });

  const polyline = points.map(([x, y]) => `${x},${y}`).join(' ');
  const area = `0,${height} ${polyline} ${width},${height}`;
  const last = points[points.length - 1];

  return `
    <svg class="sparkline-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">
      <polygon points="${area}" fill="${accentVar}" fill-opacity="0.16" />
      <polyline points="${polyline}" fill="none" stroke="${accentVar}" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round" />
      <circle cx="${last[0]}" cy="${last[1]}" r="2.2" fill="${accentVar}" />
    </svg>
  `;
}

function renderUsageBar(countsByCategory) {
  const total = CATEGORY_ORDER.reduce((sum, cat) => sum + (countsByCategory?.[cat] || 0), 0);
  if (total === 0) {
    return `<div class="usage-bar" title="No events yet"></div>`;
  }
  const segs = CATEGORY_ORDER.filter((cat) => (countsByCategory?.[cat] || 0) > 0)
    .map((cat) => {
      const count = countsByCategory[cat];
      const pct = ((count / total) * 100).toFixed(2);
      return `<div class="usage-seg cat-${cat}" style="width:${pct}%" title="${cat}: ${count}"></div>`;
    })
    .join('');
  return `<div class="usage-bar">${segs}</div>`;
}

function renderRoleRoster(rolesMap) {
  const entries = Object.entries(rolesMap || {});
  if (entries.length === 0) return '';
  const rankWeight = { owner: 4, group_owner: 3, collaborator: 2, member: 1, reader: 1 };
  entries.sort((a, b) => (rankWeight[b[1]] || 0) - (rankWeight[a[1]] || 0) || a[0].localeCompare(b[0]));

  return `
    <div class="role-roster">
      ${entries
        .map(
          ([pid, role]) => `
        <span class="role-pill rank-${escapeHtml(role)}">
          <span>${escapeHtml(pid)}</span>
          <span class="role-rank">${escapeHtml(role.replace('_', ' '))}</span>
        </span>`
        )
        .join('')}
    </div>
  `;
}

function renderStreamRow(stream) {
  const m = stream.metrics;
  const latest = stream.recentEvents?.[stream.recentEvents.length - 1];
  const harnesses = Object.entries(m.harnesses || {})
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 4);

  const pulseClass = state.lastPulsedRepoId === stream.repoId ? ' pulse-hit' : '';
  const eng = m.officerKpis?.engineering != null ? `ENG ${m.officerKpis.engineering}` : null;
  const sec = m.officerKpis?.security != null ? `SEC ${m.officerKpis.security}` : null;
  const brg = m.officerKpis?.bridge != null ? `BRG ${m.officerKpis.bridge}` : null;
  const kpiChips = [eng, sec, brg].filter(Boolean);

  return `
    <article class="stream-row${pulseClass}" data-repo-id="${escapeHtml(stream.repoId)}" tabindex="0" role="button">
      <div class="stream-identity">
        <div class="stream-name-line">
          <span class="stream-name">${escapeHtml(stream.name)}</span>
          <span class="activity-badge activity-${escapeHtml(m.activityStatus)}">${escapeHtml(m.activityStatus)}</span>
          <span class="authority-chip" title="Your effective RBAC authority">${escapeHtml(stream.effectiveAuthority.highestRoleLabel)}</span>
        </div>
        <div class="stream-meta-line">
          <span>${escapeHtml(stream.tenantName)} / ${escapeHtml(stream.groupName)}</span>
          <span>·</span>
          <span>Owner: <strong>${escapeHtml(stream.ownerDisplayName)}</strong></span>
          <span>·</span>
          <span>${formatRelativeTime(m.lastActivityAt)}</span>
        </div>
        <div class="stream-latest-summary" title="${escapeHtml(latest?.summary || 'No events ingested yet')}">
          ${latest ? `<code>${escapeHtml(latest.type)}</code> ${escapeHtml(latest.summary)}` : 'Awaiting Number One stream events…'}
        </div>
      </div>

      <div class="stream-growth-cell">
        ${buildSparklineSvg(m.growthSeries, m.activityStatus === 'hot' ? 'var(--accent-emerald)' : 'var(--accent-amber)')}
        <div class="growth-numbers">
          <span>${m.totalEvents} ev · #${m.lastSourceSeq}</span>
          <span>${m.eventsPerMinute}/m · ${formatBytes(m.totalBytes)}</span>
        </div>
      </div>

      <div class="usage-cell">
        ${renderUsageBar(m.eventCountsByCategory)}
        <div class="harness-row">
          ${
            harnesses.length > 0
              ? harnesses
                  .map(([h, info]) => `<span class="harness-tag">${escapeHtml(h)} (${info.count})</span>`)
                  .join('')
              : `<span class="harness-tag">no harnesses yet</span>`
          }
        </div>
      </div>

      <div class="kpi-cell">
        <div class="kpi-chips">
          ${kpiChips.map((k) => `<span class="kpi-chip"><strong>${escapeHtml(k)}</strong></span>`).join('')}
          <span class="kpi-chip">L:${m.lessonsCount} D:${m.directivesCount} I:${m.openIssuesCount}</span>
        </div>
        <span class="chain-status chain-${escapeHtml(m.chainIntegrity)}">
          ${m.chainIntegrity === 'verified' ? 'SHA-256 chain verified' : m.chainIntegrity === 'empty' ? 'Empty stream' : `Chain: ${escapeHtml(m.chainIntegrity)}`}
        </span>
      </div>
    </article>
  `;
}

function renderTelemetrySummary(agg) {
  const t = agg.totals;
  $('stat-streams').textContent = String(t.streamCount);
  $('stat-hot-streams').textContent = `${t.hotStreamCount} hot · ${t.activeStreamCount} active`;
  $('stat-events').textContent = t.totalEvents.toLocaleString();
  $('stat-velocity').textContent = `${t.eventsPerMinute} ev/min`;
  $('stat-bytes').textContent = formatBytes(t.totalBytes);
  $('stat-bytes-rate').textContent = `${formatBytes(t.bytesPerMinute)}/min`;
  $('stat-topology').textContent = `${t.tenantCount}T / ${t.groupCount}G / ${t.ownerCount}O`;
  const pct = t.streamCount > 0 ? Math.round((t.verifiedChainCount / t.streamCount) * 100) : 100;
  $('stat-verified').textContent = `${pct}% chain verified`;
  $('global-sparkline').innerHTML = buildSparklineSvg(t.growthSeries, 'var(--accent-emerald)');
  $('journal-seq-stat').textContent = `seq #${agg.bridgeSeq}`;
}

function renderBuckets(agg) {
  const container = $('buckets-container');
  if (!agg || !agg.buckets || agg.buckets.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        No visible Number One streams for principal <code>${escapeHtml(state.principal)}</code> with current filters.
      </div>
    `;
    return;
  }

  const kindLabel = agg.groupBy === 'tenant' ? 'TENANT CONTAINER' : agg.groupBy === 'group' ? 'GROUP' : 'STREAM OWNER';

  container.innerHTML = agg.buckets
    .map((bucket) => {
      const r = bucket.rollup;
      const bodyHtml =
        agg.groupBy === 'tenant' && Array.isArray(bucket.subgroups)
          ? bucket.subgroups
              .map(
                (sg) => `
              <div class="subgroup-block">
                <div class="subgroup-header">
                  <div class="subgroup-title">
                    <span>${escapeHtml(sg.name)}</span>
                    <span class="subgroup-slug">${escapeHtml(sg.slug)}</span>
                  </div>
                  <div class="mono-stat" style="font-size:0.74rem;color:var(--text-muted)">
                    ${sg.rollup.streamCount} streams · ${sg.rollup.totalEvents} ev · ${sg.rollup.eventsPerMinute}/m · ${formatBytes(sg.rollup.totalBytes)}
                  </div>
                </div>
                ${renderRoleRoster(sg.members)}
                <div class="streams-list">
                  ${
                    sg.streams.length > 0
                      ? sg.streams.map((s) => renderStreamRow(s)).join('')
                      : `<div class="empty-state" style="border:0;border-radius:0;padding:1rem;">No active streams in this group yet.</div>`
                  }
                </div>
              </div>
            `
              )
              .join('')
          : `
            ${bucket.roles ? renderRoleRoster(bucket.roles) : ''}
            <div class="streams-list">
              ${
                bucket.streams.length > 0
                  ? bucket.streams.map((s) => renderStreamRow(s)).join('')
                  : `<div class="empty-state" style="border:0;border-radius:0;padding:1rem;">No active streams here yet.</div>`
              }
            </div>
          `;

      return `
        <section class="bucket-section">
          <div class="bucket-header">
            <div>
              <span class="bucket-kind-tag">${kindLabel}</span>
              <h2 class="bucket-title">${escapeHtml(bucket.label)}</h2>
              <p class="bucket-subtitle">${escapeHtml(bucket.subtitle)}</p>
            </div>
            <div class="bucket-rollups">
              <div class="rollup-item">
                <span class="rollup-num">${r.streamCount}</span>
                <span class="rollup-lbl">Streams</span>
              </div>
              <div class="rollup-item">
                <span class="rollup-num">${r.totalEvents.toLocaleString()}</span>
                <span class="rollup-lbl">Events</span>
              </div>
              <div class="rollup-item">
                <span class="rollup-num">${r.eventsPerMinute}/m</span>
                <span class="rollup-lbl">Velocity</span>
              </div>
              <div class="rollup-item">
                <span class="rollup-num">${formatBytes(r.totalBytes)}</span>
                <span class="rollup-lbl">Growth</span>
              </div>
            </div>
          </div>
          ${bodyHtml}
        </section>
      `;
    })
    .join('');

  container.querySelectorAll('.stream-row').forEach((el) => {
    const open = () => openStreamInspector(el.dataset.repoId);
    el.addEventListener('click', open);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        open();
      }
    });
  });

  state.lastPulsedRepoId = null;
}

function populateSelectors() {
  const tenantSel = $('filter-tenant');
  const cmdGroupTenant = $('cmd-group-tenant');
  const currentTenant = tenantSel.value;

  const tenantOpts = state.tenants
    .filter((t) => t.status === 'active')
    .map((t) => `<option value="${escapeHtml(t.tenantId)}">${escapeHtml(t.name)} (${escapeHtml(t.slug)})</option>`)
    .join('');

  tenantSel.innerHTML = `<option value="">All Visible Tenants</option>${tenantOpts}`;
  tenantSel.value = currentTenant;

  const prevCmdTenant = cmdGroupTenant.value;
  cmdGroupTenant.innerHTML = `<option value="">Select Tenant…</option>${tenantOpts}`;
  cmdGroupTenant.value = prevCmdTenant;

  const groupSel = $('filter-group');
  const cmdRepoGroup = $('cmd-repo-group');
  const cmdRoleGroup = $('cmd-role-group');
  const currentGroup = groupSel.value;

  const tenantNameById = new Map(state.tenants.map((t) => [t.tenantId, t.name]));
  const groupOpts = state.groups
    .filter((g) => g.status === 'active')
    .map(
      (g) =>
        `<option value="${escapeHtml(g.groupId)}">${escapeHtml(tenantNameById.get(g.tenantId) || g.tenantId)} / ${escapeHtml(g.name)}</option>`
    )
    .join('');

  groupSel.innerHTML = `<option value="">All Visible Groups</option>${groupOpts}`;
  groupSel.value = currentGroup;

  const prevRepoGroup = cmdRepoGroup.value;
  cmdRepoGroup.innerHTML = `<option value="">Select Group…</option>${groupOpts}`;
  cmdRepoGroup.value = prevRepoGroup;

  const prevRoleGroup = cmdRoleGroup.value;
  cmdRoleGroup.innerHTML = `<option value="">Select Group…</option>${groupOpts}`;
  cmdRoleGroup.value = prevRoleGroup;

  const cmdRoleRepo = $('cmd-role-repo');
  const prevRoleRepo = cmdRoleRepo.value;
  const allStreams = collectAllStreams(state.aggregated);
  cmdRoleRepo.innerHTML =
    `<option value="">Select Repo…</option>` +
    allStreams
      .map((s) => `<option value="${escapeHtml(s.repoId)}">${escapeHtml(s.tenantName)} / ${escapeHtml(s.groupName)} / ${escapeHtml(s.name)}</option>`)
      .join('');
  cmdRoleRepo.value = prevRoleRepo;
}

function collectAllStreams(agg) {
  if (!agg?.buckets) return [];
  const seen = new Map();
  for (const b of agg.buckets) {
    for (const s of b.streams || []) {
      seen.set(s.repoId, s);
    }
  }
  return Array.from(seen.values());
}

function pushWireFrame(frame) {
  if (state.wirePaused) return;
  state.wireFrames.unshift(frame);
  if (state.wireFrames.length > 100) {
    state.wireFrames.length = 100;
  }
  renderWire();
}

function renderWire() {
  $('wire-count-label').textContent = `${state.wireFrames.length} live frames`;
  const list = $('sse-wire-list');
  if (state.wireFrames.length === 0) {
    list.innerHTML = `<div class="empty-state" style="border:0;">Listening for live SSE events…</div>`;
    return;
  }

  list.innerHTML = state.wireFrames
    .map(
      (f) => `
      <div class="wire-item">
        <div class="wire-top">
          <span class="wire-type">${escapeHtml(f.title)}</span>
          <span class="wire-seq">#${escapeHtml(f.seq)}</span>
        </div>
        <div class="wire-summary">${escapeHtml(f.summary)}</div>
        <div class="wire-meta">
          <span>${escapeHtml(f.scope)}</span>
          <span>${escapeHtml(f.meta)}</span>
        </div>
      </div>
    `
    )
    .join('');
}

async function refreshAggregations() {
  const qs = new URLSearchParams({ groupBy: state.groupBy });
  if (state.tenantFilter) qs.set('tenantId', state.tenantFilter);
  if (state.groupFilter) qs.set('groupId', state.groupFilter);
  if (state.search) qs.set('search', state.search);

  const agg = await apiRequest(`/api/v1/aggregations?${qs.toString()}`);
  state.aggregated = agg;
  state.bridgeSeq = agg.bridgeSeq;
  renderTelemetrySummary(agg);
  renderBuckets(agg);
  populateSelectors();
  if (state.selectedRepoId) {
    renderInspectorContent(state.selectedRepoId);
  }
}

async function openStreamInspector(repoId) {
  state.selectedRepoId = repoId;
  $('inspector-backdrop').hidden = false;
  $('inspector-drawer').hidden = false;
  renderInspectorContent(repoId);
}

function closeStreamInspector() {
  state.selectedRepoId = null;
  $('inspector-backdrop').hidden = true;
  $('inspector-drawer').hidden = true;
}

function renderInspectorContent(repoId) {
  const stream = collectAllStreams(state.aggregated).find((s) => s.repoId === repoId);
  if (!stream) {
    $('inspector-title').textContent = 'Stream Unavailable';
    $('inspector-body').innerHTML = `<p style="color:var(--text-muted)">You no longer have visibility into this repository under the active principal.</p>`;
    return;
  }

  const m = stream.metrics;
  $('inspector-breadcrumb').textContent = `${stream.tenantName} / ${stream.groupName} · Owner: ${stream.ownerDisplayName}`;
  $('inspector-title').textContent = stream.name;

  const canIngest = stream.effectiveAuthority.canIngest;
  const canManage = stream.effectiveAuthority.canManageMembers;

  $('inspector-body').innerHTML = `
    <div class="inspector-section">
      <h4>Live Growth &amp; Authority</h4>
      <div class="inspector-grid">
        <div class="mini-stat"><span>Total Events</span><strong>${m.totalEvents}</strong></div>
        <div class="mini-stat"><span>Velocity</span><strong>${m.eventsPerMinute} ev/m</strong></div>
        <div class="mini-stat"><span>Storage Growth</span><strong>${formatBytes(m.totalBytes)}</strong></div>
        <div class="mini-stat"><span>Source Tip Seq</span><strong>#${m.lastSourceSeq}</strong></div>
        <div class="mini-stat"><span>Your Authority</span><strong>${escapeHtml(stream.effectiveAuthority.highestRoleLabel)}</strong></div>
        <div class="mini-stat"><span>Hash Chain</span><strong>${escapeHtml(m.chainIntegrity)}</strong></div>
      </div>
      ${buildSparklineSvg(m.growthSeries, 'var(--accent-emerald)')}
      ${renderUsageBar(m.eventCountsByCategory)}
    </div>

    <div class="inspector-section">
      <h4>Repository Roles (Owner &gt; Reader)</h4>
      ${renderRoleRoster(stream.members)}
      ${
        canManage
          ? `<form id="inspector-role-form" class="form-row" style="margin-top:0.4rem">
              <input name="principalId" class="text-input" placeholder="user:name" required />
              <div style="display:flex;gap:0.35rem">
                <select name="role" class="select-input">
                  <option value="reader">Reader</option>
                  <option value="owner">Owner</option>
                </select>
                <button type="submit" class="btn btn-subtle">Grant</button>
              </div>
            </form>`
          : `<div style="font-size:0.76rem;color:var(--text-muted)">Read-only: managing repository roles requires Repo Owner, Group Owner, or Tenant Owner authority.</div>`
      }
    </div>

    <div class="inspector-section">
      <h4>Emit Number One Event (Live SSE Test)</h4>
      ${
        canIngest
          ? `<form id="inspector-emit-form" style="display:flex;flex-direction:column;gap:0.45rem">
              <div class="form-row">
                <select name="type" class="select-input">
                  <option value="lesson.captured">lesson.captured</option>
                  <option value="fs.modified">fs.modified</option>
                  <option value="git.commit">git.commit</option>
                  <option value="directive.issued">directive.issued</option>
                  <option value="chat.turn">chat.turn</option>
                  <option value="crew.consensus">crew.consensus</option>
                  <option value="exec.completed">exec.completed</option>
                </select>
                <input name="harness" class="text-input" value="antigravity" placeholder="harness" required />
              </div>
              <input name="summary" class="text-input" placeholder="Event summary…" required />
              <button type="submit" class="btn btn-accent">Ingest to Stream</button>
            </form>`
          : `<div style="font-size:0.76rem;color:var(--text-muted)">Read-only: ingesting events requires Collaborator, Repo Owner, Group Owner, or Tenant Owner authority.</div>`
      }
    </div>

    <div class="inspector-section">
      <h4>Recent Ingested Number One Events (${stream.recentEvents.length})</h4>
      <div class="wire-list">
        ${stream.recentEvents
          .slice()
          .reverse()
          .map(
            (ev) => `
          <div class="wire-item" style="padding:0.5rem 0">
            <div class="wire-top">
              <span class="wire-type">${escapeHtml(ev.type)}</span>
              <span class="wire-seq">src #${ev.sourceSeq} · ${formatBytes(ev.totalBytes)}</span>
            </div>
            <div class="wire-summary">${escapeHtml(ev.summary)}</div>
            <div class="wire-meta">
              <span>${escapeHtml(ev.harness)} · ${escapeHtml(ev.actor.id)}</span>
              <span>${escapeHtml(ev.sourceHash.slice(0, 12))}…</span>
            </div>
          </div>`
          )
          .join('')}
      </div>
    </div>
  `;

  const emitForm = $('inspector-emit-form');
  if (emitForm) {
    emitForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(emitForm);
      try {
        await apiRequest(`/api/v1/repos/${encodeURIComponent(repoId)}/streams/events`, {
          method: 'POST',
          body: JSON.stringify({
            type: fd.get('type'),
            harness: fd.get('harness'),
            summary: fd.get('summary'),
            tags: ['manual-ui'],
            payload: { triggeredFrom: 'bridge-ui' }
          })
        });
        emitForm.reset();
      } catch (err) {
        alert(err.message);
      }
    });
  }

  const roleForm = $('inspector-role-form');
  if (roleForm) {
    roleForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(roleForm);
      const pid = String(fd.get('principalId') || '').trim();
      const role = String(fd.get('role') || 'reader');
      if (!pid) return;
      try {
        await apiRequest(`/api/v1/repos/${encodeURIComponent(repoId)}/members/${encodeURIComponent(pid)}`, {
          method: 'PUT',
          body: JSON.stringify({ role })
        });
        roleForm.reset();
      } catch (err) {
        alert(err.message);
      }
    });
  }
}

function connectSse() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }

  const params = new URLSearchParams({ groupBy: state.groupBy });
  if (state.tenantFilter) params.set('tenantId', state.tenantFilter);
  if (state.groupFilter) params.set('groupId', state.groupFilter);
  if (state.token) {
    params.set('token', state.token);
  } else if (state.devHeaderAuth && state.principal) {
    params.set('principal', state.principal);
  }

  const dot = $('sse-dot');
  const label = $('sse-state-label');
  dot.className = 'status-dot';
  label.textContent = 'Connecting SSE…';

  const es = new EventSource(`/api/v1/sse?${params.toString()}`);
  state.eventSource = es;

  es.onopen = () => {
    dot.className = 'status-dot connected';
    label.textContent = 'SSE Live';
  };

  es.onerror = () => {
    dot.className = 'status-dot error';
    label.textContent = 'SSE Reconnecting…';
  };

  const applySnapshot = (payload, frameKind) => {
    state.bridgeSeq = payload.bridgeSeq || 0;
    state.tenants = payload.tenants || [];
    state.groups = payload.groups || [];
    state.aggregated = payload.aggregated;
    renderTelemetrySummary(payload.aggregated);
    renderBuckets(payload.aggregated);
    populateSelectors();
    if (state.selectedRepoId) {
      renderInspectorContent(state.selectedRepoId);
    }
    if (frameKind === 'resync') {
      pushWireFrame({
        title: 'sse.resync',
        seq: state.bridgeSeq,
        summary: 'Coalesced authorized projection resync received',
        scope: payload.actor?.principalId || state.principal,
        meta: 'snapshot'
      });
    }
  };

  es.addEventListener('snapshot', (e) => {
    applySnapshot(JSON.parse(e.data), 'snapshot');
  });

  es.addEventListener('resync', (e) => {
    applySnapshot(JSON.parse(e.data), 'resync');
  });

  es.addEventListener('stream.growth', (e) => {
    const data = JSON.parse(e.data);
    state.bridgeSeq = data.bridgeSeq;
    state.lastPulsedRepoId = data.repoId;
    const ev = data.streamEvent;

    pushWireFrame({
      title: ev?.type || 'stream.growth',
      seq: data.bridgeSeq,
      summary: ev?.summary || 'Stream updated',
      scope: `${data.tenantName} / ${data.groupName} / ${data.ownerDisplayName}`,
      meta: `${ev?.harness || 'n1'} · ${formatBytes(ev?.totalBytes || 0)}`
    });

    // Refresh aggregated view cleanly to keep multi-dimensional rollups exact
    void refreshAggregations();
  });

  es.addEventListener('topology.changed', (e) => {
    const data = JSON.parse(e.data);
    pushWireFrame({
      title: data.type,
      seq: data.bridgeSeq,
      summary: `Topology mutation by ${data.actorId}`,
      scope: data.repoId || data.groupId || data.tenantId || 'global',
      meta: 'event-sourced'
    });
    if (data.snapshot) {
      applySnapshot(data.snapshot, 'topology');
    } else {
      void refreshAggregations();
    }
  });

  es.addEventListener('heartbeat', (e) => {
    const hb = JSON.parse(e.data);
    state.bridgeSeq = hb.bridgeSeq ?? state.bridgeSeq;
    state.eventLoopLagMs = hb.eventLoopLagMs ?? 0;
    $('journal-seq-stat').textContent = `seq #${state.bridgeSeq}`;
    $('loop-lag-stat').textContent = `lag ${state.eventLoopLagMs.toFixed(1)}ms`;
  });
}

function showCommandFeedback(message, isError = false) {
  const el = $('cmd-feedback');
  el.hidden = false;
  el.className = `cmd-feedback ${isError ? 'err' : 'ok'}`;
  el.textContent = message;
}

async function loadAuditJournal() {
  try {
    const data = await apiRequest('/api/v1/events?limit=60');
    const list = $('audit-event-list');
    const events = (data.events || []).slice().reverse();
    if (events.length === 0) {
      list.innerHTML = `<div class="empty-state" style="border:0;">No authorized journal events yet.</div>`;
      return;
    }
    list.innerHTML = events
      .map(
        (ev) => `
      <div class="wire-item">
        <div class="wire-top">
          <span class="wire-type">${escapeHtml(ev.type)}</span>
          <span class="wire-seq">seq #${ev.globalSeq}</span>
        </div>
        <div class="wire-summary">actor: <code>${escapeHtml(ev.actorId)}</code>${ev.repoId ? ` · repo: <code>${escapeHtml(ev.repoId)}</code>` : ''}</div>
        <div class="wire-meta">
          <span>sha256: ${escapeHtml(ev.hash.slice(0, 14))}…</span>
          <span>${formatRelativeTime(ev.timestamp)}</span>
        </div>
      </div>`
      )
      .join('');
  } catch (err) {
    $('audit-event-list').innerHTML = `<div class="empty-state" style="border:0;">${escapeHtml(err.message)}</div>`;
  }
}

async function loadPrincipals() {
  if (!state.devHeaderAuth) return;
  try {
    const data = await apiRequest('/api/v1/principals');
    state.principals = data.principals || [];
    const sel = $('principal-select');
    const roleHints = {
      'user:raul': 'Raul (Tenant Owner · Starfleet)',
      'user:elena': 'Elena (Tenant Owner · Robotics / Group Owner · SecGov)',
      'user:maya': 'Maya (Collaborator · Group Owner · Repo Owner)',
      'user:sam': 'Sam (Repo Reader + Rover Repo Owner)',
      'user:liam': 'Liam (Group Reader · Read-Only)'
    };
    const opts = [
      `<option value="system:admin">System Admin (All Tenants)</option>`,
      ...state.principals.map((p) => {
        const label = roleHints[p.principalId] || `${p.displayName} (${p.principalId})`;
        return `<option value="${escapeHtml(p.principalId)}">${escapeHtml(label)}</option>`;
      })
    ];
    sel.innerHTML = opts.join('');
    sel.value = state.principal;
  } catch {
    // Ignore if token-only mode
  }
}

function wireEvents() {
  // Theme toggle
  $('theme-toggle-btn').addEventListener('click', () => {
    const html = document.documentElement;
    const next = html.dataset.theme === 'dark' ? 'light' : 'dark';
    html.dataset.theme = next;
    $('theme-toggle-btn').textContent = next === 'dark' ? 'Light' : 'Dark';
  });

  // GroupBy perspective tabs
  document.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.seg-btn').forEach((b) => {
        b.classList.remove('active');
        b.setAttribute('aria-selected', 'false');
      });
      btn.classList.add('active');
      btn.setAttribute('aria-selected', 'true');
      state.groupBy = btn.dataset.groupby;
      connectSse();
    });
  });

  // Filters
  $('filter-tenant').addEventListener('change', (e) => {
    state.tenantFilter = e.target.value;
    connectSse();
  });
  $('filter-group').addEventListener('change', (e) => {
    state.groupFilter = e.target.value;
    connectSse();
  });
  let searchTimer = null;
  $('filter-search').addEventListener('input', (e) => {
    state.search = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void refreshAggregations(), 180);
  });

  // Principal switcher
  $('principal-select').addEventListener('change', (e) => {
    state.principal = e.target.value;
    state.wireFrames = [];
    renderWire();
    closeStreamInspector();
    connectSse();
    void loadAuditJournal();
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
      if (tab.dataset.rail === 'audit') {
        void loadAuditJournal();
      }
    });
  });

  // Wire controls
  $('wire-pause-btn').addEventListener('click', () => {
    state.wirePaused = !state.wirePaused;
    $('wire-pause-btn').textContent = state.wirePaused ? 'Resume' : 'Pause';
  });
  $('wire-clear-btn').addEventListener('click', () => {
    state.wireFrames = [];
    renderWire();
  });

  // Simulator controls
  $('sim-toggle-btn').addEventListener('click', async () => {
    try {
      const endpoint = state.simulatorRunning ? '/api/v1/simulator/stop' : '/api/v1/simulator/start';
      const res = await apiRequest(endpoint, { method: 'POST', body: '{}' });
      state.simulatorRunning = Boolean(res.running);
      $('sim-toggle-btn').textContent = state.simulatorRunning ? 'Pause Feed' : 'Resume Feed';
    } catch (err) {
      showCommandFeedback(err.message, true);
    }
  });

  $('sim-burst-btn').addEventListener('click', async () => {
    try {
      await apiRequest('/api/v1/simulator/burst', {
        method: 'POST',
        body: JSON.stringify({ count: 6 })
      });
    } catch (err) {
      showCommandFeedback(err.message, true);
    }
  });

  // Integrity verify & audit refresh
  $('verify-chain-btn').addEventListener('click', async () => {
    const banner = $('integrity-banner');
    try {
      const report = await apiRequest('/api/v1/integrity/verify', { method: 'POST', body: '{}' });
      banner.hidden = false;
      banner.className = `integrity-banner ${report.valid ? 'valid' : 'invalid'}`;
      banner.textContent = report.valid
        ? `VERIFIED · ${report.totalEvents} events across ${report.segmentsChecked} segment(s) · tip ${report.headHash.slice(0, 14)}…`
        : `INTEGRITY ERROR · ${report.errors.join('; ')}`;
    } catch (err) {
      banner.hidden = false;
      banner.className = 'integrity-banner invalid';
      banner.textContent = err.message;
    }
  });
  $('refresh-audit-btn').addEventListener('click', () => void loadAuditJournal());

  // Drawer close
  $('inspector-close-btn').addEventListener('click', closeStreamInspector);
  $('inspector-backdrop').addEventListener('click', closeStreamInspector);

  // Token modal
  const dialog = $('token-dialog');
  $('auth-token-btn').addEventListener('click', () => {
    $('token-input').value = state.token;
    dialog.showModal();
  });
  $('token-clear-btn').addEventListener('click', () => {
    state.token = '';
    sessionStorage.removeItem('n1b_token');
    $('token-input').value = '';
    dialog.close();
    connectSse();
  });
  $('token-form').addEventListener('submit', () => {
    state.token = $('token-input').value.trim();
    if (state.token) {
      sessionStorage.setItem('n1b_token', state.token);
    } else {
      sessionStorage.removeItem('n1b_token');
    }
    connectSse();
  });

  // Event-Sourced Governance Forms
  $('form-create-tenant').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      const res = await apiRequest('/api/v1/tenants', {
        method: 'POST',
        body: JSON.stringify({
          name: fd.get('name'),
          slug: fd.get('slug'),
          description: fd.get('description') || ''
        })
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
      const res = await apiRequest(`/api/v1/tenants/${encodeURIComponent(tenantId)}/groups`, {
        method: 'POST',
        body: JSON.stringify({
          name: fd.get('name'),
          slug: fd.get('slug'),
          ...(ownerId ? { ownerId } : {})
        })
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
      const res = await apiRequest(`/api/v1/groups/${encodeURIComponent(groupId)}/repos`, {
        method: 'POST',
        body: JSON.stringify({
          name: fd.get('name'),
          slug: fd.get('slug'),
          ...(ownerId ? { ownerId } : {})
        })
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
      await apiRequest(`/api/v1/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(principalId)}`, {
        method: 'PUT',
        body: JSON.stringify({ role })
      });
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
      await apiRequest(`/api/v1/repos/${encodeURIComponent(repoId)}/members/${encodeURIComponent(principalId)}`, {
        method: 'PUT',
        body: JSON.stringify({ role })
      });
      showCommandFeedback(`Granted repo ${role} to ${principalId}`);
      e.target.reset();
    } catch (err) {
      showCommandFeedback(err.message, true);
    }
  });
}

async function bootstrap() {
  wireEvents();
  try {
    const health = await fetch('/api/v1/health').then((r) => r.json());
    state.devHeaderAuth = Boolean(health.features?.devHeaderAuth);
    state.simulatorAvailable = Boolean(health.features?.simulatorAvailable);
    state.simulatorRunning = Boolean(health.features?.simulatorRunning);

    if (state.devHeaderAuth) {
      $('principal-switcher-wrap').hidden = false;
      await loadPrincipals();
    }
    if (state.simulatorAvailable) {
      $('sim-controls').hidden = false;
      $('sim-toggle-btn').textContent = state.simulatorRunning ? 'Pause Feed' : 'Resume Feed';
    }
  } catch {
    // Health endpoint unreachable; SSE will show reconnecting state
  }
  connectSse();
}

void bootstrap();
