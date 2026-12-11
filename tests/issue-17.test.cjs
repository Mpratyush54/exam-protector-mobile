// Issue #17 (round-9 mobile judge, Phone-Proctor #145 items 7-10):
// 7. Back on the Status, Pair or Help tab backgrounded the app, which stopped
//    sharing (LEFT_APP) and unpaired the phone.
// 8. With live video unavailable (409/503), the eager retry flipped the media
//    mode to 'requesting' every 5 s, which unmounted the placement check's
//    camera, so 'Take photo' failed with 'not ready'.
// 9. PhoneMediaService could stop before calling startForeground ('did not
//    then call startForeground').
// 10. Token refresh used the phone's wall clock, and after a give-up live
//    video waited a fixed 60 s even when the network was back.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const babel = require('@babel/core');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const compile = (code, jsx = false) => babel.transformSync(code, {babelrc: false, configFile: false,
  plugins: [...(jsx ? [['@babel/plugin-transform-react-jsx', {runtime: 'automatic'}]] : []), '@babel/plugin-transform-modules-commonjs']}).code;
function load(file, requireStub = () => ({}), jsx = false) {
  const module_ = {exports: {}};
  vm.runInNewContext(compile(read(file), jsx), {module: module_, exports: module_.exports, require: requireStub, URL, AbortController, Promise, Date, Math, Number, String, console, setTimeout, clearTimeout, globalThis: {AbortController}});
  return module_.exports;
}
const M = load('src/services/PhoneMediaSession.js');
const B = load('src/services/BackPress.js');
// Plain copies: objects made inside the vm context have another Object prototype.
const back = input => JSON.parse(JSON.stringify(B.backPressAction(input)));
const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)); };

const SERVER_START = Date.parse('2026-11-29T10:00:00Z');
const credential = {session_id: '1b4e28ba-2fa1-11d2-883f-0016d3cca427', device_credential_id: 'device', refresh_token: 'private'};
const API = 'https://exams.example';
const reply = (status, body = {}, headers = {}) => ({status, ok: status >= 200 && status < 300, json: async () => body,
  headers: {get: name => headers[String(name).toLowerCase()] ?? null}});

/** Server time and a phone clock that is `skewMs` off it. */
function clocks(skewMs = 0) {
  const timers = new Map();
  let next = 0;
  const c = {
    server: SERVER_START,
    phone: () => c.server + skewMs,
    setTimeout: (fn, ms) => { timers.set(++next, {fn, ms, at: c.server + ms}); return next; },
    clearTimeout: id => { timers.delete(id); },
    delays: () => [...timers.values()].map(x => x.ms).sort((a, b) => a - b),
    async advance(ms) {
      const until = c.server + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, x]) => x.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        c.server = due[1].at;
        await due[1].fn();
        await flush();
      }
      c.server = until;
    },
  };
  return c;
}

function session({skewMs = 0} = {}) {
  const c = clocks(skewMs);
  const calls = {fetch: 0, refresh: [], start: 0};
  const queue = [];
  let handler = null;
  const native = {start: async () => { calls.start++; }, stop: async () => {}, refreshToken: token => calls.refresh.push(token)};
  const fetch = async () => {
    calls.fetch++;
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next(c) : next;
  };
  const media = new M.PhoneMediaSession({native, fetch, subscribe: h => { handler = h; return () => { handler = null; }; },
    setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, now: c.phone, AbortController});
  const modes = [];
  media.onChange = s => { if (modes[modes.length - 1] !== s.mode) modes.push(s.mode); };
  return {c, calls, queue, media, modes, emit: e => handler?.(e)};
}
// A grant whose expiry is on the server's clock; the Date header carries the server's time.
const grant = (c, token, ttlMs = 600000) => ({url: 'wss://media.example', token, sources: ['camera'], expires_at: new Date(c.server + ttlMs).toISOString()});
const granted = (token, ttlMs = 600000) => c => reply(200, grant(c, token, ttlMs), {date: new Date(c.server).toUTCString()});

