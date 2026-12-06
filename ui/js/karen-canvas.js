import {
  CATEGORY_COLORS_DARK,
  CATEGORY_COLORS_LIGHT,
  CATEGORY_SIGNIFICANCE,
  formatDurationMs,
  shortEventLabel
} from './formatters.js';
import {
  computeActivityStatus,
  computeEventLatencyMs,
  getEventTimestampMs
} from './stream-store.js';
import {
  buildTimelineRulerTicks,
  formatReadableTimestamp
} from './time-range.js';

function isTaskActive(status) {
  return status !== 'completed' && status !== 'failed' && status !== 'crashed' && status !== 'cancelled';
}

function taskKindShort(kind) {
  if (kind === 'subagent') return 'SUB';
  if (kind === 'subprocess' || kind === 'command') return 'PROC';
  if (kind === 'workflow') return 'FLOW';
  if (kind === 'chat') return 'CHAT';
  return 'TASK';
}

/**
 * Karen-inspired cinematic optical streaming canvas for distributed Number One streams.
 *
 * - Renders each distributed stream as a luminous horizontal telemetry conduit grouped by Tenant.
 * - Dynamically scales across any Splunk-style History interval (default Last 1 minute up to Beginning of time).
 * - Renders nested optical sub-conduits for Subtasks & Subprocesses directly beneath their parent stream.
 * - Highlights active burst sections and plots Elements of Interest as interactive vector glyphs.
 * - Strictly gates new-event arrival highlight ripples behind `store.highlightEffectsEnabled` (default OFF).
 */
export class KarenStreamCanvas {
  constructor(canvasEl, store, callbacks) {
    this.canvas = canvasEl;
    this.ctx = canvasEl.getContext('2d');
    this.store = store;
    this.callbacks = callbacks || {};

    this.width = 0;
    this.height = 0;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);

    this.rafId = null;
    this.running = false;
    this.phase = 0;
    this.lastTickMs = performance.now();

    // Hit-test geometry rebuilt each render frame
    this.hitPoints = []; // { x, y, yMin, yMax, r, repoId, taskStreamId, event, stream }
    this.hitLanes = []; // { yTop, yBottom, repoId, taskStreamId, labelRight }
    this.pointer = { x: -1, y: -1, inside: false };

    // Per-stream memoized binning & 7-section burst cache (eliminates 60fps full-array scans)
    this._plotCache = new Map();

