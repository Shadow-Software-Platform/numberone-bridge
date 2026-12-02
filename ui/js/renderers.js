import {
  CATEGORY_LABELS,
  CATEGORY_ORDER,
  CATEGORY_SHORT,
  DEMO_ROLE_HINTS,
  buildBiDirectionalBarSvg,
  chainStatusLabel,
  escapeHtml,
  formatBytes,
  formatClockTime,
  formatRelativeTime,
  renderCompactRoleGlyphsHtml,
  renderUsageBarHtml,
  shortEventLabel,
  shortHarnessCode,
  shortHash,
  svgGlyph
} from './formatters.js';
import { computeActivityStatus, computeEventLatencyMs } from './stream-store.js';

const $ = (id) => document.getElementById(id);

export class BridgeRenderer {
  constructor(actions) {
    this.actions = actions;

    // Keyed DOM caches for non-destructive incremental patching
    this.streamRowCache = new Map(); // repoId -> { el, refs, lastPulsedSeq, lastSparkSig, lastUsageSig }
    this.bucketCache = new Map(); // bucketKey -> { el, refs, roleSig }
    this.subgroupCache = new Map(); // groupId -> { el, refs, roleSig }

    // Wire & Audit incremental DOM tracking
    this.wireRenderedIds = new Set();
    this.auditRenderedSeqs = new Set();

    // Non-clobbering Stream Inspector build-once shell cache
    this.inspectorCache = {
      repoId: null,
      refs: null,
      renderedEventKeys: new Set(),
      lastFilter: 'all',
      lastRoleSig: '',
      lastAuthoritySig: ''
    };

    this.selectorSignatures = new Map();
    this.lastPoiSig = '';
    this.lastCatSig = '';
    this.lastHarnessSig = '';
  }

  resetCaches() {
    this.streamRowCache.clear();
    this.bucketCache.clear();
    this.subgroupCache.clear();
    this.wireRenderedIds.clear();
    this.auditRenderedSeqs.clear();
    this.selectorSignatures.clear();
    this.lastPoiSig = '';
    this.lastCatSig = '';
    this.lastHarnessSig = '';
    const bc = $('buckets-container');
    if (bc) bc.innerHTML = '';
    const wl = $('sse-wire-list');
    if (wl) wl.innerHTML = '';
    const al = $('audit-event-list');
    if (al) al.innerHTML = '';
    this.inspectorCache = {
      repoId: null,
      refs: null,
      renderedEventKeys: new Set(),
      lastFilter: 'all',
      lastRoleSig: '',
      lastAuthoritySig: ''
    };
  }

  flush(dirty, store, transportMetrics) {
    const nowMs = Date.now();
    const view =
      dirty.telemetry || dirty.structure || dirty.rollups || dirty.clock || dirty.poi
        ? store.computeView(nowMs)
        : null;

    if (dirty.hudChrome) {
      this.syncHudChrome(store);
    }

    if (dirty.transport || dirty.clock) {
      this.renderTransportStatus(store, transportMetrics, nowMs);
    }

    if (dirty.runtime) {
      this.renderRuntimeControls(store);
    }

    if (dirty.selectors) {
      this.syncSelectors(store);
    }

    if (view && (dirty.telemetry || dirty.clock)) {
      this.renderPeripheralTelemetry(view, store);
    }

    if (view && (dirty.poi || dirty.telemetry || dirty.clock)) {
      this.renderPointOfInterestCallout(view, store, nowMs);
    }

    if (dirty.structure && view) {
      this.reconcileTenantDashboard(view, store, nowMs);
    } else {
      if (dirty.rollups && view) {
        this.patchAllRollups(view);
      }
      if (dirty.dirtyRepoIds.size > 0) {
        for (const repoId of dirty.dirtyRepoIds) {
          const stream = store.streamsById.get(repoId);
          if (stream) this.patchStreamRowById(stream, store, nowMs);
        }
      }
      if (dirty.clock) {
        this.patchRelativeClocks(store, nowMs);
      }
    }

    if (dirty.wire || dirty.wireFullReset) {
      this.renderWire(store, dirty.wireFullReset);
    }

    if (dirty.audit || dirty.auditFullReset || dirty.clock) {
      this.renderAuditJournal(store, dirty.auditFullReset, nowMs);
    }

    if (dirty.integrity) {
      this.renderIntegrityBanner(store.lastIntegrityReport);
    }

    if (dirty.inspector || dirty.inspectorRebuild || (dirty.clock && store.selectedRepoId)) {
      this.syncInspector(store, dirty.inspectorRebuild, nowMs);
    }
  }

  // ---- HUD Chrome: FX Toggle (default OFF), Collapsible Tenant Dashboard, Utility Blade ----

  syncHudChrome(store) {
    // FX Highlight Effect Toggle (default OFF)
    const fxBtn = $('fx-toggle-btn');
    if (fxBtn) {
      fxBtn.setAttribute('aria-pressed', String(store.highlightEffectsEnabled));
      fxBtn.classList.toggle('is-active', store.highlightEffectsEnabled);
      const lbl = $('fx-toggle-label');
      if (lbl) lbl.textContent = store.highlightEffectsEnabled ? 'FX ON' : 'FX OFF';
    }

    // Collapsible Lower-Half Tenant Dashboard (smooth CSS flex-basis + opacity glide)
    const shell = $('app-viewport');
    const dashBody = $('tenant-dashboard-body');
    const dashBtn = $('dashboard-collapse-btn');
    if (shell) shell.classList.toggle('dashboard-collapsed', store.dashboardCollapsed);
    if (dashBody) {
      dashBody.setAttribute('aria-hidden', String(store.dashboardCollapsed));
      dashBody.inert = store.dashboardCollapsed;
    }
    if (dashBtn) dashBtn.setAttribute('aria-expanded', String(!store.dashboardCollapsed));

    // On-Demand Right Utility Blade (smooth slide-in/out via .is-open + inert)
    const blade = $('utility-blade');
    const active = store.activeBlade;
    if (blade) {
      const open = Boolean(active);
      blade.classList.toggle('is-open', open);
      blade.setAttribute('aria-hidden', String(!open));
      blade.inert = !open;
    }
    document.querySelectorAll('[data-blade-toggle]').forEach((btn) => {
      const isOn = btn.dataset.bladeToggle === active;
      btn.classList.toggle('is-active', isOn);
      btn.setAttribute('aria-pressed', String(isOn));
    });
    document.querySelectorAll('[data-blade-tab]').forEach((btn) => {
      const isOn = btn.dataset.bladeTab === active;
      btn.classList.toggle('active', isOn);
      btn.setAttribute('aria-selected', String(isOn));
    });
    if (active) {
      document.querySelectorAll('.rail-panel').forEach((p) => p.classList.remove('active'));
      const target = $(`rail-panel-${active}`);
      if (target) target.classList.add('active');
    }
  }

  // ---- SSE Transport Strip & Diagnostics ----

