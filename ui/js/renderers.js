import {
  CATEGORY_LABELS,
  CATEGORY_ORDER,
  DEMO_ROLE_HINTS,
  buildSparklineSvg,
  chainStatusLabel,
  escapeHtml,
  formatBytes,
  formatClockTime,
  formatRelativeTime,
  renderRoleRosterHtml,
  renderUsageBarHtml,
  shortHash
} from './formatters.js';
import { computeActivityStatus } from './stream-store.js';

const $ = (id) => document.getElementById(id);

export class BridgeRenderer {
  constructor(actions) {
    this.actions = actions;

    // Keyed DOM caches for non-destructive incremental patching
    this.deckStreamCache = new Map(); // repoId -> { el, refs, lastTailKey, lastPulsedSeq, lastSparkSig, lastUsageSig }
    this.wallStreamCache = new Map(); // repoId -> { el, refs, lastTopKey, lastFilter, lastPulsedSeq, lastSparkSig }
    this.pinStreamCache = new Map(); // repoId -> { el, refs, lastTopKey, lastPulsedSeq }
    this.bucketCache = new Map(); // bucketKey -> { el, refs, roleSig }
    this.subgroupCache = new Map(); // groupId -> { el, refs, roleSig }

    // Wire & Audit incremental DOM tracking
    this.wireRenderedIds = new Set();
    this.auditRenderedSeqs = new Set();

    // Inspector build-once shell cache (preserves user typing across live SSE updates!)
    this.inspectorCache = {
      repoId: null,
      refs: null,
      renderedEventKeys: new Set(),
      lastFilter: 'all',
      lastRoleSig: '',
      lastAuthoritySig: ''
    };

    // Selector signature cache (prevents rewriting <select> while user interacts with it)
    this.selectorSignatures = new Map();
    this.lastRenderedViewMode = null;
    this.lastGlobalSparkSig = '';
  }

  resetCaches() {
    this.deckStreamCache.clear();
    this.wallStreamCache.clear();
    this.pinStreamCache.clear();
    this.bucketCache.clear();
    this.subgroupCache.clear();
    this.wireRenderedIds.clear();
    this.auditRenderedSeqs.clear();
    this.selectorSignatures.clear();
    this.lastRenderedViewMode = null;
    this.lastGlobalSparkSig = '';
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
      dirty.telemetry || dirty.structure || dirty.rollups || dirty.clock
        ? store.computeView(nowMs)
        : null;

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
      this.renderTelemetrySummary(view, store);
    }

    if (dirty.pinned || dirty.clock || dirty.dirtyRepoIds.size > 0) {
      this.renderPinnedStrip(store, nowMs);
    }

