// Phone lockdown mode (Phone-Proctor docs/Software_Design_Document.md §12.6): sensor
// telemetry. Feature extraction, batching, the offline queue, server answers, and the
// lifecycle (on while the exam runs, off at pause, end, revocation and consent).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const babel = require('@babel/core');

const compile = file => babel.transformSync(fs.readFileSync(require.resolve(file), 'utf8'), {babelrc: false, configFile: false, plugins: ['@babel/plugin-transform-modules-commonjs']}).code;
const FEATURES_SOURCE = compile('../src/services/PhoneSensorFeatures.js');
const SESSION_SOURCE = compile('../src/services/PhoneSensorSession.js');
const PHONE_SOURCE = compile('../src/services/PhoneSession.js');

function run(source, requireMap = {}, globals = {}) {
  const module = {exports: {}};
  vm.runInNewContext(source, {module, exports: module.exports, require: name => requireMap[name] ?? {}, Math, Number, Array, Object, JSON, Promise, Set, Date, encodeURIComponent, AbortController, globalThis: {AbortController}, ...globals});
  return module.exports;
}
const F = run(FEATURES_SOURCE);
const S = run(SESSION_SOURCE, {'./PhoneSensorFeatures': F});

const flush = () => new Promise(resolve => setImmediate(resolve));
/** Values made in the vm context, as plain values of this realm (deepEqual checks prototypes). */
const plain = value => JSON.parse(JSON.stringify(value));

function fakeClock(start = Date.parse('2026-11-29T10:00:00Z')) {
  const timers = new Map();
  let next = 0;
  const clock = {
    t: start, timers,
    now: () => clock.t,
    setTimeout: (fn, ms) => { timers.set(++next, {fn, ms, at: clock.t + ms}); return next; },
    clearTimeout: id => { timers.delete(id); },
    async advance(ms) {
      const until = clock.t + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        clock.t = due[1].at;
        await due[1].fn();
        for (let i = 0; i < 5; i++) await flush();
      }
      clock.t = until;
    },
  };
  return clock;
}

/** One second as the native module reports it, lying flat (gravity on z) unless turned. */
const second = (t, {down = [0, 0, 9.81], spread = 0.0004, gyro = 0.001, distance = 5, range = 5, lux = 300, field = [20, 0, 40]} = {}) => ({
  t, acc: {n: 25, mean: down, var: [spread, spread, spread], magVar: 0.0001}, gyro: {n: 25, mean: gyro},
  proximity: distance === null ? null : {distance, range}, light: lux === null ? null : {lux}, mag: field === null ? null : {mean: field},
});

function fakeNative(available = {accelerometer: true, gyroscope: true, proximity: true, light: true, magnetometer: true}) {
  const native = {started: [], stopped: 0, pending: [],
    start: async options => { native.started.push(options); return available; },
    drain: async () => native.pending.splice(0),
    stop: () => { native.stopped++; },
  };
  return native;
}

function fakeServer(answers = []) {
  const requests = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({url, init, body});
    const answer = answers.length ? answers.shift() : 200;
    if (answer === 'offline') throw new TypeError('Network request failed');
    return {status: answer, ok: answer >= 200 && answer < 300, json: async () => ({})};
  };
  return {fetch, requests};
}

const CREDENTIAL = {session_id: '1b4e28ba-2fa1-11d2-883f-0016d3cca427', device_credential_id: 'device-1', refresh_token: 'secret-token'};
const API = 'https://exams.example.edu';

function session({answers, available} = {}) {
  const clock = fakeClock();
  const native = fakeNative(available);
  const server = fakeServer(answers);
  const sensors = new S.PhoneSensorSession({native, fetch: server.fetch, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, now: clock.now});
  return {clock, native, server, sensors};
}

// ---------------------------------------------------------------- features

