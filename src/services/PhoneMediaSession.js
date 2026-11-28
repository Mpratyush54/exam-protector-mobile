// Live video (LiveKit) for the paired phone, with the HTTPS snapshot loop in
// PhoneSession.js as the fallback.
//
// The snapshot loop keeps polling phone-status. Whenever the server allows
// camera capture it calls ensure(): this asks the server for a publish-only
// media token. 200 -> the native PhoneMedia module streams the cameras and the
// loop skips snapshots. 409 (policy is not "livekit", or the exam is not in a
// publishable state), 503 (live media not configured), a network error or a
// native failure -> snapshots continue and live video is tried again later.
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
/** While a pre-exam check is on screen, live video is retried this often instead. */
export const CHECK_RETRY_MS = 5000;
/** Time for the snapshot camera view to release the camera before streaming opens it. */
export const CAMERA_HANDOFF_MS = 600;
export const TOKEN_TIMEOUT_MS = 10000;

// stalled: the native camera watchdog saw no frames for over 3 s (CAMERA_STALLED)
// and is trying to rebind; cleared when frames return or the session restarts.
export const MEDIA_OFF = Object.freeze({mode: 'off', state: 'idle', cameraMode: null, camera: null, reason: '', stalled: false});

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
  return {status: response.status, body};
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
    if (this.status.mode === 'fallback' && this.now() < (eager ? this.fallbackAt + CHECK_RETRY_MS : this.retryAt)) return false;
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
    this._set({mode: 'requesting', state: 'idle', cameraMode: null, camera: null, reason: '', stalled: false});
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
      this.fallbackAt = Number.POSITIVE_INFINITY;
      this.onConsent?.({kind: result.status === 403 ? 'consent' : 'guardian', message: typeof result.body?.error === 'string' ? result.body.error : ''});
      return;
    }
    if (result.status !== 200) { this._fallback(result.status === 409 ? 'not_allowed' : result.status === 503 ? 'not_configured' : `http_${result.status}`); return; }
    if (!validGrant(result.body, this.development)) { this._fallback('invalid_grant'); return; }
    this._goLive(result.body, generation);
  }

  _goLive(grant, generation) {
    this._set({mode: 'live', state: 'connecting'});
    this.unsubscribe?.();
    this.unsubscribe = this.subscribe ? this.subscribe(event => this._onNative(event, generation)) : null;
    this._scheduleRefresh(grant.expires_at, generation);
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
        else this._set({state: event.state, stalled: false});
        break;
      case 'cameraRecovered':
        this._set({stalled: false});
        break;
      case 'cameraMode':
        this._set({cameraMode: event.mode, camera: this.status.camera || 'back'});
        break;
      case 'trackPublished':
        if (event.name === 'phone-back' && !this.status.camera) this._set({camera: 'back'});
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

  _scheduleRefresh(expiresAt, generation) {
    const delay = Math.max(MIN_REFRESH_DELAY_MS, Date.parse(expiresAt) - this.now() - REFRESH_LEAD_MS);
    this._timer(() => this._refresh(generation), delay);
  }

  async _refresh(generation) {
    if (generation !== this.generation || this.status.mode !== 'live') return;
    let result;
    try { result = await this._request(generation); } catch (_) { result = null; }
    if (generation !== this.generation || this.status.mode !== 'live') return;
    if (result?.status === 200 && validGrant(result.body, this.development)) {
      this.native.refreshToken?.(result.body.token);
      this._scheduleRefresh(result.body.expires_at, generation);
      return;
    }
    // The connection stays up on the current token; pause, end or revocation are
    // detected by the status loop, which calls stop().
    this._timer(() => this._refresh(generation), REFRESH_RETRY_MS);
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
    this.fallbackAt = this.now();
    this.retryAt = this.fallbackAt + LIVE_RETRY_MS;
    this._set({mode: 'fallback', state: 'idle', cameraMode: null, camera: null, reason: String(reason), stalled: false});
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
    if (wasLive) Promise.resolve().then(() => this.native.stop()).catch(() => {});
    if (this.status.mode !== 'off') this._set({...MEDIA_OFF, reason: String(reason)});
  }
}
