// Decides when the student has left the app while paired (issues #12, #13).
//
// Background (home, another app, screen off) is handled by App directly. This
// covers the cases where the activity stays visible but is no longer the only
// thing the student uses:
//   - split screen or a pop-up window (multi-window mode): leaves at once;
//   - window focus lost (AppState 'blur'): another window is on top, such as a
//     floating app, a bubble or the notification shade. Leaves after a grace
//     period (BLUR_GRACE_MS, about 15 s), so pulling the notification shade
//     down to glance at it does not end an honest session.
// The app's own dialogs (confirmations) and the permission flow also take
// focus; while one is open the caller marks focus loss as expected. Expected
// focus loss is capped too (EXPECTED_FOCUS_CAP_MS): a dialog left open for
// longer, or something on top of it, counts as leaving.
//
// No React Native imports: timers are injected so it is unit-tested in Node.

export const BLUR_GRACE_MS = 15000;
/** A focus loss the app expects (its own dialog is open) counts as leaving after this long. */
export const EXPECTED_FOCUS_CAP_MS = 30000;
export const LEFT_SPLIT_SCREEN = 'Sharing stopped because the app was shown in split screen or a pop-up window. Ask your invigilator for a new pairing code to continue.';
export const LEFT_FOCUS = 'Sharing stopped because another app, window or the notification shade was in front of Phone Proctor for too long. Ask your invigilator for a new pairing code to continue.';

export class LeaveDetector {
  /**
   * @param {object} deps
   * @param {(reason: string, kind: 'multi_window'|'blur') => void} deps.onLeave
   * @param {() => boolean} deps.active  true while paired (only then does leaving count)
   * @param {() => boolean} [deps.expected]  true while focus loss is the app's own doing
   */
  constructor({onLeave, active, expected = () => false, setTimeout: set = setTimeout, clearTimeout: clear = clearTimeout,
    graceMs = BLUR_GRACE_MS, expectedCapMs = EXPECTED_FOCUS_CAP_MS}) {
    Object.assign(this, {onLeave, active, expected, set, clear, graceMs, expectedCapMs});
    this.timer = null;
    /** 'grace' (unexpected focus loss) or 'expected' (an app dialog has focus, capped). */
    this.kind = null;
    this.focused = true;
  }

  _cancel() {
    if (this.timer !== null) this.clear(this.timer);
    this.timer = null;
    this.kind = null;
  }

  _schedule(kind) {
    this._cancel();
    this.kind = kind;
    this.timer = this.set(() => {
      this.timer = null;
      this.kind = null;
      if (this.focused || !this.active()) return;
      // The grace period ran out while one of the app's dialogs opened: give the dialog its capped time.
      if (kind === 'grace' && this.expected()) { this._schedule('expected'); return; }
      this.onLeave(LEFT_FOCUS, 'blur');
    }, kind === 'expected' ? this.expectedCapMs : this.graceMs);
  }

  /** Window focus changed (AppState 'focus' / 'blur'). */
  focus(focused) {
    this.focused = !!focused;
    this._cancel();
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
    this.onLeave(LEFT_SPLIT_SCREEN, 'multi_window');
  }

  /** Forget a pending focus timer (stopped, unpaired). */
  reset() {
    this._cancel();
    this.focused = true;
  }
}
