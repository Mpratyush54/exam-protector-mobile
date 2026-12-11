// Issue #12 (mobile judge findings): pair_phone, camera stall state, leaving the
// app (split screen, focus loss), snapshot camera, live-video gating for checks,
// de-duplicated result messages and instructions that agree with the server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const babel = require('@babel/core');

const compile = file => babel.transformSync(fs.readFileSync(require.resolve(file), 'utf8'), {babelrc: false, configFile: false, plugins: ['@babel/plugin-transform-modules-commonjs']}).code;
function load(file, extra = {}) {
  const module_ = {exports: {}};
  vm.runInNewContext(compile(file), {module: module_, exports: module_.exports, require: () => ({}), URL, AbortController, Promise, Date, setTimeout, clearTimeout, globalThis: {AbortController}, console, ...extra});
  return module_.exports;
}
const P = load('../src/services/PrecheckSession.js');
const M = load('../src/services/PhoneMediaSession.js');
const L = load('../src/services/LeaveDetector.js');
const same = (actual, expected, message) => assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected, message);
const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)); };

const SESSION = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
const credential = {session_id: SESSION, device_credential_id: 'device', refresh_token: 'private'};
const reply = (status, body = {}) => ({status, ok: status >= 200 && status < 300, json: async () => body});
const step = (name, state = 'pending', attempt = 1, extra = {}) => ({step: name, required: true, state, attempt, performed_on: 'phone', instructions: '', ...extra});

function fakeTimers() {
  const timers = new Map();
  let next = 0;
  let now = 1_700_000_000_000;
  return {
    now: () => now,
    setTimeout: (fn, ms) => { timers.set(++next, {fn, at: now + ms}); return next; },
    clearTimeout: id => { timers.delete(id); },
    count: () => timers.size,
    async advance(ms) {
      const until = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        await due[1].fn();
        await flush();
      }
      now = until;
    },
  };
}

// ---------------------------------------------------------------- 1. pair_phone

function checksServer(initial) {
  let server = {...initial};
  const calls = [];
  const clock = fakeTimers();
  const handlers = {start: null, complete: null};
  const fetch = async (url, init = {}) => {
    calls.push({url, method: init.method || 'GET', body: init.body});
    if (url.endsWith('/pair_phone/start')) {
      if (handlers.start) return handlers.start();
      server = {...server, state: 'in_progress', attempt: server.state === 'failed' ? server.attempt + 1 : server.attempt};
      return reply(200, {step: 'pair_phone', state: 'in_progress', started_at: clock.now()});
    }
    if (url.endsWith('/pair_phone/complete')) {
      if (handlers.complete) return handlers.complete();
      server = {...server, state: 'passed'};
      return reply(200, {step: 'pair_phone', state: 'passed'});
    }
    return reply(200, {steps: [server, step('room_scan')], ready: false});
  };
  const session = new P.PrecheckSession({fetch, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, AbortController});
  return {session, calls, clock, handlers, set: s => { server = s; }, get: () => server,
    posts: () => calls.filter(c => c.method === 'POST').map(c => c.url.split('/checks/')[1])};
}

test('pairPhoneAction: start when pending or failed with tries left, complete when in progress, else nothing', () => {
  assert.equal(P.pairPhoneAction(step('pair_phone')), 'start');
  assert.equal(P.pairPhoneAction(step('pair_phone', 'in_progress')), 'complete');
  assert.equal(P.pairPhoneAction(step('pair_phone', 'failed', 1)), 'start');
  assert.equal(P.pairPhoneAction(step('pair_phone', 'failed', 3)), 'none', 'no attempts left');
  for (const state of ['passed', 'submitted', 'needs_review']) assert.equal(P.pairPhoneAction(step('pair_phone', state)), 'none', state);
  assert.equal(P.pairPhoneAction(null), 'none', 'older server without pair_phone');
  assert.equal(P.pairPhoneAction(step('room_scan')), 'none');
});

test('pairPhone starts then completes pair_phone with the phone credential, and is a no-op once passed', async () => {
  const t = checksServer(step('pair_phone'));
  t.session.watch({apiBase: 'https://exams.example', credential});
  await t.clock.advance(0);
  const result = await t.session.pairPhone();
  await flush();
  assert.equal(result.ok, true);
  assert.equal(result.state, 'passed');
  same(t.posts(), ['pair_phone/start', 'pair_phone/complete']);
  const complete = t.calls.find(c => c.url.endsWith('/pair_phone/complete'));
  assert.equal(typeof JSON.parse(complete.body).ended_at, 'number');
  assert.equal(t.session.step('pair_phone').state, 'passed');
  const again = await t.session.pairPhone();
  assert.equal(again.action, 'none');
  same(t.posts(), ['pair_phone/start', 'pair_phone/complete'], 'nothing more once passed');
});

