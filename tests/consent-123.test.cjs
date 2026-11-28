// Phone-Proctor #123: the server enforces consent and publishes notices v3. The
// app records consent before anything is captured, reloads a changed or retired
// notice, shows the guardian rule, stops on CONSENT_REQUIRED and can withdraw.
// The mock exam server behaves the same way (integration tests at the end).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const {spawn} = require('node:child_process');
const babel = require('@babel/core');

const compile = file => babel.transformSync(fs.readFileSync(require.resolve(file), 'utf8'), {babelrc: false, configFile: false, plugins: ['@babel/plugin-transform-modules-commonjs']}).code;
function load(file, extra = {}) {
  const module_ = {exports: {}};
  vm.runInNewContext(compile(file), {module: module_, exports: module_.exports, require: () => ({}), URL, AbortController, Promise, Date, setTimeout, clearTimeout, globalThis: {AbortController}, console, ...extra});
  return module_.exports;
}
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const C = load('../src/services/Consent.js');
const P = load('../src/services/PrecheckSession.js');
const M = load('../src/services/PhoneMediaSession.js');
const same = (actual, expected, message) => assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected, message);
const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)); };
const sha = text => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const reply = (status, body = {}) => ({status, ok: status >= 200 && status < 300, json: async () => body});
const SESSION = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
const credential = {session_id: SESSION, device_credential_id: 'device', refresh_token: 'private'};
const notices = [{id: 'phone.live_video.v3', text: 'v3 text', sha256: sha('v3 text'), locale: 'en'}, {id: 'phone.snapshot.v1', text: 'snap', sha256: sha('snap'), locale: 'en'}];
const GUARDIAN_TEXT = 'This candidate is under 18. Staff must record the parent or guardian consent reference before the checks, the phone or the exam can start.';

function recorder(...replies) {
  const calls = [];
  return {calls, fetch: async (url, init = {}) => {
    calls.push({url, init, body: init.body ? JSON.parse(init.body) : null});
    const next = replies.shift();
    if (next instanceof Error) throw next;
    return next;
  }};
}

// ---------------------------------------------------------------- Consent.js

test('submitConsent: only 201 (or 404 on an older server) lets sharing start; every refusal has a message', async () => {
  const args = {apiBase: 'https://exams.example', credential, notices, answeredAt: 1764300000000};
  same(await C.submitConsent({...args, fetch: recorder(reply(201)).fetch}), {status: 'recorded', message: ''});
  same(await C.submitConsent({...args, fetch: recorder(reply(404)).fetch}), {status: 'unsupported', message: ''});
  same(await C.submitConsent({...args, fetch: recorder(reply(409, {code: 'NOTICE_RETIRED', error: 'notice phone.live_video.v2 was replaced'})).fetch}), {status: 'retired', message: C.CONSENT_RELOAD});
  same(await C.submitConsent({...args, fetch: recorder(reply(409, {code: 'NOTICE_MISMATCH'})).fetch}), {status: 'mismatch', message: C.CONSENT_RELOAD});
  same(await C.submitConsent({...args, fetch: recorder(reply(409, {code: 'GUARDIAN_CONSENT_REQUIRED', error: GUARDIAN_TEXT})).fetch}), {status: 'guardian', message: GUARDIAN_TEXT});
  same(await C.submitConsent({...args, fetch: recorder(reply(500)).fetch}), {status: 'failed', message: C.CONSENT_FAILED});
  same(await C.submitConsent({...args, fetch: recorder(new TypeError('x'), new TypeError('x')).fetch}), {status: 'failed', message: C.CONSENT_FAILED});
  const ok = recorder(reply(201));
  await C.submitConsent({...args, fetch: ok.fetch});
  assert.equal(ok.calls[0].url, `https://exams.example/api/v1/sessions/${SESSION}/consent`);
  same(ok.calls[0].body.consents.map(c => [c.notice_id, c.notice_sha256, c.granted]), notices.map(n => [n.id, n.sha256, true]), 'the hash of exactly the text shown');
});

test('withdrawConsent posts granted:false for the notices answered; a failure asks to send it again', async () => {
  const args = {apiBase: 'https://exams.example', credential, notices, answeredAt: 1764300000000};
  const f = recorder(reply(201));
  same(await C.withdrawConsent({...args, fetch: f.fetch}), {status: 'recorded', message: ''});
  same(f.calls[0].body.consents.map(c => [c.notice_id, c.granted]), [['phone.live_video.v3', false], ['phone.snapshot.v1', false]]);
  same(await C.withdrawConsent({...args, fetch: recorder(reply(503)).fetch}), {status: 'failed', message: C.WITHDRAW_FAILED});
});