    if (dirty.structure && view) {
      this.reconcileWorkspace(view, store, nowMs);
    } else {
      if (dirty.rollups && view) {
        this.patchAllRollups(view);
      }
      if (dirty.dirtyRepoIds.size > 0) {
        for (const repoId of dirty.dirtyRepoIds) {
          const stream = store.streamsById.get(repoId);
          if (stream) {
            this.patchStreamEverywhere(stream, store, nowMs);
          }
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

  // ---- SSE Transport Strip & Diagnostics Drawer ----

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
      label.textContent = 'SSE Live';
      if (authBanner) authBanner.hidden = true;
    } else if (tm.state === 'unauthorized') {
      dot.className = 'status-dot error';
      label.textContent = 'Auth Required';
      if (authBanner) {
        authBanner.hidden = false;
        authBannerMsg.textContent =
          tm.lastErrorDetail || 'Provide a valid Bearer token to connect to the SSE stream.';
      }
    } else if (tm.state === 'reconnecting') {
      dot.className = 'status-dot error';
      label.textContent = 'SSE Reconnecting…';
    } else if (tm.state === 'connecting') {
      dot.className = 'status-dot';
      label.textContent = 'Connecting SSE…';
    } else {
      dot.className = 'status-dot';
      label.textContent = 'SSE Disconnected';
    }

    seqStat.textContent = `seq #${store.bridgeSeq}`;
    if (fpsStat) fpsStat.textContent = `${tm.framesPerSecond.toFixed(1)} f/s`;
    lagStat.textContent = `lag ${Number(tm.serverEventLoopLagMs || 0).toFixed(1)}ms`;

    // Update diagnostics panel fields (always cheap text updates)
    const setDiag = (id, val) => {
      const el = $(id);
      if (el && el.textContent !== val) el.textContent = val;
    };
    setDiag('diag-state', tm.state.toUpperCase());
    setDiag('diag-cursor', `#${tm.lastEventId || store.bridgeSeq}`);
    setDiag('diag-frames', `${tm.framesReceived.toLocaleString()} (${tm.framesPerSecond.toFixed(1)}/s)`);
    setDiag('diag-raf', `${store.lastFrameRenderMs.toFixed(2)} ms`);
    setDiag('diag-lag', `${Number(tm.serverEventLoopLagMs || 0).toFixed(1)} ms`);
    setDiag('diag-clients', String(tm.serverActiveClients || 1));
    setDiag('diag-dropped', `${tm.serverDroppedFrames} dropped · ${tm.resyncCount} resync`);
    setDiag('diag-queue', String(tm.serverWriteQueueDepth || 0));
    setDiag('diag-rest-reads', `${tm.restReadCount} REST reads`);
    setDiag(
      'diag-last-frame',
      tm.lastFrameAtMs ? formatRelativeTime(new Date(tm.lastFrameAtMs).toISOString(), nowMs) : 'awaiting'
    );
  }

  renderRuntimeControls(store) {
    const switcherWrap = $('principal-switcher-wrap');
    const simControls = $('sim-controls');
    const simToggle = $('sim-toggle-btn');

    if (switcherWrap) {
      switcherWrap.hidden = !store.server.devHeaderAuth;
    }
    if (simControls) {
      simControls.hidden = !store.server.simulatorAvailable;
    }
    if (simToggle) {
      simToggle.textContent = store.server.simulatorRunning ? 'Pause Feed' : 'Resume Feed';
      simToggle.setAttribute('aria-pressed', String(!store.server.simulatorRunning));
    }
  }

  // ---- Telemetry Summary Bar ----

  renderTelemetrySummary(view, store) {
    const t = view.totals;
    $('stat-streams').textContent = String(t.streamCount);
    $('stat-hot-streams').textContent = `${t.hotStreamCount} hot · ${t.activeStreamCount} active`;
    $('stat-events').textContent = t.totalEvents.toLocaleString();
    $('stat-velocity').textContent = `${t.eventsPerMinute} ev/min`;
    $('stat-bytes').textContent = formatBytes(t.totalBytes);
    $('stat-bytes-rate').textContent = `${formatBytes(t.bytesPerMinute)}/min`;
    $('stat-topology').textContent = `${t.tenantCount}T / ${t.groupCount}G / ${t.ownerCount}O`;
    const pct = t.streamCount > 0 ? Math.round((t.verifiedChainCount / t.streamCount) * 100) : 100;
    $('stat-verified').textContent = `${pct}% chain verified`;
    $('journal-seq-stat').textContent = `seq #${store.bridgeSeq}`;

    const sparkSig = t.growthSeries.map((b) => b.events).join(',');
    if (sparkSig !== this.lastGlobalSparkSig) {
      this.lastGlobalSparkSig = sparkSig;
      $('global-sparkline').innerHTML = buildSparklineSvg(t.growthSeries, 'var(--accent-emerald)', 34);
    }
  }

  // ---- Pinned Side-by-Side Live Strip (visible in Deck mode when >= 1 stream pinned) ----

  renderPinnedStrip(store, nowMs) {
    const section = $('pinned-strip-section');
    const grid = $('pinned-strip-grid');
    if (!section || !grid) return;

    const pinned = store.viewMode === 'deck' ? store.getPinnedStreams() : [];
    if (pinned.length === 0) {
      section.hidden = true;
      if (this.pinStreamCache.size > 0) {
        for (const rec of this.pinStreamCache.values()) {
          rec.el.remove();
        }
        this.pinStreamCache.clear();
      }
      return;
    }

    section.hidden = false;
    $('pinned-count-badge').textContent = `${pinned.length} pinned`;

    const activeIds = new Set(pinned.map((s) => s.repoId));
    // Remove unpinned nodes
    for (const [id, rec] of this.pinStreamCache.entries()) {
      if (!activeIds.has(id)) {
        rec.el.remove();
        this.pinStreamCache.delete(id);
      }
    }

    pinned.forEach((stream, idx) => {
      let rec = this.pinStreamCache.get(stream.repoId);
      if (!rec) {
        rec = this._createWallStreamCard(stream, true);
        this.pinStreamCache.set(stream.repoId, rec);
      }
      this._patchWallStreamCard(rec, stream, store, nowMs, true);
      const currentAtIdx = grid.children[idx];
      if (currentAtIdx !== rec.el) {
        grid.insertBefore(rec.el, currentAtIdx || null);
      }
    });
  }

  // ---- Main Workspace Reconciler (Grouped Deck vs Live Stream Wall) ----

  reconcileWorkspace(view, store, nowMs) {
    const container = $('buckets-container');

    if (!store.hydrated) {
      container.innerHTML = `<div class="empty-state">Connecting to Number One Bridge SSE stream…</div>`;
      return;
    }

    if (view.visibleStreams.length === 0 && view.buckets.length === 0) {
      container.className = 'buckets-stack';
      container.innerHTML = `
        <div class="empty-state">
          No visible Number One streams for principal <code>${escapeHtml(store.actor?.principalId || 'active')}</code> with current filters.
        </div>
      `;
      this.lastRenderedViewMode = null;
      return;
    }

    if (store.viewMode === 'wall') {
      this._reconcileWallView(container, view, store, nowMs);
    } else {
      this._reconcileDeckView(container, view, store, nowMs);
    }
  }

  _reconcileWallView(container, view, store, nowMs) {
    if (this.lastRenderedViewMode !== 'wall') {
      container.innerHTML = '';
      container.className = 'stream-wall-grid';
      this.lastRenderedViewMode = 'wall';
    }

    if (view.visibleStreams.length === 0) {
      container.innerHTML = `<div class="empty-state" style="grid-column:1/-1">No streams match the current filter.</div>`;
      this.lastRenderedViewMode = null;
      return;
    }

    const activeIds = new Set(view.visibleStreams.map((s) => s.repoId));
    for (const [id, rec] of this.wallStreamCache.entries()) {
      if (!activeIds.has(id)) {
        rec.el.remove();
        this.wallStreamCache.delete(id);
      }
    }

    view.visibleStreams.forEach((stream, idx) => {
      let rec = this.wallStreamCache.get(stream.repoId);
      if (!rec) {
        rec = this._createWallStreamCard(stream, false);
        this.wallStreamCache.set(stream.repoId, rec);
      }
      this._patchWallStreamCard(rec, stream, store, nowMs, false);
      const currentAtIdx = container.children[idx];
      if (currentAtIdx !== rec.el) {
        container.insertBefore(rec.el, currentAtIdx || null);
      }
    });
  }

  _reconcileDeckView(container, view, store, nowMs) {
    if (this.lastRenderedViewMode !== 'deck') {
      container.innerHTML = '';
      container.className = 'buckets-stack';
      this.lastRenderedViewMode = 'deck';
    }

    const kindLabel =
      view.groupBy === 'tenant' ? 'TENANT CONTAINER' : view.groupBy === 'group' ? 'GROUP' : 'STREAM OWNER';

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
        bRec = this._createBucketElement(bucket, kindLabel);
        this.bucketCache.set(bucket.key, bRec);
      }
      this._patchBucketHeader(bRec, bucket, kindLabel, store.collapsedBuckets.has(bucket.key));

      const body = bRec.refs.body;
      const collapsed = store.collapsedBuckets.has(bucket.key);
      body.hidden = collapsed;

      if (!collapsed) {
        if (view.groupBy === 'tenant' && Array.isArray(bucket.subgroups)) {
          // Reconcile nested subgroups
          this._reconcileSubgroups(body, bucket.subgroups, store, nowMs);
        } else {
          // Flat bucket: optional role roster + streams list
          this._reconcileFlatBucketBody(body, bucket, store, nowMs);
        }
      }

      const currentAtIdx = container.children[bIdx];
      if (currentAtIdx !== bRec.el) {
        container.insertBefore(bRec.el, currentAtIdx || null);
      }
    });
  }

  _createBucketElement(bucket, kindLabel) {
    const section = document.createElement('section');
    section.className = 'bucket-section';
    section.dataset.bucketKey = bucket.key;
    section.innerHTML = `
      <div class="bucket-header">
        <div class="bucket-title-wrap">
          <button type="button" class="bucket-collapse-btn" aria-expanded="true" title="Collapse or expand bucket">
            <span class="collapse-chevron" aria-hidden="true">▾</span>
          </button>
          <div>
            <span class="bucket-kind-tag" data-ref="kind">${escapeHtml(kindLabel)}</span>
            <h2 class="bucket-title" data-ref="title"></h2>
            <p class="bucket-subtitle" data-ref="subtitle"></p>
          </div>
        </div>
        <div class="bucket-rollups">
          <div class="rollup-item"><span class="rollup-num" data-ref="rStreams">0</span><span class="rollup-lbl">Streams</span></div>
          <div class="rollup-item"><span class="rollup-num" data-ref="rEvents">0</span><span class="rollup-lbl">Events</span></div>
          <div class="rollup-item"><span class="rollup-num" data-ref="rVelocity">0/m</span><span class="rollup-lbl">Velocity</span></div>
          <div class="rollup-item"><span class="rollup-num" data-ref="rBytes">0 B</span><span class="rollup-lbl">Growth</span></div>
        </div>
      </div>
      <div class="bucket-body" data-ref="body"></div>
    `;

    const collapseBtn = section.querySelector('.bucket-collapse-btn');
    collapseBtn.addEventListener('click', () => {
      this.actions.onToggleBucketCollapse(bucket.key);
    });

    const refs = {
      collapseBtn,
      chevron: section.querySelector('.collapse-chevron'),
      kind: section.querySelector('[data-ref="kind"]'),
      title: section.querySelector('[data-ref="title"]'),
      subtitle: section.querySelector('[data-ref="subtitle"]'),
      rStreams: section.querySelector('[data-ref="rStreams"]'),
      rEvents: section.querySelector('[data-ref="rEvents"]'),
      rVelocity: section.querySelector('[data-ref="rVelocity"]'),
      rBytes: section.querySelector('[data-ref="rBytes"]'),
      body: section.querySelector('[data-ref="body"]')
    };

    return { el: section, refs, roleSig: '' };
  }

  _patchBucketHeader(bRec, bucket, kindLabel, collapsed) {
    const r = bucket.rollup;
    bRec.refs.kind.textContent = kindLabel;
    bRec.refs.title.textContent = bucket.label;
    bRec.refs.subtitle.textContent = bucket.subtitle;
    bRec.refs.rStreams.textContent = String(r.streamCount);
    bRec.refs.rEvents.textContent = r.totalEvents.toLocaleString();
    bRec.refs.rVelocity.textContent = `${r.eventsPerMinute}/m`;
    bRec.refs.rBytes.textContent = formatBytes(r.totalBytes);
    bRec.refs.collapseBtn.setAttribute('aria-expanded', String(!collapsed));
    bRec.refs.chevron.textContent = collapsed ? '▸' : '▾';
  }

  _reconcileSubgroups(body, subgroups, store, nowMs) {
    // Clear non-subgroup children if switched from flat view
    if (body.dataset.layout !== 'subgroups') {
      body.innerHTML = '';
      body.dataset.layout = 'subgroups';
    }

    const activeGroupIds = new Set(subgroups.map((sg) => sg.groupId));
    for (const child of Array.from(body.children)) {
      if (!activeGroupIds.has(child.dataset.groupId)) {
        child.remove();
      }
    }

    subgroups.forEach((sg, idx) => {
      let sgRec = this.subgroupCache.get(sg.groupId);
      if (!sgRec) {
        sgRec = this._createSubgroupElement(sg);
        this.subgroupCache.set(sg.groupId, sgRec);
      }
      this._patchSubgroup(sgRec, sg, store, nowMs);
      const currentAtIdx = body.children[idx];
      if (currentAtIdx !== sgRec.el) {
        body.insertBefore(sgRec.el, currentAtIdx || null);
      }
    });
  }

  _createSubgroupElement(sg) {
    const div = document.createElement('div');
    div.className = 'subgroup-block';
    div.dataset.groupId = sg.groupId;
    div.innerHTML = `
      <div class="subgroup-header">
        <div class="subgroup-title">
          <span data-ref="name"></span>
          <span class="subgroup-slug" data-ref="slug"></span>
        </div>
        <div class="mono-stat subgroup-rollup" data-ref="rollup"></div>
      </div>
      <div class="role-roster" data-ref="roles"></div>
      <div class="streams-list" data-ref="streams"></div>
    `;
    return {
      el: div,
      refs: {
        name: div.querySelector('[data-ref="name"]'),
        slug: div.querySelector('[data-ref="slug"]'),
        rollup: div.querySelector('[data-ref="rollup"]'),
        roles: div.querySelector('[data-ref="roles"]'),
        streams: div.querySelector('[data-ref="streams"]')
      },
      roleSig: ''
    };
  }

  _patchSubgroup(sgRec, sg, store, nowMs) {
    sgRec.refs.name.textContent = sg.name;
    sgRec.refs.slug.textContent = sg.slug;
    sgRec.refs.rollup.textContent = `${sg.rollup.streamCount} streams · ${sg.rollup.totalEvents.toLocaleString()} ev · ${sg.rollup.eventsPerMinute}/m · ${formatBytes(sg.rollup.totalBytes)}`;

    const roleSig = JSON.stringify(sg.members || {});
    if (roleSig !== sgRec.roleSig) {
      sgRec.roleSig = roleSig;
      const html = renderRoleRosterHtml(sg.members);
      sgRec.refs.roles.innerHTML = html;
      sgRec.refs.roles.hidden = !html;
    }

    this._reconcileDeckStreamsList(sgRec.refs.streams, sg.streams, store, nowMs);
  }

  _reconcileFlatBucketBody(body, bucket, store, nowMs) {
    if (body.dataset.layout !== 'flat') {
      body.innerHTML = `
        <div class="role-roster" data-ref="flatRoles"></div>
        <div class="streams-list" data-ref="flatStreams"></div>
      `;
      body.dataset.layout = 'flat';
    }
    const rolesEl = body.querySelector('[data-ref="flatRoles"]');
    const streamsEl = body.querySelector('[data-ref="flatStreams"]');
    const html = renderRoleRosterHtml(bucket.roles);
    if (rolesEl.dataset.sig !== html) {
      rolesEl.dataset.sig = html;
      rolesEl.innerHTML = html;
      rolesEl.hidden = !html;
    }
    this._reconcileDeckStreamsList(streamsEl, bucket.streams, store, nowMs);
  }

  _reconcileDeckStreamsList(listEl, streams, store, nowMs) {
    if (streams.length === 0) {
      if (!listEl.querySelector('.empty-inline')) {
        listEl.innerHTML = `<div class="empty-inline">No active streams here yet.</div>`;
      }
      return;
    }
    const emptyEl = listEl.querySelector('.empty-inline');
    if (emptyEl) emptyEl.remove();

    const activeIds = new Set(streams.map((s) => s.repoId));
    for (const child of Array.from(listEl.children)) {
      if (!activeIds.has(child.dataset.repoId)) {
        child.remove();
      }
    }

    streams.forEach((stream, idx) => {
      let rec = this.deckStreamCache.get(stream.repoId);
      if (!rec) {
        rec = this._createDeckStreamCard(stream);
        this.deckStreamCache.set(stream.repoId, rec);
      }
      this._patchDeckStreamCard(rec, stream, store, nowMs);
      const currentAtIdx = listEl.children[idx];
      if (currentAtIdx !== rec.el) {
        listEl.insertBefore(rec.el, currentAtIdx || null);
      }
    });
  }

  // ---- Keyed Deck Stream Card (Self-Contained Non-Blocking Stream Monitor) ----

  _createDeckStreamCard(stream) {
    const article = document.createElement('article');
    article.className = 'stream-card';
    article.dataset.repoId = stream.repoId;
    article.innerHTML = `
      <div class="stream-card-main">
        <div class="stream-identity">
          <div class="stream-name-line">
            <button type="button" class="stream-name-btn" data-ref="nameBtn"></button>
            <span class="activity-badge" data-ref="activityBadge"></span>
            <span class="authority-chip" data-ref="authorityChip" title="Your effective RBAC authority"></span>
            <span class="paused-pill" data-ref="pausedPill" hidden></span>
          </div>
          <div class="stream-meta-line">
            <span data-ref="scopeText"></span>
            <span class="meta-chip">Owner: <strong data-ref="ownerName"></strong></span>
            <span class="meta-chip mono-stat" data-ref="branchName"></span>
            <span class="meta-chip" data-ref="relTime"></span>
          </div>
        </div>

        <div class="stream-growth-cell">
          <div class="sparkline-slot" data-ref="sparkline"></div>
          <div class="growth-numbers">
            <span data-ref="eventsSeq"></span>
            <span data-ref="velBytes"></span>
          </div>
        </div>

        <div class="usage-cell">
          <div data-ref="usageBar"></div>
          <div class="harness-row" data-ref="harnesses"></div>
        </div>

        <div class="kpi-cell">
          <div class="kpi-chips" data-ref="kpiChips"></div>
          <div class="stream-actions-row">
            <span class="chain-status" data-ref="chainStatus"></span>
            <div class="stream-inline-btns">
              <button type="button" class="btn btn-xs btn-ghost stream-act-btn" data-ref="pauseBtn" title="Freeze this stream locally without blocking other streams">Pause</button>
              <button type="button" class="btn btn-xs btn-ghost stream-act-btn" data-ref="pinBtn" title="Pin side-by-side live tail">Pin</button>
              <button type="button" class="btn btn-xs btn-subtle stream-act-btn" data-ref="inspectBtn">Inspect</button>
            </div>
          </div>
        </div>
      </div>

      <div class="stream-mini-tail" data-ref="miniTail" aria-label="Latest live stream events"></div>
    `;

    const refs = {
      nameBtn: article.querySelector('[data-ref="nameBtn"]'),
      activityBadge: article.querySelector('[data-ref="activityBadge"]'),
      authorityChip: article.querySelector('[data-ref="authorityChip"]'),
      pausedPill: article.querySelector('[data-ref="pausedPill"]'),
      scopeText: article.querySelector('[data-ref="scopeText"]'),
      ownerName: article.querySelector('[data-ref="ownerName"]'),
      branchName: article.querySelector('[data-ref="branchName"]'),
      relTime: article.querySelector('[data-ref="relTime"]'),
      sparkline: article.querySelector('[data-ref="sparkline"]'),
      eventsSeq: article.querySelector('[data-ref="eventsSeq"]'),
      velBytes: article.querySelector('[data-ref="velBytes"]'),
      usageBar: article.querySelector('[data-ref="usageBar"]'),
      harnesses: article.querySelector('[data-ref="harnesses"]'),
      kpiChips: article.querySelector('[data-ref="kpiChips"]'),
      chainStatus: article.querySelector('[data-ref="chainStatus"]'),
      pauseBtn: article.querySelector('[data-ref="pauseBtn"]'),
      pinBtn: article.querySelector('[data-ref="pinBtn"]'),
      inspectBtn: article.querySelector('[data-ref="inspectBtn"]'),
      miniTail: article.querySelector('[data-ref="miniTail"]')
    };

    const openInspector = () => this.actions.onInspectStream(stream.repoId);
    refs.nameBtn.addEventListener('click', openInspector);
    refs.inspectBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openInspector();
    });
    refs.pauseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.actions.onToggleStreamPause(stream.repoId);
    });
    refs.pinBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.actions.onToggleStreamPin(stream.repoId);
    });
    refs.miniTail.addEventListener('click', openInspector);

    return {
      el: article,
      refs,
      lastTailKey: '',
      lastPulsedSeq: 0,
      lastSparkSig: '',
      lastUsageSig: ''
    };
  }

  _patchDeckStreamCard(rec, stream, store, nowMs) {
    const m = stream.displayMetrics;
    const status = computeActivityStatus(m.lastActivityAt, nowMs);
    const r = rec.refs;

    r.nameBtn.textContent = stream.name;
    r.activityBadge.className = `activity-badge activity-${status}`;
    r.activityBadge.textContent = status;
    r.authorityChip.textContent = stream.effectiveAuthority?.highestRoleLabel || 'Reader';
    r.scopeText.textContent = `${stream.tenantName} / ${stream.groupName}`;
    r.ownerName.textContent = stream.ownerDisplayName;
    r.branchName.textContent = stream.defaultBranch || 'main';
    r.relTime.textContent = formatRelativeTime(m.lastActivityAt, nowMs);

    // Per-stream pause & pin controls
    rec.el.classList.toggle('is-paused', stream.paused);
    rec.el.classList.toggle('is-pinned', stream.pinned);
    if (stream.paused) {
      const queued = stream.pausedBuffer.length;
      r.pausedPill.hidden = false;
      r.pausedPill.textContent = queued > 0 ? `PAUSED · +${queued} buffered` : 'PAUSED';
      r.pauseBtn.textContent = queued > 0 ? `Resume (+${queued})` : 'Resume';
      r.pauseBtn.classList.add('is-active');
    } else {
      r.pausedPill.hidden = true;
      r.pauseBtn.textContent = 'Pause';
      r.pauseBtn.classList.remove('is-active');
    }

    r.pinBtn.textContent = stream.pinned ? 'Pinned' : 'Pin';
    r.pinBtn.classList.toggle('is-active', stream.pinned);

    // Sparkline
    const alignedSeries = store.getAlignedSparklineSeries(stream, nowMs);
    const sparkColor = status === 'hot' ? 'var(--accent-emerald)' : 'var(--accent-amber)';
    const sparkSig = `${sparkColor}|${alignedSeries.map((b) => b.events).join(',')}`;
    if (sparkSig !== rec.lastSparkSig) {
      rec.lastSparkSig = sparkSig;
      r.sparkline.innerHTML = buildSparklineSvg(alignedSeries, sparkColor, 28);
    }

    r.eventsSeq.textContent = `${m.totalEvents.toLocaleString()} ev · src #${m.lastSourceSeq}`;
    r.velBytes.textContent = `${m.eventsPerMinute}/m · ${formatBytes(m.totalBytes)}`;

    // Category usage bar + harnesses
    const harnesses = Object.entries(m.harnesses || {})
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 4);
    const usageSig = `${JSON.stringify(m.eventCountsByCategory)}|${harnesses.map(([h, i]) => `${h}:${i.count}`).join(',')}`;
    if (usageSig !== rec.lastUsageSig) {
      rec.lastUsageSig = usageSig;
      r.usageBar.innerHTML = renderUsageBarHtml(m.eventCountsByCategory);
      r.harnesses.innerHTML =
        harnesses.length > 0
          ? harnesses
              .map(([h, info]) => `<span class="harness-tag">${escapeHtml(h)} (${info.count})</span>`)
              .join('')
          : `<span class="harness-tag">awaiting harness</span>`;
    }

    // KPIs & intelligence
    const kpis = [];
    if (m.officerKpis?.engineering != null) kpis.push(`ENG ${m.officerKpis.engineering}`);
    if (m.officerKpis?.security != null) kpis.push(`SEC ${m.officerKpis.security}`);
    if (m.officerKpis?.bridge != null) kpis.push(`BRG ${m.officerKpis.bridge}`);
    const crashChip = m.crashesCount > 0 ? `<span class="kpi-chip kpi-alert">ERR:${m.crashesCount}</span>` : '';
    const kpiHtml = `${kpis.map((k) => `<span class="kpi-chip"><strong>${escapeHtml(k)}</strong></span>`).join('')}<span class="kpi-chip">L:${m.lessonsCount} D:${m.directivesCount} I:${m.openIssuesCount}</span>${crashChip}`;
    if (r.kpiChips.dataset.sig !== kpiHtml) {
      r.kpiChips.dataset.sig = kpiHtml;
      r.kpiChips.innerHTML = kpiHtml;
    }

    r.chainStatus.className = `chain-status chain-${m.chainIntegrity}`;
    r.chainStatus.textContent = chainStatusLabel(m.chainIntegrity);

    // Live Inline Mini-Tail (latest 3 events for this distributed stream)
    const latestThree = stream.displayEvents.slice(-3).reverse();
    const tailKey = latestThree.map((e) => `${e.bridgeSeq}:${e.sourceSeq}`).join('|');
    if (tailKey !== rec.lastTailKey) {
      const hadPrevious = rec.lastTailKey !== '';
      rec.lastTailKey = tailKey;
      if (latestThree.length === 0) {
        r.miniTail.innerHTML = `<div class="mini-tail-empty">Awaiting Number One stream events…</div>`;
      } else {
        r.miniTail.innerHTML = latestThree
          .map(
            (ev, idx) => `
          <div class="mini-tail-row${hadPrevious && idx === 0 ? ' tail-enter' : ''}">
            <span class="cat-dot cat-${escapeHtml(ev.category || 'workspace')}" aria-hidden="true"></span>
            <span class="mini-tail-seq">#${ev.sourceSeq}</span>
            <code class="mini-tail-type">${escapeHtml(ev.type)}</code>
            <span class="mini-tail-summary">${escapeHtml(ev.summary)}</span>
            <span class="mini-tail-meta">${escapeHtml(ev.harness)} · ${formatBytes(ev.totalBytes)}</span>
            <span class="mini-tail-time" data-ts="${escapeHtml(ev.ingestedAt)}">${formatClockTime(ev.ingestedAt)}</span>
          </div>`
          )
          .join('');
      }
    }

    // Subtle arrival highlight ONLY when a new SSE delta arrived for this specific stream
    if (!stream.paused && stream.lastArrivalSeq > rec.lastPulsedSeq && rec.lastPulsedSeq !== 0) {
      rec.el.classList.remove('pulse-hit');
      void rec.el.offsetWidth;
      rec.el.classList.add('pulse-hit');
    }
    rec.lastPulsedSeq = stream.lastArrivalSeq;
  }

  // ---- Keyed Live Stream Console Card (Used in Live Stream Wall & Pinned Strip) ----

  _createWallStreamCard(stream, isPinnedCompact) {
    const card = document.createElement('article');
    card.className = `wall-stream-card${isPinnedCompact ? ' wall-stream-compact' : ''}`;
    card.dataset.repoId = stream.repoId;

    const catOptions = [
      `<option value="all">All categories</option>`,
      ...CATEGORY_ORDER.map((c) => `<option value="${c}">${CATEGORY_LABELS[c]}</option>`)
    ].join('');

    card.innerHTML = `
      <header class="wall-card-head">
        <div class="wall-head-left">
          <div class="wall-title-row">
            <span class="wall-live-dot" data-ref="liveDot" aria-hidden="true"></span>
            <button type="button" class="stream-name-btn" data-ref="nameBtn"></button>
            <span class="activity-badge" data-ref="activityBadge"></span>
            <span class="paused-pill" data-ref="pausedPill" hidden></span>
          </div>
          <div class="wall-sub-row">
            <span data-ref="scope"></span>
            <span aria-hidden="true">·</span>
            <span data-ref="owner"></span>
            <span aria-hidden="true">·</span>
            <span class="chain-status" data-ref="chain"></span>
          </div>
        </div>
        <div class="wall-head-actions">
          <select class="select-input select-xs" data-ref="catFilter" aria-label="Filter stream category">${catOptions}</select>
          <button type="button" class="btn btn-xs btn-ghost stream-act-btn" data-ref="pauseBtn">Pause</button>
          <button type="button" class="btn btn-xs btn-ghost stream-act-btn" data-ref="pinBtn">${isPinnedCompact ? 'Unpin' : 'Pin'}</button>
          <button type="button" class="btn btn-xs btn-subtle stream-act-btn" data-ref="inspectBtn">Inspect</button>
        </div>
      </header>

      <div class="wall-telemetry-strip">
        <div class="wall-spark" data-ref="sparkline"></div>
        <div class="wall-stats mono-stat">
          <span data-ref="statEvents"></span>
          <span data-ref="statVel"></span>
          <span data-ref="statBytes"></span>
          <span data-ref="statAge"></span>
        </div>
      </div>

      <div class="wall-usage-wrap" data-ref="usageBar"></div>

      <div class="wall-tail-feed" data-ref="tailFeed" role="log" aria-live="off"></div>
    `;

    const refs = {
      liveDot: card.querySelector('[data-ref="liveDot"]'),
      nameBtn: card.querySelector('[data-ref="nameBtn"]'),
      activityBadge: card.querySelector('[data-ref="activityBadge"]'),
      pausedPill: card.querySelector('[data-ref="pausedPill"]'),
      scope: card.querySelector('[data-ref="scope"]'),
      owner: card.querySelector('[data-ref="owner"]'),
      chain: card.querySelector('[data-ref="chain"]'),
      catFilter: card.querySelector('[data-ref="catFilter"]'),
      pauseBtn: card.querySelector('[data-ref="pauseBtn"]'),
      pinBtn: card.querySelector('[data-ref="pinBtn"]'),
      inspectBtn: card.querySelector('[data-ref="inspectBtn"]'),
      sparkline: card.querySelector('[data-ref="sparkline"]'),
      statEvents: card.querySelector('[data-ref="statEvents"]'),
      statVel: card.querySelector('[data-ref="statVel"]'),
      statBytes: card.querySelector('[data-ref="statBytes"]'),
      statAge: card.querySelector('[data-ref="statAge"]'),
      usageBar: card.querySelector('[data-ref="usageBar"]'),
      tailFeed: card.querySelector('[data-ref="tailFeed"]')
    };

    const open = () => this.actions.onInspectStream(stream.repoId);
    refs.nameBtn.addEventListener('click', open);
    refs.inspectBtn.addEventListener('click', open);
    refs.pauseBtn.addEventListener('click', () => this.actions.onToggleStreamPause(stream.repoId));
    refs.pinBtn.addEventListener('click', () => this.actions.onToggleStreamPin(stream.repoId));
    refs.catFilter.addEventListener('change', (e) => {
      this.actions.onStreamWallCategoryChange(stream.repoId, e.target.value);
    });

    return {
      el: card,
      refs,
      renderedKeys: new Set(),
      lastFilter: 'all',
      lastPulsedSeq: 0,
      lastSparkSig: '',
      lastUsageSig: ''
    };
  }

  _patchWallStreamCard(rec, stream, store, nowMs, isPinnedCompact) {
    const m = stream.displayMetrics;
    const status = computeActivityStatus(m.lastActivityAt, nowMs);
    const r = rec.refs;

    r.nameBtn.textContent = stream.name;
    r.liveDot.className = `wall-live-dot status-${status}`;
    r.activityBadge.className = `activity-badge activity-${status}`;
    r.activityBadge.textContent = status;
    r.scope.textContent = `${stream.tenantName} / ${stream.groupName}`;
    r.owner.textContent = stream.ownerDisplayName;
    r.chain.className = `chain-status chain-${m.chainIntegrity}`;
    r.chain.textContent = chainStatusLabel(m.chainIntegrity);

    rec.el.classList.toggle('is-paused', stream.paused);
    if (stream.paused) {
      const q = stream.pausedBuffer.length;
      r.pausedPill.hidden = false;
      r.pausedPill.textContent = q > 0 ? `+${q}` : 'PAUSED';
      r.pauseBtn.textContent = q > 0 ? `Resume (+${q})` : 'Resume';
      r.pauseBtn.classList.add('is-active');
    } else {
      r.pausedPill.hidden = true;
      r.pauseBtn.textContent = 'Pause';
      r.pauseBtn.classList.remove('is-active');
    }

    r.pinBtn.textContent = isPinnedCompact ? 'Unpin' : stream.pinned ? 'Pinned' : 'Pin';
    r.pinBtn.classList.toggle('is-active', stream.pinned);
    if (r.catFilter.value !== stream.wallCategoryFilter) {
      r.catFilter.value = stream.wallCategoryFilter;
    }

    r.statEvents.textContent = `${m.totalEvents.toLocaleString()} ev (#${m.lastSourceSeq})`;
    r.statVel.textContent = `${m.eventsPerMinute}/m`;
    r.statBytes.textContent = formatBytes(m.totalBytes);
    r.statAge.textContent = formatRelativeTime(m.lastActivityAt, nowMs);

    const aligned = store.getAlignedSparklineSeries(stream, nowMs);
    const color = status === 'hot' ? 'var(--accent-emerald)' : 'var(--accent-amber)';
    const sparkSig = `${color}|${aligned.map((b) => b.events).join(',')}`;
    if (sparkSig !== rec.lastSparkSig) {
      rec.lastSparkSig = sparkSig;
      r.sparkline.innerHTML = buildSparklineSvg(aligned, color, 24);
    }

    const usageSig = JSON.stringify(m.eventCountsByCategory);
    if (usageSig !== rec.lastUsageSig) {
      rec.lastUsageSig = usageSig;
      r.usageBar.innerHTML = renderUsageBarHtml(m.eventCountsByCategory);
    }

    // Incremental non-destructive event tail patching
    const catFilter = stream.wallCategoryFilter || 'all';
    const filtered = (stream.displayEvents || [])
      .filter((ev) => catFilter === 'all' || ev.category === catFilter)
      .slice(-40);

    if (rec.lastFilter !== catFilter) {
      rec.lastFilter = catFilter;
      rec.renderedKeys.clear();
      r.tailFeed.innerHTML = '';
    }

    if (filtered.length === 0) {
      if (!r.tailFeed.querySelector('.wall-tail-empty')) {
        r.tailFeed.innerHTML = `<div class="wall-tail-empty">No events in this stream${catFilter !== 'all' ? ` for category "${escapeHtml(catFilter)}"` : ''} yet.</div>`;
      }
    } else {
      const empty = r.tailFeed.querySelector('.wall-tail-empty');
      if (empty) empty.remove();

      const hadExisting = rec.renderedKeys.size > 0;
      // Append oldest-to-newest by prepending at top so newest is always index 0
      for (const ev of filtered) {
        const key = `${ev.bridgeSeq}:${ev.sourceSeq}`;
        if (rec.renderedKeys.has(key)) continue;
        rec.renderedKeys.add(key);

        const row = document.createElement('button');
        row.type = 'button';
        row.className = `wall-event-row${hadExisting ? ' tail-enter' : ''}`;
        row.dataset.eventKey = key;
        const firstPath = ev.affectedPaths?.[0] ? ` · ${ev.affectedPaths[0]}` : '';
        row.innerHTML = `
          <span class="wall-ev-time">${formatClockTime(ev.ingestedAt)}</span>
          <span class="cat-dot cat-${escapeHtml(ev.category || 'workspace')}" aria-hidden="true"></span>
          <span class="wall-ev-seq">#${ev.sourceSeq}</span>
          <span class="wall-ev-body">
            <code class="wall-ev-type">${escapeHtml(ev.type)}</code>
            <span class="wall-ev-summary">${escapeHtml(ev.summary)}</span>
            <span class="wall-ev-sub">${escapeHtml(ev.harness)}${escapeHtml(firstPath)} · ${formatBytes(ev.totalBytes)}</span>
          </span>
        `;
        row.addEventListener('click', () => this.actions.onInspectStream(stream.repoId));
        r.tailFeed.insertBefore(row, r.tailFeed.firstChild);
      }

      // Cap DOM rows to 40
      while (r.tailFeed.children.length > 40) {
        const last = r.tailFeed.lastElementChild;
        if (last?.dataset.eventKey) rec.renderedKeys.delete(last.dataset.eventKey);
        last?.remove();
      }
    }

    if (!stream.paused && stream.lastArrivalSeq > rec.lastPulsedSeq && rec.lastPulsedSeq !== 0) {
      rec.el.classList.remove('pulse-hit');
      void rec.el.offsetWidth;
      rec.el.classList.add('pulse-hit');
    }
    rec.lastPulsedSeq = stream.lastArrivalSeq;
  }

  patchAllRollups(view) {
    const kindLabel =
      view.groupBy === 'tenant' ? 'TENANT CONTAINER' : view.groupBy === 'group' ? 'GROUP' : 'STREAM OWNER';
    for (const bucket of view.buckets) {
      const bRec = this.bucketCache.get(bucket.key);
      if (bRec) {
        const collapsed = bRec.refs.body.hidden;
        this._patchBucketHeader(bRec, bucket, kindLabel, collapsed);
      }
      if (Array.isArray(bucket.subgroups)) {
        for (const sg of bucket.subgroups) {
          const sgRec = this.subgroupCache.get(sg.groupId);
          if (sgRec) {
            sgRec.refs.rollup.textContent = `${sg.rollup.streamCount} streams · ${sg.rollup.totalEvents.toLocaleString()} ev · ${sg.rollup.eventsPerMinute}/m · ${formatBytes(sg.rollup.totalBytes)}`;
          }
        }
      }
    }
  }

  patchStreamEverywhere(stream, store, nowMs) {
    const deckRec = this.deckStreamCache.get(stream.repoId);
    if (deckRec && deckRec.el.isConnected) {
      this._patchDeckStreamCard(deckRec, stream, store, nowMs);
    }
    const wallRec = this.wallStreamCache.get(stream.repoId);
    if (wallRec && wallRec.el.isConnected) {
      this._patchWallStreamCard(wallRec, stream, store, nowMs, false);
    }
    const pinRec = this.pinStreamCache.get(stream.repoId);
    if (pinRec && pinRec.el.isConnected) {
      this._patchWallStreamCard(pinRec, stream, store, nowMs, true);
    }
  }

  patchRelativeClocks(store, nowMs) {
    for (const [repoId, rec] of this.deckStreamCache.entries()) {
      if (!rec.el.isConnected) continue;
      const stream = store.streamsById.get(repoId);
      if (!stream) continue;
      const status = computeActivityStatus(stream.displayMetrics.lastActivityAt, nowMs);
      rec.refs.relTime.textContent = formatRelativeTime(stream.displayMetrics.lastActivityAt, nowMs);
      rec.refs.activityBadge.className = `activity-badge activity-${status}`;
      rec.refs.activityBadge.textContent = status;
    }
    for (const [repoId, rec] of this.wallStreamCache.entries()) {
      if (!rec.el.isConnected) continue;
      const stream = store.streamsById.get(repoId);
      if (!stream) continue;
      const status = computeActivityStatus(stream.displayMetrics.lastActivityAt, nowMs);
      rec.refs.statAge.textContent = formatRelativeTime(stream.displayMetrics.lastActivityAt, nowMs);
      rec.refs.activityBadge.className = `activity-badge activity-${status}`;
      rec.refs.activityBadge.textContent = status;
      rec.refs.liveDot.className = `wall-live-dot status-${status}`;
    }
    for (const [repoId, rec] of this.pinStreamCache.entries()) {
      if (!rec.el.isConnected) continue;
      const stream = store.streamsById.get(repoId);
      if (!stream) continue;
      rec.refs.statAge.textContent = formatRelativeTime(stream.displayMetrics.lastActivityAt, nowMs);
    }
  }

  // ---- Incremental Live SSE Wire ----

  renderWire(store, fullReset) {
    const pauseBtn = $('wire-pause-btn');
    const countLabel = $('wire-count-label');
    const list = $('sse-wire-list');

    if (store.wirePaused) {
      const q = store.wirePausedQueue.length;
      pauseBtn.textContent = q > 0 ? `Resume (+${q})` : 'Resume';
      pauseBtn.classList.add('is-active');
    } else {
      pauseBtn.textContent = 'Pause';
      pauseBtn.classList.remove('is-active');
    }

    const visible = store.wireFrames.filter((f) => store.wireFilter === 'all' || f.kind === store.wireFilter);
    countLabel.textContent = store.wirePaused
      ? `${visible.length} frames (${store.wirePausedQueue.length} queued)`
      : `${visible.length} live frames`;

    if (fullReset) {
      this.wireRenderedIds.clear();
      list.innerHTML = '';
    }

    if (visible.length === 0) {
      if (!list.querySelector('.wire-empty')) {
        list.innerHTML = `<div class="empty-state wire-empty" style="border:0;">Listening for live SSE frames…</div>`;
      }
      return;
    }
    const empty = list.querySelector('.wire-empty');
    if (empty) empty.remove();

    // Prepend newest frames incrementally (iterate oldest-to-newest of unseen items)
    const unseen = [];
    for (const frame of visible) {
      if (!this.wireRenderedIds.has(frame.id)) {
        unseen.push(frame);
      }
    }
    for (let i = unseen.length - 1; i >= 0; i--) {
      const f = unseen[i];
      this.wireRenderedIds.add(f.id);
      const item = document.createElement('div');
      item.className = `wire-item${f.repoId ? ' wire-item-clickable' : ''}${this.wireRenderedIds.size > 1 ? ' tail-enter' : ''}`;
      item.dataset.frameId = f.id;
      const catDot = f.category
        ? `<span class="cat-dot cat-${escapeHtml(f.category)}" aria-hidden="true"></span>`
        : `<span class="cat-dot cat-sync" aria-hidden="true"></span>`;
      item.innerHTML = `
        <div class="wire-top">
          <span class="wire-type-wrap">${catDot}<span class="wire-type">${escapeHtml(f.title)}</span></span>
          <span class="wire-seq">#${escapeHtml(f.seq)} · ${formatClockTime(f.timestamp)}</span>
        </div>
        <div class="wire-summary">${escapeHtml(f.summary)}</div>
        <div class="wire-meta">
          <span>${escapeHtml(f.scope)}</span>
          <span>${escapeHtml(f.meta)}</span>
        </div>
      `;
      if (f.repoId) {
        item.tabIndex = 0;
        item.setAttribute('role', 'button');
        const jump = () => this.actions.onInspectStream(f.repoId);
        item.addEventListener('click', jump);
        item.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            jump();
          }
        });
      }
      list.insertBefore(item, list.firstChild);
    }

    while (list.children.length > 100) {
      const last = list.lastElementChild;
      if (last?.dataset.frameId) this.wireRenderedIds.delete(last.dataset.frameId);
      last?.remove();
    }
  }

  // ---- 100% SSE-Driven Live Hash-Chained Audit Journal ----

  renderAuditJournal(store, fullReset, nowMs) {
    const list = $('audit-event-list');
    const countMeta = $('audit-count-meta');
    if (countMeta) {
      countMeta.textContent = `${store.auditEvents.length} live journal events · tip ${shortHash(store.bridgeHash, 10)}`;
    }

    if (fullReset) {
      this.auditRenderedSeqs.clear();
      list.innerHTML = '';
    }

    if (store.auditEvents.length === 0) {
      if (!list.querySelector('.audit-empty')) {
        list.innerHTML = `<div class="empty-state audit-empty" style="border:0;">Awaiting authorized journal events over SSE…</div>`;
      }
      return;
    }
    const empty = list.querySelector('.audit-empty');
    if (empty) empty.remove();

    const unseen = [];
    for (const ev of store.auditEvents) {
      if (!this.auditRenderedSeqs.has(ev.globalSeq)) {
        unseen.push(ev);
      }
    }
    for (let i = unseen.length - 1; i >= 0; i--) {
      const ev = unseen[i];
      this.auditRenderedSeqs.add(ev.globalSeq);
      const item = document.createElement('div');
      item.className = `wire-item${ev.repoId ? ' wire-item-clickable' : ''}`;
      item.dataset.globalSeq = String(ev.globalSeq);
      item.innerHTML = `
        <div class="wire-top">
          <span class="wire-type">${escapeHtml(ev.type)}</span>
          <span class="wire-seq">seq #${ev.globalSeq}</span>
        </div>
        <div class="wire-summary">actor: <code>${escapeHtml(ev.actorId)}</code>${ev.repoId ? ` · repo: <code>${escapeHtml(ev.repoId)}</code>` : ''}</div>
        <div class="wire-meta">
          <span>sha256: ${escapeHtml(shortHash(ev.hash, 14))}</span>
          <span data-audit-ts="${escapeHtml(ev.timestamp)}">${formatRelativeTime(ev.timestamp, nowMs)}</span>
        </div>
      `;
      if (ev.repoId) {
        item.addEventListener('click', () => this.actions.onInspectStream(ev.repoId));
      }
      list.insertBefore(item, list.firstChild);
    }

    while (list.children.length > 80) {
      const last = list.lastElementChild;
      if (last?.dataset.globalSeq) this.auditRenderedSeqs.delete(Number(last.dataset.globalSeq));
      last?.remove();
    }

    // Smoothly refresh relative times without rebuilding nodes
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
      ? `VERIFIED · ${report.totalEvents} events across ${report.segmentsChecked} segment(s) · tip ${shortHash(report.headHash, 14)}`
      : `INTEGRITY ERROR · ${(report.errors || []).join('; ')}`;
  }

  // ---- Non-Blocking Stream Inspector Drawer (Build-Once Shell + Incremental Patching) ----

  syncInspector(store, forceRebuild, nowMs) {
    const backdrop = $('inspector-backdrop');
    const drawer = $('inspector-drawer');
    const repoId = store.selectedRepoId;

    if (!repoId) {
      backdrop.hidden = true;
      drawer.hidden = true;
      this.inspectorCache.repoId = null;
      this.inspectorCache.refs = null;
      this.inspectorCache.renderedEventKeys.clear();
      return;
    }

    backdrop.hidden = false;
    drawer.hidden = false;

    const stream = store.streamsById.get(repoId);
    if (!stream) {
      $('inspector-breadcrumb').textContent = 'Authorization Changed';
      $('inspector-title').textContent = 'Stream Unavailable';
      $('inspector-body').innerHTML = `<p style="color:var(--text-muted)">You no longer have visibility into this repository under the active principal.</p>`;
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
      `<option value="all">All categories</option>`,
      ...CATEGORY_ORDER.map((c) => `<option value="${c}">${CATEGORY_LABELS[c]}</option>`)
    ].join('');

    body.innerHTML = `
      <div class="inspector-action-bar">
        <span class="activity-badge" data-iref="statusBadge"></span>
        <span class="paused-pill" data-iref="pausedPill" hidden></span>
        <div style="margin-left:auto;display:flex;gap:0.4rem">
          <button type="button" class="btn btn-xs btn-ghost" data-iref="pauseBtn">Pause Stream</button>
          <button type="button" class="btn btn-xs btn-ghost" data-iref="pinBtn">Pin Stream</button>
        </div>
      </div>

      <div class="inspector-section">
        <h4>Live Growth &amp; Authority</h4>
        <div class="inspector-grid">
          <div class="mini-stat"><span>Total Events</span><strong data-iref="totalEvents">0</strong></div>
          <div class="mini-stat"><span>Velocity</span><strong data-iref="velocity">0 ev/m</strong></div>
          <div class="mini-stat"><span>Storage Growth</span><strong data-iref="storage">0 B</strong></div>
          <div class="mini-stat"><span>Source Tip Seq</span><strong data-iref="tipSeq">#0</strong></div>
          <div class="mini-stat"><span>Your Authority</span><strong data-iref="authority">—</strong></div>
          <div class="mini-stat"><span>Hash Chain</span><strong data-iref="chain">—</strong></div>
        </div>
        <div data-iref="sparkline"></div>
        <div data-iref="usageBar"></div>
        <div class="harness-row" data-iref="harnesses"></div>
      </div>

      <div class="inspector-section">
        <div class="inspector-section-head">
          <h4>Live Stream Event Tail (<span data-iref="tailCount">0</span>)</h4>
          <select class="select-input select-xs" data-iref="catFilter" aria-label="Filter inspector events by category">${catOptions}</select>
        </div>
        <div class="inspector-tail-list" data-iref="tailList"></div>
      </div>

      <div class="inspector-section">
        <h4>Emit Number One Event (Live SSE Test)</h4>
        ${
          canIngest
            ? `<form id="inspector-emit-form" class="inspector-form">
                <div class="form-row">
                  <select name="type" class="select-input">
                    <option value="lesson.captured">lesson.captured</option>
                    <option value="fs.modified">fs.modified</option>
                    <option value="git.commit">git.commit</option>
                    <option value="directive.issued">directive.issued</option>
                    <option value="chat.turn">chat.turn</option>
                    <option value="crew.consensus">crew.consensus</option>
                    <option value="exec.completed">exec.completed</option>
                    <option value="officer.kpi.measured">officer.kpi.measured</option>
                  </select>
                  <input name="harness" class="text-input" value="antigravity" placeholder="harness" required />
                </div>
                <input name="summary" class="text-input" placeholder="Event summary (live SSE updates won't interrupt typing)…" required />
                <div class="inspector-feedback" data-iref="emitFeedback" hidden></div>
                <button type="submit" class="btn btn-accent">Ingest to Stream (202 Accepted)</button>
              </form>`
            : `<div class="muted-note">Read-only: ingesting events requires Collaborator, Repo Owner, Group Owner, or Tenant Owner authority.</div>`
        }
      </div>

      <div class="inspector-section">
        <h4>Repository Roles (Owner &gt; Reader)</h4>
        <div class="role-roster inspector-roster" data-iref="roleRoster"></div>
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
              </form>
              <div class="inspector-feedback" data-iref="roleFeedback" hidden></div>`
            : `<div class="muted-note">Read-only: managing repository roles requires Repo Owner, Group Owner, or Tenant Owner authority.</div>`
        }
        ${
          canTransfer
            ? `<form id="inspector-transfer-form" class="form-row" style="margin-top:0.5rem">
                <input name="newOwnerId" class="text-input" placeholder="Transfer owner to user:..." required />
                <button type="submit" class="btn btn-ghost">Transfer Owner</button>
              </form>`
            : ''
        }
      </div>
    `;

    const refs = {
      statusBadge: body.querySelector('[data-iref="statusBadge"]'),
      pausedPill: body.querySelector('[data-iref="pausedPill"]'),
      pauseBtn: body.querySelector('[data-iref="pauseBtn"]'),
      pinBtn: body.querySelector('[data-iref="pinBtn"]'),
      totalEvents: body.querySelector('[data-iref="totalEvents"]'),
      velocity: body.querySelector('[data-iref="velocity"]'),
      storage: body.querySelector('[data-iref="storage"]'),
      tipSeq: body.querySelector('[data-iref="tipSeq"]'),
      authority: body.querySelector('[data-iref="authority"]'),
      chain: body.querySelector('[data-iref="chain"]'),
      sparkline: body.querySelector('[data-iref="sparkline"]'),
      usageBar: body.querySelector('[data-iref="usageBar"]'),
      harnesses: body.querySelector('[data-iref="harnesses"]'),
      tailCount: body.querySelector('[data-iref="tailCount"]'),
      catFilter: body.querySelector('[data-iref="catFilter"]'),
      tailList: body.querySelector('[data-iref="tailList"]'),
      roleRoster: body.querySelector('[data-iref="roleRoster"]'),
      emitFeedback: body.querySelector('[data-iref="emitFeedback"]'),
      roleFeedback: body.querySelector('[data-iref="roleFeedback"]')
    };

    refs.pauseBtn.addEventListener('click', () => this.actions.onToggleStreamPause(stream.repoId));
    refs.pinBtn.addEventListener('click', () => this.actions.onToggleStreamPin(stream.repoId));
    refs.catFilter.value = store.inspectorCategoryFilter;
    refs.catFilter.addEventListener('change', (e) => {
      this.actions.onInspectorCategoryChange(e.target.value);
    });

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
        if (res.ok) {
          emitForm.querySelector('[name="summary"]').value = '';
        }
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

    $('inspector-breadcrumb').textContent =
      `${stream.tenantName} / ${stream.groupName} · Owner: ${stream.ownerDisplayName}`;
    $('inspector-title').textContent = stream.name;

    refs.statusBadge.className = `activity-badge activity-${status}`;
    refs.statusBadge.textContent = `${status} · ${formatRelativeTime(m.lastActivityAt, nowMs)}`;

    if (stream.paused) {
      const q = stream.pausedBuffer.length;
      refs.pausedPill.hidden = false;
      refs.pausedPill.textContent = q > 0 ? `PAUSED (+${q} queued)` : 'PAUSED';
      refs.pauseBtn.textContent = q > 0 ? `Resume (+${q})` : 'Resume';
      refs.pauseBtn.classList.add('is-active');
    } else {
      refs.pausedPill.hidden = true;
      refs.pauseBtn.textContent = 'Pause Stream';
      refs.pauseBtn.classList.remove('is-active');
    }
    refs.pinBtn.textContent = stream.pinned ? 'Pinned' : 'Pin Stream';
    refs.pinBtn.classList.toggle('is-active', stream.pinned);

    refs.totalEvents.textContent = m.totalEvents.toLocaleString();
    refs.velocity.textContent = `${m.eventsPerMinute} ev/m`;
    refs.storage.textContent = formatBytes(m.totalBytes);
    refs.tipSeq.textContent = `#${m.lastSourceSeq}`;
    refs.authority.textContent = stream.effectiveAuthority?.highestRoleLabel || 'Reader';
    refs.chain.textContent = chainStatusLabel(m.chainIntegrity);
    refs.chain.className = `chain-${m.chainIntegrity}`;

    const aligned = store.getAlignedSparklineSeries(stream, nowMs);
    refs.sparkline.innerHTML = buildSparklineSvg(aligned, 'var(--accent-emerald)', 38);
    refs.usageBar.innerHTML = renderUsageBarHtml(m.eventCountsByCategory);

    const harnesses = Object.entries(m.harnesses || {}).sort((a, b) => b[1].count - a[1].count);
    refs.harnesses.innerHTML =
      harnesses.length > 0
        ? harnesses
            .map(([h, info]) => `<span class="harness-tag">${escapeHtml(h)} (${info.count})</span>`)
            .join('')
        : `<span class="harness-tag">no harnesses yet</span>`;

    const roleSig = JSON.stringify(stream.members || {});
    if (roleSig !== this.inspectorCache.lastRoleSig) {
      this.inspectorCache.lastRoleSig = roleSig;
      refs.roleRoster.innerHTML = renderRoleRosterHtml(stream.members);
    }

    // Incrementally patch event tail (preserves open <details> cards!)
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
        refs.tailList.innerHTML = `<div class="muted-note tail-empty">No events captured for this filter yet.</div>`;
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
      det.className = `inspector-event-card${hadExisting ? ' tail-enter' : ''}`;
      det.dataset.eventKey = key;
      const tagsHtml = (ev.tags || [])
        .map((t) => `<span class="mini-tag">${escapeHtml(t)}</span>`)
        .join('');
      const pathsHtml = (ev.affectedPaths || [])
        .map((p) => `<code>${escapeHtml(p)}</code>`)
        .join(', ');

      det.innerHTML = `
        <summary class="inspector-event-summary">
          <div class="wire-top">
            <span class="wire-type-wrap">
              <span class="cat-dot cat-${escapeHtml(ev.category || 'workspace')}" aria-hidden="true"></span>
              <span class="wire-type">${escapeHtml(ev.type)}</span>
            </span>
            <span class="wire-seq">src #${ev.sourceSeq} · ${formatBytes(ev.totalBytes)} · ${formatClockTime(ev.ingestedAt)}</span>
          </div>
          <div class="wire-summary">${escapeHtml(ev.summary)}</div>
          <div class="wire-meta">
            <span>${escapeHtml(ev.harness)} · ${escapeHtml(ev.actor?.kind || 'n1')}:${escapeHtml(ev.actor?.id || '?')}</span>
            <span class="chain-${escapeHtml(ev.chainStatus)}">${escapeHtml(shortHash(ev.sourceHash, 12))}</span>
          </div>
        </summary>
        <div class="inspector-event-detail">
          <div class="detail-kv"><span>Bridge Seq</span><code>#${ev.bridgeSeq}</code></div>
          <div class="detail-kv"><span>Session</span><code>${escapeHtml(ev.sessionId)}</code></div>
          <div class="detail-kv"><span>Source Hash</span><code>${escapeHtml(ev.sourceHash)}</code></div>
          <div class="detail-kv"><span>Prev Hash</span><code>${escapeHtml(ev.sourcePrevHash)}</code></div>
          <div class="detail-kv"><span>Chain Check</span><code class="chain-${escapeHtml(ev.chainStatus)}">${escapeHtml(ev.chainStatus)}</code></div>
          <div class="detail-kv"><span>Payload / Blobs</span><code>${formatBytes(ev.payloadBytes)} / ${ev.blobCount} (${formatBytes(ev.blobBytes)})</code></div>
          ${pathsHtml ? `<div class="detail-kv"><span>Affected Paths</span><span>${pathsHtml}</span></div>` : ''}
          ${tagsHtml ? `<div class="detail-tags">${tagsHtml}</div>` : ''}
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

  // ---- Signature-Checked Selector Updates (Zero Dropdown Clobbering!) ----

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
    // 1. Principals switcher (populated purely from SSE snapshot!)
    const principals = Array.from(store.principalsById.values()).sort((a, b) =>
      a.principalId.localeCompare(b.principalId)
    );
    const principalOpts = [
      `<option value="system:admin">System Admin (All Tenants)</option>`,
      ...principals.map((p) => {
        const label = DEMO_ROLE_HINTS[p.principalId] || `${p.displayName} (${p.principalId})`;
        return `<option value="${escapeHtml(p.principalId)}">${escapeHtml(label)}</option>`;
      })
    ].join('');
    this._updateSelectIfChanged('principal-select', principalOpts, store.actor?.principalId);

    // 2. Tenants
    const activeTenants = Array.from(store.tenantsById.values())
      .filter((t) => t.status === 'active')
      .sort((a, b) => a.name.localeCompare(b.name));
    const tenantOpts = activeTenants
      .map((t) => `<option value="${escapeHtml(t.tenantId)}">${escapeHtml(t.name)} (${escapeHtml(t.slug)})</option>`)
      .join('');
    this._updateSelectIfChanged('filter-tenant', `<option value="">All Visible Tenants</option>${tenantOpts}`, store.tenantFilter);
    this._updateSelectIfChanged('cmd-group-tenant', `<option value="">Select Tenant…</option>${tenantOpts}`);

    // 3. Groups (filter-group respects active tenantFilter!)
    const allActiveGroups = Array.from(store.groupsById.values())
      .filter((g) => g.status === 'active')
      .sort((a, b) => a.name.localeCompare(b.name));
    const formatGroupOpt = (g) => {
      const tName = store.tenantsById.get(g.tenantId)?.name || g.tenantId;
      return `<option value="${escapeHtml(g.groupId)}">${escapeHtml(tName)} / ${escapeHtml(g.name)}</option>`;
    };
    const filteredGroupOpts = allActiveGroups
      .filter((g) => !store.tenantFilter || g.tenantId === store.tenantFilter)
      .map(formatGroupOpt)
      .join('');
    const allGroupOpts = allActiveGroups.map(formatGroupOpt).join('');

    this._updateSelectIfChanged('filter-group', `<option value="">All Visible Groups</option>${filteredGroupOpts}`, store.groupFilter);
    this._updateSelectIfChanged('cmd-repo-group', `<option value="">Select Group…</option>${allGroupOpts}`);
    this._updateSelectIfChanged('cmd-role-group', `<option value="">Select Group…</option>${allGroupOpts}`);

    // 4. Repos
    const allStreams = Array.from(store.streamsById.values()).sort((a, b) => a.name.localeCompare(b.name));
    const repoOpts = allStreams
      .map(
        (s) =>
          `<option value="${escapeHtml(s.repoId)}">${escapeHtml(s.tenantName)} / ${escapeHtml(s.groupName)} / ${escapeHtml(s.name)}</option>`
      )
      .join('');
    this._updateSelectIfChanged('cmd-role-repo', `<option value="">Select Repo…</option>${repoOpts}`);
  }
}
