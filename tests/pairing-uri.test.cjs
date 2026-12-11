const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const babel = require('@babel/core');

const source = babel.transformSync(fs.readFileSync(require.resolve('../src/services/pairingUri.js'), 'utf8'), {babelrc: false, configFile: false, plugins: ['@babel/plugin-transform-modules-commonjs']}).code;
const m = {exports: {}};
vm.runInNewContext(source, {module: m, exports: m.exports, URL});
const {parsePairingUri} = m.exports;

const UUID = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
const ORIGIN = encodeURIComponent('https://exam.example.edu');
const uri = (q) => `phoneproctor://pair?${q}`;

test('valid pairing URI is parsed and normalised', () => {
  const r = parsePairingUri(uri(`v=1&o=${ORIGIN}&s=${UUID.toUpperCase()}&c=abcd1234`));
  assert.deepEqual({...r}, {ok: true, origin: 'https://exam.example.edu', sessionId: UUID, code: 'abcd1234'});
});

test('url-encoded origin with port is decoded; trailing slash is dropped', () => {
  const r = parsePairingUri(uri(`v=1&o=${encodeURIComponent('https://Exam.Example.edu:8443/')}&s=${UUID}&c=Zm9vYmFy_-x`));
  assert.equal(r.ok, true);
  assert.equal(r.origin, 'https://exam.example.edu:8443');
  assert.equal(r.code, 'Zm9vYmFy_-x');
});

test('extra parameters are ignored and order does not matter', () => {
  const r = parsePairingUri(` ${uri(`c=abcd1234&utm=x&s=${UUID}&o=${ORIGIN}&v=1&extra`)} `);
  assert.equal(r.ok, true);
  assert.equal(r.code, 'abcd1234');
});

test('wrong scheme, host or path is rejected', () => {
  for (const text of [
    `https://exam.example.edu/pair?v=1&o=${ORIGIN}&s=${UUID}&c=abcd1234`,
    `otherapp://pair?v=1&o=${ORIGIN}&s=${UUID}&c=abcd1234`,
    `phoneproctor://unpair?v=1&o=${ORIGIN}&s=${UUID}&c=abcd1234`,
    `phoneproctor://pair/extra?v=1&o=${ORIGIN}&s=${UUID}&c=abcd1234`,
    'hello world', '', null,
  ]) {
    const r = parsePairingUri(text);
    assert.equal(r.ok, false, String(text));
    assert.match(r.error, /not a Phone Proctor pairing code/);
  }
});

test('http origin is rejected in release and allowed only in development', () => {
  const text = uri(`v=1&o=${encodeURIComponent('http://10.0.2.2:8080')}&s=${UUID}&c=abcd1234`);
  const release = parsePairingUri(text);
  assert.equal(release.ok, false);
  assert.match(release.error, /insecure/);
  const dev = parsePairingUri(text, {development: true});
  assert.equal(dev.ok, true);
  assert.equal(dev.origin, 'http://10.0.2.2:8080');
  assert.equal(parsePairingUri(uri(`v=1&o=${encodeURIComponent('ftp://x.example')}&s=${UUID}&c=abcd1234`), {development: true}).ok, false);
});

test('origin with path, credentials or query is rejected', () => {
  for (const o of ['https://exam.example.edu/api', 'https://u:p@exam.example.edu', 'https://exam.example.edu?x=1', 'not a url', 'exam.example.edu']) {
    assert.equal(parsePairingUri(uri(`v=1&o=${encodeURIComponent(o)}&s=${UUID}&c=abcd1234`)).ok, false, o);
  }
});

test('bad session UUID is rejected', () => {
  for (const s of ['', 'session', '1b4e28ba-2fa1-11d2-883f-0016d3cca42', `${UUID}0`, '1b4e28ba2fa111d2883f0016d3cca427']) {
    assert.equal(parsePairingUri(uri(`v=1&o=${ORIGIN}&s=${s}&c=abcd1234`)).ok, false, s);
  }
});

test('missing or malformed code is rejected', () => {
  assert.equal(parsePairingUri(uri(`v=1&o=${ORIGIN}&s=${UUID}`)).ok, false);
  assert.equal(parsePairingUri(uri(`v=1&o=${ORIGIN}&s=${UUID}&c=`)).ok, false);
  assert.equal(parsePairingUri(uri(`v=1&o=${ORIGIN}&s=${UUID}&c=abc`)).ok, false);
  assert.equal(parsePairingUri(uri(`v=1&o=${ORIGIN}&s=${UUID}&c=${'a'.repeat(257)}`)).ok, false);
  assert.equal(parsePairingUri(uri(`v=1&o=${ORIGIN}&s=${UUID}&c=abcd%20efgh`)).ok, false);
  assert.equal(parsePairingUri(uri(`v=1&o=${ORIGIN}&s=${UUID}&c=abcd<script>`)).ok, false);
});

test('version must be exactly 1 and known fields must not repeat', () => {
  assert.match(parsePairingUri(uri(`v=2&o=${ORIGIN}&s=${UUID}&c=abcd1234`)).error, /different version/);
  assert.equal(parsePairingUri(uri(`o=${ORIGIN}&s=${UUID}&c=abcd1234`)).ok, false);
  assert.equal(parsePairingUri(uri(`v=1&o=${ORIGIN}&s=${UUID}&c=abcd1234&c=ffff0000`)).ok, false);
  assert.equal(parsePairingUri(uri(`v=1&o=%E0%A4%A&s=${UUID}&c=abcd1234`)).ok, false);
});
