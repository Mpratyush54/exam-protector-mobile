const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const babel = require('@babel/core');

const compile = file => babel.transformSync(fs.readFileSync(require.resolve(file), 'utf8'), {babelrc: false, configFile: false, plugins: ['@babel/plugin-transform-modules-commonjs']}).code;
const MEDIA_SOURCE = compile('../src/services/PhoneMediaSession.js');
const SESSION_SOURCE = compile('../src/services/PhoneSession.js');

function loadMedia() {
  const module = {exports: {}};
  vm.runInNewContext(MEDIA_SOURCE, {module, exports: module.exports, require: () => ({}), URL, AbortController, Promise, Date, setTimeout, clearTimeout, globalThis: {AbortController}});
  return module.exports;
}
const M = loadMedia();

function fakeClock(start = Date.parse('2026-11-28T10:00:00Z')) {
  const timers = new Map();
  let next = 0;
  const clock = {
    t: start, timers,
    now: () => clock.t,
    setTimeout: (fn, ms) => { timers.set(++next, {fn, ms, at: clock.t + ms}); return next; },
    clearTimeout: id => { timers.delete(id); },
    delays: () => [...timers.values()].map(t => t.ms).sort((a, b) => a - b),
    /** Advance time and run every timer that falls due (in order). */
    async advance(ms) {
      const until = clock.t + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        clock.t = due[1].at;
        await due[1].fn();
        await flush();
      }
      clock.t = until;
    },
  };
  return clock;
}
const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)); };

const SESSION = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
const credential = {session_id: SESSION, device_credential_id: 'device', refresh_token: 'private'};
const reply = (status, body = {}, headers = {}) => ({status, ok: status >= 200 && status < 300, json: async () => body, headers: {get: name => headers[name.toLowerCase()] ?? null}});
// The server's clock, as every HTTP server sends it: the token lifetime is read against it (#17).
const dated = clock => ({date: new Date(clock.t).toUTCString()});
const grant = (clock, token = 'token-1', ttlMs = 600000) => ({url: 'wss://media.example', token, room: 'exam-x', identity: 'id', sources: ['camera'], expires_at: new Date(clock.t + ttlMs).toISOString()});

function setup({replies = [], development = false} = {}) {
  const clock = fakeClock();
  const calls = {fetch: [], start: [], stop: 0, refresh: []};
  const queue = [...replies];
  let handler = null;
  const native = {
    start: async options => { calls.start.push(options); },
    stop: async () => { calls.stop++; },
    refreshToken: token => { calls.refresh.push(token); },
  };
  const fetch = async (url, init) => {
    calls.fetch.push({url, init});
    const next = queue.shift();
    if (typeof next === 'function') return next(clock);
    if (next instanceof Error) throw next;
    return next;
  };
  const media = new M.PhoneMediaSession({native, fetch, subscribe: h => { handler = h; return () => { handler = null; }; },
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, now: clock.now, development, AbortController});
  const changes = [];
  media.onChange = s => changes.push(s);
  return {clock, calls, media, queue, emit: e => handler?.(e), hasHandler: () => !!handler, changes};
}

test('a 200 grant starts native streaming after the camera handoff with the agreed options', async () => {
  const t = setup();
  t.queue.push(clock => reply(200, grant(clock)));
  assert.equal(t.media.ensure({apiBase: 'https://exams.example', credential}), true);
  await flush();
  assert.equal(t.calls.fetch[0].url, `https://exams.example/api/v1/sessions/${SESSION}/media/token`);
  assert.equal(t.calls.fetch[0].init.method, 'POST');
  assert.equal(t.calls.fetch[0].init.headers.authorization, 'Bearer private');
  assert.equal(t.calls.fetch[0].init.headers['x-device-credential-id'], 'device');
  assert.equal(t.media.status.mode, 'live');
  assert.equal(t.calls.start.length, 0, 'waits for the snapshot camera to be released');
  await t.clock.advance(M.CAMERA_HANDOFF_MS);
  assert.equal(t.calls.start.length, 1);
  assert.deepEqual({...t.calls.start[0]}, {url: 'wss://media.example', token: 'token-1', preferDual: true, backResolution: '1280x720', frontResolution: '640x480', fps: 15});
  assert.equal(t.media.ensure({apiBase: 'https://exams.example', credential}), true, 'live video keeps owning the camera');
  assert.equal(t.calls.fetch.length, 1, 'no second token request while live');

  t.emit({type: 'state', state: 'connected'});
  t.emit({type: 'cameraMode', mode: 'back-only-switching'});
  assert.equal(t.media.status.state, 'connected');
  assert.equal(t.media.status.cameraMode, 'back-only-switching');
  assert.equal(t.media.status.camera, 'back');
  t.emit({type: 'glance', camera: 'front'});
  assert.equal(t.media.status.camera, 'front');
  t.emit({type: 'glance', camera: 'back'});
  assert.equal(t.media.status.camera, 'back');
});