  renderTransportStatus(store, tm, nowMs) {
    const dot = $('sse-dot');
    const label = $('sse-state-label');
    const seqStat = $('journal-seq-stat');
    const fpsStat = $('sse-fps-stat');
    const lagStat = $('loop-lag-stat');
    const authBanner = $('auth-required-banner');
    const authBannerMsg = $('auth-banner-msg');

    if (tm.state === 'live') {
      dot.className = 'status-dot connected';
      label.textContent = 'LIVE';
      if (authBanner) authBanner.hidden = true;
    } else if (tm.state === 'unauthorized') {
      dot.className = 'status-dot error';
      label.textContent = 'AUTH';
      if (authBanner) {
        authBanner.hidden = false;
        authBannerMsg.textContent =
          tm.lastErrorDetail || 'Provide a valid Bearer token to open the live SSE stream.';
      }
    } else if (tm.state === 'reconnecting') {
      dot.className = 'status-dot error';
      label.textContent = 'RETRY';
    } else {
      dot.className = 'status-dot';
      label.textContent = 'SYNC';
    }

    seqStat.textContent = `#${store.bridgeSeq}`;
    if (fpsStat) fpsStat.textContent = `${tm.framesPerSecond.toFixed(1)}/s`;
    lagStat.textContent = `${Number(tm.serverEventLoopLagMs || 0).toFixed(1)}ms`;

    const setDiag = (id, val) => {
      const el = $(id);
      if (el && el.textContent !== val) el.textContent = val;
    };
    const viewerCfg = typeof window !== 'undefined' ? window.__BRIDGE_MAIN_VIEWER_CONFIG__ : null;
    setDiag('diag-viewer', tm.serverViewerName || viewerCfg?.viewerName || 'bridge-main-viewer');
    const targetDisplay =
      tm.targetBaseUrl ||
      viewerCfg?.proxiedTargetUrl ||
      (typeof window !== 'undefined' ? `${window.location.host}${viewerCfg?.basePath || ''}` : 'same-origin');
    setDiag('diag-target', targetDisplay);
    setDiag(
      'diag-platform',
      tm.serverVersion ? `${tm.serverPlatform || 'service'} v${tm.serverVersion}` : (tm.serverPlatform || viewerCfg?.platform || 'service')
    );
    setDiag('diag-state', tm.state.toUpperCase());
    setDiag('diag-cursor', `#${tm.lastEventId || store.bridgeSeq}`);
    setDiag('diag-frames', `${tm.framesReceived.toLocaleString()} (${tm.framesPerSecond.toFixed(1)}/s)`);
    setDiag('diag-raf', `${store.lastFrameRenderMs.toFixed(2)} ms`);
    setDiag('diag-lag', `${Number(tm.serverEventLoopLagMs || 0).toFixed(1)} ms`);
    setDiag('diag-clients', String(tm.serverActiveClients || 1));
    setDiag('diag-dropped', `${tm.serverDroppedFrames} drop · ${tm.resyncCount} sync`);
    setDiag('diag-queue', String(tm.serverWriteQueueDepth || 0));
    setDiag('diag-rest-reads', `${tm.restReadCount} REST`);
    setDiag(
      'diag-last-frame',
      tm.lastFrameAtMs ? formatRelativeTime(new Date(tm.lastFrameAtMs).toISOString(), nowMs) : '—'
    );
  }

  renderRuntimeControls(store) {
    const switcherWrap = $('principal-switcher-wrap');
    const simControls = $('sim-controls');
    const simToggle = $('sim-toggle-btn');

    if (switcherWrap) switcherWrap.hidden = !store.server.devHeaderAuth;
    if (simControls) simControls.hidden = !store.server.simulatorAvailable;
    if (simToggle) {
      simToggle.innerHTML = store.server.simulatorRunning
        ? svgGlyph('pause', 'glyph glyph-sm')
        : svgGlyph('play', 'glyph glyph-sm');
      simToggle.title = store.server.simulatorRunning ? 'Pause live feed' : 'Resume live feed';
      simToggle.setAttribute('aria-pressed', String(!store.server.simulatorRunning));
      simToggle.classList.toggle('is-active', !store.server.simulatorRunning);
    }
  }

  // ---- Peripheral Data Framing the Karen Stream Visualization ----

  renderPeripheralTelemetry(view, store) {
    const t = view.totals;
    const pct = t.streamCount > 0 ? Math.round((t.verifiedChainCount / t.streamCount) * 100) : 100;
    const hotRatio = t.streamCount > 0 ? t.hotStreamCount / t.streamCount : 0;

    // Left Wing: Radial Integrity & Hot Ring + Compact Numeric Telemetry
    const circumference = 2 * Math.PI * 26; // r=26 -> 163.36
    const verifyArc = $('hud-ring-verify');
    const hotArc = $('hud-ring-hot');
    if (verifyArc) {
      verifyArc.style.strokeDasharray = `${circumference}`;
      verifyArc.style.strokeDashoffset = `${circumference * (1 - pct / 100)}`;
    }
    if (hotArc) {
      const innerC = 2 * Math.PI * 19;
      hotArc.style.strokeDasharray = `${innerC}`;
      hotArc.style.strokeDashoffset = `${innerC * (1 - hotRatio)}`;
    }

    const setT = (id, val) => {
      const el = $(id);
      if (el && el.textContent !== val) el.textContent = val;
    };
    setT('hud-ring-pct', `${pct}%`);
    setT('hud-hot-count', `${t.hotStreamCount}/${t.streamCount}`);
    setT('hud-total-events', t.totalEvents.toLocaleString());
    setT('hud-velocity', `${t.eventsPerMinute}/m`);
    setT('hud-bytes', formatBytes(t.totalBytes));
    setT('hud-bytes-rate', `${formatBytes(t.bytesPerMinute)}/m`);
    setT('hud-latency', `${t.avgLatencyMs || 0}ms`);
    setT('hud-topology', `${t.tenantCount}T·${t.groupCount}G·${t.ownerCount}O`);
    setT('dash-scope-meta', `${t.tenantCount}T · ${t.groupCount}G · ${t.streamCount}S`);

    // Left Wing: Active Harnesses micro-bars
    const hEl = $('hud-harnesses-list');
    const hSig = (t.topHarnesses || []).map((x) => `${x.harness}:${x.count}`).join('|');
    if (hEl && hSig !== this.lastHarnessSig) {
      this.lastHarnessSig = hSig;
      const topH = (t.topHarnesses || []).slice(0, 5);
      const maxH = Math.max(1, ...topH.map((x) => x.count));
      hEl.innerHTML = topH.length
        ? topH
            .map(
              (x) => `
          <div class="hud-bar-row" title="${escapeHtml(x.harness)}: ${x.count} events">
            <span class="hud-bar-key">${escapeHtml(x.harness)}</span>
            <div class="hud-bar-track"><div class="hud-bar-fill" style="width:${Math.round((x.count / maxH) * 100)}%"></div></div>
            <span class="hud-bar-num">${x.count}</span>
          </div>`
            )
            .join('')
        : `<div class="hud-muted">—</div>`;
    }

    // Right Wing: Intelligence Glyph Row (pure glyphs + numerals)
    setT('hud-intel-lessons', String(t.lessonsCount));
    setT('hud-intel-directives', String(t.directivesCount));
    setT('hud-intel-crew', String(t.partySessionsCount + (t.categoryTotals.crew || 0)));
    setT('hud-intel-issues', String(t.openIssuesCount));
    setT('hud-intel-crashes', String(t.crashesCount));

    // Right Wing: Spectral Category Bars
    const catEl = $('hud-category-bars');
    const activeCats = CATEGORY_ORDER.map((c) => ({ cat: c, count: t.categoryTotals[c] || 0 }))
      .filter((x) => x.count > 0)
      .sort((a, b) => b.count - a.count)
      .slice(0, 6);
    const catSig = activeCats.map((x) => `${x.cat}:${x.count}`).join('|');
    if (catEl && catSig !== this.lastCatSig) {
      this.lastCatSig = catSig;
      const maxC = Math.max(1, ...activeCats.map((x) => x.count));
      catEl.innerHTML = activeCats.length
        ? activeCats
            .map(
              (x) => `
          <div class="hud-bar-row" title="${CATEGORY_LABELS[x.cat]}: ${x.count}">
            <span class="cat-dot cat-${x.cat}"></span>
            <span class="hud-bar-key">${CATEGORY_SHORT[x.cat]}</span>
            <div class="hud-bar-track"><div class="hud-bar-fill cat-${x.cat}" style="width:${Math.round((x.count / maxC) * 100)}%"></div></div>
            <span class="hud-bar-num">${x.count}</span>
          </div>`
            )
            .join('')
        : `<div class="hud-muted">—</div>`;
    }

    // Update Wire badge counter on collapsible bar
    const wireBadge = $('blade-wire-badge');
    if (wireBadge) wireBadge.textContent = String(store.wireFrames.length);
  }

