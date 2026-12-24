/**
 * Pure Event-Driven Geophysical Telemetry Engine for Number One Bridge.
 *
 * Drought, Earthquakes, and Tsunamis respond EXCLUSIVELY to real Bridge
 * telemetry metrics and live ingested stream events — zero user simulation
 * sliders or manual trigger controls.
 */

const HEALTHY_WATER_PCT = 70;
const MAX_DROUGHT_DROP_PCT = 55; // 70% green -> 15% severe drought

const QUAKE_EVENT_RULES = {
  'exec.crashed': { magnitude: 1.0, severity: 'critical', label: 'exec.crashed' },
  'exec.failed': { magnitude: 0.78, severity: 'high', label: 'exec.failed' },
  'attempt.failed': { magnitude: 0.72, severity: 'high', label: 'attempt.failed' },
  'issue.opened': { magnitude: 0.68, severity: 'elevated', label: 'issue.opened' }
};

const TSUNAMI_WAVE_EVENTS = new Set([
  'sync.pushed',
  'sync.reconciled',
  'release.published',
  'git.merge',
  'git.rebase'
]);

const LARGE_PAYLOAD_BYTES_THRESHOLD = 32_768; // 32 KiB single-event wave
const LARGE_DIFF_LINES_THRESHOLD = 250; // 250+ changed lines wave
const BURST_WINDOW_MS = 4_000;
const BURST_EVENT_COUNT_THRESHOLD = 5;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Computes live Drought hydrology purely from Bridge server resource pressure
 * and stream health degradation.
 *
 * When the system is green (eventLoopLagMs <= 20, writeQueueDepth <= 4,
 * droppedFrames == 0, p95LatencyMs <= 650, zero fractured/degraded streams),
 * returns exact `stress = 0` and `waterPct = 70` (70% water / 30% land).
 */
export function computeLiveDroughtStress({
  transportMetrics = null,
  totals = null,
  visibleStreams = []
} = {}) {
  const lagMs = Number(transportMetrics?.serverEventLoopLagMs || 0);
  const queueDepth = Number(transportMetrics?.serverWriteQueueDepth || 0);
  const droppedFrames = Number(transportMetrics?.serverDroppedFrames || 0);
  const p95LatencyMs = Number(totals?.p95LatencyMs ?? totals?.avgLatencyMs ?? 0);

  const drivers = [];

  const lagStress = lagMs > 20 ? (lagMs - 20) / 140 : 0;
  if (lagStress > 0.02) drivers.push(`lag ${Math.round(lagMs)}ms`);

  const queueStress = queueDepth > 4 ? (queueDepth - 4) / 48 : 0;
  if (queueStress > 0.02) drivers.push(`queue ${Math.round(queueDepth)}`);

  const dropStress = droppedFrames > 0 ? Math.min(0.45, droppedFrames / 20) : 0;
  if (dropStress > 0.02) drivers.push(`${Math.round(droppedFrames)} drop`);

  const latStress = p95LatencyMs > 650 && p95LatencyMs <= 30_000 ? (p95LatencyMs - 650) / 1500 : 0;
  if (latStress > 0.02) drivers.push(`p95 ${Math.round(p95LatencyMs)}ms`);

  let degradedStreams = 0;
  for (const s of visibleStreams) {
    const wm = s?.raw?.windowMetrics || s?.windowMetrics || null;
    const dm = s?.raw?.displayMetrics || s?.displayMetrics || wm || {};
    const chain = dm.chainIntegrity || s?.chainIntegrity || 'verified';
    const windowCrashes = Number(wm ? wm.crashesCount || 0 : dm.crashesCount || 0);
    const hasWindowEvents = wm ? Number(wm.totalEvents || 0) > 0 : true;
    const health = typeof dm.healthScore === 'number' ? dm.healthScore : 100;
    if (
      chain === 'gap_detected' ||
      chain === 'hash_mismatch' ||
      windowCrashes > 0 ||
      (hasWindowEvents && health < 75)
    ) {
      degradedStreams += 1;
    }
  }
  const degradedRatio =
    visibleStreams.length > 0 ? degradedStreams / visibleStreams.length : 0;
  const degradedStress = degradedRatio * 0.42;
  if (degradedStreams > 0) {
    drivers.push(`${degradedStreams} degraded`);
  }

  const stress = clamp(
    lagStress + queueStress + dropStress + latStress + degradedStress,
    0,
    1
  );
  const waterPct = Math.round(HEALTHY_WATER_PCT - stress * MAX_DROUGHT_DROP_PCT);
  const level = stress < 0.15 ? 'GREEN' : stress < 0.5 ? 'STRAIN' : 'DROUGHT';

  return {
    stress,
    waterPct,
    landPct: 100 - waterPct,
    level,
    drivers: drivers.length > 0 ? drivers : ['nominal']
  };
}