// ---------------------------------------------------------------- 7. hardware Back

test('Back while sharing goes to the Status tab first, then asks before stopping', () => {
  assert.deepEqual(back({state: 'connected', tab: 'pair'}), {handled: true, tab: 'status'});
  assert.deepEqual(back({state: 'connected', tab: 'help'}), {handled: true, tab: 'status'});
  assert.deepEqual(back({state: 'connected', tab: 'status'}), {handled: true, confirm: 'stop'});
});

test('Back while paired for consent goes to the Pair tab, then asks before unpairing', () => {
  assert.deepEqual(back({state: 'consent', tab: 'status'}), {handled: true, tab: 'pair'});
  assert.deepEqual(back({state: 'consent', tab: 'help'}), {handled: true, tab: 'pair'});
  assert.deepEqual(back({state: 'consent', tab: 'pair'}), {handled: true, confirm: 'unpair'});
});

test('Back while pairing is in flight is consumed; unpaired, Android handles it', () => {
  for (const state of ['connecting', 'permissions']) for (const tab of ['pair', 'status', 'help']) {
    assert.deepEqual(back({state, tab}), {handled: true}, `${state}/${tab}`);
  }
  for (const state of ['idle', 'disconnected', 'failed']) for (const tab of ['pair', 'status', 'help']) {
    assert.deepEqual(back({state, tab}), {handled: false}, `${state}/${tab}`);
  }
});

test('App registers one Back handler at mount, so the check and scanner screens (registered later) still run first', () => {
  const app = read('App.js');
  assert.match(app, /import \{[^}]*\bBackHandler\b[^}]*\} from 'react-native'/);
  assert.match(app, /import \{backPressAction\} from '\.\/src\/services\/BackPress'/);
  const registrations = app.match(/BackHandler\.addEventListener\('hardwareBackPress'/g) || [];
  assert.equal(registrations.length, 1);
  // Registered once with empty deps (a handler re-added on every render would run before the check's).
  assert.match(app, /useEffect\(\(\) => \{\s*const sub = BackHandler\.addEventListener\('hardwareBackPress', \(\) => onBackRef\.current\(\)\);\s*return \(\) => sub\.remove\(\);\s*\}, \[\]\);/);
  // The handler uses the current state (refs), not a stale closure, and never stacks dialogs.
  assert.match(app, /onBackRef\.current = \(\) => \{\s*const action = backPressAction\(\{state: currentState\.current, tab\}\);/);
  assert.match(app, /if \(action\.tab\) setTab\(action\.tab\);/);
  assert.match(app, /else if \(action\.confirm && !dialogOpen\.current\) \(action\.confirm === 'stop' \? confirmStop : confirmUnpair\)\(\);/);
  assert.match(app, /return action\.handled;/);
  // The check and scanner screens keep their own handlers.
  // (leave() cancels a step in progress on the server, then closes.)
  assert.match(read('src/screens/PrecheckScreen.js'), /BackHandler\.addEventListener\('hardwareBackPress', \(\) => \{ if \(phase !== 'sending'\) leave\(\); return true; \}\)/);
  assert.match(read('src/screens/ScannerScreen.js'), /BackHandler\.addEventListener\('hardwareBackPress', \(\) => \{ onCancel\(\); return true; \}\)/);
});