    this._bindEvents();
    this._setupResize();
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.lastTickMs = performance.now();
    const loop = (nowPerf) => {
      if (!this.running) return;
      const dt = Math.min(0.05, Math.max(0.001, (nowPerf - this.lastTickMs) / 1000));
      this.lastTickMs = nowPerf;
      this.phase += dt;
      this.draw(Date.now());
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  stop() {
    this.running = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this._ro?.disconnect();
  }

  resize() {
    if (!this.canvas || !this.canvas.parentElement) return;
    const rect = this.canvas.parentElement.getBoundingClientRect();
    const w = Math.max(280, Math.floor(rect.width));
    const h = Math.max(180, Math.floor(rect.height));
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.floor(w * this.dpr);
    this.canvas.height = Math.floor(h * this.dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    if (this.running) {
      this.draw(Date.now());
    }
  }

  _setupResize() {
    this.resize();
    if (typeof ResizeObserver === 'function' && this.canvas.parentElement) {
      this._ro = new ResizeObserver(() => this.resize());
      this._ro.observe(this.canvas.parentElement);
    } else {
      window.addEventListener('resize', () => this.resize());
    }
  }

  _bindEvents() {
    const getPos = (e) => {
      const rect = this.canvas.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    };

    this.canvas.addEventListener('mousemove', (e) => {
      const pos = getPos(e);
      this.pointer = { x: pos.x, y: pos.y, inside: true };
      const hit = this._findClosestPoint(pos.x, pos.y, 16);
      const lane = this._findLane(pos.y);
      this.callbacks.onHoverStream?.(hit ? hit.repoId : lane ? lane.repoId : null);
      if (hit) {
        this.canvas.style.cursor = 'crosshair';
        this.callbacks.onHoverPoint?.({ repoId: hit.repoId, event: hit.event });
      } else {
        this.canvas.style.cursor = lane ? 'pointer' : 'default';
        this.callbacks.onHoverPoint?.(null);
      }
    });

    this.canvas.addEventListener('mouseleave', () => {
      this.pointer.inside = false;
      this.canvas.style.cursor = 'default';
      this.callbacks.onHoverPoint?.(null);
      this.callbacks.onHoverStream?.(null);
    });

    this.canvas.addEventListener('click', (e) => {
      const pos = getPos(e);
      const hit = this._findClosestPoint(pos.x, pos.y, 18);
      if (hit) {
        this.callbacks.onLockPoint?.({ repoId: hit.repoId, event: hit.event });
        return;
      }
      const lane = this._findLane(pos.y);
      if (lane && pos.x <= lane.labelRight + 16) {
        if (lane.taskStreamId) {
          this.callbacks.onInspectStream?.(lane.repoId, lane.taskStreamId);
        } else {
          this.callbacks.onFocusStream?.(lane.repoId);
        }
      } else {
        this.callbacks.onLockPoint?.(null);
      }
    });

    this.canvas.addEventListener('dblclick', (e) => {
      const pos = getPos(e);
      const hit = this._findClosestPoint(pos.x, pos.y, 18);
      if (hit) {
        this.callbacks.onInspectStream?.(hit.repoId, hit.taskStreamId || hit.event?.taskStream?.id || '');
        return;
      }
      const lane = this._findLane(pos.y);
      if (lane) {
        this.callbacks.onInspectStream?.(lane.repoId, lane.taskStreamId || '');
      }
    });
  }

  _findClosestPoint(px, py, maxDist) {
    let best = null;
    let bestD2 = maxDist * maxDist;
    for (const pt of this.hitPoints) {
      const dx = pt.x - px;
      const clampedY =
        pt.yMin !== undefined && pt.yMax !== undefined ? Math.max(pt.yMin, Math.min(pt.yMax, py)) : pt.y;
      const dy = clampedY - py;
      const d2 = dx * dx + dy * dy;
      if (d2 <= bestD2) {
        bestD2 = d2;
        best = pt;
      }
    }
    return best;
  }

  _findLane(py) {
    for (const lane of this.hitLanes) {
      if (py >= lane.yTop && py <= lane.yBottom) return lane;
    }
    return null;
  }

  _getThemePalette() {
    const isLight = document.documentElement.dataset.theme === 'light';
    if (isLight) {
      return {
        isLight: true,
        bg: 'rgba(248, 246, 241, 0)',
        gridLine: 'rgba(22, 42, 66, 0.08)',
        gridStrong: 'rgba(22, 42, 66, 0.16)',
        sectorLine: 'rgba(2, 132, 199, 0.35)',
        treeLine: 'rgba(2, 132, 199, 0.38)',
        textPrimary: '#132236',
        textMuted: '#5b6b80',
        cyan: '#0284c7',
        cyanSoft: 'rgba(2, 132, 199, 0.14)',
        amber: '#c26d04',
        emerald: '#059669',
        coral: '#dc2626',
        sizeBar: 'rgba(5, 150, 105, 0.72)',
        sizeCap: '#047857',
        latBar: 'rgba(220, 38, 38, 0.72)',
        latCap: '#b91c1c',
        conduitBase: 'rgba(2, 132, 199, 0.32)',
        conduitHot: 'rgba(5, 150, 105, 0.72)',
        conduitPaused: 'rgba(194, 109, 4, 0.52)',
        subConduit: 'rgba(2, 132, 199, 0.28)',
        subConduitActive: 'rgba(5, 150, 105, 0.65)',
        subConduitError: 'rgba(220, 38, 38, 0.65)',
        sectionGlow: 'rgba(2, 132, 199, 0.075)',
        reticle: '#0284c7',
        calloutBg: 'rgba(252, 250, 246, 0.92)',
        catColors: CATEGORY_COLORS_LIGHT
      };
    }
    return {
      isLight: false,
      bg: 'rgba(8, 12, 18, 0)',
      gridLine: 'rgba(125, 211, 252, 0.07)',
      gridStrong: 'rgba(125, 211, 252, 0.17)',
      sectorLine: 'rgba(56, 189, 248, 0.34)',
      treeLine: 'rgba(56, 189, 248, 0.38)',
      textPrimary: '#e8eef7',
      textMuted: '#78899f',
      cyan: '#38bdf8',
      cyanSoft: 'rgba(56, 189, 248, 0.14)',
      amber: '#f59e0b',
      emerald: '#10b981',
      coral: '#fb7185',
      sizeBar: 'rgba(16, 185, 129, 0.74)',
      sizeCap: '#34d399',
      latBar: 'rgba(244, 63, 94, 0.74)',
      latCap: '#fb7185',
      conduitBase: 'rgba(56, 189, 248, 0.34)',
      conduitHot: 'rgba(56, 189, 248, 0.78)',
      conduitPaused: 'rgba(245, 158, 11, 0.5)',
      subConduit: 'rgba(56, 189, 248, 0.28)',
      subConduitActive: 'rgba(16, 185, 129, 0.68)',
      subConduitError: 'rgba(251, 113, 133, 0.7)',
      sectionGlow: 'rgba(56, 189, 248, 0.07)',
      reticle: '#67e8f9',
      calloutBg: 'rgba(10, 15, 23, 0.9)',
      catColors: CATEGORY_COLORS_DARK
    };
  }

  _getCachedStreamPlot(stream, events, bounds, trackWidth, maxBarH, pal) {
    const endBucket =
      bounds.isAllTime && bounds.isLive
        ? Math.floor(bounds.endMs / 1000)
        : bounds.isLive
          ? Math.floor(bounds.endMs / 500)
          : bounds.endMs;
    const cacheKey = `${stream.dataRevision || 0}:${events.length}:${bounds.startMs}:${endBucket}:${Math.round(trackWidth)}:${Math.round(maxBarH)}:${pal.isLight ? 1 : 0}`;
    const hit = this._plotCache.get(stream.repoId);
    if (hit && hit.key === cacheKey) {
      return hit;
    }

    const startMs = bounds.startMs;
    const endMs = bounds.endMs;
    const spanMs = Math.max(10_000, endMs - startMs);
    const sectionCounts = new Array(7).fill(0);
    const sectionMs = spanMs / 7;
    const points = [];

    // High-density history pixel binning keeps 60fps even across thousands of All-Time events
    const useBinning = events.length > 180 && trackWidth > 60;
    if (useBinning) {
      const binWidthPx = 4;
      const binCount = Math.max(16, Math.floor(trackWidth / binWidthPx));
      const bins = new Map();
      for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        const ts = getEventTimestampMs(ev);
        if (!Number.isFinite(ts) || ts < startMs - 2000 || ts > endMs + 2000) continue;
        if (ts >= startMs && ts <= endMs) {
          const sIdx = Math.min(6, Math.max(0, Math.floor((ts - startMs) / sectionMs)));
          sectionCounts[sIdx]++;
        }
        const u = Math.max(0.012, Math.min(0.992, (ts - startMs) / spanMs));
        const bIdx = Math.min(binCount - 1, Math.max(0, Math.floor(u * binCount)));
        const sig = CATEGORY_SIGNIFICANCE[ev.category] || 1;
        const sizeBytes = ev._sizeBytes ?? (ev.totalBytes || ev.payloadBytes || 0);
        const latencyMs = computeEventLatencyMs(ev);
        const cur = bins.get(bIdx);
        if (!cur) {
          bins.set(bIdx, { u, ev, sig, maxSize: sizeBytes, maxLat: latencyMs, count: 1 });
        } else {
          cur.count += 1;
          if (sizeBytes > cur.maxSize) cur.maxSize = sizeBytes;
          if (latencyMs > cur.maxLat) cur.maxLat = latencyMs;
          if (sig > cur.sig || (sig === cur.sig && (ev.bridgeSeq || 0) > (cur.ev.bridgeSeq || 0))) {
            cur.ev = ev;
            cur.sig = sig;
            cur.u = u;
          }
        }
      }
      for (const b of bins.values()) {
        const color = pal.catColors[b.ev.category] || pal.cyan;
        const sizeH = b.maxSize > 0 ? Math.max(3, Math.min(1, Math.sqrt(b.maxSize / 320)) * maxBarH) : 0;
        const latH = b.maxLat > 0 ? Math.max(3, Math.min(1, Math.sqrt(b.maxLat / 400)) * maxBarH) : 0;
        const baseR = b.sig >= 4 ? 4.8 : b.sig >= 3 ? 3.8 : 2.9;
        points.push({
          u: b.u,
          ev: b.ev,
          sig: b.sig,
          color,
          r: b.count > 3 ? Math.min(5.5, baseR + 0.8) : baseR,
          sizeH,
          latH
        });
      }
    } else {
      for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        const ts = getEventTimestampMs(ev);
        if (!Number.isFinite(ts) || ts < startMs - 2000 || ts > endMs + 2000) continue;
        if (ts >= startMs && ts <= endMs) {
          const sIdx = Math.min(6, Math.max(0, Math.floor((ts - startMs) / sectionMs)));
          sectionCounts[sIdx]++;
        }
        const u = Math.max(0.015, Math.min(0.992, (ts - startMs) / spanMs));
        const sig = CATEGORY_SIGNIFICANCE[ev.category] || 1;
        const color = pal.catColors[ev.category] || pal.cyan;
        const sizeBytes = ev._sizeBytes ?? (ev.totalBytes || ev.payloadBytes || 0);
        const latencyMs = computeEventLatencyMs(ev);
        const sizeH = sizeBytes > 0 ? Math.max(3.5, Math.min(1, Math.sqrt(sizeBytes / 320)) * maxBarH) : 0;
        const latH = latencyMs > 0 ? Math.max(3.5, Math.min(1, Math.sqrt(latencyMs / 400)) * maxBarH) : 0;
        points.push({ u, ev, sig, color, r: sig >= 4 ? 5.2 : sig >= 3 ? 4 : 3, sizeH, latH });
      }
    }

    const entry = { key: cacheKey, sectionCounts, points };
    this._plotCache.set(stream.repoId, entry);
    return entry;
  }

