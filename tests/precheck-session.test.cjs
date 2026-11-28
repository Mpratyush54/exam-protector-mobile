const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const babel = require('@babel/core');

const SOURCE = babel.transformSync(fs.readFileSync(require.resolve('../src/services/PrecheckSession.js'), 'utf8'), {babelrc: false, configFile: false, plugins: ['@babel/plugin-transform-modules-commonjs']}).code;
const module_ = {exports: {}};
vm.runInNewContext(SOURCE, {module: module_, exports: module_.exports, require: () => ({}), URL, AbortController, Promise, Date, setTimeout, clearTimeout, globalThis: {AbortController}});
const P = module_.exports;
// Values from the vm context have other Array/Object prototypes: compare as plain data.
const same = (actual, expected, message) => assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected, message);

const SESSION = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
const credential = {session_id: SESSION, device_credential_id: 'device', refresh_token: 'private'};
const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)); };
const reply = (status, body = {}) => ({status, ok: status >= 200 && status < 300, json: async () => body});
const step = (name, state = 'pending', attempt = 1, extra = {}) => ({step: name, required: true, state, attempt, performed_on: 'phone', instructions: '', ...extra});
const list = (steps, ready = false) => reply(200, {steps, ready});
const LAPTOP = {step: 'id_face', required: true, state: 'pending', attempt: 1, performed_on: 'laptop', instructions: ''};

function setup(handler) {
  const timers = new Map();
  let next = 0;
  const calls = [];
  const clock = {t: 1_700_000_000_000};
  const fetch = async (url, init = {}) => { calls.push({url, init}); return handler(url, init, calls.length); };
  const session = new P.PrecheckSession({fetch, now: () => clock.t, AbortController,
    setTimeout: (fn, ms) => { timers.set(++next, {fn, ms}); return next; }, clearTimeout: id => { timers.delete(id); }});
  const changes = [];
  session.onChange = s => changes.push(s);
  const tick = async () => {
    const [id, t] = [...timers.entries()].sort((a, b) => a[1].ms - b[1].ms).find(([, v]) => v.ms !== P.REQUEST_TIMEOUT_MS) || [];
    if (!id) return false;
    timers.delete(id);
    await t.fn();
    await flush();
    return true;
  };
  const pending = () => [...timers.values()].filter(v => v.ms !== P.REQUEST_TIMEOUT_MS).map(v => v.ms);
  return {session, calls, tick, pending, changes, clock};
}

test('polls with the phone credential, keeps only phone steps and schedules the next poll in 3 s', async () => {
  const t = setup(() => list([step('pair_phone', 'passed'), LAPTOP, step('room_scan')]));
  t.session.watch({apiBase: 'https://exams.example', credential});
  await t.tick();
  assert.equal(t.calls[0].url, `https://exams.example/api/v1/sessions/${SESSION}/checks`);
  assert.equal(t.calls[0].init.headers.authorization, 'Bearer private');
  assert.equal(t.calls[0].init.headers['x-device-credential-id'], 'device');
  assert.equal(t.session.status.supported, true);
  same(t.session.status.steps.map(s => s.step), ['pair_phone', 'room_scan']);
  same(t.pending(), [P.POLL_MS]);
});

test('404 on the list (older server) hides the checks and stops polling', async () => {
  const t = setup(() => reply(404, {error: 'not found'}));
  t.session.watch({apiBase: 'https://exams.example', credential});
  await t.tick();
  assert.equal(t.session.status.supported, false);
  same(t.session.status.steps, []);
  same(t.pending(), []);
});

test('network errors keep the last steps and keep polling', async () => {
  let fail = false;
  const t = setup(() => { if (fail) throw new TypeError('Network request failed'); return list([step('room_scan')]); });
  t.session.watch({apiBase: 'https://exams.example', credential});
  await t.tick();
  fail = true;
  await t.tick();
  assert.equal(t.session.status.steps.length, 1);
  assert.match(t.session.status.error, /Retrying/);
  same(t.pending(), [P.POLL_MS]);
});

test('start then complete moves a step pending -> in_progress -> submitted -> passed', async () => {
  let server = step('room_scan');
  const t = setup((url, init) => {
    if (url.endsWith('/room_scan/start')) { server = {...server, state: 'in_progress'}; return reply(200, {step: 'room_scan', state: 'in_progress', started_at: '2026-11-28T10:00:00Z'}); }
    if (url.endsWith('/room_scan/complete')) { server = {...server, state: 'submitted'}; return reply(200, {step: 'room_scan', state: 'submitted'}); }
    return list([server]);
  });
  t.session.watch({apiBase: 'https://exams.example', credential});
  await t.tick();
  assert.equal(P.canStart(t.session.step('room_scan')), true);
  same(P.stepChip(t.session.step('room_scan')), ['neutral', 'To do']);

  const started = await t.session.start('room_scan');
  assert.equal(started.ok, true);
  assert.equal(started.startedAt, '2026-11-28T10:00:00Z');
  assert.equal(t.session.step('room_scan').state, 'in_progress');
  same(P.stepChip(t.session.step('room_scan')), ['info', 'In progress']);

  const done = await t.session.complete('room_scan', {stillBase64: 'ignored for room scan'});
  assert.equal(done.ok, true);
  const body = JSON.parse(t.calls.find(c => c.url.endsWith('/complete')).init.body);
  assert.equal(body.ended_at, t.clock.t);
  assert.equal(body.still_base64, undefined, 'only placement carries a still');
  same(P.stepChip(t.session.step('room_scan')), ['info', 'Checking…']);

  server = {...server, state: 'passed'};
  await t.session.refresh();
  await flush();
  same(P.stepChip(t.session.step('room_scan')), ['ok', 'Done']);
  assert.equal(P.canStart(t.session.step('room_scan')), false);
  assert.equal(t.pending().length, 1, 'refresh during polling never starts a second loop');
});

