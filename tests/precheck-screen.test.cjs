// PrecheckScreen behaviour, rendered with a minimal hooks runtime (no React
// renderer in this project): Cancel/Back/unmount/background cancel the step on
// the server, live-video waits name the reason and offer help after 20 s, the
// ear check is spoken and finishes on its own, and the room scan sends the
// gyroscope estimate in notes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const babel = require('@babel/core');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const compile = (code, jsx = false) => babel.transformSync(code, {babelrc: false, configFile: false,
  plugins: [...(jsx ? [['@babel/plugin-transform-react-jsx', {runtime: 'automatic'}]] : []), '@babel/plugin-transform-modules-commonjs']}).code;
const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)); };
const sameDeps = (a, b) => !!a && !!b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

/** Fake clock shared by the screen (Date.now, setTimeout, setInterval). */
function fakeClock() {
  const timers = new Map();
  let next = 0;
  const c = {
    t: 1_800_000_000_000,
    Date: {now: () => c.t},
    setTimeout: (fn, ms) => { timers.set(++next, {fn, at: c.t + ms}); return next; },
    setInterval: (fn, ms) => { timers.set(++next, {fn, at: c.t + ms, every: ms}); return next; },
    clear: id => { timers.delete(id); },
    async advance(ms, onTick) {
      const until = c.t + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, x]) => x.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, timer] = due;
        c.t = timer.at;
        if (timer.every) timer.at += timer.every; else timers.delete(id);
        timer.fn();
        await onTick?.();
      }
      c.t = until;
      await onTick?.();
    },
  };
  return c;
}

/** Minimal hooks runtime: enough for one function component with state, refs, callbacks and effects. */
function hooksRuntime() {
  let slots = [];
  let index = 0;
  let pending = [];
  let dirty = false;
  const React = {
    useState(init) {
      const k = index++;
      if (!(k in slots)) slots[k] = {v: typeof init === 'function' ? init() : init};
      const slot = slots[k];
      return [slot.v, value => { const v = typeof value === 'function' ? value(slot.v) : value; if (!Object.is(v, slot.v)) { slot.v = v; dirty = true; } }];
    },
    useRef(init) { const k = index++; if (!(k in slots)) slots[k] = {current: init}; return slots[k]; },
    useMemo(fn, deps) { const k = index++; const s = slots[k]; if (s && sameDeps(s.deps, deps)) return s.v; slots[k] = {v: fn(), deps}; return slots[k].v; },
    useCallback(fn, deps) { return React.useMemo(() => fn, deps); },
    useEffect(fn, deps) {
      const k = index++;
      const s = slots[k];
      if (s && deps && sameDeps(s.deps, deps)) return;
      pending.push(() => { s?.cleanup?.(); const cleanup = fn(); slots[k] = {deps, cleanup: typeof cleanup === 'function' ? cleanup : null}; });
    },
  };
  React.default = React;
  return {
    React,
    render(Component, props) {
      let tree;
      for (let guard = 0; guard < 50; guard++) {
        dirty = false; index = 0; pending = [];
        tree = Component(props);
        for (const run of pending) run();
        if (!dirty) return tree;
      }
      throw new Error('render loop');
    },
    get dirty() { return dirty; },
    unmount() { for (const s of slots) s?.cleanup?.(); slots = []; },
  };
}

function walk(node, out = []) {
  if (node == null || typeof node !== 'object') return out;
  if (Array.isArray(node)) { node.forEach(n => walk(n, out)); return out; }
  out.push(node);
  walk(node.props?.children, out);
  return out;
}
const textOf = node => {
  const parts = [];
  for (const n of walk(node)) for (const c of [].concat(n.props?.children ?? [])) if (typeof c === 'string' || typeof c === 'number') parts.push(String(c));
  return parts.join(' ');
};