  _buildPlottedPoints(events, bounds, trackLeft, trackWidth, waveYFn, maxBarH, pal) {
    const startMs = bounds.startMs;
    const endMs = bounds.endMs;
    const spanMs = Math.max(10_000, endMs - startMs);
    const plotted = [];

    // High-density history pixel binning keeps 60fps even across thousands of All-Time events
    const useBinning = events.length > 180 && trackWidth > 60;
    if (useBinning) {
      const binWidthPx = 4;
      const binCount = Math.max(16, Math.floor(trackWidth / binWidthPx));
      const bins = new Map();
      for (const ev of events) {
        const ts = getEventTimestampMs(ev);
        if (!Number.isFinite(ts) || ts < startMs - 2000 || ts > endMs + 2000) continue;
        const u = Math.max(0.012, Math.min(0.992, (ts - startMs) / spanMs));
        const bIdx = Math.min(binCount - 1, Math.max(0, Math.floor(u * binCount)));
        const sig = CATEGORY_SIGNIFICANCE[ev.category] || 1;
        const sizeBytes = ev.totalBytes || ev.payloadBytes || 0;
        const latencyMs = computeEventLatencyMs(ev);
        const cur = bins.get(bIdx);
        if (!cur) {
          bins.set(bIdx, { u, ev, sig, maxSize: sizeBytes, maxLat: latencyMs, count: 1 });
        } else {
          cur.count += 1;
          if (sizeBytes > cur.maxSize) cur.maxSize = sizeBytes;
          if (latencyMs > cur.maxLat) cur.maxLat = latencyMs;
          if (sig > cur.sig || (sig === cur.sig && (ev.bridgeSeq || 0) > (cur.ev.bridgeSeq || 0))) {
            cur.ev = ev;
            cur.sig = sig;
            cur.u = u;
          }
        }
      }
      for (const b of bins.values()) {
        const x = trackLeft + b.u * trackWidth;
        const y = waveYFn(x);
        const color = pal.catColors[b.ev.category] || pal.cyan;
        const sizeH = b.maxSize > 0 ? Math.max(3, Math.min(1, Math.sqrt(b.maxSize / 320)) * maxBarH) : 0;
        const latH = b.maxLat > 0 ? Math.max(3, Math.min(1, Math.sqrt(b.maxLat / 400)) * maxBarH) : 0;
        const baseR = b.sig >= 4 ? 4.8 : b.sig >= 3 ? 3.8 : 2.9;
        plotted.push({
          x,
          y,
          ev: b.ev,
          sig: b.sig,
          color,
          r: b.count > 3 ? Math.min(5.5, baseR + 0.8) : baseR,
          sizeH,
          latH
        });
      }
      return plotted;
    }

    for (const ev of events) {
      const ts = getEventTimestampMs(ev);
      if (!Number.isFinite(ts) || ts < startMs - 2000 || ts > endMs + 2000) continue;
      const u = Math.max(0.015, Math.min(0.992, (ts - startMs) / spanMs));
      const x = trackLeft + u * trackWidth;
      const y = waveYFn(x);
      const sig = CATEGORY_SIGNIFICANCE[ev.category] || 1;
      const color = pal.catColors[ev.category] || pal.cyan;
      const sizeBytes = ev.totalBytes || ev.payloadBytes || 0;
      const latencyMs = computeEventLatencyMs(ev);
      const sizeH = sizeBytes > 0 ? Math.max(3.5, Math.min(1, Math.sqrt(sizeBytes / 320)) * maxBarH) : 0;
      const latH = latencyMs > 0 ? Math.max(3.5, Math.min(1, Math.sqrt(latencyMs / 400)) * maxBarH) : 0;
      plotted.push({ x, y, ev, sig, color, r: sig >= 4 ? 5.2 : sig >= 3 ? 4 : 3, sizeH, latH });
    }
    return plotted;
  }

  _buildLayoutRows(ordered, plotHeight, focusedRepoId) {
    // Decide how many nested subtask/subprocess sub-conduits fit cleanly beneath each stream
    const canShowSubLanes = plotHeight >= ordered.length * 42 + 24;
    const rows = [];
    for (let sIdx = 0; sIdx < ordered.length; sIdx++) {
      const stream = ordered[sIdx];
      rows.push({ kind: 'stream', stream, sIdx, weight: 1.0 });

      if (!canShowSubLanes) continue;
      const tasks = stream.windowTasks?.flat || [];
      if (tasks.length === 0) continue;

      const maxSubs =
        focusedRepoId === stream.repoId
          ? 5
          : ordered.length <= 4
            ? 3
            : ordered.length <= 8
              ? 2
              : 1;
      const shown = tasks.slice(0, maxSubs);
      shown.forEach((task, tIdx) => {
        rows.push({
          kind: 'subtask',
          stream,
          sIdx,
          task,
          isLastSub: tIdx === shown.length - 1,
          hiddenMore: tIdx === shown.length - 1 ? Math.max(0, tasks.length - shown.length) : 0,
          weight: 0.48
        });
      });
    }

    const totalWeight = rows.reduce((sum, r) => sum + r.weight, 0) || 1;
    let cursorY = 0;
    for (const r of rows) {
      const rowH = (r.weight / totalWeight) * plotHeight;
      r.relTop = cursorY;
      r.height = rowH;
      r.relCenter = cursorY + rowH * 0.5;
      cursorY += rowH;
    }
    return rows;
  }