test('the unpair confirmation (consent state) goes through confirm(), like the other dialogs', () => {
  const app = read('App.js');
  assert.match(app, /const confirmUnpair = \(\) => confirm\('Unpair this phone\?'/);
  assert.match(app, /onPress:\(\)=>stop\('disconnected','Unpaired\. Ask your invigilator for a new pairing code to pair again\.'\)/);
});

// ---------------------------------------------------------------- 8. placement camera with live video unavailable

for (const status of [409, 503]) {
  test(`judge flap repro (${status}): with a check open, a refused live video backs off instead of retrying every 5 s`, async () => {
    const t = session();
    const tried = [];
    for (let s = 0; s <= 120; s += 5) {
      t.queue.push(reply(status, {code: 'CONFLICT'}));
      const before = t.calls.fetch;
      t.media.ensure({apiBase: API, credential, eager: true});
      await flush();
      if (t.calls.fetch > before) tried.push(s); else t.queue.shift();
      await t.c.advance(5000);
    }
    // 5, 10, 20, 40 s apart, then the 60 s snapshot back-off.
    assert.deepEqual(tried, [0, 5, 15, 35, 75]);
    assert.equal(t.media.status.mode, 'fallback');
  });
}

test('the eager back-off caps at the 60 s live retry and resets once live video connects or the check is closed', async () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 20].map(M.retryDelay), [5000, 10000, 20000, 40000, 60000, 60000, 60000]);
  const t = session();
  for (let i = 0; i < 3; i++) {
    t.queue.push(reply(409, {}));
    t.media.ensure({apiBase: API, credential, eager: true});
    await flush();
    await t.c.advance(M.retryDelay(i + 1));
  }
  // Closing the check stops live video (App: 'not_capturing'); opening it again tries straight away.
  t.media.stop('not_capturing');
  t.queue.push(reply(409, {}));
  const before = t.calls.fetch;
  assert.equal(t.media.ensure({apiBase: API, credential, eager: true}), true);
  await flush();
  assert.equal(t.calls.fetch, before + 1);
  assert.equal(t.media.ensure({apiBase: API, credential, eager: true}), false);
  await t.c.advance(M.CHECK_RETRY_MS);
  t.queue.push(granted('t1'));
  assert.equal(t.media.ensure({apiBase: API, credential, eager: true}), true, 'back to 5 s after a reset');
});

for (const healthy of [false, true]) {
  test(`a native connect resets the back-off only once live video stayed connected (healthy=${healthy}, #18)`, async () => {
    const t = session();
    t.queue.push(reply(409, {}), reply(409, {}));
    t.media.ensure({apiBase: API, credential, eager: true}); await flush();
    await t.c.advance(5000);
    t.media.ensure({apiBase: API, credential, eager: true}); await flush();
    await t.c.advance(10000);
    t.queue.push(granted('t1'));
    t.media.ensure({apiBase: API, credential, eager: true}); await flush();
    await t.c.advance(M.CAMERA_HANDOFF_MS);
    t.emit({type: 'state', state: 'connected'});
    if (healthy) await t.c.advance(M.HEALTHY_LIVE_MS);
    t.emit({type: 'state', state: 'disconnected'});
    assert.equal(t.media.status.mode, 'fallback');
    assert.equal(t.media.ensure({apiBase: API, credential, eager: true}), false);
    await t.c.advance(M.CHECK_RETRY_MS);
    t.queue.push(granted('t2'));
    if (healthy) {
      assert.equal(t.media.ensure({apiBase: API, credential, eager: true}), true, 'first retry after 5 s again');
    } else {
      // Connected and dropped at once: the third failure waits 20 s.
      assert.equal(t.media.ensure({apiBase: API, credential, eager: true}), false, 'a bare connect is not healthy');
      await t.c.advance(M.retryDelay(3) - M.CHECK_RETRY_MS);
      assert.equal(t.media.ensure({apiBase: API, credential, eager: true}), true, 'retried after 20 s');
    }
  });
}