function mount({stepName = 'room_scan', state = 'pending', media, motion = null, startResult = {ok: true, state: 'in_progress'}} = {}) {
  const clock = fakeClock();
  const hooks = hooksRuntime();
  const handlers = {back: [], app: []};
  const voiceCalls = [];
  const motionModule = motion ? {start: async () => ({available: true}), read: async () => motion(clock.t), stop: () => {}} : {start: async () => ({available: false}), read: async () => ({available: false}), stop: () => {}};
  const RN = new Proxy({
    StyleSheet: {create: x => x, absoluteFill: {}, absoluteFillObject: {}, hairlineWidth: 1},
    NativeModules: {RoomScanMotion: motionModule},
    BackHandler: {addEventListener: (name, fn) => { handlers.back.push(fn); return {remove: () => { handlers.back = handlers.back.filter(f => f !== fn); }}; }},
    AppState: {addEventListener: (name, fn) => { handlers.app.push(fn); return {remove: () => { handlers.app = handlers.app.filter(f => f !== fn); }}; }},
    useWindowDimensions: () => ({width: 400, height: 800}),
  }, {get: (target, key) => (key in target ? target[key] : String(key))});
  const deep = new Proxy(function () {}, {get: (target, key) => (key === Symbol.toPrimitive ? () => '' : deep)});
  const theme = {__esModule: true, useTheme: () => deep, radii: deep, spacing: deep, touch: deep, type: deep};
  const stub = name => new Proxy(function () {}, {get: (target, key) => key === '__esModule' ? true : key === 'default' ? name : String(key)});
  const context = {URL, AbortController, Promise, Math, Number, String, JSON, Set, Object, Array, console,
    Date: clock.Date, setTimeout: clock.setTimeout, clearTimeout: clock.clear, setInterval: clock.setInterval, clearInterval: clock.clear, globalThis: {AbortController}};
  const cache = {};
  const loadFile = (file, jsx) => {
    if (cache[file]) return cache[file];
    const module_ = {exports: {}};
    cache[file] = module_.exports;
    vm.runInNewContext(compile(read(file), jsx), {...context, module: module_, exports: module_.exports, require: requireStub});
    return module_.exports;
  };
  function requireStub(name) {
    if (name === 'react') return hooks.React;
    if (name === 'react/jsx-runtime') return require(name);
    if (name === 'react-native') return RN;
    if (name === '../theme') return theme;
    if (name === '../services/PrecheckSession') return loadFile('src/services/PrecheckSession.js');
    if (name === '../services/CheckGuide') return loadFile('src/services/CheckGuide.js');
    return stub(name);
  }
  const Screen = loadFile('src/screens/PrecheckScreen.js', true).default;
  const calls = [];
  const precheck = {
    start: async name => { calls.push(['start', name]); return startResult; },
    complete: async (name, opts) => { calls.push(['complete', name, opts]); return {ok: true, state: 'submitted'}; },
    cancel: async name => { calls.push(['cancel', name]); return {ok: true, state: 'pending'}; },
  };
  const voice = {prepare: async () => ({tts: true, quiet: false}), play: cue => voiceCalls.push(cue), stop: () => voiceCalls.push('stop'), speaks: true};
  const closed = [];
  const retries = [];
  const props = {stepName, step: {step: stepName, state, attempt: 1, performed_on: 'phone', instructions: ''}, notice: '',
    media: media || {mode: 'live', state: 'connected', stalled: false, published: true, liveSince: clock.t - 10000},
    precheck, onClose: () => closed.push(true), onRetryVideo: () => retries.push(true), voice, insets: {}};
  const h = {
    clock, calls, voiceCalls, closed, retries, handlers, props,
    tree: null,
    rerender(patch = {}) { Object.assign(props, patch); h.tree = hooks.render(Screen, {...props}); return h.tree; },
    async settle() { for (let i = 0; i < 5; i++) { await flush(); h.rerender(); } },
    buttons() { return walk(h.tree).filter(n => n.type === 'Button'); },
    button(label) { const b = h.buttons().find(x => (typeof label === 'string' ? x.props.label === label : label.test(x.props.label))); assert.ok(b, `button ${label}: ${h.buttons().map(x => x.props.label)}`); return b; },
    text() { return textOf(h.tree); },
    async press(label) { h.button(label).props.onPress(); await h.settle(); },
    async advance(ms) { await clock.advance(ms, async () => { await flush(2); h.rerender(); }); await h.settle(); },
    unmount() { hooks.unmount(); },
  };
  h.rerender();
  return h;
}

const kinds = h => h.calls.map(c => c[0]);

test('Cancel during a check cancels the step on the server', async () => {
  const h = mount();
  await h.settle();
  await h.press('Start');
  assert.deepEqual(kinds(h), ['start']);
  await h.advance(1000);
  await h.press('Cancel');
  assert.deepEqual(kinds(h), ['start', 'cancel']);
  assert.equal(h.button('Start').props.disabled, false, 'back to the start, ready to try again');
});

test('Android Back and the header X during a check cancel it, then close', async () => {
  const h = mount();
  await h.settle();
  await h.press('Start');
  assert.equal(h.handlers.back.length, 1);
  h.handlers.back[0]();
  await h.settle();
  assert.deepEqual(kinds(h), ['start', 'cancel']);
  assert.equal(h.closed.length, 1);
  const idle = mount();
  await idle.settle();
  idle.handlers.back[0]();
  assert.deepEqual(kinds(idle), [], 'nothing to cancel before Start');
  assert.equal(idle.closed.length, 1);
});

test('the screen closing mid-check (unmount) cancels the step', async () => {
  const h = mount();
  await h.settle();
  await h.press('Start');
  h.unmount();
  assert.deepEqual(kinds(h), ['start', 'cancel']);
  assert.ok(h.voiceCalls.includes('stop'), 'speech stops');
});

test('the app going to the background mid-check cancels the step and says why', async () => {
  const h = mount();
  await h.settle();
  await h.press('Start');
  for (const fn of h.handlers.app) fn('background');
  await h.settle();
  assert.deepEqual(kinds(h), ['start', 'cancel']);
  assert.match(h.text(), /stopped because the app was not on screen/);
});

