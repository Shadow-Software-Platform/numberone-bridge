export const CATEGORY_ORDER = [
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

export const CATEGORY_LABELS = {
  filesystem: 'Filesystem',
  git: 'Git',
  execution: 'Execution',
  chat: 'AI / Chat',
  memory: 'Memory',
  authority: 'Authority',
  crew: 'Crew',
  kpi: 'KPI',
  issues: 'Issues',
  sync: 'Sync',
  workspace: 'Workspace'
};

export const CATEGORY_SHORT = {
  filesystem: 'FS',
  git: 'GIT',
  execution: 'EXEC',
  chat: 'AI',
  memory: 'MEM',
  authority: 'AUTH',
  crew: 'CREW',
  kpi: 'KPI',
  issues: 'ISS',
  sync: 'SYNC',
  workspace: 'WS'
};

export const CATEGORY_COLORS_DARK = {
  filesystem: '#38bdf8',
  git: '#10b981',
  execution: '#fb7185',
  chat: '#f59e0b',
  memory: '#facc15',
  authority: '#f97316',
  crew: '#2dd4bf',
  kpi: '#34d399',
  issues: '#ef4444',
  sync: '#94a3b8',
  workspace: '#64748b'
};

export const CATEGORY_COLORS_LIGHT = {
  filesystem: '#0284c7',
  git: '#059669',
  execution: '#e11d48',
  chat: '#d97706',
  memory: '#ca8a04',
  authority: '#ea580c',
  crew: '#0d9488',
  kpi: '#047857',
  issues: '#dc2626',
  sync: '#475569',
  workspace: '#64748b'
};

// Priority for Karen HUD callout significance (higher = more prominent point of interest)
export const CATEGORY_SIGNIFICANCE = {
  authority: 5,
  memory: 4,
  crew: 4,
  kpi: 4,
  issues: 4,
  execution: 3,
  git: 3,
  chat: 2,
  filesystem: 1,
  sync: 1,
  workspace: 1
};

export const ROLE_RANK_WEIGHT = {
  owner: 4,
  group_owner: 3,
  collaborator: 2,
  member: 1,
  reader: 1
};

export const DEMO_ROLE_HINTS = {
  'user:raul': 'Raul · Tenant Owner',
  'user:elena': 'Elena · Tenant / Group Owner',
  'user:maya': 'Maya · Group Owner / Collab',
  'user:sam': 'Sam · Repo Owner / Reader',
  'user:liam': 'Liam · Group Reader',
  'svc:ci-shipper': 'CI Shipper · Service'
};

const GLYPH_PATHS = {
  crown: '<path d="M2.5 11.5L1.5 4.5l3.5 2.5L8 3l3 4 3.5-2.5-1 7H2.5z"/>',
  shield: '<path d="M8 1.5l5 2v4c0 3.2-2.1 5.6-5 7-2.9-1.4-5-3.8-5-7v-4l5-2z"/>',
  shieldCheck: '<path d="M8 1.5l5 2v4c0 3.2-2.1 5.6-5 7-2.9-1.4-5-3.8-5-7v-4l5-2z"/><path d="M5.7 8l1.6 1.6 3-3.2"/>',
  alert: '<path d="M8 2.2L14 13H2L8 2.2z"/><path d="M8 6.5v3"/><circle cx="8" cy="11.3" r="0.6" fill="currentColor" stroke="none"/>',
  wrench: '<path d="M10.8 2.5a3 3 0 0 0-3.7 3.7L3 10.3a1.4 1.4 0 0 0 2 2l4.1-4.1a3 3 0 0 0 3.7-3.7l-1.7 1.7-1.9-1.9 1.6-1.8z"/>',
  eye: '<path d="M1.5 8s2.5-4 6.5-4 6.5 4 6.5 4-2.5 4-6.5 4-6.5-4-6.5-4z"/><circle cx="8" cy="8" r="1.8"/>',
  user: '<circle cx="8" cy="5.2" r="2.4"/><path d="M3 13.2c.8-2.3 2.7-3.4 5-3.4s4.2 1.1 5 3.4"/>',
  branch: '<circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="6" r="1.5"/><path d="M4.5 5v6M11.5 7.5c0 2.2-1.5 3-7 3"/>',
  pause: '<path d="M5.5 3.5v9M10.5 3.5v9"/>',
  play: '<path d="M5 3.5l7.5 4.5L5 12.5V3.5z" fill="currentColor" stroke="none"/>',
  target: '<circle cx="8" cy="8" r="4.5"/><path d="M8 1.5v2.2M8 12.3v2.2M1.5 8h2.2M12.3 8h2.2"/><circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none"/>',
  inspect: '<path d="M3 4.5h10M3 8h6M3 11.5h8"/><path d="M11.5 9.5l2.5 2.5-2.5 2.5"/>',
  spark: '<path d="M8 1.8l1.6 4.6L14.2 8l-4.6 1.6L8 14.2l-1.6-4.6L1.8 8l4.6-1.6L8 1.8z"/>',
  diamond: '<path d="M8 2l5.5 6L8 14 2.5 8 8 2z"/>',
  hex: '<path d="M8 1.8l5.2 3v6.4L8 14.2l-5.2-3V4.8L8 1.8z"/>',
  bolt: '<path d="M9 1.5L3.8 8.8H8L7 14.5l5.2-7.3H8l1-5.7z"/>',
  layers: '<path d="M8 2.2l6 3.3-6 3.3-6-3.3 6-3.3z"/><path d="M2 8.8l6 3.3 6-3.3"/>',
  wire: '<path d="M1.5 8h3l1.7-4 2.4 8 1.8-4h4.1"/>',
  lock: '<rect x="3.5" y="7" width="9" height="6.5" rx="1.2"/><path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7"/>',
  chevronDown: '<path d="M4 6l4 4 4-4"/>',
  chevronUp: '<path d="M4 10l4-4 4 4"/>',
  chevronRight: '<path d="M6 4l4 4-4 4"/>',
  sun: '<circle cx="8" cy="8" r="2.8"/><path d="M8 1.6v1.6M8 12.8v1.6M1.6 8h1.6M12.8 8h1.6M3.5 3.5l1.1 1.1M11.4 11.4l1.1 1.1M12.5 3.5l-1.1 1.1M4.6 11.4l-1.1 1.1"/>',
  moon: '<path d="M12.5 9.8A5 5 0 0 1 6.2 3.5a5.2 5.2 0 1 0 6.3 6.3z"/>',
  fx: '<circle cx="8" cy="8" r="2"/><path d="M8 2v2M8 12v2M2 8h2M12 8h2M3.8 3.8l1.4 1.4M10.8 10.8l1.4 1.4M12.2 3.8l-1.4 1.4M5.2 10.8l-1.4 1.4"/>',
  pin: '<path d="M5.5 2.5h5l-.8 4.2 2.3 2v1.3H8.7V14L8 14.5 7.3 14v-4H4V8.7l2.3-2-.8-4.2z"/>',
  burst: '<path d="M2.5 8h3M10.5 8h3M8 2.5v3M8 10.5v3"/><circle cx="8" cy="8" r="1.8"/>',
  close: '<path d="M4 4l8 8M12 4l-8 8"/>',
  plus: '<path d="M8 3.2v9.6M3.2 8h9.6"/>',
  edit: '<path d="M11.3 2.7l2 2-7.6 7.6-2.7.7.7-2.7 7.6-7.6z"/>',
  trash: '<path d="M3 4.5h10M6 4.5V3.2a.7.7 0 0 1 .7-.7h2.6a.7.7 0 0 1 .7.7v1.3M4.5 4.5l.6 8.3a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.3"/>',
  move: '<path d="M3 5.5h8.5M9 3l2.5 2.5L9 8M13 10.5H4.5M7 8l-2.5 2.5L7 13"/>',
  merge: '<circle cx="4.5" cy="3.5" r="1.4"/><circle cx="11.5" cy="3.5" r="1.4"/><circle cx="8" cy="12.5" r="1.4"/><path d="M4.5 4.9c0 2.6 3.5 2.4 3.5 6.2M11.5 4.9c0 2.6-3.5 2.4-3.5 6.2"/>',
  check: '<path d="M3.2 8.4l3 3.1 6.6-6.8"/>',
  tag: '<path d="M2.5 8.2V3.5a1 1 0 0 1 1-1h4.7l5.3 5.3a1 1 0 0 1 0 1.4l-3.9 3.9a1 1 0 0 1-1.4 0L2.5 8.2z"/><circle cx="5.7" cy="5.7" r="0.9" fill="currentColor" stroke="none"/>',
  clock: '<circle cx="8" cy="8" r="5.6"/><path d="M8 4.6V8l2.5 1.6"/>',
  history: '<path d="M2.8 8a5.2 5.2 0 1 0 1.5-3.7L2.5 6"/><path d="M2.5 2.8V6h3.2M8 5.2V8l2.1 1.3"/>',
  reset: '<path d="M3.2 8a4.8 4.8 0 1 1 1.3 3.3"/><path d="M3.2 5.2V8H6"/>',
  terminal: '<rect x="2" y="3" width="12" height="10" rx="1.4"/><path d="M4.6 6.2L6.8 8l-2.2 1.8M8.2 9.8h3"/>',
  subtask: '<circle cx="4" cy="3.8" r="1.4"/><circle cx="11.5" cy="6.8" r="1.4"/><circle cx="11.5" cy="12.2" r="1.4"/><path d="M4 5.2v5.4c0 1 .6 1.6 1.6 1.6h4.5M4 6.8h6.1"/>',
  archive: '<rect x="2" y="2.6" width="12" height="3" rx="0.8"/><path d="M3.2 5.6v6.8a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1V5.6"/><path d="M6.4 8.6h3.2"/>',
  restore: '<path d="M3.2 8a4.8 4.8 0 1 0 1.4-3.4L2.8 6.4"/><path d="M2.8 3.2v3.2H6"/>',
  settings: '<circle cx="8" cy="8" r="2.2"/><path d="M8 2.1v1.4M8 12.5v1.4M2.1 8h1.4M12.5 8h1.4M3.8 3.8l1 1M11.2 11.2l1 1M12.2 3.8l-1 1M4.8 11.2l-1 1"/>'
};

export function svgGlyph(name, cls = 'glyph') {
  const path = GLYPH_PATHS[name] || GLYPH_PATHS.diamond;
  return `<svg class="${cls}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}

export function roleGlyphName(role) {
  if (role === 'owner' || role === 'group_owner') return 'crown';
  if (role === 'collaborator') return 'wrench';
  return 'eye';
}

export function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatRelativeTime(iso, nowMs = Date.now()) {
  if (!iso) return '—';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return '—';
  const deltaSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (deltaSec < 3) return 'now';
  if (deltaSec < 60) return `${deltaSec}s`;
  if (deltaSec < 3600) return `${Math.floor(deltaSec / 60)}m`;
  if (deltaSec < 86400) return `${Math.floor(deltaSec / 3600)}h`;
  return `${Math.floor(deltaSec / 86400)}d`;
}

export function formatClockTime(iso) {
  if (!iso) return '--:--:--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '--:--:--';
  return d.toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

export function buildSparklineSvg(series, accentVar = 'var(--accent-cyan)', height = 22) {
  const items = Array.isArray(series) && series.length > 0 ? series : [];
  const width = 120;
  if (items.length === 0) {
    return `<svg class="sparkline-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true"><line x1="0" y1="${height - 2}" x2="${width}" y2="${height - 2}" stroke="var(--border-subtle)" stroke-width="1"/></svg>`;
  }

  const maxVal = Math.max(1, ...items.map((b) => b.events || 0));
  const barCount = Math.max(1, items.length);
  const gap = 2.5;
  const barW = Math.max(2, Math.floor((width - gap * (barCount - 1)) / barCount));
  const totalW = barCount * barW + (barCount - 1) * gap;
  const offsetX = Math.max(0, Math.floor((width - totalW) / 2));

  const rects = items
    .map((b, i) => {
      const val = b.events || 0;
      const ratio = val / maxVal;
      const h = val > 0 ? Math.max(3, Math.round(ratio * (height - 3))) : 1.6;
      const x = Math.round((offsetX + i * (barW + gap)) * 10) / 10;
      const y = Math.round((height - h) * 10) / 10;
      const opacity = val > 0 ? (0.45 + 0.55 * ratio).toFixed(2) : '0.18';
      return `<rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="1" fill="${accentVar}" fill-opacity="${opacity}" />`;
    })
    .join('');

  return `<svg class="sparkline-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">${rects}</svg>`;
}

/**
 * Bi-directional vertical telemetry bars:
 * - Upwards vertical green bars = event size (bytes)
 * - Downwards vertical red bars = ingest latency (ms)
 */
export function buildBiDirectionalBarSvg(series, height = 24) {
  const items = Array.isArray(series) && series.length > 0 ? series : [];
  const width = 120;
  const midY = Math.round((height / 2) * 10) / 10;
  const halfH = Math.max(4, midY - 1.6);

  if (items.length === 0) {
    return `<svg class="sparkline-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true"><line x1="0" y1="${midY}" x2="${width}" y2="${midY}" stroke="var(--border-subtle)" stroke-width="0.9"/></svg>`;
  }

  const maxSize = Math.max(120, ...items.map((b) => b.sizeBytes || 0));
  const maxLat = Math.max(200, ...items.map((b) => b.latencyMs || 0));
  const barCount = items.length;
  const gap = 2.4;
  const barW = Math.max(2.5, Math.floor(((width - gap * (barCount - 1)) / barCount) * 10) / 10);
  const totalW = barCount * barW + (barCount - 1) * gap;
  const offsetX = Math.max(0, (width - totalW) / 2);

  const shapes = [
    `<line x1="0" y1="${midY}" x2="${width}" y2="${midY}" stroke="var(--border-subtle)" stroke-width="0.8"/>`
  ];

  items.forEach((b, i) => {
    const x = Math.round((offsetX + i * (barW + gap)) * 10) / 10;
    const sz = b.sizeBytes || 0;
    const lat = b.latencyMs || 0;
    if (sz > 0) {
      const ratio = Math.min(1, Math.sqrt(sz / maxSize));
      const h = Math.max(2, Math.round(ratio * halfH * 10) / 10);
      const y = Math.round((midY - 0.6 - h) * 10) / 10;
      const op = (0.48 + 0.52 * ratio).toFixed(2);
      shapes.push(
        `<rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="0.8" fill="var(--accent-emerald)" fill-opacity="${op}" />`
      );
    }
    if (lat > 0) {
      const ratio = Math.min(1, Math.sqrt(lat / maxLat));
      const h = Math.max(2, Math.round(ratio * halfH * 10) / 10);
      const y = Math.round((midY + 0.6) * 10) / 10;
      const op = (0.48 + 0.52 * ratio).toFixed(2);
      shapes.push(
        `<rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="0.8" fill="var(--accent-coral)" fill-opacity="${op}" />`
      );
    }
  });

  return `<svg class="sparkline-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">${shapes.join('')}</svg>`;
}

const HARNESS_SHORT = {
  github: 'gh',
  'git-hook': 'git',
  'claude-code': 'cc',
  antigravity: 'ag',
  hermes: 'hrm',
  'hermes-agent': 'hrm',
  cursor: 'cur',
  codex: 'cdx',
  mcp: 'mcp',
  sync: 'syn',
  watcher: 'fs',
  cli: 'cli',
  'bridge-ui': 'ui'
};

export function shortHarnessCode(harness) {
  const key = String(harness || '').toLowerCase();
  return HARNESS_SHORT[key] || key.slice(0, 3);
}

export function renderUsageBarHtml(countsByCategory) {
  const total = CATEGORY_ORDER.reduce((sum, cat) => sum + (countsByCategory?.[cat] || 0), 0);
  if (total === 0) {
    return `<div class="usage-bar" title="No events yet"></div>`;
  }
  const segs = CATEGORY_ORDER.filter((cat) => (countsByCategory?.[cat] || 0) > 0)
    .map((cat) => {
      const count = countsByCategory[cat];
      const pct = ((count / total) * 100).toFixed(2);
      const label = CATEGORY_LABELS[cat] || cat;
      return `<div class="usage-seg cat-${cat}" style="width:${pct}%" title="${label}: ${count} (${Math.round((count / total) * 100)}%)"></div>`;
    })
    .join('');
  return `<div class="usage-bar">${segs}</div>`;
}

/**
 * Glyph-compact role roster (minimal text, zero pill clutter).
 */
export function renderCompactRoleGlyphsHtml(rolesMap) {
  const entries = Object.entries(rolesMap || {});
  if (entries.length === 0) return '';
  entries.sort(
    (a, b) => (ROLE_RANK_WEIGHT[b[1]] || 0) - (ROLE_RANK_WEIGHT[a[1]] || 0) || a[0].localeCompare(b[0])
  );
  return entries
    .map(([pid, role]) => {
      const shortName = pid.includes(':') ? pid.split(':')[1] : pid;
      const gName = roleGlyphName(role);
      const title = `${pid} — ${role.replace('_', ' ')}`;
      return `<span class="role-glyph-item rank-${escapeHtml(role)}" title="${escapeHtml(title)}">${svgGlyph(gName, 'glyph glyph-xs')}<span>${escapeHtml(shortName)}</span></span>`;
    })
    .join('');
}

export function chainStatusLabel(status) {
  if (status === 'verified') return 'SHA-256 verified';
  if (status === 'empty') return 'Empty stream';
  if (status === 'gap_detected') return 'Sequence gap detected';
  if (status === 'hash_mismatch') return 'Hash mismatch';
  return String(status || 'unknown');
}

export function shortHash(hash, len = 10) {
  if (!hash) return '—';
  return `${String(hash).slice(0, len)}…`;
}

export function shortEventLabel(ev) {
  if (!ev) return '';
  if (ev.taskStream) {
    if (ev.taskStream.kind === 'subagent') return 'SUB';
    if (ev.taskStream.kind === 'subprocess' || ev.taskStream.kind === 'command') return 'PROC';
    if (ev.taskStream.kind === 'workflow') return 'FLOW';
  }
  const t = ev.type || '';
  if (t === 'directive.issued') return 'DIR';
  if (t === 'lesson.captured') return 'LSN';
  if (t === 'decision.recorded') return 'DEC';
  if (t === 'crew.consensus') return 'CRW';
  if (t === 'officer.kpi.measured') return 'KPI';
  if (t === 'issue.opened') return 'ISS+';
  if (t === 'issue.resolved') return 'ISS✓';
  if (t === 'exec.crashed') return 'ERR';
  if (t === 'exec.started') return 'PROC';
  if (t === 'git.commit') return 'GIT';
  if (t === 'fs.modified') return 'FS';
  if (t === 'chat.turn' || t === 'chat.thinking') return 'AI';
  if (t === 'sync.pushed') return 'SYN';
  return CATEGORY_SHORT[ev.category] || 'EV';
}

/**
 * Linear-time O(n) normalizer producing Bridge SlugSchema-compatible category slugs
 * (`^[a-z0-9][a-z0-9._-]*[a-z0-9]$`, length 2..64).
 */
export function slugifyCategoryName(raw) {
  const lower = String(raw || '').toLowerCase();
  let out = '';
  let lastWasDash = false;
  for (let i = 0; i < lower.length && out.length < 64; i++) {
    const code = lower.charCodeAt(i);
    const isAlphaNum = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    const isSep = code === 45 || code === 95 || code === 46;
    if (isAlphaNum) {
      out += lower[i];
      lastWasDash = false;
    } else if ((isSep || code === 32 || code === 47) && out.length > 0 && !lastWasDash) {
      out += '-';
      lastWasDash = true;
    }
  }
  let end = out.length;
  while (end > 0) {
    const c = out.charCodeAt(end - 1);
    if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) break;
    end -= 1;
  }
  return out.slice(0, end);
}

export function formatDurationMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(1)}s`;
  const mins = Math.floor(n / 60_000);
  const secs = Math.round((n % 60_000) / 1000);
  return `${mins}m${secs > 0 ? `${secs}s` : ''}`;
}

export function taskKindGlyphName(kind) {
  if (kind === 'subagent') return 'hex';
  if (kind === 'subprocess' || kind === 'command') return 'terminal';
  if (kind === 'workflow') return 'layers';
  if (kind === 'chat') return 'spark';
  return 'subtask';
}
