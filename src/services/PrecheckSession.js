// Pre-exam checks on the phone (contract v1: Phone-Proctor docs/prechecks-contract.md).
//
// While the phone is paired and the exam has not started, the app polls
//   GET  {origin}/api/v1/sessions/{id}/checks            every POLL_MS
// and the student runs the phone steps through
//   POST {origin}/api/v1/sessions/{id}/checks/{step}/start
//   POST {origin}/api/v1/sessions/{id}/checks/{step}/complete  {ended_at, still_base64?, notes?}
//   POST {origin}/api/v1/sessions/{id}/checks/{step}/cancel    {}  (the student left the step)
// with the phone credential (Authorization: Bearer <refresh_token> + x-device-credential-id).
// The server owns every state and verdict; the phone only shows them. A 404 on
// the list means an older server without checks: the section is hidden.
// Cancel: a step this phone started and did not finish (Cancel, Back, the app
// left, the check screen closed) is cancelled on the server, so the next Start
// opens a fresh evidence window instead of reusing the abandoned one with its
// dead time. An older server without the route answers 404: the phone then
// keeps today's behaviour (the window stays open until the next start/complete).
//
// No React Native imports: fetch and timers are injected so the state machine
// is unit-tested in Node.

export const POLL_MS = 3000;
/**
 * During the exam the list is polled less often: only a re-scan (#118, after a
 * long laptop outage) brings phone steps back. While one is due, POLL_MS again.
 */
export const IN_EXAM_POLL_MS = 10000;
/** Steps the server sends back to pending in the exam after a long laptop outage (server rescanSteps). */
export const RESCAN_STEPS = Object.freeze(['room_scan', 'placement']);
export const REQUEST_TIMEOUT_MS = 10000;
export const MAX_ATTEMPTS = 3;
/** Steps the student performs on the phone, in order. pair_phone is automatic. */
export const PHONE_STEPS = Object.freeze(['room_scan', 'desk_sweep', 'ear_check', 'placement']);
/** Steps whose completion carries a still image. */
export const STILL_STEPS = Object.freeze(['placement']);
export const STEP_TITLES = Object.freeze({
  pair_phone: 'Phone paired', room_scan: 'Room scan', desk_sweep: 'Desk and floor', ear_check: 'Ear check', placement: 'Phone placement',
});
/**
 * Steps whose evidence is the live video window itself: they can only start
 * while live video is connected. Placement also has a still, so it can fall
 * back to a snapshot photo.
 */
export const VIDEO_STEPS = Object.freeze(['room_scan', 'desk_sweep', 'ear_check']);

/**
 * The app's own guidance for each step. The server's `instructions` is the
 * main instruction when it sends one; these lines only add how to do it and
 * must never contradict the server text (Phone-Proctor server/src/prechecks.ts).
 */
export const STEP_GUIDANCE = Object.freeze({
  room_scan: {
    instruction: 'Turn slowly in a full circle with your phone so the camera sees the whole room.',
    detail: 'Hold the phone upright with the back camera facing out. Take about 20 to 30 seconds.',
  },
  desk_sweep: {
    instruction: 'Show your whole desk and the floor around it with your phone camera.',
    detail: 'Move the phone slowly over the whole desk, then around the floor next to it. About 10 to 15 seconds.',
  },
  ear_check: {
    instruction: 'Turn your head left, then right, so the phone camera sees both ears.',
    detail: 'Hold the phone at your side with the back camera pointing at your face.',
  },
  placement: {
    instruction: 'Place your phone so it sees you, your hands and your laptop screen.',
    detail: 'Line them up with the outlines, then take the photo. Keep the laptop showing its screen code.',
  },
});

/** {instruction, detail}: the server text is the main instruction; the app line only adds how. */
export function checkGuidance(name, step) {
  const own = STEP_GUIDANCE[name] || {instruction: '', detail: ''};
  const server = typeof step?.instructions === 'string' ? step.instructions.trim() : '';
  return {instruction: server || own.instruction, detail: own.detail};
}

