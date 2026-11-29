// Phone lockdown mode (Phone-Proctor docs/Software_Design_Document.md §12.6): sensor
// telemetry while the exam runs.
//
// Lifecycle: the same as live video and snapshots. PhoneSession's status loop calls
// ensure() while the server says `sensors_enabled` (the exam is running, the exam
// takes phone evidence and the student agreed to the sensor notice), and stop()
// otherwise: pause, end, revocation, a consent problem. Leaving the app, Stop
// sharing and unpairing stop it too (App calls reset()). Nothing is read before the
// exam starts or after it stops.
//
// Every BATCH_MS the native module hands over the seconds it summed up
// (PhoneSensorsModule.kt); each second becomes a few features
// (PhoneSensorFeatures.js); the batch gets the next sequence number and is sent to
// POST /api/v1/sessions/{id}/phone-sensors with the phone credential. While the
// server cannot be reached, batches wait in a queue of at most QUEUE_LIMIT (the
// oldest are dropped and counted in `dropped`) and go up SEND_MAX_BATCHES at a time
// once it answers again. The server judges what the numbers mean; this app never
// decides that the phone moved.
//
// Server answers: 200 sent (also a batch it already had); 409 the exam is not
// running (the batches are dropped); 401/403 the pairing or consent is gone, and
// 404 an older server without telemetry: stop sending; 429, 5xx or no network: keep
// them and try again.
//
// No React Native imports: the native module, fetch and timers are injected so it
// is unit-tested in Node (tests/phone-sensors.test.cjs).
import {BASELINE_SECONDS, extractFeatures, makeBaseline} from './PhoneSensorFeatures';

/** Sampling rate asked of the native module: low, never above 50 Hz (no HIGH_SAMPLING_RATE_SENSORS). */
export const SENSOR_OPTIONS = Object.freeze({rateHz: 25});
export const MAX_RATE_HZ = 50;
export const BATCH_MS = 5000;
/** About five minutes of batches while offline. */
export const QUEUE_LIMIT = 60;
export const SEND_MAX_BATCHES = 12;
/** A batch carries at most this many seconds (the server's limit is 15). */
export const MAX_SAMPLES = 15;
export const REQUEST_TIMEOUT_MS = 10000;
export const NO_SENSORS = Object.freeze({accelerometer: false, gyroscope: false, proximity: false, light: false, magnetometer: false});
export const SENSORS_OFF = Object.freeze({state: 'off', reason: '', queued: 0, sent: 0, available: NO_SENSORS});

const SENSOR_NAMES = Object.keys(NO_SENSORS);

export class PhoneSensorSession {
  /**
   * @param {object} deps
   * @param {object|null} deps.native PhoneSensors module: start({rateHz}) -> availability, drain() -> seconds[], stop()
   */
  constructor({native, fetch, setTimeout: set = setTimeout, clearTimeout: clear = clearTimeout, now = Date.now, AbortController: Abort = globalThis.AbortController} = {}) {
    Object.assign(this, {native, fetch, set, clear, now, Abort});
    this.generation = 0;
    this.status = SENSORS_OFF;
    this.onChange = null;
    this.reset();
  }

  /** Forget everything of this pairing: queue, sequence and baseline (a new pairing starts over). */
  reset() {
    this.stop('reset');
    this.queue = [];
    this.seq = 0;
    this.dropped = 0;
    this.baseline = null;
    this.warmup = [];
    this.disabled = false;
    this.credentialId = null;
  }

  get running() { return this.status.state === 'running'; }

  _set(patch) {
    this.status = {...this.status, ...patch, queued: this.queue?.length ?? 0};
    this.onChange?.(this.status);
  }

  /**
   * Called by the status loop while the server says `sensors_enabled`. Starts
   * reading the sensors and sending once; later calls only remember the latest
   * server address and credential. Returns true while telemetry runs.
   */
  ensure({apiBase, credential}) {
    if (!apiBase || !credential?.session_id || this.disabled || !this.fetch) return false;
    if (this.credentialId && this.credentialId !== credential.device_credential_id) this.reset();
    this.apiBase = apiBase;
    this.credential = credential;
    this.credentialId = credential.device_credential_id;
    if (this.running) return true;
    const generation = ++this.generation;
    this.available = NO_SENSORS;
    this._set({state: 'running', reason: ''});
    Promise.resolve()
      .then(() => (this.native?.start ? this.native.start({rateHz: Math.min(SENSOR_OPTIONS.rateHz, MAX_RATE_HZ)}) : NO_SENSORS))
      .then(result => {
        if (generation !== this.generation) { this._nativeStop(); return; }
        this.available = Object.fromEntries(SENSOR_NAMES.map(name => [name, result?.[name] === true]));
        this._set({available: this.available});
      })
      .catch(() => { if (generation === this.generation) this._set({available: NO_SENSORS}); });
    this._schedule(generation);
    return true;
  }

