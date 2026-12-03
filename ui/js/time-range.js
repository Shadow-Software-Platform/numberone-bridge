/**
 * Splunk-inspired time range preset & custom interval resolver for Number One Bridge.
 *
 * Defaults to a rolling 1-minute real-time window (`rt-1m`) while supporting
 * presets, custom relative tokens (`-15m@m`), calendar date ranges, exact date-time
 * ranges, and full "All time (Beginning of time)" journal inspection.
 */

export const DEFAULT_TIME_RANGE = Object.freeze({
  kind: 'preset',
  presetId: 'rt-1m'
});

export const TIME_RANGE_PRESETS = Object.freeze([
  // Real-time (rolling live window ending at now)
  { id: 'rt-30s', group: 'realtime', label: 'Last 30 seconds', shortLabel: '30s', token: '-30s', durationMs: 30_000, isLive: true },
  { id: 'rt-1m', group: 'realtime', label: 'Last 1 minute', shortLabel: '1m', token: '-1m', durationMs: 60_000, isLive: true, isDefault: true },
  { id: 'rt-5m', group: 'realtime', label: 'Last 5 minutes', shortLabel: '5m', token: '-5m', durationMs: 5 * 60_000, isLive: true },
  { id: 'rt-15m', group: 'realtime', label: 'Last 15 minutes', shortLabel: '15m', token: '-15m', durationMs: 15 * 60_000, isLive: true },
  { id: 'rt-60m', group: 'realtime', label: 'Last 60 minutes', shortLabel: '60m', token: '-60m', durationMs: 60 * 60_000, isLive: true },
  { id: 'rt-all', group: 'realtime', label: 'All time (real-time)', shortLabel: 'ALL·RT', token: '0 → rt', isAllTime: true, isLive: true },

  // Relative presets (Splunk standard intervals)
  { id: 'rel-today', group: 'relative', label: 'Today', shortLabel: 'Today', token: '@d', calendar: 'today', isLive: true },
  { id: 'rel-yesterday', group: 'relative', label: 'Yesterday', shortLabel: 'Yday', token: '-1d@d..@d', calendar: 'yesterday', isLive: false },
  { id: 'rel-4h', group: 'relative', label: 'Last 4 hours', shortLabel: '4h', token: '-4h', durationMs: 4 * 3_600_000, isLive: true },
  { id: 'rel-24h', group: 'relative', label: 'Last 24 hours', shortLabel: '24h', token: '-24h', durationMs: 24 * 3_600_000, isLive: true },
  { id: 'rel-7d', group: 'relative', label: 'Last 7 days', shortLabel: '7d', token: '-7d', durationMs: 7 * 86_400_000, isLive: true },
  { id: 'rel-30d', group: 'relative', label: 'Last 30 days', shortLabel: '30d', token: '-30d', durationMs: 30 * 86_400_000, isLive: true },
  { id: 'rel-wtd', group: 'relative', label: 'Week to date', shortLabel: 'WTD', token: '@w0', calendar: 'wtd', isLive: true },
  { id: 'rel-mtd', group: 'relative', label: 'Month to date', shortLabel: 'MTD', token: '@mon', calendar: 'mtd', isLive: true },

  // Beginning of time
  { id: 'all', group: 'other', label: 'All time', shortLabel: 'ALL', token: '0', isAllTime: true, isLive: true }
]);

const PRESET_MAP = new Map(TIME_RANGE_PRESETS.map((p) => [p.id, p]));

const UNIT_MS = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
  mon: 30 * 86_400_000
};

const UNIT_LABELS = {
  s: ['second', 'seconds'],
  m: ['minute', 'minutes'],
  h: ['hour', 'hours'],
  d: ['day', 'days'],
  w: ['week', 'weeks'],
  mon: ['month', 'months']
};

export function getPresetById(id) {
  return PRESET_MAP.get(id) || PRESET_MAP.get('rt-1m');
}

export function isDefaultTimeRange(spec) {
  return !spec || (spec.kind === 'preset' && (spec.presetId === 'rt-1m' || !spec.presetId));
}

function startOfDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function startOfWeek(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - d.getDay());
  return d.getTime();
}

function startOfMonth(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  d.setDate(1);
  return d.getTime();
}

