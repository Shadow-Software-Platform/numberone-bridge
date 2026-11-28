import {
  CATEGORY_COLORS_DARK,
  CATEGORY_COLORS_LIGHT,
  CATEGORY_SIGNIFICANCE,
  shortEventLabel
} from './formatters.js';
import { computeActivityStatus, computeEventLatencyMs } from './stream-store.js';

const WINDOW_MS = 210_000; // 3.5-minute rolling horizontal timeline window

/**
 * Karen-inspired cinematic optical streaming canvas for distributed Number One streams.
 *
 * - Renders each distributed stream as a luminous horizontal telemetry conduit grouped by Tenant.
 * - Highlights active burst sections and plots Elements of Interest as interactive vector glyphs.
 * - Draws hairline Karen-style callout leader lines and targeting reticles on hover/lock.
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
    this.hitPoints = []; // { x, y, r, repoId, event, stream }
    this.hitLanes = []; // { yTop, yBottom, repoId, labelRight }
    this.pointer = { x: -1, y: -1, inside: false };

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
        this.callbacks.onFocusStream?.(lane.repoId);
      } else {
        this.callbacks.onLockPoint?.(null);
      }
    });

    this.canvas.addEventListener('dblclick', (e) => {
      const pos = getPos(e);
      const hit = this._findClosestPoint(pos.x, pos.y, 18);
      if (hit) {
        this.callbacks.onInspectStream?.(hit.repoId);
        return;
      }
      const lane = this._findLane(pos.y);
      if (lane) {
        this.callbacks.onInspectStream?.(lane.repoId);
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
        sectionGlow: 'rgba(2, 132, 199, 0.075)',
        reticle: '#0284c7',
        calloutBg: 'rgba(252, 250, 246, 0.9)',
        catColors: CATEGORY_COLORS_LIGHT
      };
    }
    return {
      isLight: false,
      bg: 'rgba(8, 12, 18, 0)',
      gridLine: 'rgba(125, 211, 252, 0.07)',
      gridStrong: 'rgba(125, 211, 252, 0.17)',
      sectorLine: 'rgba(56, 189, 248, 0.34)',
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
      sectionGlow: 'rgba(56, 189, 248, 0.07)',
      reticle: '#67e8f9',
      calloutBg: 'rgba(10, 15, 23, 0.88)',
      catColors: CATEGORY_COLORS_DARK
    };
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

    const view = this.store.computeView(nowMs);
    const streams = view.visibleStreams;

    // Layout geometry
    const compact = w < 640;
    const padTop = 32;
    const padBottom = 26;
    const labelGutter = compact ? 118 : 202;
    const rightMargin = compact ? 16 : 36;
    const trackLeft = labelGutter;
    const trackRight = Math.max(trackLeft + 100, w - rightMargin);
    const trackWidth = trackRight - trackLeft;
    const plotHeight = Math.max(80, h - padTop - padBottom);

    this.hitPoints = [];
    this.hitLanes = [];

    // 1. Subtle cinematic time-axis sections & ticks
    this._drawTimelineRuler(ctx, pal, trackLeft, trackRight, padTop, h - padBottom, nowMs);

    // Subtle living optical radar sweep across the timeline corridor
    const sweepU = (this.phase * 0.085) % 1;
    const sweepX = trackLeft + sweepU * trackWidth;
    const sweepGrad = ctx.createLinearGradient(sweepX - 52, 0, sweepX + 6, 0);
    sweepGrad.addColorStop(0, 'rgba(56, 189, 248, 0)');
    sweepGrad.addColorStop(0.85, pal.isLight ? 'rgba(2, 132, 199, 0.032)' : 'rgba(56, 189, 248, 0.042)');
    sweepGrad.addColorStop(1, 'rgba(56, 189, 248, 0)');
    ctx.fillStyle = sweepGrad;
    ctx.fillRect(Math.max(trackLeft, sweepX - 52), padTop, Math.min(58, trackRight - Math.max(trackLeft, sweepX - 52)), plotHeight);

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

    // Group streams by Tenant for subtle sector bracketing (stable order)
    const ordered = [...streams].sort(
      (a, b) => a.tenantName.localeCompare(b.tenantName) || a.name.localeCompare(b.name)
    );

    const laneCount = ordered.length;
    const laneStep = plotHeight / laneCount;
    const focusedRepoId = this.store.focusedRepoId;

    // Draw Tenant sector brackets along left edge with rotated micro sector tag
    let sectorStart = 0;
    while (sectorStart < laneCount) {
      const tenantId = ordered[sectorStart].tenantId;
      const tenantName = ordered[sectorStart].tenantName || 'SECTOR';
      let sectorEnd = sectorStart;
      while (sectorEnd + 1 < laneCount && ordered[sectorEnd + 1].tenantId === tenantId) {
        sectorEnd++;
      }
      const y1 = padTop + sectorStart * laneStep + 8;
      const y2 = padTop + (sectorEnd + 1) * laneStep - 8;
      const bx = compact ? 10 : 18;
      ctx.strokeStyle = pal.sectorLine;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(bx + 4, y1);
      ctx.lineTo(bx, y1);
      ctx.lineTo(bx, y2);
      ctx.lineTo(bx + 4, y2);
      ctx.stroke();

      if (!compact && y2 - y1 >= 68) {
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

      // Subtle hairline divider between tenants
      if (sectorEnd + 1 < laneCount) {
        const divY = padTop + (sectorEnd + 1) * laneStep;
        ctx.strokeStyle = pal.gridLine;
        ctx.setLineDash([2, 5]);
        ctx.beginPath();
        ctx.moveTo(bx + 6, divY);
        ctx.lineTo(trackRight, divY);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      sectorStart = sectorEnd + 1;
    }

    const activeHover = this.store.hoveredPoint;
    const activeLock = this.store.lockedPoint;
    const placedLabels = []; // collision avoidance boxes { x1, x2, y1, y2 }

    // 2. Render each distributed stream conduit + sections + elements of interest
    ordered.forEach((stream, idx) => {
      const centerY = padTop + (idx + 0.5) * laneStep;
      const laneTop = padTop + idx * laneStep;
      const laneBottom = laneTop + laneStep;
      const m = stream.displayMetrics;
      const status = computeActivityStatus(m.lastActivityAt, nowMs);
      const isFocused = !focusedRepoId || focusedRepoId === stream.repoId;
      const dimAlpha = isFocused ? 1 : 0.34;

      this.hitLanes.push({
        yTop: laneTop,
        yBottom: laneBottom,
        repoId: stream.repoId,
        labelRight: trackLeft - 8
      });

      ctx.save();
      ctx.globalAlpha = dimAlpha;

      // Active burst section highlights along the stream (7 x 30s sections) with optical corner ticks
      const events = stream.displayEvents || [];
      const sectionCounts = new Array(7).fill(0);
      const sectionMs = WINDOW_MS / 7;
      for (const ev of events) {
        const age = nowMs - Date.parse(ev.ingestedAt || ev.sourceTimestamp || '');
        if (age >= 0 && age <= WINDOW_MS) {
          const sIdx = Math.min(6, Math.floor((WINDOW_MS - age) / sectionMs));
          sectionCounts[sIdx]++;
        }
      }
      const secWidth = trackWidth / 7;
      for (let s = 0; s < 7; s++) {
        if (sectionCounts[s] >= 2) {
          const sx = trackLeft + s * secWidth + 1;
          const sw = secWidth - 2;
          const sh = Math.min(38, laneStep * 0.64);
          const sy = centerY - sh / 2;
          const intensity = Math.min(1, sectionCounts[s] / 6);
          ctx.fillStyle = pal.sectionGlow;
          ctx.globalAlpha = dimAlpha * (0.45 + intensity * 0.85);
          ctx.fillRect(sx, sy, sw, sh);

          // Delicate Karen optical section corner ticks + burst count micro-tag
          ctx.strokeStyle = pal.sectorLine;
          ctx.globalAlpha = dimAlpha * (0.38 + intensity * 0.45);
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(sx, sy + 5);
          ctx.lineTo(sx, sy);
          ctx.lineTo(sx + 6, sy);
          ctx.moveTo(sx + sw - 6, sy + sh);
          ctx.lineTo(sx + sw, sy + sh);
          ctx.lineTo(sx + sw, sy + sh - 5);
          ctx.stroke();

          if (laneStep >= 48 && sectionCounts[s] >= 3) {
            ctx.fillStyle = pal.textMuted;
            ctx.globalAlpha = dimAlpha * 0.72;
            ctx.font = '500 8.5px "JetBrains Mono", ui-monospace, monospace';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'top';
            ctx.fillText(`×${sectionCounts[s]}`, sx + 4, sy + 2);
          }
        }
      }
      ctx.globalAlpha = dimAlpha;

      // Flowing harmonic telemetry conduit line
      const amp = stream.paused
        ? 0.8
        : Math.min(laneStep * 0.16, 1.4 + Math.min(18, m.eventsPerMinute || 0) * 0.28);
      const speed = stream.paused ? 0 : 1.5 + Math.min(10, (m.eventsPerMinute || 0) * 0.15);
      const waveY = (x) => {
        const u = (x - trackLeft) / trackWidth;
        const t = this.phase * speed;
        const primary = Math.sin(u * Math.PI * 6 - t + idx * 1.1) * amp;
        const secondary = Math.cos(u * Math.PI * 13 - t * 1.4 + idx * 2.3) * (amp * 0.35);
        // Taper subtly near left origin & right live edge
        const env = Math.sin(Math.min(1, Math.max(0, u)) * Math.PI);
        return centerY + (primary + secondary) * (0.35 + 0.65 * env);
      };

      // Subtle under-glow stroke + soft cross-highlight when hovered from Tenant Dashboard
      const labelX = compact ? 16 : 26;
      const isLaneHovered = this.store.hoveredRepoId === stream.repoId;
      if (isLaneHovered) {
        ctx.fillStyle = pal.cyanSoft;
        ctx.globalAlpha = dimAlpha * 0.28;
        ctx.fillRect(labelX - 6, laneTop + 2, trackRight - labelX + 10, laneStep - 4);
        ctx.globalAlpha = dimAlpha;
      }

      ctx.strokeStyle = stream.paused
        ? pal.conduitPaused
        : isLaneHovered
          ? pal.cyan
          : status === 'hot'
            ? pal.conduitHot
            : pal.conduitBase;
      ctx.lineWidth = focusedRepoId === stream.repoId || isLaneHovered ? 1.85 : 1.15;
      if (stream.paused) ctx.setLineDash([4, 4]);
      ctx.beginPath();
      const segs = 72;
      for (let i = 0; i <= segs; i++) {
        const x = trackLeft + (i / segs) * trackWidth;
        const y = waveY(x);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.setLineDash([]);

      // Left origin anchor + compact stream label (minimal text, glyph beacon)
      const beaconColor = stream.paused
        ? pal.amber
        : status === 'hot'
          ? pal.emerald
          : status === 'active'
            ? pal.cyan
            : pal.textMuted;

      // Origin anchor circle
      ctx.fillStyle = beaconColor;
      ctx.beginPath();
      ctx.arc(trackLeft, centerY, isLaneHovered ? 3.5 : 2.8, 0, Math.PI * 2);
      ctx.fill();

      // Stream name + right-aligned velocity
      const nameMaxLen = compact ? 13 : 22;
      const dispName =
        stream.name.length > nameMaxLen ? `${stream.name.slice(0, nameMaxLen - 1)}…` : stream.name;
      ctx.fillStyle = focusedRepoId === stream.repoId || isLaneHovered ? pal.cyan : pal.textPrimary;
      ctx.font = `${focusedRepoId === stream.repoId ? '600' : '500'} ${compact ? 11 : 12}px "JetBrains Mono", ui-monospace, monospace`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(dispName, labelX, centerY - (laneStep > 44 ? 6 : 0));

      if (laneStep > 44) {
        ctx.fillStyle = stream.paused ? pal.amber : pal.textMuted;
        ctx.font = '400 10.5px "JetBrains Mono", ui-monospace, monospace';
        const subLine = stream.paused
          ? `HOLD +${stream.pausedBuffer.length}`
          : `${m.eventsPerMinute}/m · #${m.lastSourceSeq}`;
        ctx.fillText(subLine, labelX, centerY + 9);
      }

      // 3. Plot Elements of Interest along the stream with Upwards Green (Size) & Downwards Red (Latency) telemetry bars
      const plotted = [];
      const maxBarH = Math.min(24, Math.max(9, laneStep * 0.36));
      for (const ev of events) {
        const ts = Date.parse(ev.ingestedAt || ev.sourceTimestamp || '');
        if (!Number.isFinite(ts)) continue;
        const age = nowMs - ts;
        if (age < -2000 || age > WINDOW_MS) continue;
        const u = Math.max(0.015, Math.min(0.992, 1 - age / WINDOW_MS));
        const x = trackLeft + u * trackWidth;
        const y = waveY(x);
        const sig = CATEGORY_SIGNIFICANCE[ev.category] || 1;
        const color = pal.catColors[ev.category] || pal.cyan;
        const sizeBytes = ev.totalBytes || ev.payloadBytes || 0;
        const latencyMs = computeEventLatencyMs(ev);
        const sizeH = sizeBytes > 0 ? Math.max(3.5, Math.min(1, Math.sqrt(sizeBytes / 320)) * maxBarH) : 0;
        const latH = latencyMs > 0 ? Math.max(3.5, Math.min(1, Math.sqrt(latencyMs / 400)) * maxBarH) : 0;
        plotted.push({ x, y, ev, sig, color, r: sig >= 4 ? 5.2 : sig >= 3 ? 4 : 3, sizeH, latH });
      }

      // Draw each point's bi-directional vertical telemetry bars + geometric glyph
      let bestCallout = null;
      for (const pt of plotted) {
        const isLocked =
          activeLock &&
          activeLock.repoId === stream.repoId &&
          activeLock.event?.bridgeSeq === pt.ev.bridgeSeq;
        const isHovered =
          activeHover &&
          activeHover.repoId === stream.repoId &&
          activeHover.event?.bridgeSeq === pt.ev.bridgeSeq;

        const barW = isHovered || isLocked ? 3.8 : 2.6;
        const gapFromGlyph = pt.r * 0.72;

        // Upwards vertical green bar -> Event Size (bytes)
        if (pt.sizeH > 0) {
          const topY = pt.y - gapFromGlyph - pt.sizeH;
          ctx.fillStyle = pal.sizeBar;
          ctx.fillRect(pt.x - barW / 2, topY, barW, pt.sizeH);
          ctx.fillStyle = pal.sizeCap;
          ctx.fillRect(pt.x - barW / 2, topY, barW, 1.8);
        }

        // Downwards vertical red bar -> Event Latency (ms)
        if (pt.latH > 0) {
          const baseY = pt.y + gapFromGlyph;
          ctx.fillStyle = pal.latBar;
          ctx.fillRect(pt.x - barW / 2, baseY, barW, pt.latH);
          ctx.fillStyle = pal.latCap;
          ctx.fillRect(pt.x - barW / 2, baseY + pt.latH - 1.8, barW, 1.8);
        }

        this._drawEventGlyph(ctx, pt.x, pt.y, pt.ev.category, pt.color, pt.r, isHovered || isLocked);
        this.hitPoints.push({
          x: pt.x,
          y: pt.y,
          yMin: pt.y - gapFromGlyph - pt.sizeH - 4,
          yMax: pt.y + gapFromGlyph + pt.latH + 4,
          r: pt.r + 5,
          repoId: stream.repoId,
          event: pt.ev,
          stream
        });

        if (isHovered || isLocked) {
          this._drawTargetReticle(ctx, pt.x, pt.y, pt.r + 7, isLocked ? pal.amber : pal.reticle);
        }

        // Pick top high-significance point on this lane for an automatic Karen callout
        if (
          pt.sig >= 4 &&
          (!bestCallout || pt.x > bestCallout.x)
        ) {
          bestCallout = pt;
        }
      }

      // Draw concise Karen diagonal callout leader line clear of upwards green bar
      if (bestCallout && laneStep >= 36 && !compact) {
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

      // Paused gate indicator at LIVE edge
      if (stream.paused) {
        ctx.strokeStyle = pal.amber;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(trackRight - 5, centerY - 9);
        ctx.lineTo(trackRight - 5, centerY + 9);
        ctx.moveTo(trackRight + 1, centerY - 9);
        ctx.lineTo(trackRight + 1, centerY + 9);
        ctx.stroke();
      } else {
        // Subtle live edge datum dot
        ctx.fillStyle = status === 'hot' ? pal.emerald : pal.cyan;
        ctx.beginPath();
        ctx.arc(trackRight, centerY, 2.2, 0, Math.PI * 2);
        ctx.fill();
      }

      // 4. Optional New Event Highlight Effect (STRICTLY OFF BY DEFAULT!)
      if (this.store.highlightEffectsEnabled && this.store.arrivalRipples.length > 0) {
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

          // Subtle incoming horizontal optical tracer flash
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
    });

    // Trim expired arrival ripples
    if (this.store.arrivalRipples.length > 0) {
      this.store.arrivalRipples = this.store.arrivalRipples.filter((r) => nowMs - r.createdAtMs <= 1300);
    }

    // 5. Draw vertical pointer hairline if hovering inside stream corridor
    if (this.pointer.inside && this.pointer.x >= trackLeft && this.pointer.x <= trackRight) {
      ctx.strokeStyle = pal.gridStrong;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      ctx.moveTo(this.pointer.x, padTop);
      ctx.lineTo(this.pointer.x, h - padBottom);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    ctx.restore();
  }

  _drawTimelineRuler(ctx, pal, left, right, top, bottom, nowMs) {
    const width = right - left;
    const markers = [
      { label: '-3m', ratio: 1 - 180000 / WINDOW_MS },
      { label: '-2m', ratio: 1 - 120000 / WINDOW_MS },
      { label: '-1m', ratio: 1 - 60000 / WINDOW_MS },
      ...(width >= 320 ? [{ label: '-30s', ratio: 1 - 30000 / WINDOW_MS }] : []),
      { label: 'LIVE', ratio: 1 }
    ];

    ctx.font = '500 10.5px "JetBrains Mono", ui-monospace, monospace';
    ctx.textBaseline = 'top';

    for (const mk of markers) {
      const x = left + mk.ratio * width;
      ctx.strokeStyle = mk.label === 'LIVE' ? pal.gridStrong : pal.gridLine;
      ctx.lineWidth = mk.label === 'LIVE' ? 1.25 : 1;
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, bottom);
      ctx.stroke();

      ctx.fillStyle = mk.label === 'LIVE' ? pal.emerald : pal.textMuted;
      ctx.textAlign = mk.label === 'LIVE' ? 'right' : 'center';
      ctx.fillText(mk.label, mk.label === 'LIVE' ? x : x, bottom + 7);
    }

    // Top optical baseline hairline
    ctx.strokeStyle = pal.gridLine;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(left, top);
    ctx.lineTo(right, top);
    ctx.moveTo(left, bottom);
    ctx.lineTo(right, bottom);
    ctx.stroke();

    // Subtle moving clock tick on top rail
    const secFrac = (nowMs % 10000) / 10000;
    const tickX = right - secFrac * (width / 21);
    ctx.fillStyle = pal.cyan;
    ctx.fillRect(tickX - 1, top - 3, 2, 6);
  }

  _drawEventGlyph(ctx, x, y, category, color, r, emphasized) {
    const size = emphasized ? r + 1.8 : r;
    ctx.save();
    ctx.translate(x, y);
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = emphasized ? 1.8 : 1.3;

    if (category === 'authority') {
      // Filled diamond ◆
      ctx.beginPath();
      ctx.moveTo(0, -size * 1.15);
      ctx.lineTo(size * 1.15, 0);
      ctx.lineTo(0, size * 1.15);
      ctx.lineTo(-size * 1.15, 0);
      ctx.closePath();
      ctx.fill();
    } else if (category === 'memory') {
      // 4-point star ✦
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
      // Hexagon ⬡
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
      // Concentric target ring ◎
      ctx.beginPath();
      ctx.arc(0, 0, size * 1.05, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, 0, size * 0.42, 0, Math.PI * 2);
      ctx.fill();
    } else if (category === 'issues' || category === 'execution') {
      // Alert triangle ▲
      ctx.beginPath();
      ctx.moveTo(0, -size * 1.1);
      ctx.lineTo(size * 1.05, size * 0.9);
      ctx.lineTo(-size * 1.05, size * 0.9);
      ctx.closePath();
      ctx.fill();
    } else if (category === 'filesystem') {
      // Precision square ▪
      ctx.fillRect(-size * 0.72, -size * 0.72, size * 1.44, size * 1.44);
    } else if (category === 'chat') {
      // Hollow diamond ◇
      ctx.beginPath();
      ctx.moveTo(0, -size);
      ctx.lineTo(size, 0);
      ctx.lineTo(0, size);
      ctx.lineTo(-size, 0);
      ctx.closePath();
      ctx.stroke();
    } else {
      // Crisp circle ●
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
    // 4 Karen corner brackets
    ctx.beginPath();
    // TL
    ctx.moveTo(x - r, y - r + c);
    ctx.lineTo(x - r, y - r);
    ctx.lineTo(x - r + c, y - r);
    // TR
    ctx.moveTo(x + r - c, y - r);
    ctx.lineTo(x + r, y - r);
    ctx.lineTo(x + r, y - r + c);
    // BR
    ctx.moveTo(x + r, y + r - c);
    ctx.lineTo(x + r, y + r);
    ctx.lineTo(x + r - c, y + r);
    // BL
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

    // Avoid overlapping previously placed callouts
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