// PrecheckScreen with stub modules: the camera choice and the fallback photo.
function precheckScreen({prepareImage} = {}) {
  const files = {};
  const RN = {StyleSheet: {create: x => x, absoluteFill: {}, absoluteFillObject: {}}, NativeModules: {EvidenceImage: {prepareImage: prepareImage || (async p => ({path: `${p}.prepared`}))}}};
  const RNFS = {stat: async () => ({size: 120000}), readFile: async file => { files.read = file; return 'BASE64'; }, unlink: async () => {}};
  const stub = name => new Proxy(function () {}, {get: (target, key) => key === '__esModule' ? true : key === 'default' ? name : String(key)});
  const requireStub = name => name === 'react' || name === 'react/jsx-runtime' ? require(name) : name === 'react-native' ? RN : name === 'react-native-fs' ? {__esModule: true, default: RNFS} : stub(name);
  return {screen: load('src/screens/PrecheckScreen.js', requireStub, true), files};
}

test('the check keeps its snapshot camera mounted until live video is actually live', () => {
  const {screen} = precheckScreen();
  for (const media of [null, M.MEDIA_OFF, {...M.MEDIA_OFF, mode: 'requesting'}, {...M.MEDIA_OFF, mode: 'fallback', reason: 'not_allowed'}]) {
    assert.equal(screen.checkCamera(media), 'snapshot', JSON.stringify(media));
  }
  assert.equal(screen.checkCamera({...M.MEDIA_OFF, mode: 'live', state: 'connecting'}), 'live');
  assert.equal(screen.checkCamera({...M.MEDIA_OFF, mode: 'live', state: 'connected'}), 'live');
  const source = read('src/screens/PrecheckScreen.js');
  assert.match(source, /const camera = checkCamera\(media\) === 'live' \? <LivePreview\/> : <CameraStream ref=\{cameraRef\} isActive cameraType="back"\/>;/);
  assert.doesNotMatch(source, /else if \(mediaStarting\) camera =/, 'no spinner in place of the camera while live video is requested');
});

test('Take photo works in fallback mode: the still comes from the mounted snapshot camera', async () => {
  const {screen, files} = precheckScreen();
  const camera = {capture: async () => ({uri: 'file:///cache/shot.jpg'})};
  assert.equal(await screen.captureStill({live: false, camera}), 'BASE64');
  assert.equal(files.read, '/cache/shot.jpg.prepared');
  await assert.rejects(screen.captureStill({live: false, camera: null}), /not ready/, 'control: an unmounted camera fails');
});

// ---------------------------------------------------------------- 10. token refresh on the server's clock

for (const skewMs of [-3600e3, -300e3, 0, 300e3, 3600e3]) {
  test(`the refresh is due 2 minutes before expiry on the server's clock (phone clock ${skewMs / 60e3} min off)`, async () => {
    const t = session({skewMs});
    t.queue.push(granted('t1'));
    t.media.ensure({apiBase: API, credential});
    await flush();
    await t.c.advance(M.CAMERA_HANDOFF_MS);
    assert.deepEqual(t.c.delays(), [600000 - M.REFRESH_LEAD_MS]);
    t.queue.push(granted('t2'));
    await t.c.advance(480000 - M.CAMERA_HANDOFF_MS);
    assert.deepEqual(t.calls.refresh, ['t2']);
    assert.deepEqual(t.c.delays(), [480000], 'the next refresh also uses the server clock');
  });
}

test('a server_time in the body is preferred to the Date header', async () => {
  const t = session({skewMs: 3600e3});
  t.queue.push(c => reply(200, {...grant(c, 't1', 900000), server_time: new Date(c.server).toISOString()}, {date: new Date(c.server - 600e3).toUTCString()}));
  t.media.ensure({apiBase: API, credential});
  await flush();
  assert.ok(t.c.delays().includes(900000 - M.REFRESH_LEAD_MS), String(t.c.delays()));
});

test('without any server time, the refresh is capped so a phone clock running behind cannot let the token lapse', async () => {
  const t = session({skewMs: -3600e3});
  t.queue.push(c => reply(200, grant(c, 't1', 600000)));
  t.media.ensure({apiBase: API, credential});
  await flush();
  const delay = t.c.delays().filter(d => d !== M.CAMERA_HANDOFF_MS)[0];
  assert.equal(delay, M.UNVERIFIED_REFRESH_MAX_MS);
  assert.ok(M.UNVERIFIED_REFRESH_MAX_MS <= 300000);
});