  renderPointOfInterestCallout(view, store, nowMs) {
    const panel = $('hud-poi-panel');
    if (!panel) return;

    // Priority: hovered point > locked point > latest event on focused stream > latest global event
    let target = store.hoveredPoint || store.lockedPoint;
    let mode = store.hoveredPoint ? 'TRACK' : store.lockedPoint ? 'LOCK' : 'TIP';

    if (!target) {
      const candidates = store.focusedRepoId
        ? view.visibleStreams.filter((s) => s.repoId === store.focusedRepoId)
        : view.visibleStreams;
      let newest = null;
      for (const s of candidates) {
        const last = s.displayEvents?.[s.displayEvents.length - 1];
        if (last && (!newest || (last.bridgeSeq || 0) > (newest.event.bridgeSeq || 0))) {
          newest = { repoId: s.repoId, event: last };
        }
      }
      target = newest;
    }

    if (!target || !target.event) {
      if (this.lastPoiSig !== 'empty') {
        this.lastPoiSig = 'empty';
        panel.innerHTML = `<div class="poi-empty">Hover or click any point on a stream</div>`;
      }
      return;
    }

    const ev = target.event;
    const stream = store.streamsById.get(target.repoId);
    const sig = `${mode}:${target.repoId}:${ev.bridgeSeq}:${ev.sourceSeq}`;
    if (sig === this.lastPoiSig) return;
    this.lastPoiSig = sig;

    const firstPath = ev.affectedPaths?.[0] || '';
    const evSize = ev.totalBytes || ev.payloadBytes || 0;
    const evLat = computeEventLatencyMs(ev);
    panel.innerHTML = `
      <div class="poi-top">
        <span class="poi-mode poi-mode-${mode.toLowerCase()}">${mode}</span>
        <span class="cat-dot cat-${escapeHtml(ev.category || 'workspace')}"></span>
        <code class="poi-code">${escapeHtml(shortEventLabel(ev))} #${ev.sourceSeq}</code>
        <span class="poi-time mono-stat">${formatClockTime(ev.ingestedAt)}</span>
      </div>
      <div class="poi-stream">${escapeHtml(stream?.name || target.repoId)} <span class="poi-sub">· ${escapeHtml(ev.harness)} · <span class="poi-size" title="Event size (upwards green bar)">↑${formatBytes(evSize)}</span> <span class="poi-lat" title="Ingest latency (downwards red bar)">↓${evLat}ms</span></span></div>
      <div class="poi-summary" title="${escapeHtml(ev.summary)}">${escapeHtml(ev.summary)}</div>
      <div class="poi-foot">
        <span class="mono-stat">${escapeHtml(shortHash(ev.sourceHash, 10))}${firstPath ? ` · ${escapeHtml(firstPath)}` : ''}</span>
        <div class="poi-actions">
          ${store.lockedPoint ? `<button type="button" class="icon-btn" id="poi-unlock-btn" title="Unlock reticle">${svgGlyph('close', 'glyph glyph-xs')}</button>` : ''}
          <button type="button" class="icon-btn" id="poi-inspect-btn" title="Inspect stream">${svgGlyph('inspect', 'glyph glyph-xs')}</button>
        </div>
      </div>
    `;

    $('poi-inspect-btn')?.addEventListener('click', () => this.actions.onInspectStream(target.repoId));
    $('poi-unlock-btn')?.addEventListener('click', () => this.actions.onUnlockPoint());
  }

  // ---- Lower-Half Collapsible Tenant Dashboard (Minimal Text, More Glyphs, Flat Hairline Matrix) ----

  reconcileTenantDashboard(view, store, nowMs) {
    const container = $('buckets-container');

    if (!store.hydrated) {
      container.innerHTML = `<div class="dash-empty">Connecting SSE…</div>`;
      return;
    }

    if (view.visibleStreams.length === 0 && view.buckets.length === 0) {
      container.innerHTML = `<div class="dash-empty">No streams visible for <code>${escapeHtml(store.actor?.principalId || 'active')}</code></div>`;
      return;
    }

    const empty = container.querySelector('.dash-empty');
    if (empty) empty.remove();

    const activeBucketKeys = new Set(view.buckets.map((b) => b.key));
    for (const [key, rec] of this.bucketCache.entries()) {
      if (!activeBucketKeys.has(key)) {
        rec.el.remove();
        this.bucketCache.delete(key);
      }
    }

    view.buckets.forEach((bucket, bIdx) => {
      let bRec = this.bucketCache.get(bucket.key);
      if (!bRec) {
        bRec = this._createBucketSection(bucket);
        this.bucketCache.set(bucket.key, bRec);
      }
      const collapsed = store.collapsedBuckets.has(bucket.key);
      this._patchBucketHeader(bRec, bucket, collapsed);
      bRec.el.classList.toggle('is-collapsed', collapsed);
      bRec.refs.bodyWrap.setAttribute('aria-hidden', String(collapsed));
      bRec.refs.bodyWrap.inert = collapsed;

      // Always keep inner DOM synced cleanly so accordion expand/collapse animates smoothly
      if (view.groupBy === 'tenant' && Array.isArray(bucket.subgroups)) {
        this._reconcileSubgroups(bRec.refs.body, bucket.subgroups, store, nowMs);
      } else {
        this._reconcileFlatBucket(bRec.refs.body, bucket, store, nowMs);
      }

      const currentAtIdx = container.children[bIdx];
      if (currentAtIdx !== bRec.el) {
        container.insertBefore(bRec.el, currentAtIdx || null);
      }
    });
  }

  _createBucketSection(bucket) {
    const sec = document.createElement('section');
    sec.className = 'tenant-sector';
    sec.dataset.bucketKey = bucket.key;
    sec.innerHTML = `
      <header class="sector-head">
        <button type="button" class="sector-toggle" aria-expanded="true" data-ref="toggleBtn">
          <span class="sector-chev" data-ref="chev">${svgGlyph('chevronDown', 'glyph glyph-xs')}</span>
          <h2 class="sector-title" data-ref="title"></h2>
        </button>
        <div class="sector-roles" data-ref="roles"></div>
        <div class="sector-metrics mono-stat">
          <span class="glyph-stat" title="Streams">${svgGlyph('layers', 'glyph glyph-xs')}<span data-ref="rStreams">0</span></span>
          <span class="glyph-stat" title="Total events">${svgGlyph('spark', 'glyph glyph-xs')}<span data-ref="rEvents">0</span></span>
          <span class="glyph-stat" title="Events per minute">${svgGlyph('bolt', 'glyph glyph-xs')}<span data-ref="rVel">0/m</span></span>
          <span class="glyph-stat" title="Footprint" data-ref="rBytes">0 B</span>
        </div>
      </header>
      <div class="sector-body-wrap" data-ref="bodyWrap" aria-hidden="false">
        <div class="sector-body-inner" data-ref="body"></div>
      </div>
    `;

    const refs = {
      toggleBtn: sec.querySelector('[data-ref="toggleBtn"]'),
      chev: sec.querySelector('[data-ref="chev"]'),
      title: sec.querySelector('[data-ref="title"]'),
      roles: sec.querySelector('[data-ref="roles"]'),
      rStreams: sec.querySelector('[data-ref="rStreams"]'),
      rEvents: sec.querySelector('[data-ref="rEvents"]'),
      rVel: sec.querySelector('[data-ref="rVel"]'),
      rBytes: sec.querySelector('[data-ref="rBytes"]'),
      bodyWrap: sec.querySelector('[data-ref="bodyWrap"]'),
      body: sec.querySelector('[data-ref="body"]')
    };

    refs.toggleBtn.addEventListener('click', () => this.actions.onToggleBucketCollapse(bucket.key));
    return { el: sec, refs, roleSig: '' };
  }

