const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const babel = require('@babel/core');

const SOURCE = babel.transformSync(fs.readFileSync(require.resolve('../src/services/PhoneSession.js'), 'utf8'), {babelrc: false, configFile: false, plugins: ['@babel/plugin-transform-modules-commonjs']}).code;

function fakeClock() {
  const timers = new Map();
  let next = 0;
  return {
    timers,
    setTimeout: (fn, ms) => { timers.set(++next, {fn, ms}); return next; },
    clearTimeout: id => { timers.delete(id); },
    pending: ms => [...timers.values()].filter(t => t.ms === ms),
    fire(ms) {
      for (const [id, t] of timers) if (t.ms === ms) { timers.delete(id); return t.fn(); }
      throw new Error(`no pending ${ms} ms timer`);
    },
    // Fire the scheduled capture loop (initial 700 ms or randomized cadence).
    fireLoop(module) {
      for (const [id, t] of timers) {
        if (t.ms === module.FIRST_CAPTURE_MS || (t.ms >= module.CADENCE_MIN_MS && t.ms <= module.CADENCE_MAX_MS)) { timers.delete(id); return t.fn(); }
      }
      throw new Error('no pending capture loop timer');
    },
  };
}
const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)); };

function load({fetch, clock = fakeClock(), fsMock = {}, prepareImage = async () => ({path: '/cache/prepared.jpg'})} = {}) {
  const module = {exports: {}};
  const deleted = [];
  const rnfs = {stat: async () => ({size: 100}), hash: async () => 'a'.repeat(64), readFile: async () => 'base64', unlink: async p => { deleted.push(p); }, ...fsMock};
  const mocks = {'react-native-fs': rnfs, 'react-native': {NativeModules: {EvidenceImage: {prepareImage}}}};
  vm.runInNewContext(SOURCE, {module, exports: module.exports, require: name => mocks[name], console, URL, AbortController, fetch, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout});
  return {...module.exports, clock, deleted};
}

const SESSION = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
const credential = {session_id: SESSION, device_credential_id: 'device', refresh_token: 'private'};
const json = (status, body) => ({ok: status >= 200 && status < 300, status, json: async () => body});
const capturing = json(200, {desired: 'IN_EXAM', observed: 'IN_EXAM', may_capture: true, camera_enabled: true});
const storedReply = json(201, {stored: true, asset_id: 'asset', received_at: 'now'});

function startSession(m, {camera, statuses = [], notices = []} = {}) {
  const service = new m.PhoneSession();
  service.start({apiBase: 'https://exams.example', credential, cameraRef: {current: camera}, onStatus: s => statuses.push(s), onTerminal: n => notices.push(n)});
  return {service, statuses, notices};
}

test('capture delay is uniformly random within 3-7 s and averages about 5 s', () => {
  const m = load({fetch: async () => capturing});
  assert.equal(m.nextCaptureDelay(() => 0), 3000);
  assert.equal(m.nextCaptureDelay(() => 1), 7000);
  assert.equal(m.nextCaptureDelay(() => 0.5), 5000);
  assert.equal(m.nextCaptureDelay(() => NaN), 3000);
  let total = 0;
  const samples = 5000;
  for (let i = 0; i < samples; i++) {
    const delay = m.nextCaptureDelay();
    assert.ok(delay >= 3000 && delay <= 7000, `delay ${delay} out of bounds`);
    total += delay;
  }
  assert.ok(Math.abs(total / samples - 5000) < 150, `mean ${total / samples}`);
  // Longest delay plus one slow camera step stays under the server's 20 s stale threshold.
  assert.ok(m.CADENCE_MAX_MS + m.STEP_TIMEOUT_MS < 20000);
});

test('the loop reschedules itself with a randomized delay, not a fixed 5 s', async () => {
  const m = load({fetch: async url => (url.endsWith('phone-status') ? capturing : storedReply)});
  const {service, statuses} = startSession(m, {camera: {capture: async () => ({uri: 'file:///cache/original.jpg'})}});
  const delays = [];
  for (const r of [0.1, 0.9]) {
    service.random = () => r;
    await m.clock.fireLoop(m);
    await flush();
    assert.equal(statuses.at(-1).state, 'stored');
    const loopTimers = [...m.clock.timers.values()].filter(t => t.ms >= m.CADENCE_MIN_MS && t.ms <= m.CADENCE_MAX_MS);
    assert.equal(loopTimers.length, 1);
    delays.push(loopTimers[0].ms);
  }
  assert.deepEqual(delays, [3400, 6600]);
  service.stop();
});

