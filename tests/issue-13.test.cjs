// Issue #13 (round-2 mobile judge findings): in-exam re-scan, glances paused
// during checks, privacy-toggle detection (blank frames, failure count), the
// notification shade grace period, Pair copy that matches the server notice,
// and the Stop dialog focus cap.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const babel = require('@babel/core');

const compile = file => babel.transformSync(fs.readFileSync(require.resolve(file), 'utf8'), {babelrc: false, configFile: false, plugins: ['@babel/plugin-transform-modules-commonjs']}).code;
function load(file, extra = {}) {
  const module_ = {exports: {}};
  vm.runInNewContext(compile(file), {module: module_, exports: module_.exports, require: () => ({}), URL, AbortController, Promise, Date, setTimeout, clearTimeout, globalThis: {AbortController}, console, ...extra});
  return module_.exports;
}
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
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

// ---------------------------------------------------------------- 1. in-exam re-scan

const RESCAN = 'Your laptop was offline for a while. Scan your room and place your phone again to continue.';
const allPassed = () => ['pair_phone', 'room_scan', 'desk_sweep', 'ear_check', 'placement'].map(name => step(name, 'passed'));

test('rescanDue lists the room scan and placement while they are required again and not passed', () => {
  same(P.RESCAN_STEPS, ['room_scan', 'placement'], 'the steps of server rescanSteps()');
  same(P.rescanDue(null), []);
  same(P.rescanDue(P.CHECKS_IDLE), [], 'no list yet');
  same(P.rescanDue({supported: false, steps: []}), [], 'older server without checks');
  same(P.rescanDue({supported: true, steps: allPassed()}), [], 'nothing due in a normal exam');
  // Server requireRescan(): back to pending with the next attempt and a message.
  const steps = allPassed().map(s => (P.RESCAN_STEPS.includes(s.step) ? {...s, state: 'pending', attempt: 2, message: RESCAN} : s));
  same(P.rescanDue({supported: true, steps}).map(s => s.step), ['room_scan', 'placement']);
  // One passed again: only the other is still due; desk sweep and ear check are never part of a re-scan.
  const half = steps.map(s => (s.step === 'room_scan' ? {...s, state: 'passed'} : s.step === 'ear_check' ? {...s, state: 'pending'} : s));
  same(P.rescanDue({supported: true, steps: half}).map(s => s.step), ['placement']);
  // A step the exam does not require is not prompted.
  same(P.rescanDue({supported: true, steps: steps.map(s => (s.step === 'placement' ? {...s, required: false} : s))}).map(s => s.step), ['room_scan']);
  // Each due step can be started from the phone (pending; a re-check after the third attempt reuses attempt 3).
  assert.ok(P.canStart({...step('room_scan', 'pending', 3, {message: RESCAN})}));
  assert.match(P.stepMessage(step('placement', 'pending', 2, {message: RESCAN})), /laptop was offline/);
  assert.match(P.RESCAN_PROMPT, /on hold/);
});

test('checks keep polling during the exam (slower), and poll fast again while a re-scan is due', async () => {
  const clock = fakeTimers();
  let body = {steps: allPassed(), ready: true};
  const gets = [];
  const fetch = async (url, init = {}) => {
    if ((init.method || 'GET') === 'GET') { gets.push(clock.now()); return reply(200, body); }
    return reply(200, {state: 'in_progress', started_at: clock.now()});
  };
  const s = new P.PrecheckSession({fetch, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, now: clock.now});
  s.watch({apiBase: 'https://exams.example', credential, pollMs: P.IN_EXAM_POLL_MS});
  await clock.advance(0);
  assert.equal(gets.length, 1);
  await clock.advance(P.POLL_MS);
  assert.equal(gets.length, 1, 'in the exam the list is not polled every 3 s');
  await clock.advance(P.IN_EXAM_POLL_MS - P.POLL_MS);
  assert.equal(gets.length, 2, 'but it is still polled');
  // The server requires a re-scan (laptop outage): the next poll shows it.
  body = {steps: allPassed().map(x => (P.RESCAN_STEPS.includes(x.step) ? {...x, state: 'pending', attempt: 2, message: RESCAN} : x)), ready: false};
  await clock.advance(P.IN_EXAM_POLL_MS);
  same(P.rescanDue(s.status).map(x => x.step), ['room_scan', 'placement']);
  // App: a re-scan is due -> fast polling; the same credential keeps the loop and polls now.
  const before = gets.length;
  s.watch({apiBase: 'https://exams.example', credential, pollMs: P.POLL_MS});
  await flush();
  assert.equal(gets.length, before + 1, 'speeding up polls at once');
  await clock.advance(P.POLL_MS);
  assert.equal(gets.length, before + 2, 'then every 3 s');
  // The phone may start the step although the exam runs (server recheckOpen()).
  const started = await s.start('room_scan');
  assert.equal(started.ok, true);
  s.stop();
});

