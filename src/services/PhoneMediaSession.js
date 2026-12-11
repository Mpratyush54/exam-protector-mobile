// Live video (LiveKit) for the paired phone, with the HTTPS snapshot loop in
// PhoneSession.js as the fallback.
//
// The snapshot loop keeps polling phone-status. Whenever the server allows
// camera capture it calls ensure(): this asks the server for a publish-only
// media token. 200 -> the native PhoneMedia module streams the cameras and the
// loop skips snapshots. 409 (policy is not "livekit", or the exam is not in a
// publishable state), 503 (live media not configured), a network error or a
// native failure -> snapshots continue and live video is tried again later:
// after 5, 10, 20, 40 s, then every 60 s (retryDelay). A server refusal
// (409/503, invalid grant) waits the 60 s back-off on the snapshot loop; a
// network failure is retried as soon as the server answers again (ensure() is
// only called after a status round trip succeeded) or the network returns
// (networkRestored()), so live video comes back promptly after an outage (#17).
// Pause, end, revocation and leaving the app stop live video exactly like they
// stop snapshots (PhoneSession calls stop(), App calls stop()).
//
// No React Native imports: the native module, event subscription, fetch and
// timers are injected so the state machine is unit-tested in Node.

export const MEDIA_OPTIONS = Object.freeze({preferDual: true, backResolution: '1280x720', frontResolution: '640x480', fps: 15});
/** Ask for a new token this long before the current one expires. */
export const REFRESH_LEAD_MS = 120000;
export const MIN_REFRESH_DELAY_MS = 10000;
export const REFRESH_RETRY_MS = 30000;
/** After a fallback to snapshots, try live video again after this long. */
export const LIVE_RETRY_MS = 60000;
/** While a pre-exam check is on screen, live video is first retried after this long, then backs off (retryDelay). */
export const CHECK_RETRY_MS = 5000;
/**
 * Live video that stayed connected this long was healthy: a drop after it starts
 * the back-off over. A bare 'connected' event is not enough, or a server that
 * accepts live video and drops it at once is retried every 5 s forever (#18).
 */
export const HEALTHY_LIVE_MS = 10000;
/**
 * Without any server time in the token response the expiry can only be read on
 * the phone's clock, which may be off: refresh at least this often then (#17).
 */
export const UNVERIFIED_REFRESH_MAX_MS = 300000;
/** Time for the snapshot camera view to release the camera before streaming opens it. */
export const CAMERA_HANDOFF_MS = 600;
export const TOKEN_TIMEOUT_MS = 10000;

// stalled: the native camera watchdog saw no frames for over 3 s (CAMERA_STALLED)
// and is trying to rebind; cleared when frames return or the session restarts.
// published: the back camera track (phone-back) is published in this session
// (native trackPublished; false again on trackUnpublished). liveSince: when
// live video last reached 'connected' (phone clock, ms; 0 while not connected),
// so a check can wait until the server has seen the track (PrecheckSession).
export const MEDIA_OFF = Object.freeze({mode: 'off', state: 'idle', cameraMode: null, camera: null, reason: '', stalled: false, published: false, liveSince: 0});

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '10.0.2.2'];

/** A usable grant: wss:// URL (ws:// only for local development), token, expiry and the camera source. */
export function validGrant(body, development = false) {
  if (!body || typeof body !== 'object') return false;
  const {url, token, expires_at: expiresAt, sources} = body;
  if (typeof token !== 'string' || !token || typeof url !== 'string') return false;
  let parsed;
  try { parsed = new URL(url); } catch (_) { return false; }
  const secure = parsed.protocol === 'wss:';
  const local = development && parsed.protocol === 'ws:' && LOCAL_HOSTS.includes(parsed.hostname);
  if (!secure && !local) return false;
  if (!Number.isFinite(Date.parse(expiresAt))) return false;
  if (Array.isArray(sources) && !sources.includes('camera')) return false;
  return true;
}

export async function requestMediaToken({apiBase, credential, fetch, signal}) {
  const response = await fetch(`${apiBase}/api/v1/sessions/${encodeURIComponent(credential.session_id)}/media/token`, {
    method: 'POST', signal,
    headers: {'authorization': `Bearer ${credential.refresh_token}`, 'x-device-credential-id': credential.device_credential_id},
  });
  const body = await response.json().catch(() => ({}));
  let serverDate = null;
  try { serverDate = response.headers?.get?.('date') ?? null; } catch (_) { serverDate = null; }
  return {status: response.status, body, serverDate};
}

