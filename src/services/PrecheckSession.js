// Pre-exam checks on the phone (contract v1: Phone-Proctor docs/prechecks-contract.md).
//
// While the phone is paired and the exam has not started, the app polls
//   GET  {origin}/api/v1/sessions/{id}/checks            every POLL_MS
// and the student runs the phone steps through
//   POST {origin}/api/v1/sessions/{id}/checks/{step}/start
//   POST {origin}/api/v1/sessions/{id}/checks/{step}/complete  {ended_at, still_base64?}
// with the phone credential (Authorization: Bearer <refresh_token> + x-device-credential-id).
// The server owns every state and verdict; the phone only shows them. A 404 on
// the list means an older server without checks: the section is hidden.
//
// No React Native imports: fetch and timers are injected so the state machine
// is unit-tested in Node.

export const POLL_MS = 3000;
export const REQUEST_TIMEOUT_MS = 10000;
export const MAX_ATTEMPTS = 3;
/** Steps the student performs on the phone, in order. pair_phone is automatic. */
export const PHONE_STEPS = Object.freeze(['room_scan', 'desk_sweep', 'ear_check', 'placement']);
/** Steps whose completion carries a still image. */
export const STILL_STEPS = Object.freeze(['placement']);
export const STEP_TITLES = Object.freeze({
  pair_phone: 'Phone paired', room_scan: 'Room scan', desk_sweep: 'Desk and lap', ear_check: 'Ear check', placement: 'Phone placement',
});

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

/** Plain-language line under a step: the server message first, then what to do next. */
export function stepMessage(step, notice = '') {
  if (!step) return '';
  const server = String(step.message || '').trim();
  let next = '';
  if (step.state === 'failed') {
    const left = attemptsLeft(step);
    next = left > 0 ? `Try again. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'No tries left. Your invigilator will review this check.';
  } else if (step.state === 'needs_review') next = 'Your invigilator will review this check.';
  else if (step.state === 'submitted') next = 'Checking…';
  else if (step.state === 'pending' && !notice && (Number(step.attempt) || 1) > 1) next = 'Your invigilator asked you to do this check again.';
  return [notice, server, next].filter(Boolean).filter((v, i, all) => all.indexOf(v) === i).join(' ');
}

function errorText(body, fallback) {
  const text = body && typeof body === 'object' ? body.message || body.error : '';
  return typeof text === 'string' && text.trim() && text.length < 300 ? text.trim() : fallback;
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
  }

  _set(patch) {
    this.status = {...this.status, ...patch};
    this.onChange?.(this.status);
  }

  _headers() {
    const c = this.credential;
    return {'content-type': 'application/json', 'authorization': `Bearer ${c.refresh_token}`, 'x-device-credential-id': c.device_credential_id};
  }

  _url(path = '') {
    return `${this.apiBase}/api/v1/sessions/${encodeURIComponent(this.credential.session_id)}/checks${path}`;
  }

  async _send(url, init = {}) {
    const controller = this.Abort ? new this.Abort() : null;
    const timer = this.set(() => controller?.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await this.fetch(url, {...init, headers: this._headers(), signal: controller?.signal});
      const body = await response.json().catch(() => ({}));
      return {status: response.status, ok: response.ok, body};
    } finally { this.clear(timer); }
  }

  /** Start polling for this pairing (idempotent for the same credential). */
  watch({apiBase, credential}) {
    if (!this.fetch || !apiBase || !credential) return;
    if (this.timer !== null && this.apiBase === apiBase && this.credential === credential) return;
    this.stop();
    this.apiBase = apiBase;
    this.credential = credential;
    this.attempts = {};
    this._set({...CHECKS_IDLE});
    const generation = this.generation;
    this.timer = this.set(() => this._poll(generation), 0);
  }

  /** Stop polling and forget the pairing (unpaired, exam started or ended). */
  stop() {
    this.generation++;
    if (this.timer !== null) this.clear(this.timer);
    this.timer = null;
    if (this.status !== CHECKS_IDLE) { this.status = CHECKS_IDLE; this.onChange?.(this.status); }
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
    this.timer = keepPolling ? this.set(() => this._poll(generation), POLL_MS) : null;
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
      if (typeof result.body?.state === 'string') this._local(name, result.body.state);
      this.refresh();
      return {ok: true, state: result.body?.state, startedAt: result.body?.started_at};
    }
    if (result.status === 409) { await this.refresh(); return {ok: false, conflict: true, message: errorText(result.body, CONFLICT)}; }
    if (result.status === 413) return {ok: false, message: 'The photo was too large for the server. Try again.'};
    if (result.status === 404) { await this.refresh(); return {ok: false, message: 'The exam server does not offer this check. Ask your invigilator.'}; }
    if (result.status === 401 || result.status === 403) return {ok: false, message: 'This phone is no longer paired. Ask your invigilator for a new code.'};
    if (result.status === 429) return {ok: false, message: 'Too many requests. Wait a moment, then try again.'};
    return {ok: false, message: errorText(result.body, 'The exam server could not record this check. Try again.')};
  }

  /** Tell the server the student began this step (it records the evidence window start). */
  start(name) {
    if (!PHONE_STEPS.includes(name)) return Promise.resolve({ok: false, message: 'Unknown check.'});
    const notices = {...this.status.notices};
    delete notices[name];
    this._set({notices});
    return this._action(name, 'start');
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