test('App polls checks in the exam, prompts the re-scan, reuses live video and closes stale pre-exam checks', () => {
  const app = read('App.js');
  assert.match(app, /const rescan = active && exam === 'in_progress' \? rescanDue\(checks\) : \[\];/);
  assert.match(app, /if \(active && exam !== 'ended' && credentialRef\.current\) precheckRef\.current\.watch\(\{apiBase: apiBaseRef\.current, credential: credentialRef\.current, pollMs\}\);/);
  assert.match(app, /const pollMs = exam === 'waiting' \|\| rescanNeeded \|\| openCheck \? POLL_MS : IN_EXAM_POLL_MS;/);
  assert.match(app, /if \(rescanNeeded\) \{ setScanning\(false\); setTab\('status'\); \}/, 'a due re-scan is brought on screen');
  assert.match(app, /examBefore\.current === 'waiting' && exam === 'in_progress'/);
  assert.match(app, /rescan=\{devPreview \? \[\] : rescan\}/);
  // Closing a check in the exam never stops live video.
  assert.match(app, /if \(openCheck \|\| exam === 'in_progress' \|\| !active\) return;\s*mediaRef\.current\.stop\('not_capturing'\);/);
  const status = read('src/screens/StatusScreen.js');
  assert.match(status, /export function RescanSection/);
  assert.match(status, /\{paired && exam === 'in_progress' && <RescanSection steps=\{rescan\} onOpenCheck=\{onOpenCheck\}\/>\}/);
  assert.match(status, /if \(exam === 'in_progress' && rescanPending\) return \[RESCAN_TITLE/);
});

test('a check open in the exam keeps live video while the laptop is not ready; pause still stops it', async () => {
  async function run(statusBody, keepMedia) {
    const timers = [];
    const stops = [];
    const reports = [];
    const media = {ensure: () => true, stop: reason => stops.push(reason)};
    const fetch = async () => ({ok: true, status: 200, json: async () => statusBody});
    const module_ = {exports: {}};
    vm.runInNewContext(compile('../src/services/PhoneSession.js'), {module: module_, exports: module_.exports, console, URL, AbortController, fetch,
      require: name => (name === 'react-native' ? {NativeModules: {}} : {}),
      setTimeout: (fn, ms) => { timers.push({fn, ms}); return timers.length; }, clearTimeout: () => {}});
    const service = new module_.exports.PhoneSession();
    service.start({apiBase: 'https://exams.example', credential, cameraRef: {current: null}, media, keepMedia: () => keepMedia,
      onStatus: s => reports.push(s), onTerminal: () => assert.fail('stays paired')});
    await timers.shift().fn();
    service.stop();
    return {stops, last: reports[reports.length - 1]};
  }
  const laptopAway = {desired: 'IN_EXAM', observed: 'IN_EXAM', may_capture: false, camera_enabled: true, laptop_ready: false, storage_configured: true};
  const kept = await run(laptopAway, true);
  same(kept.stops, [], 'the re-scan check keeps its live video');
  assert.match(kept.last.message, /Check in progress/);
  const noCheck = await run(laptopAway, false);
  same(noCheck.stops, ['not_capturing']);
  const paused = await run({desired: 'PAUSED', observed: 'IN_EXAM', may_capture: false, camera_enabled: true}, true);
  same(paused.stops, ['paused'], 'a paused exam never streams');
});

// ---------------------------------------------------------------- 2. glances during checks

test('setChecking reaches the native engine now and again when live video starts', async () => {
  const clock = fakeTimers();
  const calls = [];
  const native = {start: async () => { calls.push('start'); }, stop: async () => {}, setChecking: v => calls.push(`checking:${v}`)};
  const fetch = async () => reply(200, {url: 'wss://media.example', token: 't', expires_at: new Date(clock.now() + 3600e3).toISOString(), sources: ['camera']});
  const media = new M.PhoneMediaSession({native, subscribe: () => () => {}, fetch, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, now: clock.now});
  media.setChecking(true);
  await flush();
  same(calls, ['checking:true']);
  media.ensure({apiBase: 'https://exams.example', credential, eager: true});
  await flush();
  await clock.advance(M.CAMERA_HANDOFF_MS);
  same(calls, ['checking:true', 'checking:true', 'start'], 'resent before the session starts, so a check opened earlier holds');
  media.setChecking(false);
  await flush();
  assert.equal(calls[calls.length - 1], 'checking:false');
  // An older native build without setChecking is fine.
  const old = new M.PhoneMediaSession({native: {start: async () => {}, stop: async () => {}}, subscribe: () => () => {}, fetch});
  old.setChecking(true);
  await flush();
  media.stop();

  const app = read('App.js');
  assert.match(app, /useEffect\(\(\) => \{ mediaRef\.current\.setChecking\(!!openCheck && active\); \}, \[openCheck, active\]\);/);
});

test('native: glances pause while checking and captureStill holds the camera lock', () => {
  const engine = read('android/app/src/main/java/org/phoneproctor/companion/media/PhoneMediaEngine.kt');
  const module_ = read('android/app/src/main/java/org/phoneproctor/companion/media/PhoneMediaModule.kt');
  assert.match(module_, /@ReactMethod fun setChecking\(checking: Boolean\)/);
  assert.match(engine, /fun setChecking\(value: Boolean\)/);
  const glances = engine.slice(engine.indexOf('private suspend fun glances('), engine.indexOf('private suspend fun glance('));
  assert.match(glances, /if \(checking\) \{\s*while \(checking\) delay\(CHECKING_POLL_MS\)\s*continue\s*\}/);
  assert.match(glances, /cameraLock\.withLock \{ if \(checking\) true else glance\(/);
  const glance = engine.slice(engine.indexOf('private suspend fun glance('), engine.indexOf('// ------------------------------------------------------------------ camera watchdog'));
  assert.match(glance, /withTimeoutOrNull\(duration\) \{ while \(!checking\) delay\(CHECKING_POLL_MS\) \}/, 'a glance in progress ends when a check opens');
  const still = engine.slice(engine.indexOf('fun captureStill('), engine.indexOf('private class RawStill'));
  assert.match(still, /cameraLock\.withLock \{/, 'the still is never taken during a glance or rebind');
  assert.match(still, /withTimeoutOrNull\(timeoutMs\)/);
});

// ---------------------------------------------------------------- 3. privacy toggle

test('native: camera disabled is remembered for the engine lifetime, blank frames stall, failures reach MAX_RETRIES', () => {
  const engine = read('android/app/src/main/java/org/phoneproctor/companion/media/PhoneMediaEngine.kt');
  const teardown = engine.slice(engine.indexOf('private fun teardown()'), engine.indexOf('// ------------------------------------------------------------------ thermal'));
  assert.match(teardown, /cameraDisabled = false/, 'the per-session flag is cleared');
  assert.doesNotMatch(teardown, /cameraDisabledSeen/, 'the lifetime flag is not');
  assert.match(engine, /if \(error\.code == CameraState\.ERROR_CAMERA_DISABLED\) \{ cameraDisabled = true; cameraDisabledSeen = true \}/);
  // Blank-frame detection: about every 2 s, 5 s of near-black flat frames counts as stalled.
  assert.match(engine, /const val BLANK_SAMPLE_MS = 2_000L/);
  assert.match(engine, /const val BLANK_STALL_MS = 5_000L/);
  assert.match(engine, /val blankLimit = if \(cameraDisabledSeen\) 0L else BLANK_STALL_MS/);
  assert.match(engine, /\?: \(if \(disabled\) backCapturer else null\) \?: blank \?: return@withLock null/);
  assert.match(engine, /!cameraDisabled && watchedTracks\(\)\.all \{ sampleLuma\(it\)\?\.blank == false \}/, 'a rebind only counts with frames that are not blank');
  assert.match(engine, /if \(cameraDisabledSeen && sampleLuma\(backTrack\)\?\.blank != false\)/, 'a restarted session does not publish blank video');
  // Failure count: reset only after a stable, stall-free connection.
  const supervise = engine.slice(engine.indexOf('private suspend fun supervise('), engine.indexOf('/** One connection:'));
  assert.doesNotMatch(supervise, /if \(connected\.isCompleted\) failures = 0/);
  assert.match(supervise, /if \(connected\.isCompleted && \(stable \|\| healthyFor >= STABLE_MS\)\) failures = 0/);
  // A long healthy session that ends with one stall still resets the count.
  assert.match(engine, /if \(healthySince != 0L && now - healthySince >= STABLE_MS\) stable = true\r?\n\s*healthySince = now/);
  assert.match(engine, /healthySince = now\r?\n/, 'every stall restarts the healthy period');
});

// Mirror of FrameLuma.of/isBlank, to check the thresholds against typical frames.
function luma(pixels, width, height, step = 8) {
  let n = 0; let sum = 0; let squares = 0;
  for (let row = 0; row < height; row += step) for (let col = 0; col < width; col += step) { const v = pixels(col, row); sum += v; squares += v * v; n++; }
  const mean = sum / n;
  return {mean, variance: Math.max(0, squares / n - mean * mean)};
}

test('blank-frame thresholds: privacy-toggle black is blank; a dark room, a dim scene and a normal scene are not', () => {
  const kt = read('android/app/src/main/java/org/phoneproctor/companion/media/FrameLuma.kt');
  const maxMean = Number(/BLANK_MAX_MEAN = ([\d.]+)/.exec(kt)[1]);
  const maxVariance = Number(/BLANK_MAX_VARIANCE = ([\d.]+)/.exec(kt)[1]);
  const step = Number(/const val STEP = (\d+)/.exec(kt)[1]);
  const blank = f => f.mean <= maxMean && f.variance <= maxVariance;
  const W = 1280; const H = 720;
  let seed = 7;
  const noise = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 - 0.5; };
  assert.equal(blank(luma(() => 0, W, H, step)), true, 'all-zero frames');
  assert.equal(blank(luma(() => 16, W, H, step)), true, 'video black');
  assert.equal(blank(luma(() => 16 + Math.round(noise() * 4), W, H, step)), true, 'video black with a little encoder noise');
  assert.equal(blank(luma((x, y) => (x > 400 && x < 800 && y > 200 && y < 500 ? 70 : 12), W, H, step)), false, 'a dark room with a lit screen');
  assert.equal(blank(luma(() => 40 + Math.round(noise() * 6), W, H, step)), false, 'a dim but visible scene');
  assert.equal(blank(luma((x, y) => (x + y) % 256, W, H, step)), false, 'a normal scene');
});

// ---------------------------------------------------------------- 4. notification shade, 6. Stop dialog

function detector({active = true, expected = false} = {}) {
  const clock = fakeTimers();
  const left = [];
  const state = {active, expected};
  const d = new L.LeaveDetector({onLeave: (reason, kind) => left.push([kind, reason]), active: () => state.active, expected: () => state.expected,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout});
  return {d, clock, left, state};
}

test('a short notification shade pull does not end the session; about 15 s does', async () => {
  assert.equal(L.BLUR_GRACE_MS, 15000);
  const t = detector();
  t.d.focus(false); // shade pulled down
  await t.clock.advance(3000);
  t.d.focus(true); // and up again
  await t.clock.advance(60000);
  same(t.left, [], 'a 3 s shade pull (the judge case) keeps sharing');
  t.d.focus(false);
  await t.clock.advance(14000);
  same(t.left, []);
  await t.clock.advance(1000);
  assert.equal(t.left.length, 1);
  assert.equal(t.left[0][0], 'blur');
  assert.match(t.left[0][1], /notification shade/);
});

test('an expected focus loss (the Stop dialog) is capped at 30 s, then counts as leaving', async () => {
  assert.equal(L.EXPECTED_FOCUS_CAP_MS, 30000);
  const t = detector({expected: true});
  t.d.focus(false); // the dialog takes focus
  await t.clock.advance(29999);
  same(t.left, []);
  await t.clock.advance(1);
  same(t.left.map(x => x[0]), ['blur'], 'a dialog left open (or something above it) is leaving after 30 s');

  // The judge sequence: the dialog, then the shade over it. Nothing is ignored forever.
  const j = detector({expected: true});
  j.d.focus(false);
  j.d.focus(true);
  j.d.focus(false);
  await j.clock.advance(L.EXPECTED_FOCUS_CAP_MS);
  same(j.left.map(x => x[0]), ['blur']);
  assert.equal(j.clock.count(), 0);

  // Dialog answered in time: focus returns, nothing happens.
  const u = detector({expected: true});
  u.d.focus(false);
  await u.clock.advance(5000);
  u.state.expected = false;
  u.d.recheck();
  u.d.focus(true);
  await u.clock.advance(60000);
  same(u.left, []);

  // Dialog closed but something else kept focus: the normal grace period from then.
  const v = detector({expected: true});
  v.d.focus(false);
  await v.clock.advance(10000);
  v.state.expected = false;
  v.d.recheck();
  await v.clock.advance(L.BLUR_GRACE_MS - 1);
  same(v.left, []);
  await v.clock.advance(1);
  same(v.left.map(x => x[0]), ['blur']);

  // A dialog opened during an unexpected focus loss gets its capped time, not forever.
  const w = detector();
  w.d.focus(false);
  w.state.expected = true;
  await w.clock.advance(L.BLUR_GRACE_MS);
  same(w.left, []);
  await w.clock.advance(L.EXPECTED_FOCUS_CAP_MS);
  same(w.left.map(x => x[0]), ['blur']);

  // Unpaired meanwhile: nothing to stop.
  const x = detector({expected: true});
  x.d.focus(false);
  x.state.active = false;
  await x.clock.advance(L.EXPECTED_FOCUS_CAP_MS);
  same(x.left, []);
});

test('the shade is explained on the Help and Pair screens and in the live video notification', () => {
  const help = read('src/screens/HelpScreen.js');
  const pair = read('src/screens/PairScreen.js');
  const service = read('android/app/src/main/java/org/phoneproctor/companion/media/PhoneMediaService.kt');
  assert.match(help, /Pulling down notifications for more than 15 seconds stops sharing/);
  const leaving = /export const LEAVING = '([^']+)'/.exec(pair)[1];
  assert.match(leaving, /pulling down notifications for more than 15 seconds stops sharing/);
  assert.match(pair, /title="Leaving the app" detail=\{LEAVING\}/);
  assert.match(pair, /This phone is paired and sharing\. \$\{LEAVING\}/);
  assert.match(service, /const val TEXT = "Your exam can see this phone's camera\. Leaving the app, or pulling down notifications for more than 15 seconds, stops sharing\."/);
  assert.match(service, /\.setContentText\(TEXT\)/);
});

// ---------------------------------------------------------------- 5. Pair copy

test('Pair KEPT and CONSENT match the phone.live_video.v2 notice: clips start at the flag, plus retention', () => {
  const pair = read('src/screens/PairScreen.js');
  const kept = /export const KEPT = '([^']+)'/.exec(pair)[1];
  const consent = /export const CONSENT = '([^']+)'/.exec(pair)[1];
  for (const text of [kept, consent]) {
    assert.doesNotMatch(text, /around/, 'clips never cover the time before a flag');
    assert.match(text, /short clip \(usually 30 seconds, at most 2 minutes\) that starts when an automatic check flags a moment/);
    assert.match(text, /[Nn]othing before the flag is recorded/);
    assert.match(text, /still photo/);
    assert.match(text, /one year after the exam closes/);
    assert.match(text, /about 90 days after the exam closes/);
    assert.match(text, /appeal or a legal reason/);
  }
  assert.match(kept, /room scan, desk check, ear check and phone placement/);
  assert.match(consent, /front camera/, 'the front camera stays disclosed in the built-in text');
});
