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
  formatDurationMs,
  formatRelativeTime,
  renderCompactRoleGlyphsHtml,
  renderUsageBarHtml,
  shortEventLabel,
  shortHarnessCode,
  shortHash,
  slugifyCategoryName,
  svgGlyph,
  taskKindGlyphName
} from './formatters.js';
import { computeActivityStatus, computeEventLatencyMs } from './stream-store.js';
import { formatReadableTimestamp } from './time-range.js';

const $ = (id) => document.getElementById(id);

function formatTokenCompact(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(Math.round(num));
}

function isTaskActive(status) {
  return status !== 'completed' && status !== 'failed' && status !== 'crashed' && status !== 'cancelled';
}

function taskKindShortLabel(kind) {
  if (kind === 'subagent') return 'SUB';
  if (kind === 'subprocess' || kind === 'command') return 'PROC';
  if (kind === 'workflow') return 'FLOW';
  if (kind === 'chat') return 'CHAT';
  return 'TASK';
}

function formatTaskTreeHtml(tasks, selectedTaskId = '') {
  if (!tasks || !Array.isArray(tasks.flat) || tasks.flat.length === 0) return '';
  return tasks.flat
    .map((t) => {
      const active = isTaskActive(t.status);
      const failed = t.status === 'failed' || t.status === 'crashed';
      const statusCls = failed ? 'is-failed' : active ? 'is-running' : 'is-done';
      const selectedCls = selectedTaskId && selectedTaskId === t.id ? ' is-selected' : '';
      const depth = Math.min(4, t.depth || 0);
      const kindGlyph = svgGlyph(taskKindGlyphName(t.kind), 'glyph glyph-2xs');
      const kindTag = taskKindShortLabel(t.kind);
      const dur = t.durationMs > 0 ? formatDurationMs(t.durationMs) : '';
      const pct =
        active && typeof t.progressPct === 'number'
          ? Math.max(0, Math.min(100, Math.round(t.progressPct)))
          : null;
      const exitLabel =
        t.exitCode !== undefined && t.exitCode !== null
          ? `<span class="task-exit${t.exitCode === 0 ? ' is-ok' : ' is-err'}">exit ${t.exitCode}</span>`
          : '';
      const pidLabel = t.pid ? `<span class="task-meta-chip">pid:${escapeHtml(t.pid)}</span>` : '';
      const durLabel = dur ? `<span class="task-meta-chip">${escapeHtml(dur)}</span>` : '';
      const sorLabel = t.enrichment?.applied
        ? `<span class="task-sor-tag" title="Number One SoR context enriched (${t.enrichment.directivesCount || 0} directives, ${t.enrichment.lessonsCount || 0} lessons, ${t.enrichment.decisionsCount || 0} decisions · ${escapeHtml(shortHash(t.enrichment.digest, 10))})">SoR</span>`
        : '';
      const cmdHtml = t.command
        ? `<code class="task-cmd" title="${escapeHtml(t.command)}">${escapeHtml(t.command)}</code>`
        : '';
      const agentStr = t.agentRole ? `${t.agentName} (${t.agentRole})` : t.agentName || '';
      const progressHtml =
        pct !== null
          ? `<span class="task-progress" title="${pct}%"><span class="task-progress-track"><span class="task-progress-fill" style="width:${pct}%"></span></span><span class="task-progress-num">${pct}%</span></span>`
          : '';

      return `
        <button
          type="button"
          class="task-node ${statusCls}${selectedCls}"
          style="--task-depth:${depth}"
          data-task-id="${escapeHtml(t.id)}"
          title="${escapeHtml(`${t.title}${t.command ? ` — ${t.command}` : ''}${t.lastSummary ? `\n${t.lastSummary}` : ''}`)}"
        >
          <span class="task-guide" aria-hidden="true"></span>
          <span class="task-status-dot ${statusCls}" title="${escapeHtml(t.status)}"></span>
          <span class="task-kind-tag">${kindGlyph}${kindTag}</span>
          <span class="task-title">${escapeHtml(t.title || t.id)}</span>
          ${agentStr ? `<span class="task-agent">${escapeHtml(agentStr)}</span>` : ''}
          ${cmdHtml}
          <span class="task-right mono-stat">
            ${progressHtml}
            ${sorLabel}
            ${pidLabel}
            ${exitLabel}
            ${durLabel}
            <span class="task-ev-count">${t.windowEventCount || t.eventCount || 0}ev</span>
          </span>
        </button>
      `;
    })
    .join('');
}

export class BridgeRenderer {
  constructor(actions) {
    this.actions = actions;

    // Keyed DOM caches for non-destructive incremental patching
    this.streamRowCache = new Map(); // repoId -> { el, refs, lastPulsedSeq, lastSparkSig, lastUsageSig, lastTaskSig, moveKey }
    this.bucketCache = new Map(); // bucketKey -> { el, refs, roleSig, editorKey, actionSig }
    this.subgroupCache = new Map(); // groupId -> { el, refs, roleSig, editorKey, actionSig }

    // Wire & Audit incremental DOM tracking
    this.wireRenderedIds = new Set();
    this.auditRenderedSeqs = new Set();

    // Non-clobbering Stream Inspector build-once shell cache
    this.inspectorCache = {
      repoId: null,
      refs: null,
      renderedEventKeys: new Set(),
      lastFilter: 'all',
      lastTaskFilter: '',
      lastWindowSig: '',
      lastRoleSig: '',
      lastAuthoritySig: '',
      lastMoveSig: '',
      lastMergeSig: '',
      lastTasksSig: ''
    };

    this.selectorSignatures = new Map();
    this.lastPoiSig = '';
    this.lastFocusDetailsSig = '';
    this.lastCatSig = '';
    this.lastHarnessSig = '';
    this.lastNoticeId = 0;
    this.lastSettingsSig = '';
    this._lastRevealGeneration = 0;
    this._lastKpiRevealGeneration = 0;
    this._kpiDisplay = { totalEvents: 0, totalBytes: 0, eventsPerMinute: 0, avgLatencyMs: 0 };
    this._kpiTweenRaf = null;
  }