test('a capture that never settles times out, reports an error and keeps the camera mounted', async () => {
  let finish;
  const m = load({fetch: async () => capturing});
  const {service, statuses} = startSession(m, {camera: {capture: () => new Promise(resolve => { finish = resolve; })}});
  const iteration = m.clock.fireLoop(m);
  await flush();
  assert.equal(m.clock.pending(m.STEP_TIMEOUT_MS).length, 1, 'capture must be guarded by a timeout');
  m.clock.fire(m.STEP_TIMEOUT_MS);
  await iteration;
  const last = statuses.at(-1);
  assert.equal(last.state, 'error');
  assert.match(last.message, /camera did not respond/i);
  assert.equal(last.captureAllowed, true);
  assert.equal(m.clock.pending(m.WATCHDOG_MS).length, 0, 'watchdog is cleared after the iteration');
  assert.ok([...m.clock.timers.values()].some(t => t.ms >= m.CADENCE_MIN_MS && t.ms <= m.CADENCE_MAX_MS), 'loop continues');
  // An image that arrives after the timeout is deleted, never uploaded.
  finish({uri: 'file:///cache/late.jpg'});
  await flush();
  assert.deepEqual(m.deleted, ['/cache/late.jpg']);
  service.stop();
});

test('image preparation is guarded by a timeout', async () => {
  const m = load({fetch: async () => capturing, prepareImage: () => new Promise(() => {})});
  const {service, statuses} = startSession(m, {camera: {capture: async () => ({uri: 'file:///cache/original.jpg'})}});
  const iteration = m.clock.fireLoop(m);
  await flush();
  m.clock.fire(m.STEP_TIMEOUT_MS);
  await iteration;
  assert.equal(statuses.at(-1).state, 'error');
  assert.match(statuses.at(-1).message, /prepared in time/);
  assert.deepEqual(m.deleted, ['/cache/original.jpg']);
  service.stop();
});

test('the watchdog restarts a stalled loop', async () => {
  const m = load({fetch: () => new Promise(() => {})});
  const {service, statuses} = startSession(m, {camera: {capture: async () => ({uri: 'file:///x.jpg'})}});
  m.clock.fireLoop(m);
  await flush();
  const generation = service.generation;
  m.clock.fire(m.WATCHDOG_MS);
  assert.equal(statuses.at(-2).state, 'error');
  assert.match(statuses.at(-2).message, /restarting/);
  assert.equal(statuses.at(-1).state, 'starting');
  assert.ok(service.generation > generation);
  assert.equal(m.clock.pending(m.FIRST_CAPTURE_MS).length, 1, 'a fresh loop is scheduled');
  service.stop();
});

test('a missing camera becomes an error instead of "Starting" forever', async () => {
  const m = load({fetch: async () => capturing});
  const {service, statuses} = startSession(m, {camera: null});
  for (let i = 0; i < m.CAMERA_WAIT_LIMIT; i++) { await m.clock.fireLoop(m); await flush(); }
  assert.equal(statuses.at(-2).state, 'starting');
  assert.equal(statuses.at(-2).captureAllowed, true, 'camera is mounted while waiting for it');
  assert.equal(statuses.at(-1).state, 'error');
  assert.match(statuses.at(-1).message, /camera did not start/);
  service.stop();
});

