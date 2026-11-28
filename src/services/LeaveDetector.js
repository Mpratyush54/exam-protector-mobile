// Decides when the student has left the app while paired (issues #12, #13, #14).
//
// Background (home, another app, screen off) is handled by App directly. This
// covers the cases where the activity stays visible but is no longer the only
// thing the student uses:
//   - split screen or a pop-up window (multi-window mode): leaves at once;
//   - window focus lost (AppState 'blur'): another window is on top, such as a
//     floating app, a bubble or the notification shade. Leaves after a grace
//     period (BLUR_GRACE_MS, about 15 s), so pulling the notification shade
//     down to glance at it does not end an honest session;
//   - time away adds up (#14): a brief refocus restarts the grace period but not
//     the rolling total, so AWAY_BUDGET_MS (30 s) away within any AWAY_WINDOW_MS
//     (2 minutes) also counts as leaving. 14 s away and a blink back, repeated,
//     is another window in front almost all the time.
// The app's own dialogs (confirmations) and the permission flow also take
// focus; while one is open the caller marks focus loss as expected. Expected
// focus loss is capped too (EXPECTED_FOCUS_CAP_MS): a dialog left open for
// longer, or something on top of it, counts as leaving. It does not use the
// rolling budget.
//
// No React Native imports: timers and the clock are injected so it is unit-tested in Node.

export const BLUR_GRACE_MS = 15000;
/** A focus loss the app expects (its own dialog is open) counts as leaving after this long. */
export const EXPECTED_FOCUS_CAP_MS = 30000;
/** This much unexpected time away within any AWAY_WINDOW_MS counts as leaving, however it is split up. */
export const AWAY_BUDGET_MS = 30000;
export const AWAY_WINDOW_MS = 120000;
export const LEFT_SPLIT_SCREEN = 'Sharing stopped because the app was shown in split screen or a pop-up window. Ask your invigilator for a new pairing code to continue.';
export const LEFT_FOCUS = 'Sharing stopped because another app, window or the notification shade was in front of Phone Proctor for too long. Ask your invigilator for a new pairing code to continue.';

export class LeaveDetector {
  /**
   * @param {object} deps
   * @param {(reason: string, kind: 'multi_window'|'blur') => void} deps.onLeave
   * @param {() => boolean} deps.active  true while paired (only then does leaving count)
   * @param {() => boolean} [deps.expected]  true while focus loss is the app's own doing
   * @param {() => number} [deps.now]  clock in milliseconds
   */
  constructor({onLeave, active, expected = () => false, setTimeout: set = setTimeout, clearTimeout: clear = clearTimeout,
    now = () => Date.now(), graceMs = BLUR_GRACE_MS, expectedCapMs = EXPECTED_FOCUS_CAP_MS,
    awayBudgetMs = AWAY_BUDGET_MS, awayWindowMs = AWAY_WINDOW_MS}) {
    Object.assign(this, {onLeave, active, expected, set, clear, now, graceMs, expectedCapMs, awayBudgetMs, awayWindowMs});
    this.timer = null;
    /** 'grace' (unexpected focus loss) or 'expected' (an app dialog has focus, capped). */
    this.kind = null;
    this.focused = true;
    /** Start of the current unexpected focus loss, or null. */
    this.awaySince = null;
    /** Finished unexpected focus losses [start, end] that may still fall in the rolling window. */
    this.away = [];
  }

  _cancel() {
    if (this.timer !== null) this.clear(this.timer);
    this.timer = null;
    this.kind = null;
  }

  /** The current unexpected focus loss ended (focus back, a dialog took over, stopped). */
  _endAway() {
    if (this.awaySince === null) return;
    this.away.push([this.awaySince, this.now()]);
    this.awaySince = null;
  }

  /** Unexpected time away within the rolling window ending now, the current loss included. */
  _awayTotal(now) {
    const from = now - this.awayWindowMs;
    this.away = this.away.filter(([, end]) => end > from);
    const spans = this.awaySince === null ? this.away : [...this.away, [this.awaySince, now]];
    return spans.reduce((sum, [start, end]) => sum + Math.max(0, end - Math.max(start, from)), 0);
  }

  _schedule(kind) {
    this._cancel();
    this.kind = kind;
    let delay = this.expectedCapMs;
    let byBudget = false;
    if (kind === 'expected') {
      this._endAway();
    } else {
      const now = this.now();
      if (this.awaySince === null) this.awaySince = now;
      // The grace period of this focus loss, or the rest of the rolling budget, whichever ends first.
      const grace = this.graceMs - (now - this.awaySince);
      const budget = this.awayBudgetMs - this._awayTotal(now);
      byBudget = budget < grace;
      delay = Math.max(0, Math.min(grace, budget));
    }
    this.timer = this.set(() => {
      this.timer = null;
      this.kind = null;
      if (this.focused || !this.active()) return;
      // The grace period ran out while one of the app's dialogs opened: give the dialog its capped time.
      if (kind === 'grace' && this.expected()) { this._schedule('expected'); return; }
      // Old time away slid out of the window meanwhile: not leaving yet, look again when it could be.
      if (byBudget && this._awayTotal(this.now()) < this.awayBudgetMs) { this._schedule('grace'); return; }
      this._endAway();
      this.onLeave(LEFT_FOCUS, 'blur');
    }, delay);
  }

  /** Window focus changed (AppState 'focus' / 'blur'). */
  focus(focused) {
    this.focused = !!focused;
    this._cancel();
    this._endAway();
    if (this.focused || !this.active()) return;
    this._schedule(this.expected() ? 'expected' : 'grace');
  }

  /** An app dialog or the permission flow ended: count a focus loss that is still going on. */
  recheck() {
    if (this.focused || !this.active()) return;
    if (this.timer === null || (this.kind === 'expected' && !this.expected())) this._schedule(this.expected() ? 'expected' : 'grace');
  }

  /** Multi-window mode changed (native WindowState event, or checked on resume). */
  multiWindow(inMultiWindow) {
    if (!inMultiWindow || !this.active()) return;
    this._cancel();
    this._endAway();
    this.onLeave(LEFT_SPLIT_SCREEN, 'multi_window');
  }

  /** Forget a pending focus timer and the time away (stopped, unpaired). */
  reset() {
    this._cancel();
    this.focused = true;
    this.awaySince = null;
    this.away = [];
  }
}