test('features: light buckets, angles, proximity, and only features leave the phone', () => {
  assert.deepEqual([0, 4.9, 5, 49, 50, 199, 200, 999, 1000, 50000].map(F.luxBucket), [0, 0, 1, 1, 2, 2, 3, 3, 4, 4]);
  assert.equal(F.luxBucket(null), null);
  assert.equal(F.luxBucket(-1), null);
  assert.equal(Math.round(F.angleBetween([0, 0, 1], [0, 1, 0])), 90);
  assert.equal(Math.round(F.angleBetween([0, 0, 9.8], [0, 0, 9.8])), 0);
  assert.equal(Math.round(F.angleBetween([0, 0, 1], [0, 0, -1])), 180);
  assert.equal(F.angleBetween([0, 0, 0], [0, 0, 1]), null);
  assert.equal(F.proximityState({distance: 0, range: 5}), 'near');
  assert.equal(F.proximityState({distance: 5, range: 5}), 'far');
  assert.equal(F.proximityState({distance: 0, range: 1}), 'near');
  assert.equal(F.proximityState({distance: 8, range: 8}), 'far');
  assert.equal(F.proximityState(null), null);

  const baseline = F.makeBaseline([second(1), second(2), second(3)]);
  assert.deepEqual(plain(baseline.down), [0, 0, 9.81]);
  const flat = F.extractFeatures(second(4000), baseline);
  assert.deepEqual(Object.keys(flat).sort(), ['light', 'magnetic', 'motion', 'motion_var', 'proximity', 'rotation', 't', 'tilt']);
  assert.equal(flat.tilt, 0);
  assert.equal(flat.proximity, 'far');
  assert.equal(flat.light, 3);
  assert.equal(flat.magnetic, 0);
  assert.ok(flat.motion < 0.1, 'lying still');
  // Upright (raised to the ear): about 90 degrees from flat; shaken: motion is the acceleration's spread.
  const raised = F.extractFeatures(second(5000, {down: [0, 9.81, 0], distance: 0, lux: 2}), baseline);
  assert.equal(Math.round(raised.tilt), 90);
  assert.equal(raised.proximity, 'near');
  assert.equal(raised.light, 0);
  const shaken = F.extractFeatures(second(6000, {spread: 1}), baseline);
  assert.equal(shaken.motion, Math.round(Math.sqrt(3) * 100) / 100);
  // A magnet or another phone close by changes the field's magnitude.
  const magnet = F.extractFeatures(second(7000, {field: [20, 0, 140]}), baseline);
  assert.ok(magnet.magnetic > 90);
  // Sensors the phone lacks (iOS: no light API) send null, never a guess.
  const ios = F.extractFeatures(second(8000, {lux: null, field: null}), baseline);
  assert.equal(ios.light, null);
  assert.equal(ios.magnetic, null);
  // No baseline yet: nothing to compare with.
  assert.equal(F.extractFeatures(second(9000), null).tilt, null);
});

// ---------------------------------------------------------------- session

test('telemetry: a low sampling rate, one batch every 5 s with sequence numbers, the phone credential, features only', async () => {
  const {clock, native, server, sensors} = session();
  assert.equal(sensors.ensure({apiBase: API, credential: CREDENTIAL}), true);
  await flush();
  assert.equal(native.started.length, 1);
  assert.ok(native.started[0].rateHz <= S.MAX_RATE_HZ && S.MAX_RATE_HZ <= 50, 'never above 50 Hz');
  assert.equal(sensors.ensure({apiBase: API, credential: CREDENTIAL}), true, 'idempotent');
  assert.equal(native.started.length, 1);
  native.pending.push(...[1, 2, 3, 4, 5].map(i => second(clock.t + i * 1000)));
  await clock.advance(S.BATCH_MS);
  assert.equal(server.requests.length, 1);
  const [request] = server.requests;
  assert.equal(request.url, `${API}/api/v1/sessions/${CREDENTIAL.session_id}/phone-sensors`);
  assert.equal(request.init.method, 'POST');
  assert.equal(request.init.headers.authorization, 'Bearer secret-token');
  assert.equal(request.init.headers['x-device-credential-id'], 'device-1');
  assert.deepEqual(Object.keys(request.body).sort(), ['batches', 'sensors', 'sent_at']);
  assert.deepEqual(plain(request.body.sensors), {accelerometer: true, gyroscope: true, proximity: true, light: true, magnetometer: true});
  assert.equal(request.body.batches[0].seq, 1);
  assert.equal(request.body.batches[0].samples.length, 5);
  for (const sample of request.body.batches[0].samples) {
    assert.deepEqual(Object.keys(sample).sort(), ['light', 'magnetic', 'motion', 'motion_var', 'proximity', 'rotation', 't', 'tilt']);
    for (const value of Object.values(sample)) assert.ok(value === null || typeof value === 'number' || typeof value === 'string', 'no raw arrays');
  }
  assert.doesNotMatch(JSON.stringify(request.body.batches), /lat|lon|location|"acc"|"mag"|"gyro"|raw/i, 'no raw readings or location');
  native.pending.push(second(clock.t + 1000));
  await clock.advance(S.BATCH_MS);
  assert.equal(server.requests[1].body.batches[0].seq, 2);
  assert.equal(sensors.queue.length, 0, 'sent and acknowledged');
});

