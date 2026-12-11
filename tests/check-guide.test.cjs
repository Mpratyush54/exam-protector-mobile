const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const babel = require('@babel/core');

const SOURCE = babel.transformSync(fs.readFileSync(require.resolve('../src/services/CheckGuide.js'), 'utf8'), {babelrc: false, configFile: false, plugins: ['@babel/plugin-transform-modules-commonjs']}).code;
const module_ = {exports: {}};
vm.runInNewContext(SOURCE, {module: module_, exports: module_.exports, require: () => ({}), JSON, Math, Number, Set, Object});
const G = module_.exports;

/** Runs a coach from 0 to `untilMs` every `stepMs`, with motion(t) for the room scan; returns every cue played. */
function run(coach, untilMs, motion = () => null, stepMs = 250) {
  const cues = [];
  for (let t = 0; t <= untilMs; t += stepMs) for (const c of coach.update(t, motion(t))) cues.push({t, ...c});
  return cues;
}

test('ear check: spoken left/hold/right/hold/done, timed, and it ends on its own', () => {
  const coach = new G.CheckCoach('ear_check');
  const cues = run(coach, 20000);
  assert.deepEqual(cues.map(c => c.say), [
    'Get ready. Hold the phone at your side, with the back camera pointing at your face.',
    'Turn your head to the left.', 'Hold.', 'Now turn your head to the right.', 'Hold.', 'Done. You can look at the screen now.',
  ]);
  assert.deepEqual(cues.map(c => c.cue || ''), ['start', 'next', '', 'next', '', 'done']);
  assert.ok(cues[1].t >= 5000, 'time to turn the phone around first');
  assert.ok(cues[3].t - cues[1].t >= 4000, 'each side is held for a few seconds');
  assert.equal(coach.state().ended, true);
  assert.equal(coach.canFinish(), true);
  const early = new G.CheckCoach('ear_check');
  run(early, 12000);
  assert.equal(early.canFinish(), false, 'no Done tap needed (or offered) while turning');
  assert.ok(cues.every(c => c.text), 'every spoken cue is also shown');
});

test('desk sweep: desk, then floor, then done; Done after 10 s', () => {
  const coach = new G.CheckCoach('desk_sweep');
  const cues = run(coach, 15000);
  assert.deepEqual(cues.map(c => c.text), ['Get ready to show your desk', 'Move the phone slowly over your whole desk', 'Now show the floor around your desk', 'Done: tap Done to send']);
  const c2 = new G.CheckCoach('desk_sweep');
  run(c2, 9750);
  assert.equal(c2.canFinish(), false);
  c2.update(10000);
  assert.equal(c2.canFinish(), true);
});

test('room scan with a gyroscope: milestones, Done at 340° (not before 12 s), gyro evidence in notes', () => {
  const coach = new G.CheckCoach('room_scan');
  // 20°/s after the lead-in: slow, steady.
  const deg = t => Math.max(0, (t - G.LEAD_IN_MS) / 1000 * 20);
  const cues = run(coach, 21000, t => ({available: true, coverage: Math.min(360, deg(t)), yaw: deg(t)}));
  const said = cues.map(c => c.say);
  assert.ok(said.includes('Now turn slowly in a full circle.'));
  assert.ok(said.includes('Keep going, slowly.'));
  assert.ok(said.includes('Halfway. Keep going.'));
  assert.ok(said.includes('Almost there. Keep going.'));
  assert.ok(!said.some(s => /Slow down/.test(s)), 'no speed warning at 20°/s');
  assert.equal(coach.canFinish(), true);
  assert.equal(cues[cues.length - 1].cue, 'done');
  const notes = JSON.parse(coach.notes({voice: true}));
  assert.equal(notes.gyro_deg, 360);
  assert.equal(notes.duration_ms, 21000);
  assert.equal(notes.fast_warnings, 0);
  assert.ok(notes.max_dps >= 19 && notes.max_dps <= 21, String(notes.max_dps));
  assert.equal(notes.voice, true);
  assert.ok(coach.notes().length < 500, 'fits the contract notes limit');
});

test('room scan: a fast turn is warned (at most every 4 s), 340° too early is not Done yet', () => {
  const coach = new G.CheckCoach('room_scan');
  const deg = t => Math.max(0, (t - G.LEAD_IN_MS) / 1000 * 90); // 90°/s
  const cues = run(coach, 8000, t => ({available: true, coverage: Math.min(360, deg(t)), yaw: deg(t)}));
  const warnings = cues.filter(c => c.cue === 'warn');
  assert.ok(warnings.length >= 1 && warnings.length <= 2, String(warnings.length));
  assert.equal(warnings[0].say, 'Slow down. Turn more slowly.');
  assert.equal(coach.state().fast, true);
  assert.equal(coach.state().coverage, 360);
  assert.equal(coach.canFinish(), false, 'not before ROOM_MIN_MS');
  coach.update(G.ROOM_MIN_MS, {available: true, coverage: 360, yaw: 360});
  assert.equal(coach.canFinish(), true);
  assert.ok(JSON.parse(coach.notes()).fast_warnings >= 1);
});

test('room scan: the turn estimate stuck low still offers Done after 45 s', () => {
  const coach = new G.CheckCoach('room_scan');
  run(coach, 44000, () => ({available: true, coverage: 120, yaw: 120}), 1000);
  assert.equal(coach.canFinish(), false);
  coach.update(G.ROOM_MAX_WAIT_MS, {available: true, coverage: 120, yaw: 120});
  assert.equal(coach.canFinish(), true);
});

test('room scan without a gyroscope: time reminders, Done after 20 s, notes say so', () => {
  const coach = new G.CheckCoach('room_scan');
  const cues = run(coach, 20000, () => ({available: false}));
  assert.ok(cues.some(c => c.say === 'Keep going, slowly.'));
  assert.equal(coach.canFinish(), true);
  assert.equal(cues[cues.length - 1].say, 'When you are back where you started, tap Done.');
  assert.deepEqual(JSON.parse(coach.notes()), {duration_ms: 20000, gyro: 'unavailable', voice: false});
});
