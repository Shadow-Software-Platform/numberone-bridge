import type { AggregationGroupBy } from '../core/types.js';
import type { ViewerStateSnapshot, ViewerStreamRecord } from './sse-client.js';

export interface TerminalHudRenderOptions {
  groupBy: AggregationGroupBy;
  dashboardCollapsed: boolean;
  fxEnabled: boolean;
  paused: boolean;
  color: boolean;
  ascii: boolean;
  columns?: number;
  rows?: number;
  statusMessage?: string;
}

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  brightCyan: '\x1b[96m',
  green: '\x1b[32m',
  brightGreen: '\x1b[92m',
  red: '\x1b[31m',
  brightRed: '\x1b[91m',
  yellow: '\x1b[33m',
  gray: '\x1b[90m',
  white: '\x1b[97m'
};

const UNICODE_BARS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
const ASCII_BARS = ['.', ':', '-', '=', '+', '*', '#', '@'];

function paint(text: string, code: string, enabled: boolean): string {
  return enabled ? `${code}${text}${ANSI.reset}` : text;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function padRight(text: string, width: number): string {
  if (text.length >= width) return text.slice(0, Math.max(0, width - 1)) + (width > 1 ? '…' : '');
  return text + ' '.repeat(width - text.length);
}

function padLeft(text: string, width: number): string {
  if (text.length >= width) return text.slice(0, width);
  return ' '.repeat(width - text.length) + text;
}

export function renderBiDirectionalTerminalBars(
  sizeBars: number[],
  latencyBars: number[],
  options: { color: boolean; ascii: boolean; slots?: number }
): { upSize: string; downLatency: string } {
  const slots = options.slots ?? 10;
  const charset = options.ascii ? ASCII_BARS : UNICODE_BARS;

  const sizes = sizeBars.slice(-slots);
  const lats = latencyBars.slice(-slots);
  while (sizes.length < slots) sizes.unshift(0);
  while (lats.length < slots) lats.unshift(0);

  const maxSize = Math.max(128, ...sizes);
  const maxLat = Math.max(50, ...lats);

  const upGlyphs = sizes
    .map((v) => {
      if (v <= 0) return options.ascii ? '_' : '·';
      const idx = Math.min(charset.length - 1, Math.max(0, Math.round((v / maxSize) * (charset.length - 1))));
      return charset[idx]!;
    })
    .join('');

  const downGlyphs = lats
    .map((v) => {
      if (v <= 0) return options.ascii ? '_' : '·';
      const idx = Math.min(charset.length - 1, Math.max(0, Math.round((v / maxLat) * (charset.length - 1))));
      return charset[idx]!;
    })
    .join('');

  const upArrow = options.ascii ? '^' : '↑';
  const downArrow = options.ascii ? 'v' : '↓';

  return {
    upSize: paint(`${upArrow}${upGlyphs}`, ANSI.brightGreen, options.color),
    downLatency: paint(`${downArrow}${downGlyphs}`, ANSI.brightRed, options.color)
  };
}

function groupStreams(
  streams: ViewerStreamRecord[],
  groupBy: AggregationGroupBy
): Array<{ key: string; title: string; streams: ViewerStreamRecord[] }> {
  const buckets = new Map<string, { key: string; title: string; streams: ViewerStreamRecord[] }>();
  for (const s of streams) {
    let key: string;
    let title: string;
    if (groupBy === 'group') {
      key = s.groupId || s.groupName;
      title = `${s.groupName} (${s.tenantName})`;
    } else if (groupBy === 'owner') {
      key = s.ownerPrincipalId || s.ownerDisplayName;
      title = s.ownerDisplayName || s.ownerPrincipalId;
    } else {
      key = s.tenantId || s.tenantName;
      title = s.tenantName || s.tenantId;
    }
    let b = buckets.get(key);
    if (!b) {
      b = { key, title, streams: [] };
      buckets.set(key, b);
    }
    b.streams.push(s);
  }
  return Array.from(buckets.values());
}

/**
 * Renders the Karen-inspired `bridge-main-viewer` ANSI Terminal HUD for Linux CLI
 * and Windows Terminal / PowerShell consoles.
 */
export function renderTerminalHud(
  state: ViewerStateSnapshot,
  options: TerminalHudRenderOptions
): string {
  const width = Math.max(72, Math.min(160, options.columns ?? 108));
  const sep = options.ascii ? '-' : '─';
  const dot = options.ascii ? '*' : '●';
  const rule = paint(sep.repeat(width), ANSI.gray, options.color);

  const lines: string[] = [];

  const statusColor =
    state.connectionState === 'live'
      ? ANSI.brightGreen
      : state.connectionState === 'unauthorized'
        ? ANSI.brightRed
        : ANSI.yellow;

  const stateTag = state.connectionState.toUpperCase();
  const totalEvents = state.streams.reduce((acc, s) => acc + s.totalEvents, 0);
  const totalBytes = state.streams.reduce((acc, s) => acc + s.totalBytes, 0);
  const totalVel = state.streams.reduce((acc, s) => acc + s.eventsPerMinute, 0);
  const avgLat =
    state.streams.length > 0
      ? Math.round(state.streams.reduce((acc, s) => acc + s.avgLatencyMs, 0) / state.streams.length)
      : 0;

  // Header line
  lines.push(
    [
      paint('[N1] bridge-main-viewer', ANSI.bold + ANSI.brightCyan, options.color),
      paint(`${dot} ${stateTag}`, statusColor, options.color),
      paint(`#${state.bridgeSeq}`, ANSI.white, options.color),
      paint(`${state.framesPerSecond.toFixed(1)}/s`, ANSI.cyan, options.color),
      paint(`${state.server.eventLoopLagMs.toFixed(1)}ms lag`, ANSI.gray, options.color),
      paint(options.fxEnabled ? 'FX ON' : 'FX OFF', options.fxEnabled ? ANSI.brightCyan : ANSI.gray, options.color),
      options.paused ? paint('PAUSED', ANSI.yellow, options.color) : '',
      paint(state.targetUrl, ANSI.dim, options.color)
    ]
      .filter(Boolean)
      .join('  ')
  );

  // Global telemetry strip
  lines.push(
    [
      `STREAMS ${paint(String(state.streams.length), ANSI.bold, options.color)}`,
      `VEL ${paint(`${totalVel}/m`, ANSI.brightCyan, options.color)}`,
      `EV ${paint(String(totalEvents), ANSI.white, options.color)}`,
      `MEM ${paint(formatBytes(totalBytes), ANSI.brightGreen, options.color)}`,
      `LAT ${paint(`${avgLat}ms`, ANSI.brightRed, options.color)}`,
      `PLATFORM ${paint(state.server.platform, ANSI.gray, options.color)}`,
      `USER ${paint(state.principalId, ANSI.cyan, options.color)}`
    ].join('   ')
  );

  if (state.lastError) {
    lines.push(paint(`! ${state.lastError}`, ANSI.brightRed, options.color));
  }
  if (state.integrity) {
    const ic = state.integrity.valid ? ANSI.brightGreen : ANSI.brightRed;
    lines.push(
      paint(
        `CHAIN ${state.integrity.valid ? 'VERIFIED' : 'TAMPERED'} · ${state.integrity.totalEvents} ev · ${state.integrity.segmentsChecked} seg · ${state.integrity.headHash.slice(0, 14)}…`,
        ic,
        options.color
      )
    );
  }
  if (options.statusMessage) {
    lines.push(paint(`> ${options.statusMessage}`, ANSI.yellow, options.color));
  }

  lines.push(rule);

  // Upper Optical Stream Lanes (upwards green size bars + downwards red latency bars)
  lines.push(
    paint(
      `OPTICAL STREAM LANES   ${options.ascii ? '^SIZE(green) vLAT(red)' : '↑SIZE(green) ↓LAT(red)'}`,
      ANSI.bold + ANSI.cyan,
      options.color
    )
  );

  if (state.streams.length === 0) {
    lines.push(
      paint(
        state.connectionState === 'unauthorized'
          ? '  Authentication required: pass --token <n1b_... | admin-token> or run server with --demo.'
          : '  Waiting for SSE stream telemetry...',
        ANSI.gray,
        options.color
      )
    );
  } else {
    for (const s of state.streams.slice(0, 12)) {
      const bars = renderBiDirectionalTerminalBars(s.sizeBars, s.latencyBars, {
        color: options.color,
        ascii: options.ascii,
        slots: 10
      });
      const chainMark =
        s.hashStatus === 'verified'
          ? paint(dot, ANSI.brightGreen, options.color)
          : paint('!', ANSI.brightRed, options.color);
      lines.push(
        `  ${chainMark} ${padRight(s.name, 22)} ${bars.upSize}  ${bars.downLatency}  ${padLeft(`${s.eventsPerMinute}/m`, 6)}  ${padLeft(formatBytes(s.totalBytes), 8)}  ${paint(padLeft(`${s.avgLatencyMs}ms`, 6), ANSI.brightRed, options.color)}`
      );
    }
  }

  lines.push(rule);

  // Lower Collapsible Tenant Dashboard
  const chev = options.dashboardCollapsed
    ? options.ascii ? '>' : '▸'
    : options.ascii ? 'v' : '▾';
  const viewTabs = (['tenant', 'group', 'owner'] as const)
    .map((k) =>
      k === options.groupBy
        ? paint(`[${k.toUpperCase()}]`, ANSI.bold + ANSI.brightCyan, options.color)
        : paint(k, ANSI.gray, options.color)
    )
    .join(' ');

  lines.push(`${paint(`${chev} TENANT DASHBOARD`, ANSI.bold, options.color)}   ${viewTabs}`);

  if (!options.dashboardCollapsed) {
    const buckets = groupStreams(state.streams, options.groupBy);
    for (const b of buckets.slice(0, 6)) {
      const bEv = b.streams.reduce((acc, s) => acc + s.totalEvents, 0);
      const bBytes = b.streams.reduce((acc, s) => acc + s.totalBytes, 0);
      lines.push(
        `  ${paint(b.title, ANSI.bold + ANSI.white, options.color)} ${paint(`(${b.streams.length} streams · ${bEv} ev · ${formatBytes(bBytes)})`, ANSI.gray, options.color)}`
      );
      for (const s of b.streams.slice(0, 6)) {
        const lastEv = s.recentEvents[s.recentEvents.length - 1];
        const summary = lastEv ? `${lastEv.type} (${lastEv.harness})` : 'idle';
        lines.push(
          `    ${options.ascii ? '|' : '│'} ${padRight(s.name, 20)} ${padRight(s.groupName, 16)} ${padRight(s.ownerDisplayName, 12)} ${paint(padRight(summary, 28), ANSI.gray, options.color)}`
        );
      }
    }
  }

  lines.push(rule);

  // Recent event tip line
  const tip = state.recentEvents[0];
  if (tip) {
    lines.push(
      `${paint('TIP', ANSI.brightCyan, options.color)} ${paint(tip.repoName, ANSI.bold, options.color)} · ${tip.type} · ${tip.harness} · ${paint(`${options.ascii ? '^' : '↑'}${formatBytes(tip.sizeBytes)}`, ANSI.brightGreen, options.color)} ${paint(`${options.ascii ? 'v' : '↓'}${tip.latencyMs}ms`, ANSI.brightRed, options.color)} · ${paint(tip.summary ?? '', ANSI.dim, options.color)}`
    );
  }

  // Hotkey legend
  lines.push(
    paint(
      'KEYS: [t]enant [g]roup [o]wner  [d]ashboard toggle  [f]x toggle  [p]ause  [v]erify chain  [r]esync  [q]uit',
      ANSI.gray,
      options.color
    )
  );

  return lines.join('\n');
}