/**
 * Evaluates a single newly arrived live event to determine whether it triggers
 * a geophysical Earthquake on its stream's country.
 */
export function classifySeismicEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const type = String(ev.type || '');
  const rule = QUAKE_EVENT_RULES[type];
  if (rule) {
    return {
      eventType: type,
      magnitude: rule.magnitude,
      severity: rule.severity,
      reason: rule.label,
      summary: String(ev.summary || type)
    };
  }
  if (type === 'arbitration.decided') {
    const summary = String(ev.summary || '');
    const verdict = String(ev.telemetry?.verdict || ev.payload?.verdict || '').toLowerCase();
    if (
      verdict === 'block' ||
      verdict === 'reject' ||
      verdict === 'veto' ||
      verdict === 'deny' ||
      /\b(block(?:ed)?|veto(?:ed)?|reject(?:ed)?|denied)\b/i.test(summary)
    ) {
      return {
        eventType: type,
        magnitude: 0.75,
        severity: 'high',
        reason: 'arbitration.blocked',
        summary: summary || 'Arbitration blocked action'
      };
    }
  }
  return null;
}

/**
 * Evaluates a single newly arrived live event + recent stream arrival cadence
 * to determine whether it triggers a geophysical Tsunami surge wave.
 */
export function classifyTsunamiSurge(ev, recentArrivalTimesMs = [], nowMs = Date.now()) {
  if (!ev || typeof ev !== 'object') return null;
  const type = String(ev.type || '');

  // 1. High-velocity ingestion burst on this stream within sliding 4s window
  const cutoff = nowMs - BURST_WINDOW_MS;
  let burstCount = 0;
  for (let i = recentArrivalTimesMs.length - 1; i >= 0; i--) {
    if (recentArrivalTimesMs[i] >= cutoff) burstCount += 1;
    else break;
  }
  if (burstCount >= BURST_EVENT_COUNT_THRESHOLD) {
    return {
      eventType: type || 'burst',
      intensity: clamp(0.65 + (burstCount - BURST_EVENT_COUNT_THRESHOLD) * 0.08, 0.65, 1.0),
      reason: `burst (${burstCount} ev/4s)`,
      summary: `${burstCount} events ingested in 4s`
    };
  }

  // 2. Massive single-event payload wave (>= 32 KiB)
  const totalBytes = Number(ev.totalBytes || ev.payloadBytes || 0);
  if (totalBytes >= LARGE_PAYLOAD_BYTES_THRESHOLD) {
    const kb = Math.round(totalBytes / 1024);
    return {
      eventType: type || 'payload',
      intensity: clamp(0.72 + Math.min(0.28, (kb - 32) / 160), 0.72, 1.0),
      reason: `payload wave (${kb} KB)`,
      summary: String(ev.summary || `${kb} KB payload`)
    };
  }

  // 3. Large code churn wave (>= 250 lines added/removed)
  const addL = Number(ev.telemetry?.linesAdded || 0);
  const delL = Number(ev.telemetry?.linesRemoved || 0);
  if (addL + delL >= LARGE_DIFF_LINES_THRESHOLD) {
    return {
      eventType: type || 'diff',
      intensity: clamp(0.70 + Math.min(0.30, (addL + delL - 250) / 1000), 0.70, 1.0),
      reason: `diff surge (+${addL}/-${delL})`,
      summary: String(ev.summary || `Diff surge +${addL}/-${delL}`)
    };
  }

  // 4. Bulk sync / release / merge wave events
  if (TSUNAMI_WAVE_EVENTS.has(type)) {
    return {
      eventType: type,
      intensity: type === 'release.published' ? 0.92 : 0.78,
      reason: type,
      summary: String(ev.summary || type)
    };
  }

  return null;
}