test('placement completes with the still', async () => {
  const t = setup((url) => url.endsWith('/complete') ? reply(200, {step: 'placement', state: 'submitted'}) : list([step('placement', 'in_progress')]));
  t.session.watch({apiBase: 'https://exams.example', credential});
  await t.tick();
  await t.session.complete('placement', {stillBase64: 'abcd'});
  const call = t.calls.find(c => c.url.endsWith('/placement/complete'));
  assert.equal(call.init.method, 'POST');
  assert.equal(JSON.parse(call.init.body).still_base64, 'abcd');
});

test('409 on start refreshes the list and returns a message', async () => {
  let server = step('desk_sweep');
  const t = setup((url) => {
    if (url.endsWith('/start')) { server = {...server, state: 'needs_review'}; return reply(409, {error: 'step is not pending'}); }
    return list([server]);
  });
  t.session.watch({apiBase: 'https://exams.example', credential});
  await t.tick();
  const result = await t.session.start('desk_sweep');
  assert.equal(result.ok, false);
  assert.equal(result.conflict, true);
  assert.equal(result.message, 'step is not pending');
  assert.equal(t.session.step('desk_sweep').state, 'needs_review');
});

test('failed steps offer a retry while attempts remain, then only staff review', () => {
  assert.equal(P.canStart(step('placement', 'failed', 1)), true);
  same(P.stepChip(step('placement', 'failed', 1)), ['error', 'Redo']);
  assert.equal(P.stepMessage(step('placement', 'failed', 1, {message: 'No screen code was visible.'})), 'No screen code was visible.', 'the server text alone (#12)');
  assert.match(P.stepMessage(step('placement', 'failed', 1)), /^Try again\. 2 tries left\.$/);
  assert.match(P.stepMessage(step('placement', 'failed', 2)), /1 try left/);
  assert.equal(P.canStart(step('placement', 'failed', 3)), false);
  same(P.stepChip(step('placement', 'failed', 3)), ['warn', 'Needs review']);
  assert.match(P.stepMessage(step('placement', 'failed', 3)), /No tries left\. Your invigilator will review this check\./);
  assert.equal(P.canStart(step('placement', 'needs_review')), false);
  assert.equal(P.canStart({...step('pair_phone')}), false, 'pair_phone is automatic');
  assert.equal(P.canStart({...step('id_face'), performed_on: 'laptop'}), false);
});

test('a staff redo (pending with a higher attempt) shows a redo notice until restarted', async () => {
  let server = step('ear_check', 'needs_review', 1);
  const t = setup((url) => url.endsWith('/start') ? reply(200, {step: 'ear_check', state: 'in_progress'}) : list([server]));
  t.session.watch({apiBase: 'https://exams.example', credential});
  await t.tick();
  assert.equal(t.session.status.notices.ear_check, undefined);
  server = step('ear_check', 'pending', 2, {message: 'Please turn your head more slowly.'});
  await t.tick();
  assert.equal(t.session.status.notices.ear_check, 'Your invigilator asked you to redo this check.');
  same(P.stepChip(t.session.step('ear_check')), ['warn', 'Redo']);
  assert.equal(P.stepMessage(t.session.step('ear_check'), t.session.status.notices.ear_check), 'Your invigilator asked you to redo this check. Please turn your head more slowly.');
  await t.session.start('ear_check');
  assert.equal(t.session.status.notices.ear_check, undefined);
});

test('stop() ends polling and clears the state; 401 stops polling quietly', async () => {
  const t = setup(() => list([step('room_scan')]));
  t.session.watch({apiBase: 'https://exams.example', credential});
  await t.tick();
  t.session.stop();
  same(t.pending(), []);
  assert.equal(t.session.status.supported, null);

  const u = setup(() => reply(401, {}));
  u.session.watch({apiBase: 'https://exams.example', credential});
  await u.tick();
  same(u.pending(), []);
});

test('network failure on an action returns a message without changing state', async () => {
  const t = setup((url) => { if (url.endsWith('/start')) throw new TypeError('Network request failed'); return list([step('room_scan')]); });
  t.session.watch({apiBase: 'https://exams.example', credential});
  await t.tick();
  const result = await t.session.start('room_scan');
  assert.equal(result.ok, false);
  assert.match(result.message, /Could not reach the exam server/);
  assert.equal(t.session.step('room_scan').state, 'pending');
});
