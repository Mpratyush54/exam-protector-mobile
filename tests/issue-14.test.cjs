// Issue #14 (round-3 mobile judge): the 15 s focus grace restarted after any
// brief refocus, so 14 s away / 0.2 s back, repeated, never counted as leaving.
// LeaveDetector now also keeps a rolling total of time away.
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
  return {d, left, leftAt, state, advance, now: () => now, pending: () => timers.size};
}

test('the rolling budget: 30 s away in any 2 minutes', () => {
  assert.equal(L.BLUR_GRACE_MS, 15000, 'the 15 s grace is kept');
  assert.equal(L.AWAY_BUDGET_MS, 30000);
  assert.equal(L.AWAY_WINDOW_MS, 120000);
});

test('judge repro: 14 s away, a blink of focus, 14 s away ... counts as leaving', () => {
  const t = detector();
  const start = t.now();
  for (let i = 0; i < 60 && t.left.length === 0; i++) { t.d.focus(false); t.advance(14000); t.d.focus(true); t.advance(200); }
  assert.equal(t.left.length, 1, 'another window in front 98% of the time is leaving');
  assert.deepEqual(t.left[0], ['blur', L.LEFT_FOCUS]);
  // Two 14 s absences (28 s) then 2 s into the third: 30 s away within 28.4 s + 2 s.
  assert.equal(t.leftAt[0] - start, 14000 + 200 + 14000 + 200 + 2000);
});

test('brief refocuses do not reset the total; it is reached exactly at the budget', () => {
  const t = detector();
  for (let i = 0; i < 5; i++) { t.d.focus(false); t.advance(5000); t.d.focus(true); t.advance(1000); } // 25 s away
  assert.deepEqual(t.left, []);
  t.d.focus(false);
  t.advance(4999);
  assert.deepEqual(t.left, []);
  t.advance(1);
  assert.equal(t.left.length, 1);
});

test('time away older than 2 minutes no longer counts; short honest glances never add up', () => {
  const t = detector();
  t.d.focus(false); t.advance(14000); t.d.focus(true); // 14 s
  t.advance(120000); // the window has moved on
  t.d.focus(false); t.advance(14000); t.d.focus(true);
  t.advance(1000);
  t.d.focus(false); t.advance(14999); t.d.focus(true); // 29 s in the window: under the budget
  assert.deepEqual(t.left, []);
  // A 3 s notification look every 30 s, for an hour: 12 s in any 2 minutes.
  const h = detector();
  for (let i = 0; i < 120; i++) { h.d.focus(false); h.advance(3000); h.d.focus(true); h.advance(27000); }
  assert.deepEqual(h.left, []);
});

test('a long absence still ends at the 15 s grace, and old time away is not double counted', () => {
  const t = detector();
  t.d.focus(false); t.advance(10000); t.d.focus(true); t.advance(1000); // 10 s
  t.d.focus(false);
  t.advance(14999);
  assert.deepEqual(t.left, [], '25 s in the window, 15 s of grace not over');
  t.advance(1);
  assert.equal(t.left.length, 1);
});

test('time away sliding out of the window while away is credited back', () => {
  const t = detector();
  const start = t.now();
  t.d.focus(false); t.advance(14000); t.d.focus(true); t.advance(1000); // 0-14 s
  t.d.focus(false); t.advance(6000); t.d.focus(true); // 15-21 s: 20 s away in all
  t.advance(94000);
  t.d.focus(false); // at 115 s: 10 s of budget left by then
  t.advance(10000);
  assert.deepEqual(t.left, [], 'at 125 s the first 5 s are out of the window: 25 s');
  t.advance(4999);
  assert.deepEqual(t.left, []);
  t.advance(1);
  assert.equal(t.leftAt[0] - start, 130000, 'the 15 s grace ends it');
});

test("the app's own dialogs (expected focus loss) use the budget only past their allowance (#15)", () => {
  const t = detector();
  // Two dialogs, each answered within its 5 s allowance and within the free budget (#16): none of it counts.
  for (let i = 0; i < 2; i++) { t.state.expected = true; t.d.focus(false); t.advance(4900); t.d.focus(true); t.state.expected = false; t.d.recheck(); t.advance(500); }
  assert.deepEqual(t.left, [], '9.8 s of dialogs, each inside its allowance');
  t.d.focus(false); t.advance(14000); t.d.focus(true); t.advance(200);
  t.d.focus(false); t.advance(14000);
  assert.deepEqual(t.left, [], 'only the 28 s outside dialogs count');
});

test('reset (stopped, unpaired) forgets the time away; unpaired time away never counts', () => {
  const t = detector();
  t.d.focus(false); t.advance(14000); t.d.focus(true);
  t.d.reset();
  t.d.focus(false); t.advance(14000); t.d.focus(true);
  t.d.focus(false); t.advance(14000);
  assert.deepEqual(t.left, [], '28 s since the reset');
  const u = detector({active: false});
  u.d.focus(false); u.advance(60000); u.d.focus(true);
  u.state.active = true;
  u.d.focus(false); u.advance(14000);
  assert.deepEqual(u.left, []);
  assert.equal(u.pending(), 1);
});

test('Help explains that short looks add up', () => {
  assert.match(read('src/screens/HelpScreen.js'), /about 30 seconds away in any 2 minutes also stops sharing/);
});