test('pairPhone is idempotent while a run is in flight', async () => {
  const t = checksServer(step('pair_phone'));
  t.session.watch({apiBase: 'https://exams.example', credential});
  await t.clock.advance(0);
  const [a, b] = await Promise.all([t.session.pairPhone(), t.session.pairPhone()]);
  assert.equal(a, b);
  same(t.posts(), ['pair_phone/start', 'pair_phone/complete']);
});

test('pairPhone tolerates a 409 (the server already passed it when the camera went live)', async () => {
  const t = checksServer(step('pair_phone'));
  t.session.watch({apiBase: 'https://exams.example', credential});
  await t.clock.advance(0);
  t.handlers.start = () => { t.set(step('pair_phone', 'passed')); return reply(409, {code: 'CONFLICT', error: 'This step has already passed.'}); };
  const result = await t.session.pairPhone();
  assert.equal(result.ok, true);
  assert.equal(result.conflict, true);
  same(t.posts(), ['pair_phone/start'], 'no complete after a conflict');
  assert.equal(t.session.step('pair_phone').state, 'passed', 'the list was refreshed');

  const u = checksServer(step('pair_phone', 'in_progress'));
  u.session.watch({apiBase: 'https://exams.example', credential});
  await u.clock.advance(0);
  u.handlers.complete = () => { u.set(step('pair_phone', 'passed')); return reply(409, {code: 'CONFLICT', error: 'Start this step first.'}); };
  const done = await u.session.pairPhone();
  assert.equal(done.ok, true);
  same(u.posts(), ['pair_phone/complete'], 'an open window is only completed');
});

test('pairPhone reports other failures without throwing', async () => {
  const t = checksServer(step('pair_phone'));
  t.session.watch({apiBase: 'https://exams.example', credential});
  await t.clock.advance(0);
  t.handlers.start = () => { throw new TypeError('Network request failed'); };
  const result = await t.session.pairPhone();
  assert.equal(result.ok, false);
  assert.match(result.message, /Could not reach/);
  assert.equal(P.canStart(step('pair_phone')), false, 'the student never starts pair_phone by hand');
});

// ---------------------------------------------------------------- 2 + 5. live video state and check gating

function media(development = false) {
  const clock = fakeTimers();
  const calls = {fetch: 0, start: 0, stop: 0};
  let handler = null;
  const queue = [];
  const native = {start: async () => { calls.start++; }, stop: async () => { calls.stop++; }, refreshToken: () => {}};
  const fetch = async () => { calls.fetch++; const next = queue.shift(); return typeof next === 'function' ? next(clock) : next; };
  const session = new M.PhoneMediaSession({native, fetch, subscribe: h => { handler = h; return () => { handler = null; }; },
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, now: clock.now, development, AbortController});
  const grant = c => ({url: 'wss://media.example', token: 't', sources: ['camera'], expires_at: new Date(c.now() + 600000).toISOString()});
  return {clock, calls, session, queue, grant, emit: e => handler?.(e)};
}

test('CAMERA_STALLED marks live video as stalled until frames return or the session restarts', async () => {
  const t = media();
  t.queue.push(c => reply(200, t.grant(c)));
  t.session.ensure({apiBase: 'https://exams.example', credential});
  await flush();
  await t.clock.advance(M.CAMERA_HANDOFF_MS);
  t.emit({type: 'state', state: 'connected'});
  assert.equal(P.liveVideoReady(t.session.status), true);
  t.emit({type: 'error', code: 'CAMERA_STALLED', fatal: false, camera: 'phone-back', ageMs: 3200});
  assert.equal(t.session.status.stalled, true);
  assert.equal(t.session.status.mode, 'live', 'not a fallback: the native side is rebinding');
  assert.equal(P.liveVideoReady(t.session.status), false);
  assert.match(P.startBlocker('room_scan', t.session.status), /camera stopped/i);
  t.emit({type: 'cameraRecovered', camera: 'phone-back'});
  assert.equal(P.liveVideoReady(t.session.status), true);
  // Not recovered: tracks are unpublished and the native supervisor reconnects.
  t.emit({type: 'error', code: 'CAMERA_STALLED', fatal: false});
  t.emit({type: 'trackUnpublished', reason: 'CAMERA_STALLED'});
  t.emit({type: 'state', state: 'reconnecting'});
  assert.equal(t.session.status.stalled, false);
  assert.equal(P.liveVideoReady(t.session.status), false, 'reconnecting is not live');
  // Retries exhausted: fatal, so snapshots take over.
  t.emit({type: 'error', code: 'CAMERA_STALLED', fatal: true});
  await flush();
  assert.equal(t.session.status.mode, 'fallback');
  assert.equal(t.session.status.reason, 'CAMERA_STALLED');
  assert.equal(t.session.status.stalled, false);
});