  _patchBucketHeader(bRec, bucket, collapsed) {
    const r = bucket.rollup;
    bRec.refs.title.textContent = bucket.label;
    bRec.refs.rStreams.textContent = String(r.streamCount);
    bRec.refs.rEvents.textContent = r.totalEvents.toLocaleString();
    bRec.refs.rVel.textContent = `${r.eventsPerMinute}/m`;
    bRec.refs.rBytes.textContent = formatBytes(r.totalBytes);
    bRec.refs.toggleBtn.setAttribute('aria-expanded', String(!collapsed));

    const roleSig = JSON.stringify(bucket.roles || {});
    if (roleSig !== bRec.roleSig) {
      bRec.roleSig = roleSig;
      bRec.refs.roles.innerHTML = renderCompactRoleGlyphsHtml(bucket.roles);
    }
  }

  _reconcileSubgroups(body, subgroups, store, nowMs) {
    if (body.dataset.layout !== 'subgroups') {
      body.innerHTML = '';
      body.dataset.layout = 'subgroups';
    }
    const activeIds = new Set(subgroups.map((sg) => sg.groupId));
    for (const ch of Array.from(body.children)) {
      if (!activeIds.has(ch.dataset.groupId)) ch.remove();
    }

    subgroups.forEach((sg, idx) => {
      let sgRec = this.subgroupCache.get(sg.groupId);
      if (!sgRec) {
        const div = document.createElement('div');
        div.className = 'group-band';
        div.dataset.groupId = sg.groupId;
        div.innerHTML = `
          <div class="group-band-head">
            <span class="group-name" data-ref="name"></span>
            <div class="group-roles" data-ref="roles"></div>
            <span class="group-stats mono-stat" data-ref="rollup"></span>
          </div>
          <div class="matrix-rows" data-ref="rows"></div>
        `;
        sgRec = {
          el: div,
          refs: {
            name: div.querySelector('[data-ref="name"]'),
            roles: div.querySelector('[data-ref="roles"]'),
            rollup: div.querySelector('[data-ref="rollup"]'),
            rows: div.querySelector('[data-ref="rows"]')
          },
          roleSig: ''
        };
        this.subgroupCache.set(sg.groupId, sgRec);
      }

      sgRec.refs.name.textContent = sg.name;
      sgRec.refs.rollup.textContent = `${sg.rollup.totalEvents} · ${sg.rollup.eventsPerMinute}/m · ${formatBytes(sg.rollup.totalBytes)}`;
      const rSig = JSON.stringify(sg.members || {});
      if (rSig !== sgRec.roleSig) {
        sgRec.roleSig = rSig;
        sgRec.refs.roles.innerHTML = renderCompactRoleGlyphsHtml(sg.members);
      }
      this._reconcileMatrixRows(sgRec.refs.rows, sg.streams, store, nowMs);
      if (body.children[idx] !== sgRec.el) {
        body.insertBefore(sgRec.el, body.children[idx] || null);
      }
    });
  }

  _reconcileFlatBucket(body, bucket, store, nowMs) {
    if (body.dataset.layout !== 'flat') {
      body.innerHTML = `<div class="matrix-rows" data-ref="rows"></div>`;
      body.dataset.layout = 'flat';
    }
    this._reconcileMatrixRows(body.querySelector('[data-ref="rows"]'), bucket.streams, store, nowMs);
  }

  _reconcileMatrixRows(listEl, streams, store, nowMs) {
    if (streams.length === 0) {
      if (!listEl.querySelector('.dash-empty-inline')) {
        listEl.innerHTML = `<div class="dash-empty-inline">—</div>`;
      }
      return;
    }
    const empty = listEl.querySelector('.dash-empty-inline');
    if (empty) empty.remove();

    const activeIds = new Set(streams.map((s) => s.repoId));
    for (const ch of Array.from(listEl.children)) {
      if (!activeIds.has(ch.dataset.repoId)) ch.remove();
    }

    streams.forEach((stream, idx) => {
      let rec = this.streamRowCache.get(stream.repoId);
      if (!rec) {
        rec = this._createStreamMatrixRow(stream);
        this.streamRowCache.set(stream.repoId, rec);
      }
      this._patchStreamMatrixRow(rec, stream, store, nowMs);
      if (listEl.children[idx] !== rec.el) {
        listEl.insertBefore(rec.el, listEl.children[idx] || null);
      }
    });
  }

  _createStreamMatrixRow(stream) {
    const row = document.createElement('div');
    row.className = 'matrix-row';
    row.dataset.repoId = stream.repoId;
    row.innerHTML = `
      <div class="mcol-id">
        <span class="beacon-dot" data-ref="beacon"></span>
        <button type="button" class="stream-link" data-ref="nameBtn"></button>
        <span class="inline-meta" data-ref="ownerMeta" title="Stream Owner"></span>
        <span class="inline-meta mono-stat" data-ref="branchMeta" title="Branch"></span>
        <span class="inline-age mono-stat" data-ref="ageMeta"></span>
      </div>

      <div class="mcol-pulse">
        <div class="mini-spark" data-ref="spark"></div>
        <span class="mono-stat mcol-num" data-ref="velNum"></span>
      </div>

      <div class="mcol-spec">
        <div data-ref="usage"></div>
        <div class="harness-inline mono-stat" data-ref="harnesses"></div>
      </div>

      <div class="mcol-intel mono-stat" data-ref="intel"></div>

      <div class="mcol-act">
        <span class="chain-glyph" data-ref="chainGlyph"></span>
        <button type="button" class="icon-btn" data-ref="pauseBtn" title="Freeze stream locally (non-blocking)"></button>
        <button type="button" class="icon-btn" data-ref="focusBtn" title="Lock target on Karen stream canvas">${svgGlyph('target', 'glyph glyph-xs')}</button>
        <button type="button" class="icon-btn" data-ref="inspectBtn" title="Inspect stream details">${svgGlyph('inspect', 'glyph glyph-xs')}</button>
      </div>
    `;

    const q = (k) => row.querySelector(`[data-ref="${k}"]`);
    const refs = {
      beacon: q('beacon'),
      nameBtn: q('nameBtn'),
      ownerMeta: q('ownerMeta'),
      branchMeta: q('branchMeta'),
      ageMeta: q('ageMeta'),
      spark: q('spark'),
      velNum: q('velNum'),
      usage: q('usage'),
      harnesses: q('harnesses'),
      intel: q('intel'),
      chainGlyph: q('chainGlyph'),
      pauseBtn: q('pauseBtn'),
      focusBtn: q('focusBtn'),
      inspectBtn: q('inspectBtn')
    };

    refs.nameBtn.addEventListener('click', () => this.actions.onInspectStream(stream.repoId));
    refs.inspectBtn.addEventListener('click', () => this.actions.onInspectStream(stream.repoId));
    refs.pauseBtn.addEventListener('click', () => this.actions.onToggleStreamPause(stream.repoId));
    refs.focusBtn.addEventListener('click', () => this.actions.onFocusStream(stream.repoId));
    row.addEventListener('mouseenter', () => this.actions.onHoverStream?.(stream.repoId));
    row.addEventListener('mouseleave', () => this.actions.onHoverStream?.(null));

    return { el: row, refs, lastPulsedSeq: 0, lastSparkSig: '', lastUsageSig: '' };
  }