test('consentRefusal recognises 403 CONSENT_REQUIRED and 409 GUARDIAN_CONSENT_REQUIRED only', () => {
  same(C.consentRefusal(403, {code: 'CONSENT_REQUIRED', error: 'x'}), {kind: 'consent', message: C.CONSENT_AGAIN});
  same(C.consentRefusal(409, {code: 'GUARDIAN_CONSENT_REQUIRED', error: GUARDIAN_TEXT}), {kind: 'guardian', message: GUARDIAN_TEXT});
  assert.equal(C.consentRefusal(403, {code: 'AUTH_DENIED'}), null);
  assert.equal(C.consentRefusal(409, {code: 'CONFLICT'}), null);
});

test('the v3 phone notices are selected: phone.live_video.v3 and phone.snapshot.v1', () => {
  const v3 = {default_locale: 'en', notices: [
    {id: 'laptop.camera.v3', device: 'laptop', capabilities: ['camera'], text: {en: 'l'}, sha256: {en: sha('l')}},
    {id: 'phone.snapshot.v1', device: 'phone', capabilities: ['snapshot'], text: {en: 'snap'}, sha256: {en: sha('snap')}},
    {id: 'phone.live_video.v3', device: 'phone', capabilities: ['live_video'], text: {en: 'v3 text'}, sha256: {en: sha('v3 text')}},
  ]};
  same(C.selectPhoneNotices(v3).map(n => n.id), ['phone.live_video.v3', 'phone.snapshot.v1']);
});

// ---------------------------------------------------------------- refusals on every capture path

function loadPhoneSession(fetch, timers) {
  const module_ = {exports: {}};
  vm.runInNewContext(compile('../src/services/PhoneSession.js'), {module: module_, exports: module_.exports, console, URL, AbortController, fetch,
    require: name => (name === 'react-native' ? {NativeModules: {EvidenceImage: {prepareImage: async () => ({path: '/tmp/p.jpg'})}}}
      : name === 'react-native-fs' ? {unlink: async () => {}, stat: async () => ({size: 1000}), hash: async () => 'a'.repeat(64), readFile: async () => 'AAAA'} : {}),
    setTimeout: (fn, ms) => { timers.push({fn, ms}); return timers.length; }, clearTimeout: () => {}});
  return module_.exports;
}

async function statusRun(statusBody, snapshotReply) {
  const timers = [];
  const stops = [];
  const refusals = [];
  const posts = [];
  const media = {ensure: () => false, stop: reason => stops.push(reason)};
  const fetch = async (url, init = {}) => {
    if (url.endsWith('/phone-status')) return reply(200, statusBody);
    posts.push(url);
    return snapshotReply;
  };
  const S = loadPhoneSession(fetch, timers);
  const service = new S.PhoneSession();
  service.start({apiBase: 'https://exams.example', credential, media, cameraRef: {current: {capture: async () => ({uri: 'file:///tmp/o.jpg'})}},
    onStatus: () => {}, onTerminal: () => assert.fail('stays paired'), onConsent: r => refusals.push(r)});
  await timers.shift().fn();
  service.stop();
  return {stops, refusals, posts};
}

test('phone-status without consent or with a guardian consent missing stops live video and takes no snapshot', async () => {
  const base = {desired: 'IN_EXAM', observed: 'IN_EXAM', camera_enabled: true, storage_configured: true, laptop_ready: true};
  const none = await statusRun({...base, may_capture: false, consent: {snapshot: false, live_video: false}, guardian_consent_required: false});
  same(none.stops, ['consent']);
  same(none.refusals.map(r => r.kind), ['consent']);
  same(none.posts, [], 'no snapshot without consent');
  const minor = await statusRun({...base, may_capture: false, consent: {snapshot: true, live_video: true}, guardian_consent_required: true});
  same(minor.refusals.map(r => r.kind), ['guardian']);
  // Older servers send no consent field: unchanged behaviour.
  const old = await statusRun({...base, may_capture: true}, reply(201, {stored: true, asset_id: 'a', received_at: 'now'}));
  same(old.refusals, []);
  assert.equal(old.posts.length, 1);
  // A snapshot refused for consent.
  const refused = await statusRun({...base, may_capture: true, consent: {snapshot: true, live_video: true}, guardian_consent_required: false}, reply(403, {code: 'CONSENT_REQUIRED', error: 'x'}));
  same(refused.refusals.map(r => r.kind), ['consent']);
  same(refused.stops, ['consent']);
});

