// Issue #18 (Phone-Proctor #149, items 2 and 3):
// 1. PhoneMediaSession reset its back-off on the native 'connected' event, so a
//    server that accepts live video and drops it at once was retried every 5 s
//    forever, each time asking for a media token. The back-off now resets only
//    after live video stayed connected for HEALTHY_LIVE_MS.
// 2. PhoneMediaService.stop() checked `pending` under the lock but called
//    stopService after releasing it: a start() in between could be stopped
//    before it called startForeground (the crash #17 meant to prevent).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const babel = require('@babel/core');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
function load(file) {
  const code = babel.transformSync(read(file), {babelrc: false, configFile: false, plugins: ['@babel/plugin-transform-modules-commonjs']}).code;
  const module_ = {exports: {}};
  vm.runInNewContext(code, {module: module_, exports: module_.exports, require: () => ({}), URL, AbortController, Promise, Date, Math, Number, String, console, setTimeout, clearTimeout, globalThis: {AbortController}});
  return module_.exports;
}
const M = load('src/services/PhoneMediaSession.js');
const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)); };

const credential = {session_id: '1b4e28ba-2fa1-11d2-883f-0016d3cca427', device_credential_id: 'device', refresh_token: 'private'};
const API = 'https://exams.example';
const reply = (status, body = {}, headers = {}) => ({status, ok: status >= 200 && status < 300, json: async () => body,
  headers: {get: name => headers[String(name).toLowerCase()] ?? null}});

function session() {
  const timers = new Map();
  let next = 0;
  const c = {
    t: Date.parse('2026-11-29T10:00:00Z'),
    setTimeout: (fn, ms) => { timers.set(++next, {fn, at: c.t + ms}); return next; },
    clearTimeout: id => { timers.delete(id); },
    async advance(ms) {
      const until = c.t + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, x]) => x.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        c.t = due[1].at;
        await due[1].fn();
        await flush();
      }
      c.t = until;
    },
  };
  const calls = {fetch: 0};
  let handler = null;
  const fetch = async () => {
    calls.fetch++;
    const grant = {url: 'wss://media.example', token: `t${calls.fetch}`, sources: ['camera'], expires_at: new Date(c.t + 600000).toISOString()};
    return reply(200, grant, {date: new Date(c.t).toUTCString()});
  };
  const native = {start: async () => {}, stop: async () => {}};
  const media = new M.PhoneMediaSession({native, fetch, subscribe: h => { handler = h; return () => { handler = null; }; },
    setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, now: () => c.t, AbortController});
  return {c, calls, media, emit: e => handler?.(e)};
}

/** Start live video and let the native session connect. */
async function goLive(t) {
  assert.equal(t.media.ensure({apiBase: API, credential, eager: true}), true);
  await flush();
  await t.c.advance(M.CAMERA_HANDOFF_MS);
  t.emit({type: 'state', state: 'connected'});
  assert.equal(t.media.status.state, 'connected');
}

/** Seconds from each drop to the next allowed try, polling ensure() every second. */
async function waitForRetry(t, eager = true) {
  const from = t.c.t;
  for (let s = 0; s < 120; s++) {
    if (t.media.status.mode !== 'fallback' || t.media.ensure({apiBase: API, credential, eager})) {
      // ensure() began a new try: undo nothing, the caller continues the session.
      return (t.c.t - from) / 1000;
    }
    await t.c.advance(1000);
  }
  throw new Error('never retried');
}

test('HEALTHY_LIVE_MS is at least 10 s', () => {
  assert.ok(M.HEALTHY_LIVE_MS >= 10000, String(M.HEALTHY_LIVE_MS));
});

for (const eager of [true, false]) {
  test(`a quick connect-then-disconnect loop backs off 5, 10, 20, 40, then 60 s (eager=${eager})`, async () => {
    const t = session();
    await goLive(t);
    const gaps = [];
    for (let i = 0; i < 6; i++) {
      await t.c.advance(1000);
      t.emit({type: 'state', state: 'disconnected'});
      assert.equal(t.media.status.mode, 'fallback');
      gaps.push(await waitForRetry(t, eager));
      await flush();
      await t.c.advance(M.CAMERA_HANDOFF_MS);
      t.emit({type: 'state', state: 'connected'});
    }
    assert.deepEqual(gaps, [5, 10, 20, 40, 60, 60]);
    assert.equal(t.calls.fetch, 7, 'one media token per try, not one every 5 s');
  });
}