  _schedule(generation) {
    this.timer = this.set(async () => {
      if (generation !== this.generation) return;
      await this.tick(generation);
      if (generation === this.generation) this._schedule(generation);
    }, BATCH_MS);
  }

  _nativeStop() {
    Promise.resolve().then(() => this.native?.stop?.()).catch(() => {});
  }

  /** Stop reading and sending (pause, end, revocation, consent). The queue, sequence and baseline stay for this pairing. */
  stop(reason = '') {
    const wasRunning = this.running;
    this.generation++;
    if (this.timer != null) this.clear(this.timer);
    this.timer = null;
    this.controller?.abort();
    this.controller = null;
    this.inFlight = false;
    if (wasRunning) this._nativeStop();
    if (this.status.state !== 'off' || reason === 'reset') this._set({state: 'off', reason: String(reason)});
  }

  /** The seconds the native module collected since the last call, as features (the first ones also set the baseline). */
  async _collect() {
    let seconds = [];
    try { seconds = this.native?.drain ? await this.native.drain() : []; } catch (_) { seconds = []; }
    if (!Array.isArray(seconds)) seconds = [];
    let ready = seconds;
    if (!this.baseline) {
      this.warmup.push(...seconds);
      if (this.warmup.length < BASELINE_SECONDS) return [];
      this.baseline = makeBaseline(this.warmup.slice(0, BASELINE_SECONDS));
      ready = this.warmup;
      this.warmup = [];
    }
    return ready.map(second => extractFeatures(second, this.baseline));
  }

  /** One period: collect, queue as a batch, send what is queued. */
  async tick(generation = this.generation) {
    const samples = await this._collect();
    if (generation !== this.generation) return;
    for (let i = 0; i < samples.length || i === 0; i += MAX_SAMPLES) {
      this.queue.push({seq: ++this.seq, samples: samples.slice(i, i + MAX_SAMPLES)});
    }
    if (this.queue.length > QUEUE_LIMIT) {
      const over = this.queue.length - QUEUE_LIMIT;
      this.queue.splice(0, over);
      this.dropped += over;
    }
    this._set({});
    await this.flush(generation);
  }

  async flush(generation = this.generation) {
    if (this.inFlight || !this.queue.length || generation !== this.generation) return;
    const batches = this.queue.slice(0, SEND_MAX_BATCHES);
    const dropped = this.dropped;
    const body = {sent_at: Math.round(this.now()), sensors: this.available || NO_SENSORS,
      batches: batches.map((b, i) => (i === 0 && dropped ? {...b, dropped} : b))};
    const controller = this.Abort ? new this.Abort() : null;
    this.controller = controller;
    this.inFlight = true;
    const timer = this.set(() => controller?.abort(), REQUEST_TIMEOUT_MS);
    let status = 0;
    try {
      const response = await this.fetch(`${this.apiBase}/api/v1/sessions/${encodeURIComponent(this.credential.session_id)}/phone-sensors`, {
        method: 'POST', signal: controller?.signal,
        headers: {'content-type': 'application/json', 'authorization': `Bearer ${this.credential.refresh_token}`, 'x-device-credential-id': this.credential.device_credential_id},
        body: JSON.stringify(body),
      });
      status = response.status;
    } catch (_) { status = 0; } finally {
      this.clear(timer);
      if (this.controller === controller) this.controller = null;
      this.inFlight = false;
    }
    if (generation !== this.generation && status === 0) return;
    const sent = new Set(batches.map(b => b.seq));
    const drop = () => { this.queue = this.queue.filter(b => !sent.has(b.seq)); this.dropped = Math.max(0, this.dropped - dropped); };
    if (status >= 200 && status < 300) { drop(); this._set({sent: this.status.sent + batches.length}); return; }
    if (status === 409 || status === 400 || status === 413) { drop(); this._set({}); return; }
    if (status === 404) { this.disabled = true; this.queue = []; this.stop('unsupported'); return; }
    if (status === 401 || status === 403) { this.queue = []; this.stop(status === 403 ? 'refused' : 'unauthorized'); return; }
    this._set({reason: status ? `http_${status}` : 'network'});
  }
}