test('pairing refused for a minor shows the server message', () => {
  const S = loadPhoneSession(async () => reply(200), []);
  assert.equal(S.pairingErrorMessage(409, {code: 'GUARDIAN_CONSENT_REQUIRED', error: GUARDIAN_TEXT}), GUARDIAN_TEXT);
  assert.match(S.pairingErrorMessage(409, {error: 'pairing token already used'}), /already used/);
});

test('a media token refused for consent falls back without retrying, and tells the app', async () => {
  const timers = [];
  const refusals = [];
  let requests = 0;
  const native = {start: async () => assert.fail('no camera without consent'), stop: async () => {}};
  const fetch = async () => { requests++; return reply(403, {code: 'CONSENT_REQUIRED', error: 'no consent'}); };
  const media = new M.PhoneMediaSession({native, subscribe: () => () => {}, fetch, setTimeout: (fn, ms) => { timers.push(fn); return timers.length; }, clearTimeout: () => {}, now: () => 1e12});
  media.onConsent = r => refusals.push(r);
  media.ensure({apiBase: 'https://exams.example', credential, eager: true});
  await flush();
  assert.equal(media.status.mode, 'fallback');
  assert.equal(media.status.reason, 'consent_required');
  same(refusals.map(r => r.kind), ['consent']);
  assert.equal(media.ensure({apiBase: 'https://exams.example', credential, eager: true}), false, 'no retry, even with a check open');
  assert.equal(requests, 1);
  media.stop('consent');
  // After consent is recorded again the app stops and restarts: a fresh request is allowed.
  media.ensure({apiBase: 'https://exams.example', credential});
  await flush();
  assert.equal(requests, 2);

  const guardian = new M.PhoneMediaSession({native, subscribe: () => () => {}, fetch: async () => reply(409, {code: 'GUARDIAN_CONSENT_REQUIRED', error: GUARDIAN_TEXT})});
  const seen = [];
  guardian.onConsent = r => seen.push(r);
  guardian.ensure({apiBase: 'https://exams.example', credential});
  await flush();
  same(seen, [{kind: 'guardian', message: GUARDIAN_TEXT}]);
});

test('check start and complete refused for consent return a message and tell the app', async () => {
  const seen = [];
  const s = new P.PrecheckSession({fetch: async (url, init = {}) => ((init.method || 'GET') === 'GET' ? reply(200, {steps: [], ready: false}) : reply(403, {code: 'CONSENT_REQUIRED', error: 'x'}))});
  s.onConsent = r => seen.push(r.kind);
  s.watch({apiBase: 'https://exams.example', credential});
  const started = await s.start('room_scan');
  assert.equal(started.ok, false);
  assert.equal(started.consent, 'consent');
  assert.match(started.message, /Agree to the notice again/);
  const g = new P.PrecheckSession({fetch: async (url, init = {}) => ((init.method || 'GET') === 'GET' ? reply(200, {steps: [], ready: false}) : reply(409, {code: 'GUARDIAN_CONSENT_REQUIRED', error: GUARDIAN_TEXT}))});
  g.onConsent = r => seen.push(r.kind);
  g.watch({apiBase: 'https://exams.example', credential});
  const done = await g.complete('placement', {stillBase64: 'AAAA'});
  assert.equal(done.message, GUARDIAN_TEXT);
  same(seen, ['consent', 'guardian']);
  s.stop(); g.stop();
});

// ---------------------------------------------------------------- App wiring and copy

