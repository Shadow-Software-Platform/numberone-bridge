/**
 * Non-blocking, cursor-resumable SSE transport for Number One Bridge.
 *
 * Maintains a single persistent multiplexed EventSource per authenticated principal
 * so the browser never exhausts HTTP/1.1's 6-connection-per-origin pool and command
 * writes (POST/PUT/DELETE) always execute without head-of-line blocking.
 */
export class SseTransport {
  constructor(handlers) {
    this.handlers = handlers;
    this.eventSource = null;
    this.reconnectTimer = null;
    this.authProbeInFlight = false;

    this.credentials = {
      baseUrl: '',
      token: '',
      principal: 'system:admin'
    };

    this.metrics = {
      state: 'disconnected', // connecting | live | reconnecting | unauthorized | disconnected
      lastEventId: 0,
      connectedAtMs: null,
      lastFrameAtMs: null,
      framesReceived: 0,
      resyncCount: 0,
      reconnectAttempts: 0,
      restReadCount: 0, // Proof counter: stays 0 during live SSE operation
      serverEventLoopLagMs: 0,
      serverActiveClients: 0,
      serverTotalFramesSent: 0,
      serverDroppedFrames: 0,
      serverWriteQueueDepth: 0,
      serverPlatform: 'service',
      serverViewerName: 'bridge-main-viewer',
      serverVersion: '',
      serverLocalAuthEnabled:
        typeof window !== 'undefined' && window.__BRIDGE_MAIN_VIEWER_CONFIG__?.localAuthEnabled !== undefined
          ? Boolean(window.__BRIDGE_MAIN_VIEWER_CONFIG__.localAuthEnabled)
          : true,
      serverLocalNeedsSetup: Boolean(
        typeof window !== 'undefined' && window.__BRIDGE_MAIN_VIEWER_CONFIG__?.localNeedsSetup
      ),
      serverLocalAdminEmail:
        (typeof window !== 'undefined' && window.__BRIDGE_MAIN_VIEWER_CONFIG__?.localAdminEmail) || null,
      serverGoogleOAuthEnabled: Boolean(
        typeof window !== 'undefined' && window.__BRIDGE_MAIN_VIEWER_CONFIG__?.googleOAuthEnabled
      ),
      serverGoogleOAuthMode:
        (typeof window !== 'undefined' && window.__BRIDGE_MAIN_VIEWER_CONFIG__?.googleOAuthMode) || null,
      serverGoogleClientId:
        (typeof window !== 'undefined' && window.__BRIDGE_MAIN_VIEWER_CONFIG__?.googleClientId) || null,
      targetBaseUrl: '',
      heartbeatMs: 15000,
      lastErrorDetail: ''
    };

    this._frameTimestamps = [];
    this._receivedSnapshotOnCurrentConn = false;
  }

  getMetrics(nowMs = Date.now()) {
    const cutoff = nowMs - 5000;
    while (this._frameTimestamps.length > 0 && this._frameTimestamps[0] < cutoff) {
      this._frameTimestamps.shift();
    }
    const fps = Math.round((this._frameTimestamps.length / 5) * 10) / 10;
    return {
      ...this.metrics,
      framesPerSecond: fps
    };
  }