test('ear check: spoken prompts and beeps, and it completes on its own (no Done tap) with notes', async () => {
  const h = mount({stepName: 'ear_check'});
  await h.settle();
  await h.press('Start');
  assert.match(h.button(/Follow the spoken prompts/).props.label, /Follow/);
  assert.equal(h.button(/Follow the spoken prompts/).props.disabled, true);
  await h.advance(16000);
  const said = h.voiceCalls.filter(c => c && c.say).map(c => c.say);
  assert.deepEqual(said.slice(1, 5), ['Turn your head to the left.', 'Hold.', 'Now turn your head to the right.', 'Hold.']);
  assert.ok(said.includes('Done. You can look at the screen now.'));
  assert.ok(h.voiceCalls.some(c => c && c.cue === 'next'), 'a distinct beep per step');
  const complete = h.calls.find(c => c[0] === 'complete');
  assert.ok(complete, 'completed without a tap');
  const notes = JSON.parse(complete[2].notes);
  assert.ok(notes.duration_ms >= 15500);
  assert.equal(notes.voice, true);
  assert.equal(h.calls.filter(c => c[0] === 'complete').length, 1, 'only once');
});

test('room scan: the gyroscope estimate is sent with complete in notes; Done appears at 340°', async () => {
  let began = null;
  const h = mount({motion: t => { began ??= t; const deg = Math.max(0, (t - began - 3000) / 1000 * 25); return {available: true, coverage: Math.min(360, deg), yaw: deg}; }});
  await h.settle();
  await h.press('Start');
  await h.advance(10000);
  assert.equal(h.button(/Keep going/).props.disabled, true);
  await h.advance(8000);
  assert.ok(h.voiceCalls.some(c => c && c.say === 'Halfway. Keep going.'));
  await h.press('Done');
  const complete = h.calls.find(c => c[0] === 'complete');
  const notes = JSON.parse(complete[2].notes);
  assert.ok(notes.gyro_deg >= 340, JSON.stringify(notes));
  assert.ok(notes.duration_ms >= 17000);
  assert.equal(notes.fast_warnings, 0);
});

test('a video check waits for the published track to settle before Start', async () => {
  const h = mount();
  h.rerender({media: {mode: 'live', state: 'connected', stalled: false, published: true, liveSince: h.clock.t}});
  await h.settle();
  assert.equal(h.button('Start').props.disabled, true);
  assert.match(h.text(), /Getting the check ready/);
  await h.advance(3000);
  assert.equal(h.button('Start').props.disabled, false);
});

test('no live video: the real reason, then after 20 s "ask your invigilator" and a retry button', async () => {
  const h = mount({media: {mode: 'fallback', state: 'idle', reason: 'not_configured', stalled: false, published: false, liveSince: 0}});
  await h.settle();
  assert.equal(h.button('Start').props.disabled, true);
  assert.match(h.text(), /not set up on the exam server/);
  assert.doesNotMatch(h.text(), /Ask your invigilator for help/);
  await h.advance(21000);
  assert.match(h.text(), /Ask your invigilator for help/);
  await h.press('Try live video again');
  assert.equal(h.retries.length, 1);
  assert.doesNotMatch(h.text(), /Ask your invigilator for help/, 'the wait starts over');
  h.rerender({media: {mode: 'fallback', state: 'idle', reason: 'NO_CAMERA_PERMISSION'}});
  assert.match(h.text(), /Camera access is off/);
});

test('a failed send continues the same run (the ear check does not start over) and Done stays available', async () => {
  const h = mount({stepName: 'ear_check'});
  let fail = true;
  h.props.precheck.complete = async (name, opts) => { h.calls.push(['complete', name, opts]); if (fail) { fail = false; return {ok: false, message: 'Could not reach the exam server.'}; } return {ok: true, state: 'submitted'}; };
  await h.settle();
  await h.press('Start');
  await h.advance(16000);
  assert.equal(h.calls.filter(c => c[0] === 'complete').length, 1);
  assert.match(h.text(), /Could not reach the exam server/);
  const spoken = h.voiceCalls.filter(c => c && c.say).length;
  await h.advance(3000);
  assert.equal(h.voiceCalls.filter(c => c && c.say).length, spoken, 'no prompt is repeated');
  await h.press('Done');
  assert.equal(h.calls.filter(c => c[0] === 'complete').length, 2);
});

test('App: a check left open is cancelled before unpairing; pairing failures are logged in release too', () => {
  const app = read('App.js');
  assert.match(app, /const leaving = precheckRef\.current\.stop\(\);/);
  assert.match(app, /Promise\.race\(\[leaving, new Promise\(resolve => setTimeout\(resolve, CANCEL_BEFORE_UNPAIR_MS\)\)\]\)\.finally\(\(\) => unpairPhone\(apiBase, credential\)\)/);
  assert.doesNotMatch(app, /__DEV__ && !result\.ok\) console\.warn/);
  assert.match(app, /if \(!result\.ok\) console\.warn\(`pair_phone/);
  assert.match(app, /console\.warn\(`pairing failed \(\$\{e\?\.name \|\| 'Error'\}\): \$\{reason\}`\)/);
  assert.doesNotMatch(app, /console\.\w+\([^)]*(refresh_token|pairingToken|credential\b)/, 'no secrets in logs');
  assert.match(app, /onRetryVideo=\{retryVideo\}/);
});