test('with a check open, live video is retried every 5 s instead of every 60 s', async () => {
  const t = media();
  t.queue.push(reply(409, {error: 'not yet'}));
  t.session.ensure({apiBase: 'https://exams.example', credential, eager: true});
  await flush();
  assert.equal(t.session.status.mode, 'fallback');
  assert.equal(t.session.ensure({apiBase: 'https://exams.example', credential, eager: true}), false);
  await t.clock.advance(M.CHECK_RETRY_MS - 1);
  assert.equal(t.session.ensure({apiBase: 'https://exams.example', credential, eager: true}), false);
  assert.equal(t.session.ensure({apiBase: 'https://exams.example', credential}), false, 'the snapshot loop keeps the long back-off');
  await t.clock.advance(1);
  t.queue.push(c => reply(200, t.grant(c)));
  assert.equal(t.session.ensure({apiBase: 'https://exams.example', credential, eager: true}), true);
  await flush();
  assert.equal(t.calls.fetch, 2);
  assert.equal(t.session.status.mode, 'live');
  assert.equal(M.CHECK_RETRY_MS, 5000);
});

test('video checks cannot start without connected live video; placement can (snapshot photo)', () => {
  const live = {mode: 'live', state: 'connected', stalled: false};
  for (const name of ['room_scan', 'desk_sweep', 'ear_check']) {
    assert.equal(P.startBlocker(name, live), '', name);
    assert.match(P.startBlocker(name, {mode: 'requesting', state: 'idle'}), /Asking the exam server for live video/);
    assert.match(P.startBlocker(name, {mode: 'live', state: 'connecting'}), /Connecting live video/);
    assert.match(P.startBlocker(name, {mode: 'fallback', state: 'idle', reason: 'not_allowed'}), /not accepting live video.*starts once live video is on/);
    assert.match(P.startBlocker(name, {mode: 'off', state: 'idle'}), /Starting live video/);
    assert.match(P.startBlocker(name, null), /Starting live video/);
  }
  assert.equal(P.startBlocker('placement', {mode: 'fallback', state: 'idle'}), '');
  same(P.VIDEO_STEPS, ['room_scan', 'desk_sweep', 'ear_check']);
});

// ---------------------------------------------------------------- 3. leaving the app

function detector({active = true, expected = false} = {}) {
  const clock = fakeTimers();
  const left = [];
  const state = {active, expected};
  const d = new L.LeaveDetector({onLeave: (reason, kind) => left.push(kind), active: () => state.active, expected: () => state.expected,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout});
  return {d, clock, left, state};
}

test('split screen or a pop-up window leaves at once while paired', () => {
  const t = detector();
  t.d.multiWindow(false);
  same(t.left, []);
  t.d.multiWindow(true);
  same(t.left, ['multi_window']);
  const u = detector({active: false});
  u.d.multiWindow(true);
  same(u.left, [], 'not paired: nothing to stop');
  assert.match(L.LEFT_SPLIT_SCREEN, /split screen/);
});

test('focus loss leaves after the grace period; focus back in time keeps sharing', async () => {
  const t = detector();
  t.d.focus(false);
  await t.clock.advance(L.BLUR_GRACE_MS - 1);
  same(t.left, []);
  t.d.focus(true);
  await t.clock.advance(10000);
  same(t.left, [], 'a short overlay (notification shade glance) is not leaving');
  t.d.focus(false);
  await t.clock.advance(L.BLUR_GRACE_MS);
  same(t.left, ['blur']);
  assert.ok(L.BLUR_GRACE_MS >= 10000 && L.BLUR_GRACE_MS <= 20000, 'about 15 s: a notification shade pull is not leaving (#13)');
});

test("the app's own dialogs and the permission flow are not leaving; a focus loss that outlasts them is", async () => {
  const t = detector({expected: true});
  t.d.focus(false);
  await t.clock.advance(10000);
  same(t.left, []);
  t.state.expected = false; // dialog closed, but something else still has focus
  t.d.recheck();
  await t.clock.advance(L.BLUR_GRACE_MS);
  same(t.left, ['blur']);

  const u = detector();
  u.d.focus(false);
  u.d.reset(); // sharing stopped meanwhile
  await u.clock.advance(10000);
  same(u.left, []);
  const v = detector();
  v.d.focus(false);
  v.state.active = false; // unpaired during the grace period
  await v.clock.advance(L.BLUR_GRACE_MS);
  same(v.left, []);
});