/** Back-off after `failures` consecutive failed tries: 5, 10, 20, 40 s, then LIVE_RETRY_MS. */
export function retryDelay(failures) {
  return Math.min(LIVE_RETRY_MS, CHECK_RETRY_MS * 2 ** Math.max(0, failures - 1));
}

/** The network failed, not the server's decision: worth retrying as soon as the server answers again. */
export function networkReason(reason) {
  return reason === 'network' || reason === 'disconnected' || /^http_5\d\d$/.test(String(reason));
}

const instant = value => (typeof value === 'number' ? value : Date.parse(value));
const serverTimes = (body, serverDate) => [body?.server_time, serverDate].filter(value => value != null).map(instant).filter(Number.isFinite);

/**
 * How long the token lives, from the moment the response arrived (#17): its
 * expiry against the server's clock (body server_time, else the HTTP Date
 * header), so a phone clock that is off cannot skew it. Without either, the
 * phone's clock is the only reference; the caller caps that case.
 */
export function tokenLifetimeMs(body, serverDate, phoneNow) {
  const [serverNow] = serverTimes(body, serverDate);
  return Date.parse(body?.expires_at) - (serverNow ?? phoneNow);
}

export class PhoneMediaSession {
  /**
   * @param {object} deps
   * @param {object|null} deps.native  PhoneMedia module: start(options), stop(), refreshToken(token)
   * @param {(handler: Function) => Function} deps.subscribe  native event subscription, returns unsubscribe
   */
  constructor({native, subscribe, fetch, setTimeout: set = setTimeout, clearTimeout: clear = clearTimeout, now = Date.now, development = false, AbortController: Abort = globalThis.AbortController} = {}) {
    Object.assign(this, {native, subscribe, fetch, set, clear, now, development, Abort});
    this.generation = 0;
    this.status = MEDIA_OFF;
    this.retryAt = 0;
    this.eagerRetryAt = 0;
    // Failed tries since live video last connected (or since stop()): the retry back-off.
    this.failures = 0;
    this.onChange = null;
    this.checking = false;
  }

  /**
   * A check is open (#13): the native engine pauses front-camera glances so the
   * check's video (and the placement still) is the back camera throughout. Sent
   * now and again each time live video starts, so it also holds for a session
   * that starts after the check opened.
   */
  setChecking(checking) {
    this.checking = !!checking;
    this._sendChecking();
  }

  _sendChecking() {
    if (!this.native?.setChecking) return;
    Promise.resolve().then(() => this.native.setChecking(this.checking)).catch(() => {});
  }

  get supported() { return !!(this.native?.start && this.native?.stop && this.fetch); }
  /** True while live video owns the camera (or is about to): skip snapshot capture. */
  get ownsCamera() { return this.status.mode === 'requesting' || this.status.mode === 'live'; }

  _set(patch) {
    this.status = {...this.status, ...patch};
    this.onChange?.(this.status);
  }

  _timer(fn, ms) {
    const id = this.set(fn, ms);
    this.timers = [...(this.timers || []), id];
    return id;
  }

  _clearTimers() {
    for (const id of this.timers || []) this.clear(id);
    this.timers = [];
    this.refreshRetry = null;
    this.healthyTimer = null;
  }

  /**
   * Called by the snapshot loop each time the server allows camera capture.
   * Returns true when live video owns the camera, so no snapshot is taken.
   * eager (a pre-exam check is on screen): retry after CHECK_RETRY_MS instead
   * of LIVE_RETRY_MS, since the check cannot start without live video.
   */
  ensure({apiBase, credential, eager = false}) {
    if (!this.supported || !apiBase || !credential) return false;
    if (this.ownsCamera) return true;
    if (this.status.mode === 'fallback' && this.now() < (eager ? this.eagerRetryAt : this.retryAt)) return false;
    this.apiBase = apiBase;
    this.credential = credential;
    this._begin();
    return true;
  }

  async _request(generation) {
    const controller = this.Abort ? new this.Abort() : null;
    this.controller = controller;
    const timer = this.set(() => controller?.abort(), TOKEN_TIMEOUT_MS);
    try {
      return await requestMediaToken({apiBase: this.apiBase, credential: this.credential, fetch: this.fetch, signal: controller?.signal});
    } finally {
      this.clear(timer);
      if (generation === this.generation) this.controller = null;
    }
  }