  _patchStreamMatrixRow(rec, stream, store, nowMs) {
    const m = stream.displayMetrics;
    const status = computeActivityStatus(m.lastActivityAt, nowMs);
    const r = rec.refs;

    rec.el.classList.toggle('is-paused', stream.paused);
    rec.el.classList.toggle('is-focused', store.focusedRepoId === stream.repoId);
    rec.el.classList.toggle('is-hovered', store.hoveredRepoId === stream.repoId);

    r.beacon.className = `beacon-dot status-${stream.paused ? 'paused' : status}`;
    r.beacon.title = stream.paused ? `Paused (+${stream.pausedBuffer.length} buffered)` : status;
    r.nameBtn.textContent = stream.name;
    r.nameBtn.title = `${stream.tenantName} / ${stream.groupName} · ${stream.effectiveAuthority?.highestRoleLabel || 'Reader'}`;

    const ownerShort = stream.ownerDisplayName.split(' ')[0] || stream.ownerId;
    r.ownerMeta.innerHTML = `${svgGlyph('user', 'glyph glyph-2xs')}${escapeHtml(ownerShort)}`;
    r.branchMeta.innerHTML = `${svgGlyph('branch', 'glyph glyph-2xs')}${escapeHtml(stream.defaultBranch || 'main')}`;
    r.ageMeta.textContent = stream.paused
      ? `+${stream.pausedBuffer.length}`
      : formatRelativeTime(m.lastActivityAt, nowMs);
    r.ageMeta.classList.toggle('is-buffered', stream.paused && stream.pausedBuffer.length > 0);

    // Bi-directional vertical bars: green UP = event size, red DOWN = latency
    const alignedBars = store.getAlignedTelemetryBars(stream, nowMs);
    const sparkSig = alignedBars.map((b) => `${b.sizeBytes}:${b.latencyMs}`).join(',');
    if (sparkSig !== rec.lastSparkSig) {
      rec.lastSparkSig = sparkSig;
      r.spark.innerHTML = buildBiDirectionalBarSvg(alignedBars, 24);
      r.spark.title = 'Upwards green bars: event size (bytes) · Downwards red bars: ingest latency (ms)';
    }
    const avgLat = store.getStreamAvgLatencyMs(stream);
    r.velNum.textContent = `${m.eventsPerMinute}/m · ${formatBytes(m.totalBytes)} · ${avgLat}ms`;

    // Category spectrum bar + ultra-compact harness telemetry (no pills!)
    const harnesses = Object.entries(m.harnesses || {})
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 3);
    const usageSig = `${JSON.stringify(m.eventCountsByCategory)}|${harnesses.map(([h, i]) => `${h}:${i.count}`).join(',')}`;
    if (usageSig !== rec.lastUsageSig) {
      rec.lastUsageSig = usageSig;
      r.usage.innerHTML = renderUsageBarHtml(m.eventCountsByCategory);
      r.harnesses.textContent = harnesses.length
        ? harnesses.map(([h, i]) => `${shortHarnessCode(h)}·${i.count}`).join('  ')
        : '—';
      r.harnesses.title = harnesses.length
        ? harnesses.map(([h, i]) => `${h}: ${i.count}`).join(' · ')
        : 'No harness telemetry yet';
    }

    // Minimal glyph intelligence counters (no verbose labels, no pills!)
    const bestKpi =
      m.officerKpis?.security ?? m.officerKpis?.engineering ?? m.officerKpis?.bridge ?? null;
    const intelHtml = `
      <span class="ig" title="Lessons captured (${m.lessonsCount})">${svgGlyph('spark', 'glyph glyph-2xs')}${m.lessonsCount}</span>
      <span class="ig" title="Directives issued (${m.directivesCount})">${svgGlyph('diamond', 'glyph glyph-2xs')}${m.directivesCount}</span>
      <span class="ig${m.openIssuesCount > 0 ? ' ig-warn' : ''}" title="Open issues (${m.openIssuesCount})">${svgGlyph('alert', 'glyph glyph-2xs')}${m.openIssuesCount}</span>
      ${bestKpi !== null ? `<span class="ig ig-good" title="Latest Officer KPI (${bestKpi})">${svgGlyph('target', 'glyph glyph-2xs')}${bestKpi}</span>` : ''}
    `;
    if (r.intel.dataset.sig !== intelHtml) {
      r.intel.dataset.sig = intelHtml;
      r.intel.innerHTML = intelHtml;
    }

    // Chain integrity glyph
    const chainOk = m.chainIntegrity === 'verified' || m.chainIntegrity === 'empty';
    r.chainGlyph.className = `chain-glyph chain-${m.chainIntegrity}`;
    r.chainGlyph.title = chainStatusLabel(m.chainIntegrity);
    r.chainGlyph.innerHTML = svgGlyph(chainOk ? 'shieldCheck' : 'alert', 'glyph glyph-xs');

    // Icon-only actions
    r.pauseBtn.innerHTML = svgGlyph(stream.paused ? 'play' : 'pause', 'glyph glyph-xs');
    r.pauseBtn.classList.toggle('is-active', stream.paused);
    r.pauseBtn.title = stream.paused
      ? `Resume stream (${stream.pausedBuffer.length} buffered)`
      : 'Freeze stream locally (non-blocking)';

    r.focusBtn.classList.toggle('is-active', store.focusedRepoId === stream.repoId);