test('split screen is refused by the manifest, handled by the activity, and leaving stops native publishing', () => {
  const root = require('node:path').join(__dirname, '..', 'android', 'app', 'src', 'main');
  const manifest = fs.readFileSync(require('node:path').join(root, 'AndroidManifest.xml'), 'utf8');
  assert.match(manifest, /android:name="\.MainActivity"[\s\S]*?android:resizeableActivity="false"/);
  const activity = fs.readFileSync(require('node:path').join(root, 'java/org/phoneproctor/companion/MainActivity.kt'), 'utf8');
  assert.match(activity, /override fun onMultiWindowModeChanged/);
  const module_ = fs.readFileSync(require('node:path').join(root, 'java/org/phoneproctor/companion/media/PhoneMediaModule.kt'), 'utf8');
  assert.match(module_, /"MULTI_WINDOW"/);
});

// ---------------------------------------------------------------- 4. snapshot camera

test('snapshots use the back camera, report it with each upload, and the switch is gone', async () => {
  const timers = [];
  const posts = [];
  const mocks = {
    'react-native-fs': {unlink: async () => {}, stat: async () => ({size: 1000}), hash: async () => 'a'.repeat(64), readFile: async () => 'AAAA'},
    'react-native': {NativeModules: {EvidenceImage: {prepareImage: async () => ({path: '/tmp/p.jpg'})}}},
  };
  const fetch = async (url, init = {}) => {
    if (url.endsWith('/phone-status')) return {ok: true, status: 200, json: async () => ({desired: 'IN_EXAM', observed: 'IN_EXAM', may_capture: true, camera_enabled: true})};
    posts.push(JSON.parse(init.body));
    return {ok: true, status: 201, json: async () => ({stored: true, asset_id: 'x', received_at: 'now'})};
  };
  const module_ = {exports: {}};
  vm.runInNewContext(compile('../src/services/PhoneSession.js'), {module: module_, exports: module_.exports, require: name => mocks[name], console, URL, AbortController, fetch,
    setTimeout: (fn, ms) => { timers.push({fn, ms}); return timers.length; }, clearTimeout: () => {}});
  const service = new module_.exports.PhoneSession();
  service.start({apiBase: 'https://exams.example', credential, cameraRef: {current: {capture: async () => ({uri: 'file:///tmp/o.jpg'})}}, onStatus: () => {}, onTerminal: () => assert.fail('stays paired')});
  const [first] = timers.splice(timers.findIndex(x => x.ms === 700), 1);
  await first.fn();
  service.stop();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].camera, 'back', 'the default facing is the back camera');
  assert.equal(posts[0].content_type, 'image/jpeg');

  const app = fs.readFileSync(require.resolve('../App.js'), 'utf8');
  assert.doesNotMatch(app, /setCameraType|Change camera view/, 'no camera switch in the app');
  assert.match(app, /SNAPSHOT_CAMERA = 'back'/);
  const status = fs.readFileSync(require.resolve('../src/screens/StatusScreen.js'), 'utf8');
  assert.doesNotMatch(status, /Change camera view|onChangeCamera/);
});

// ---------------------------------------------------------------- 7. result messages

test('result messages show either the server text or the next step, never both', () => {
  // Server messages from Phone-Proctor server/src/prechecks.ts decide().
  assert.equal(P.stepMessage(step('room_scan', 'failed', 1, {message: 'This did not work. Try again.'})), 'This did not work. Try again.');
  assert.equal(P.stepMessage(step('desk_sweep', 'needs_review', 1, {message: 'An invigilator will look at this.'})), 'An invigilator will look at this.');
  assert.equal(P.stepMessage(step('room_scan', 'failed', 3, {message: 'This did not work. Your invigilator will help you.'})), 'This did not work. Your invigilator will help you.');
  assert.equal(P.stepMessage(step('desk_sweep', 'needs_review')), 'Your invigilator will review this check.', 'app text only without a server message');
  assert.equal(P.stepMessage(step('room_scan', 'failed', 2)), 'Try again. 1 try left.');
  // A redo notice with the invigilator's reason is two different things.
  assert.equal(P.stepMessage(step('ear_check', 'pending', 2, {message: 'Turn more slowly.'}), 'Your invigilator asked you to redo this check.'),
    'Your invigilator asked you to redo this check. Turn more slowly.');
  for (const [state, attempt] of [['failed', 1], ['failed', 3], ['needs_review', 1]]) {
    const text = P.stepMessage(step('placement', state, attempt, {message: 'Server says.'}));
    assert.doesNotMatch(text, /tries? left|will review this check/, `${state}/${attempt}: ${text}`);
  }
});