  async _begin() {
    const generation = ++this.generation;
    this._set({mode: 'requesting', state: 'idle', cameraMode: null, camera: null, reason: '', stalled: false, published: false, liveSince: 0});
    let result;
    try { result = await this._request(generation); } catch (_) {
      if (generation === this.generation) this._fallback('network');
      return;
    }
    if (generation !== this.generation) return;
    // Consent (#123): 403 CONSENT_REQUIRED or 409 GUARDIAN_CONSENT_REQUIRED. No retry
    // until consent is recorded again; onConsent lets the app show the notice.
    const code = result.body && typeof result.body === 'object' ? result.body.code : '';
    if ((result.status === 403 && code === 'CONSENT_REQUIRED') || (result.status === 409 && code === 'GUARDIAN_CONSENT_REQUIRED')) {
      this._fallback(result.status === 403 ? 'consent_required' : 'guardian_consent_required');
      this.retryAt = Number.POSITIVE_INFINITY;
      this.eagerRetryAt = Number.POSITIVE_INFINITY;
      this.onConsent?.({kind: result.status === 403 ? 'consent' : 'guardian', message: typeof result.body?.error === 'string' ? result.body.error : ''});
      return;
    }
    if (result.status !== 200) { this._fallback(result.status === 409 ? 'not_allowed' : result.status === 503 ? 'not_configured' : `http_${result.status}`); return; }
    if (!validGrant(result.body, this.development)) { this._fallback('invalid_grant'); return; }
    this._goLive(result.body, generation, result.serverDate);
  }

  _goLive(grant, generation, serverDate = null) {
    this._set({mode: 'live', state: 'connecting'});
    this.unsubscribe?.();
    this.unsubscribe = this.subscribe ? this.subscribe(event => this._onNative(event, generation)) : null;
    this._scheduleRefresh(grant, serverDate, generation);
    // Give the snapshot camera view time to unmount and release the camera.
    this._timer(() => {
      if (generation !== this.generation) return;
      this._sendChecking();
      Promise.resolve()
        .then(() => this.native.start({url: grant.url, token: grant.token, ...MEDIA_OPTIONS}))
        .catch(error => { if (generation === this.generation) this._fallback(error?.code || 'start_failed'); });
    }, CAMERA_HANDOFF_MS);
  }

  _onNative(event, generation) {
    if (generation !== this.generation || this.status.mode !== 'live' || !event) return;
    switch (event.type) {
      case 'state':
        if (event.state === 'disconnected' || event.state === 'error') this._fallback(event.reason || 'disconnected');
        // A state change means the native session (re)started its camera.
        else {
          const connected = event.state === 'connected';
          this._watchHealthy(connected, generation);
          // The native engine publishes the back camera track before it reports 'connected'.
          const liveSince = connected ? (this.status.state === 'connected' && this.status.liveSince ? this.status.liveSince : this.now()) : 0;
          this._set({state: event.state, stalled: false, liveSince, ...(connected ? {published: true} : {})});
        }
        break;
      case 'cameraRecovered':
        this._set({stalled: false});
        break;
      case 'cameraMode':
        this._set({cameraMode: event.mode, camera: this.status.camera || 'back'});
        break;
      case 'trackPublished':
        if (event.name === 'phone-back') this._set({published: true, ...(this.status.camera ? {} : {camera: 'back'})});
        break;
      case 'trackUnpublished':
        this._set({published: false, liveSince: 0});
        break;
      case 'glance':
        this._set({camera: event.camera === 'front' ? 'front' : 'back'});
        break;
      case 'error':
        if (event.fatal) this._fallback(event.code || 'native_error');
        else if (event.code === 'CAMERA_STALLED') this._set({stalled: true});
        break;
      default:
    }
  }

