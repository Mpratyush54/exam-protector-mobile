// Issue #16 (round-5 mobile judge): each dialog got a free allowance of about 5 s,
// so reopening the Stop sharing dialog every 5 s and covering it for 4.9 s kept
// a floating window in front 82-94 % of the time indefinitely. The free dialog
// time now has its own rolling budget (DIALOG_FREE_BUDGET_MS per
// DIALOG_FREE_WINDOW_MS); past it, dialog time counts toward the away budget.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const babel = require('@babel/core');

const compile = file => babel.transformSync(fs.readFileSync(require.resolve(file), 'utf8'), {babelrc: false, configFile: false, plugins: ['@babel/plugin-transform-modules-commonjs']}).code;
function load(file) {
  const module_ = {exports: {}};
  vm.runInNewContext(compile(file), {module: module_, exports: module_.exports, require: () => ({}), Date, setTimeout, clearTimeout});
  return module_.exports;
}
const L = load('../src/services/LeaveDetector.js');

function detector() {
  let now = 1_700_000_000_000;
  const timers = new Map();
  let id = 0;
  const left = []; const leftAt = [];
  const state = {active: true, expected: false};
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
  const openDialog = () => { state.expected = true; d.dialogOpened(); };
  const closeDialog = () => { state.expected = false; d.recheck(); };
  // One dialog: opened, covered for `coverMs`, back to it, answered.
  const dialog = coverMs => { openDialog(); d.focus(false); advance(coverMs); d.focus(true); closeDialog(); };
  return {d, left, leftAt, state, advance, dialog, now: () => now};
}

test('the free dialog time has its own rolling budget of about 10 s per 2 minutes', () => {
  assert.ok(L.DIALOG_FREE_BUDGET_MS >= L.DIALOG_ALLOWANCE_MS && L.DIALOG_FREE_BUDGET_MS <= 15_000);
  assert.equal(L.DIALOG_FREE_WINDOW_MS, 120_000);
});

test('judge r5: reopening the dialog every 5 s with a 4.9 s cover counts as leaving within about 2 minutes', () => {
  const t = detector();
  const start = t.now();
  for (let i = 0; i < 200 && !t.left.length; i++) { t.dialog(4_900); t.advance(100); }
  assert.deepEqual(t.left.map(x => x[0]), ['blur']);
  // 10 s free (cycles 1, 2 and 0.2 s of 3), then 4.7 + 5 x 4.9 + 0.8 s = 30 s counted: 40.8 s in.
  assert.equal(t.leftAt[0] - start, 40_800);
});

test('the judge loop is caught however the cover is timed', () => {
  for (const [cover, gap] of [[4_900, 100], [4_500, 500], [4_990, 10], [3_000, 2_000], [4_000, 1_000]]) {
    const t = detector();
    const start = t.now();
    for (let i = 0; i < 400 && !t.left.length; i++) { t.dialog(cover); t.advance(gap); }
    assert.deepEqual(t.left.map(x => x[0]), ['blur'], `${cover}/${gap}`);
    assert.ok(t.leftAt[0] - start <= 125_000, `${cover}/${gap}: ${t.leftAt[0] - start}`);
  }
});

test('honest dialogs stay free: one at a time, a pair in a row, and two every 2 minutes for an hour', () => {
  const t = detector();
  t.dialog(4_900);
  assert.equal(t.d._awayTotal(t.now()), 0);
  t.advance(1_000);
  t.dialog(4_900);  // a second confirmation right after the first
  assert.equal(t.d._awayTotal(t.now()), 0, 'two dialogs in a row are free');
  for (let i = 0; i < 30; i++) { t.advance(60_000); t.dialog(4_900); }
  assert.deepEqual(t.left, []);
  assert.equal(t.d._awayTotal(t.now()), 0);
});

test('the free budget rolls: after a burst, dialogs are free again once it slid out of the window', () => {
  const t = detector();
  for (let i = 0; i < 3; i++) { t.dialog(4_900); t.advance(100); }  // 10 s free, 4.7 s counted
  assert.equal(t.d._awayTotal(t.now()), 4_700);
  t.advance(L.DIALOG_FREE_WINDOW_MS);
  t.dialog(4_900);
  assert.equal(t.d._awayTotal(t.now()), 0, 'the old counted time slid out, the new dialog was free');
  assert.deepEqual(t.left, []);
});

test('free time partly out of the window counts only for the part inside it', () => {
  const t = detector();
  const start = t.now();
  t.dialog(4_900); t.advance(100); t.dialog(4_900);  // [0, 4.9] and [5.0, 9.9] s: the free budget is nearly spent
  t.advance(start + 122_500 - t.now());               // the first span is half out of the window
  t.dialog(4_900);
  assert.equal(t.d._awayTotal(t.now()), 0, 'only 2.4 + 4.9 s of free time still in the window: this dialog is free');
});

test('a dialog closed while something else stays in front stops using the free budget', () => {
  const t = detector();
  t.state.expected = true; t.d.dialogOpened(); t.d.focus(false);
  t.advance(2_000);
  t.state.expected = false; t.d.recheck();  // the dialog is answered, the floating window stays
  t.advance(10_000);
  t.d.focus(true);
  t.dialog(4_900);  // 2 s of free time used so far: this one is free
  assert.equal(t.d._awayTotal(t.now()), 10_000);
});

test('dialog time spent while focused never uses the free budget', () => {
  const t = detector();
  for (let i = 0; i < 10; i++) {
    t.state.expected = true; t.d.dialogOpened(); t.advance(4_900); t.state.expected = false; t.d.recheck(); t.advance(100);
  }
  t.dialog(4_900);
  assert.equal(t.d._awayTotal(t.now()), 0);
});

test('reset forgets the free dialog time', () => {
  const t = detector();
  for (let i = 0; i < 2; i++) { t.dialog(4_900); t.advance(100); }
  t.d.reset();
  t.dialog(4_900);
  assert.equal(t.d._awayTotal(t.now()), 0);
});