function applySnap(ms, snap) {
  if (!snap || snap === 'none') return ms;
  const d = new Date(ms);
  if (snap === 's') {
    d.setMilliseconds(0);
    return d.getTime();
  }
  if (snap === 'm') {
    d.setSeconds(0, 0);
    return d.getTime();
  }
  if (snap === 'h') {
    d.setMinutes(0, 0, 0);
    return d.getTime();
  }
  if (snap === 'd') return startOfDay(ms);
  if (snap === 'w') return startOfWeek(ms);
  if (snap === 'mon') return startOfMonth(ms);
  return ms;
}

function subtractRelative(nowMs, amount, unit, snap) {
  const n = Math.max(1, Math.min(100_000, Math.round(Number(amount) || 1)));
  let target;
  if (unit === 'mon') {
    const d = new Date(nowMs);
    d.setMonth(d.getMonth() - n);
    target = d.getTime();
  } else {
    const step = UNIT_MS[unit] || UNIT_MS.m;
    target = nowMs - n * step;
  }
  return applySnap(target, snap);
}

function formatSplunkRelativeToken(amount, unit, snap) {
  const n = Math.max(1, Math.round(Number(amount) || 1));
  const u = unit in UNIT_MS ? unit : 'm';
  const s = snap && snap !== 'none' ? `@${snap}` : '';
  return `-${n}${u}${s}`;
}