test('the baseline is taken from the first seconds and kept across a pause: a phone turned while paused reads as turned', async () => {
  const {clock, native, server, sensors} = session();
  sensors.ensure({apiBase: API, credential: CREDENTIAL});
  await flush();
  native.pending.push(second(1), second(2));
  await clock.advance(S.BATCH_MS);
  assert.equal(server.requests[0].body.batches[0].samples.length, 0, 'waiting for the baseline: an empty heartbeat batch');
  native.pending.push(second(3), second(4));
  await clock.advance(S.BATCH_MS);
  assert.equal(server.requests[1].body.batches[0].samples.length, 4, 'the warm-up seconds go too, judged against the baseline');
  assert.ok(server.requests[1].body.batches[0].samples.every(x => x.tilt === 0));
  sensors.stop('paused');
  sensors.ensure({apiBase: API, credential: CREDENTIAL});
  await flush();
  native.pending.push(second(10, {down: [9.81, 0, 0]}));
  await clock.advance(S.BATCH_MS);
  assert.equal(Math.round(server.requests.at(-1).body.batches[0].samples[0].tilt), 90);
  assert.equal(server.requests.at(-1).body.batches[0].seq, 3, 'the sequence continues for this pairing');
  sensors.reset();
  assert.equal(sensors.baseline, null);
  assert.equal(sensors.seq, 0);
});

test('offline: batches wait in a capped queue, the oldest are dropped and counted, and go up 12 at a time when the server answers', async () => {
  const answers = Array.from({length: S.QUEUE_LIMIT + 10}, () => 'offline');
  const {clock, native, server, sensors} = session({answers});
  sensors.ensure({apiBase: API, credential: CREDENTIAL});
  await flush();
  native.pending.push(second(1), second(2), second(3));
  for (let i = 0; i < S.QUEUE_LIMIT + 5; i++) await clock.advance(S.BATCH_MS);
  assert.equal(sensors.queue.length, S.QUEUE_LIMIT, 'bounded');
  assert.equal(sensors.dropped, 5);
  answers.length = 0; // the server answers again
  await clock.advance(S.BATCH_MS);
  const back = server.requests.at(-1).body;
  assert.equal(back.batches.length, S.SEND_MAX_BATCHES);
  // The tick that sends also queued one more batch, pushing a sixth out.
  assert.equal(back.batches[0].dropped, 6, 'the server is told how many were lost');
  assert.deepEqual(back.batches.map(b => b.seq), [...back.batches.map(b => b.seq)].sort((a, b) => a - b), 'in sequence order');
  assert.equal(sensors.queue.length, S.QUEUE_LIMIT - S.SEND_MAX_BATCHES);
  assert.equal(sensors.dropped, 0);
});