  draw(nowMs) {
    const ctx = this.ctx;
    if (!ctx || this.width === 0 || this.height === 0) return;

    const pal = this._getThemePalette();
    const w = this.width;
    const h = this.height;

    ctx.save();
    ctx.scale(this.dpr, this.dpr);
    ctx.clearRect(0, 0, w, h);

    const view =
      typeof this.store.getCachedView === 'function'
        ? this.store.getCachedView(nowMs)
        : this.store.computeView(nowMs);
    const bounds = view.timeWindow || this.store.getTimeWindowBounds(nowMs);
    const spanMs = Math.max(10_000, bounds.endMs - bounds.startMs);
    const streams = view.visibleStreams;
    const isHydrating = Boolean(this.store.historyStatus?.loading);
    const nowPerf = typeof performance !== 'undefined' ? performance.now() : nowMs;
    const revealProg =
      typeof this.store.getRevealProgress === 'function' ? this.store.getRevealProgress(nowPerf) : 1;
    const isRevealing = Boolean(this.store.revealState?.active && revealProg < 1);
    const revealFeather = 0.15;

    // Layout geometry
    const compact = w < 640;
    const padTop = 32;
    const padBottom = 26;
    const labelGutter = compact ? 124 : 212;
    const rightMargin = compact ? 16 : 36;
    const trackLeft = labelGutter;
    const trackRight = Math.max(trackLeft + 100, w - rightMargin);
    const trackWidth = trackRight - trackLeft;
    const plotHeight = Math.max(80, h - padTop - padBottom);

    this.hitPoints = [];
    this.hitLanes = [];

    // 1. Dynamic Splunk-synchronized optical timeline ruler
    this._drawTimelineRuler(ctx, pal, trackLeft, trackRight, padTop, h - padBottom, nowMs, bounds);

    // Subtle living optical radar sweep across the timeline corridor (live mode or hydrating scan)
    if (isHydrating) {
      const scanU = (this.phase * 0.58) % 1;
      const scanX = trackLeft + scanU * trackWidth;
      const scanGrad = ctx.createLinearGradient(scanX - 88, 0, scanX + 20, 0);
      scanGrad.addColorStop(0, 'rgba(56, 189, 248, 0)');
      scanGrad.addColorStop(0.75, pal.isLight ? 'rgba(2, 132, 199, 0.08)' : 'rgba(56, 189, 248, 0.11)');
      scanGrad.addColorStop(1, 'rgba(56, 189, 248, 0)');
      ctx.fillStyle = scanGrad;
      ctx.fillRect(
        Math.max(trackLeft, scanX - 88),
        padTop,
        Math.min(108, trackRight - Math.max(trackLeft, scanX - 88)),
        plotHeight
      );
    } else if (bounds.isLive) {
      const sweepU = (this.phase * 0.085) % 1;
      const sweepX = trackLeft + sweepU * trackWidth;
      const sweepGrad = ctx.createLinearGradient(sweepX - 52, 0, sweepX + 6, 0);
      sweepGrad.addColorStop(0, 'rgba(56, 189, 248, 0)');
      sweepGrad.addColorStop(0.85, pal.isLight ? 'rgba(2, 132, 199, 0.032)' : 'rgba(56, 189, 248, 0.042)');
      sweepGrad.addColorStop(1, 'rgba(56, 189, 248, 0)');
      ctx.fillStyle = sweepGrad;
      ctx.fillRect(
        Math.max(trackLeft, sweepX - 52),
        padTop,
        Math.min(58, trackRight - Math.max(trackLeft, sweepX - 52)),
        plotHeight
      );
    }

    if (streams.length === 0) {
      ctx.fillStyle = pal.textMuted;
      ctx.font = '500 12px "JetBrains Mono", ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(
        this.store.hydrated ? 'NO AUTHORIZED STREAMS IN CURRENT FILTER' : 'INITIALIZING OPTICAL SSE TELEMETRY…',
        trackLeft + trackWidth / 2,
        padTop + plotHeight / 2
      );
      ctx.restore();
      return;
    }

    // Stable tenant-grouped ordering
    const ordered = [...streams].sort(
      (a, b) => a.tenantName.localeCompare(b.tenantName) || a.name.localeCompare(b.name)
    );

    const focusedRepoId = this.store.focusedRepoId;
    const layoutRows = this._buildLayoutRows(ordered, plotHeight, focusedRepoId);