test('the token is refreshed two minutes before it expires and passed to the native module', async () => {
  const t = setup();
  t.queue.push(clock => reply(200, grant(clock, 'token-1', 600000), dated(clock)));
  t.media.ensure({apiBase: 'https://exams.example', credential});
  await flush();
  await t.clock.advance(M.CAMERA_HANDOFF_MS);
  assert.deepEqual(t.clock.delays(), [600000 - M.REFRESH_LEAD_MS], 'one refresh timer, 8 minutes after issue');
  const started = Date.parse('2026-11-28T10:00:00Z');
  t.queue.push(clock => reply(200, grant(clock, 'token-2', 600000), dated(clock)));
  await t.clock.advance(480000 - M.CAMERA_HANDOFF_MS - 1);
  assert.equal(t.calls.refresh.length, 0, 'not refreshed early');
  await t.clock.advance(1);
  assert.equal(t.clock.t - started, 480000);
  assert.deepEqual(t.calls.refresh, ['token-2']);
  assert.equal(t.calls.stop, 0, 'refresh never interrupts the stream');
  // The next refresh is scheduled from the new expiry.
  assert.deepEqual(t.clock.delays(), [480000]);
  t.queue.push(clock => reply(200, grant(clock, 'token-3', 600000), dated(clock)));
  await t.clock.advance(480000);
  assert.deepEqual(t.calls.refresh, ['token-2', 'token-3']);
});

test('a short-lived token is refreshed after the minimum delay, and failed refreshes retry without stopping', async () => {
  const t = setup();
  t.queue.push(clock => reply(200, grant(clock, 'token-1', 60000)));
  t.media.ensure({apiBase: 'https://exams.example', credential});
  await flush();
  assert.ok(t.clock.delays().includes(M.MIN_REFRESH_DELAY_MS));
  await t.clock.advance(M.CAMERA_HANDOFF_MS);
  t.queue.push(reply(409, {error: 'paused'}));
  await t.clock.advance(M.MIN_REFRESH_DELAY_MS);
  assert.deepEqual(t.calls.refresh, []);
  assert.equal(t.media.status.mode, 'live');
  assert.equal(t.calls.stop, 0);
  assert.deepEqual(t.clock.delays(), [M.REFRESH_RETRY_MS]);
  t.queue.push(new TypeError('Network request failed'));
  await t.clock.advance(M.REFRESH_RETRY_MS);
  assert.deepEqual(t.clock.delays(), [M.REFRESH_RETRY_MS]);
  t.queue.push(clock => reply(200, grant(clock, 'token-2')));
  await t.clock.advance(M.REFRESH_RETRY_MS);
  assert.deepEqual(t.calls.refresh, ['token-2']);
});

for (const [status, reason] of [[409, 'not_allowed'], [503, 'not_configured']]) {
  test(`a ${status} reply falls back to snapshots and live video is retried later`, async () => {
    const t = setup();
    t.queue.push(reply(status, {error: 'no'}));
    assert.equal(t.media.ensure({apiBase: 'https://exams.example', credential}), true);
    await flush();
    assert.equal(t.media.status.mode, 'fallback');
    assert.equal(t.media.status.reason, reason);
    assert.equal(t.calls.start.length, 0);
    assert.equal(t.media.ensure({apiBase: 'https://exams.example', credential}), false, 'snapshot loop captures');
    await t.clock.advance(M.LIVE_RETRY_MS - 1);
    assert.equal(t.media.ensure({apiBase: 'https://exams.example', credential}), false);
    assert.equal(t.calls.fetch.length, 1);
    await t.clock.advance(1);
    t.queue.push(clock => reply(200, grant(clock)));
    assert.equal(t.media.ensure({apiBase: 'https://exams.example', credential}), true);
    await flush();
    assert.equal(t.calls.fetch.length, 2);
    assert.equal(t.media.status.mode, 'live');
  });
}