test('server answers: 409 drops the batch, 404 (older server) and 401/403 stop sending; 5xx keeps it', async () => {
  const a = session({answers: [503]});
  a.sensors.ensure({apiBase: API, credential: CREDENTIAL});
  await a.clock.advance(S.BATCH_MS);
  assert.equal(a.sensors.queue.length, 1, 'kept for a retry');
  assert.equal(a.sensors.running, true);

  const b = session({answers: [409]});
  b.sensors.ensure({apiBase: API, credential: CREDENTIAL});
  await b.clock.advance(S.BATCH_MS);
  assert.equal(b.sensors.queue.length, 0);
  assert.equal(b.sensors.running, true);

  for (const [status, reason] of [[404, 'unsupported'], [401, 'unauthorized'], [403, 'refused']]) {
    const c = session({answers: [status]});
    c.sensors.ensure({apiBase: API, credential: CREDENTIAL});
    await flush();
    await c.clock.advance(S.BATCH_MS);
    assert.equal(c.sensors.running, false, `${status} stops`);
    assert.equal(c.sensors.status.reason, reason);
    assert.equal(c.native.stopped, 1, 'the sensors are released');
    assert.equal(c.clock.timers.size, 0, 'no timer left');
    assert.equal(c.sensors.ensure({apiBase: API, credential: CREDENTIAL}), status !== 404, '404: not again for this pairing');
  }
});

test('a phone without the native module still reports, honestly, that it has no sensors', async () => {
  const clock = fakeClock();
  const server = fakeServer();
  const sensors = new S.PhoneSensorSession({native: null, fetch: server.fetch, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, now: clock.now});
  sensors.ensure({apiBase: API, credential: CREDENTIAL});
  await clock.advance(S.BATCH_MS);
  assert.deepEqual(plain(server.requests[0].body.sensors), {accelerometer: false, gyroscope: false, proximity: false, light: false, magnetometer: false});
});

test('stop releases the sensors and the timer at once; nothing is read or sent after it', async () => {
  const {clock, native, server, sensors} = session();
  sensors.ensure({apiBase: API, credential: CREDENTIAL});
  await flush();
  sensors.stop('paused');
  await flush();
  assert.equal(native.stopped, 1);
  assert.equal(clock.timers.size, 0);
  native.pending.push(second(1));
  await clock.advance(S.BATCH_MS * 4);
  assert.equal(server.requests.length, 0);
  assert.equal(sensors.status.state, 'off');
  assert.equal(sensors.status.reason, 'paused');
});

// ---------------------------------------------------------------- lifecycle (PhoneSession)

function loadPhoneSession(fetch, timers) {
  return run(PHONE_SOURCE, {'react-native-fs': {}, 'react-native': {NativeModules: {}}}, {
    URL, console, fetch, AbortController,
    // The loop's own timers only (0.7 s first, then 3-7 s): not its 15 s request timeout or 60 s watchdog.
    setTimeout: (fn, ms) => { if (ms <= 7000) timers.push(fn); return timers.length + 1000; }, clearTimeout: () => {},
  });
}

function fakeSensors() {
  const calls = [];
  return {calls, ensure: options => { calls.push(['ensure', options.credential.device_credential_id]); return true; }, stop: reason => calls.push(['stop', reason])};
}