test('live video that stayed connected for HEALTHY_LIVE_MS resets the back-off', async () => {
  const t = session();
  await goLive(t);
  for (let i = 0; i < 3; i++) {
    t.emit({type: 'state', state: 'disconnected'});
    await waitForRetry(t);
    await flush();
    await t.c.advance(M.CAMERA_HANDOFF_MS);
    t.emit({type: 'state', state: 'connected'});
  }
  assert.equal(t.media.failures, 3);
  await t.c.advance(M.HEALTHY_LIVE_MS);
  assert.equal(t.media.failures, 0, 'a healthy session starts the back-off over');
  t.emit({type: 'state', state: 'disconnected'});
  assert.equal(await waitForRetry(t), 5);
});

test('the healthy window restarts when the native session reconnects', async () => {
  const t = session();
  await goLive(t);
  t.emit({type: 'state', state: 'disconnected'});
  await waitForRetry(t);
  await flush();
  await t.c.advance(M.CAMERA_HANDOFF_MS);
  t.emit({type: 'state', state: 'connected'});
  assert.equal(t.media.failures, 1);
  await t.c.advance(M.HEALTHY_LIVE_MS - 2000);
  t.emit({type: 'state', state: 'reconnecting'});
  await t.c.advance(1000);
  t.emit({type: 'state', state: 'connected'});
  await t.c.advance(M.HEALTHY_LIVE_MS - 2000);
  assert.equal(t.media.failures, 1, 'never connected for HEALTHY_LIVE_MS in one stretch');
  await t.c.advance(2000);
  assert.equal(t.media.failures, 0);
});

test('a repeated connected event does not restart the healthy window', async () => {
  const t = session();
  await goLive(t);
  t.emit({type: 'state', state: 'disconnected'});
  await waitForRetry(t);
  await flush();
  await t.c.advance(M.CAMERA_HANDOFF_MS);
  t.emit({type: 'state', state: 'connected'});
  await t.c.advance(M.HEALTHY_LIVE_MS - 1000);
  t.emit({type: 'state', state: 'connected'});
  await t.c.advance(1000);
  assert.equal(t.media.failures, 0);
});

test('the source no longer resets failures on the connected event alone', () => {
  const js = read('src/services/PhoneMediaSession.js');
  assert.doesNotMatch(js, /if \(event\.state === 'connected'\) this\.failures = 0/);
});

// ---------------------------------------------------------------- PhoneMediaService.stop() race

const SERVICE = 'android/app/src/main/java/org/phoneproctor/companion/media/PhoneMediaService.kt';

test('PhoneMediaService.stop() decides and calls stopService under one lock', () => {
  const kt = read(SERVICE);
  // stop() is the last function in the file.
  const body = kt.slice(kt.indexOf('fun stop(context: Context)'));
  assert.match(body, /^fun stop\(context: Context\) \{\s*synchronized\(lock\) \{\s*if \(pending > 0\) stopRequested = true\s*else context\.stopService\(Intent\(context, PhoneMediaService::class\.java\)\)\s*\}\s*\}/);
  // Exactly one stopService, and it is inside the synchronized block.
  assert.equal([...body.matchAll(/stopService\(/g)].length, 1);
  const lock = body.indexOf('synchronized(lock) {');
  const call = body.indexOf('stopService(');
  assert.ok(lock > 0 && call > lock, 'stopService runs while holding the lock');
  assert.doesNotMatch(body, /val deferred = synchronized/);
});

test('start() still counts the pending start under the same lock, and onStartCommand still honors the deferred stop', () => {
  const kt = read(SERVICE);
  assert.match(kt, /fun start\(context: Context\) \{\s*synchronized\(lock\) \{ stopRequested = false; pending\+\+ \}/);
  const body = kt.slice(kt.indexOf('override fun onStartCommand'), kt.indexOf('companion object'));
  assert.match(body, /val foreground = enterForeground\(\)\s*val stopNow = synchronized\(lock\) \{\s*pending = \(pending - 1\)\.coerceAtLeast\(0\)\s*\(stopRequested && pending == 0\)\.also \{ if \(it\) stopRequested = false \}\s*\}/);
});

test('a failed start() honours a stop() that was deferred to it', () => {
  const kt = read(SERVICE);
  const body = kt.slice(kt.indexOf('fun start(context: Context)'), kt.indexOf('fun stop(context: Context)'));
  const handler = body.slice(body.indexOf('catch (e: Exception)'));
  assert.match(handler, /synchronized\(lock\) \{[\s\S]*pending = \(pending - 1\)\.coerceAtLeast\(0\)[\s\S]*if \(stopRequested && pending == 0\)[\s\S]*context\.stopService\(/);
});