test('tokenLifetimeMs uses the server time, then the Date header, then the phone clock', () => {
  const expires = new Date(SERVER_START + 600000).toISOString();
  assert.equal(M.tokenLifetimeMs({expires_at: expires, server_time: new Date(SERVER_START).toISOString()}, null, 0), 600000);
  assert.equal(M.tokenLifetimeMs({expires_at: expires, server_time: SERVER_START}, null, 0), 600000, 'epoch ms');
  assert.equal(M.tokenLifetimeMs({expires_at: expires}, new Date(SERVER_START).toUTCString(), 0), 600000);
  assert.equal(M.tokenLifetimeMs({expires_at: expires}, 'not a date', SERVER_START - 60000), 660000);
  assert.equal(M.tokenLifetimeMs({expires_at: expires}, null, SERVER_START), 600000);
});

// ---------------------------------------------------------------- 10. give-up, then the network returns

test('after a network give-up, live video is retried as soon as the server answers again, not after 60 s', async () => {
  const t = session();
  t.queue.push(new TypeError('Network request failed'));
  t.media.ensure({apiBase: API, credential});
  await flush();
  assert.equal(t.media.status.reason, 'network');
  // ensure() is only called after a phone-status round trip succeeded: the server is reachable.
  await t.c.advance(M.CHECK_RETRY_MS);
  t.queue.push(granted('t1'));
  assert.equal(t.media.ensure({apiBase: API, credential}), true);
  await flush();
  assert.equal(t.media.status.mode, 'live');
});

test('a dropped live connection (disconnected) is also retried promptly', async () => {
  const t = session();
  t.queue.push(granted('t1'));
  t.media.ensure({apiBase: API, credential});
  await flush();
  await t.c.advance(M.CAMERA_HANDOFF_MS);
  t.emit({type: 'state', state: 'connected'});
  t.emit({type: 'state', state: 'disconnected'});
  assert.equal(t.media.status.mode, 'fallback');
  await t.c.advance(M.CHECK_RETRY_MS);
  t.queue.push(granted('t2'));
  assert.equal(t.media.ensure({apiBase: API, credential}), true);
});

test('networkRestored() lifts the wait at once after a network give-up, but not after a server refusal', async () => {
  const t = session();
  t.queue.push(new TypeError('Network request failed'));
  t.media.ensure({apiBase: API, credential});
  await flush();
  assert.equal(t.media.ensure({apiBase: API, credential}), false);
  t.media.networkRestored();
  t.queue.push(granted('t1'));
  assert.equal(t.media.ensure({apiBase: API, credential}), true);

  const r = session();
  r.queue.push(reply(409, {}));
  r.media.ensure({apiBase: API, credential});
  await flush();
  r.media.networkRestored();
  assert.equal(r.media.ensure({apiBase: API, credential}), false, '409 is a server decision: the 60 s back-off stays');
  await r.c.advance(M.LIVE_RETRY_MS);
  r.queue.push(granted('t1'));
  assert.equal(r.media.ensure({apiBase: API, credential}), true);
});

test('networkRestored() runs a failed token refresh now instead of after the 30 s retry', async () => {
  const t = session();
  t.queue.push(granted('t1', 60000));
  t.media.ensure({apiBase: API, credential});
  await flush();
  await t.c.advance(M.CAMERA_HANDOFF_MS);
  t.queue.push(new TypeError('Network request failed'));
  await t.c.advance(M.MIN_REFRESH_DELAY_MS);
  assert.deepEqual(t.c.delays(), [M.REFRESH_RETRY_MS]);
  t.queue.push(granted('t2'));
  t.media.networkRestored();
  await flush();
  assert.deepEqual(t.calls.refresh, ['t2']);
  // The Date header has whole seconds: the refresh ran 10.6 s in, so up to 1 s later than exact.
  const left = t.c.delays();
  assert.equal(left.length, 1, 'only the next scheduled refresh is left');
  assert.ok(left[0] >= 480000 && left[0] < 481000, String(left));
  t.media.networkRestored();
  await flush();
  assert.equal(t.calls.fetch, 3, 'no refresh when none is waiting to be retried');
});

