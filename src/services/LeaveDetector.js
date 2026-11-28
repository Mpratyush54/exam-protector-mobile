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
// longer, or something on top of it, counts as leaving. Only the first
// DIALOG_ALLOWANCE_MS (about 5 s) of each dialog is free (#15): past that, the
// time away counts toward the rolling budget like any other, so reopening the
// Stop sharing dialog over and over cannot keep another window in front. The
// free time has its own rolling budget too (#16): at most DIALOG_FREE_BUDGET_MS
// (10 s) of it within any DIALOG_FREE_WINDOW_MS (2 minutes). A dialog opened
// again every 5 s and covered for 4.9 s used to stay free indefinitely; past
// the free budget its time counts toward the away budget, so that loop is
// leaving after about 40 s, while an honest confirmation or two stays free. A
// dialog starts when the caller says so (dialogOpened) or when focus loss
// becomes expected, and ends when it no longer is (recheck).
//
// No React Native imports: timers and the clock are injected so it is unit-tested in Node.

export const BLUR_GRACE_MS = 15000;
/** A focus loss the app expects (its own dialog is open) counts as leaving after this long. */
export const EXPECTED_FOCUS_CAP_MS = 30000;
/** The free part of each app dialog (#15); expected focus loss beyond it uses the rolling budget. */
export const DIALOG_ALLOWANCE_MS = 5000;
/** At most this much free dialog time within any DIALOG_FREE_WINDOW_MS (#16); past it dialog time counts toward the away budget. */
export const DIALOG_FREE_BUDGET_MS = 10000;
export const DIALOG_FREE_WINDOW_MS = 120000;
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
    awayBudgetMs = AWAY_BUDGET_MS, awayWindowMs = AWAY_WINDOW_MS, dialogAllowanceMs = DIALOG_ALLOWANCE_MS,
    dialogFreeBudgetMs = DIALOG_FREE_BUDGET_MS, dialogFreeWindowMs = DIALOG_FREE_WINDOW_MS}) {
    Object.assign(this, {onLeave, active, expected, set, clear, now, graceMs, expectedCapMs, awayBudgetMs, awayWindowMs, dialogAllowanceMs,
      dialogFreeBudgetMs, dialogFreeWindowMs});
    this.timer = null;
    /** 'grace' (unexpected focus loss) or 'expected' (an app dialog has focus, capped). */
    this.kind = null;
    this.focused = true;
    /** Start of the current counted focus loss (unexpected, or a dialog past its allowance), or null. */
    this.awaySince = null;
    /** True while awaySince is a dialog's time past its allowance (it ends when the dialog does). */
    this.awayInDialog = false;
    /** Finished counted focus losses [start, end] that may still fall in the rolling window. */
    this.away = [];
    /** When the current app dialog opened (its allowance runs from here), or null. */
    this.dialogSince = null;
    /** Start of the current free dialog time (unfocused, within a dialog's allowance), or null. */
    this.freeSince = null;
    /** Finished spans of free dialog time [start, end] that may still fall in the free budget's window (#16). */
    this.free = [];
  }

  _cancel() {
    if (this.timer !== null) this.clear(this.timer);
    this.timer = null;
    this.kind = null;
  }

  /** The current counted focus loss ended (focus back, a dialog took over or closed, stopped). */
  _endAway() {
    if (this.awaySince === null) return;
    this.away.push([this.awaySince, this.now()]);
    this.awaySince = null;
    this.awayInDialog = false;
  }

  /** The current free dialog time ended (its allowance or the free budget ran out, focus back, dialog closed). */
  _endFree() {
    if (this.freeSince === null) return;
    this.free.push([this.freeSince, this.now()]);
    this.freeSince = null;
  }

  /** Free dialog time within the free budget's rolling window ending now, the current span included (#16). */
  _freeTotal(now) {
    const from = now - this.dialogFreeWindowMs;
    this.free = this.free.filter(([, end]) => end > from);
    const spans = this.freeSince === null ? this.free : [...this.free, [this.freeSince, now]];
    return spans.reduce((sum, [start, end]) => sum + Math.max(0, end - Math.max(start, from)), 0);
  }

  /** Follow the caller's dialog state: a dialog that is no longer open ends its allowance. */
  _trackDialog() {
    if (!this.expected()) this.dialogSince = null;
    else if (this.dialogSince === null) this.dialogSince = this.now();
  }

  /** Unexpected time away within the rolling window ending now, the current loss included. */
  _awayTotal(now) {
    const from = now - this.awayWindowMs;
    this.away = this.away.filter(([, end]) => end > from);
    const spans = this.awaySince === null ? this.away : [...this.away, [this.awaySince, now]];
    return spans.reduce((sum, [start, end]) => sum + Math.max(0, end - Math.max(start, from)), 0);
  }

  _schedule(kind, capLeft = this.expectedCapMs) {
    this._cancel();
    this.kind = kind;
    const now = this.now();
    let delay;
    let byBudget = false;
    if (kind === 'expected') {
      if (this.dialogSince === null) this.dialogSince = now;
      // The cap counts down across the timers of one expected focus loss.
      const cap = capLeft;
      // The dialog's own allowance (#15), within what is left of the rolling free budget (#16).
      const allowance = Math.min(this.dialogSince + this.dialogAllowanceMs - now, this.dialogFreeBudgetMs - this._freeTotal(now));
      if (allowance > 0) {
        // The dialog's free seconds: nothing counts; look again when they run out.
        this._endAway();
        if (this.freeSince === null) this.freeSince = now;
        delay = Math.min(allowance, cap);
      } else {
        this._endFree();
        // Past the allowance the dialog's time counts toward the rolling budget, still within the cap.
        if (this.awaySince === null) { this.awaySince = now; this.awayInDialog = true; }
        const budget = this.awayBudgetMs - this._awayTotal(now);
        byBudget = budget < cap;
        delay = Math.min(cap, budget);
      }
    } else {
      // A dialog's counted time ends with the dialog; this focus loss gets its own grace period.
      this._endFree();
      if (this.awayInDialog) this._endAway();
      if (this.awaySince === null) this.awaySince = now;
      // The grace period of this focus loss, or the rest of the rolling budget, whichever ends first.
      const grace = this.graceMs - (now - this.awaySince);
      const budget = this.awayBudgetMs - this._awayTotal(now);
      byBudget = budget < grace;
      delay = Math.min(grace, budget);
    }
    delay = Math.max(0, delay);
    this.timer = this.set(() => {
      this.timer = null;
      this.kind = null;
      if (this.focused || !this.active()) return;
      // The grace period ran out while one of the app's dialogs opened: give the dialog its capped time.
      if (kind === 'grace' && this.expected()) { this._trackDialog(); this._schedule('expected'); return; }
      if (kind === 'expected' && !this.expected()) { this._trackDialog(); this._schedule('grace'); return; }
      const underBudget = this._awayTotal(this.now()) < this.awayBudgetMs;
      // Old time away slid out of the window meanwhile: not leaving yet, look again when it could be.
      if (kind === 'grace' && byBudget && underBudget) { this._schedule('grace'); return; }
      // A dialog's allowance ran out, or old time slid out of the window: carry on while the cap allows.
      if (kind === 'expected' && capLeft - delay > 0 && underBudget) { this._schedule('expected', capLeft - delay); return; }
      this._endFree();
      this._endAway();
      this.onLeave(LEFT_FOCUS, 'blur');
    }, delay);
  }

  /** Window focus changed (AppState 'focus' / 'blur'). */
  focus(focused) {
    this.focused = !!focused;
    this._cancel();
    this._endFree();
    this._endAway();
    this._trackDialog();
    if (this.focused || !this.active()) return;
    this._schedule(this.expected() ? 'expected' : 'grace');
  }

  /** One of the app's dialogs opened (#15): its allowance starts now, even if a previous one just closed. */
  dialogOpened() {
    this.dialogSince = this.now();
  }

  /** An app dialog or the permission flow ended: count a focus loss that is still going on. */
  recheck() {
    this._trackDialog();
    if (this.focused || !this.active()) return;
    if (this.timer === null || (this.kind === 'expected' && !this.expected())) this._schedule(this.expected() ? 'expected' : 'grace');
  }

  /** Multi-window mode changed (native WindowState event, or checked on resume). */
  multiWindow(inMultiWindow) {
    if (!inMultiWindow || !this.active()) return;
    this._cancel();
    this._endFree();
    this._endAway();
    this.onLeave(LEFT_SPLIT_SCREEN, 'multi_window');
  }

  /** Forget a pending focus timer and the time away (stopped, unpaired). */
  reset() {
    this._cancel();
    this.focused = true;
    this.awaySince = null;
    this.awayInDialog = false;
    this.away = [];
    this.dialogSince = null;
    this.freeSince = null;
    this.free = [];
  }
}
