// Issue #11: React 19 warns 'A props object containing a "key" prop is being spread into JSX'
// when a spread object carries `key`. Render the placement overlay through React's real
// development JSX runtime and fail on any console.error.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const babel = require('@babel/core');

const jsxPlugins = [['@babel/plugin-transform-react-jsx', {runtime: 'automatic'}], '@babel/plugin-transform-modules-commonjs'];
const compile = code => babel.transformSync(code, {babelrc: false, configFile: false, plugins: jsxPlugins}).code;

// Any property of a stub module is a host-component name or a harmless value.
const stub = name => new Proxy(function () {}, {get: (target, key) => key === '__esModule' ? true : key === 'default' ? name : key === 'create' ? x => x : String(key)});
const RN = {StyleSheet: {create: x => x, absoluteFill: {}, absoluteFillObject: {}}, NativeModules: {}};
const theme = new Proxy({}, {get: () => new Proxy({}, {get: () => 0})});

function load(code) {
  const module_ = {exports: {}};
  const requireStub = name => {
    if (name === 'react' || name === 'react/jsx-runtime') return require(name);
    if (name === 'react-native') return RN;
    if (name === '../theme') return theme;
    return stub(name);
  };
  vm.runInNewContext(compile(code), {module: module_, exports: module_.exports, require: requireStub, console, Math, Number, String});
  return module_.exports;
}

function errorsWhile(fn) {
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.map(String).join(' '));
  try { fn(); } finally { console.error = original; }
  return errors;
}

test('the detector catches a key spread into JSX (control)', () => {
  const {Bad} = load("import {Circle} from 'react-native-svg'; export function Bad() { const p = {key: 'a', x: 1}; return <Circle {...p}/>; }");
  const errors = errorsWhile(() => Bad());
  assert.ok(errors.some(e => e.includes('"key" prop is being spread into JSX')), errors.join('\n'));
});

test('the placement overlay spreads no key into JSX', () => {
  const {PlacementOutline} = load(fs.readFileSync(require.resolve('../src/screens/PrecheckScreen.js'), 'utf8'));
  let tree;
  const errors = errorsWhile(() => { tree = PlacementOutline(); });
  assert.deepEqual(errors, []);
  const children = [].concat(...tree.props.children.map(c => [].concat(c)));
  assert.equal(children.length, 11, '4 shapes twice + 3 labels');
  const keys = children.map(c => c.key);
  assert.equal(new Set(keys).size, keys.length, 'keys are unique');
  for (const child of children) assert.equal(child.props.key, undefined);
});