  /**
   * Reset the back-off once live video has stayed connected for HEALTHY_LIVE_MS
   * in one stretch (#18). Leaving 'connected' (reconnecting) restarts the window;
   * a fallback or stop() clears the timer with the others.
   */
  _watchHealthy(connected, generation) {
    if (!connected) {
      if (this.healthyTimer != null) {
        this.clear(this.healthyTimer);
        this.timers = (this.timers || []).filter(x => x !== this.healthyTimer);
        this.healthyTimer = null;
      }
      return;
    }
    if (this.healthyTimer != null) return;
    this.healthyTimer = this._timer(() => {
      this.healthyTimer = null;
      if (generation === this.generation && this.status.mode === 'live' && this.status.state === 'connected') this.failures = 0;
    }, HEALTHY_LIVE_MS);
  }

  /**
   * The delay runs from receipt (a timer, not the wall clock), and the token's
   * lifetime comes from the server's clock (tokenLifetimeMs, #17).
   */
  _scheduleRefresh(grant, serverDate, generation) {
    let delay = Math.max(MIN_REFRESH_DELAY_MS, tokenLifetimeMs(grant, serverDate, this.now()) - REFRESH_LEAD_MS);
    if (!serverTimes(grant, serverDate).length) delay = Math.min(delay, UNVERIFIED_REFRESH_MAX_MS);
    this._timer(() => this._refresh(generation), delay);
  }

  async _refresh(generation) {
    if (generation !== this.generation || this.status.mode !== 'live') return;
    let result;
    try { result = await this._request(generation); } catch (_) { result = null; }
    if (generation !== this.generation || this.status.mode !== 'live') return;
    if (result?.status === 200 && validGrant(result.body, this.development)) {
      this.native.refreshToken?.(result.body.token);
      this._scheduleRefresh(result.body, result.serverDate, generation);
      return;
    }
    // The connection stays up on the current token; pause, end or revocation are
    // detected by the status loop, which calls stop().
    this.refreshRetry = this._timer(() => { this.refreshRetry = null; this._refresh(generation); }, REFRESH_RETRY_MS);
  }

  /**
   * The phone is online again after an outage (#17). Live video that gave up on
   * the network is retried on the next ensure() instead of after the back-off,
   * and a token refresh waiting to be retried runs now. A server refusal (409,
   * 503, consent) keeps its wait.
   */
  networkRestored() {
    if (this.status.mode === 'fallback' && networkReason(this.status.reason)) {
      this.failures = 0;
      this.retryAt = 0;
      this.eagerRetryAt = 0;
    } else if (this.status.mode === 'live' && this.refreshRetry) {
      const id = this.refreshRetry;
      this.refreshRetry = null;
      this.clear(id);
      this.timers = (this.timers || []).filter(x => x !== id);
      this._refresh(this.generation);
    }
  }

  _fallback(reason) {
    const wasLive = this.status.mode === 'live';
    this.generation++;
    this._clearTimers();
    this.controller?.abort();
    this.controller = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (wasLive) Promise.resolve().then(() => this.native.stop()).catch(() => {});
    // Back-off (#17): with a check open (eager) 5, 10, 20, 40, then 60 s, so a
    // refused live video does not restart every 5 s. A network failure uses the
    // same short back-off on the snapshot loop; a server refusal waits LIVE_RETRY_MS.
    this.failures++;
    this.fallbackAt = this.now();
    const backoff = retryDelay(this.failures);
    this.eagerRetryAt = this.fallbackAt + backoff;
    this.retryAt = this.fallbackAt + (networkReason(reason) ? backoff : LIVE_RETRY_MS);
    this._set({mode: 'fallback', state: 'idle', cameraMode: null, camera: null, reason: String(reason), stalled: false, published: false, liveSince: 0});
  }

  /**
   * The student asked to try live video again now (a check is waiting for it):
   * the next ensure() starts at once instead of after the back-off. A consent
   * refusal keeps waiting for the consent.
   */
  retryNow() {
    if (this.status.mode !== 'fallback' || this.eagerRetryAt === Number.POSITIVE_INFINITY) return false;
    this.eagerRetryAt = 0;
    this.retryAt = 0;
    return true;
  }

  /** Stop live video (pause, end, revocation, leaving the app, stop sharing). */
  stop(reason = '') {
    const wasLive = this.status.mode === 'live';
    this.generation++;
    this._clearTimers();
    this.controller?.abort();
    this.controller = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.retryAt = 0;
    this.eagerRetryAt = 0;
    this.failures = 0;
    if (wasLive) Promise.resolve().then(() => this.native.stop()).catch(() => {});
    if (this.status.mode !== 'off') this._set({...MEDIA_OFF, reason: String(reason)});
  }
}