test('App records consent before anything starts, pauses on refusals and withdraws after stopping the camera', () => {
  const app = read('App.js');
  const connect = app.slice(app.indexOf('async function connect('), app.indexOf('onConsentRefusedRef.current = onConsentRefused;'));
  assert.ok(connect.indexOf('await recordAnswer(options.consent)') > 0 && connect.indexOf('await recordAnswer(options.consent)') < connect.indexOf("setState('connected')"),
    'the consent POST completes before the cameras, LiveKit or snapshots can start');
  const pauseAt = app.indexOf('function pauseForConsent(');
  const pause = app.slice(pauseAt, app.indexOf('const onConsentRefused = ', pauseAt));
  for (const call of ['PhoneSession.stop()', 'precheckRef.current.stop()', "mediaRef.current.stop('consent')", "setState('consent')"]) assert.ok(pause.includes(call), call);
  const withdraw = app.slice(app.indexOf('async function withdraw('));
  assert.ok(withdraw.indexOf('pauseForConsent(') < withdraw.indexOf('await withdrawConsent('), 'the local camera stops before the request');
  assert.match(app, /onConsent:refusal=>onConsentRefusedRef\.current\?\.\(refusal\)/);
  assert.match(app, /mediaRef\.current\.onConsent = /);
  assert.match(app, /precheckRef\.current\.onConsent = /);
  assert.match(app, /reload: result\.status === 'mismatch' \|\| result\.status === 'retired'/);
  const status = read('src/screens/StatusScreen.js');
  assert.match(status, /label="Withdraw consent" onPress=\{onWithdraw\}/);
  const pair = read('src/screens/PairScreen.js');
  assert.match(pair, /consenting && consentIssue \?/);
  assert.match(pair, /useEffect\(\(\) => \{ if \(consentIssue && !consentIssue\.sending\) setNoticeRequest\(n => n \+ 1\); \}, \[consentIssue\]\);/, 'a changed or retired notice is loaded again');
  assert.match(pair, /label="Send withdrawal again"/);
});

test('the app copy matches phone.live_video.v3: both cameras, front camera at random moments, the placement reference', () => {
  const pair = read('src/screens/PairScreen.js');
  const kept = /export const KEPT = '((?:[^'\\]|\\.)+)'/.exec(pair)[1];
  const consent = /export const CONSENT = '((?:[^'\\]|\\.)+)'/.exec(pair)[1];
  const live = /export const LIVE_VIDEO = '((?:[^'\\]|\\.)+)'/.exec(pair)[1];
  assert.match(live, /both of its cameras/);
  assert.match(live, /look through the front camera at random moments/);
  assert.match(consent, /both cameras/);
  assert.match(consent, /look through it at random moments/);
  for (const text of [kept, consent]) {
    assert.match(text, /small grey picture of what each camera sees/);
    assert.match(text, /exam session ends or the exam closes/);
    assert.match(text, /starts when an automatic check flags a moment/);
  }
  const help = read('src/screens/HelpScreen.js');
  assert.match(help, /phone\.live_video\.v3/);
  assert.match(help, /Phone placement reference/);
  assert.match(help, /withdraw your consent at any time/);
});

// ---------------------------------------------------------------- mock exam server

let nextPort = 28400 + Math.floor(Math.random() * 400);
async function mockServer(env = {}) {
  const port = nextPort++;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'tools', 'media-self-test', 'mock-exam-server.mjs'), String(port), 'ws://127.0.0.1:1', 'livekit'],
    {env: {...process.env, ...env, STILLS_DIR: path.join(require('node:os').tmpdir(), 'mock-stills')}, stdio: ['ignore', 'pipe', 'pipe']});
  await new Promise((resolve, reject) => {
    child.stdout.on('data', d => { if (String(d).includes('mock exam server on')) resolve(); });
    child.on('exit', code => reject(new Error(`mock exited ${code}`)));
  });
  const base = `http://127.0.0.1:${port}`;
  const json = async (url, init = {}) => { const r = await fetch(base + url, init); return {status: r.status, body: await r.json().catch(() => ({}))}; };
  return {base, json, close: () => child.kill()};
}