/**
 * After live video connects (the back camera track is published before the
 * native engine reports 'connected'), wait this long before a video check may
 * start, so the server, the LiveKit webhook and the worker see the track and
 * the first seconds of the evidence window are not empty.
 */
export const VIDEO_SETTLE_MS = 2500;
/** After this long on a video check without live video, offer the next step (ask the invigilator, try again). */
export const VIDEO_HELP_AFTER_MS = 20000;

/** Live video is up, the back camera track is published and delivering frames. */
export function liveVideoReady(media) {
  return media?.mode === 'live' && media.state === 'connected' && !media.stalled && media.published !== false;
}

/** Live video is ready and has been connected long enough for the server to see the track (VIDEO_SETTLE_MS). */
export function liveVideoSettled(media, now = Date.now()) {
  if (!liveVideoReady(media)) return false;
  const since = Number(media.liveSince);
  return !Number.isFinite(since) || since <= 0 || now - since >= VIDEO_SETTLE_MS;
}

const NOT_CONFIGURED = 'Live video is not set up on the exam server, so this check cannot run from the phone.';
const NETWORK_VIDEO = 'Live video could not reach the exam server. Check the phone’s internet connection (Wi-Fi or mobile data).';
const CAMERA_FAILED = 'The phone camera could not start. Close any other app that uses the camera.';

/**
 * Why live video is not ready, in plain words: {kind, message, retrying}.
 * kind: '' (ready) | 'settling' | 'starting' | 'stalled' | 'not_configured' |
 * 'not_allowed' | 'permission' | 'camera' | 'network' | 'consent' | 'left_app' | 'server'.
 * retrying: the app keeps trying on its own (with a back-off).
 */
export function liveVideoIssue(media, now = Date.now()) {
  if (liveVideoSettled(media, now)) return {kind: '', message: '', retrying: false};
  if (liveVideoReady(media)) return {kind: 'settling', message: 'Live video is on. Getting the check ready…', retrying: true};
  const mode = media?.mode || 'off';
  if (mode === 'live' && media.stalled) return {kind: 'stalled', message: 'The camera stopped sending video. Restarting it…', retrying: true};
  if (mode === 'live' && media.state === 'reconnecting') return {kind: 'network', message: 'Live video is reconnecting…', retrying: true};
  if (mode === 'live') return {kind: 'starting', message: 'Connecting live video…', retrying: true};
  if (mode === 'requesting') return {kind: 'starting', message: 'Asking the exam server for live video…', retrying: true};
  if (mode !== 'fallback') return {kind: 'starting', message: 'Starting live video…', retrying: true};
  const reason = String(media.reason || '');
  if (reason === 'not_configured') return {kind: 'not_configured', message: NOT_CONFIGURED, retrying: true};
  if (reason === 'not_allowed') return {kind: 'not_allowed', message: 'The exam server is not accepting live video from this phone right now. Your exam may not use the phone camera, or it is not open yet.', retrying: true};
  if (reason === 'consent_required' || reason === 'guardian_consent_required') return {kind: 'consent', message: 'Live video needs your agreement to share this phone’s camera first.', retrying: false};
  if (reason === 'NO_CAMERA_PERMISSION') return {kind: 'permission', message: 'Camera access is off for Phone Proctor. Allow the camera in Android Settings > Apps > Phone Proctor > Permissions.', retrying: true};
  if (reason === 'BACKGROUND' || reason === 'MULTI_WINDOW') return {kind: 'left_app', message: 'Live video stopped because the app was not on screen. Keep Phone Proctor open full screen.', retrying: true};
  if (['CAMERA_UNAVAILABLE', 'CAMERA_STALLED', 'start_failed', 'native_error'].includes(reason)) return {kind: 'camera', message: CAMERA_FAILED, retrying: true};
  if (reason === 'network' || reason === 'disconnected' || reason === 'CONNECT_FAILED' || reason === 'PUBLISH_FAILED' || /^http_5\d\d$/.test(reason)) return {kind: 'network', message: NETWORK_VIDEO, retrying: true};
  return {kind: 'server', message: `The exam server could not start live video (${reason || 'unknown'}).`, retrying: true};
}