    // Draw Tenant sector brackets along left edge spanning all streams + their sub-lanes
    let rStart = 0;
    while (rStart < layoutRows.length) {
      const tenantId = layoutRows[rStart].stream.tenantId;
      const tenantName = layoutRows[rStart].stream.tenantName || 'SECTOR';
      let rEnd = rStart;
      while (rEnd + 1 < layoutRows.length && layoutRows[rEnd + 1].stream.tenantId === tenantId) {
        rEnd++;
      }
      const y1 = padTop + layoutRows[rStart].relTop + 6;
      const y2 = padTop + layoutRows[rEnd].relTop + layoutRows[rEnd].height - 6;
      const bx = compact ? 10 : 18;
      ctx.strokeStyle = pal.sectorLine;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(bx + 4, y1);
      ctx.lineTo(bx, y1);
      ctx.lineTo(bx, y2);
      ctx.lineTo(bx + 4, y2);
      ctx.stroke();

      if (!compact && y2 - y1 >= 64) {
        const shortSector = tenantName.split(/\s+/)[0].toUpperCase().slice(0, 10);
        ctx.save();
        ctx.translate(9, (y1 + y2) / 2);
        ctx.rotate(-Math.PI / 2);
        ctx.fillStyle = pal.sectorLine;
        ctx.font = '600 8.5px "JetBrains Mono", ui-monospace, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(shortSector, 0, 0);
        ctx.restore();
      }

      if (rEnd + 1 < layoutRows.length) {
        const divY = padTop + layoutRows[rEnd].relTop + layoutRows[rEnd].height;
        ctx.strokeStyle = pal.gridLine;
        ctx.setLineDash([2, 5]);
        ctx.beginPath();
        ctx.moveTo(bx + 6, divY);
        ctx.lineTo(trackRight, divY);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      rStart = rEnd + 1;
    }

    // Disambiguate streams that share an identical display name within the same Tenant
    const nameCountsByTenant = new Map();
    const nameGroupCountsByTenant = new Map();
    for (const s of ordered) {
      const tKey = `${s.tenantId}::${s.name}`;
      nameCountsByTenant.set(tKey, (nameCountsByTenant.get(tKey) || 0) + 1);
      const tgKey = `${s.tenantId}::${s.groupId}::${s.name}`;
      nameGroupCountsByTenant.set(tgKey, (nameGroupCountsByTenant.get(tgKey) || 0) + 1);
    }

    const activeHover = this.store.hoveredPoint;
    const activeLock = this.store.lockedPoint;
    const placedLabels = [];
    const labelX = compact ? 16 : 26;

    // 2. Render each primary stream conduit + nested subtask/subprocess sub-conduits
    for (const row of layoutRows) {
      const stream = row.stream;
      const laneTop = padTop + row.relTop;
      const laneBottom = laneTop + row.height;
      const centerY = padTop + row.relCenter;
      const laneStep = row.height;
      const isFocused = !focusedRepoId || focusedRepoId === stream.repoId;
      const dimAlpha = isFocused ? 1 : 0.34;
      const isLaneHovered = this.store.hoveredRepoId === stream.repoId;

      if (row.kind === 'subtask') {
        this._drawSubtaskLane(ctx, pal, {
          row,
          stream,
          bounds,
          spanMs,
          laneTop,
          laneBottom,
          centerY,
          laneStep,
          labelX,
          trackLeft,
          trackRight,
          trackWidth,
          dimAlpha,
          compact,
          activeHover,
          activeLock
        });
        continue;
      }

      // Primary stream conduit
      const m = stream.windowMetrics || stream.displayMetrics;
      const liveStatus = computeActivityStatus(stream.displayMetrics?.lastActivityAt, nowMs);

      this.hitLanes.push({
        yTop: laneTop,
        yBottom: laneBottom,
        repoId: stream.repoId,
        taskStreamId: '',
        labelRight: trackLeft - 8
      });

      ctx.save();
      ctx.globalAlpha = dimAlpha;

      // Active burst section highlights along the active time window (7 equal sections — memoized)
      const events = stream.windowEvents || [];
      const maxBarH = Math.min(22, Math.max(8, laneStep * 0.34));
      const cachedPlot = this._getCachedStreamPlot(stream, events, bounds, trackWidth, maxBarH, pal);
      const sectionCounts = cachedPlot.sectionCounts;
      const secWidth = trackWidth / 7;
      for (let s = 0; s < 7; s++) {
        if (sectionCounts[s] >= 2) {
          const secU = (s + 0.5) / 7;
          const secReveal = isRevealing
            ? Math.max(0, Math.min(1, (revealProg - secU + revealFeather) / revealFeather))
            : isHydrating
              ? 0.35
              : 1;
          if (secReveal <= 0.01) continue;
          const sx = trackLeft + s * secWidth + 1;
          const sw = secWidth - 2;
          const sh = Math.min(36, laneStep * 0.62);
          const sy = centerY - sh / 2;
          const intensity = Math.min(1, sectionCounts[s] / 6);
          ctx.fillStyle = pal.sectionGlow;
          ctx.globalAlpha = dimAlpha * secReveal * (0.45 + intensity * 0.85);
          ctx.fillRect(sx, sy, sw, sh);

          ctx.strokeStyle = pal.sectorLine;
          ctx.globalAlpha = dimAlpha * secReveal * (0.38 + intensity * 0.45);
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(sx, sy + 5);
          ctx.lineTo(sx, sy);
          ctx.lineTo(sx + 6, sy);
          ctx.moveTo(sx + sw - 6, sy + sh);
          ctx.lineTo(sx + sw, sy + sh);
          ctx.lineTo(sx + sw, sy + sh - 5);
          ctx.stroke();

          if (laneStep >= 44 && sectionCounts[s] >= 3) {
            ctx.fillStyle = pal.textMuted;
            ctx.globalAlpha = dimAlpha * secReveal * 0.72;
            ctx.font = '500 8.5px "JetBrains Mono", ui-monospace, monospace';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'top';
            ctx.fillText(`×${sectionCounts[s]}`, sx + 4, sy + 2);
          }
        }
      }
      ctx.globalAlpha = dimAlpha;

      // Flowing harmonic telemetry conduit line (calm precision rail when viewing fixed historical range)
      const calm = stream.paused || !bounds.isLive;
      const amp = calm
        ? 0.6
        : Math.min(laneStep * 0.15, 1.3 + Math.min(18, m.eventsPerMinute || 0) * 0.25);
      const speed = calm ? 0 : 1.5 + Math.min(10, (m.eventsPerMinute || 0) * 0.15);
      const waveY = (x) => {
        if (calm) return centerY;
        const u = (x - trackLeft) / trackWidth;
        const t = this.phase * speed;
        const primary = Math.sin(u * Math.PI * 6 - t + row.sIdx * 1.1) * amp;
        const secondary = Math.cos(u * Math.PI * 13 - t * 1.4 + row.sIdx * 2.3) * (amp * 0.35);
        const env = Math.sin(Math.min(1, Math.max(0, u)) * Math.PI);
        return centerY + (primary + secondary) * (0.35 + 0.65 * env);
      };

      if (isLaneHovered) {
        ctx.fillStyle = pal.cyanSoft;
        ctx.globalAlpha = dimAlpha * 0.28;
        ctx.fillRect(labelX - 6, laneTop + 1, trackRight - labelX + 10, laneStep - 2);
        ctx.globalAlpha = dimAlpha;
      }

      ctx.strokeStyle = stream.paused
        ? pal.conduitPaused
        : isLaneHovered
          ? pal.cyan
          : liveStatus === 'hot' && bounds.isLive
            ? pal.conduitHot
            : pal.conduitBase;
      ctx.lineWidth = focusedRepoId === stream.repoId || isLaneHovered ? 1.85 : 1.15;
      if (stream.paused) ctx.setLineDash([4, 4]);
      ctx.beginPath();
      const segs = calm ? 2 : 72;
      for (let i = 0; i <= segs; i++) {
        const x = trackLeft + (i / segs) * trackWidth;
        const y = waveY(x);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.setLineDash([]);

      // Origin anchor circle
      const beaconColor = stream.paused
        ? pal.amber
        : liveStatus === 'hot'
          ? pal.emerald
          : liveStatus === 'active'
            ? pal.cyan
            : pal.textMuted;
      ctx.fillStyle = beaconColor;
      ctx.beginPath();
      ctx.arc(trackLeft, centerY, isLaneHovered ? 3.5 : 2.8, 0, Math.PI * 2);
      ctx.fill();

      // Stream name + sub-line (velocity, events, and subtask count if present)
      const nameMaxLen = compact ? 13 : 22;
      const dupCount = nameCountsByTenant.get(`${stream.tenantId}::${stream.name}`) || 1;
      const sameGroupDup = (nameGroupCountsByTenant.get(`${stream.tenantId}::${stream.groupId}::${stream.name}`) || 1) > 1;
      const rawLabel =
        dupCount > 1
          ? sameGroupDup
            ? `${stream.name} (${stream.slug || stream.repoId.slice(0, 8)})`
            : `${stream.name} [${stream.groupName || stream.groupSlug || stream.groupId.slice(0, 6)}]`
          : stream.name;
      const dispName =
        rawLabel.length > nameMaxLen ? `${rawLabel.slice(0, nameMaxLen - 1)}…` : rawLabel;
      ctx.fillStyle = focusedRepoId === stream.repoId || isLaneHovered ? pal.cyan : pal.textPrimary;
      ctx.font = `${focusedRepoId === stream.repoId ? '600' : '500'} ${compact ? 11 : 12}px "JetBrains Mono", ui-monospace, monospace`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(dispName, labelX, centerY - (laneStep > 38 ? 6 : 0));

      if (laneStep > 38) {
        const taskCount = stream.windowTasks?.totalCount || 0;
        const activeTasks = stream.windowTasks?.activeCount || 0;
        const taskTag = taskCount > 0 ? ` · ${activeTasks > 0 ? `${activeTasks}▶/` : ''}${taskCount} sub` : '';
        ctx.fillStyle = stream.paused ? pal.amber : pal.textMuted;
        ctx.font = '400 10px "JetBrains Mono", ui-monospace, monospace';
        const subLine = stream.paused
          ? `HOLD +${stream.pausedBuffer.length}`
          : `${m.totalEvents} ev · ${m.eventsPerMinute}/m${taskTag}`;
        ctx.fillText(subLine, labelX, centerY + 8);
      }

      // 3. Plot Elements of Interest with bi-directional telemetry bars (memoized + smooth reveal curtain)
      const plotted = cachedPlot.points;

      let bestCallout = null;
      for (let pi = 0; pi < plotted.length; pi++) {
        const pt = plotted[pi];
        const localReveal = isRevealing
          ? Math.max(0, Math.min(1, (revealProg - pt.u + revealFeather) / revealFeather))
          : isHydrating
            ? 0.35
            : 1;
        if (localReveal <= 0.01) continue;

        const easedReveal = 1 - Math.pow(1 - localReveal, 3);
        const px = trackLeft + pt.u * trackWidth;
        const py = waveY(px);
        const drawSizeH = pt.sizeH * easedReveal;
        const drawLatH = pt.latH * easedReveal;
        const drawR = pt.r * (0.65 + 0.35 * easedReveal);

        const isLocked =
          activeLock &&
          activeLock.repoId === stream.repoId &&
          activeLock.event?.bridgeSeq === pt.ev.bridgeSeq;
        const isHovered =
          activeHover &&
          activeHover.repoId === stream.repoId &&
          activeHover.event?.bridgeSeq === pt.ev.bridgeSeq;

        const barW = isHovered || isLocked ? 3.8 : 2.6;
        const gapFromGlyph = drawR * 0.72;

        ctx.globalAlpha = dimAlpha * localReveal;
        if (drawSizeH > 0.5) {
          const topY = py - gapFromGlyph - drawSizeH;
          ctx.fillStyle = pal.sizeBar;
          ctx.fillRect(px - barW / 2, topY, barW, drawSizeH);
          ctx.fillStyle = pal.sizeCap;
          ctx.fillRect(px - barW / 2, topY, barW, 1.8);
        }
        if (drawLatH > 0.5) {
          const baseY = py + gapFromGlyph;
          ctx.fillStyle = pal.latBar;
          ctx.fillRect(px - barW / 2, baseY, barW, drawLatH);
          ctx.fillStyle = pal.latCap;
          ctx.fillRect(px - barW / 2, baseY + drawLatH - 1.8, barW, 1.8);
        }

        this._drawEventGlyph(ctx, px, py, pt.ev.category, pt.color, drawR, isHovered || isLocked);
        this.hitPoints.push({
          x: px,
          y: py,
          yMin: py - gapFromGlyph - drawSizeH - 4,
          yMax: py + gapFromGlyph + drawLatH + 4,
          r: drawR + 5,
          repoId: stream.repoId,
          taskStreamId: pt.ev.taskStream?.id || '',
          event: pt.ev,
          stream
        });

        if (isHovered || isLocked) {
          this._drawTargetReticle(ctx, px, py, drawR + 7, isLocked ? pal.amber : pal.reticle);
        }
        if ((pt.sig >= 4 || pt.ev.taskStream) && (!bestCallout || px > bestCallout.x)) {
          bestCallout = { x: px, y: py, sizeH: drawSizeH, ev: pt.ev, color: pt.color };
        }
      }
      ctx.globalAlpha = dimAlpha;

      if (bestCallout && laneStep >= 38 && !compact) {
        this._drawCalloutLeader(
          ctx,
          pal,
          bestCallout.x,
          bestCallout.y - Math.max(0, bestCallout.sizeH * 0.65),
          `${shortEventLabel(bestCallout.ev)} #${bestCallout.ev.sourceSeq}`,
          bestCallout.color,
          placedLabels,
          trackLeft + 16,
          trackRight - 10,
          padTop + 6
        );
      }

      // Live / Historical / Paused edge marker
      if (stream.paused) {
        ctx.strokeStyle = pal.amber;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(trackRight - 5, centerY - 8);
        ctx.lineTo(trackRight - 5, centerY + 8);
        ctx.moveTo(trackRight + 1, centerY - 8);
        ctx.lineTo(trackRight + 1, centerY + 8);
        ctx.stroke();
      } else {
        ctx.fillStyle = !bounds.isLive ? pal.amber : liveStatus === 'hot' ? pal.emerald : pal.cyan;
        ctx.beginPath();
        ctx.arc(trackRight, centerY, 2.2, 0, Math.PI * 2);
        ctx.fill();
      }

      // 4. Optional New Event Highlight Effect (STRICTLY OFF BY DEFAULT!)
      if (bounds.isLive && this.store.highlightEffectsEnabled && this.store.arrivalRipples.length > 0) {
        for (const rip of this.store.arrivalRipples) {
          if (rip.repoId !== stream.repoId) continue;
          const elapsed = nowMs - rip.createdAtMs;
          if (elapsed < 0 || elapsed > 1250) continue;
          const prog = elapsed / 1250;
          const col = pal.catColors[rip.category] || pal.cyan;
          const radius = 5 + prog * 28;
          ctx.save();
          ctx.strokeStyle = col;
          ctx.globalAlpha = (1 - prog) * 0.85;
          ctx.lineWidth = 1.6 * (1 - prog * 0.5);
          ctx.beginPath();
          ctx.arc(trackRight - prog * 18, centerY, radius, 0, Math.PI * 2);
          ctx.stroke();

          ctx.globalAlpha = (1 - prog) * 0.45;
          ctx.lineWidth = 2.2;
          ctx.beginPath();
          ctx.moveTo(trackRight - 10 - prog * 95, centerY);
          ctx.lineTo(trackRight, centerY);
          ctx.stroke();
          ctx.restore();
        }
      }

      ctx.restore();
    }

    // 4b. Luminous left-to-right reveal curtain leading edge when data smoothly reveals
    if (isRevealing && revealProg < 0.995) {
      const edgeX = trackLeft + revealProg * trackWidth;
      ctx.save();
      const revealGrad = ctx.createLinearGradient(edgeX - 48, 0, edgeX + 10, 0);
      revealGrad.addColorStop(0, 'rgba(56, 189, 248, 0)');
      revealGrad.addColorStop(0.82, pal.isLight ? 'rgba(2, 132, 199, 0.14)' : 'rgba(56, 189, 248, 0.2)');
      revealGrad.addColorStop(1, 'rgba(56, 189, 248, 0)');
      ctx.fillStyle = revealGrad;
      ctx.fillRect(Math.max(trackLeft, edgeX - 48), padTop, 58, plotHeight);

      ctx.strokeStyle = pal.cyan;
      ctx.globalAlpha = 0.62 * (1 - revealProg * 0.45);
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(edgeX, padTop);
      ctx.lineTo(edgeX, h - padBottom);
      ctx.stroke();
      ctx.restore();
    }

    // Subtle hint if current short window (e.g. default 1m) is quiet while older journal history exists
    if (
      view.totals.totalEvents === 0 &&
      (this.store.journalBounds?.totalStreamEvents || 0) > 0 &&
      !bounds.isAllTime &&
      !this.store.historyStatus?.loading
    ) {
      ctx.save();
      ctx.fillStyle = pal.calloutBg;
      const hint = `QUIET IN ${bounds.label.toUpperCase()} · ${this.store.journalBounds.totalStreamEvents.toLocaleString()} HISTORICAL EVENTS — EXPAND TIME RANGE ▾`;
      ctx.font = '500 10.5px "JetBrains Mono", ui-monospace, monospace';
      const tw = ctx.measureText(hint).width + 20;
      const hx = trackLeft + trackWidth / 2 - tw / 2;
      const hy = padTop + 10;
      ctx.strokeStyle = pal.sectorLine;
      ctx.lineWidth = 1;
      ctx.fillRect(hx, hy, tw, 22);
      ctx.strokeRect(hx, hy, tw, 22);
      ctx.fillStyle = pal.cyan;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(hint, trackLeft + trackWidth / 2, hy + 11);
      ctx.restore();
    }

    if (this.store.arrivalRipples.length > 0) {
      this.store.arrivalRipples = this.store.arrivalRipples.filter((r) => nowMs - r.createdAtMs <= 1300);
    }

    // 5. Vertical pointer hairline + live wall-clock timestamp tag on ruler
    if (this.pointer.inside && this.pointer.x >= trackLeft && this.pointer.x <= trackRight) {
      ctx.strokeStyle = pal.gridStrong;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      ctx.moveTo(this.pointer.x, padTop);
      ctx.lineTo(this.pointer.x, h - padBottom);
      ctx.stroke();
      ctx.setLineDash([]);

      const u = (this.pointer.x - trackLeft) / trackWidth;
      const hoverMs = bounds.startMs + u * spanMs;
      const stamp = formatReadableTimestamp(hoverMs, spanMs > 12 * 3_600_000 || !bounds.isLive);
      ctx.font = '600 9.5px "JetBrains Mono", ui-monospace, monospace';
      const sw = ctx.measureText(stamp).width + 10;
      const sx = Math.max(trackLeft, Math.min(trackRight - sw, this.pointer.x - sw / 2));
      const sy = h - padBottom + 3;
      ctx.fillStyle = pal.calloutBg;
      ctx.fillRect(sx, sy, sw, 16);
      ctx.strokeStyle = pal.sectorLine;
      ctx.lineWidth = 0.9;
      ctx.strokeRect(sx, sy, sw, 16);
      ctx.fillStyle = pal.cyan;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(stamp, sx + sw / 2, sy + 8);
    }

    ctx.restore();
  }

  _drawSubtaskLane(ctx, pal, opt) {
    const {
      row,
      stream,
      bounds,
      spanMs,
      laneTop,
      laneBottom,
      centerY,
      laneStep,
      labelX,
      trackLeft,
      trackRight,
      trackWidth,
      dimAlpha,
      compact,
      activeHover,
      activeLock
    } = opt;
    const task = row.task;
    const active = isTaskActive(task.status);
    const failed = task.status === 'failed' || task.status === 'crashed';

    this.hitLanes.push({
      yTop: laneTop,
      yBottom: laneBottom,
      repoId: stream.repoId,
      taskStreamId: task.id,
      labelRight: trackLeft - 8
    });

    ctx.save();
    ctx.globalAlpha = dimAlpha * 0.92;

    // Indented optical tree-connector bracket descending from parent stream
    const indentPx = Math.min(3, task.depth || 0) * (compact ? 6 : 10);
    const treeX = labelX + 5 + indentPx;
    ctx.strokeStyle = pal.treeLine;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(treeX, laneTop);
    ctx.lineTo(treeX, row.isLastSub ? centerY : laneBottom);
    ctx.moveTo(treeX, centerY);
    ctx.lineTo(treeX + 7, centerY);
    ctx.stroke();

    // Status beacon dot
    const dotX = treeX + 11;
    const dotCol = failed ? pal.coral : active ? pal.emerald : pal.cyan;
    ctx.fillStyle = dotCol;
    ctx.beginPath();
    ctx.arc(dotX, centerY, active ? 2.6 : 2.1, 0, Math.PI * 2);
    ctx.fill();
    if (active && bounds.isLive) {
      const pulseR = 3.2 + ((Math.sin(this.phase * 4 + row.sIdx) + 1) * 0.5) * 2.4;
      ctx.strokeStyle = pal.emerald;
      ctx.globalAlpha = dimAlpha * 0.45;
      ctx.beginPath();
      ctx.arc(dotX, centerY, pulseR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = dimAlpha * 0.92;
    }

    // Concise label: [SUB|PROC] title · %/dur
    const tag = taskKindShort(task.kind);
    const suffix =
      active && typeof task.progressPct === 'number'
        ? ` ${Math.round(task.progressPct)}%`
        : task.durationMs
          ? ` ${formatDurationMs(task.durationMs)}`
          : '';
    const moreTag = row.hiddenMore > 0 ? ` +${row.hiddenMore}` : '';
    const textStart = dotX + 6;
    const availPx = Math.max(40, trackLeft - textStart - 8);
    const rawTitle = task.title || task.command || task.agentName || task.id;
    const maxChars = Math.max(8, Math.floor(availPx / 6.1) - tag.length - suffix.length - moreTag.length - 1);
    const clipped =
      rawTitle.length > maxChars ? `${rawTitle.slice(0, Math.max(3, maxChars - 1))}…` : rawTitle;

    ctx.font = '500 9.5px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = failed ? pal.coral : active ? pal.emerald : pal.cyan;
    ctx.fillText(tag, textStart, centerY);
    const tagW = ctx.measureText(`${tag} `).width;
    ctx.fillStyle = pal.textMuted;
    ctx.fillText(`${clipped}${suffix}${moreTag}`, textStart + tagW, centerY);

    // Fine optical sub-conduit rail spanning task's active lifespan inside window
    const taskStartRaw = Date.parse(task.startedAt || '');
    const taskEndRaw = active ? bounds.endMs : Date.parse(task.endedAt || task.updatedAt || '');
    const u1 = Number.isFinite(taskStartRaw)
      ? Math.max(0, Math.min(0.99, (taskStartRaw - bounds.startMs) / spanMs))
      : 0;
    const u2 = Number.isFinite(taskEndRaw)
      ? Math.max(u1 + 0.015, Math.min(1, (taskEndRaw - bounds.startMs) / spanMs))
      : 1;
    const railX1 = trackLeft + u1 * trackWidth;
    const railX2 = trackLeft + u2 * trackWidth;

    // Faint baseline track
    ctx.strokeStyle = pal.gridLine;
    ctx.lineWidth = 0.8;
    ctx.setLineDash([2, 4]);
    ctx.beginPath();
    ctx.moveTo(trackLeft, centerY);
    ctx.lineTo(trackRight, centerY);
    ctx.stroke();
    ctx.setLineDash([]);

    // Active lifespan span bar
    ctx.strokeStyle = failed ? pal.subConduitError : active ? pal.subConduitActive : pal.subConduit;
    ctx.lineWidth = active ? 1.5 : 1.1;
    ctx.beginPath();
    ctx.moveTo(railX1, centerY);
    ctx.lineTo(railX2, centerY);
    ctx.stroke();

    // Plot this task's events along the sub-conduit
    const taskEvents = (stream.windowEvents || []).filter((ev) => ev.taskStream?.id === task.id);
    const maxBarH = Math.min(11, Math.max(5, laneStep * 0.36));
    const plotted = this._buildPlottedPoints(
      taskEvents,
      bounds,
      trackLeft,
      trackWidth,
      () => centerY,
      maxBarH,
      pal
    );

    for (const pt of plotted) {
      const isLocked =
        activeLock &&
        activeLock.repoId === stream.repoId &&
        activeLock.event?.bridgeSeq === pt.ev.bridgeSeq;
      const isHovered =
        activeHover &&
        activeHover.repoId === stream.repoId &&
        activeHover.event?.bridgeSeq === pt.ev.bridgeSeq;
      const r = Math.min(3.6, pt.r);
      const barW = isHovered || isLocked ? 3 : 2;
      if (pt.sizeH > 0) {
        ctx.fillStyle = pal.sizeBar;
        ctx.fillRect(pt.x - barW / 2, pt.y - r - pt.sizeH, barW, pt.sizeH);
      }
      if (pt.latH > 0) {
        ctx.fillStyle = pal.latBar;
        ctx.fillRect(pt.x - barW / 2, pt.y + r, barW, pt.latH);
      }
      this._drawEventGlyph(ctx, pt.x, pt.y, pt.ev.category, pt.color, r, isHovered || isLocked);
      this.hitPoints.push({
        x: pt.x,
        y: pt.y,
        yMin: pt.y - r - pt.sizeH - 3,
        yMax: pt.y + r + pt.latH + 3,
        r: r + 4,
        repoId: stream.repoId,
        taskStreamId: task.id,
        event: pt.ev,
        stream
      });
      if (isHovered || isLocked) {
        this._drawTargetReticle(ctx, pt.x, pt.y, r + 5, isLocked ? pal.amber : pal.reticle);
      }
    }

    ctx.restore();
  }

  _drawTimelineRuler(ctx, pal, left, right, top, bottom, nowMs, bounds) {
    const width = right - left;
    const markers = buildTimelineRulerTicks(bounds, width);

    ctx.font = '500 10px "JetBrains Mono", ui-monospace, monospace';
    ctx.textBaseline = 'top';

    for (const mk of markers) {
      const x = left + mk.ratio * width;
      ctx.strokeStyle = mk.isEdge ? pal.gridStrong : pal.gridLine;
      ctx.lineWidth = mk.isEdge ? 1.25 : 1;
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, bottom);
      ctx.stroke();

      ctx.fillStyle = mk.isEdge
        ? mk.isLive
          ? pal.emerald
          : pal.amber
        : mk.label.startsWith('GENESIS')
          ? pal.cyan
          : pal.textMuted;
      ctx.textAlign = mk.isEdge ? 'right' : mk.ratio <= 0.02 ? 'left' : 'center';
      ctx.fillText(mk.label, x, bottom + 7);
    }

    // Top & bottom optical baseline hairlines
    ctx.strokeStyle = pal.gridLine;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(left, top);
    ctx.lineTo(right, top);
    ctx.moveTo(left, bottom);
    ctx.lineTo(right, bottom);
    ctx.stroke();

    if (bounds.isLive) {
      const secFrac = (nowMs % 10_000) / 10_000;
      const tickX = right - secFrac * Math.min(48, width / 12);
      ctx.fillStyle = pal.cyan;
      ctx.fillRect(tickX - 1, top - 3, 2, 6);
    } else {
      ctx.fillStyle = pal.amber;
      ctx.fillRect(right - 2, top - 3, 2, 6);
    }
  }

  _drawEventGlyph(ctx, x, y, category, color, r, emphasized) {
    const size = emphasized ? r + 1.8 : r;
    ctx.save();
    ctx.translate(x, y);
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = emphasized ? 1.8 : 1.3;

    if (category === 'authority') {
      ctx.beginPath();
      ctx.moveTo(0, -size * 1.15);
      ctx.lineTo(size * 1.15, 0);
      ctx.lineTo(0, size * 1.15);
      ctx.lineTo(-size * 1.15, 0);
      ctx.closePath();
      ctx.fill();
    } else if (category === 'memory') {
      ctx.beginPath();
      for (let i = 0; i < 8; i++) {
        const ang = (i * Math.PI) / 4;
        const rad = i % 2 === 0 ? size * 1.25 : size * 0.42;
        const px = Math.cos(ang) * rad;
        const py = Math.sin(ang) * rad;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
    } else if (category === 'crew') {
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const ang = (i * Math.PI) / 3 - Math.PI / 6;
        const px = Math.cos(ang) * size * 1.1;
        const py = Math.sin(ang) * size * 1.1;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, 0, size * 0.35, 0, Math.PI * 2);
      ctx.fill();
    } else if (category === 'kpi') {
      ctx.beginPath();
      ctx.arc(0, 0, size * 1.05, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, 0, size * 0.42, 0, Math.PI * 2);
      ctx.fill();
    } else if (category === 'issues' || category === 'execution') {
      ctx.beginPath();
      ctx.moveTo(0, -size * 1.1);
      ctx.lineTo(size * 1.05, size * 0.9);
      ctx.lineTo(-size * 1.05, size * 0.9);
      ctx.closePath();
      ctx.fill();
    } else if (category === 'filesystem') {
      ctx.fillRect(-size * 0.72, -size * 0.72, size * 1.44, size * 1.44);
    } else if (category === 'chat') {
      ctx.beginPath();
      ctx.moveTo(0, -size);
      ctx.lineTo(size, 0);
      ctx.lineTo(0, size);
      ctx.lineTo(-size, 0);
      ctx.closePath();
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(0, 0, size * 0.85, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }

  _drawTargetReticle(ctx, x, y, r, color) {
    const c = 4.5;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(x - r, y - r + c);
    ctx.lineTo(x - r, y - r);
    ctx.lineTo(x - r + c, y - r);
    ctx.moveTo(x + r - c, y - r);
    ctx.lineTo(x + r, y - r);
    ctx.lineTo(x + r, y - r + c);
    ctx.moveTo(x + r, y + r - c);
    ctx.lineTo(x + r, y + r);
    ctx.lineTo(x + r - c, y + r);
    ctx.moveTo(x - r + c, y + r);
    ctx.lineTo(x - r, y + r);
    ctx.lineTo(x - r, y + r - c);
    ctx.stroke();
    ctx.restore();
  }

  _drawCalloutLeader(ctx, pal, x, y, text, color, placed, minX, maxX, minY) {
    ctx.save();
    ctx.font = '600 10px "JetBrains Mono", ui-monospace, monospace';
    const textW = ctx.measureText(text).width + 8;
    const goLeft = x + 14 + textW > maxX;
    const dir = goLeft ? -1 : 1;
    const elbowX = x + dir * 11;
    const elbowY = Math.max(minY + 10, y - 14);
    const labelX = goLeft ? elbowX - textW : elbowX;
    const box = { x1: labelX - 2, x2: labelX + textW + 2, y1: elbowY - 11, y2: elbowY + 3 };

    for (const other of placed) {
      if (box.x1 < other.x2 && box.x2 > other.x1 && box.y1 < other.y2 && box.y2 > other.y1) {
        ctx.restore();
        return;
      }
    }
    if (box.x1 < minX) {
      ctx.restore();
      return;
    }
    placed.push(box);

    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.72;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x + dir * 4, y - 4);
    ctx.lineTo(elbowX, elbowY);
    ctx.lineTo(elbowX + dir * textW, elbowY);
    ctx.stroke();

    ctx.globalAlpha = 0.95;
    ctx.fillStyle = color;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText(text, labelX + 3, elbowY - 2);
    ctx.restore();
  }
}