test('network errors, invalid grants and native failures fall back to snapshots', async () => {
  let t = setup();
  t.queue.push(new TypeError('Network request failed'));
  t.media.ensure({apiBase: 'https://exams.example', credential});
  await flush();
  assert.equal(t.media.status.mode, 'fallback');
  assert.equal(t.media.status.reason, 'network');

  t = setup();
  t.queue.push(clock => reply(200, {...grant(clock), url: 'ws://media.example'}));
  t.media.ensure({apiBase: 'https://exams.example', credential});
  await flush();
  assert.equal(t.media.status.reason, 'invalid_grant', 'unencrypted media URLs are refused');

  t = setup({development: true});
  t.queue.push(clock => reply(200, {...grant(clock), url: 'ws://10.0.2.2:27880'}));
  t.media.ensure({apiBase: 'http://10.0.2.2:8080', credential});
  await flush();
  assert.equal(t.media.status.mode, 'live', 'local ws:// only in development');

  t = setup();
  t.queue.push(clock => reply(200, grant(clock)));
  t.media.ensure({apiBase: 'https://exams.example', credential});
  await flush();
  await t.clock.advance(M.CAMERA_HANDOFF_MS);
  t.emit({type: 'error', code: 'CONNECTION_LOST', fatal: false});
  assert.equal(t.media.status.mode, 'live', 'non-fatal errors keep streaming');
  t.emit({type: 'error', code: 'CAMERA_UNAVAILABLE', fatal: true});
  await flush();
  assert.equal(t.media.status.mode, 'fallback');
  assert.equal(t.media.status.reason, 'CAMERA_UNAVAILABLE');
  assert.equal(t.calls.stop, 1, 'native resources are released');
  assert.deepEqual(t.clock.delays(), [], 'refresh timer cleared');
  assert.equal(t.hasHandler(), false, 'native events unsubscribed');

  t = setup();
  t.queue.push(clock => reply(200, grant(clock)));
  t.media.native.start = async () => { const e = new Error('nope'); e.code = 'BACKGROUND'; throw e; };
  t.media.ensure({apiBase: 'https://exams.example', credential});
  await flush();
  await t.clock.advance(M.CAMERA_HANDOFF_MS);
  assert.equal(t.media.status.mode, 'fallback');
  assert.equal(t.media.status.reason, 'BACKGROUND');
});

test('stop on leave: stops native streaming, clears timers and ignores late replies and events', async () => {
  const t = setup();
  t.queue.push(clock => reply(200, grant(clock)));
  t.media.ensure({apiBase: 'https://exams.example', credential});
  await flush();
  await t.clock.advance(M.CAMERA_HANDOFF_MS);
  t.media.stop('background');
  await flush();
  assert.equal(t.calls.stop, 1);
  assert.equal(t.media.status.mode, 'off');
  assert.deepEqual(t.clock.delays(), []);
  t.emit({type: 'state', state: 'connected'});
  assert.equal(t.media.status.mode, 'off');

  // A token reply that arrives after leaving never starts the cameras.
  let resolve;
  const late = setup();
  late.queue.push(() => new Promise(r => { resolve = r; }));
  late.media.ensure({apiBase: 'https://exams.example', credential});
  await flush();
  late.media.stop('background');
  resolve(reply(200, grant(late.clock)));
  await flush();
  await late.clock.advance(M.CAMERA_HANDOFF_MS * 2);
  assert.equal(late.calls.start.length, 0);
  assert.equal(late.calls.stop, 0, 'nothing was started');
  assert.equal(late.media.status.mode, 'off');

  // Stopping between the grant and the camera handoff also never starts the cameras.
  const handoff = setup();
  handoff.queue.push(clock => reply(200, grant(clock)));
  handoff.media.ensure({apiBase: 'https://exams.example', credential});
  await flush();
  handoff.media.stop('paused');
  await handoff.clock.advance(M.CAMERA_HANDOFF_MS);
  assert.equal(handoff.calls.start.length, 0);
});

test('without the native module live video is never attempted', () => {
  const media = new M.PhoneMediaSession({native: null, fetch: async () => assert.fail('no request')});
  assert.equal(media.ensure({apiBase: 'https://exams.example', credential}), false);
});

// ---------------------------------------------------------------- integration with the snapshot loop

function loadSession({fetch, timers}) {
  const module = {exports: {}};
  const mocks = {'react-native-fs': {unlink: async () => {}}, 'react-native': {NativeModules: {EvidenceImage: {prepareImage: async () => assert.fail('no snapshot while live')}}}};
  vm.runInNewContext(SESSION_SOURCE, {module, exports: module.exports, require: name => mocks[name], console, URL, AbortController, fetch,
    setTimeout: (fn, ms) => { timers.push({fn, ms}); return timers.length; }, clearTimeout: () => {}});
  return module.exports;
}
// Run the next scheduled capture loop (first 700 ms delay or the 3-7 s cadence).
async function fireLoop(timers) {
  const index = timers.findIndex(t => t.ms === 700 || (t.ms >= 3000 && t.ms <= 7000));
  assert.ok(index >= 0, 'a capture loop is scheduled');
  const [timer] = timers.splice(index, 1);
  await timer.fn();
}
const statusReply = body => ({ok: true, status: 200, json: async () => body});

