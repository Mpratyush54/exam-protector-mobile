// Spoken and timed guidance for the phone's video checks (room scan, desk
// sweep, ear check). During these checks the student cannot always read the
// screen (for the ear check it faces away from them), so each step is spoken
// (Android TextToSpeech through the CheckVoice native module) with a distinct
// beep and vibration, and the same words are shown on screen.
//
// Cue kinds (CheckVoice.play): 'start' (one short beep + buzz), 'next' (two
// beeps), 'warn' (low tone + long buzz: slow down), 'done' (rising tone + long buzz).
//
// No React Native imports: unit-tested in Node.

/** Time to get into position before the movement starts (the window is already open, so the server and worker see the track). */
export const LEAD_IN_MS = 3000;

/** Room scan: turning faster than this breaks the server's frame-to-frame pan estimate (about 60° between 4 fps samples). */
export const FAST_TURN_DPS = 50;
/** Rate is measured over this much time, so one jerk does not count. */
export const RATE_WINDOW_MS = 1000;
/** At most one "slow down" every this long. */
export const FAST_WARN_EVERY_MS = 4000;
/** Room scan with the gyroscope: Done once the turn estimate reaches this (and ROOM_MIN_MS passed)... */
export const ROOM_TARGET_DEG = 340;
export const ROOM_MIN_MS = 12000;
/** ...or after this long whatever the estimate says (the estimate is guidance only, a gyroscope can drift). */
export const ROOM_MAX_WAIT_MS = 45000;
/** Room scan without a gyroscope: Done after this long (the server's own guidance: about 20 to 30 s). */
export const ROOM_NO_GYRO_MS = 20000;

/**
 * Fixed scripts: {at (ms from Start), say (spoken), text (on screen), cue?, end?}.
 * ear_check ends on its own (end: true), so the student never taps Done while turning their head.
 */
export const SCRIPTS = Object.freeze({
  ear_check: Object.freeze([
    {at: 0, cue: 'start', text: 'Get ready: hold the phone at your side, back camera toward your face', say: 'Get ready. Hold the phone at your side, with the back camera pointing at your face.'},
    {at: 5500, cue: 'next', text: 'Turn your head to the left', say: 'Turn your head to the left.'},
    {at: 7500, text: 'Hold…', say: 'Hold.'},
    {at: 10500, cue: 'next', text: 'Now turn your head to the right', say: 'Now turn your head to the right.'},
    {at: 12500, text: 'Hold…', say: 'Hold.'},
    {at: 15500, cue: 'done', text: 'Done', say: 'Done. You can look at the screen now.', end: true},
  ]),
  desk_sweep: Object.freeze([
    {at: 0, cue: 'start', text: 'Get ready to show your desk', say: 'Get ready to show your desk.'},
    {at: LEAD_IN_MS, cue: 'next', text: 'Move the phone slowly over your whole desk', say: 'Move the phone slowly over your whole desk.'},
    {at: 8500, cue: 'next', text: 'Now show the floor around your desk', say: 'Now show the floor around your desk.'},
    {at: 14000, cue: 'done', text: 'Done: tap Done to send', say: 'Done. Tap Done to send.'},
  ]),
  room_scan: Object.freeze([
    {at: 0, cue: 'start', text: 'Get ready: hold the phone upright, back camera facing out', say: 'Get ready. Hold the phone upright, with the back camera facing out.'},
    {at: LEAD_IN_MS, cue: 'next', text: 'Turn slowly in a full circle', say: 'Now turn slowly in a full circle.'},
  ]),
});

/** How long the check runs before Done is offered (ear_check: until its script ends on its own). */
export function minDurationMs(name) {
  if (name === 'ear_check') return SCRIPTS.ear_check[SCRIPTS.ear_check.length - 1].at;
  if (name === 'desk_sweep') return 10000;
  if (name === 'room_scan') return ROOM_NO_GYRO_MS;
  return 0;
}

/**
 * Plays a check's guidance as time passes: call update() about twice a second
 * with the elapsed time (and, for the room scan, the gyroscope reading); it
 * returns the cues that fell due since the last call (each exactly once).
 * state(): {text (latest on-screen line), fast, canFinish, ended}.
 */
export class CheckCoach {
  constructor(name) {
    this.name = name;
    this.script = SCRIPTS[name] || [];
    this.next = 0;
    this.text = '';
    this.ended = false;
    this.elapsedMs = 0;
    // Room scan (gyroscope)
    this.gyro = null; // null: unknown yet, false: no gyroscope, true: readings arrive
    this.coverage = 0;
    this.samples = [];
    this.fast = false;
    this.lastWarnAt = -Infinity;
    this.fastWarnings = 0;
    this.maxDps = 0;
    this.saidMilestones = new Set();
    this.finishSaid = false;
  }

