// Android hardware Back (#17). Android's default Back moves the app to the
// background (or finishes the activity on older versions), which stops sharing
// and unpairs the phone (LEFT_APP), so the student would need a new code.
// While paired, Back therefore never leaves the app: it goes to the main tab
// first and, from there, asks before stopping. The pre-exam check and the QR
// scanner register their own handlers later, so theirs run first.
//
// No React Native imports, so the rule is unit-tested in Node.

/** Paired: the main tab for each state (sharing shows Status; waiting for consent shows Pair). */
const HOME = Object.freeze({connected: 'status', consent: 'pair'});
/** Pairing in flight: leaving now would end it, so Back does nothing. */
const BUSY = ['connecting', 'permissions'];

/**
 * @returns {{handled: boolean, tab?: string, confirm?: 'stop'|'unpair'}}
 *   handled false: Android's default Back. tab: switch to it. confirm: ask before stopping.
 */
export function backPressAction({state, tab}) {
  const home = HOME[state];
  if (home) return tab === home ? {handled: true, confirm: state === 'connected' ? 'stop' : 'unpair'} : {handled: true, tab: home};
  if (BUSY.includes(state)) return {handled: true};
  return {handled: false};
}