  resetCaches() {
    this.streamRowCache.clear();
    this.bucketCache.clear();
    this.subgroupCache.clear();
    this.wireRenderedIds.clear();
    this.auditRenderedSeqs.clear();
    this.selectorSignatures.clear();
    this.lastPoiSig = '';
    this.lastFocusDetailsSig = '';
    this.lastCatSig = '';
    this.lastHarnessSig = '';
    this.lastSettingsSig = '';
    this._lastRevealGeneration = 0;
    this._lastKpiRevealGeneration = 0;
    this._kpiDisplay = { totalEvents: 0, totalBytes: 0, eventsPerMinute: 0, avgLatencyMs: 0 };
    if (this._kpiTweenRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this._kpiTweenRaf);
      this._kpiTweenRaf = null;
    }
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
      lastTaskFilter: '',
      lastWindowSig: '',
      lastRoleSig: '',
      lastAuthoritySig: '',
      lastMoveSig: '',
      lastMergeSig: '',
      lastTasksSig: ''
    };
  }

  flush(dirty, store, transportMetrics) {
    const nowMs = Date.now();
    const view =
      dirty.telemetry || dirty.structure || dirty.rollups || dirty.clock || dirty.poi || dirty.timeRange
        ? typeof store.getCachedView === 'function'
          ? store.getCachedView(nowMs)
          : store.computeView(nowMs)
        : null;

    if (dirty.hudChrome) {
      this.syncHudChrome(store);
    }

    if (view) {
      this.renderArchivedToggle(view, store);
    }

    if (dirty.timeRange || dirty.clock || dirty.telemetry) {
      this.renderTimeRangeChrome(store, view?.timeWindow || store.getTimeWindowBounds(nowMs));
    }

    if (dirty.categoryNotice || dirty.structure) {
      this.renderCategoryChrome(store);
    }

    if (dirty.transport || dirty.clock) {
      this.renderTransportStatus(store, transportMetrics, nowMs);
    }

    if (dirty.runtime || dirty.transport) {
      this.renderRuntimeControls(store, transportMetrics);
    }

    if (dirty.selectors) {
      this.syncSelectors(store);
    }

    if (dirty.settings || dirty.selectors || dirty.structure || dirty.runtime) {
      const dlg = $('settings-dialog');
      if (dlg?.open) {
        this.renderSettingsMaintenance(store);
      }
    }

    if (view && (dirty.telemetry || dirty.clock || dirty.timeRange)) {
      this.renderPeripheralTelemetry(view, store);
    }

    if (view && (dirty.poi || dirty.telemetry || dirty.clock || dirty.timeRange || dirty.structure)) {
      this.renderFocusDetailsPanel(view, store, transportMetrics);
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

    if (dirty.audit || dirty.auditFullReset || dirty.clock || dirty.timeRange) {
      this.renderAuditJournal(store, dirty.auditFullReset || dirty.timeRange, nowMs);
    }

    if (dirty.integrity) {
      this.renderIntegrityBanner(store.lastIntegrityReport);
    }

    if (dirty.inspector || dirty.inspectorRebuild || ((dirty.clock || dirty.timeRange) && store.selectedRepoId)) {
      this.syncInspector(store, dirty.inspectorRebuild, nowMs);
    }
  }

  renderArchivedToggle(view, store) {
    const btn = $('toggle-archived-btn');
    const badge = $('archived-count-badge');
    const count = view?.archivedStreamCount ?? 0;
    if (badge && badge.textContent !== String(count)) {
      badge.textContent = String(count);
    }
    if (btn) {
      btn.setAttribute('aria-pressed', String(Boolean(store.showArchived)));
      btn.classList.toggle('is-active', Boolean(store.showArchived));
      btn.classList.toggle('has-items', count > 0);
      btn.title = store.showArchived
        ? `Hide persistent Archived category (${count} hidden stream${count === 1 ? '' : 's'})`
        : `Show persistent Archived category (${count} hidden stream${count === 1 ? '' : 's'})`;
    }
  }

  // ---- Splunk-Style Time Range Chrome ----

  renderTimeRangeChrome(store, bounds) {
    const btn = $('time-range-btn');
    const lbl = $('time-range-label');
    const tok = $('time-range-token');
    const dot = $('time-range-dot');
    const resetBtn = $('time-range-reset-btn');
    const preview = $('time-range-preview');
    const journalMeta = $('time-range-journal-meta');
    const hudWin = $('hud-window-badge');

    const loading = Boolean(store.historyStatus?.loading);
    if (lbl && lbl.textContent !== bounds.label) lbl.textContent = bounds.label;
    const tokenText = loading ? 'SYNC…' : bounds.token;
    if (tok && tok.textContent !== tokenText) tok.textContent = tokenText;
    if (dot) {
      dot.className = `time-mode-dot ${loading ? 'is-loading' : bounds.isLive ? 'is-live' : 'is-history'}`;
    }
    if (btn) {
      btn.classList.toggle('is-custom', !bounds.isDefault);
      btn.classList.toggle('is-loading', loading);
    }
    if (resetBtn) {
      resetBtn.hidden = Boolean(bounds.isDefault);
    }
    if (hudWin) {
      const wText = bounds.shortLabel || bounds.token;
      if (hudWin.textContent !== wText) hudWin.textContent = wText;
      hudWin.classList.toggle('is-history', !bounds.isLive);
      hudWin.classList.toggle('is-alltime', Boolean(bounds.isAllTime));
    }

    if (preview) {
      let desc = bounds.rangeDescription;
      if (loading) desc += ' · Streaming history over SSE…';
      else if (store.historyStatus?.truncated) {
        desc += ` · Capped at ${(store.historyStatus.deliveredCount || 0).toLocaleString()} ev`;
      }
      if (preview.textContent !== desc) preview.textContent = desc;
    }

    // Zero-CLS optical progress ribbon & glass hydration status pill on Karen stage
    const progBar = $('karen-progress-bar');
    const progFill = $('karen-progress-fill');
    const hydPill = $('karen-hydrate-pill');
    const hydText = $('karen-hydrate-text');
    const phase = store.historyStatus?.phase || (loading ? 'hydrating' : 'idle');
    const isRevealing = Boolean(store.revealState?.active) || phase === 'revealing';
    const showChrome = loading || isRevealing;
    if (progBar) {
      progBar.classList.toggle('is-visible', showChrome);
    }
    if (progFill) {
      const pct = loading
        ? Math.max(6, Math.min(96, Math.round((store.historyStatus?.progress || 0.08) * 100)))
        : 100;
      const wStr = `${pct}%`;
      if (progFill.style.width !== wStr) progFill.style.width = wStr;
    }
    if (hydPill) {
      hydPill.classList.toggle('is-visible', showChrome);
      hydPill.setAttribute('aria-hidden', String(!showChrome));
    }
    if (hydText && showChrome) {
      const delivered = store.historyStatus?.deliveredCount || 0;
      const ingested = store.historyStatus?.ingestedCount || 0;
      const label = loading
        ? delivered > 0
          ? `HYDRATING ${ingested.toLocaleString()} / ${delivered.toLocaleString()} EV`
          : 'STREAMING HISTORY…'
        : `REVEALING ${delivered > 0 ? delivered.toLocaleString() + ' EV' : bounds.shortLabel || bounds.token}`;
      if (hydText.textContent !== label) hydText.textContent = label;
    }

    if (journalMeta) {
      const jb = store.getEffectiveJournalBounds();
      const gText = jb.earliestEventAt
        ? `Genesis: ${formatReadableTimestamp(Date.parse(jb.earliestEventAt))} · ${(jb.totalStreamEvents || 0).toLocaleString()} ev`
        : 'Genesis: —';
      if (journalMeta.textContent !== gText) journalMeta.textContent = gText;
    }

    document.querySelectorAll('.tr-preset-item[data-preset-id]').forEach((item) => {
      item.classList.toggle('is-selected', item.dataset.presetId === bounds.presetId);
    });
  }

  renderCategoryChrome(store) {
    const addBtn = $('dash-add-category-btn');
    if (addBtn) {
      const owned = store.getOwnedTenants();
      addBtn.hidden = owned.length === 0;
    }

    const toast = $('category-toast');
    if (!toast) return;
    const notice = store.categoryNotice;
    if (!notice) {
      toast.hidden = true;
      return;
    }
    if (notice.id !== this.lastNoticeId || toast.hidden) {
      this.lastNoticeId = notice.id;
      toast.hidden = false;
      toast.className = `category-toast mono-stat ${notice.isError ? 'err' : 'ok'}`;
      toast.textContent = notice.message;
      toast.title = notice.message;
    }
  }

  // ---- HUD Chrome: FX Toggle (default OFF), Collapsible Tenant Dashboard, Utility Blade ----

  syncHudChrome(store) {
    const fxBtn = $('fx-toggle-btn');
    if (fxBtn) {
      fxBtn.setAttribute('aria-pressed', String(store.highlightEffectsEnabled));
      fxBtn.classList.toggle('is-active', store.highlightEffectsEnabled);
      const lbl = $('fx-toggle-label');
      if (lbl) lbl.textContent = store.highlightEffectsEnabled ? 'FX ON' : 'FX OFF';
    }

    const shell = $('app-viewport');
    const dashBody = $('tenant-dashboard-body');
    const dashBtn = $('dashboard-collapse-btn');
    if (shell) shell.classList.toggle('dashboard-collapsed', store.dashboardCollapsed);
    if (dashBody) {
      dashBody.setAttribute('aria-hidden', String(store.dashboardCollapsed));
      dashBody.inert = store.dashboardCollapsed;
    }
    if (dashBtn) dashBtn.setAttribute('aria-expanded', String(!store.dashboardCollapsed));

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
    const AUTH_ERROR_MESSAGES = {
      email_not_allowed:
        'That Google account is not authorized for this Bridge instance. Sign in with an authorized account or configure a Bearer token.',
      oauth_cancelled: 'Google sign-in was cancelled. Click Sign in with Google to try again.',
      oauth_failed: 'Google sign-in could not be completed. Please try again.'
    };

    const dot = $('sse-dot');
    const label = $('sse-state-label');
    const seqStat = $('journal-seq-stat');
    const fpsStat = $('sse-fps-stat');
    const lagStat = $('loop-lag-stat');
    const authBanner = $('auth-required-banner');
    const authBannerMsg = $('auth-banner-msg');
    const authBannerDeviceBtn = $('auth-banner-device-btn');
    const authBannerDeviceLabel = $('auth-banner-device-label');
    const authBannerLocalBtn = $('auth-banner-local-btn');
    const authBannerGoogleBtn = $('auth-banner-google-btn');
    const authBannerOpenBtn = $('auth-banner-open-btn');
    const oauthEnabled = Boolean(store.server.googleOAuthEnabled || tm.serverGoogleOAuthEnabled);
    const localAuthEnabled =
      store.server.localAuthEnabled !== undefined
        ? Boolean(store.server.localAuthEnabled)
        : tm.serverLocalAuthEnabled !== undefined
          ? Boolean(tm.serverLocalAuthEnabled)
          : true;
    const localNeedsSetup =
      store.server.localNeedsSetup !== undefined
        ? Boolean(store.server.localNeedsSetup)
        : Boolean(tm.serverLocalNeedsSetup);
    const storedDeviceKey = this.actions.getStoredDeviceKey?.() || null;

    if (authBannerDeviceBtn) {
      const showDeviceQuick = localAuthEnabled && !localNeedsSetup && Boolean(storedDeviceKey?.keyId);
      authBannerDeviceBtn.hidden = !showDeviceQuick;
      if (showDeviceQuick && authBannerDeviceLabel) {
        authBannerDeviceLabel.textContent = `1-Click: ${storedDeviceKey.deviceName || 'Device Key'}`;
      }
    }
    if (authBannerLocalBtn) {
      authBannerLocalBtn.hidden = !localAuthEnabled;
      authBannerLocalBtn.textContent = localNeedsSetup ? 'Create Admin Password' : 'Sign In';
      authBannerLocalBtn.className =
        localAuthEnabled && !localNeedsSetup && storedDeviceKey?.keyId
          ? 'btn btn-xs btn-subtle'
          : 'btn btn-xs btn-accent';
    }
    if (authBannerGoogleBtn) {
      authBannerGoogleBtn.hidden = !oauthEnabled;
    }
    if (authBannerOpenBtn) {
      authBannerOpenBtn.textContent = localAuthEnabled || oauthEnabled ? 'Token' : 'Set Token';
      authBannerOpenBtn.className =
        localAuthEnabled || oauthEnabled ? 'btn btn-xs btn-ghost' : 'btn btn-xs btn-accent';
    }

    if (tm.state === 'live') {
      dot.className = 'status-dot connected';
      label.textContent = 'LIVE';
      if (authBanner) authBanner.hidden = true;
    } else if (tm.state === 'unauthorized') {
      dot.className = 'status-dot error';
      label.textContent = 'AUTH';
      if (authBanner) {
        authBanner.hidden = false;
        const knownErr = store.authErrorCode && AUTH_ERROR_MESSAGES[store.authErrorCode];
        authBannerMsg.textContent =
          knownErr ||
          tm.lastErrorDetail ||
          (localAuthEnabled && localNeedsSetup
            ? 'First-time local setup: create an Admin password to start using Bridge.'
            : localAuthEnabled
              ? 'Sign in with Email & Password, your saved Device Security Key, or a Bearer token.'
              : oauthEnabled
                ? 'Sign in with Google or provide a Bearer token to open the live SSE stream.'
                : 'Provide a valid Bearer token to open the live SSE stream.');
        if (oauthEnabled) {
          this.actions.onAuthBannerVisible?.();
        }
      }
    } else if (tm.state === 'reconnecting') {
      dot.className = 'status-dot error';
      label.textContent = 'RETRY';
      if (authBanner && store.authErrorCode && AUTH_ERROR_MESSAGES[store.authErrorCode]) {
        authBanner.hidden = false;
        authBannerMsg.textContent = AUTH_ERROR_MESSAGES[store.authErrorCode];
      }
    } else {
      dot.className = 'status-dot';
      label.textContent = 'SYNC';
      if (authBanner && store.authErrorCode && AUTH_ERROR_MESSAGES[store.authErrorCode]) {
        authBanner.hidden = false;
        authBannerMsg.textContent = AUTH_ERROR_MESSAGES[store.authErrorCode];
      }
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
      tm.serverVersion ? `${tm.serverPlatform || 'service'} v${tm.serverVersion}` : tm.serverPlatform || viewerCfg?.platform || 'service'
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

  renderRuntimeControls(store, tm = null) {
    const switcherWrap = $('principal-switcher-wrap');
    const simControls = $('sim-controls');
    const simToggle = $('sim-toggle-btn');
    const userChip = $('auth-user-chip');
    const userAvatar = $('auth-user-avatar');
    const userLabel = $('auth-user-label');
    const adminPill = $('auth-admin-pill');
    const topbarSigninBtn = $('topbar-signin-btn');
    const topbarSigninLabel = $('topbar-signin-label');
    const topbarGoogleBtn = $('topbar-google-signin-btn');
    const settingsBtn = $('settings-btn');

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

    const oauthEnabled = Boolean(store.server.googleOAuthEnabled || tm?.serverGoogleOAuthEnabled);
    const localAuthEnabled =
      store.server.localAuthEnabled !== undefined
        ? Boolean(store.server.localAuthEnabled)
        : tm?.serverLocalAuthEnabled !== undefined
          ? Boolean(tm.serverLocalAuthEnabled)
          : true;
    const localNeedsSetup =
      store.server.localNeedsSetup !== undefined
        ? Boolean(store.server.localNeedsSetup)
        : Boolean(tm?.serverLocalNeedsSetup);
    const isCookieSignedIn = Boolean(
      store.actor &&
        (store.actor.authMethod === 'google_oauth' ||
          store.actor.authMethod === 'local_password' ||
          store.actor.authMethod === 'device_key')
    );

    if (settingsBtn) {
      settingsBtn.hidden = !store.actor;
    }

    if (userChip) {
      userChip.hidden = !isCookieSignedIn;
      if (isCookieSignedIn) {
        const display = store.actor.email || store.actor.displayName || store.actor.principalId;
        const initial = String(store.actor.displayName || store.actor.email || 'U')
          .trim()
          .charAt(0)
          .toUpperCase() || 'U';
        if (userAvatar && userAvatar.textContent !== initial) userAvatar.textContent = initial;
        if (userLabel && userLabel.textContent !== display) userLabel.textContent = display;
        if (adminPill) adminPill.hidden = !store.actor.isSystemAdmin;
      }
    }

    if (topbarSigninBtn) {
      const needsLocalSignIn =
        localAuthEnabled && !isCookieSignedIn && !store.server.devHeaderAuth && (!store.actor || tm?.state === 'unauthorized');
      topbarSigninBtn.hidden = !needsLocalSignIn;
      if (needsLocalSignIn && topbarSigninLabel) {
        topbarSigninLabel.textContent = localNeedsSetup ? 'Setup Admin' : 'Sign in';
      }
    }

    if (topbarGoogleBtn) {
      const needsGoogleSignIn =
        oauthEnabled && !isCookieSignedIn && !store.server.devHeaderAuth && (!store.actor || tm?.state === 'unauthorized');
      topbarGoogleBtn.hidden = !needsGoogleSignIn;
    }
  }

  // ---- Peripheral Data Framing the Karen Stream Visualization ----

  renderPeripheralTelemetry(view, store) {
    const t = view.totals;
    const pct = t.streamCount > 0 ? Math.round((t.verifiedChainCount / t.streamCount) * 100) : 100;
    const hotRatio = t.streamCount > 0 ? t.hotStreamCount / t.streamCount : 0;

    const circumference = 2 * Math.PI * 26;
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
    this._applyPeripheralKpis(t, store, setT);
    setT('hud-bytes-rate', `${formatBytes(t.bytesPerMinute)}/m`);
    setT('hud-tokens', formatTokenCompact(t.totalTokens || 0));
    setT('hud-topology', `${t.tenantCount}T·${t.groupCount}C·${t.ownerCount}O`);
    setT('dash-scope-meta', `${t.tenantCount}T · ${t.groupCount}C · ${t.streamCount}S`);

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

    // Right Wing: Intelligence Glyph Row (including Subtasks & Subprocesses)
    setT('hud-intel-lessons', String(t.lessonsCount));
    setT('hud-intel-directives', String(t.directivesCount));
    setT('hud-intel-crew', String(t.partySessionsCount + (t.categoryTotals.crew || 0)));
    const tasksText =
      t.activeTasksCount > 0 ? `${t.activeTasksCount}/${t.totalTasksCount}` : String(t.totalTasksCount || 0);
    setT('hud-intel-tasks', tasksText);
    const tasksCell = $('hud-intel-tasks')?.closest('.intel-cell');
    if (tasksCell) {
      tasksCell.classList.toggle('is-active-tasks', (t.activeTasksCount || 0) > 0);
      tasksCell.title = `Subtasks & Subprocesses: ${t.activeTasksCount || 0} active / ${t.totalTasksCount || 0} total (${t.subprocessesCount || 0} subprocesses)`;
    }
    setT('hud-intel-issues', String(t.openIssuesCount));
    setT('hud-intel-crashes', String(t.crashesCount));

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

    const wireBadge = $('blade-wire-badge');
    if (wireBadge) wireBadge.textContent = String(store.wireFrames.length);
  }

  renderFocusDetailsPanel(view, store, tm = null) {
    const el = $('viz-focus-details');
    if (!el) return;

    const clearBtn = $('viz3d-clear-focus-btn');
    if (clearBtn) clearBtn.hidden = !store.focusedRepoId;

    const stageState = this.actions.get3DState?.() || { mode: 'planets', waterPct: 70, planetsCount: view.totals.tenantCount || 0 };
    const modeLabel =
      stageState.mode === 'planets'
        ? 'BIOSPHERE PLANETS'
        : stageState.mode === 'neural'
          ? 'NEURAL MESH (1+4)'
          : stageState.mode === 'decks'
            ? 'SPATIAL DECKS (1+2)'
            : '2D OPTICAL';

    if (!store.focusedRepoId) {
      const t = view.totals;
      const totIn = t.totalInputTokens || 0;
      const totOut = t.totalOutputTokens || 0;
      const totCache = t.totalCacheReadTokens || 0;
      const cachePct = totIn > 0 ? Math.round((totCache / totIn) * 100) : 0;
      const waterPct = stageState.waterPct ?? 70;
      const hydroLevel = stageState.hydrologyLevel || 'GREEN';
      const hydroDrivers = Array.isArray(stageState.hydrologyDrivers) ? stageState.hydrologyDrivers : ['nominal'];
      const fleetQuake = stageState.quakeActive || null;
      const fleetTsunami = stageState.tsunamiActive || null;
      const p95 = t.p95LatencyMs ?? t.avgLatencyMs ?? 0;
      const sig = `fleet:${modeLabel}:${t.tenantCount}:${t.groupCount}:${t.streamCount}:${waterPct}:${hydroLevel}:${fleetQuake?.reason || ''}:${fleetTsunami?.reason || ''}:${p95}:${totIn}:${totOut}:${t.linesAdded || 0}:${t.linesRemoved || 0}:${t.activeAgentsCount || 0}:${t.toolCallsCount || 0}`;
      if (sig === this.lastFocusDetailsSig) return;
      this.lastFocusDetailsSig = sig;

      const waterCls = waterPct >= 60 ? 'viz-c-ok' : waterPct >= 38 ? 'viz-c-warn' : 'viz-c-err';
      const topTools = (t.topTools || []).slice(0, 4);
      const maxTool = Math.max(1, ...topTools.map((x) => x.count || 0));

      el.innerHTML = `
        <div class="viz-det-head">
          <div>
            <div class="viz-det-eyebrow">${escapeHtml(modeLabel)} · FLEET TELEMETRY</div>
            <h2 class="viz-det-title">${t.tenantCount} Planet${t.tenantCount === 1 ? '' : 's'} · ${t.groupCount} Landmass${t.groupCount === 1 ? '' : 'es'} · ${t.streamCount} Countries</h2>
          </div>
        </div>
        <div class="viz-kpi-grid cols-2">
          <div class="viz-kpi-card">
            <div class="viz-kpi-k">WATER / LAND (${escapeHtml(hydroLevel)})</div>
            <div class="viz-kpi-v ${waterCls}">${waterPct}% / ${100 - waterPct}%</div>
            <div class="viz-kpi-sub">${escapeHtml(hydroDrivers.slice(0, 2).join(' · '))}</div>
          </div>
          <div class="viz-kpi-card">
            <div class="viz-kpi-k">FLEET p95 LAT</div>
            <div class="viz-kpi-v viz-c-err">${p95} ms</div>
            <div class="viz-kpi-sub">avg ${t.avgLatencyMs || 0}ms · ${t.activeAgentsCount || 0} ag</div>
          </div>
          <div class="viz-kpi-card">
            <div class="viz-kpi-k">TOKENS (IN / OUT)</div>
            <div class="viz-kpi-v viz-c-pri">${formatTokenCompact(totIn)} / ${formatTokenCompact(totOut)}</div>
            <div class="viz-kpi-sub viz-c-ok">Cache ${cachePct}% · ${t.toolCallsCount || 0} tools</div>
          </div>
          <div class="viz-kpi-card">
            <div class="viz-kpi-k">CODE CHURN</div>
            <div class="viz-kpi-v"><span class="viz-c-ok">+${(t.linesAdded || 0).toLocaleString()}</span> <span class="viz-c-err">-${(t.linesRemoved || 0).toLocaleString()}</span></div>
            <div class="viz-kpi-sub">${formatBytes(t.totalBytes || 0)} total</div>
          </div>
        </div>
        ${fleetQuake || fleetTsunami ? `
          <div class="viz-geo-strip mono-stat">
            <div class="viz-geo-cell${fleetQuake ? ' is-quake' : ''}">
              <span class="viz-kpi-k">SEISMIC (LIVE)</span>
              <span class="${fleetQuake ? 'viz-c-err' : 'viz-c-ok'}">${fleetQuake ? `QUAKE · ${escapeHtml(fleetQuake.reason)} @ ${escapeHtml(fleetQuake.streamName)}` : 'QUIET'}</span>
            </div>
            <div class="viz-geo-cell${fleetTsunami ? ' is-tsunami' : ''}">
              <span class="viz-kpi-k">SURGE (LIVE)</span>
              <span class="${fleetTsunami ? 'viz-c-pri' : 'viz-c-ok'}">${fleetTsunami ? `TSUNAMI · ${escapeHtml(fleetTsunami.reason)} @ ${escapeHtml(fleetTsunami.streamName)}` : 'NOMINAL'}</span>
            </div>
          </div>
        ` : ''}
        ${topTools.length > 0 ? `
          <div class="viz-det-box">
            <div class="viz-det-box-title">FLEET TOP TOOLS</div>
            ${topTools.map((tool) => `
              <div class="viz-tool-row">
                <span class="truncate" title="${escapeHtml(tool.name)}">${escapeHtml(tool.name)}</span>
                <div class="viz-tool-track"><div class="viz-tool-fill" style="width:${Math.round(((tool.count || 0) / maxTool) * 100)}%"></div></div>
                <span class="text-right">${tool.count}</span>
              </div>
            `).join('')}
          </div>
        ` : ''}
      `;
      return;
    }

    const rawStream = store.streamsById.get(store.focusedRepoId);
    if (!rawStream) return;
    const snap = view.visibleStreams.find((s) => s.repoId === store.focusedRepoId) || rawStream;
    const m = snap.windowMetrics || snap.displayMetrics || {};
    const dm = snap.displayMetrics || m;
    const inTok = m.totalInputTokens ?? dm.totalInputTokens ?? 0;
    const outTok = m.totalOutputTokens ?? dm.totalOutputTokens ?? 0;
    const cacheTok = m.totalCacheReadTokens ?? dm.totalCacheReadTokens ?? 0;
    const cachePct = inTok > 0 ? Math.round((cacheTok / inTok) * 100) : 0;
    const p50 = m.p50LatencyMs ?? dm.p50LatencyMs ?? m.avgLatencyMs ?? 0;
    const p95 = m.p95LatencyMs ?? dm.p95LatencyMs ?? m.avgLatencyMs ?? 0;
    const maxL = m.maxLatencyMs ?? dm.maxLatencyMs ?? p95;
    const vMeta = this.actions.get3DStreamMeta?.(snap.repoId);
    const agentsCount = vMeta ? vMeta.activeAgents : Math.max(dm.activeAgentsCount || 0, m.activeTasksCount || 0);
    const consumersCount = vMeta ? vMeta.planetSatellites : Math.max(1, Object.keys(m.harnesses || dm.harnesses || {}).length);
    const addL = m.linesAdded ?? dm.linesAdded ?? 0;
    const delL = m.linesRemoved ?? dm.linesRemoved ?? 0;
    const kpiE = dm.officerKpis?.engineering ?? '—';
    const kpiS = dm.officerKpis?.security ?? '—';
    const kpiB = dm.officerKpis?.bridge ?? '—';
    const health = dm.healthScore ?? 100;
    const sessions = (dm.sessions || []).slice(0, 4);
    const topTools = (m.topTools?.length ? m.topTools : dm.topTools || []).slice(0, 5);
    const maxTool = Math.max(1, ...topTools.map((x) => x.count || 0));

    const quakeHere = stageState.quakeActive?.streamId === snap.repoId ? stageState.quakeActive : null;
    const tsunamiHere = stageState.tsunamiActive?.streamId === snap.repoId ? stageState.tsunamiActive : null;
    const sig = `focus:${snap.repoId}:${modeLabel}:${m.totalEvents}:${p50}:${p95}:${inTok}:${outTok}:${addL}:${delL}:${agentsCount}:${consumersCount}:${sessions.length}:${topTools.length}:${stageState.waterPct}:${quakeHere?.reason || ''}:${tsunamiHere?.reason || ''}`;
    if (sig === this.lastFocusDetailsSig) return;
    this.lastFocusDetailsSig = sig;

    el.innerHTML = `
      <div class="viz-det-head">
        <div>
          <div class="viz-det-eyebrow">${escapeHtml((snap.tenantName || '').toUpperCase())} / ${escapeHtml((snap.groupName || '').toUpperCase())}</div>
          <h2 class="viz-det-title">${escapeHtml(snap.name)}</h2>
        </div>
        <div class="viz-det-head-actions">
          <button type="button" class="btn btn-xs btn-hud" id="viz-det-inspect-btn" title="Open full Stream Inspector (RBAC / Emit)">Inspect</button>
          <button type="button" class="icon-btn" id="viz-det-unfocus-btn" title="Return to 3D Overview [Esc]" aria-label="Unfocus stream">${svgGlyph('close', 'glyph glyph-xs')}</button>
        </div>
      </div>

      <div class="viz-kpi-grid">
        <div class="viz-kpi-card">
          <div class="viz-kpi-k">p50 / p95</div>
          <div class="viz-kpi-v">${p50} / <span class="viz-c-err">${p95}ms</span></div>
          <div class="viz-kpi-sub">max ${maxL}ms · HP ${health}</div>
        </div>
        <div class="viz-kpi-card">
          <div class="viz-kpi-k">TOKENS</div>
          <div class="viz-kpi-v viz-c-pri">${formatTokenCompact(inTok)} in</div>
          <div class="viz-kpi-sub viz-c-ok">${formatTokenCompact(outTok)} · ${cachePct}%</div>
        </div>
        <div class="viz-kpi-card">
          <div class="viz-kpi-k">AGENTS / SAT</div>
          <div class="viz-kpi-v viz-c-warn">${agentsCount} people</div>
          <div class="viz-kpi-sub viz-c-pri">${consumersCount} satellites</div>
        </div>
      </div>

      <div class="viz-kpi-grid cols-2">
        <div class="viz-kpi-card">
          <div class="viz-kpi-k">CODE CHURN &amp; SIZE</div>
          <div class="viz-kpi-v"><span class="viz-c-ok">+${addL.toLocaleString()}</span> <span class="viz-c-err">-${delL.toLocaleString()}</span></div>
          <div class="viz-kpi-sub">${formatBytes(dm.totalBytes || m.totalBytes || 0)} · ${dm.activeSessionsCount || sessions.length} chats</div>
        </div>
        <div class="viz-kpi-card">
          <div class="viz-kpi-k">KPI (E / S / B)</div>
          <div class="viz-kpi-v viz-c-ok">${kpiE} / ${kpiS} / ${kpiB}</div>
          <div class="viz-kpi-sub">${m.toolCallsCount ?? dm.toolCallsCount ?? 0} tool calls</div>
        </div>
      </div>

      <div class="viz-geo-strip mono-stat">
        <div class="viz-geo-cell${quakeHere ? ' is-quake' : ''}">
          <span class="viz-kpi-k">SEISMIC (LIVE)</span>
          <span class="${quakeHere ? 'viz-c-err' : 'viz-c-ok'}">${quakeHere ? `QUAKE · ${escapeHtml(quakeHere.reason)}` : 'QUIET · 0 faults'}</span>
        </div>
        <div class="viz-geo-cell${tsunamiHere ? ' is-tsunami' : ''}">
          <span class="viz-kpi-k">SURGE (LIVE)</span>
          <span class="${tsunamiHere ? 'viz-c-pri' : 'viz-c-ok'}">${tsunamiHere ? `TSUNAMI · ${escapeHtml(tsunamiHere.reason)}` : 'NOMINAL · steady'}</span>
        </div>
      </div>

      ${sessions.length > 0 ? `
        <div class="viz-det-box">
          <div class="viz-det-box-title">ACTIVE CHATS &amp; SESSIONS (${dm.activeSessionsCount || sessions.length})</div>
          ${sessions.map((cs) => `
            <div class="viz-session-row">
              <span class="truncate" title="${escapeHtml(cs.lastSummary || cs.sessionId)}">${escapeHtml(cs.sessionId)}</span>
              <span class="viz-c-pri">${formatTokenCompact((cs.inputTokens || 0) + (cs.outputTokens || 0))} · ${cs.toolCallsCount || 0}t</span>
            </div>
          `).join('')}
        </div>
      ` : ''}

      ${topTools.length > 0 ? `
        <div class="viz-det-box">
          <div class="viz-det-box-title">TOP TOOLS</div>
          ${topTools.map((tool) => `
            <div class="viz-tool-row">
              <span class="truncate" title="${escapeHtml(tool.name)}">${escapeHtml(tool.name)}</span>
              <div class="viz-tool-track"><div class="viz-tool-fill" style="width:${Math.round(((tool.count || 0) / maxTool) * 100)}%"></div></div>
              <span class="text-right">${tool.count}</span>
            </div>
          `).join('')}
        </div>
      ` : ''}
    `;

    $('viz-det-inspect-btn')?.addEventListener('click', () => this.actions.onInspectStream?.(snap.repoId));
    $('viz-det-unfocus-btn')?.addEventListener('click', () => this.actions.onClearFocus?.());
  }

  renderPointOfInterestCallout(view, store) {
    const panel = $('hud-poi-panel');
    if (!panel) return;

    let target = store.hoveredPoint || store.lockedPoint;
    let mode = store.hoveredPoint ? 'TRACK' : store.lockedPoint ? 'LOCK' : 'TIP';

    if (!target) {
      const candidates = store.focusedRepoId
        ? view.visibleStreams.filter((s) => s.repoId === store.focusedRepoId)
        : view.visibleStreams;
      let newest = null;
      for (const s of candidates) {
        const list = s.windowEvents?.length ? s.windowEvents : store.focusedRepoId ? (s.displayEvents || []) : [];
        const last = list[list.length - 1];
        if (last && (!newest || (last.bridgeSeq || 0) > (newest.event.bridgeSeq || 0))) {
          newest = { repoId: s.repoId, event: last };
        }
      }
      target = newest;
    }

    if (!target || !target.event) {
      const winLbl = view.timeWindow?.label || 'active window';
      const emptySig = `empty:${winLbl}`;
      if (this.lastPoiSig !== emptySig) {
        this.lastPoiSig = emptySig;
        panel.innerHTML = `<div class="poi-empty">No events in ${escapeHtml(winLbl)}. Hover any stream point or expand Time Range.</div>`;
      }
      return;
    }

    const ev = target.event;
    const stream = store.streamsById.get(target.repoId);
    const sig = `${mode}:${target.repoId}:${ev.bridgeSeq}:${ev.sourceSeq}:${ev.taskStream?.id || ''}`;
    if (sig === this.lastPoiSig) return;
    this.lastPoiSig = sig;

    const firstPath = ev.affectedPaths?.[0] || '';
    const evSize = ev.totalBytes || ev.payloadBytes || 0;
    const evLat = computeEventLatencyMs(ev);

    // Rich subtask / subprocess lineage callout when present
    let lineageHtml = '';
    if (ev.taskStream || ev.agent || ev.command) {
      const tm = ev.taskStream;
      const ag = ev.agent;
      const taskLabel = tm
        ? `${taskKindShortLabel(tm.kind)} · ${tm.status}${typeof tm.progressPct === 'number' ? ` ${Math.round(tm.progressPct)}%` : ''}`
        : ag?.kind || 'EXEC';
      const agentName = ag?.name || tm?.agentName || '';
      const cmd = tm?.command || ev.command || '';
      const exitStr =
        tm?.exitCode !== undefined && tm?.exitCode !== null
          ? `exit ${tm.exitCode}`
          : ev.exitCode !== undefined && ev.exitCode !== null
            ? `exit ${ev.exitCode}`
            : '';
      const durStr = formatDurationMs(tm?.durationMs ?? ev.durationMs);
      lineageHtml = `
        <div class="poi-lineage mono-stat">
          <div class="poi-lineage-row">
            ${svgGlyph(taskKindGlyphName(tm?.kind), 'glyph glyph-2xs')}
            <span class="poi-lineage-tag">${escapeHtml(taskLabel)}</span>
            ${agentName ? `<span class="poi-lineage-agent">${escapeHtml(agentName)}</span>` : ''}
            ${exitStr || durStr ? `<span class="poi-lineage-stat">${escapeHtml([exitStr, durStr].filter(Boolean).join(' · '))}</span>` : ''}
          </div>
          ${cmd ? `<code class="poi-lineage-cmd" title="${escapeHtml(cmd)}">${escapeHtml(cmd)}</code>` : ''}
        </div>
      `;
    }

    // High-resolution domain telemetry detail (decomposed toolCalls[], diffs, git/exec/lesson fields)
    const tel = ev.telemetry;
    let hiResHtml = '';
    if (tel) {
      const parts = [];
      if (Array.isArray(tel.toolCalls) && tel.toolCalls.length > 0) {
        parts.push(`
          <div class="poi-tool-list">
            ${tel.toolCalls.slice(0, 4).map((tc) => `
              <div class="poi-tool-item">
                <span class="viz-c-warn">${escapeHtml(tc.name)}</span>
                <span class="truncate">${escapeHtml(tc.argsPreview || '')}</span>
                <span class="${tc.status === 'error' ? 'viz-c-err' : 'viz-c-ok'}">${tc.durationMs !== undefined ? `${tc.durationMs}ms` : tc.status || 'ok'}</span>
              </div>
            `).join('')}
          </div>
        `);
      }
      if (tel.diffPreview) {
        parts.push(`<pre class="poi-diff-pre">${escapeHtml(tel.diffPreview.slice(0, 240))}</pre>`);
      } else if (tel.stdoutExcerpt) {
        parts.push(`<pre class="poi-diff-pre">${escapeHtml(tel.stdoutExcerpt.slice(0, 220))}</pre>`);
      }
      if (tel.preventionRule) {
        parts.push(`<div class="poi-lineage mono-stat"><span class="viz-c-warn">Rule:</span> ${escapeHtml(tel.preventionRule.slice(0, 160))}</div>`);
      }
      hiResHtml = parts.join('');
    }

    panel.innerHTML = `
      <div class="poi-top">
        <span class="poi-mode poi-mode-${mode.toLowerCase()}">${mode}</span>
        <span class="cat-dot cat-${escapeHtml(ev.category || 'workspace')}"></span>
        <code class="poi-code">${escapeHtml(shortEventLabel(ev))} #${ev.sourceSeq}</code>
        <span class="poi-time mono-stat">${formatClockTime(ev.ingestedAt)}</span>
      </div>
      <div class="poi-stream">${escapeHtml(stream?.name || target.repoId)} <span class="poi-sub">· ${escapeHtml(ev.harness)}${tel?.model ? ` · ${escapeHtml(tel.model)}` : ''} · <span class="poi-size" title="Event size (upwards green bar)">↑${formatBytes(evSize)}</span> <span class="poi-lat" title="Ingest latency (downwards red bar)">↓${evLat}ms</span>${tel?.totalTokens ? ` · <span class="viz-c-pri">${formatTokenCompact(tel.totalTokens)} tok</span>` : ''}</span></div>
      <div class="poi-summary" title="${escapeHtml(ev.summary)}">${escapeHtml(ev.summary)}</div>
      ${lineageHtml}
      ${hiResHtml}
      <div class="poi-foot">
        <span class="mono-stat">${escapeHtml(shortHash(ev.sourceHash, 10))}${firstPath ? ` · ${escapeHtml(firstPath)}` : ''}</span>
        <div class="poi-actions">
          ${store.lockedPoint ? `<button type="button" class="icon-btn" id="poi-unlock-btn" title="Unlock reticle">${svgGlyph('close', 'glyph glyph-xs')}</button>` : ''}
          <button type="button" class="icon-btn" id="poi-inspect-btn" title="Inspect stream">${svgGlyph('inspect', 'glyph glyph-xs')}</button>
        </div>
      </div>
    `;

    $('poi-inspect-btn')?.addEventListener('click', () =>
      this.actions.onInspectStream(target.repoId, ev.taskStream?.id || '')
    );
    $('poi-unlock-btn')?.addEventListener('click', () => this.actions.onUnlockPoint());
  }

  // ---- Lower-Half Collapsible Tenant Dashboard + Category Maintenance Glyphs + Subtask Trees ----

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
      this._patchBucketHeader(bRec, bucket, collapsed, store);
      bRec.el.classList.toggle('is-collapsed', collapsed);
      bRec.refs.bodyWrap.setAttribute('aria-hidden', String(collapsed));
      bRec.refs.bodyWrap.inert = collapsed;

      // Render non-clobbering inline category create/edit/archive editor in bucket slot when active
      this._syncBucketEditorSlot(bRec, bucket, store);

      if (view.groupBy === 'tenant' && Array.isArray(bucket.subgroups)) {
        this._reconcileSubgroups(bRec.refs.content, bucket.subgroups, store, nowMs);
      } else {
        this._reconcileFlatBucket(bRec.refs.content, bucket, store, nowMs);
      }

      const currentAtIdx = container.children[bIdx];
      if (currentAtIdx !== bRec.el) {
        container.insertBefore(bRec.el, currentAtIdx || null);
      }
    });

    // Subtle GPU-composited staggered reveal on stream rows after a time-range reveal
    const revGen = store.revealState?.generation || 0;
    if (
      revGen > this._lastRevealGeneration &&
      typeof requestAnimationFrame === 'function' &&
      !(typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
    ) {
      this._lastRevealGeneration = revGen;
      let idx = 0;
      for (const rec of this.streamRowCache.values()) {
        if (idx >= 12) break;
        const rowEl = rec.el;
        if (!rowEl) continue;
        rowEl.classList.add('is-revealing');
        const delayMs = 24 + idx * 28;
        setTimeout(() => rowEl.classList.remove('is-revealing'), delayMs);
        idx += 1;
      }
    }
  }

  _applyPeripheralKpis(totals, store, setT) {
    const target = {
      totalEvents: totals.totalEvents || 0,
      totalBytes: totals.totalBytes || 0,
      eventsPerMinute: totals.eventsPerMinute || 0,
      avgLatencyMs: totals.avgLatencyMs || 0
    };
    const revGen = store.revealState?.generation || 0;
    const shouldTween =
      revGen > this._lastKpiRevealGeneration &&
      Boolean(store.revealState?.active) &&
      typeof requestAnimationFrame === 'function';

    if (!shouldTween) {
      // Allow an in-flight reveal tween to finish uninterrupted when totals have not changed
      if (
        this._kpiTweenRaf !== null &&
        this._kpiTarget &&
        this._kpiTarget.totalEvents === target.totalEvents &&
        this._kpiTarget.totalBytes === target.totalBytes
      ) {
        return;
      }
      if (this._kpiTweenRaf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this._kpiTweenRaf);
        this._kpiTweenRaf = null;
      }
      this._kpiTarget = { ...target };
      this._kpiDisplay = { ...target };
      setT('hud-total-events', target.totalEvents.toLocaleString());
      setT('hud-velocity', `${target.eventsPerMinute}/m`);
      setT('hud-bytes', formatBytes(target.totalBytes));
      setT('hud-latency', `${target.avgLatencyMs}ms`);
      return;
    }

    this._lastKpiRevealGeneration = revGen;
    this._kpiTarget = { ...target };
    if (this._kpiTweenRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this._kpiTweenRaf);
      this._kpiTweenRaf = null;
    }

    const from = { ...this._kpiDisplay };
    const startPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const durationMs = 460;

    const tick = (nowPerf) => {
      const raw = Math.min(1, Math.max(0, (nowPerf - startPerf) / durationMs));
      const eased = 1 - Math.pow(1 - raw, 3);
      const curEvents = Math.round(from.totalEvents + (target.totalEvents - from.totalEvents) * eased);
      const curBytes = Math.round(from.totalBytes + (target.totalBytes - from.totalBytes) * eased);
      const curEpm = Math.round((from.eventsPerMinute + (target.eventsPerMinute - from.eventsPerMinute) * eased) * 100) / 100;
      const curLat = Math.round(from.avgLatencyMs + (target.avgLatencyMs - from.avgLatencyMs) * eased);
      this._kpiDisplay = {
        totalEvents: curEvents,
        totalBytes: curBytes,
        eventsPerMinute: curEpm,
        avgLatencyMs: curLat
      };
      setT('hud-total-events', curEvents.toLocaleString());
      setT('hud-velocity', `${curEpm}/m`);
      setT('hud-bytes', formatBytes(curBytes));
      setT('hud-latency', `${curLat}ms`);

      if (raw < 1) {
        this._kpiTweenRaf = requestAnimationFrame(tick);
      } else {
        this._kpiTweenRaf = null;
      }
    };

    this._kpiTweenRaf = requestAnimationFrame(tick);
  }

  _createBucketSection(bucket) {
    const sec = document.createElement('section');
    sec.className = 'tenant-sector';
    sec.dataset.bucketKey = bucket.key;
    sec.innerHTML = `
      <header class="sector-head">
        <button type="button" class="sector-toggle" aria-expanded="true" data-ref="toggleBtn">
          <span class="sector-chev" data-ref="chev">${svgGlyph('chevronDown', 'glyph glyph-xs')}</span>
          <span class="sector-kind-glyph" data-ref="kindGlyph" hidden>${svgGlyph('tag', 'glyph glyph-xs')}</span>
          <h2 class="sector-title" data-ref="title"></h2>
        </button>
        <span class="cat-glyph-actions" data-ref="catActions"></span>
        <div class="sector-roles" data-ref="roles"></div>
        <div class="sector-metrics mono-stat">
          <span class="glyph-stat" title="Streams">${svgGlyph('layers', 'glyph glyph-xs')}<span data-ref="rStreams">0</span></span>
          <span class="glyph-stat" title="Window events">${svgGlyph('spark', 'glyph glyph-xs')}<span data-ref="rEvents">0</span></span>
          <span class="glyph-stat" title="Events per minute">${svgGlyph('bolt', 'glyph glyph-xs')}<span data-ref="rVel">0/m</span></span>
          <span class="glyph-stat" title="Footprint" data-ref="rBytes">0 B</span>
        </div>
      </header>
      <div class="sector-body-wrap" data-ref="bodyWrap" aria-hidden="false">
        <div class="sector-body-inner" data-ref="body">
          <div class="cat-editor-slot" data-ref="editorSlot"></div>
          <div class="sector-content" data-ref="content"></div>
        </div>
      </div>
    `;

    const refs = {
      toggleBtn: sec.querySelector('[data-ref="toggleBtn"]'),
      chev: sec.querySelector('[data-ref="chev"]'),
      kindGlyph: sec.querySelector('[data-ref="kindGlyph"]'),
      title: sec.querySelector('[data-ref="title"]'),
      catActions: sec.querySelector('[data-ref="catActions"]'),
      roles: sec.querySelector('[data-ref="roles"]'),
      rStreams: sec.querySelector('[data-ref="rStreams"]'),
      rEvents: sec.querySelector('[data-ref="rEvents"]'),
      rVel: sec.querySelector('[data-ref="rVel"]'),
      rBytes: sec.querySelector('[data-ref="rBytes"]'),
      bodyWrap: sec.querySelector('[data-ref="bodyWrap"]'),
      body: sec.querySelector('[data-ref="body"]'),
      editorSlot: sec.querySelector('[data-ref="editorSlot"]'),
      content: sec.querySelector('[data-ref="content"]')
    };

    refs.toggleBtn.addEventListener('click', () => this.actions.onToggleBucketCollapse(bucket.key));
    return { el: sec, refs, roleSig: '', actionSig: '', editorKey: '' };
  }

  _patchBucketHeader(bRec, bucket, collapsed, store) {
    const r = bucket.rollup;
    bRec.refs.title.textContent = bucket.label;
    bRec.refs.title.title = bucket.description || bucket.subtitle || bucket.label;
    bRec.refs.kindGlyph.hidden = bucket.groupBy !== 'group';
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

    // Category maintenance glyphs on Tenant header (+) or Category/Group header (✎ / 🗑)
    bRec.el.classList.toggle('is-system-archived', Boolean(bucket.isSystemArchived));
    if (store) {
      let desiredActionSig = 'none';
      if (bucket.groupBy === 'tenant' && store.canCreateCategory(bucket.tenantId)) {
        const isOpen =
          store.categoryAction?.mode === 'create' && store.categoryAction.tenantId === bucket.tenantId;
        desiredActionSig = `tenant-add:${bucket.tenantId}:${isOpen}`;
      } else if (bucket.groupBy === 'group' && bucket.isSystemArchived) {
        desiredActionSig = `group-sys-archived:${bucket.groupId}`;
      } else if (bucket.groupBy === 'group' && store.canManageCategory(bucket.groupId)) {
        const isEdit =
          store.categoryAction?.mode === 'edit' && store.categoryAction.groupId === bucket.groupId;
        const isArch =
          store.categoryAction?.mode === 'archive' && store.categoryAction.groupId === bucket.groupId;
        desiredActionSig = `group-ops:${bucket.groupId}:${isEdit}:${isArch}`;
      }

      if (desiredActionSig !== bRec.actionSig) {
        bRec.actionSig = desiredActionSig;
        bRec.refs.catActions.innerHTML = '';
        if (desiredActionSig.startsWith('tenant-add:')) {
          const isOpen =
            store.categoryAction?.mode === 'create' && store.categoryAction.tenantId === bucket.tenantId;
          const addBtn = document.createElement('button');
          addBtn.type = 'button';
          addBtn.className = `icon-btn cat-glyph-btn${isOpen ? ' is-active' : ''}`;
          addBtn.title = `Add category to ${bucket.label}`;
          addBtn.setAttribute('aria-label', `Add category to ${bucket.label}`);
          addBtn.innerHTML = svgGlyph('plus', 'glyph glyph-xs');
          addBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (store.collapsedBuckets.has(bucket.key)) {
              store.toggleBucketCollapse(bucket.key);
            }
            store.setCategoryAction({ mode: 'create', tenantId: bucket.tenantId });
          });
          bRec.refs.catActions.appendChild(addBtn);
        } else if (desiredActionSig.startsWith('group-sys-archived:')) {
          const badge = document.createElement('span');
          badge.className = 'sys-archived-pill mono-stat';
          badge.title = 'Persistent system category for hidden or unused streams (cannot be deleted)';
          badge.textContent = 'PERSISTENT · HIDDEN';
          bRec.refs.catActions.appendChild(badge);
        } else if (desiredActionSig.startsWith('group-ops:')) {
          this._appendCategoryGlyphButtons(bRec.refs.catActions, bucket.groupId, bucket.label, bucket.key, store);
        }
      }
    }
  }

  _appendCategoryGlyphButtons(container, groupId, name, bucketKeyToExpand, store) {
    const isEdit = store.categoryAction?.mode === 'edit' && store.categoryAction.groupId === groupId;
    const isArch = store.categoryAction?.mode === 'archive' && store.categoryAction.groupId === groupId;

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = `icon-btn cat-glyph-btn${isEdit ? ' is-active' : ''}`;
    editBtn.title = `Rename or edit category "${name}"`;
    editBtn.setAttribute('aria-label', `Edit category ${name}`);
    editBtn.innerHTML = svgGlyph('edit', 'glyph glyph-xs');
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (bucketKeyToExpand && store.collapsedBuckets.has(bucketKeyToExpand)) {
        store.toggleBucketCollapse(bucketKeyToExpand);
      }
      store.setCategoryAction({ mode: 'edit', groupId });
    });

    const archBtn = document.createElement('button');
    archBtn.type = 'button';
    archBtn.className = `icon-btn cat-glyph-btn cat-glyph-danger${isArch ? ' is-active' : ''}`;
    archBtn.title = `Archive category "${name}"`;
    archBtn.setAttribute('aria-label', `Archive category ${name}`);
    archBtn.innerHTML = svgGlyph('trash', 'glyph glyph-xs');
    archBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (bucketKeyToExpand && store.collapsedBuckets.has(bucketKeyToExpand)) {
        store.toggleBucketCollapse(bucketKeyToExpand);
      }
      store.setCategoryAction({ mode: 'archive', groupId });
    });

    container.appendChild(editBtn);
    container.appendChild(archBtn);
  }

  _archiveStateKey(groupId, store) {
    const group = store.groupsById.get(groupId);
    const activeCount = Array.from(store.streamsById.values()).filter((s) => s.groupId === groupId).length;
    const siblingIds = group
      ? store
          .getSiblingCategories(group.tenantId, groupId)
          .filter((g) => store.canRegisterInCategory(g.groupId) || store.isArchivedGroup(g.groupId))
          .map((g) => g.groupId)
          .join(',')
      : '';
    return `archive:${groupId}:${activeCount}:${siblingIds}`;
  }

  _syncBucketEditorSlot(bRec, bucket, store) {
    const act = store.categoryAction;
    let nextKey = '';
    if (bucket.groupBy === 'tenant' && act?.mode === 'create' && act.tenantId === bucket.tenantId) {
      nextKey = `create:${bucket.tenantId}`;
    } else if (bucket.groupBy === 'group' && act?.mode === 'edit' && act.groupId === bucket.groupId) {
      nextKey = `edit:${bucket.groupId}`;
    } else if (bucket.groupBy === 'group' && act?.mode === 'archive' && act.groupId === bucket.groupId) {
      nextKey = this._archiveStateKey(bucket.groupId, store);
    }

    if (nextKey === bRec.editorKey) return;
    bRec.editorKey = nextKey;
    bRec.refs.editorSlot.innerHTML = '';

    if (nextKey.startsWith('create:')) {
      bRec.refs.editorSlot.appendChild(this._buildCreateCategoryForm(bucket.tenantId, bucket.label, store));
    } else if (nextKey.startsWith('edit:')) {
      bRec.refs.editorSlot.appendChild(this._buildEditCategoryForm(bucket.groupId, store));
    } else if (nextKey.startsWith('archive:')) {
      bRec.refs.editorSlot.appendChild(this._buildArchiveCategoryBar(bucket.groupId, store));
    }
  }

  _buildCreateCategoryForm(tenantId, tenantLabel, store) {
    const form = document.createElement('form');
    form.className = 'cat-inline-form';
    form.dataset.catFormMode = 'create';
    form.dataset.tenantId = tenantId;
    form.innerHTML = `
      <span class="cat-inline-badge mono-stat">${svgGlyph('tag', 'glyph glyph-xs')}NEW CATEGORY</span>
      <input name="name" class="text-input text-xs cat-input-name" placeholder="Category name (e.g. Platform Core)" required maxlength="80" autocomplete="off" />
      <input name="slug" class="text-input text-xs mono-stat cat-input-slug" placeholder="auto-slug" maxlength="64" autocomplete="off" />
      <input name="description" class="text-input text-xs cat-input-desc" placeholder="Description (optional)" maxlength="160" autocomplete="off" />
      <div class="cat-inline-btns">
        <button type="submit" class="icon-btn cat-confirm-btn" title="Create category in ${escapeHtml(tenantLabel)}" aria-label="Confirm create category">${svgGlyph('check', 'glyph glyph-xs')}</button>
        <button type="button" class="icon-btn cat-cancel-btn" title="Cancel" aria-label="Cancel">${svgGlyph('close', 'glyph glyph-xs')}</button>
      </div>
    `;
    const nameIn = form.querySelector('[name="name"]');
    const slugIn = form.querySelector('[name="slug"]');
    let slugTouched = false;
    slugIn.addEventListener('input', () => {
      slugTouched = slugIn.value.trim().length > 0;
    });
    nameIn.addEventListener('input', () => {
      if (!slugTouched) slugIn.value = slugifyCategoryName(nameIn.value);
    });
    form.querySelector('.cat-cancel-btn').addEventListener('click', () => store.setCategoryAction(null));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = nameIn.value.trim();
      const slug = slugifyCategoryName(slugIn.value.trim() || name);
      const description = form.querySelector('[name="description"]').value.trim();
      if (!name || slug.length < 2) {
        store.showCategoryNotice('Category name must produce a slug of at least 2 characters.', true);
        return;
      }
      const btn = form.querySelector('.cat-confirm-btn');
      btn.disabled = true;
      const res = await this.actions.onCreateCategory(tenantId, { name, slug, description });
      btn.disabled = false;
      if (
        res?.ok &&
        store.categoryAction?.mode === 'create' &&
        store.categoryAction.tenantId === tenantId
      ) {
        store.setCategoryAction(null);
      }
    });
    queueMicrotask(() => nameIn.focus());
    return form;
  }

  _buildEditCategoryForm(groupId, store) {
    const group = store.groupsById.get(groupId);
    const form = document.createElement('form');
    form.className = 'cat-inline-form';
    form.dataset.catFormMode = 'edit';
    form.dataset.groupId = groupId;
    form.innerHTML = `
      <span class="cat-inline-badge mono-stat">${svgGlyph('edit', 'glyph glyph-xs')}EDIT</span>
      <input name="name" class="text-input text-xs cat-input-name" value="${escapeHtml(group?.name || '')}" placeholder="Category name" required maxlength="80" autocomplete="off" />
      <input name="description" class="text-input text-xs cat-input-desc" value="${escapeHtml(group?.description || '')}" placeholder="Description (optional)" maxlength="160" autocomplete="off" />
      <div class="cat-inline-btns">
        <button type="submit" class="icon-btn cat-confirm-btn" title="Save changes" aria-label="Save category changes">${svgGlyph('check', 'glyph glyph-xs')}</button>
        <button type="button" class="icon-btn cat-cancel-btn" title="Cancel" aria-label="Cancel">${svgGlyph('close', 'glyph glyph-xs')}</button>
      </div>
    `;
    const nameIn = form.querySelector('[name="name"]');
    form.querySelector('.cat-cancel-btn').addEventListener('click', () => store.setCategoryAction(null));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = nameIn.value.trim();
      const description = form.querySelector('[name="description"]').value.trim();
      if (!name) return;
      const btn = form.querySelector('.cat-confirm-btn');
      btn.disabled = true;
      const res = await this.actions.onUpdateCategory(groupId, { name, description });
      btn.disabled = false;
      if (
        res?.ok &&
        store.categoryAction?.mode === 'edit' &&
        store.categoryAction.groupId === groupId
      ) {
        store.setCategoryAction(null);
      }
    });
    queueMicrotask(() => {
      nameIn.focus();
      nameIn.select();
    });
    return form;
  }

  _buildArchiveCategoryBar(groupId, store) {
    const group = store.groupsById.get(groupId);
    const activeStreams = Array.from(store.streamsById.values()).filter((s) => s.groupId === groupId);
    const eligibleTargets = group
      ? store
          .getSiblingCategories(group.tenantId, groupId)
          .filter((g) => store.canRegisterInCategory(g.groupId) || store.isArchivedGroup(g.groupId))
      : [];

    const bar = document.createElement('form');
    bar.className = 'cat-inline-form cat-archive-confirm';
    bar.dataset.catFormMode = 'archive';
    bar.dataset.groupId = groupId;

    if (activeStreams.length === 0) {
      bar.innerHTML = `
        <span class="cat-inline-badge cat-badge-danger mono-stat">${svgGlyph('trash', 'glyph glyph-xs')}ARCHIVE</span>
        <span class="cat-confirm-text">Archive empty category <strong>${escapeHtml(group?.name || groupId)}</strong>?</span>
        <div class="cat-inline-btns">
          <button type="submit" class="icon-btn cat-confirm-danger" title="Confirm archive" aria-label="Confirm archive category">${svgGlyph('check', 'glyph glyph-xs')}</button>
          <button type="button" class="icon-btn cat-cancel-btn" title="Cancel" aria-label="Cancel">${svgGlyph('close', 'glyph glyph-xs')}</button>
        </div>
      `;
    } else if (eligibleTargets.length > 0) {
      const hasArchived = eligibleTargets.some((g) => store.isArchivedGroup(g.groupId));
      const opts = eligibleTargets
        .map((g) => {
          const isArch = store.isArchivedGroup(g.groupId);
          const lbl = isArch ? `${g.name} (Hidden)` : g.name;
          return `<option value="${escapeHtml(g.groupId)}"${hasArchived && isArch ? ' selected' : ''}>${escapeHtml(lbl)}</option>`;
        })
        .join('');
      bar.innerHTML = `
        <span class="cat-inline-badge cat-badge-danger mono-stat">${svgGlyph('trash', 'glyph glyph-xs')}ARCHIVE</span>
        <span class="cat-confirm-text">Move <strong>${activeStreams.length}</strong> stream${activeStreams.length === 1 ? '' : 's'} →</span>
        <select name="reassignGroupId" class="select-input select-xs">${opts}</select>
        <span class="cat-confirm-text">&amp; archive</span>
        <div class="cat-inline-btns">
          <button type="submit" class="icon-btn cat-confirm-danger" title="Move streams and archive category" aria-label="Confirm move and archive">${svgGlyph('check', 'glyph glyph-xs')}</button>
          <button type="button" class="icon-btn cat-cancel-btn" title="Cancel" aria-label="Cancel">${svgGlyph('close', 'glyph glyph-xs')}</button>
        </div>
      `;
    } else {
      bar.innerHTML = `
        <span class="cat-inline-badge cat-badge-danger mono-stat">${svgGlyph('alert', 'glyph glyph-xs')}BLOCKED</span>
        <span class="cat-confirm-text">Create another category in this tenant first to reassign ${activeStreams.length} active stream(s).</span>
        <div class="cat-inline-btns">
          <button type="button" class="icon-btn cat-cancel-btn" title="Close" aria-label="Close">${svgGlyph('close', 'glyph glyph-xs')}</button>
        </div>
      `;
    }

    bar.querySelector('.cat-cancel-btn')?.addEventListener('click', () => store.setCategoryAction(null));
    bar.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (activeStreams.length > 0 && eligibleTargets.length === 0) return;
      const targetId = bar.querySelector('[name="reassignGroupId"]')?.value || '';
      const btn = bar.querySelector('.cat-confirm-danger');
      if (btn) btn.disabled = true;
      const res = await this.actions.onArchiveCategory(groupId, targetId);
      if (btn) btn.disabled = false;
      if (
        res?.ok &&
        store.categoryAction?.mode === 'archive' &&
        store.categoryAction.groupId === groupId
      ) {
        store.setCategoryAction(null);
      }
    });
    return bar;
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
            <span class="group-tag-glyph">${svgGlyph('tag', 'glyph glyph-2xs')}</span>
            <span class="group-name" data-ref="name"></span>
            <span class="cat-glyph-actions" data-ref="catActions"></span>
            <div class="group-roles" data-ref="roles"></div>
            <span class="group-stats mono-stat" data-ref="rollup"></span>
          </div>
          <div class="cat-editor-slot" data-ref="editorSlot"></div>
          <div class="matrix-rows" data-ref="rows"></div>
        `;
        sgRec = {
          el: div,
          refs: {
            name: div.querySelector('[data-ref="name"]'),
            catActions: div.querySelector('[data-ref="catActions"]'),
            roles: div.querySelector('[data-ref="roles"]'),
            rollup: div.querySelector('[data-ref="rollup"]'),
            editorSlot: div.querySelector('[data-ref="editorSlot"]'),
            rows: div.querySelector('[data-ref="rows"]')
          },
          roleSig: '',
          actionSig: '',
          editorKey: ''
        };
        this.subgroupCache.set(sg.groupId, sgRec);
      }

      sgRec.el.classList.toggle('is-system-archived', Boolean(sg.isSystemArchived));
      sgRec.refs.name.textContent = sg.name;
      sgRec.refs.name.title = sg.description || `${sg.name} (${sg.slug})`;
      sgRec.refs.rollup.textContent = `${sg.rollup.totalEvents} · ${sg.rollup.eventsPerMinute}/m · ${formatBytes(sg.rollup.totalBytes)}`;
      const rSig = JSON.stringify(sg.members || {});
      if (rSig !== sgRec.roleSig) {
        sgRec.roleSig = rSig;
        sgRec.refs.roles.innerHTML = renderCompactRoleGlyphsHtml(sg.members);
      }

      // Category edit/archive glyphs on each Category band header (protected for persistent 'Archived')
      const canManage = !sg.isSystemArchived && store.canManageCategory(sg.groupId);
      const isEdit = !sg.isSystemArchived && store.categoryAction?.mode === 'edit' && store.categoryAction.groupId === sg.groupId;
      const isArch = !sg.isSystemArchived && store.categoryAction?.mode === 'archive' && store.categoryAction.groupId === sg.groupId;
      const aSig = sg.isSystemArchived
        ? `sys-archived:${sg.groupId}`
        : canManage
          ? `${sg.groupId}:${isEdit}:${isArch}`
          : 'none';
      if (aSig !== sgRec.actionSig) {
        sgRec.actionSig = aSig;
        sgRec.refs.catActions.innerHTML = '';
        if (sg.isSystemArchived) {
          const badge = document.createElement('span');
          badge.className = 'sys-archived-pill mono-stat';
          badge.title = 'Persistent system category for hidden or unused streams (cannot be deleted)';
          badge.textContent = 'PERSISTENT · HIDDEN';
          sgRec.refs.catActions.appendChild(badge);
        } else if (canManage) {
          this._appendCategoryGlyphButtons(sgRec.refs.catActions, sg.groupId, sg.name, null, store);
        }
      }

      // Non-clobbering inline category editor inside subgroup band
      const eKey = isEdit ? `edit:${sg.groupId}` : isArch ? this._archiveStateKey(sg.groupId, store) : '';
      if (eKey !== sgRec.editorKey) {
        sgRec.editorKey = eKey;
        sgRec.refs.editorSlot.innerHTML = '';
        if (isEdit) {
          sgRec.refs.editorSlot.appendChild(this._buildEditCategoryForm(sg.groupId, store));
        } else if (isArch) {
          sgRec.refs.editorSlot.appendChild(this._buildArchiveCategoryBar(sg.groupId, store));
        }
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
        listEl.innerHTML = `<div class="dash-empty-inline">No streams in category</div>`;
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
    const wrap = document.createElement('div');
    wrap.className = 'stream-entry';
    wrap.dataset.repoId = stream.repoId;
    wrap.innerHTML = `
      <div class="matrix-row" data-ref="rowEl">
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
          <button type="button" class="icon-btn" data-ref="archiveBtn" hidden title="Archive stream (hide into Archived category)" aria-label="Archive stream">${svgGlyph('archive', 'glyph glyph-xs')}</button>
          <button type="button" class="icon-btn" data-ref="moveBtn" hidden title="Move stream to another category" aria-label="Move stream category">${svgGlyph('move', 'glyph glyph-xs')}</button>
          <button type="button" class="icon-btn" data-ref="mergeBtn" hidden title="Merge stream into another stream" aria-label="Merge stream">${svgGlyph('merge', 'glyph glyph-xs')}</button>
          <button type="button" class="icon-btn cat-glyph-danger" data-ref="deleteBtn" hidden title="Delete stream" aria-label="Delete stream">${svgGlyph('trash', 'glyph glyph-xs')}</button>
          <button type="button" class="icon-btn" data-ref="pauseBtn" title="Freeze stream locally (non-blocking)"></button>
          <button type="button" class="icon-btn" data-ref="focusBtn" title="Lock target on Karen stream canvas">${svgGlyph('target', 'glyph glyph-xs')}</button>
          <button type="button" class="icon-btn" data-ref="inspectBtn" title="Inspect stream details">${svgGlyph('inspect', 'glyph glyph-xs')}</button>
        </div>
      </div>
      <div class="row-move-slot" data-ref="moveSlot"></div>
      <div class="task-tree-wrap" data-ref="taskTree" hidden></div>
    `;

    const q = (k) => wrap.querySelector(`[data-ref="${k}"]`);
    const refs = {
      rowEl: q('rowEl'),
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
      archiveBtn: q('archiveBtn'),
      moveBtn: q('moveBtn'),
      mergeBtn: q('mergeBtn'),
      deleteBtn: q('deleteBtn'),
      pauseBtn: q('pauseBtn'),
      focusBtn: q('focusBtn'),
      inspectBtn: q('inspectBtn'),
      moveSlot: q('moveSlot'),
      taskTree: q('taskTree')
    };

    refs.nameBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.actions.onFocusStream(stream.repoId);
    });
    refs.rowEl.addEventListener('click', (e) => {
      if (e.target.closest('button, a, input, select')) return;
      this.actions.onFocusStream(stream.repoId);
    });
    refs.inspectBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.actions.onInspectStream(stream.repoId);
    });
    refs.pauseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.actions.onToggleStreamPause(stream.repoId);
    });
    refs.focusBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.actions.onFocusStream(stream.repoId);
    });
    refs.archiveBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.actions.onArchiveStream?.(stream.repoId);
    });
    refs.moveBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.actions.onOpenMoveStream?.(stream.repoId);
    });
    refs.mergeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.actions.onOpenMergeStream?.(stream.repoId);
    });
    refs.deleteBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.actions.onOpenDeleteStream?.(stream.repoId);
    });
    refs.rowEl.addEventListener('mouseenter', () => this.actions.onHoverStream?.(stream.repoId));
    refs.rowEl.addEventListener('mouseleave', () => this.actions.onHoverStream?.(null));

    refs.intel.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-toggle-tasks]');
      if (!btn) return;
      e.stopPropagation();
      this.actions.onToggleStreamTasks?.(stream.repoId, btn.dataset.expanded === 'true');
    });

    refs.taskTree.addEventListener('click', (e) => {
      const node = e.target.closest('[data-task-id]');
      if (!node) return;
      e.stopPropagation();
      this.actions.onInspectStream(stream.repoId, node.dataset.taskId || '');
    });

    return {
      el: wrap,
      refs,
      lastPulsedSeq: 0,
      lastSparkSig: '',
      lastUsageSig: '',
      lastTaskSig: '',
      moveKey: ''
    };
  }

  _patchStreamMatrixRow(rec, rawStream, store, nowMs) {
    const stream = rawStream.windowMetrics
      ? rawStream
      : { ...rawStream, ...store.getStreamWindowSnapshot(rawStream, nowMs) };
    const m = stream.windowMetrics || stream.displayMetrics;
    const liveStatus = computeActivityStatus(stream.displayMetrics?.lastActivityAt, nowMs);
    const r = rec.refs;
    const isArchived = store.isArchivedGroup(stream.groupId);

    r.rowEl.classList.toggle('is-paused', stream.paused);
    r.rowEl.classList.toggle('is-focused', store.focusedRepoId === stream.repoId);
    r.rowEl.classList.toggle('is-hovered', store.hoveredRepoId === stream.repoId);
    r.rowEl.classList.toggle('is-archived-stream', isArchived);

    r.beacon.className = `beacon-dot status-${stream.paused ? 'paused' : liveStatus}`;
    r.beacon.title = stream.paused ? `Paused (+${stream.pausedBuffer.length} buffered)` : liveStatus;
    r.nameBtn.textContent = stream.name;
    r.nameBtn.title = `${stream.tenantName} / ${stream.groupName} (${stream.slug}) · ${stream.effectiveAuthority?.highestRoleLabel || 'Reader'}`;

    const ownerShort = stream.ownerDisplayName.split(' ')[0] || stream.ownerId;
    r.ownerMeta.innerHTML = `${svgGlyph('user', 'glyph glyph-2xs')}${escapeHtml(ownerShort)}`;
    r.branchMeta.innerHTML = `${svgGlyph('branch', 'glyph glyph-2xs')}${escapeHtml(stream.defaultBranch || 'main')}`;
    r.ageMeta.textContent = stream.paused
      ? `+${stream.pausedBuffer.length}`
      : formatRelativeTime(stream.displayMetrics?.lastActivityAt, nowMs);
    r.ageMeta.classList.toggle('is-buffered', stream.paused && stream.pausedBuffer.length > 0);

    // Bi-directional vertical bars synchronized to active Splunk History window
    const alignedBars = store.getAlignedTelemetryBars(stream, nowMs);
    const sparkSig = alignedBars.map((b) => `${b.sizeBytes}:${b.latencyMs}`).join(',');
    if (sparkSig !== rec.lastSparkSig) {
      rec.lastSparkSig = sparkSig;
      r.spark.innerHTML = buildBiDirectionalBarSvg(alignedBars, 24);
      r.spark.title = 'Upwards green bars: event size (bytes) · Downwards red bars: ingest latency (ms)';
    }
    const avgLat = store.getStreamAvgLatencyMs(stream, nowMs);
    r.velNum.textContent = `${m.eventsPerMinute}/m · ${formatBytes(m.totalBytes)} · ${avgLat}ms`;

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
        : 'No harness telemetry in active window';
    }

    // Minimal glyph intelligence counters + interactive Subtasks & Subprocesses toggle glyph
    const tasks = stream.windowTasks || { flat: [], activeCount: 0, totalCount: 0, subprocessCount: 0 };
    const tasksExpanded = store.isStreamTasksExpanded(stream.repoId, tasks.activeCount > 0);
    const bestKpi =
      m.officerKpis?.security ?? m.officerKpis?.engineering ?? m.officerKpis?.bridge ?? null;
    const taskToggleHtml =
      tasks.totalCount > 0
        ? `<button type="button" class="ig-btn ig-tasks${tasks.activeCount > 0 ? ' is-running' : ''}${tasksExpanded ? ' is-expanded' : ''}" data-toggle-tasks="1" data-expanded="${tasksExpanded}" title="Toggle ${tasks.totalCount} subtask(s) & subprocess(es) (${tasks.activeCount} active)">${svgGlyph('subtask', 'glyph glyph-2xs')}<span>${tasks.activeCount > 0 ? `${tasks.activeCount}/${tasks.totalCount}` : tasks.totalCount}</span></button>`
        : '';

    const intelHtml = `
      ${taskToggleHtml}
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

    // Quick Archive / Hide button (moves stream straight into Tenant's persistent 'Archived' category)
    const canManageRepo = Boolean(stream.effectiveAuthority?.canManageRepo);
    const canArchiveHere =
      canManageRepo &&
      !isArchived &&
      Boolean(store.getArchivedGroupForTenant(stream.tenantId));
    r.archiveBtn.hidden = !canArchiveHere;

    // Stream maintenance glyphs (Move ⇄ / Restore, Merge, Delete) gated by RBAC
    const moveTargets = store.getMoveTargetCategories(stream);
    const mergeTargets = store.getMergeTargetStreams(stream);
    const isMoving =
      store.categoryAction?.mode === 'move-stream' && store.categoryAction.repoId === stream.repoId;
    const isMerging =
      store.categoryAction?.mode === 'merge-stream' && store.categoryAction.repoId === stream.repoId;
    const isDeleting =
      store.categoryAction?.mode === 'delete-stream' && store.categoryAction.repoId === stream.repoId;

    r.moveBtn.hidden = moveTargets.length === 0;
    r.moveBtn.classList.toggle('is-active', isMoving);
    r.moveBtn.title = isArchived
      ? 'Restore stream to an active category'
      : 'Move stream to another category';
    r.mergeBtn.hidden = !canManageRepo || mergeTargets.length === 0;
    r.mergeBtn.classList.toggle('is-active', isMerging);
    r.deleteBtn.hidden = !canManageRepo;
    r.deleteBtn.classList.toggle('is-active', isDeleting);

    // Non-clobbering inline stream maintenance strip (move / merge / delete)
    const cumulativeEvents = stream.displayMetrics?.totalEvents || 0;
    const nextMoveKey = isMoving
      ? `move:${stream.repoId}:${moveTargets.map((g) => g.groupId).join(',')}`
      : isMerging
        ? `merge:${stream.repoId}:${mergeTargets.map((t) => `${t.repoId}:${t.groupId}:${t.name}:${t.slug}`).join(',')}`
        : isDeleting
          ? `delete:${stream.repoId}`
          : '';
    if (nextMoveKey !== rec.moveKey) {
      rec.moveKey = nextMoveKey;
      r.moveSlot.innerHTML = '';
      if (isMoving && moveTargets.length > 0) {
        const form = document.createElement('form');
        form.className = 'cat-inline-form move-cat-bar';
        form.dataset.catFormMode = 'move-stream';
        const opts = moveTargets
          .map((g) => {
            const lbl = store.isArchivedGroup(g.groupId) ? `${g.name} (Hidden)` : g.name;
            return `<option value="${escapeHtml(g.groupId)}">${escapeHtml(lbl)}</option>`;
          })
          .join('');
        form.innerHTML = `
          <span class="cat-inline-badge mono-stat">${svgGlyph('move', 'glyph glyph-xs')}${isArchived ? 'RESTORE' : 'MOVE'}</span>
          <span class="cat-confirm-text">${isArchived ? 'Restore' : 'Move'} <code>${escapeHtml(stream.name)}</code> to</span>
          <select name="targetGroupId" class="select-input select-xs">${opts}</select>
          <div class="cat-inline-btns">
            <button type="submit" class="icon-btn cat-confirm-btn" title="Move stream" aria-label="Confirm move stream">${svgGlyph('check', 'glyph glyph-xs')}</button>
            <button type="button" class="icon-btn cat-cancel-btn" title="Cancel" aria-label="Cancel">${svgGlyph('close', 'glyph glyph-xs')}</button>
          </div>
        `;
        form.querySelector('.cat-cancel-btn').addEventListener('click', () => store.setCategoryAction(null));
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const targetGroupId = form.querySelector('[name="targetGroupId"]').value;
          const btn = form.querySelector('.cat-confirm-btn');
          btn.disabled = true;
          const res = await this.actions.onMoveStreamCategory(stream.repoId, targetGroupId);
          btn.disabled = false;
          if (
            res?.ok &&
            store.categoryAction?.mode === 'move-stream' &&
            store.categoryAction.repoId === stream.repoId
          ) {
            store.setCategoryAction(null);
          }
        });
        r.moveSlot.appendChild(form);
      } else if (isMerging && mergeTargets.length > 0) {
        const form = document.createElement('form');
        form.className = 'cat-inline-form move-cat-bar merge-stream-bar';
        form.dataset.catFormMode = 'merge-stream';
        const opts = mergeTargets
          .map((t) => {
            const evCount = t.displayMetrics?.totalEvents || 0;
            return `<option value="${escapeHtml(t.repoId)}">${escapeHtml(`${t.name} [${t.groupName}] · ${t.slug} (${evCount} ev)`)}</option>`;
          })
          .join('');
        form.innerHTML = `
          <span class="cat-inline-badge mono-stat">${svgGlyph('merge', 'glyph glyph-xs')}MERGE</span>
          <span class="cat-confirm-text">Merge <code>${escapeHtml(stream.name)}</code> (${cumulativeEvents} ev) into</span>
          <select name="targetRepoId" class="select-input select-xs" aria-label="Target stream to merge into">${opts}</select>
          <span class="cat-confirm-text">&amp; remove source</span>
          <div class="cat-inline-btns">
            <button type="submit" class="icon-btn cat-confirm-btn" title="Merge into selected stream and remove source" aria-label="Confirm merge stream">${svgGlyph('check', 'glyph glyph-xs')}</button>
            <button type="button" class="icon-btn cat-cancel-btn" title="Cancel" aria-label="Cancel">${svgGlyph('close', 'glyph glyph-xs')}</button>
          </div>
        `;
        form.querySelector('.cat-cancel-btn').addEventListener('click', () => store.setCategoryAction(null));
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const targetRepoId = form.querySelector('[name="targetRepoId"]').value;
          const btn = form.querySelector('.cat-confirm-btn');
          btn.disabled = true;
          const res = await this.actions.onMergeStream?.(stream.repoId, targetRepoId);
          btn.disabled = false;
          if (
            res?.ok &&
            store.categoryAction?.mode === 'merge-stream' &&
            store.categoryAction.repoId === stream.repoId
          ) {
            store.setCategoryAction(null);
          }
        });
        r.moveSlot.appendChild(form);
      } else if (isDeleting && canManageRepo) {
        const form = document.createElement('form');
        form.className = 'cat-inline-form move-cat-bar cat-archive-confirm delete-stream-bar';
        form.dataset.catFormMode = 'delete-stream';
        form.innerHTML = `
          <span class="cat-inline-badge cat-badge-danger mono-stat">${svgGlyph('trash', 'glyph glyph-xs')}DELETE</span>
          <span class="cat-confirm-text">Delete stream <code>${escapeHtml(stream.name)}</code> (${cumulativeEvents} ev)? Audit journal stays intact.</span>
          <div class="cat-inline-btns">
            <button type="submit" class="icon-btn cat-confirm-danger" title="Confirm delete stream" aria-label="Confirm delete stream">${svgGlyph('check', 'glyph glyph-xs')}</button>
            <button type="button" class="icon-btn cat-cancel-btn" title="Cancel" aria-label="Cancel">${svgGlyph('close', 'glyph glyph-xs')}</button>
          </div>
        `;
        form.querySelector('.cat-cancel-btn').addEventListener('click', () => store.setCategoryAction(null));
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const btn = form.querySelector('.cat-confirm-danger');
          btn.disabled = true;
          const res = await this.actions.onDeleteStream?.(stream.repoId);
          btn.disabled = false;
          if (
            res?.ok &&
            store.categoryAction?.mode === 'delete-stream' &&
            store.categoryAction.repoId === stream.repoId
          ) {
            store.setCategoryAction(null);
          }
        });
        r.moveSlot.appendChild(form);
      }
    }

    // Subtasks & Subprocesses expandable hairline tree
    const showTree = tasks.totalCount > 0 && tasksExpanded;
    r.taskTree.hidden = !showTree;
    if (showTree) {
      const taskSig = tasks.flat
        .map((t) => `${t.id}:${t.status}:${t.progressPct ?? ''}:${t.windowEventCount}:${t.exitCode ?? ''}:${t.durationMs ?? ''}`)
        .join('|');
      if (taskSig !== rec.lastTaskSig) {
        rec.lastTaskSig = taskSig;
        r.taskTree.innerHTML = formatTaskTreeHtml(tasks);
      }
    } else if (rec.lastTaskSig) {
      rec.lastTaskSig = '';
      r.taskTree.innerHTML = '';
    }

    r.pauseBtn.innerHTML = svgGlyph(stream.paused ? 'play' : 'pause', 'glyph glyph-xs');
    r.pauseBtn.classList.toggle('is-active', stream.paused);
    r.pauseBtn.title = stream.paused
      ? `Resume stream (${stream.pausedBuffer.length} buffered)`
      : 'Freeze stream locally (non-blocking)';
    r.focusBtn.classList.toggle('is-active', store.focusedRepoId === stream.repoId);

    if (
      store.highlightEffectsEnabled &&
      !stream.paused &&
      stream.lastArrivalSeq > rec.lastPulsedSeq &&
      rec.lastPulsedSeq !== 0
    ) {
      r.rowEl.classList.remove('pulse-hit');
      void r.rowEl.offsetWidth;
      r.rowEl.classList.add('pulse-hit');
    }
    rec.lastPulsedSeq = stream.lastArrivalSeq;
  }

  patchAllRollups(view) {
    for (const bucket of view.buckets) {
      const bRec = this.bucketCache.get(bucket.key);
      if (bRec) {
        const collapsed = bRec.el.classList.contains('is-collapsed');
        this._patchBucketHeader(bRec, bucket, collapsed, null);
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

  // ---- On-Demand Utility Blade: Live SSE Wire & Window-Scoped Audit Journal ----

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
    const visibleAudit = store.getWindowAuditEvents(nowMs);
    if (countMeta) {
      countMeta.textContent = `${visibleAudit.length} · ${shortHash(store.bridgeHash, 10)}`;
    }

    if (fullReset) {
      this.auditRenderedSeqs.clear();
      list.innerHTML = '';
    }

    if (visibleAudit.length === 0) {
      if (!list.querySelector('.audit-empty')) {
        list.innerHTML = `<div class="dash-empty audit-empty">No journal entries in active time range.</div>`;
      }
      return;
    }
    const empty = list.querySelector('.audit-empty');
    if (empty) empty.remove();

    const unseen = visibleAudit.filter((e) => !this.auditRenderedSeqs.has(e.globalSeq));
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

  // ---- Non-Blocking Stream Inspector Drawer (Window-Synced + Subtasks & Category Move) ----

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

    const authSig = `${stream.effectiveAuthority?.canIngest}:${stream.effectiveAuthority?.canManageRepo}:${stream.effectiveAuthority?.canManageMembers}:${stream.effectiveAuthority?.canTransferOwnership}`;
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
    const canManageRepo = Boolean(stream.effectiveAuthority?.canManageRepo);
    const canManage = Boolean(stream.effectiveAuthority?.canManageMembers);
    const canTransfer = Boolean(stream.effectiveAuthority?.canTransferOwnership);

    const catOptions = [
      `<option value="all">All</option>`,
      ...CATEGORY_ORDER.map((c) => `<option value="${c}">${CATEGORY_LABELS[c]}</option>`)
    ].join('');

    body.innerHTML = `
      <div class="inspector-action-bar">
        <span class="mono-stat" data-iref="statusText"></span>
        <div class="inspector-bar-actions">
          <label class="inspector-move-wrap" data-iref="moveWrap" hidden title="Move stream to another category">
            ${svgGlyph('move', 'glyph glyph-xs')}
            <select class="select-input select-xs" data-iref="moveSelect" aria-label="Move stream category"></select>
          </label>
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

      <div class="inspector-block" data-iref="tasksBlock">
        <div class="inspector-block-head">
          <h4>Subtasks &amp; Subprocesses (<span data-iref="tasksCount">0</span>)</h4>
          <button type="button" class="btn btn-xs btn-ghost" data-iref="clearTaskFilter" hidden>All tasks</button>
        </div>
        <div class="inspector-task-tree" data-iref="tasksList"></div>
      </div>

      <div class="inspector-block">
        <div class="inspector-block-head">
          <h4>Event Tail (<span data-iref="tailCount">0</span> · <span data-iref="tailWindow">1m</span>)</h4>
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

      ${
        canManageRepo
          ? `<div class="inspector-block" data-iref="manageBlock">
              <h4>Stream Maintenance</h4>
              <div data-iref="mergeWrap">
                <form id="inspector-merge-form" class="inspector-merge-form">
                  <select name="targetRepoId" class="select-input select-xs" data-iref="mergeSelect" aria-label="Target stream to merge into"></select>
                  <button type="submit" class="btn btn-xs btn-accent" data-iref="mergeSubmitBtn">Merge &amp; Keep Target</button>
                </form>
              </div>
              <div class="muted-note" data-iref="mergeEmptyNote" hidden>No other manageable streams in this tenant to merge into.</div>
              <div class="inspector-danger-row" data-iref="deleteRow">
                <span class="muted-note">Remove this stream from active views (audit journal preserved).</span>
                <button type="button" class="btn btn-xs btn-danger" data-iref="deleteTriggerBtn">Delete Stream</button>
              </div>
              <div class="inspector-delete-confirm" data-iref="deleteConfirmWrap" hidden>
                <span class="cat-confirm-text">Confirm delete <code data-iref="deleteConfirmName"></code>?</span>
                <div class="cat-inline-btns">
                  <button type="button" class="btn btn-xs btn-danger" data-iref="deleteConfirmBtn">Confirm Delete</button>
                  <button type="button" class="btn btn-xs btn-ghost" data-iref="deleteCancelBtn">Cancel</button>
                </div>
              </div>
              <div class="inspector-feedback" data-iref="manageFeedback" hidden></div>
            </div>`
          : ''
      }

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
      moveWrap: q('moveWrap'),
      moveSelect: q('moveSelect'),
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
      tasksBlock: q('tasksBlock'),
      tasksCount: q('tasksCount'),
      clearTaskFilter: q('clearTaskFilter'),
      tasksList: q('tasksList'),
      tailCount: q('tailCount'),
      tailWindow: q('tailWindow'),
      catFilter: q('catFilter'),
      tailList: q('tailList'),
      mergeWrap: q('mergeWrap'),
      mergeSelect: q('mergeSelect'),
      mergeSubmitBtn: q('mergeSubmitBtn'),
      mergeEmptyNote: q('mergeEmptyNote'),
      deleteRow: q('deleteRow'),
      deleteTriggerBtn: q('deleteTriggerBtn'),
      deleteConfirmWrap: q('deleteConfirmWrap'),
      deleteConfirmName: q('deleteConfirmName'),
      deleteConfirmBtn: q('deleteConfirmBtn'),
      deleteCancelBtn: q('deleteCancelBtn'),
      manageFeedback: q('manageFeedback'),
      roleRoster: q('roleRoster'),
      emitFeedback: q('emitFeedback'),
      roleFeedback: q('roleFeedback')
    };

    refs.pauseBtn.addEventListener('click', () => this.actions.onToggleStreamPause(stream.repoId));
    refs.focusBtn.addEventListener('click', () => this.actions.onFocusStream(stream.repoId));
    refs.catFilter.value = store.inspectorCategoryFilter;
    refs.catFilter.addEventListener('change', (e) => this.actions.onInspectorCategoryChange(e.target.value));
    refs.clearTaskFilter.addEventListener('click', () => this.actions.onInspectorTaskFilterChange?.(''));
    refs.tasksList.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-task-id]');
      if (!btn) return;
      this.actions.onInspectorTaskFilterChange?.(btn.dataset.taskId || '');
    });
    refs.moveSelect.addEventListener('change', async (e) => {
      const targetGroupId = e.target.value;
      const liveStream = store.streamsById.get(stream.repoId);
      const currentGroupId = liveStream?.groupId || stream.groupId;
      if (!targetGroupId || targetGroupId === currentGroupId) return;
      refs.moveSelect.disabled = true;
      const res = await this.actions.onMoveStreamCategory?.(stream.repoId, targetGroupId);
      refs.moveSelect.disabled = false;
      if (!res?.ok) {
        refs.moveSelect.value = store.streamsById.get(stream.repoId)?.groupId || currentGroupId;
      }
    });

    const mergeForm = body.querySelector('#inspector-merge-form');
    if (mergeForm && refs.mergeSelect && refs.mergeSubmitBtn) {
      mergeForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const targetRepoId = refs.mergeSelect.value;
        if (!targetRepoId) return;
        refs.mergeSubmitBtn.disabled = true;
        refs.mergeSelect.disabled = true;
        const res = await this.actions.onMergeStream?.(stream.repoId, targetRepoId);
        refs.mergeSubmitBtn.disabled = false;
        refs.mergeSelect.disabled = false;
        if (!res?.ok && refs.manageFeedback) {
          refs.manageFeedback.hidden = false;
          refs.manageFeedback.className = 'inspector-feedback err';
          refs.manageFeedback.textContent = res?.message || 'Merge failed.';
        }
      });
    }

    if (refs.deleteTriggerBtn && refs.deleteConfirmWrap && refs.deleteConfirmBtn && refs.deleteCancelBtn) {
      refs.deleteTriggerBtn.addEventListener('click', () => {
        refs.deleteRow.hidden = true;
        refs.deleteConfirmWrap.hidden = false;
      });
      refs.deleteCancelBtn.addEventListener('click', () => {
        refs.deleteConfirmWrap.hidden = true;
        refs.deleteRow.hidden = false;
      });
      refs.deleteConfirmBtn.addEventListener('click', async () => {
        refs.deleteConfirmBtn.disabled = true;
        refs.deleteCancelBtn.disabled = true;
        const res = await this.actions.onDeleteStream?.(stream.repoId);
        refs.deleteConfirmBtn.disabled = false;
        refs.deleteCancelBtn.disabled = false;
        if (!res?.ok && refs.manageFeedback) {
          refs.deleteConfirmWrap.hidden = true;
          refs.deleteRow.hidden = false;
          refs.manageFeedback.hidden = false;
          refs.manageFeedback.className = 'inspector-feedback err';
          refs.manageFeedback.textContent = res?.message || 'Delete failed.';
        }
      });
    }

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
    this.inspectorCache.lastTaskFilter = store.inspectorTaskFilter || '';
    this.inspectorCache.lastWindowSig = '';
    this.inspectorCache.lastRoleSig = '';
    this.inspectorCache.lastMoveSig = '';
    this.inspectorCache.lastMergeSig = '';
    this.inspectorCache.lastTasksSig = '';
  }

  _patchInspectorLive(stream, store, nowMs) {
    const refs = this.inspectorCache.refs;
    if (!refs) return;
    const snap = store.getStreamWindowSnapshot(stream, nowMs);
    const m = snap.windowMetrics;
    const bounds = snap.bounds;
    const tasks = snap.windowTasks;
    const status = computeActivityStatus(stream.displayMetrics?.lastActivityAt, nowMs);

    const breadcrumbEl = $('inspector-breadcrumb');
    breadcrumbEl.textContent = `${stream.tenantName} / ${stream.groupName} · ${stream.slug} · ${stream.ownerDisplayName}`;
    breadcrumbEl.title = `repoId: ${stream.repoId}${stream.workspaceId ? ` · workspaceId: ${stream.workspaceId}` : ''}`;
    $('inspector-title').textContent = stream.name;

    refs.statusText.textContent = stream.paused
      ? `PAUSED (+${stream.pausedBuffer.length} queued)`
      : `${status.toUpperCase()} · ${formatRelativeTime(stream.displayMetrics?.lastActivityAt, nowMs)}`;
    refs.pauseBtn.textContent = stream.paused ? `Resume (+${stream.pausedBuffer.length})` : 'Pause';
    refs.pauseBtn.classList.toggle('is-active', stream.paused);
    refs.focusBtn.classList.toggle('is-active', store.focusedRepoId === stream.repoId);

    // Inline Category mover in Inspector action bar
    const moveTargets = store.getMoveTargetCategories(stream);
    refs.moveWrap.hidden = moveTargets.length === 0;
    const moveSig = `${stream.groupId}|${moveTargets.map((g) => `${g.groupId}:${g.name}`).join(',')}`;
    if (moveSig !== this.inspectorCache.lastMoveSig) {
      this.inspectorCache.lastMoveSig = moveSig;
      refs.moveSelect.innerHTML = [
        `<option value="${escapeHtml(stream.groupId)}">${escapeHtml(stream.groupName)}</option>`,
        ...moveTargets.map((g) => `<option value="${escapeHtml(g.groupId)}">→ ${escapeHtml(g.name)}</option>`)
      ].join('');
      refs.moveSelect.value = stream.groupId;
    }

    // Stream Maintenance: Merge targets & Delete confirmation label
    if (refs.mergeWrap && refs.mergeSelect) {
      const mergeTargets = store.getMergeTargetStreams(stream);
      refs.mergeWrap.hidden = mergeTargets.length === 0;
      if (refs.mergeEmptyNote) refs.mergeEmptyNote.hidden = mergeTargets.length > 0;
      const mergeSig = mergeTargets
        .map((t) => `${t.repoId}:${t.name}:${t.groupName}:${t.slug}`)
        .join('|');
      if (mergeSig !== this.inspectorCache.lastMergeSig) {
        this.inspectorCache.lastMergeSig = mergeSig;
        const prevVal = refs.mergeSelect.value;
        refs.mergeSelect.innerHTML = mergeTargets
          .map((t) => {
            const evCount = t.displayMetrics?.totalEvents || 0;
            return `<option value="${escapeHtml(t.repoId)}">${escapeHtml(`${t.name} [${t.groupName}] · ${t.slug} (${evCount} ev)`)}</option>`;
          })
          .join('');
        if (prevVal && mergeTargets.some((t) => t.repoId === prevVal)) {
          refs.mergeSelect.value = prevVal;
        }
      }
    }
    if (refs.deleteConfirmName) {
      refs.deleteConfirmName.textContent = stream.name;
    }

    refs.totalEvents.textContent = m.totalEvents.toLocaleString();
    refs.velocity.textContent = `${m.eventsPerMinute}/m`;
    refs.storage.textContent = formatBytes(m.totalBytes);
    refs.tipSeq.textContent = `#${m.lastSourceSeq}`;
    refs.authority.textContent = stream.effectiveAuthority?.highestRoleLabel || 'Reader';
    refs.chain.textContent = chainStatusLabel(m.chainIntegrity);
    refs.chain.className = `chain-${m.chainIntegrity}`;

    const alignedBars = store.getAlignedTelemetryBars({ ...stream, windowEvents: snap.windowEvents }, nowMs);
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

    // Subtasks & Subprocesses tree section inside Inspector
    const taskFilter = store.inspectorTaskFilter || '';
    refs.tasksCount.textContent =
      tasks.activeCount > 0 ? `${tasks.activeCount} active / ${tasks.totalCount}` : String(tasks.totalCount);
    refs.clearTaskFilter.hidden = !taskFilter;
    const tasksSig = `${taskFilter}|${tasks.flat.map((t) => `${t.id}:${t.status}:${t.progressPct ?? ''}:${t.windowEventCount}:${t.exitCode ?? ''}`).join(',')}`;
    if (tasksSig !== this.inspectorCache.lastTasksSig) {
      this.inspectorCache.lastTasksSig = tasksSig;
      refs.tasksList.innerHTML =
        tasks.totalCount > 0
          ? formatTaskTreeHtml(tasks, taskFilter)
          : `<div class="muted-note">No subtasks or subprocesses recorded in ${escapeHtml(bounds.label)}.</div>`;
    }

    // Event Tail synchronized to Splunk time window + category + taskStream filter
    const catFilter = store.inspectorCategoryFilter || 'all';
    if (refs.catFilter.value !== catFilter) refs.catFilter.value = catFilter;
    refs.tailWindow.textContent = bounds.shortLabel || bounds.label;

    const windowSig = `${bounds.presetId || bounds.token}:${bounds.isLive ? 'L' : bounds.endMs}:${Math.floor(bounds.startMs / 15_000)}`;
    if (
      this.inspectorCache.lastFilter !== catFilter ||
      this.inspectorCache.lastTaskFilter !== taskFilter ||
      this.inspectorCache.lastWindowSig !== windowSig
    ) {
      this.inspectorCache.lastFilter = catFilter;
      this.inspectorCache.lastTaskFilter = taskFilter;
      this.inspectorCache.lastWindowSig = windowSig;
      this.inspectorCache.renderedEventKeys.clear();
      refs.tailList.innerHTML = '';
    }

    const filtered = snap.windowEvents.filter((ev) => {
      if (catFilter !== 'all' && ev.category !== catFilter) return false;
      if (taskFilter && ev.taskStream?.id !== taskFilter && ev.taskStream?.parentTaskStreamId !== taskFilter) {
        return false;
      }
      return true;
    });
    refs.tailCount.textContent = String(filtered.length);

    if (filtered.length === 0) {
      if (!refs.tailList.querySelector('.tail-empty')) {
        refs.tailList.innerHTML = `<div class="muted-note tail-empty" style="padding:0.75rem">No events in ${escapeHtml(bounds.label)}.</div>`;
      }
      return;
    }
    const empty = refs.tailList.querySelector('.tail-empty');
    if (empty) empty.remove();

    const hadExisting = this.inspectorCache.renderedEventKeys.size > 0;
    const recentSlice = filtered.length > 150 ? filtered.slice(filtered.length - 150) : filtered;
    for (const ev of recentSlice) {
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
      const tm = ev.taskStream;
      const ag = ev.agent;
      const cmd = tm?.command || ev.command || '';
      const pid = tm?.pid || ev.pid;
      const exitCode = tm?.exitCode !== undefined ? tm.exitCode : ev.exitCode;
      const dur = formatDurationMs(tm?.durationMs ?? ev.durationMs);
      const taskChip = tm
        ? `<span class="tail-task-chip">${escapeHtml(taskKindShortLabel(tm.kind))} · ${escapeHtml(tm.status)}</span>`
        : '';

      det.innerHTML = `
        <summary class="inspector-event-summary">
          <div class="wire-top">
            <span class="wire-type-wrap">
              <span class="cat-dot cat-${escapeHtml(ev.category || 'workspace')}"></span>
              <span class="wire-type">${escapeHtml(ev.type)}</span>
              ${pt ? '<span class="prompt-trace-pill">PROMPT</span>' : ''}
              ${taskChip}
            </span>
            <span class="wire-seq">#${ev.sourceSeq} · ${formatBytes(ev.totalBytes)} · ${formatClockTime(ev.ingestedAt)}</span>
          </div>
          <div class="wire-summary">${escapeHtml(ev.summary)}</div>
          <div class="wire-meta">
            <span>${escapeHtml(ev.harness)} · ${escapeHtml(ag?.name || ev.actor?.id || '?')}</span>
            <span class="chain-${escapeHtml(ev.chainStatus)}">${escapeHtml(shortHash(ev.sourceHash, 12))}</span>
          </div>
        </summary>
        <div class="inspector-event-detail">
          <div class="detail-kv"><span>Bridge Seq</span><code>#${ev.bridgeSeq}</code></div>
          <div class="detail-kv"><span>Session</span><code>${escapeHtml(ev.sessionId)}</code></div>
          ${ag ? `<div class="detail-kv"><span>Agent</span><code>${escapeHtml(`${ag.name} (${ag.kind}${ag.role ? ` · ${ag.role}` : ''}) [${ag.id}]`)}</code></div>` : ''}
          ${tm ? `<div class="detail-kv"><span>Task Stream</span><code>${escapeHtml(`${tm.title} (${tm.kind}/${tm.phase} · ${tm.status}) [${tm.id}]`)}</code></div>` : ''}
          ${tm?.parentTaskStreamId ? `<div class="detail-kv"><span>Parent Task</span><code>${escapeHtml(tm.parentTaskStreamId)}</code></div>` : ''}
          ${typeof tm?.progressPct === 'number' ? `<div class="detail-kv"><span>Progress</span><code>${Math.round(tm.progressPct)}%</code></div>` : ''}
          ${cmd ? `<div class="detail-kv"><span>Command</span><code>${escapeHtml(cmd)}</code></div>` : ''}
          ${pid ? `<div class="detail-kv"><span>PID</span><code>${escapeHtml(pid)}</code></div>` : ''}
          ${exitCode !== undefined && exitCode !== null || dur ? `<div class="detail-kv"><span>Execution</span><code>${escapeHtml([exitCode !== undefined && exitCode !== null ? `exit ${exitCode}` : '', dur].filter(Boolean).join(' · '))}</code></div>` : ''}
          ${ev.enrichment ? `<div class="detail-kv"><span>SoR Context</span><code>${ev.enrichment.applied ? `Applied (Directives:${ev.enrichment.directivesCount || 0} Lessons:${ev.enrichment.lessonsCount || 0} Decisions:${ev.enrichment.decisionsCount || 0} · ${escapeHtml(shortHash(ev.enrichment.digest, 12))})` : 'Not applied'}</code></div>` : ''}
          <div class="detail-kv"><span>Source Hash</span><code>${escapeHtml(ev.sourceHash)}</code></div>
          <div class="detail-kv"><span>Prev Hash</span><code>${escapeHtml(ev.sourcePrevHash)}</code></div>
          <div class="detail-kv"><span>Chain</span><code class="chain-${escapeHtml(ev.chainStatus)}">${escapeHtml(ev.chainStatus)}</code></div>
          ${pathsHtml ? `<div class="detail-kv"><span>Paths</span><span>${pathsHtml}</span></div>` : ''}
          ${promptBlocksHtml}
        </div>
      `;
      refs.tailList.insertBefore(det, refs.tailList.firstChild);
    }

    while (refs.tailList.children.length > 150) {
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
    const principals = Array.from(store.principalsById.values())
      .filter((p) => p && p.status !== 'deleted' && p.principalId !== 'system:admin')
      .sort((a, b) => a.principalId.localeCompare(b.principalId));
    const principalOpts = [
      `<option value="system:admin">System Admin</option>`,
      ...principals.map((p) => {
        const label = DEMO_ROLE_HINTS[p.principalId] || p.displayName;
        return `<option value="${escapeHtml(p.principalId)}">${escapeHtml(label)}</option>`;
      })
    ].join('');
    this._updateSelectIfChanged('principal-select', principalOpts, store.actor?.principalId);

    const activeTenants = Array.from(store.tenantsById.values())
      .filter((t) => t && t.status === 'active')
      .sort((a, b) => a.name.localeCompare(b.name));
    const tenantOpts = activeTenants
      .map((t) => `<option value="${escapeHtml(t.tenantId)}">${escapeHtml(t.name)}</option>`)
      .join('');
    this._updateSelectIfChanged('filter-tenant', `<option value="">All Tenants</option>${tenantOpts}`, store.tenantFilter);
    this._updateSelectIfChanged('cmd-group-tenant', `<option value="">Select Tenant…</option>${tenantOpts}`);

    const allActiveGroups = Array.from(store.groupsById.values())
      .filter((g) => g && g.status === 'active' && store.isTenantActive(g.tenantId))
      .sort((a, b) => a.name.localeCompare(b.name));
    const fmtG = (g) => {
      const tName = store.tenantsById.get(g.tenantId)?.name || g.tenantId;
      return `<option value="${escapeHtml(g.groupId)}">${escapeHtml(tName)} / ${escapeHtml(g.name)}</option>`;
    };
    const allGroupOpts = allActiveGroups.map(fmtG).join('');
    this._updateSelectIfChanged('cmd-repo-group', `<option value="">Select Category…</option>${allGroupOpts}`);
    this._updateSelectIfChanged('cmd-role-group', `<option value="">Select Category…</option>${allGroupOpts}`);

    const allStreams = Array.from(store.streamsById.values())
      .filter(
        (s) => s && s.status !== 'archived' && store.isTenantActive(s.tenantId) && store.isGroupActive(s.groupId)
      )
      .sort((a, b) => a.name.localeCompare(b.name));
    const repoOpts = allStreams
      .map((s) => `<option value="${escapeHtml(s.repoId)}">${escapeHtml(s.tenantName)} / ${escapeHtml(s.name)}</option>`)
      .join('');
    this._updateSelectIfChanged('cmd-role-repo', `<option value="">Select Repo…</option>${repoOpts}`);
  }

  // ---- Settings -> Maintenance Modal (100% SSE-Hydrated Users / Tenants / Categories / Device Keys CRUD) ----

  renderSettingsMaintenance(store, force = false) {
    const body = $('settings-panel-body');
    if (!body) return;

    const users = Array.from(store.principalsById.values())
      .filter((p) => p && p.status !== 'deleted')
      .sort((a, b) => a.principalId.localeCompare(b.principalId));
    const tenants = Array.from(store.tenantsById.values())
      .filter((t) => t && t.status === 'active')
      .sort((a, b) => a.name.localeCompare(b.name));
    const groups = Array.from(store.groupsById.values())
      .filter((g) => g && g.status === 'active' && store.isTenantActive(g.tenantId))
      .sort((a, b) => {
        const ta = store.tenantsById.get(a.tenantId)?.name || a.tenantId;
        const tb = store.tenantsById.get(b.tenantId)?.name || b.tenantId;
        return (
          ta.localeCompare(tb) ||
          Number(store.isArchivedGroup(a.groupId)) - Number(store.isArchivedGroup(b.groupId)) ||
          a.name.localeCompare(b.name)
        );
      });
    const deviceKeys = Array.from(store.deviceKeysById.values())
      .filter((dk) => dk && dk.active)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    const storedKey = this.actions.getStoredDeviceKey?.() || null;

    const cUsers = $('settings-count-users');
    const cTenants = $('settings-count-tenants');
    const cCats = $('settings-count-categories');
    const cDevices = $('settings-count-devices');
    if (cUsers) cUsers.textContent = String(users.length);
    if (cTenants) cTenants.textContent = String(tenants.length);
    if (cCats) cCats.textContent = String(groups.length);
    if (cDevices) cDevices.textContent = String(deviceKeys.length);

    document.querySelectorAll('[data-settings-tab]').forEach((btn) => {
      const active = btn.dataset.settingsTab === store.settingsTab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });

    const streamCountsByTenant = new Map();
    const streamCountsByGroup = new Map();
    for (const s of store.streamsById.values()) {
      if (!s || s.status === 'archived' || !store.isTenantActive(s.tenantId) || !store.isGroupActive(s.groupId)) {
        continue;
      }
      streamCountsByTenant.set(s.tenantId, (streamCountsByTenant.get(s.tenantId) || 0) + 1);
      streamCountsByGroup.set(s.groupId, (streamCountsByGroup.get(s.groupId) || 0) + 1);
    }

    const sig = JSON.stringify({
      tab: store.settingsTab,
      edit: store.settingsEdit,
      actor: store.actor?.principalId,
      isAdmin: Boolean(store.actor?.isSystemAdmin),
      storedKeyId: storedKey?.keyId || null,
      users: users.map((u) => [
        u.principalId,
        u.displayName,
        u.email || '',
        u.kind,
        Boolean(u.isAdmin),
        Boolean(u.hasPassword)
      ]),
      tenants: tenants.map((t) => [t.tenantId, t.name, t.description, streamCountsByTenant.get(t.tenantId) || 0]),
      groups: groups.map((g) => [
        g.groupId,
        g.tenantId,
        g.name,
        g.description,
        Boolean(g.systemCategory),
        streamCountsByGroup.get(g.groupId) || 0
      ]),
      devices: deviceKeys.map((dk) => [dk.keyId, dk.principalId, dk.deviceName, dk.keyType, dk.prefix])
    });
    if (!force && sig === this.lastSettingsSig) return;
    this.lastSettingsSig = sig;

    body.innerHTML = '';
    if (store.settingsTab === 'users') {
      this._renderSettingsUsersTab(body, users, store);
    } else if (store.settingsTab === 'tenants') {
      this._renderSettingsTenantsTab(body, tenants, groups, streamCountsByTenant, store);
    } else if (store.settingsTab === 'devices') {
      this._renderSettingsDevicesTab(body, deviceKeys, storedKey, store);
    } else {
      this._renderSettingsCategoriesTab(body, groups, tenants, streamCountsByGroup, store);
    }
  }

  _renderSettingsUsersTab(container, users, store) {
    const isAdmin = Boolean(store.actor?.isSystemAdmin);

    if (isAdmin) {
      const addForm = document.createElement('form');
      addForm.id = 'settings-add-user-form';
      addForm.className = 'settings-add-form';
      addForm.innerHTML = `
        <div class="settings-section-title">Add User (Local Login &amp; RBAC)</div>
        <div class="settings-form-grid">
          <input name="displayName" class="text-input text-xs" placeholder="Full name (e.g. Jane Doe)" required maxlength="120" autocomplete="off" />
          <input name="email" type="email" class="text-input text-xs" placeholder="Email (e.g. jane@example.com)" required maxlength="180" autocomplete="off" />
          <input name="password" type="password" class="text-input text-xs" placeholder="Password (min 6 chars, optional)" minlength="6" maxlength="256" autocomplete="new-password" />
          <select name="kind" class="select-input select-xs" aria-label="User kind">
            <option value="human" selected>Human</option>
            <option value="service">Service</option>
          </select>
          <label class="settings-check">
            <input type="checkbox" name="isAdmin" />
            <span>Admin</span>
          </label>
          <button type="submit" class="btn btn-xs btn-accent">Add User</button>
        </div>
      `;
      addForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const fd = new FormData(addForm);
        const password = String(fd.get('password') || '');
        const btn = addForm.querySelector('button[type="submit"]');
        if (btn) btn.disabled = true;
        const res = await this.actions.onSettingsAddUser?.({
          displayName: String(fd.get('displayName') || '').trim(),
          email: String(fd.get('email') || '').trim(),
          kind: String(fd.get('kind') || 'human'),
          isAdmin: fd.get('isAdmin') === 'on',
          ...(password ? { password } : {})
        });
        if (btn) btn.disabled = false;
        if (res?.ok) addForm.reset();
      });
      container.appendChild(addForm);
    } else {
      const note = document.createElement('div');
      note.className = 'settings-info-note';
      note.textContent = 'Only a System Admin can add, promote, or delete users.';
      container.appendChild(note);
    }

    const list = document.createElement('div');
    list.className = 'settings-list';
    list.id = 'settings-users-list';

    if (users.length === 0) {
      list.innerHTML = `<div class="dash-empty-inline">No users registered yet.</div>`;
      container.appendChild(list);
      return;
    }

    for (const u of users) {
      const isEditing =
        store.settingsEdit?.entity === 'user' && store.settingsEdit.id === u.principalId;
      const isBuiltInAdmin = u.principalId === 'system:admin';
      const isSelf = u.principalId === store.actor?.principalId;
      const canDelete = isAdmin && !isBuiltInAdmin && !isSelf;

      const row = document.createElement('div');
      row.className = 'settings-row';
      row.dataset.principalId = u.principalId;

      if (isEditing && isAdmin) {
        row.innerHTML = `
          <form class="settings-edit-form" data-edit-user="${escapeHtml(u.principalId)}">
            <input name="displayName" class="text-input text-xs" value="${escapeHtml(u.displayName)}" placeholder="Display name" required maxlength="120" />
            <input name="email" type="email" class="text-input text-xs" value="${escapeHtml(u.email || '')}" placeholder="Email" maxlength="180" />
            <input name="password" type="password" class="text-input text-xs" placeholder="New password (optional)" minlength="6" maxlength="256" autocomplete="new-password" />
            <select name="kind" class="select-input select-xs">
              <option value="human"${u.kind === 'human' ? ' selected' : ''}>Human</option>
              <option value="service"${u.kind === 'service' ? ' selected' : ''}>Service</option>
              ${u.kind === 'system' ? '<option value="system" selected>System</option>' : ''}
            </select>
            <label class="settings-check">
              <input type="checkbox" name="isAdmin"${u.isAdmin || isBuiltInAdmin ? ' checked' : ''}${isBuiltInAdmin ? ' disabled' : ''} />
              <span>Admin</span>
            </label>
            <div class="settings-row-actions">
              <button type="submit" class="btn btn-xs btn-accent">Save</button>
              <button type="button" class="btn btn-xs btn-ghost" data-settings-cancel="1">Cancel</button>
            </div>
          </form>
        `;
        const form = row.querySelector('form');
        form.querySelector('[data-settings-cancel]')?.addEventListener('click', () => store.setSettingsEdit(null));
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const fd = new FormData(form);
          const newPassword = String(fd.get('password') || '');
          const payload = {
            displayName: String(fd.get('displayName') || '').trim(),
            email: String(fd.get('email') || '').trim() || null,
            kind: String(fd.get('kind') || u.kind),
            ...(newPassword ? { password: newPassword } : {})
          };
          if (!isBuiltInAdmin) {
            payload.isAdmin = fd.get('isAdmin') === 'on';
          }
          const res = await this.actions.onSettingsUpdateUser?.(u.principalId, payload);
          if (res?.ok) store.setSettingsEdit(null);
        });
      } else {
        const badgeHtml =
          u.isAdmin || isBuiltInAdmin
            ? `<span class="auth-admin-pill mono-stat">ADMIN</span>`
            : `<span class="settings-role-pill mono-stat">${escapeHtml(u.kind.toUpperCase())}</span>`;
        const pwdPill = u.hasPassword
          ? `<span class="settings-pwd-pill mono-stat" title="Local email+password login enabled">PWD</span>`
          : '';
        row.innerHTML = `
          <div class="settings-row-main">
            <div class="settings-row-title">
              <strong>${escapeHtml(u.displayName)}</strong>
              ${badgeHtml}
              ${pwdPill}
              ${isSelf ? '<span class="settings-self-pill mono-stat">YOU</span>' : ''}
            </div>
            <div class="settings-row-meta mono-stat">
              ${u.email ? `<span>${escapeHtml(u.email)}</span><span>·</span>` : ''}
              <span>${escapeHtml(u.principalId)}</span>
            </div>
          </div>
          <div class="settings-row-actions">
            ${isAdmin ? `<button type="button" class="btn btn-xs btn-ghost" data-edit-btn="1">Edit</button>` : ''}
            ${canDelete ? `<button type="button" class="btn btn-xs btn-danger-subtle" data-delete-btn="1">Delete</button>` : ''}
          </div>
        `;
        row.querySelector('[data-edit-btn]')?.addEventListener('click', () => {
          store.setSettingsEdit({ entity: 'user', id: u.principalId });
        });
        row.querySelector('[data-delete-btn]')?.addEventListener('click', async (e) => {
          const btn = e.currentTarget;
          btn.disabled = true;
          await this.actions.onSettingsDeleteUser?.(u.principalId, u.displayName);
          btn.disabled = false;
        });
      }

      list.appendChild(row);
    }

    container.appendChild(list);
  }

  _renderSettingsDevicesTab(container, deviceKeys, storedKey, store) {
    const suggestedName = this.actions.getSuggestedDeviceName?.() || 'This Device';
    const currentDeviceRegistered = Boolean(
      storedKey?.keyId && deviceKeys.some((dk) => dk.keyId === storedKey.keyId)
    );

    const enrollForm = document.createElement('form');
    enrollForm.id = 'settings-enroll-device-form';
    enrollForm.className = 'settings-add-form';
    enrollForm.innerHTML = `
      <div class="settings-section-title">
        Save Security Key on This Device
        <span class="settings-hint">${
          currentDeviceRegistered
            ? `Active key stored (${escapeHtml(storedKey.deviceName || storedKey.keyId)}) — enroll again to replace it`
            : 'Stores a non-extractable ECDSA P-256 key in this browser for 1-click sign-in'
        }</span>
      </div>
      <div class="settings-form-grid">
        <input name="deviceName" class="text-input text-xs" value="${escapeHtml(suggestedName)}" placeholder="Device label (e.g. My Laptop)" required maxlength="120" autocomplete="off" />
        <button type="submit" class="btn btn-xs btn-accent">${currentDeviceRegistered ? 'Rotate This Device Key' : 'Save Key on This Device'}</button>
      </div>
    `;
    enrollForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(enrollForm);
      const deviceName = String(fd.get('deviceName') || '').trim();
      const btn = enrollForm.querySelector('button[type="submit"]');
      if (btn) btn.disabled = true;
      await this.actions.onSettingsEnrollThisDevice?.(deviceName);
      if (btn) btn.disabled = false;
    });
    container.appendChild(enrollForm);

    const fileForm = document.createElement('form');
    fileForm.id = 'settings-generate-keyfile-form';
    fileForm.className = 'settings-add-form';
    fileForm.innerHTML = `
      <div class="settings-section-title">
        Portable Device Security Key File
        <span class="settings-hint">Download a <code>.n1b-device-key.json</code> file to keep on a device or USB drive (stored strictly as a SHA-256 hash on Bridge)</span>
      </div>
      <div class="settings-form-grid">
        <input name="deviceName" class="text-input text-xs" placeholder="Portable key label (e.g. USB Backup Key)" required maxlength="120" autocomplete="off" />
        <button type="submit" class="btn btn-xs btn-subtle">Generate &amp; Download Key File</button>
      </div>
    `;
    fileForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(fileForm);
      const deviceName = String(fd.get('deviceName') || '').trim();
      const btn = fileForm.querySelector('button[type="submit"]');
      if (btn) btn.disabled = true;
      const res = await this.actions.onSettingsGeneratePortableKey?.(deviceName);
      if (btn) btn.disabled = false;
      if (res?.ok) fileForm.reset();
    });
    container.appendChild(fileForm);

    const list = document.createElement('div');
    list.className = 'settings-list';
    list.id = 'settings-devices-list';

    if (deviceKeys.length === 0) {
      list.innerHTML = `<div class="dash-empty-inline">No Device Security Keys registered yet. Save a key above for 1-click sign-in on this device.</div>`;
      container.appendChild(list);
      return;
    }

    for (const dk of deviceKeys) {
      const isThisDevice = Boolean(storedKey?.keyId && storedKey.keyId === dk.keyId);
      const owner = store.principalsById.get(dk.principalId);
      const ownerLabel = owner?.email || owner?.displayName || dk.principalId;
      const typePill =
        dk.keyType === 'ecdsa_p256'
          ? '<span class="settings-pwd-pill mono-stat" title="Non-extractable WebCrypto ECDSA P-256 key">ECDSA-P256</span>'
          : '<span class="settings-role-pill mono-stat" title="Portable SHA-256 hashed secret key">KEY FILE</span>';

      const row = document.createElement('div');
      row.className = 'settings-row';
      row.dataset.deviceKeyId = dk.keyId;
      row.innerHTML = `
        <div class="settings-row-main">
          <div class="settings-row-title">
            <strong>${escapeHtml(dk.deviceName)}</strong>
            ${typePill}
            ${isThisDevice ? '<span class="auth-admin-pill mono-stat">THIS DEVICE</span>' : ''}
          </div>
          <div class="settings-row-meta mono-stat">
            <span>${escapeHtml(ownerLabel)}</span>
            <span>·</span>
            <span>${escapeHtml(dk.prefix)}</span>
            <span>·</span>
            <span>${escapeHtml((dk.createdAt || '').slice(0, 10))}</span>
          </div>
        </div>
        <div class="settings-row-actions">
          <button type="button" class="btn btn-xs btn-danger-subtle" data-revoke-device-btn="1">Revoke</button>
        </div>
      `;
      row.querySelector('[data-revoke-device-btn]')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        await this.actions.onSettingsRevokeDeviceKey?.(dk.keyId, dk.deviceName, isThisDevice);
        btn.disabled = false;
      });
      list.appendChild(row);
    }

    container.appendChild(list);
  }

  _renderSettingsTenantsTab(container, tenants, groups, streamCountsByTenant, store) {
    const addForm = document.createElement('form');
    addForm.id = 'settings-add-tenant-form';
    addForm.className = 'settings-add-form';
    addForm.innerHTML = `
      <div class="settings-section-title">Add Tenant <span class="settings-hint">(auto-creates persistent Archived category)</span></div>
      <div class="settings-form-grid">
        <input name="name" class="text-input text-xs" placeholder="Tenant name (e.g. Shadow Ops)" required maxlength="120" autocomplete="off" />
        <input name="slug" class="text-input text-xs mono-stat" placeholder="auto-slug" maxlength="64" autocomplete="off" />
        <input name="description" class="text-input text-xs" placeholder="Description (optional)" maxlength="240" autocomplete="off" />
        <button type="submit" class="btn btn-xs btn-accent">Add Tenant</button>
      </div>
    `;
    const nameIn = addForm.querySelector('[name="name"]');
    const slugIn = addForm.querySelector('[name="slug"]');
    let slugTouched = false;
    slugIn.addEventListener('input', () => {
      slugTouched = slugIn.value.trim().length > 0;
    });
    nameIn.addEventListener('input', () => {
      if (!slugTouched) slugIn.value = slugifyCategoryName(nameIn.value);
    });
    addForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = nameIn.value.trim();
      const slug = slugifyCategoryName(slugIn.value.trim() || name);
      const description = addForm.querySelector('[name="description"]').value.trim();
      const btn = addForm.querySelector('button[type="submit"]');
      if (btn) btn.disabled = true;
      const res = await this.actions.onSettingsAddTenant?.({ name, slug, description });
      if (btn) btn.disabled = false;
      if (res?.ok) {
        addForm.reset();
        slugTouched = false;
      }
    });
    container.appendChild(addForm);

    const list = document.createElement('div');
    list.className = 'settings-list';
    list.id = 'settings-tenants-list';

    if (tenants.length === 0) {
      list.innerHTML = `<div class="dash-empty-inline">No active tenants yet.</div>`;
      container.appendChild(list);
      return;
    }

    for (const t of tenants) {
      const canManage = store.canCreateCategory(t.tenantId);
      const mergeTargets = canManage
        ? tenants.filter((other) => other.tenantId !== t.tenantId && store.canCreateCategory(other.tenantId))
        : [];
      const isEditing = store.settingsEdit?.entity === 'tenant' && store.settingsEdit.id === t.tenantId;
      const isMerging = store.settingsEdit?.entity === 'tenant-merge' && store.settingsEdit.id === t.tenantId;
      const catCount = groups.filter((g) => g.tenantId === t.tenantId).length;
      const streamCount = streamCountsByTenant.get(t.tenantId) || 0;

      const row = document.createElement('div');
      row.className = 'settings-row';
      row.dataset.tenantId = t.tenantId;

      if (isEditing && canManage) {
        row.innerHTML = `
          <form class="settings-edit-form" data-edit-tenant="${escapeHtml(t.tenantId)}">
            <input name="name" class="text-input text-xs" value="${escapeHtml(t.name)}" placeholder="Tenant name" required maxlength="120" />
            <input name="description" class="text-input text-xs" value="${escapeHtml(t.description || '')}" placeholder="Description" maxlength="240" />
            <div class="settings-row-actions">
              <button type="submit" class="btn btn-xs btn-accent">Save</button>
              <button type="button" class="btn btn-xs btn-ghost" data-settings-cancel="1">Cancel</button>
            </div>
          </form>
        `;
        const form = row.querySelector('form');
        form.querySelector('[data-settings-cancel]')?.addEventListener('click', () => store.setSettingsEdit(null));
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const fd = new FormData(form);
          const res = await this.actions.onSettingsUpdateTenant?.(t.tenantId, {
            name: String(fd.get('name') || '').trim(),
            description: String(fd.get('description') || '').trim()
          });
          if (res?.ok) store.setSettingsEdit(null);
        });
      } else if (isMerging && canManage && mergeTargets.length > 0) {
        const targetOpts = mergeTargets
          .map(
            (other) =>
              `<option value="${escapeHtml(other.tenantId)}">${escapeHtml(other.name)} (${escapeHtml(other.slug)})</option>`
          )
          .join('');
        row.innerHTML = `
          <form class="settings-edit-form" data-merge-tenant="${escapeHtml(t.tenantId)}">
            <span class="settings-hint">Merge <strong>${escapeHtml(t.name)}</strong> into:</span>
            <select name="targetTenantId" class="select-input select-xs" aria-label="Target tenant" required>${targetOpts}</select>
            <div class="settings-row-actions">
              <button type="submit" class="btn btn-xs btn-accent">Confirm Merge</button>
              <button type="button" class="btn btn-xs btn-ghost" data-settings-cancel="1">Cancel</button>
            </div>
          </form>
        `;
        const form = row.querySelector('form');
        form.querySelector('[data-settings-cancel]')?.addEventListener('click', () => store.setSettingsEdit(null));
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const fd = new FormData(form);
          const targetTenantId = String(fd.get('targetTenantId') || '');
          const btn = form.querySelector('button[type="submit"]');
          if (btn) btn.disabled = true;
          const res = await this.actions.onSettingsMergeTenant?.(t.tenantId, targetTenantId, t.name);
          if (btn) btn.disabled = false;
          if (res?.ok) store.setSettingsEdit(null);
        });
      } else {
        row.innerHTML = `
          <div class="settings-row-main">
            <div class="settings-row-title">
              <strong>${escapeHtml(t.name)}</strong>
              <span class="settings-role-pill mono-stat">${escapeHtml(t.slug)}</span>
            </div>
            <div class="settings-row-meta mono-stat">
              <span>${catCount} categor${catCount === 1 ? 'y' : 'ies'}</span>
              <span>·</span>
              <span>${streamCount} stream${streamCount === 1 ? '' : 's'}</span>
              ${t.description ? `<span>·</span><span>${escapeHtml(t.description)}</span>` : ''}
            </div>
          </div>
          <div class="settings-row-actions">
            ${canManage && mergeTargets.length > 0 ? `<button type="button" class="btn btn-xs btn-ghost" data-merge-tenant-btn="1">Merge</button>` : ''}
            ${canManage ? `<button type="button" class="btn btn-xs btn-ghost" data-edit-btn="1">Edit</button>` : ''}
            ${canManage ? `<button type="button" class="btn btn-xs btn-danger-subtle" data-delete-btn="1">Delete</button>` : ''}
          </div>
        `;
        row.querySelector('[data-merge-tenant-btn]')?.addEventListener('click', () => {
          store.setSettingsEdit({ entity: 'tenant-merge', id: t.tenantId });
        });
        row.querySelector('[data-edit-btn]')?.addEventListener('click', () => {
          store.setSettingsEdit({ entity: 'tenant', id: t.tenantId });
        });
        row.querySelector('[data-delete-btn]')?.addEventListener('click', async (e) => {
          const btn = e.currentTarget;
          btn.disabled = true;
          await this.actions.onSettingsDeleteTenant?.(t.tenantId, t.name);
          btn.disabled = false;
        });
      }
      list.appendChild(row);
    }

    container.appendChild(list);
  }

  _renderSettingsCategoriesTab(container, groups, tenants, streamCountsByGroup, store) {
    const ownedTenants = tenants.filter((t) => store.canCreateCategory(t.tenantId));

    if (ownedTenants.length > 0) {
      const addForm = document.createElement('form');
      addForm.id = 'settings-add-category-form';
      addForm.className = 'settings-add-form';
      const tenantOpts = ownedTenants
        .map((t) => `<option value="${escapeHtml(t.tenantId)}">${escapeHtml(t.name)}</option>`)
        .join('');
      addForm.innerHTML = `
        <div class="settings-section-title">Add Category</div>
        <div class="settings-form-grid">
          <select name="tenantId" class="select-input select-xs" aria-label="Tenant" required>${tenantOpts}</select>
          <input name="name" class="text-input text-xs" placeholder="Category name (e.g. Core APIs)" required maxlength="120" autocomplete="off" />
          <input name="slug" class="text-input text-xs mono-stat" placeholder="auto-slug" maxlength="64" autocomplete="off" />
          <input name="description" class="text-input text-xs" placeholder="Description (optional)" maxlength="240" autocomplete="off" />
          <button type="submit" class="btn btn-xs btn-accent">Add Category</button>
        </div>
      `;
      const nameIn = addForm.querySelector('[name="name"]');
      const slugIn = addForm.querySelector('[name="slug"]');
      let slugTouched = false;
      slugIn.addEventListener('input', () => {
        slugTouched = slugIn.value.trim().length > 0;
      });
      nameIn.addEventListener('input', () => {
        if (!slugTouched) slugIn.value = slugifyCategoryName(nameIn.value);
      });
      addForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const tenantId = addForm.querySelector('[name="tenantId"]').value;
        const name = nameIn.value.trim();
        const slug = slugifyCategoryName(slugIn.value.trim() || name);
        const description = addForm.querySelector('[name="description"]').value.trim();
        const btn = addForm.querySelector('button[type="submit"]');
        if (btn) btn.disabled = true;
        const res = await this.actions.onSettingsAddCategory?.(tenantId, { name, slug, description });
        if (btn) btn.disabled = false;
        if (res?.ok) {
          addForm.reset();
          slugTouched = false;
        }
      });
      container.appendChild(addForm);
    }

    const list = document.createElement('div');
    list.className = 'settings-list';
    list.id = 'settings-categories-list';

    if (groups.length === 0) {
      list.innerHTML = `<div class="dash-empty-inline">No categories yet. Create a Tenant first.</div>`;
      container.appendChild(list);
      return;
    }

    for (const g of groups) {
      const isSysArchived = store.isArchivedGroup(g.groupId);
      const canManage = !isSysArchived && store.canManageCategory(g.groupId);
      const isEditing =
        !isSysArchived &&
        store.settingsEdit?.entity === 'category' &&
        store.settingsEdit.id === g.groupId;
      const tenantName = store.tenantsById.get(g.tenantId)?.name || g.tenantId;
      const streamCount = streamCountsByGroup.get(g.groupId) || 0;

      const row = document.createElement('div');
      row.className = `settings-row${isSysArchived ? ' is-system-archived' : ''}`;
      row.dataset.groupId = g.groupId;

      if (isEditing && canManage) {
        row.innerHTML = `
          <form class="settings-edit-form" data-edit-category="${escapeHtml(g.groupId)}">
            <input name="name" class="text-input text-xs" value="${escapeHtml(g.name)}" placeholder="Category name" required maxlength="120" />
            <input name="description" class="text-input text-xs" value="${escapeHtml(g.description || '')}" placeholder="Description" maxlength="240" />
            <div class="settings-row-actions">
              <button type="submit" class="btn btn-xs btn-accent">Save</button>
              <button type="button" class="btn btn-xs btn-ghost" data-settings-cancel="1">Cancel</button>
            </div>
          </form>
        `;
        const form = row.querySelector('form');
        form.querySelector('[data-settings-cancel]')?.addEventListener('click', () => store.setSettingsEdit(null));
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const fd = new FormData(form);
          const res = await this.actions.onSettingsUpdateCategory?.(g.groupId, {
            name: String(fd.get('name') || '').trim(),
            description: String(fd.get('description') || '').trim()
          });
          if (res?.ok) store.setSettingsEdit(null);
        });
      } else {
        row.innerHTML = `
          <div class="settings-row-main">
            <div class="settings-row-title">
              <strong>${escapeHtml(g.name)}</strong>
              <span class="settings-tenant-tag mono-stat">${escapeHtml(tenantName)}</span>
              ${isSysArchived ? '<span class="sys-archived-pill mono-stat">PERSISTENT · HIDDEN</span>' : ''}
            </div>
            <div class="settings-row-meta mono-stat">
              <span>${escapeHtml(g.slug)}</span>
              <span>·</span>
              <span>${streamCount} stream${streamCount === 1 ? '' : 's'}</span>
              ${g.description ? `<span>·</span><span>${escapeHtml(g.description)}</span>` : ''}
            </div>
          </div>
          <div class="settings-row-actions">
            ${canManage ? `<button type="button" class="btn btn-xs btn-ghost" data-edit-btn="1">Edit</button>` : ''}
            ${canManage ? `<button type="button" class="btn btn-xs btn-danger-subtle" data-delete-btn="1">Delete</button>` : ''}
          </div>
        `;
        row.querySelector('[data-edit-btn]')?.addEventListener('click', () => {
          store.setSettingsEdit({ entity: 'category', id: g.groupId });
        });
        row.querySelector('[data-delete-btn]')?.addEventListener('click', async (e) => {
          const btn = e.currentTarget;
          btn.disabled = true;
          const archivedFallback = store.getArchivedGroupForTenant(g.tenantId);
          const reassignToId = streamCount > 0 ? archivedFallback?.groupId || '' : '';
          await this.actions.onSettingsDeleteCategory?.(g.groupId, g.name, reassignToId);
          btn.disabled = false;
        });
      }
      list.appendChild(row);
    }

    container.appendChild(list);
  }
}