  /**
   * @param {number} elapsedMs since Start
   * @param {{available?: boolean, coverage?: number, yaw?: number}|null} motion room-scan gyroscope reading
   * @returns {Array<{say?: string, text?: string, cue?: string}>} cues to play now
   */
  update(elapsedMs, motion = null) {
    this.elapsedMs = elapsedMs;
    const out = [];
    while (this.next < this.script.length && this.script[this.next].at <= elapsedMs) {
      const cue = this.script[this.next++];
      this.text = cue.text;
      if (cue.end) this.ended = true;
      out.push(cue);
    }
    if (this.name === 'room_scan') this._room(elapsedMs, motion, out);
    return out;
  }

  _say(out, cue) {
    this.text = cue.text;
    out.push(cue);
  }

  _room(elapsedMs, motion, out) {
    if (motion && motion.available === false) this.gyro = false;
    else if (motion && Number.isFinite(Number(motion.coverage))) {
      this.gyro = true;
      this.coverage = Math.max(this.coverage, Number(motion.coverage));
      if (Number.isFinite(Number(motion.yaw))) this._rate(elapsedMs, Number(motion.yaw), out);
    }
    if (elapsedMs < LEAD_IN_MS) return;
    if (this.gyro) {
      for (const [deg, words] of [[90, 'Keep going, slowly.'], [180, 'Halfway. Keep going.'], [270, 'Almost there. Keep going.']]) {
        if (this.coverage >= deg && !this.saidMilestones.has(deg) && !this.fast) {
          this.saidMilestones.add(deg);
          this._say(out, {cue: 'next', text: words.replace(/\.$/, ''), say: words});
        }
      }
    } else {
      // No gyroscope readings: time-based reminders.
      for (const [at, words] of [[10000, 'Keep going, slowly.'], [16000, 'Keep turning until you are back where you started.']]) {
        if (elapsedMs >= at && !this.saidMilestones.has(at)) {
          this.saidMilestones.add(at);
          this._say(out, {cue: 'next', text: words.replace(/\.$/, ''), say: words});
        }
      }
    }
    if (!this.finishSaid && this.canFinish()) {
      this.finishSaid = true;
      const full = this.gyro && this.coverage >= ROOM_TARGET_DEG;
      this._say(out, full ? {cue: 'done', text: 'Full circle: tap Done to send', say: 'Full circle. Done. Tap Done to send.'}
        : {cue: 'done', text: 'When you are back where you started, tap Done', say: 'When you are back where you started, tap Done.'});
    }
  }

  _rate(elapsedMs, yaw, out) {
    this.samples.push({t: elapsedMs, yaw});
    while (this.samples.length > 2 && elapsedMs - this.samples[1].t >= RATE_WINDOW_MS) this.samples.shift();
    const first = this.samples[0];
    const span = elapsedMs - first.t;
    if (span < RATE_WINDOW_MS * 0.75) return;
    const dps = Math.abs(yaw - first.yaw) / (span / 1000);
    if (elapsedMs >= LEAD_IN_MS) this.maxDps = Math.max(this.maxDps, dps);
    this.fast = elapsedMs >= LEAD_IN_MS && dps > FAST_TURN_DPS;
    if (this.fast && elapsedMs - this.lastWarnAt >= FAST_WARN_EVERY_MS) {
      this.lastWarnAt = elapsedMs;
      this.fastWarnings++;
      this._say(out, {cue: 'warn', text: 'Too fast: turn more slowly', say: 'Slow down. Turn more slowly.'});
    }
  }

  /** Done may be tapped (room scan: by the turn estimate when there is one; others: by time). */
  canFinish() {
    const t = this.elapsedMs;
    if (this.name === 'room_scan') {
      if (this.gyro) return (this.coverage >= ROOM_TARGET_DEG && t >= ROOM_MIN_MS) || t >= ROOM_MAX_WAIT_MS;
      return t >= ROOM_NO_GYRO_MS;
    }
    if (this.name === 'ear_check') return this.ended;
    return t >= minDurationMs(this.name);
  }

  /** Remaining seconds before Done is offered by time alone (for the button label). */
  remainingSeconds() {
    const target = this.name === 'room_scan' && this.gyro ? ROOM_MAX_WAIT_MS : minDurationMs(this.name);
    return Math.max(0, Math.ceil((target - this.elapsedMs) / 1000));
  }

  state() {
    return {text: this.text, fast: this.fast, canFinish: this.canFinish(), ended: this.ended, coverage: this.gyro ? this.coverage : null};
  }

  /**
   * Compact evidence for `complete.notes` (contract: notes, at most 500 chars).
   * Room scan: the phone gyroscope's turn estimate, which the server's optical
   * flow can be compared with. Guidance hints only; the server decides.
   */
  notes({voice = false} = {}) {
    const n = {duration_ms: Math.round(this.elapsedMs)};
    if (this.name === 'room_scan') {
      if (this.gyro) Object.assign(n, {gyro_deg: Math.round(this.coverage), max_dps: Math.round(this.maxDps), fast_warnings: this.fastWarnings});
      else n.gyro = 'unavailable';
    }
    n.voice = !!voice;
    return JSON.stringify(n);
  }
}