test('transient network errors keep the camera mounted and show reconnecting, then error', async () => {
  let online = true;
  const m = load({fetch: async url => { if (!online) throw new TypeError('Network request failed'); return url.endsWith('phone-status') ? capturing : storedReply; }});
  const {service, statuses, notices} = startSession(m, {camera: {capture: async () => ({uri: 'file:///cache/o.jpg'})}});
  await m.clock.fireLoop(m); await flush();
  assert.equal(statuses.at(-1).state, 'stored');
  assert.equal(statuses.at(-1).connection, 'connected');
  online = false;
  await m.clock.fireLoop(m); await flush();
  assert.equal(statuses.at(-1).state, 'reconnecting');
  assert.equal(statuses.at(-1).connection, 'reconnecting');
  assert.equal(statuses.at(-1).captureAllowed, true);
  for (let i = 1; i < m.SERVER_ERROR_LIMIT; i++) { await m.clock.fireLoop(m); await flush(); }
  assert.equal(statuses.at(-1).connection, 'error');
  assert.equal(statuses.at(-1).captureAllowed, true);
  online = true;
  await m.clock.fireLoop(m); await flush();
  assert.equal(statuses.at(-1).state, 'stored');
  assert.equal(statuses.at(-1).connection, 'connected');
  assert.deepEqual(notices, []);
  service.stop();
});

test('revocation stops sharing; policy changes unmount the camera', async () => {
  let reply = capturing;
  const m = load({fetch: async () => reply});
  const {service, statuses, notices} = startSession(m, {camera: {capture: async () => ({uri: 'file:///cache/o.jpg'})}});
  reply = json(200, {desired: 'PAUSED', observed: 'PAUSED', may_capture: false, camera_enabled: true});
  await m.clock.fireLoop(m); await flush();
  assert.equal(statuses.at(-1).state, 'waiting');
  assert.equal(statuses.at(-1).captureAllowed, false);
  reply = json(401, {});
  await m.clock.fireLoop(m); await flush();
  assert.match(notices[0], /no longer authorized/);
  assert.equal([...m.clock.timers.values()].length, 0, 'nothing is scheduled after revocation');
  service.stop();
});

test('unpair posts to phone-unpair with the device credential headers', async () => {
  const requests = [];
  const m = load({fetch: async (url, init) => { requests.push({url, init}); return {ok: true, status: 204}; }});
  assert.equal(await m.unpairPhone('https://exams.example', credential), 'unpaired');
  assert.equal(requests[0].url, `https://exams.example/api/v1/sessions/${SESSION}/phone-unpair`);
  assert.equal(requests[0].init.method, 'POST');
  assert.equal(requests[0].init.headers.authorization, 'Bearer private');
  assert.equal(requests[0].init.headers['x-device-credential-id'], 'device');
  assert.equal(m.clock.timers.size, 0, 'timeout is cleared');
});

test('unpair tolerates older servers, network errors and slow servers', async () => {
  assert.equal(await load({fetch: async () => ({ok: false, status: 404})}).unpairPhone('https://exams.example', credential), 'unsupported');
  assert.equal(await load({fetch: async () => { throw new TypeError('Network request failed'); }}).unpairPhone('https://exams.example', credential), 'failed');
  assert.equal(await load({fetch: async () => { throw new Error('must not call'); }}).unpairPhone('https://exams.example', null), 'skipped');
  let aborted = false;
  const slow = load({fetch: (url, init) => new Promise(() => { init.signal.addEventListener('abort', () => { aborted = true; }); })});
  const result = slow.unpairPhone('https://exams.example', credential);
  assert.deepEqual(slow.clock.pending(2000).length, 1, 'unpair waits at most 2 s');
  slow.clock.fire(2000);
  assert.equal(await result, 'failed');
  assert.equal(aborted, true);
});

test('pairing errors map server status codes to clear messages', () => {
  const m = load({fetch: async () => capturing});
  assert.match(m.pairingErrorMessage(409, {code: 'CONFLICT', error: 'replay'}), /already used/);
  assert.match(m.pairingErrorMessage(409, {code: 'CONFLICT', error: 'ended sessions cannot pair devices'}), /already ended/);
  assert.match(m.pairingErrorMessage(409, {}), /already used, or the exam session has ended/);
  assert.match(m.pairingErrorMessage(429, {}), /Too many pairing attempts/);
  assert.match(m.pairingErrorMessage(404, {}), /not found on this server/);
  assert.match(m.pairingErrorMessage(400, {}), /expected format/);
  assert.match(m.pairingErrorMessage(401, {}), /invalid, expired/);
  assert.match(m.pairingErrorMessage(503, {}), /unavailable right now/);
});