// ---------------------------------------------------------------- 8. instructions agree with the server

// Copies of STEP_INFO[step].instructions in Phone-Proctor server/src/prechecks.ts.
const SERVER_INSTRUCTIONS = {
  room_scan: 'Turn slowly in a full circle with your phone so the camera sees the whole room.',
  desk_sweep: 'Show your whole desk and the floor around it with your phone camera.',
  ear_check: 'Turn your head left, then right, so the phone camera sees both ears.',
  placement: 'Place your phone so it sees you, your hands and your laptop screen.',
};

test("the server's instructions are the main instruction; the app's line never contradicts it", () => {
  for (const [name, text] of Object.entries(SERVER_INSTRUCTIONS)) {
    const guide = P.checkGuidance(name, step(name, 'pending', 1, {instructions: text}));
    assert.equal(guide.instruction, text, name);
    assert.equal(P.checkGuidance(name, step(name)).instruction, text, `${name}: the offline default matches the server`);
  }
  const desk = P.checkGuidance('desk_sweep', step('desk_sweep')).detail;
  assert.doesNotMatch(desk, /lap/i, 'the server asks for the desk and the floor, not the lap');
  assert.match(desk, /floor/);
  const placement = P.checkGuidance('placement', step('placement')).detail + P.STEP_GUIDANCE.placement.instruction;
  assert.doesNotMatch(placement, /keyboard/i, 'the server asks for your hands');
  assert.equal(P.checkGuidance('desk_sweep', step('desk_sweep', 'pending', 1, {instructions: 'New server wording.'})).instruction, 'New server wording.');
  assert.doesNotMatch(P.STEP_TITLES.desk_sweep, /lap/i);

  const screen = fs.readFileSync(require.resolve('../src/screens/PrecheckScreen.js'), 'utf8');
  assert.doesNotMatch(screen, /your lap\b|your keyboard and your laptop/i, 'no contradicting line left in the check screen');
  assert.match(screen, /checkGuidance\(/);
  const help = fs.readFileSync(require.resolve('../src/screens/HelpScreen.js'), 'utf8');
  assert.doesNotMatch(help, /your lap\b|your keyboard and your laptop screen/i);
  assert.match(help, /split screen/i, 'Help says split screen ends sharing');
});

test('live video issues are named: not configured, permission, network, camera, connecting, settling', () => {
  const now = 1_000_000;
  const issue = media => P.liveVideoIssue(media, now);
  assert.equal(issue({mode: 'fallback', reason: 'not_configured'}).kind, 'not_configured');
  assert.match(issue({mode: 'fallback', reason: 'not_configured'}).message, /not set up on the exam server/);
  assert.equal(issue({mode: 'fallback', reason: 'NO_CAMERA_PERMISSION'}).kind, 'permission');
  assert.match(issue({mode: 'fallback', reason: 'NO_CAMERA_PERMISSION'}).message, /Android Settings/);
  for (const reason of ['network', 'disconnected', 'http_502', 'CONNECT_FAILED']) assert.equal(issue({mode: 'fallback', reason}).kind, 'network', reason);
  for (const reason of ['CAMERA_UNAVAILABLE', 'CAMERA_STALLED', 'start_failed']) assert.equal(issue({mode: 'fallback', reason}).kind, 'camera', reason);
  assert.equal(issue({mode: 'fallback', reason: 'consent_required'}).retrying, false);
  assert.equal(issue({mode: 'live', state: 'connecting'}).kind, 'starting');
  assert.equal(issue({mode: 'live', state: 'reconnecting'}).kind, 'network');
  assert.equal(issue({mode: 'fallback', reason: 'http_418'}).kind, 'server');
  assert.match(issue({mode: 'fallback', reason: 'http_418'}).message, /http_418/);
  // Connected: the check waits VIDEO_SETTLE_MS for the server to see the published track.
  const live = {mode: 'live', state: 'connected', stalled: false, published: true, liveSince: now - 1000};
  assert.equal(issue(live).kind, 'settling');
  assert.match(P.startBlocker('room_scan', live, now), /Getting the check ready/);
  assert.equal(P.startBlocker('room_scan', {...live, liveSince: now - P.VIDEO_SETTLE_MS}, now), '');
  assert.equal(P.liveVideoReady({...live, published: false}), false, 'a camera track taken down is not live video');
  assert.equal(P.VIDEO_HELP_AFTER_MS, 20000);
});
