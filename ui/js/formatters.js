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
  chat: 'Chat & AI',
  memory: 'Memory',
  authority: 'Authority',
  crew: 'Bridge Crew',
  kpi: 'Officer KPI',
  issues: 'Issues',
  sync: 'Sync',
  workspace: 'Workspace'
};

export const ROLE_RANK_WEIGHT = {
  owner: 4,
  group_owner: 3,
  collaborator: 2,
  member: 1,
  reader: 1
};

export const DEMO_ROLE_HINTS = {
  'user:raul': 'Raul (Tenant Owner · Starfleet)',
  'user:elena': 'Elena (Tenant Owner · Robotics / Group Owner · SecGov)',
  'user:maya': 'Maya (Collaborator · Group Owner · Repo Owner)',
  'user:sam': 'Sam (Repo Reader + Rover Repo Owner)',
  'user:liam': 'Liam (Group Reader · Read-Only)',
  'svc:ci-shipper': 'CI Stream Shipper (Service)'
};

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
  if (!iso) return 'never';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return 'never';
  const deltaSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (deltaSec < 3) return 'just now';
  if (deltaSec < 60) return `${deltaSec}s ago`;
  if (deltaSec < 3600) return `${Math.floor(deltaSec / 60)}m ago`;
  if (deltaSec < 86400) return `${Math.floor(deltaSec / 3600)}h ago`;
  return `${Math.floor(deltaSec / 86400)}d ago`;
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

export function buildSparklineSvg(series, accentVar = 'var(--accent-amber)', height = 30) {
  const items = Array.isArray(series) && series.length > 0 ? series : [];
  const width = 180;
  if (items.length === 0) {
    return `<svg class="sparkline-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true"><line x1="0" y1="${height - 2}" x2="${width}" y2="${height - 2}" stroke="var(--border-subtle)" stroke-width="1"/></svg>`;
  }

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

  return `<svg class="sparkline-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">
    <polygon points="${area}" fill="${accentVar}" fill-opacity="0.16" />
    <polyline points="${polyline}" fill="none" stroke="${accentVar}" stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round" />
    <circle cx="${last[0]}" cy="${last[1]}" r="2.2" fill="${accentVar}" />
  </svg>`;
}

export function renderUsageBarHtml(countsByCategory) {
  const total = CATEGORY_ORDER.reduce((sum, cat) => sum + (countsByCategory?.[cat] || 0), 0);
  if (total === 0) {
    return `<div class="usage-bar" title="No events ingested yet"></div>`;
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

export function renderRoleRosterHtml(rolesMap) {
  const entries = Object.entries(rolesMap || {});
  if (entries.length === 0) return '';
  entries.sort(
    (a, b) => (ROLE_RANK_WEIGHT[b[1]] || 0) - (ROLE_RANK_WEIGHT[a[1]] || 0) || a[0].localeCompare(b[0])
  );
  return entries
    .map(
      ([pid, role]) =>
        `<span class="role-pill rank-${escapeHtml(role)}"><span>${escapeHtml(pid)}</span><span class="role-rank">${escapeHtml(role.replace('_', ' '))}</span></span>`
    )
    .join('');
}

export function chainStatusLabel(status) {
  if (status === 'verified') return 'SHA-256 verified';
  if (status === 'empty') return 'Empty stream';
  if (status === 'gap_detected') return 'Seq gap detected';
  if (status === 'hash_mismatch') return 'Hash mismatch';
  return String(status || 'unknown');
}

export function shortHash(hash, len = 10) {
  if (!hash) return '—';
  return `${String(hash).slice(0, len)}…`;
}
