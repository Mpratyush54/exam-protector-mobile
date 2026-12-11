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

// ---------------------------------------------------------------- cancel (abandoned windows)

function cancelServer(initial = 'pending', {cancelStatus = 200} = {}) {
  let server = step('room_scan', initial);
  const t = setup((url, init) => {
    if (url.endsWith('/room_scan/start')) { server = {...server, state: 'in_progress'}; return reply(200, {step: 'room_scan', state: 'in_progress', started_at: 1}); }
    if (url.endsWith('/room_scan/cancel')) {
      if (cancelStatus !== 200) return reply(cancelStatus, {error: 'Not found'});
      if (server.state === 'in_progress') server = {...server, state: 'pending'};
      return reply(200, {step: 'room_scan', state: server.state, attempt: server.attempt});
    }
    if (url.endsWith('/room_scan/complete')) { server = {...server, state: 'submitted'}; return reply(200, {step: 'room_scan', state: 'submitted'}); }
    return list([server]);
  });
  return {t, get server() { return server; }};
}
const posts = (t, kind) => t.calls.filter(c => c.url.endsWith(`/${kind}`));

test('cancel posts {} with the phone credential and the step goes back to pending', async () => {
  const s = cancelServer();
  s.t.session.watch({apiBase: 'https://exams.example', credential});
  await s.t.tick();
  await s.t.session.start('room_scan');
  const result = await s.t.session.cancel('room_scan');
  assert.equal(result.ok, true);
  assert.equal(result.state, 'pending');
  const [call] = posts(s.t, 'cancel');
  assert.equal(call.url, `https://exams.example/api/v1/sessions/${SESSION}/checks/room_scan/cancel`);
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.body, '{}');
  assert.equal(call.init.headers.authorization, 'Bearer private');
  assert.equal(call.init.headers['x-device-credential-id'], 'device');
  assert.equal(s.t.session.step('room_scan').state, 'pending');
  assert.equal(s.t.session.open, null);
});

test('a 404 on cancel (older server) is tolerated: today’s behaviour, no error', async () => {
  const s = cancelServer('pending', {cancelStatus: 404});
  s.t.session.watch({apiBase: 'https://exams.example', credential});
  await s.t.tick();
  await s.t.session.start('room_scan');
  const result = await s.t.session.cancel('room_scan');
  same(result, {ok: true, unsupported: true});
  assert.equal(s.t.session.open, null);
});

test('start on a step left in progress cancels it first, so the new try gets a fresh window', async () => {
  const s = cancelServer('in_progress');
  s.t.session.watch({apiBase: 'https://exams.example', credential});
  await s.t.tick();
  const started = await s.t.session.start('room_scan');
  assert.equal(started.ok, true);
  const order = s.t.calls.map(c => c.url.split('/').pop()).filter(x => x === 'cancel' || x === 'start');
  same(order, ['cancel', 'start']);
});

test('start on a pending step does not cancel; a finished step is not cancelled again', async () => {
  const s = cancelServer();
  s.t.session.watch({apiBase: 'https://exams.example', credential});
  await s.t.tick();
  await s.t.session.start('room_scan');
  await s.t.session.complete('room_scan', {notes: '{"gyro_deg":342}'});
  assert.equal(posts(s.t, 'cancel').length, 0);
  assert.equal(s.t.session.open, null);
  same(await s.t.session.abandon(), {ok: true, none: true});
  assert.equal(posts(s.t, 'cancel').length, 0);
});

test('stop() (unpaired, left the app) cancels the open step with the old credential before forgetting it', async () => {
  const s = cancelServer();
  s.t.session.watch({apiBase: 'https://exams.example', credential});
  await s.t.tick();
  await s.t.session.start('room_scan');
  const done = s.t.session.stop();
  assert.equal(s.t.session.status.supported, null, 'the list is cleared at once');
  const result = await done;
  assert.equal(result.ok, true);
  const [call] = posts(s.t, 'cancel');
  assert.equal(call.init.headers.authorization, 'Bearer private');
  assert.equal(s.server.state, 'pending');
});

test('a network failure on cancel resolves (never throws) and forgets the open step', async () => {
  const t = setup(url => { if (url.endsWith('/cancel')) throw new TypeError('Network request failed'); if (url.endsWith('/start')) return reply(200, {step: 'desk_sweep', state: 'in_progress'}); return list([step('desk_sweep')]); });
  t.session.watch({apiBase: 'https://exams.example', credential});
  await t.tick();
  await t.session.start('desk_sweep');
  const result = await t.session.abandon();
  assert.equal(result.ok, false);
  assert.equal(t.session.open, null);
});

test('403 WRONG_DEVICE says which device, 401 says unpaired, other 403 shows the server reason', async () => {
  let answer = reply(403, {code: 'WRONG_DEVICE', error: 'This step is done on your laptop.'});
  const t = setup(url => (url.endsWith('/start') ? answer : list([step('room_scan')])));
  t.session.watch({apiBase: 'https://exams.example', credential});
  await t.tick();
  let result = await t.session.start('room_scan');
  assert.match(result.message, /done on your laptop\. It cannot be done on this phone/);
  assert.doesNotMatch(result.message, /no longer paired/);
  answer = reply(401, {code: 'AUTH_DENIED', error: 'invalid phone credential'});
  result = await t.session.start('room_scan');
  assert.match(result.message, /no longer paired/);
  answer = reply(403, {code: 'FORBIDDEN', error: 'Checks are closed for this exam.'});
  result = await t.session.start('room_scan');
  assert.equal(result.message, 'Checks are closed for this exam.');
});