/** Why Start is unavailable for this step right now ('' when it may start). */
export function startBlocker(name, media, now = Date.now()) {
  if (!VIDEO_STEPS.includes(name)) return '';
  const issue = liveVideoIssue(media, now);
  if (!issue.kind) return '';
  return issue.retrying ? `${issue.message} This check starts once live video is on. Retrying…` : issue.message;
}

/**
 * In the exam: the re-scan steps the server requires again and that have not
 * passed yet ([] when none). The paper stays locked until they pass (or staff
 * release it), so the app prompts the student to do them.
 */
export function rescanDue(checks) {
  if (!checks || checks.supported !== true) return [];
  return checks.steps.filter(s => RESCAN_STEPS.includes(s.step) && s.required !== false && s.state !== 'passed');
}

/** Copy for the in-exam re-scan prompt. */
export const RESCAN_TITLE = 'Scan again to continue';
export const RESCAN_PROMPT = 'Your exam is on hold because your laptop was offline for a while. Do the checks below on this phone; your exam continues once they pass.';

export const CHECKS_IDLE = Object.freeze({supported: null, steps: [], ready: false, error: '', notices: {}});

const NETWORK = 'Could not reach the exam server. Check your connection and try again.';
const CONFLICT = 'This check changed on the server (for example your invigilator updated it). The list has been refreshed.';

/** Status chip [tone, label] for one step. */
export function stepChip(step) {
  const attempt = Number(step?.attempt) || 1;
  switch (step?.state) {
    case 'passed': return ['ok', 'Done'];
    case 'submitted': return ['info', 'Checking…'];
    case 'in_progress': return ['info', 'In progress'];
    case 'needs_review': return ['warn', 'Needs review'];
    case 'failed': return attempt >= MAX_ATTEMPTS ? ['warn', 'Needs review'] : ['error', 'Redo'];
    default: return attempt > 1 ? ['warn', 'Redo'] : ['neutral', 'To do'];
  }
}

export function attemptsLeft(step) {
  return Math.max(0, MAX_ATTEMPTS - (Number(step?.attempt) || 1));
}

/** The student may (re)start this step from the phone. */
export function canStart(step) {
  if (!step || step.performed_on !== 'phone' || !PHONE_STEPS.includes(step.step)) return false;
  if (step.state === 'pending' || step.state === 'in_progress') return true;
  return step.state === 'failed' && attemptsLeft(step) > 0;
}

/**
 * Plain-language line under a step: a redo notice, then either the server's
 * message or (when the server sent none) what to do next, never both.
 */