  connect({ baseUrl = '', token = '', principal = 'system:admin', resumeCursor = true, history = null } = {}) {
    this.disconnect({ resetCursor: !resumeCursor });

    const rawBase = String(baseUrl || '').trim();
    let end = rawBase.length;
    while (end > 0 && rawBase.charCodeAt(end - 1) === 47) end -= 1;
    const normalizedBase = rawBase.slice(0, end);
    this.credentials = { baseUrl: normalizedBase, token, principal };
    this.historyQuery = history || null;
    this.metrics.targetBaseUrl = normalizedBase;
    this._receivedSnapshotOnCurrentConn = false;
    this.metrics.lastErrorDetail = '';
    this._setState('connecting');

    const params = new URLSearchParams({ groupBy: 'tenant' });
    if (token) {
      params.set('token', token);
    } else if (principal) {
      params.set('principal', principal);
    }
    if (resumeCursor && this.metrics.lastEventId > 0) {
      params.set('lastEventId', String(this.metrics.lastEventId));
    }
    if (history && history.mode === 'window') {
      params.set('historyMode', 'window');
      if (typeof history.sinceMs === 'number' && Number.isFinite(history.sinceMs)) {
        params.set('since', String(Math.max(0, Math.floor(history.sinceMs))));
      }
      if (typeof history.untilMs === 'number' && Number.isFinite(history.untilMs)) {
        params.set('until', String(Math.max(0, Math.floor(history.untilMs))));
      }
      if (typeof history.maxHistoryEvents === 'number' && Number.isFinite(history.maxHistoryEvents)) {
        params.set('maxHistoryEvents', String(Math.floor(history.maxHistoryEvents)));
      }
    }

    const url = `${normalizedBase}/api/v1/sse?${params.toString()}`;
    const isCrossOrigin = normalizedBase.startsWith('http://') || normalizedBase.startsWith('https://');
    const es = isCrossOrigin ? new EventSource(url, { withCredentials: true }) : new EventSource(url);
    this.eventSource = es;

    es.onopen = () => {
      if (this.eventSource !== es) return;
      this.metrics.connectedAtMs = Date.now();
      this.metrics.reconnectAttempts = 0;
      this.metrics.lastErrorDetail = '';
      this._setState('live');
    };

    es.onerror = () => {
      if (this.eventSource !== es) return;
      this.metrics.reconnectAttempts += 1;

      if (!this._receivedSnapshotOnCurrentConn) {
        // Distinguish 401 unauthorized vs transient network failure without polling
        void this._diagnoseInitialError(es);
        return;
      }

      if (es.readyState === EventSource.CLOSED) {
        this._setState('reconnecting');
        this._scheduleReconnect();
      } else {
        this._setState('reconnecting');
      }
    };

    const bindJsonEvent = (eventName, fn) => {
      es.addEventListener(eventName, (ev) => {
        if (this.eventSource !== es) return;
        this._recordFrame(ev.lastEventId);
        let parsed;
        try {
          parsed = JSON.parse(ev.data);
        } catch {
          return;
        }
        fn(parsed, ev);
      });
    };

    bindJsonEvent('snapshot', (payload) => {
      this._receivedSnapshotOnCurrentConn = true;
      this._updateServerMetricsFromSnapshot(payload);
      if (payload.bridgeSeq) this.metrics.lastEventId = Math.max(this.metrics.lastEventId, payload.bridgeSeq);
      this._setState('live');
      this.handlers.onSnapshot?.(payload, 'snapshot');
    });

    bindJsonEvent('resync', (payload) => {
      this._receivedSnapshotOnCurrentConn = true;
      this.metrics.resyncCount += 1;
      this._updateServerMetricsFromSnapshot(payload);
      if (payload.bridgeSeq) this.metrics.lastEventId = Math.max(this.metrics.lastEventId, payload.bridgeSeq);
      this._setState('live');
      this.handlers.onSnapshot?.(payload, 'resync');
    });

    bindJsonEvent('history.batch', (payload) => {
      this.handlers.onHistoryBatch?.(payload);
    });

    bindJsonEvent('history.complete', (payload) => {
      this.handlers.onHistoryComplete?.(payload);
    });

    bindJsonEvent('stream.growth', (payload) => {
      if (payload.bridgeSeq) this.metrics.lastEventId = Math.max(this.metrics.lastEventId, payload.bridgeSeq);
      this.handlers.onStreamGrowth?.(payload);
    });

    bindJsonEvent('topology.changed', (payload) => {
      if (payload.bridgeSeq) this.metrics.lastEventId = Math.max(this.metrics.lastEventId, payload.bridgeSeq);
      if (payload.snapshot) {
        this._updateServerMetricsFromSnapshot(payload.snapshot);
      }
      this.handlers.onTopologyChanged?.(payload);
    });

    bindJsonEvent('heartbeat', (payload) => {
      this._updateServerMetricsFromPulse(payload);
      this.handlers.onHeartbeat?.(payload);
    });

    bindJsonEvent('runtime.status', (payload) => {
      this._updateServerMetricsFromPulse(payload);
      this.handlers.onRuntimeStatus?.(payload);
    });

    bindJsonEvent('integrity.verified', (payload) => {
      this.handlers.onIntegrityVerified?.(payload);
    });
  }