test('mock exam server: v3 notices, consent before capture, retired v2, withdrawal', async () => {
  const mock = await mockServer({NOTICES: 'v2'});
  try {
    const pair = await mock.json(`/api/v1/sessions/${SESSION}/phone-pair`, {method: 'POST', body: '{}'});
    const cred = {session_id: SESSION, device_credential_id: pair.body.device_credential_id, refresh_token: pair.body.refresh_token};
    const auth = {authorization: `Bearer ${cred.refresh_token}`, 'x-device-credential-id': cred.device_credential_id};
    // Nothing without consent.
    const status0 = await mock.json(`/api/v1/sessions/${SESSION}/phone-status`, {headers: auth});
    same(status0.body.consent, {snapshot: false, live_video: false});
    assert.equal(status0.body.guardian_consent_required, false);
    assert.equal((await mock.json(`/api/v1/sessions/${SESSION}/media/token`, {method: 'POST', headers: auth})).status, 403);
    assert.equal((await mock.json(`/api/v1/sessions/${SESSION}/phone-snapshots`, {method: 'POST', headers: auth, body: '{}'})).body.code, 'CONSENT_REQUIRED');
    assert.equal((await mock.json(`/api/v1/sessions/${SESSION}/checks/room_scan/start`, {method: 'POST', headers: auth})).status, 403);
    // The retired v2 notice is refused for a new session; the app reloads and answers v3.
    const old = await C.fetchConsentNotices({apiBase: mock.base, fetch});
    same(old.notices.map(n => n.id), ['phone.live_video.v2', 'phone.snapshot.v1']);
    const retired = await C.submitConsent({apiBase: mock.base, credential: cred, notices: old.notices, answeredAt: Date.now(), fetch});
    assert.equal(retired.status, 'retired');
    await mock.json('/mock/notices?v=v3');
    const current = await C.fetchConsentNotices({apiBase: mock.base, fetch});
    same(current.notices.map(n => n.id), ['phone.live_video.v3', 'phone.snapshot.v1']);
    assert.match(current.notices[0].text, /both of its cameras/);
    const tampered = await C.submitConsent({apiBase: mock.base, credential: cred, notices: [{...current.notices[0], sha256: sha('other')}], answeredAt: Date.now(), fetch});
    assert.equal(tampered.status, 'mismatch');
    same(await C.submitConsent({apiBase: mock.base, credential: cred, notices: current.notices, answeredAt: Date.now(), fetch}), {status: 'recorded', message: ''});
    await mock.json('/mock/state?state=IN_EXAM');
    const status1 = await mock.json(`/api/v1/sessions/${SESSION}/phone-status`, {headers: auth});
    same(status1.body.consent, {snapshot: true, live_video: true});
    assert.equal(status1.body.may_capture, true);
    assert.equal((await mock.json(`/api/v1/sessions/${SESSION}/media/token`, {method: 'POST', headers: auth})).status, 200);
    // Withdrawal: captures are refused again.
    assert.equal((await C.withdrawConsent({apiBase: mock.base, credential: cred, notices: current.notices, answeredAt: Date.now(), fetch})).status, 'recorded');
    const status2 = await mock.json(`/api/v1/sessions/${SESSION}/phone-status`, {headers: auth});
    same(status2.body.consent, {snapshot: false, live_video: false});
    assert.equal(status2.body.may_capture, false);
    assert.equal((await mock.json(`/api/v1/sessions/${SESSION}/media/token`, {method: 'POST', headers: auth})).body.code, 'CONSENT_REQUIRED');
  } finally { mock.close(); }
});

test('mock exam server: a minor without the guardian reference is refused everywhere until staff record it', async () => {
  const mock = await mockServer({MINOR: '1'});
  try {
    const refused = await mock.json(`/api/v1/sessions/${SESSION}/phone-pair`, {method: 'POST', body: '{}'});
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'GUARDIAN_CONSENT_REQUIRED');
    await mock.json('/mock/guardian?missing=0');
    const pair = await mock.json(`/api/v1/sessions/${SESSION}/phone-pair`, {method: 'POST', body: '{}'});
    const cred = {session_id: SESSION, device_credential_id: pair.body.device_credential_id, refresh_token: pair.body.refresh_token};
    await mock.json('/mock/guardian?missing=1');
    const current = await C.fetchConsentNotices({apiBase: mock.base, fetch});
    const answer = await C.submitConsent({apiBase: mock.base, credential: cred, notices: current.notices, answeredAt: Date.now(), fetch});
    assert.equal(answer.status, 'guardian');
    assert.match(answer.message, /under 18/);
    const auth = {authorization: `Bearer ${cred.refresh_token}`, 'x-device-credential-id': cred.device_credential_id};
    assert.equal((await mock.json(`/api/v1/sessions/${SESSION}/phone-status`, {headers: auth})).body.guardian_consent_required, true);
    assert.equal((await mock.json(`/api/v1/sessions/${SESSION}/media/token`, {method: 'POST', headers: auth})).body.code, 'GUARDIAN_CONSENT_REQUIRED');
  } finally { mock.close(); }
});