export function stepMessage(step, notice = '') {
  if (!step) return '';
  const server = String(step.message || '').trim();
  if (server) return [notice, server].filter(Boolean).filter((v, i, all) => all.indexOf(v) === i).join(' ');
  let next = '';
  if (step.state === 'failed') {
    const left = attemptsLeft(step);
    next = left > 0 ? `Try again. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'No tries left. Your invigilator will review this check.';
  } else if (step.state === 'needs_review') next = 'Your invigilator will review this check.';
  else if (step.state === 'submitted') next = 'Checking…';
  else if (step.state === 'pending' && !notice && (Number(step.attempt) || 1) > 1) next = 'Your invigilator asked you to do this check again.';
  return [notice, next].filter(Boolean).filter((v, i, all) => all.indexOf(v) === i).join(' ');
}

function errorText(body, fallback) {
  const text = body && typeof body === 'object' ? body.message || body.error : '';
  return typeof text === 'string' && text.trim() && text.length < 300 ? text.trim() : fallback;
}

/**
 * What the phone does for pair_phone now: 'start' (then complete), 'complete',
 * or 'none' (absent, passed, waiting for a decision, or no attempts left).
 */
export function pairPhoneAction(step) {
  if (!step || step.step !== 'pair_phone') return 'none';
  if (step.state === 'pending') return 'start';
  if (step.state === 'in_progress') return 'complete';
  if (step.state === 'failed' && attemptsLeft(step) > 0) return 'start';
  return 'none';
}

export class PrecheckSession {
  constructor({fetch, setTimeout: set = setTimeout, clearTimeout: clear = clearTimeout, now = Date.now, AbortController: Abort = globalThis.AbortController} = {}) {
    Object.assign(this, {fetch, set, clear, now, Abort});
    this.generation = 0;
    this.status = CHECKS_IDLE;
    this.onChange = null;
    this.timer = null;
    this.attempts = {};
    this.pollSeq = 0;
    // The step this phone started and has not finished: {name, apiBase, credential}.
    this.open = null;
  }

  _set(patch) {
    this.status = {...this.status, ...patch};
    this.onChange?.(this.status);
  }

  _headers(c = this.credential) {
    return {'content-type': 'application/json', 'authorization': `Bearer ${c.refresh_token}`, 'x-device-credential-id': c.device_credential_id};
  }

  _url(path = '', apiBase = this.apiBase, credential = this.credential) {
    return `${apiBase}/api/v1/sessions/${encodeURIComponent(credential.session_id)}/checks${path}`;
  }

  async _send(url, init = {}, credential = this.credential) {
    const controller = this.Abort ? new this.Abort() : null;
    const timer = this.set(() => controller?.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await this.fetch(url, {...init, headers: this._headers(credential), signal: controller?.signal});
      const body = await response.json().catch(() => ({}));
      return {status: response.status, ok: response.ok, body};
    } finally { this.clear(timer); }
  }

  /**
   * Start polling for this pairing (idempotent for the same credential; a new
   * pollMs applies from the next poll).
   */
  watch({apiBase, credential, pollMs = POLL_MS}) {
    if (!this.fetch || !apiBase || !credential) return;
    const faster = pollMs < (this.pollMs || POLL_MS);
    this.pollMs = pollMs;
    if (this.timer !== null && this.apiBase === apiBase && this.credential === credential) {
      // Polling sped up (a re-scan is due, a check opened): poll now rather than after the slow interval.
      if (faster && this.timer !== -1) this.refresh();
      return;
    }
    this.stop();
    this.apiBase = apiBase;
    this.credential = credential;
    this.attempts = {};
    this._set({...CHECKS_IDLE});
    const generation = this.generation;
    this.timer = this.set(() => this._poll(generation), 0);
  }

  /**
   * Stop polling and forget the pairing (unpaired, exam started or ended). A
   * step this phone left open is cancelled on the server first (best effort,
   * with the credential it was started with); the returned promise settles
   * once that request is done, so the caller can unpair after it.
   */
  stop() {
    const leaving = this.abandon();
    this.generation++;
    if (this.timer !== null) this.clear(this.timer);
    this.timer = null;
    if (this.status !== CHECKS_IDLE) { this.status = CHECKS_IDLE; this.onChange?.(this.status); }
    return leaving;
  }

  /** Poll now (after a start/complete, or a 409). */
  refresh() {
    if (this.timer === null) return Promise.resolve();
    return this._poll(this.generation);
  }

  async _poll(generation) {
    if (generation !== this.generation) return;
    // Only the latest poll applies its answer and schedules the next one, so a
    // refresh() during a poll in flight never starts a second loop.
    const seq = ++this.pollSeq;
    this.clear(this.timer);
    this.timer = -1;
    let result;
    try { result = await this._send(this._url()); } catch (_) { result = null; }
    if (generation !== this.generation || seq !== this.pollSeq) return;
    let keepPolling = true;
    if (!result) this._set({error: 'Could not refresh the checks. Retrying…'});
    else if (result.status === 404) { keepPolling = false; this._set({supported: false, steps: [], ready: false, error: ''}); }
    else if (result.status === 401 || result.status === 403) keepPolling = false; // the status loop ends the pairing
    else if (!result.ok || !Array.isArray(result.body?.steps)) this._set({error: 'Could not refresh the checks. Retrying…'});
    else this._apply(result.body);
    if (generation !== this.generation) return;
    this.clear(this.timer);
    this.timer = keepPolling ? this.set(() => this._poll(generation), this.pollMs || POLL_MS) : null;
  }

  _apply(body) {
    const notices = {...this.status.notices};
    const steps = body.steps.filter(s => s && s.performed_on === 'phone' && typeof s.step === 'string').map(s => ({
      step: s.step, required: s.required !== false, state: String(s.state || 'pending'), attempt: Number(s.attempt) || 1,
      performed_on: 'phone', instructions: typeof s.instructions === 'string' ? s.instructions : '', message: typeof s.message === 'string' ? s.message : '',
    }));
    for (const s of steps) {
      const before = this.attempts[s.step];
      // Staff "redo" sends the step back to pending with attempt + 1.
      if (before !== undefined && s.attempt > before && s.state === 'pending') notices[s.step] = 'Your invigilator asked you to redo this check.';
      if (s.state !== 'pending') delete notices[s.step];
      this.attempts[s.step] = s.attempt;
    }
    this._set({supported: true, steps, ready: body.ready === true, error: '', notices});
  }

  step(name) { return this.status.steps.find(s => s.step === name) || null; }

  _local(name, state) {
    this._set({steps: this.status.steps.map(s => (s.step === name ? {...s, state, message: ''} : s))});
  }

  async _action(name, path, payload) {
    if (!this.credential) return {ok: false, message: 'This phone is not paired.'};
    let result;
    try { result = await this._send(this._url(`/${encodeURIComponent(name)}/${path}`), {method: 'POST', body: JSON.stringify(payload || {})}); } catch (_) {
      return {ok: false, message: NETWORK};
    }
    if (result.ok) {
      if (path === 'start' && PHONE_STEPS.includes(name)) this.open = {name, apiBase: this.apiBase, credential: this.credential};
      else if (this.open?.name === name) this.open = null;
      if (typeof result.body?.state === 'string') this._local(name, result.body.state);
      this.refresh();
      return {ok: true, state: result.body?.state, startedAt: result.body?.started_at};
    }
    // The step changed on the server (a decision, a staff redo): this phone no longer holds its window.
    if (path === 'complete' && result.status === 409 && this.open?.name === name) this.open = null;
    // Consent (#123): the checks capture the phone cameras, so they need the live-video consent.
    const code = result.body && typeof result.body === 'object' ? result.body.code : '';
    if ((result.status === 403 && code === 'CONSENT_REQUIRED') || (result.status === 409 && code === 'GUARDIAN_CONSENT_REQUIRED')) {
      const kind = result.status === 403 ? 'consent' : 'guardian';
      const message = kind === 'consent' ? 'The exam server has no agreement from you for sharing this phone’s camera. Agree to the notice again to do this check.'
        : errorText(result.body, 'Your invigilator must record your parent or guardian’s consent before the checks can start.');
      this.onConsent?.({kind, message});
      return {ok: false, consent: kind, message};
    }
    if (result.status === 409) { await this.refresh(); return {ok: false, conflict: true, message: errorText(result.body, CONFLICT)}; }
    if (result.status === 413) return {ok: false, message: 'The photo was too large for the server. Try again.'};
    if (result.status === 404) { await this.refresh(); return {ok: false, message: 'The exam server does not offer this check. Ask your invigilator.'}; }
    if (result.status === 403 && code === 'WRONG_DEVICE') return {ok: false, message: errorText(result.body, 'This check is done on another device.') + ' It cannot be done on this phone.'};
    if (result.status === 401) return {ok: false, message: 'This phone is no longer paired. Ask your invigilator for a new code.'};
    if (result.status === 403) return {ok: false, message: errorText(result.body, 'The exam server refused this check from this phone. Ask your invigilator.')};
    if (result.status === 429) return {ok: false, message: 'Too many requests. Wait a moment, then try again.'};
    return {ok: false, message: errorText(result.body, 'The exam server could not record this check. Try again.')};
  }

  /**
   * Tell the server the student began this step (it records the evidence window
   * start). A step still in progress from an earlier, abandoned try (the app was
   * closed, an older build) is cancelled first, so the new try gets a fresh
   * window rather than the old one with its dead time.
   */
  async start(name) {
    if (!PHONE_STEPS.includes(name)) return {ok: false, message: 'Unknown check.'};
    const notices = {...this.status.notices};
    delete notices[name];
    this._set({notices});
    if (this.step(name)?.state === 'in_progress' || this.open?.name === name) await this.cancel(name);
    return this._action(name, 'start');
  }

  /**
   * The student left this step without finishing it (Cancel, Back, the app was
   * left, the screen closed): the server closes the window and sends the step
   * back to pending with the same attempt. Idempotent on the server. Resolves
   * {ok, state?, unsupported?}: unsupported (404, an older server) means the
   * window stays open there, as before the route existed. Never throws.
   */
  async cancel(name, context = null) {
    // Without a context only while watching: after stop() the pairing's own open step was already cancelled.
    const target = context || (this.credential && this.timer !== null ? {apiBase: this.apiBase, credential: this.credential} : null);
    if (this.open?.name === name && (!context || this.open.credential === context.credential)) this.open = null;
    if (!PHONE_STEPS.includes(name) || !target?.credential || !target.apiBase) return {ok: false};
    let result;
    try {
      result = await this._send(this._url(`/${encodeURIComponent(name)}/cancel`, target.apiBase, target.credential), {method: 'POST', body: '{}'}, target.credential);
    } catch (_) { return {ok: false, message: NETWORK}; }
    if (result.status === 404) return {ok: true, unsupported: true};
    if (!result.ok) return {ok: false, status: result.status};
    // Only while the same pairing is current: a cancel sent on the way out must not touch a new one.
    if (target.credential === this.credential && typeof result.body?.state === 'string') {
      this._local(name, result.body.state);
      this.refresh();
    }
    return {ok: true, state: result.body?.state};
  }

  /** Cancel the step this phone left open, if any (see cancel). Resolves when done; never throws. */
  abandon() {
    const open = this.open;
    if (!open) return Promise.resolve({ok: true, none: true});
    return this.cancel(open.name, {apiBase: open.apiBase, credential: open.credential});
  }

  /**
   * pair_phone, once live video is connected: start (if needed) and complete.
   * Idempotent: one run at a time, nothing to do once passed, and a 409 (for
   * example the server already passed it when the camera track went live) is
   * treated as done. Resolves {ok, action, state?, conflict?}.
   */
  pairPhone() {
    if (this.pairing) return this.pairing;
    const run = async () => {
      const action = pairPhoneAction(this.step('pair_phone'));
      if (action === 'none') return {ok: true, action};
      if (action === 'start') {
        const started = await this._action('pair_phone', 'start');
        if (!started.ok) return started.conflict ? {ok: true, action, conflict: true} : {...started, action};
      }
      const done = await this._action('pair_phone', 'complete', {ended_at: this.now()});
      if (!done.ok) return done.conflict ? {ok: true, action, conflict: true} : {...done, action};
      return {ok: true, action, state: done.state};
    };
    this.pairing = run().finally(() => { this.pairing = null; });
    return this.pairing;
  }

  /** Finish this step; placement carries a JPEG still (base64, at most 300 KB). */
  complete(name, {stillBase64, notes} = {}) {
    if (!PHONE_STEPS.includes(name)) return Promise.resolve({ok: false, message: 'Unknown check.'});
    const payload = {ended_at: this.now()};
    if (stillBase64 && STILL_STEPS.includes(name)) payload.still_base64 = stillBase64;
    if (notes) payload.notes = String(notes).slice(0, 500);
    return this._action(name, 'complete', payload);
  }
}