  reconnectWithHistory(history) {
    this.connect({
      baseUrl: this.credentials.baseUrl,
      token: this.credentials.token,
      principal: this.credentials.principal,
      resumeCursor: false,
      history
    });
  }

  reconnectFresh() {
    this.connect({
      baseUrl: this.credentials.baseUrl,
      token: this.credentials.token,
      principal: this.credentials.principal,
      resumeCursor: false,
      history: this.historyQuery
    });
  }

  disconnect({ resetCursor = false } = {}) {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
    if (resetCursor) {
      this.metrics.lastEventId = 0;
    }
    this._setState('disconnected');
  }

  _recordFrame(rawLastEventId) {
    const now = Date.now();
    this.metrics.framesReceived += 1;
    this.metrics.lastFrameAtMs = now;
    this._frameTimestamps.push(now);
    const parsedId = Number.parseInt(rawLastEventId || '', 10);
    if (Number.isSafeInteger(parsedId) && parsedId > this.metrics.lastEventId) {
      this.metrics.lastEventId = parsedId;
    }
  }

  _updateServerMetricsFromSnapshot(payload) {
    const srv = payload?.server;
    if (!srv) return;
    if (typeof srv.heartbeatMs === 'number') this.metrics.heartbeatMs = srv.heartbeatMs;
    if (typeof srv.writeQueueDepth === 'number') this.metrics.serverWriteQueueDepth = srv.writeQueueDepth;
    if (typeof srv.platform === 'string') this.metrics.serverPlatform = srv.platform;
    if (typeof srv.viewerName === 'string') this.metrics.serverViewerName = srv.viewerName;
    if (typeof srv.version === 'string') this.metrics.serverVersion = srv.version;
    if (typeof srv.localAuthEnabled === 'boolean') {
      this.metrics.serverLocalAuthEnabled = srv.localAuthEnabled;
    }
    if (typeof srv.localNeedsSetup === 'boolean') {
      this.metrics.serverLocalNeedsSetup = srv.localNeedsSetup;
    }
    if (typeof srv.localAdminEmail === 'string' || srv.localAdminEmail === null) {
      this.metrics.serverLocalAdminEmail = srv.localAdminEmail;
    }
    if (typeof srv.googleOAuthEnabled === 'boolean') {
      this.metrics.serverGoogleOAuthEnabled = srv.googleOAuthEnabled;
    }
    if (typeof srv.googleOAuthMode === 'string' || srv.googleOAuthMode === null) {
      this.metrics.serverGoogleOAuthMode = srv.googleOAuthMode;
    }
    if (typeof srv.googleClientId === 'string' || srv.googleClientId === null) {
      this.metrics.serverGoogleClientId = srv.googleClientId;
    }
    if (srv.sse) {
      this.metrics.serverEventLoopLagMs = srv.sse.eventLoopLagMs ?? this.metrics.serverEventLoopLagMs;
      this.metrics.serverActiveClients = srv.sse.activeClients ?? this.metrics.serverActiveClients;
      this.metrics.serverTotalFramesSent = srv.sse.totalFramesSent ?? this.metrics.serverTotalFramesSent;
      this.metrics.serverDroppedFrames = srv.sse.totalDroppedFrames ?? this.metrics.serverDroppedFrames;
    }
  }