    // Highlight arrival pulse ONLY when FX toggle is ON (default OFF!)
    if (
      store.highlightEffectsEnabled &&
      !stream.paused &&
      stream.lastArrivalSeq > rec.lastPulsedSeq &&
      rec.lastPulsedSeq !== 0
    ) {
      rec.el.classList.remove('pulse-hit');
      void rec.el.offsetWidth;
      rec.el.classList.add('pulse-hit');
    }
    rec.lastPulsedSeq = stream.lastArrivalSeq;
  }

  patchAllRollups(view) {
    for (const bucket of view.buckets) {
      const bRec = this.bucketCache.get(bucket.key);
      if (bRec) {
        const collapsed = bRec.el.classList.contains('is-collapsed');
        this._patchBucketHeader(bRec, bucket, collapsed);
      }
      if (Array.isArray(bucket.subgroups)) {
        for (const sg of bucket.subgroups) {
          const sgRec = this.subgroupCache.get(sg.groupId);
          if (sgRec) {
            sgRec.refs.rollup.textContent = `${sg.rollup.totalEvents} · ${sg.rollup.eventsPerMinute}/m · ${formatBytes(sg.rollup.totalBytes)}`;
          }
        }
      }
    }
  }

  patchStreamRowById(stream, store, nowMs) {
    const rec = this.streamRowCache.get(stream.repoId);
    if (rec && rec.el.isConnected) {
      this._patchStreamMatrixRow(rec, stream, store, nowMs);
    }
  }

  patchRelativeClocks(store, nowMs) {
    for (const [repoId, rec] of this.streamRowCache.entries()) {
      if (!rec.el.isConnected) continue;
      const stream = store.streamsById.get(repoId);
      if (!stream || stream.paused) continue;
      const status = computeActivityStatus(stream.displayMetrics.lastActivityAt, nowMs);
      rec.refs.ageMeta.textContent = formatRelativeTime(stream.displayMetrics.lastActivityAt, nowMs);
      rec.refs.beacon.className = `beacon-dot status-${status}`;
    }
  }

  // ---- On-Demand Utility Blade: Live SSE Wire & Live Audit Journal ----

  renderWire(store, fullReset) {
    const pauseBtn = $('wire-pause-btn');
    const countLabel = $('wire-count-label');
    const list = $('sse-wire-list');

    if (store.wirePaused) {
      const q = store.wirePausedQueue.length;
      pauseBtn.textContent = q > 0 ? `+${q}` : 'Resume';
      pauseBtn.classList.add('is-active');
    } else {
      pauseBtn.textContent = 'Pause';
      pauseBtn.classList.remove('is-active');
    }

    const visible = store.wireFrames.filter((f) => store.wireFilter === 'all' || f.kind === store.wireFilter);
    countLabel.textContent = `${visible.length} frames`;

    if (fullReset) {
      this.wireRenderedIds.clear();
      list.innerHTML = '';
    }

    if (visible.length === 0) {
      if (!list.querySelector('.wire-empty')) {
        list.innerHTML = `<div class="dash-empty wire-empty">Listening…</div>`;
      }
      return;
    }
    const empty = list.querySelector('.wire-empty');
    if (empty) empty.remove();

    const unseen = visible.filter((f) => !this.wireRenderedIds.has(f.id));
    for (let i = unseen.length - 1; i >= 0; i--) {
      const f = unseen[i];
      this.wireRenderedIds.add(f.id);
      const item = document.createElement('div');
      const animate = store.highlightEffectsEnabled && this.wireRenderedIds.size > 1;
      item.className = `wire-item${f.repoId ? ' wire-item-clickable' : ''}${animate ? ' tail-enter' : ''}`;
      item.dataset.frameId = f.id;
      const catDot = `<span class="cat-dot cat-${escapeHtml(f.category || 'sync')}" aria-hidden="true"></span>`;
      item.innerHTML = `
        <div class="wire-top">
          <span class="wire-type-wrap">${catDot}<span class="wire-type">${escapeHtml(f.title)}</span></span>
          <span class="wire-seq">#${escapeHtml(f.seq)} · ${formatClockTime(f.timestamp)}</span>
        </div>
        <div class="wire-summary">${escapeHtml(f.summary)}</div>
        <div class="wire-meta"><span>${escapeHtml(f.scope)}</span><span>${escapeHtml(f.meta)}</span></div>
      `;
      if (f.repoId) {
        item.addEventListener('click', () => this.actions.onInspectStream(f.repoId));
      }
      list.insertBefore(item, list.firstChild);
    }

    while (list.children.length > 90) {
      const last = list.lastElementChild;
      if (last?.dataset.frameId) this.wireRenderedIds.delete(last.dataset.frameId);
      last?.remove();
    }
  }

  renderAuditJournal(store, fullReset, nowMs) {
    const list = $('audit-event-list');
    const countMeta = $('audit-count-meta');
    if (countMeta) {
      countMeta.textContent = `${store.auditEvents.length} · ${shortHash(store.bridgeHash, 10)}`;
    }

    if (fullReset) {
      this.auditRenderedSeqs.clear();
      list.innerHTML = '';
    }

    if (store.auditEvents.length === 0) {
      if (!list.querySelector('.audit-empty')) {
        list.innerHTML = `<div class="dash-empty audit-empty">Awaiting journal…</div>`;
      }
      return;
    }
    const empty = list.querySelector('.audit-empty');
    if (empty) empty.remove();

    const unseen = store.auditEvents.filter((e) => !this.auditRenderedSeqs.has(e.globalSeq));
    for (let i = unseen.length - 1; i >= 0; i--) {
      const ev = unseen[i];
      this.auditRenderedSeqs.add(ev.globalSeq);
      const item = document.createElement('div');
      item.className = `wire-item${ev.repoId ? ' wire-item-clickable' : ''}`;
      item.dataset.globalSeq = String(ev.globalSeq);
      item.innerHTML = `
        <div class="wire-top">
          <span class="wire-type">${escapeHtml(ev.type)}</span>
          <span class="wire-seq">#${ev.globalSeq}</span>
        </div>
        <div class="wire-summary"><code>${escapeHtml(ev.actorId)}</code>${ev.repoId ? ` · <code>${escapeHtml(ev.repoId)}</code>` : ''}</div>
        <div class="wire-meta">
          <span>${escapeHtml(shortHash(ev.hash, 14))}</span>
          <span data-audit-ts="${escapeHtml(ev.timestamp)}">${formatRelativeTime(ev.timestamp, nowMs)}</span>
        </div>
      `;
      if (ev.repoId) item.addEventListener('click', () => this.actions.onInspectStream(ev.repoId));
      list.insertBefore(item, list.firstChild);
    }

    while (list.children.length > 80) {
      const last = list.lastElementChild;
      if (last?.dataset.globalSeq) this.auditRenderedSeqs.delete(Number(last.dataset.globalSeq));
      last?.remove();
    }

    list.querySelectorAll('[data-audit-ts]').forEach((el) => {
      el.textContent = formatRelativeTime(el.dataset.auditTs, nowMs);
    });
  }

  renderIntegrityBanner(report) {
    const banner = $('integrity-banner');
    if (!banner) return;
    if (!report) {
      banner.hidden = true;
      return;
    }
    banner.hidden = false;
    banner.className = `integrity-banner ${report.valid ? 'valid' : 'invalid'}`;
    banner.textContent = report.valid
      ? `VERIFIED · ${report.totalEvents} ev · ${report.segmentsChecked} seg · ${shortHash(report.headHash, 14)}`
      : `ERROR · ${(report.errors || []).join('; ')}`;
  }

  // ---- Non-Blocking Stream Inspector Drawer (Build-Once Shell + Incremental Patching) ----

  syncInspector(store, forceRebuild, nowMs) {
    const backdrop = $('inspector-backdrop');
    const drawer = $('inspector-drawer');
    const repoId = store.selectedRepoId;

    if (!repoId) {
      backdrop.classList.remove('is-open');
      backdrop.setAttribute('aria-hidden', 'true');
      drawer.classList.remove('is-open');
      drawer.setAttribute('aria-hidden', 'true');
      drawer.inert = true;
      this.inspectorCache.repoId = null;
      this.inspectorCache.refs = null;
      this.inspectorCache.renderedEventKeys.clear();
      return;
    }

    backdrop.classList.add('is-open');
    backdrop.setAttribute('aria-hidden', 'false');
    drawer.classList.add('is-open');
    drawer.setAttribute('aria-hidden', 'false');
    drawer.inert = false;

    const stream = store.streamsById.get(repoId);
    if (!stream) {
      $('inspector-breadcrumb').textContent = 'Authorization Changed';
      $('inspector-title').textContent = 'Stream Unavailable';
      $('inspector-body').innerHTML = `<p class="muted-note">No read visibility under active principal.</p>`;
      this.inspectorCache.repoId = null;
      this.inspectorCache.refs = null;
      return;
    }

    const authSig = `${stream.effectiveAuthority?.canIngest}:${stream.effectiveAuthority?.canManageMembers}:${stream.effectiveAuthority?.canTransferOwnership}`;
    const needsShellBuild =
      forceRebuild ||
      this.inspectorCache.repoId !== repoId ||
      !this.inspectorCache.refs ||
      this.inspectorCache.lastAuthoritySig !== authSig;

    if (needsShellBuild) {
      this._buildInspectorShell(stream, store);
      this.inspectorCache.lastAuthoritySig = authSig;
    }

    this._patchInspectorLive(stream, store, nowMs);
  }

  _buildInspectorShell(stream, store) {
    const body = $('inspector-body');
    const canIngest = Boolean(stream.effectiveAuthority?.canIngest);
    const canManage = Boolean(stream.effectiveAuthority?.canManageMembers);
    const canTransfer = Boolean(stream.effectiveAuthority?.canTransferOwnership);

    const catOptions = [
      `<option value="all">All</option>`,
      ...CATEGORY_ORDER.map((c) => `<option value="${c}">${CATEGORY_LABELS[c]}</option>`)
    ].join('');

    body.innerHTML = `
      <div class="inspector-action-bar">
        <span class="mono-stat" data-iref="statusText"></span>
        <div style="margin-left:auto;display:flex;gap:0.35rem">
          <button type="button" class="btn btn-xs btn-ghost" data-iref="pauseBtn">Pause</button>
          <button type="button" class="btn btn-xs btn-ghost" data-iref="focusBtn">Target</button>
        </div>
      </div>

      <div class="inspector-block">
        <div class="inspector-grid">
          <div class="mini-stat"><span>Events</span><strong data-iref="totalEvents">0</strong></div>
          <div class="mini-stat"><span>Velocity</span><strong data-iref="velocity">0/m</strong></div>
          <div class="mini-stat"><span>Footprint</span><strong data-iref="storage">0 B</strong></div>
          <div class="mini-stat"><span>Tip Seq</span><strong data-iref="tipSeq">#0</strong></div>
          <div class="mini-stat"><span>Authority</span><strong data-iref="authority">—</strong></div>
          <div class="mini-stat"><span>Chain</span><strong data-iref="chain">—</strong></div>
        </div>
        <div data-iref="sparkline"></div>
        <div data-iref="usageBar"></div>
        <div class="harness-inline mono-stat" data-iref="harnesses"></div>
      </div>

      <div class="inspector-block">
        <div class="inspector-block-head">
          <h4>Event Tail (<span data-iref="tailCount">0</span>)</h4>
          <select class="select-input select-xs" data-iref="catFilter" aria-label="Filter category">${catOptions}</select>
        </div>
        <div class="inspector-tail-list" data-iref="tailList"></div>
      </div>

      <div class="inspector-block">
        <h4>Emit Event</h4>
        ${
          canIngest
            ? `<form id="inspector-emit-form" class="inspector-form">
                <div class="form-row">
                  <select name="type" class="select-input">
                    <option value="lesson.captured">lesson.captured</option>
                    <option value="directive.issued">directive.issued</option>
                    <option value="fs.modified">fs.modified</option>
                    <option value="git.commit">git.commit</option>
                    <option value="chat.turn">chat.turn</option>
                    <option value="crew.consensus">crew.consensus</option>
                    <option value="exec.completed">exec.completed</option>
                    <option value="officer.kpi.measured">officer.kpi.measured</option>
                  </select>
                  <input name="harness" class="text-input" value="antigravity" placeholder="harness" required />
                </div>
                <input name="summary" class="text-input" placeholder="Event summary (preserved across live SSE updates)…" required />
                <div class="inspector-feedback" data-iref="emitFeedback" hidden></div>
                <button type="submit" class="btn btn-accent">Ingest (202)</button>
              </form>`
            : `<div class="muted-note">Read-only principal.</div>`
        }
      </div>

      <div class="inspector-block">
        <h4>Roles</h4>
        <div class="sector-roles" data-iref="roleRoster"></div>
        ${
          canManage
            ? `<form id="inspector-role-form" class="form-row" style="margin-top:0.35rem">
                <input name="principalId" class="text-input" placeholder="user:name" required />
                <div style="display:flex;gap:0.3rem">
                  <select name="role" class="select-input"><option value="reader">Reader</option><option value="owner">Owner</option></select>
                  <button type="submit" class="btn btn-subtle">Grant</button>
                </div>
              </form>
              <div class="inspector-feedback" data-iref="roleFeedback" hidden></div>`
            : ''
        }
        ${
          canTransfer
            ? `<form id="inspector-transfer-form" class="form-row" style="margin-top:0.35rem">
                <input name="newOwnerId" class="text-input" placeholder="Transfer owner to user:..." required />
                <button type="submit" class="btn btn-ghost">Transfer</button>
              </form>`
            : ''
        }
      </div>
    `;

    const q = (k) => body.querySelector(`[data-iref="${k}"]`);
    const refs = {
      statusText: q('statusText'),
      pauseBtn: q('pauseBtn'),
      focusBtn: q('focusBtn'),
      totalEvents: q('totalEvents'),
      velocity: q('velocity'),
      storage: q('storage'),
      tipSeq: q('tipSeq'),
      authority: q('authority'),
      chain: q('chain'),
      sparkline: q('sparkline'),
      usageBar: q('usageBar'),
      harnesses: q('harnesses'),
      tailCount: q('tailCount'),
      catFilter: q('catFilter'),
      tailList: q('tailList'),
      roleRoster: q('roleRoster'),
      emitFeedback: q('emitFeedback'),
      roleFeedback: q('roleFeedback')
    };

    refs.pauseBtn.addEventListener('click', () => this.actions.onToggleStreamPause(stream.repoId));
    refs.focusBtn.addEventListener('click', () => this.actions.onFocusStream(stream.repoId));
    refs.catFilter.value = store.inspectorCategoryFilter;
    refs.catFilter.addEventListener('change', (e) => this.actions.onInspectorCategoryChange(e.target.value));

    const emitForm = body.querySelector('#inspector-emit-form');
    if (emitForm) {
      emitForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(emitForm);
        const res = await this.actions.onEmitStreamEvent(stream.repoId, {
          type: String(fd.get('type') || 'lesson.captured'),
          harness: String(fd.get('harness') || 'antigravity'),
          summary: String(fd.get('summary') || '')
        });
        if (refs.emitFeedback) {
          refs.emitFeedback.hidden = false;
          refs.emitFeedback.className = `inspector-feedback ${res.ok ? 'ok' : 'err'}`;
          refs.emitFeedback.textContent = res.message;
        }
        if (res.ok) emitForm.querySelector('[name="summary"]').value = '';
      });
    }

    const roleForm = body.querySelector('#inspector-role-form');
    if (roleForm) {
      roleForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(roleForm);
        const res = await this.actions.onGrantRepoRole(
          stream.repoId,
          String(fd.get('principalId') || '').trim(),
          String(fd.get('role') || 'reader')
        );
        if (refs.roleFeedback) {
          refs.roleFeedback.hidden = false;
          refs.roleFeedback.className = `inspector-feedback ${res.ok ? 'ok' : 'err'}`;
          refs.roleFeedback.textContent = res.message;
        }
        if (res.ok) roleForm.reset();
      });
    }

    const transferForm = body.querySelector('#inspector-transfer-form');
    if (transferForm) {
      transferForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(transferForm);
        const res = await this.actions.onTransferRepoOwnership(
          stream.repoId,
          String(fd.get('newOwnerId') || '').trim()
        );
        if (refs.roleFeedback) {
          refs.roleFeedback.hidden = false;
          refs.roleFeedback.className = `inspector-feedback ${res.ok ? 'ok' : 'err'}`;
          refs.roleFeedback.textContent = res.message;
        }
        if (res.ok) transferForm.reset();
      });
    }

    this.inspectorCache.repoId = stream.repoId;
    this.inspectorCache.refs = refs;
    this.inspectorCache.renderedEventKeys.clear();
    this.inspectorCache.lastFilter = store.inspectorCategoryFilter;
    this.inspectorCache.lastRoleSig = '';
  }

  _patchInspectorLive(stream, store, nowMs) {
    const refs = this.inspectorCache.refs;
    if (!refs) return;
    const m = stream.displayMetrics;
    const status = computeActivityStatus(m.lastActivityAt, nowMs);

    $('inspector-breadcrumb').textContent = `${stream.tenantName} / ${stream.groupName} · ${stream.ownerDisplayName}`;
    $('inspector-title').textContent = stream.name;

    refs.statusText.textContent = stream.paused
      ? `PAUSED (+${stream.pausedBuffer.length} queued)`
      : `${status.toUpperCase()} · ${formatRelativeTime(m.lastActivityAt, nowMs)}`;
    refs.pauseBtn.textContent = stream.paused ? `Resume (+${stream.pausedBuffer.length})` : 'Pause';
    refs.pauseBtn.classList.toggle('is-active', stream.paused);
    refs.focusBtn.classList.toggle('is-active', store.focusedRepoId === stream.repoId);

    refs.totalEvents.textContent = m.totalEvents.toLocaleString();
    refs.velocity.textContent = `${m.eventsPerMinute}/m`;
    refs.storage.textContent = formatBytes(m.totalBytes);
    refs.tipSeq.textContent = `#${m.lastSourceSeq}`;
    refs.authority.textContent = stream.effectiveAuthority?.highestRoleLabel || 'Reader';
    refs.chain.textContent = chainStatusLabel(m.chainIntegrity);
    refs.chain.className = `chain-${m.chainIntegrity}`;

    const alignedBars = store.getAlignedTelemetryBars(stream, nowMs);
    refs.sparkline.innerHTML = buildBiDirectionalBarSvg(alignedBars, 36);
    refs.usageBar.innerHTML = renderUsageBarHtml(m.eventCountsByCategory);
    const harnesses = Object.entries(m.harnesses || {}).sort((a, b) => b[1].count - a[1].count);
    refs.harnesses.textContent = harnesses.length
      ? harnesses.map(([h, i]) => `${h}:${i.count}`).join('  ')
      : '—';

    const roleSig = JSON.stringify(stream.members || {});
    if (roleSig !== this.inspectorCache.lastRoleSig) {
      this.inspectorCache.lastRoleSig = roleSig;
      refs.roleRoster.innerHTML = renderCompactRoleGlyphsHtml(stream.members);
    }

    const catFilter = store.inspectorCategoryFilter || 'all';
    if (refs.catFilter.value !== catFilter) refs.catFilter.value = catFilter;
    if (this.inspectorCache.lastFilter !== catFilter) {
      this.inspectorCache.lastFilter = catFilter;
      this.inspectorCache.renderedEventKeys.clear();
      refs.tailList.innerHTML = '';
    }

    const filtered = (stream.displayEvents || []).filter(
      (ev) => catFilter === 'all' || ev.category === catFilter
    );
    refs.tailCount.textContent = String(filtered.length);

    if (filtered.length === 0) {
      if (!refs.tailList.querySelector('.tail-empty')) {
        refs.tailList.innerHTML = `<div class="muted-note tail-empty" style="padding:0.75rem">No events.</div>`;
      }
      return;
    }
    const empty = refs.tailList.querySelector('.tail-empty');
    if (empty) empty.remove();

    const hadExisting = this.inspectorCache.renderedEventKeys.size > 0;
    for (const ev of filtered) {
      const key = `${ev.bridgeSeq}:${ev.sourceSeq}`;
      if (this.inspectorCache.renderedEventKeys.has(key)) continue;
      this.inspectorCache.renderedEventKeys.add(key);

      const det = document.createElement('details');
      const animate = store.highlightEffectsEnabled && hadExisting;
      det.className = `inspector-event-card${animate ? ' tail-enter' : ''}`;
      det.dataset.eventKey = key;
      const pathsHtml = (ev.affectedPaths || []).map((p) => `<code>${escapeHtml(p)}</code>`).join(', ');
      const pt = ev.promptTrace && typeof ev.promptTrace === 'object' ? ev.promptTrace : null;
      const promptBlocksHtml = pt
        ? `<div class="prompt-trace-wrap">
            ${pt.model ? `<div class="detail-kv"><span>Model</span><code>${escapeHtml(pt.model)}${typeof pt.latencyMs === 'number' ? ` · ${pt.latencyMs}ms` : ''}</code></div>` : ''}
            ${pt.input ? `<div class="prompt-trace-block prompt-trace-input"><div class="prompt-trace-label">Input</div><pre class="prompt-trace-pre">${escapeHtml(pt.input)}</pre></div>` : ''}
            ${pt.inference ? `<div class="prompt-trace-block prompt-trace-inference"><div class="prompt-trace-label">Inference (Thinking)</div><pre class="prompt-trace-pre">${escapeHtml(pt.inference)}</pre></div>` : ''}
            ${pt.output ? `<div class="prompt-trace-block prompt-trace-output"><div class="prompt-trace-label">Output</div><pre class="prompt-trace-pre">${escapeHtml(pt.output)}</pre></div>` : ''}
          </div>`
        : '';

      det.innerHTML = `
        <summary class="inspector-event-summary">
          <div class="wire-top">
            <span class="wire-type-wrap">
              <span class="cat-dot cat-${escapeHtml(ev.category || 'workspace')}"></span>
              <span class="wire-type">${escapeHtml(ev.type)}</span>
              ${pt ? '<span class="prompt-trace-pill">PROMPT</span>' : ''}
            </span>
            <span class="wire-seq">#${ev.sourceSeq} · ${formatBytes(ev.totalBytes)} · ${formatClockTime(ev.ingestedAt)}</span>
          </div>
          <div class="wire-summary">${escapeHtml(ev.summary)}</div>
          <div class="wire-meta">
            <span>${escapeHtml(ev.harness)} · ${escapeHtml(ev.actor?.id || '?')}</span>
            <span class="chain-${escapeHtml(ev.chainStatus)}">${escapeHtml(shortHash(ev.sourceHash, 12))}</span>
          </div>
        </summary>
        <div class="inspector-event-detail">
          <div class="detail-kv"><span>Bridge Seq</span><code>#${ev.bridgeSeq}</code></div>
          <div class="detail-kv"><span>Session</span><code>${escapeHtml(ev.sessionId)}</code></div>
          <div class="detail-kv"><span>Source Hash</span><code>${escapeHtml(ev.sourceHash)}</code></div>
          <div class="detail-kv"><span>Prev Hash</span><code>${escapeHtml(ev.sourcePrevHash)}</code></div>
          <div class="detail-kv"><span>Chain</span><code class="chain-${escapeHtml(ev.chainStatus)}">${escapeHtml(ev.chainStatus)}</code></div>
          ${pathsHtml ? `<div class="detail-kv"><span>Paths</span><span>${pathsHtml}</span></div>` : ''}
          ${promptBlocksHtml}
        </div>
      `;
      refs.tailList.insertBefore(det, refs.tailList.firstChild);
    }

    while (refs.tailList.children.length > 100) {
      const last = refs.tailList.lastElementChild;
      if (last?.dataset.eventKey) this.inspectorCache.renderedEventKeys.delete(last.dataset.eventKey);
      last?.remove();
    }
  }

  // ---- Signature-Checked Selector Sync ----

  _updateSelectIfChanged(id, optionsHtml, selectedValue) {
    const el = $(id);
    if (!el) return;
    if (this.selectorSignatures.get(id) !== optionsHtml) {
      this.selectorSignatures.set(id, optionsHtml);
      el.innerHTML = optionsHtml;
    }
    if (selectedValue !== undefined && el.value !== selectedValue) {
      el.value = selectedValue;
    }
  }

  syncSelectors(store) {
    const principals = Array.from(store.principalsById.values()).sort((a, b) =>
      a.principalId.localeCompare(b.principalId)
    );
    const principalOpts = [
      `<option value="system:admin">System Admin</option>`,
      ...principals.map((p) => {
        const label = DEMO_ROLE_HINTS[p.principalId] || p.displayName;
        return `<option value="${escapeHtml(p.principalId)}">${escapeHtml(label)}</option>`;
      })
    ].join('');
    this._updateSelectIfChanged('principal-select', principalOpts, store.actor?.principalId);

    const activeTenants = Array.from(store.tenantsById.values())
      .filter((t) => t.status === 'active')
      .sort((a, b) => a.name.localeCompare(b.name));
    const tenantOpts = activeTenants
      .map((t) => `<option value="${escapeHtml(t.tenantId)}">${escapeHtml(t.name)}</option>`)
      .join('');
    this._updateSelectIfChanged('filter-tenant', `<option value="">All Tenants</option>${tenantOpts}`, store.tenantFilter);
    this._updateSelectIfChanged('cmd-group-tenant', `<option value="">Select Tenant…</option>${tenantOpts}`);

    const allActiveGroups = Array.from(store.groupsById.values())
      .filter((g) => g.status === 'active')
      .sort((a, b) => a.name.localeCompare(b.name));
    const fmtG = (g) => {
      const tName = store.tenantsById.get(g.tenantId)?.name || g.tenantId;
      return `<option value="${escapeHtml(g.groupId)}">${escapeHtml(tName)} / ${escapeHtml(g.name)}</option>`;
    };
    const allGroupOpts = allActiveGroups.map(fmtG).join('');
    this._updateSelectIfChanged('cmd-repo-group', `<option value="">Select Group…</option>${allGroupOpts}`);
    this._updateSelectIfChanged('cmd-role-group', `<option value="">Select Group…</option>${allGroupOpts}`);

    const allStreams = Array.from(store.streamsById.values()).sort((a, b) => a.name.localeCompare(b.name));
    const repoOpts = allStreams
      .map((s) => `<option value="${escapeHtml(s.repoId)}">${escapeHtml(s.tenantName)} / ${escapeHtml(s.name)}</option>`)
      .join('');
    this._updateSelectIfChanged('cmd-role-repo', `<option value="">Select Repo…</option>${repoOpts}`);
  }
}