test('lifecycle: on while the server says the exam runs; off at pause, at the end, on revocation and on a consent problem', async () => {
  const statuses = [
    {desired: 'READY', observed: 'READY', may_capture: false, camera_enabled: true, sensors_enabled: false},
    {desired: 'IN_EXAM', observed: 'IN_EXAM', may_capture: true, camera_enabled: true, sensors_enabled: true},
    {desired: 'PAUSED', observed: 'PAUSED', may_capture: false, camera_enabled: true, sensors_enabled: false},
    {desired: 'IN_EXAM', observed: 'IN_EXAM', may_capture: false, camera_enabled: true, storage_configured: false, sensors_enabled: true},
    {desired: 'IN_EXAM', observed: 'IN_EXAM', may_capture: false, camera_enabled: true, consent: {snapshot: false, live_video: false, sensors: true}, sensors_enabled: true},
    {desired: 'ENDED', observed: 'ENDED', may_capture: false, camera_enabled: true},
  ];
  const timers = [];
  const fetch = async url => (url.endsWith('phone-status') ? {ok: true, status: 200, json: async () => statuses.shift()} : {ok: true, status: 201, json: async () => ({})});
  const {PhoneSession} = loadPhoneSession(fetch, timers);
  const sensors = fakeSensors();
  const media = {ensure: () => true, stop: () => {}};
  const service = new PhoneSession();
  const terminal = [];
  service.start({apiBase: API, credential: CREDENTIAL, cameraRef: {current: null}, media, sensors, onStatus: () => {}, onTerminal: m => terminal.push(m), onConsent: () => {}});
  for (let i = 0; i < 6; i++) await timers.shift()();
  assert.deepEqual(plain(sensors.calls), [
    ['stop', 'not_enabled'], // before the exam: nothing is read
    ['ensure', 'device-1'], // the exam runs
    ['stop', 'paused'], // paused
    ['ensure', 'device-1'], // resumed, even without snapshot storage
    ['stop', 'consent'], // a consent problem stops everything
    ['stop', 'ended'], // the end
  ]);
  assert.equal(terminal.length, 1);

  // Revoked pairing: the status loop ends sharing and the sensors with it.
  const timers2 = [];
  const revoked = loadPhoneSession(async () => ({ok: false, status: 401, json: async () => ({})}), timers2);
  const sensors2 = fakeSensors();
  const service2 = new revoked.PhoneSession();
  service2.start({apiBase: API, credential: CREDENTIAL, cameraRef: {current: null}, sensors: sensors2, onStatus: () => {}, onTerminal: () => {}});
  await timers2.shift()();
  assert.deepEqual(plain(sensors2.calls), [['stop', 'ended']]);
});

test('the app wires telemetry like live video: reset on stop, unpair and consent pauses; the consent notice is fetched for sensors', () => {
  const app = fs.readFileSync(require.resolve('../App.js'), 'utf8');
  assert.match(app, /new PhoneSensorSession\(/);
  assert.match(app, /sensors: ?sensorsRef\.current/);
  const stopFn = /function stop\(next = 'disconnected', reason = ''\) \{([\s\S]*?)\n  \}/.exec(app)[1];
  assert.match(stopFn, /sensorsRef\.current\.reset\(\)/, 'stop sharing, unpair and leaving the app forget the pairing\'s telemetry');
  const pause = /function pauseForConsent\(issue\) \{([\s\S]*?)\n  \}/.exec(app)[1];
  assert.match(pause, /sensorsRef\.current\.stop\('consent'\)/);
  const consent = fs.readFileSync(require.resolve('../src/services/Consent.js'), 'utf8');
  assert.match(consent, /PHONE_CAPABILITIES = Object\.freeze\(\['live_video', 'snapshot', 'sensors'\]\)/);
});

test('docs and screens say what the sensors collect: no claim that no movement data is collected', () => {
  const files = ['../docs/SETUP.md', '../README.md', '../docs/play-console-declarations.md', '../src/screens/HelpScreen.js', '../src/screens/PairScreen.js'];
  for (const file of files) {
    const text = fs.readFileSync(require.resolve(file), 'utf8');
    assert.doesNotMatch(text, /no (audio or )?(movement|motion) data/i, file);
    assert.doesNotMatch(text, /motion data (is )?never (sent|leaves)|never leaves the phone/i, file);
  }
  const setup = fs.readFileSync(require.resolve('../docs/SETUP.md'), 'utf8');
  for (const phrase of [/accelerometer/, /gyroscope/, /proximity/, /light/, /magnetometer/, /per second/i, /No location/, /50 Hz/]) assert.match(setup, phrase);
  const play = fs.readFileSync(require.resolve('../docs/play-console-declarations.md'), 'utf8');
  assert.match(play, /HIGH_SAMPLING_RATE_SENSORS/);
  const manifest = fs.readFileSync(require.resolve('../android/app/src/main/AndroidManifest.xml'), 'utf8');
  assert.doesNotMatch(manifest, /<uses-permission android:name="android\.permission\.HIGH_SAMPLING_RATE_SENSORS"/);
  assert.doesNotMatch(manifest, /BODY_SENSORS|ACCESS_FINE_LOCATION|ACCESS_COARSE_LOCATION/);
});