  _updateServerMetricsFromPulse(payload) {
    if (!payload) return;
    if (typeof payload.eventLoopLagMs === 'number') this.metrics.serverEventLoopLagMs = payload.eventLoopLagMs;
    if (typeof payload.activeClients === 'number') this.metrics.serverActiveClients = payload.activeClients;
    if (typeof payload.totalFramesSent === 'number') this.metrics.serverTotalFramesSent = payload.totalFramesSent;
    if (typeof payload.totalDroppedFrames === 'number') this.metrics.serverDroppedFrames = payload.totalDroppedFrames;
    if (typeof payload.writeQueueDepth === 'number') this.metrics.serverWriteQueueDepth = payload.writeQueueDepth;
  }

  _setState(next) {
    this.metrics.state = next;
    this.handlers.onTransportChange?.(this.getMetrics());
  }

  _scheduleReconnect() {
    if (this.reconnectTimer) return;
    const exp = Math.min(5, this.metrics.reconnectAttempts);
    const delayMs = Math.min(15000, 1000 * Math.pow(1.6, exp) + Math.random() * 400);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect({
        baseUrl: this.credentials.baseUrl,
        token: this.credentials.token,
        principal: this.credentials.principal,
        resumeCursor: true
      });
    }, delayMs);
  }

  async _diagnoseInitialError(failedEs) {
    if (this.authProbeInFlight) return;
    this.authProbeInFlight = true;
    try {
      const res = await fetch(`${this.credentials.baseUrl}/api/v1/health`, { cache: 'no-store' });
      if (this.eventSource !== failedEs) return;
      if (res.ok) {
        const health = await res.json();
        const devAuth = Boolean(health?.features?.devHeaderAuth);
        const localAuthEnabled =
          health?.features?.localAuthEnabled !== undefined
            ? Boolean(health.features.localAuthEnabled)
            : true;
        const localNeedsSetup = Boolean(health?.features?.localNeedsSetup);
        const localAdminEmail = health?.features?.localAdminEmail || null;
        const googleOAuth = Boolean(health?.features?.googleOAuthEnabled);
        const googleOAuthMode = health?.features?.googleOAuthMode || null;
        const googleClientId = health?.features?.googleClientId || null;
        this.metrics.serverLocalAuthEnabled = localAuthEnabled;
        this.metrics.serverLocalNeedsSetup = localNeedsSetup;
        this.metrics.serverLocalAdminEmail = localAdminEmail;
        this.metrics.serverGoogleOAuthEnabled = googleOAuth;
        this.metrics.serverGoogleOAuthMode = googleOAuthMode;
        this.metrics.serverGoogleClientId = googleClientId;
        if (!devAuth) {
          failedEs.close();
          this.eventSource = null;
          this.metrics.lastErrorDetail = this.credentials.token
            ? 'Bearer token rejected (HTTP 401). Sign in or provide a valid API/Admin token.'
            : localAuthEnabled && localNeedsSetup
              ? `First-time local setup: create an Admin password${localAdminEmail ? ` for ${localAdminEmail}` : ''} (or sign in with Google/token).`
              : localAuthEnabled
                ? 'Sign in with Email & Password, your Device Security Key, or a Bearer token to open the live SSE stream.'
                : googleOAuth
                  ? 'Sign in with Google or provide a Bearer token to open the live SSE stream.'
                  : 'Authentication required (HTTP 401). Configure a Bearer token to open SSE.';
          this._setState('unauthorized');
          this.handlers.onAuthRequired?.(this.metrics.lastErrorDetail, {
            localAuthEnabled,
            localNeedsSetup,
            localAdminEmail,
            googleOAuthEnabled: googleOAuth,
            googleOAuthMode,
            googleClientId
          });
          return;
        }
      }
      this.metrics.lastErrorDetail = 'Waiting for Bridge server…';
      this._setState('reconnecting');
    } catch {
      if (this.eventSource !== failedEs) return;
      this.metrics.lastErrorDetail = 'Bridge server unreachable — retrying SSE…';
      this._setState('reconnecting');
    } finally {
      this.authProbeInFlight = false;
    }
  }
}