export function formatReadableTimestamp(ms, includeDate = true) {
  if (!Number.isFinite(ms) || ms <= 0) return 'Beginning of time';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  if (!includeDate) {
    return d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }
  return d.toLocaleString([], {
    month: 'short',
    day: '2-digit',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

function resolveAllTimeStartMs(nowMs, journalBounds) {
  const earliestRaw = journalBounds?.earliestEventAt ? Date.parse(journalBounds.earliestEventAt) : Number.NaN;
  if (Number.isFinite(earliestRaw) && earliestRaw > 0 && earliestRaw <= nowMs) {
    const rawSpan = Math.max(60_000, nowMs - earliestRaw);
    // Add 4% breathing room on the left so the genesis event isn't glued to the left rail
    return Math.max(0, earliestRaw - Math.round(rawSpan * 0.04));
  }
  return nowMs - 60_000;
}

/**
 * Resolves any Splunk-style time range specification into concrete millisecond bounds
 * for canvas rendering, metric aggregation, Inspector filtering, and SSE history queries.
 */
export function resolveTimeRange(spec, nowMs = Date.now(), journalBounds = null) {
  const active = spec || DEFAULT_TIME_RANGE;

  if (active.kind === 'preset' || !active.kind) {
    const preset = getPresetById(active.presetId || 'rt-1m');
    if (preset.isAllTime) {
      const startMs = resolveAllTimeStartMs(nowMs, journalBounds);
      const endMs = nowMs;
      return {
        startMs,
        endMs,
        spanMs: Math.max(10_000, endMs - startMs),
        isLive: Boolean(preset.isLive),
        isAllTime: true,
        isDefault: false,
        presetId: preset.id,
        label: preset.label,
        shortLabel: preset.shortLabel,
        token: preset.token,
        querySinceMs: 0,
        queryUntilMs: null,
        rangeDescription: journalBounds?.earliestEventAt
          ? `${formatReadableTimestamp(Date.parse(journalBounds.earliestEventAt))} → Live`
          : 'Beginning of time → Live'
      };
    }

    if (preset.calendar === 'today') {
      const startMs = startOfDay(nowMs);
      const endMs = nowMs;
      return {
        startMs,
        endMs,
        spanMs: Math.max(60_000, endMs - startMs),
        isLive: true,
        isAllTime: false,
        isDefault: false,
        presetId: preset.id,
        label: preset.label,
        shortLabel: preset.shortLabel,
        token: preset.token,
        querySinceMs: startMs,
        queryUntilMs: null,
        rangeDescription: `${formatReadableTimestamp(startMs)} → Live`
      };
    }

    if (preset.calendar === 'yesterday') {
      const endMs = startOfDay(nowMs);
      const startMs = endMs - 86_400_000;
      return {
        startMs,
        endMs,
        spanMs: 86_400_000,
        isLive: false,
        isAllTime: false,
        isDefault: false,
        presetId: preset.id,
        label: preset.label,
        shortLabel: preset.shortLabel,
        token: preset.token,
        querySinceMs: startMs,
        queryUntilMs: endMs,
        rangeDescription: `${formatReadableTimestamp(startMs)} → ${formatReadableTimestamp(endMs)}`
      };
    }

    if (preset.calendar === 'wtd') {
      const startMs = startOfWeek(nowMs);
      const endMs = nowMs;
      return {
        startMs,
        endMs,
        spanMs: Math.max(60_000, endMs - startMs),
        isLive: true,
        isAllTime: false,
        isDefault: false,
        presetId: preset.id,
        label: preset.label,
        shortLabel: preset.shortLabel,
        token: preset.token,
        querySinceMs: startMs,
        queryUntilMs: null,
        rangeDescription: `${formatReadableTimestamp(startMs)} → Live`
      };
    }

    if (preset.calendar === 'mtd') {
      const startMs = startOfMonth(nowMs);
      const endMs = nowMs;
      return {
        startMs,
        endMs,
        spanMs: Math.max(60_000, endMs - startMs),
        isLive: true,
        isAllTime: false,
        isDefault: false,
        presetId: preset.id,
        label: preset.label,
        shortLabel: preset.shortLabel,
        token: preset.token,
        querySinceMs: startMs,
        queryUntilMs: null,
        rangeDescription: `${formatReadableTimestamp(startMs)} → Live`
      };
    }

    const durationMs = preset.durationMs || 60_000;
    const startMs = nowMs - durationMs;
    return {
      startMs,
      endMs: nowMs,
      spanMs: durationMs,
      isLive: true,
      isAllTime: false,
      isDefault: preset.id === 'rt-1m',
      presetId: preset.id,
      label: preset.label,
      shortLabel: preset.shortLabel,
      token: preset.token,
      querySinceMs: startMs,
      queryUntilMs: null,
      rangeDescription: `${formatReadableTimestamp(startMs, durationMs > 3_600_000)} → Live`
    };
  }

  if (active.kind === 'relative') {
    const isBeginning = active.earliestMode === 'beginning';
    const isLive = active.latestMode !== 'relative';
    const endMs = isLive
      ? nowMs
      : subtractRelative(nowMs, active.latestAmount, active.latestUnit, active.latestSnap);
    const rawStartMs = isBeginning
      ? resolveAllTimeStartMs(endMs, journalBounds)
      : subtractRelative(nowMs, active.earliestAmount, active.earliestUnit, active.earliestSnap);
    const startMs = Math.min(rawStartMs, endMs - 10_000);
    const eToken = isBeginning
      ? '0'
      : formatSplunkRelativeToken(active.earliestAmount, active.earliestUnit, active.earliestSnap);
    const lToken = isLive
      ? 'now'
      : formatSplunkRelativeToken(active.latestAmount, active.latestUnit, active.latestSnap);

    const eAmt = Math.max(1, Math.round(Number(active.earliestAmount) || 1));
    const eUnitNames = UNIT_LABELS[active.earliestUnit] || UNIT_LABELS.m;
    const label = isBeginning
      ? isLive
        ? 'Beginning of time → Now'
        : `Beginning → ${lToken}`
      : isLive
        ? `Last ${eAmt} ${eAmt === 1 ? eUnitNames[0] : eUnitNames[1]}`
        : `${eToken} → ${lToken}`;

    return {
      startMs,
      endMs,
      spanMs: Math.max(10_000, endMs - startMs),
      isLive,
      isAllTime: isBeginning,
      isDefault: false,
      presetId: null,
      label,
      shortLabel: isBeginning ? 'ALL' : eToken,
      token: isLive ? eToken : `${eToken}..${lToken}`,
      querySinceMs: isBeginning ? 0 : startMs,
      queryUntilMs: isLive ? null : endMs,
      rangeDescription: `${isBeginning ? 'Beginning of time' : formatReadableTimestamp(startMs)} → ${isLive ? 'Live' : formatReadableTimestamp(endMs)}`
    };
  }

  if (active.kind === 'date-range') {
    const mode = active.mode || 'between';
    const parseDateStart = (s) => {
      if (!s) return Number.NaN;
      const parts = String(s).split('-').map(Number);
      if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return Number.NaN;
      return new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0, 0).getTime();
    };
    const parseDateEnd = (s) => {
      const start = parseDateStart(s);
      return Number.isFinite(start) ? start + 86_400_000 - 1 : Number.NaN;
    };

    if (mode === 'since') {
      const startParsed = parseDateStart(active.startDate);
      const startMs = Number.isFinite(startParsed) ? startParsed : startOfDay(nowMs);
      const endMs = Math.max(nowMs, startMs + 60_000);
      return {
        startMs,
        endMs,
        spanMs: endMs - startMs,
        isLive: true,
        isAllTime: false,
        isDefault: false,
        presetId: null,
        label: `Since ${active.startDate || 'today'}`,
        shortLabel: `≥${active.startDate || ''}`,
        token: `${active.startDate || ''}..now`,
        querySinceMs: startMs,
        queryUntilMs: null,
        rangeDescription: `${formatReadableTimestamp(startMs)} → Live`
      };
    }

    if (mode === 'before') {
      const endParsed = parseDateStart(active.endDate || active.startDate);
      const endMs = Number.isFinite(endParsed) ? endParsed : startOfDay(nowMs);
      const startMs = resolveAllTimeStartMs(endMs, journalBounds);
      return {
        startMs: Math.min(startMs, endMs - 60_000),
        endMs,
        spanMs: Math.max(60_000, endMs - Math.min(startMs, endMs - 60_000)),
        isLive: false,
        isAllTime: true,
        isDefault: false,
        presetId: null,
        label: `Before ${active.endDate || active.startDate || 'today'}`,
        shortLabel: `<${active.endDate || active.startDate || ''}`,
        token: `0..${active.endDate || active.startDate || ''}`,
        querySinceMs: 0,
        queryUntilMs: endMs,
        rangeDescription: `Beginning of time → ${formatReadableTimestamp(endMs)}`
      };
    }

    const startParsed = parseDateStart(active.startDate);
    const endParsed = parseDateEnd(active.endDate || active.startDate);
    const startMs = Number.isFinite(startParsed) ? startParsed : startOfDay(nowMs);
    const endMs = Math.max(startMs + 60_000, Number.isFinite(endParsed) ? endParsed : nowMs);
    return {
      startMs,
      endMs,
      spanMs: endMs - startMs,
      isLive: false,
      isAllTime: false,
      isDefault: false,
      presetId: null,
      label:
        active.startDate === active.endDate || !active.endDate
          ? `${active.startDate}`
          : `${active.startDate} → ${active.endDate}`,
      shortLabel: 'DATE',
      token: `${active.startDate}..${active.endDate || active.startDate}`,
      querySinceMs: startMs,
      queryUntilMs: endMs,
      rangeDescription: `${formatReadableTimestamp(startMs)} → ${formatReadableTimestamp(endMs)}`
    };
  }

  if (active.kind === 'datetime-range') {
    const startParsed = active.startIso ? Date.parse(active.startIso) : Number.NaN;
    const isLive = Boolean(active.latestNow) || !active.endIso;
    const endParsed = isLive ? nowMs : Date.parse(active.endIso);
    const startMs = Number.isFinite(startParsed) ? startParsed : nowMs - 3_600_000;
    const endMs = Math.max(startMs + 10_000, Number.isFinite(endParsed) ? endParsed : nowMs);
    return {
      startMs,
      endMs,
      spanMs: endMs - startMs,
      isLive,
      isAllTime: false,
      isDefault: false,
      presetId: null,
      label: `${formatReadableTimestamp(startMs)} → ${isLive ? 'Now' : formatReadableTimestamp(endMs)}`,
      shortLabel: 'RANGE',
      token: isLive ? 'custom..now' : 'custom',
      querySinceMs: startMs,
      queryUntilMs: isLive ? null : endMs,
      rangeDescription: `${formatReadableTimestamp(startMs)} → ${isLive ? 'Live' : formatReadableTimestamp(endMs)}`
    };
  }

  return resolveTimeRange(DEFAULT_TIME_RANGE, nowMs, journalBounds);
}

/**
 * Determines whether the browser store already has sufficient hydrated event history in memory
 * for the requested time bounds (0ms instant switch!) or needs SSE history streaming.
 */
export function needsHistoryHydration(bounds, coverage) {
  if (!coverage || coverage.hydratedSinceMs === null || coverage.hydratedSinceMs === undefined) {
    return true;
  }
  const reqSince = bounds.querySinceMs ?? 0;
  const reqUntil = bounds.queryUntilMs; // null means live/unbounded

  // Allow 15s jitter on rolling windows so advancing live clock does not re-trigger hydration
  const toleranceMs = reqSince === 0 ? 0 : 15_000;
  if (reqSince + toleranceMs < coverage.hydratedSinceMs) {
    return true;
  }

  // If currently hydrated only up to a past fixed end timestamp, and user now wants live or a later end
  if (coverage.hydratedUntilMs !== null) {
    if (reqUntil === null) return true;
    if (reqUntil > coverage.hydratedUntilMs + 1_000) return true;
  }

  return false;
}

/**
 * Generates adaptive, non-overlapping optical ruler ticks for any time horizon
 * (from 30 seconds / 1 minute up to days, months, or Beginning of time).
 */
export function buildTimelineRulerTicks(bounds, trackWidth) {
  const { startMs, endMs, spanMs, isLive, isAllTime } = bounds;
  const maxTicks = trackWidth < 360 ? 3 : trackWidth < 580 ? 4 : 5;
  const ticks = [];

  if (isLive && !isAllTime && spanMs <= 90_000) {
    // 30s or 1m rolling live view: crisp second ticks (-60s, -45s, -30s, -15s, LIVE)
    const stepSec = spanMs <= 35_000 ? 10 : 15;
    const totalSec = Math.round(spanMs / 1000);
    for (let s = totalSec; s > 0; s -= stepSec) {
      const ratio = 1 - (s * 1000) / spanMs;
      if (ratio >= 0 && ratio <= 0.92) {
        ticks.push({ label: `-${s}s`, ratio, isEdge: false });
      }
    }
    ticks.push({ label: 'LIVE', ratio: 1, isEdge: true, isLive: true });
    return ticks;
  }

  if (isLive && !isAllTime && spanMs <= 2 * 3_600_000) {
    // Minutes-scale relative rolling ticks
    for (let i = 0; i < maxTicks; i++) {
      const ratio = i / maxTicks;
      const ageSec = Math.round(((1 - ratio) * spanMs) / 1000);
      const label =
        ageSec >= 3600
          ? `-${Math.round((ageSec / 3600) * 10) / 10}h`
          : ageSec >= 60
            ? `-${Math.round(ageSec / 60)}m`
            : `-${ageSec}s`;
      ticks.push({ label, ratio, isEdge: false });
    }
    ticks.push({ label: 'LIVE', ratio: 1, isEdge: true, isLive: true });
    return ticks;
  }

  if (isLive && !isAllTime && spanMs <= 48 * 3_600_000) {
    for (let i = 0; i < maxTicks; i++) {
      const ratio = i / maxTicks;
      const ageHours = Math.round(((1 - ratio) * spanMs) / 3_600_000);
      const label = ageHours > 0 ? `-${ageHours}h` : formatReadableTimestamp(startMs + ratio * spanMs, false);
      ticks.push({ label, ratio, isEdge: false });
    }
    ticks.push({ label: 'LIVE', ratio: 1, isEdge: true, isLive: true });
    return ticks;
  }

  // Multi-day, fixed historical range, or All Time (Beginning of time)
  const showDate = spanMs > 18 * 3_600_000 || !isLive;
  for (let i = 0; i < maxTicks; i++) {
    const ratio = i / maxTicks;
    const tMs = startMs + ratio * spanMs;
    const d = new Date(tMs);
    let label;
    if (i === 0 && isAllTime) {
      const stamp = showDate
        ? d.toLocaleDateString([], { month: 'short', day: '2-digit' })
        : d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit' });
      label = `GENESIS · ${stamp}`;
    } else if (showDate) {
      label =
        spanMs <= 3 * 86_400_000
          ? d.toLocaleString([], { month: 'short', day: '2-digit', hour12: false, hour: '2-digit', minute: '2-digit' })
          : d.toLocaleDateString([], { month: 'short', day: '2-digit' });
    } else {
      label = d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }
    ticks.push({ label, ratio, isEdge: false });
  }

  if (isLive) {
    ticks.push({ label: 'LIVE', ratio: 1, isEdge: true, isLive: true });
  } else {
    const endD = new Date(endMs);
    const endLabel = endD.toLocaleString([], {
      month: 'short',
      day: '2-digit',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit'
    });
    ticks.push({ label: endLabel, ratio: 1, isEdge: true, isLive: false });
  }
  return ticks;
}
