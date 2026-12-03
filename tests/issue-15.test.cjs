// Issue #15 (round-4 mobile judge): focus loss while one of the app's own dialogs
// was open never used the rolling away budget, so opening "Stop sharing" and
// covering it for 29 s, again and again, never counted as leaving. Each dialog
// now gets a short allowance (DIALOG_ALLOWANCE_MS, 5 s); past it, the time away
// counts toward the budget like any other.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const babel = require('@babel/core');

const compile = file => babel.transformSync(fs.readFileSync(require.resolve(file), 'utf8'), {babelrc: false, configFile: false, plugins: ['@babel/plugin-transform-modules-commonjs']}).code;
function load(file) {
  const module_ = {exports: {}};
  vm.runInNewContext(compile(file), {module: module_, exports: module_.exports, require: () => ({}), Date, setTimeout, clearTimeout});
  return module_.exports;
}
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const L = load('../src/services/LeaveDetector.js');

function detector({active = true, expected = false} = {}) {
  let now = 1_700_000_000_000;
  const timers = new Map();
  let id = 0;
  const left = []; const leftAt = [];
  const state = {active, expected};
  const d = new L.LeaveDetector({onLeave: (reason, kind) => { left.push([kind, reason]); leftAt.push(now); }, active: () => state.active, expected: () => state.expected,
    setTimeout: (fn, ms) => { timers.set(++id, [now + ms, fn]); return id; }, clearTimeout: i => timers.delete(i), now: () => now});
  const advance = ms => {
    const end = now + ms;
    for (;;) {
      const due = [...timers].filter(([, [t]]) => t <= end).sort((a, b) => a[1][0] - b[1][0])[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1][0];
      due[1][1]();
    }
    now = end;
  };
  // What App.confirm() does: mark the dialog open and tell the detector; closing rechecks.
  const openDialog = () => { state.expected = true; d.dialogOpened(); };
  const closeDialog = () => { state.expected = false; d.recheck(); };
  return {d, left, leftAt, state, advance, openDialog, closeDialog, now: () => now, pending: () => timers.size};
}

test('about 5 s of each dialog is free', () => {
  assert.ok(L.DIALOG_ALLOWANCE_MS >= 3000 && L.DIALOG_ALLOWANCE_MS <= 8000);
  assert.ok(L.DIALOG_ALLOWANCE_MS < L.AWAY_BUDGET_MS && L.DIALOG_ALLOWANCE_MS < L.EXPECTED_FOCUS_CAP_MS);
});

test('judge r4: reopening the Stop sharing dialog and covering it for 29 s, repeated, counts as leaving', () => {
  const t = detector();
  const start = t.now();
  for (let i = 0; i < 20 && !t.left.length; i++) {
    t.openDialog();
    t.d.focus(false);   // the dialog takes focus; a floating app or the shade then sits over it
    t.advance(29_000);
    t.d.focus(true);    // back to the dialog for a moment
    t.closeDialog();    // "Keep sharing"
    t.advance(500);
  }
  assert.deepEqual(t.left.map(x => x[0]), ['blur']);
  // 24 s past the first allowance, then 6 s past the second: 29.5 + 5 + 6 = 40.5 s in.
  assert.equal(t.leftAt[0] - start, 29_500 + L.DIALOG_ALLOWANCE_MS + 6_000);
});

test('one long dialog uses the budget past its allowance, and the rest of the budget is shared with other time away', () => {
  const t = detector();
  t.openDialog(); t.d.focus(false); t.advance(25_000); t.d.focus(true); t.closeDialog();
  assert.deepEqual(t.left, [], 'a single dialog under the cap is not leaving');
  t.advance(1_000);
  t.d.focus(false);  // something else in front, unexpected
  t.advance(9_999);
  assert.deepEqual(t.left, [], '20 s + 9.999 s counted');
  t.advance(1);
  assert.deepEqual(t.left.map(x => x[0]), ['blur'], 'the budget ends it before the 15 s grace');
});

test('a dialog answered within its allowance does not count, but not over and over (#16)', () => {
  const t = detector();
  t.openDialog(); t.d.focus(false); t.advance(4_900); t.d.focus(true); t.closeDialog();
  assert.equal(t.d._awayTotal(t.now()), 0);
  for (let i = 0; i < 30 && !t.left.length; i++) { t.advance(200); t.openDialog(); t.d.focus(false); t.advance(4_900); t.d.focus(true); t.closeDialog(); }
  assert.deepEqual(t.left.map(x => x[0]), ['blur'], 'past the free dialog budget, dialog time counts');
});

test('blinking back to the dialog does not renew its allowance; a new dialog does', () => {
  const t = detector();
  t.openDialog();
  for (let i = 0; i < 12 && !t.left.length; i++) { t.d.focus(false); t.advance(4_000); t.d.focus(true); t.advance(100); }
  assert.deepEqual(t.left.map(x => x[0]), ['blur'], 'one dialog covered 4 s at a time: past its allowance it all counts');

  const u = detector();
  u.openDialog(); u.d.focus(false); u.advance(4_000); u.d.focus(true);
  u.closeDialog(); u.openDialog(); // the next dialog right away (dialogOpened starts a new allowance)
  u.d.focus(false); u.advance(4_000); u.d.focus(true);
  assert.deepEqual(u.left, []);
  assert.equal(u.d._awayTotal(u.now()), 0, 'nothing counted');
});

test("a dialog opened while focus is already lost gets its allowance from when it opened, not later", () => {
  const t = detector();
  const start = t.now();
  t.d.focus(false);   // something else in front
  t.advance(2_000);
  t.openDialog();     // App.confirm() while unfocused: the allowance starts now
  t.advance(60_000);
  // 15 s grace (all counted), then the dialog's allowance is already over: 15 s more of budget.
  assert.equal(t.leftAt[0] - start, 30_000);
});

test('the 30 s cap still ends a dialog left open, and unpaired time never counts', () => {
  const t = detector();
  t.openDialog(); t.d.focus(false);
  t.advance(L.EXPECTED_FOCUS_CAP_MS - 1);
  assert.deepEqual(t.left, []);
  t.advance(1);
  assert.deepEqual(t.left.map(x => x[0]), ['blur']);

  const u = detector();
  u.openDialog(); u.d.focus(false); u.state.active = false;
  u.advance(60_000);
  assert.deepEqual(u.left, []);
});

test('App marks each of its dialogs for the detector', () => {
  const app = read('App.js');
  const confirm = app.slice(app.indexOf('function confirm(title, message, buttons)'), app.indexOf('Alert.alert(title, message'));
  assert.match(confirm, /dialogOpen\.current = true;\s*leaveRef\.current\.dialogOpened\(\);/);
});