test('pairing normalizes the session UUID and surfaces mapped errors', async () => {
  const requests = [];
  const upper = SESSION.toUpperCase();
  const m = load({fetch: async (url, init) => { requests.push({url, init}); return json(201, {session_id: SESSION, device_credential_id: 'd', refresh_token: 'r', kind: 'phone', can_register_agent: false}); }});
  const result = await m.pairPhone('https://exams.example', `  ${upper} `, ' code ');
  assert.equal(result.session_id, SESSION);
  assert.equal(requests[0].url, `https://exams.example/api/v1/sessions/${SESSION}/phone-pair`);
  assert.equal(JSON.parse(requests[0].init.body).token, 'code');
  await assert.rejects(m.pairPhone('https://exams.example', 'not-a-uuid', 'code'), /session ID/);
  const ended = load({fetch: async () => json(409, {code: 'CONFLICT', error: 'ended sessions cannot pair devices'})});
  await assert.rejects(ended.pairPhone('https://exams.example', SESSION, 'code'), /already ended/);
});

test('server addresses get https:// added and never surface a raw "Invalid URL"', () => {
  const m = load({fetch: async () => capturing});
  assert.equal(m.normalizeApiBase('exams.example'), 'https://exams.example');
  assert.equal(m.normalizeApiBase(' exams.example:8443/ '), 'https://exams.example:8443');
  assert.equal(m.normalizeApiBase('HTTPS://Exams.Example'), 'https://exams.example');
  assert.throws(() => m.normalizeApiBase('http://exams.example'), /must use https/);
  assert.throws(() => m.normalizeApiBase('http://10.0.2.2:8080'), /must use https/);
  assert.equal(m.normalizeApiBase('http://10.0.2.2:8080', true), 'http://10.0.2.2:8080');
  for (const bad of ['', 'exams example', 'https://', 'ftp://exams.example']) {
    assert.throws(() => m.normalizeApiBase(bad), error => !/Invalid URL/.test(error.message) && /exam server address/.test(error.message), bad);
  }
});

test('exam state is derived from the server status and reported with each status', async () => {
  const m = load({fetch: async () => json(200, {desired: 'PAUSED', observed: 'IN_EXAM', may_capture: false, camera_enabled: true})});
  assert.equal(m.examState({desired: 'ENDED'}), 'ended');
  assert.equal(m.examState({desired: 'PAUSED', observed: 'IN_EXAM'}), 'paused');
  assert.equal(m.examState({desired: 'IN_EXAM', observed: 'READY', may_capture: false}), 'in_progress');
  assert.equal(m.examState({desired: 'READY', observed: 'READY'}), 'waiting');
  assert.equal(m.examState(), 'waiting');
  const {service, statuses} = startSession(m, {camera: {}});
  await m.clock.fireLoop(m);
  await flush();
  assert.equal(statuses.at(-1).exam, 'paused');
  assert.equal(statuses.at(-1).state, 'waiting');
  service.stop();
});

test('before the exam, live video stays on only while a pre-exam check asks for it', async () => {
  const run = async keep => {
    const statuses = [];
    const media = {stops: 0, stop() { this.stops++; }, ensure: () => assert.fail('READY must not start media from the loop')};
    const m = load({fetch: async () => json(200, {desired: 'READY', observed: 'READY', may_capture: false, camera_enabled: true})});
    const service = new m.PhoneSession();
    service.start({apiBase: 'https://exams.example', credential, cameraRef: {current: null}, media, keepMedia: () => keep,
      onStatus: s => statuses.push(s), onTerminal: () => assert.fail('must stay paired')});
    await m.clock.fireLoop(m);
    await flush();
    service.stop();
    return {stops: media.stops, last: statuses.at(-1)};
  };
  const kept = await run(true);
  assert.equal(kept.stops, 0);
  assert.equal(kept.last.captureAllowed, false);
  assert.match(kept.last.message, /Pre-exam check in progress/);
  const dropped = await run(false);
  assert.equal(dropped.stops, 1);
  assert.match(dropped.last.message, /Waiting for your invigilator/);
});