test('App tells the media session when the network comes back (NetInfo offline -> online)', () => {
  const app = read('App.js');
  assert.match(app, /import NetInfo from '@react-native-community\/netinfo';/);
  assert.match(app, /NetInfo\.addEventListener\(net => \{\s*const online = net\?\.isConnected !== false && net\?\.isInternetReachable !== false;\s*if \(online && !wasOnline\) mediaRef\.current\.networkRestored\(\);\s*wasOnline = online;\s*\}\)/);
});

// ---------------------------------------------------------------- 9. PhoneMediaService always enters the foreground before stopping

const SERVICE = 'android/app/src/main/java/org/phoneproctor/companion/media/PhoneMediaService.kt';

test('onStartCommand calls startForeground before every stopSelf', () => {
  const kt = read(SERVICE);
  const body = kt.slice(kt.indexOf('override fun onStartCommand'), kt.indexOf('companion object'));
  const first = body.indexOf('enterForeground(');
  assert.ok(first > 0, 'onStartCommand enters the foreground');
  for (const m of body.matchAll(/stopSelf\(/g)) assert.ok(m.index > first, 'no stopSelf before startForeground');
  // enterForeground tries startForeground (camera type), then a minimal notification, and never throws.
  const enter = kt.slice(kt.indexOf('private fun enterForeground'), kt.indexOf('override fun onStartCommand'));
  assert.match(enter, /ServiceCompat\.startForeground\(this, NOTIFICATION_ID, notification\(\), CAMERA_TYPE\)/);
  assert.match(enter, /ServiceCompat\.startForeground\(this, NOTIFICATION_ID, minimalNotification\(\), CAMERA_TYPE\)/);
  assert.match(enter, /return false/);
  // The notification (channel, PendingIntent) is built inside the try: a failure there cannot skip startForeground.
  assert.doesNotMatch(body.slice(0, first), /NotificationCompat|createNotificationChannel|PendingIntent/);
});

test('stop() while a start is still pending is deferred to onStartCommand, which enters the foreground first', () => {
  const kt = read(SERVICE);
  assert.match(kt, /fun start\(context: Context\) \{\s*synchronized\(lock\) \{ stopRequested = false; pending\+\+ \}/);
  assert.match(kt, /catch \(e: Exception\) \{[\s\S]*?synchronized\(lock\) \{\s*pending = \(pending - 1\)\.coerceAtLeast\(0\)/);
  // #18: the check and the stopService call share one critical section.
  assert.match(kt, /fun stop\(context: Context\) \{\s*synchronized\(lock\) \{\s*if \(pending > 0\) stopRequested = true\s*else context\.stopService\(Intent\(context, PhoneMediaService::class\.java\)\)\s*\}\s*\}/);
  const body = kt.slice(kt.indexOf('override fun onStartCommand'), kt.indexOf('companion object'));
  assert.match(body, /val foreground = enterForeground\(\)\s*val stopNow = synchronized\(lock\) \{\s*pending = \(pending - 1\)\.coerceAtLeast\(0\)\s*\(stopRequested && pending == 0\)\.also \{ if \(it\) stopRequested = false \}\s*\}/);
  assert.match(body, /if \(!foreground \|\| stopNow\) \{\s*ServiceCompat\.stopForeground\(this, ServiceCompat\.STOP_FOREGROUND_REMOVE\)\s*stopSelf\(\)\s*\}/);
});