test('the snapshot loop takes no snapshots while live video owns the camera, and stops it on pause and end', async () => {
  const timers = [];
  const replies = [
    statusReply({desired: 'IN_EXAM', observed: 'IN_EXAM', may_capture: true, camera_enabled: true}),
    statusReply({desired: 'PAUSED', observed: 'PAUSED', may_capture: false, camera_enabled: true}),
    statusReply({desired: 'ENDED', observed: 'ENDED', may_capture: false, camera_enabled: true}),
  ];
  const {PhoneSession} = loadSession({fetch: async () => replies.shift(), timers});
  const media = {calls: [], ensure(args) { this.calls.push(['ensure', args.credential.session_id]); return true; }, stop(reason) { this.calls.push(['stop', reason]); }};
  const statuses = [];
  const notices = [];
  let captures = 0;
  const service = new PhoneSession();
  service.start({apiBase: 'https://exams.example', credential, media, cameraRef: {current: {capture: async () => { captures++; }}}, onStatus: s => statuses.push(s), onTerminal: n => notices.push(n)});
  await fireLoop(timers);
  assert.equal(captures, 0);
  assert.equal(statuses.at(-1).state, 'live');
  assert.equal(statuses.at(-1).captureAllowed, true);
  assert.deepEqual(media.calls, [['ensure', SESSION]]);
  await fireLoop(timers);
  assert.deepEqual(media.calls.at(-1), ['stop', 'paused']);
  await fireLoop(timers);
  assert.deepEqual(media.calls.at(-1), ['stop', 'ended']);
  assert.match(notices[0], /ended/);
});

test('when live video falls back, the same loop captures snapshots again', async () => {
  const timers = [];
  const capturing = () => statusReply({desired: 'IN_EXAM', observed: 'IN_EXAM', may_capture: true, camera_enabled: true});
  const {PhoneSession} = loadSession({fetch: async () => capturing(), timers});
  let owns = true;
  const media = {ensure: () => owns, stop: () => {}};
  let captures = 0;
  const service = new PhoneSession();
  service.start({apiBase: 'https://exams.example', credential, media, cameraRef: {current: {capture: async () => { captures++; throw new Error('camera busy'); }}}, onStatus: () => {}, onTerminal: () => assert.fail('stays paired')});
  await fireLoop(timers);
  assert.equal(captures, 0);
  owns = false;
  await fireLoop(timers);
  assert.equal(captures, 1);
  service.stop();
});

test('published and liveSince follow the back camera track; a check waits for them', async () => {
  const t = setup();
  t.queue.push(clock => reply(200, grant(clock)));
  t.media.ensure({apiBase: 'https://exams.example', credential});
  await flush();
  await t.clock.advance(M.CAMERA_HANDOFF_MS);
  assert.equal(t.media.status.published, false);
  assert.equal(t.media.status.liveSince, 0);
  t.emit({type: 'state', state: 'connecting'});
  t.emit({type: 'trackPublished', name: 'phone-back', sid: 'TR_1'});
  assert.equal(t.media.status.published, true);
  assert.equal(t.media.status.liveSince, 0, 'not connected yet');
  t.emit({type: 'state', state: 'connected'});
  const since = t.media.status.liveSince;
  assert.equal(since, t.clock.t);
  await t.clock.advance(1000);
  t.emit({type: 'state', state: 'connected'});
  assert.equal(t.media.status.liveSince, since, 'a repeated connected keeps the first time');
  t.emit({type: 'trackUnpublished', reason: 'CAMERA_STALLED', camera: 'phone-back'});
  assert.equal(t.media.status.published, false);
  t.emit({type: 'state', state: 'reconnecting'});
  assert.equal(t.media.status.liveSince, 0);
  t.emit({type: 'trackPublished', name: 'phone-back'});
  t.emit({type: 'state', state: 'connected'});
  assert.equal(t.media.status.published, true);
  assert.equal(t.media.status.liveSince, t.clock.t);
});

test('retryNow() skips the back-off after a refusal, but never a consent refusal', async () => {
  const t = setup();
  t.queue.push(reply(503, {error: 'not configured'}));
  t.media.ensure({apiBase: 'https://exams.example', credential, eager: true});
  await flush();
  assert.equal(t.media.status.mode, 'fallback');
  assert.equal(t.media.status.reason, 'not_configured');
  assert.equal(t.media.ensure({apiBase: 'https://exams.example', credential, eager: true}), false, 'backing off');
  assert.equal(t.media.retryNow(), true);
  t.queue.push(reply(503, {error: 'not configured'}));
  assert.equal(t.media.ensure({apiBase: 'https://exams.example', credential, eager: true}), true, 'retried at once');
  await flush();
  t.queue.push(reply(403, {code: 'CONSENT_REQUIRED', error: 'consent'}));
  t.media.retryNow();
  t.media.ensure({apiBase: 'https://exams.example', credential, eager: true});
  await flush();
  assert.equal(t.media.status.reason, 'consent_required');
  assert.equal(t.media.retryNow(), false);
});
