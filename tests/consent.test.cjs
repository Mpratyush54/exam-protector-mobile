const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const babel = require('@babel/core');

const SOURCE = babel.transformSync(fs.readFileSync(require.resolve('../src/services/Consent.js'), 'utf8'), {babelrc: false, configFile: false, plugins: ['@babel/plugin-transform-modules-commonjs']}).code;
const module_ = {exports: {}};
vm.runInNewContext(SOURCE, {module: module_, exports: module_.exports, require: () => ({}), Promise, setTimeout, clearTimeout, AbortController, globalThis: {AbortController}});
const C = module_.exports;
const same = (actual, expected) => assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected);

const sha = text => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const LIVE = 'This phone will stream live video of your desk to the invigilators assigned to your exam while it is running. Live video is watched as it happens and is not recorded or stored.';
const SNAP = 'This phone will take still photos of your desk and screen while your exam is running.';
const published = {version: 'v1', default_locale: 'en', notices: [
  {id: 'laptop.camera.v1', device: 'laptop', capabilities: ['camera'], text: {en: 'laptop'}, sha256: {en: sha('laptop')}},
  {id: 'phone.snapshot.v1', device: 'phone', capabilities: ['snapshot'], text: {en: SNAP}, sha256: {en: sha(SNAP)}},
  {id: 'phone.live_video.v1', device: 'phone', capabilities: ['live_video'], text: {en: LIVE}, sha256: {en: sha(LIVE)}},
]};
const reply = (status, body = {}) => ({status, ok: status >= 200 && status < 300, json: async () => body});
const credential = {session_id: '1b4e28ba-2fa1-11d2-883f-0016d3cca427', device_credential_id: 'device', refresh_token: 'private'};

function fakeFetch(...answers) {
  const calls = [];
  const fetch = async (url, init) => { calls.push({url, init}); const next = answers.shift(); if (next instanceof Error) throw next; return next; };
  return {fetch, calls};
}

test('loads the phone notices (live video first) with the published hashes, no credentials sent', async () => {
  const f = fakeFetch(reply(200, published));
  const result = await C.fetchConsentNotices({apiBase: 'https://exams.example', fetch: f.fetch});
  assert.equal(f.calls[0].url, 'https://exams.example/api/v1/consent/notices');
  assert.equal(f.calls[0].init.headers, undefined);
  assert.equal(result.status, 'ok');
  same(result.notices.map(n => n.id), ['phone.live_video.v1', 'phone.snapshot.v1']);
  assert.equal(result.notices[0].text, LIVE);
  assert.equal(result.notices[0].sha256, sha(LIVE), 'the hash is of the exact text displayed');
});

test('404 means an older server: pair with the built-in copy and no record', async () => {
  const f = fakeFetch(reply(404));
  same(await C.fetchConsentNotices({apiBase: 'https://exams.example', fetch: f.fetch}), {status: 'unsupported'});
});

test('a network failure is retried once, then reported so Pair stays disabled', async () => {
  const ok = fakeFetch(new TypeError('Network request failed'), reply(200, published));
  assert.equal((await C.fetchConsentNotices({apiBase: 'https://exams.example', fetch: ok.fetch})).status, 'ok');
  assert.equal(ok.calls.length, 2);
  const down = fakeFetch(new TypeError('Network request failed'), new TypeError('Network request failed'));
  const result = await C.fetchConsentNotices({apiBase: 'https://exams.example', fetch: down.fetch});
  assert.equal(result.status, 'error');
  assert.match(result.message, /Couldn't load the consent notice from your exam server/);
  assert.equal(down.calls.length, 2);
});

test('server errors and notices without a phone text or a valid hash are errors', async () => {
  assert.equal((await C.fetchConsentNotices({apiBase: 'https://x', fetch: fakeFetch(reply(500)).fetch})).status, 'error');
  const bad = {notices: [{id: 'phone.live_video.v1', device: 'phone', capabilities: ['live_video'], text: {en: LIVE}, sha256: {en: 'nothex'}}]};
  assert.equal((await C.fetchConsentNotices({apiBase: 'https://x', fetch: fakeFetch(reply(200, bad)).fetch})).status, 'error');
  same(C.selectPhoneNotices({notices: [published.notices[0]]}), []);
});

test('records consent with the phone credential, notice ids, hashes, locale and answer time', async () => {
  const notices = C.selectPhoneNotices(published);
  const f = fakeFetch(reply(201, {records: []}));
  assert.equal(await C.recordConsent({apiBase: 'https://exams.example', credential, notices, answeredAt: 1764300000000.4, fetch: f.fetch}), 'recorded');
  const call = f.calls[0];
  assert.equal(call.url, `https://exams.example/api/v1/sessions/${credential.session_id}/consent`);
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers.authorization, 'Bearer private');
  assert.equal(call.init.headers['x-device-credential-id'], 'device');
  same(JSON.parse(call.init.body), {consents: [
    {notice_id: 'phone.live_video.v1', notice_sha256: sha(LIVE), granted: true, locale: 'en', answered_at: 1764300000000},
    {notice_id: 'phone.snapshot.v1', notice_sha256: sha(SNAP), granted: true, locale: 'en', answered_at: 1764300000000},
  ]});
});

test('record outcomes: 409 mismatch, 404 older server, network retried once, never throws', async () => {
  const notices = C.selectPhoneNotices(published);
  const args = {apiBase: 'https://exams.example', credential, notices, answeredAt: 1};
  assert.equal(await C.recordConsent({...args, fetch: fakeFetch(reply(409, {code: 'NOTICE_MISMATCH'})).fetch}), 'mismatch');
  assert.equal(await C.recordConsent({...args, fetch: fakeFetch(reply(404)).fetch}), 'unsupported');
  const retry = fakeFetch(new TypeError('Network request failed'), reply(201));
  assert.equal(await C.recordConsent({...args, fetch: retry.fetch}), 'recorded');
  assert.equal(retry.calls.length, 2);
  assert.equal(await C.recordConsent({...args, fetch: fakeFetch(new TypeError('x'), new TypeError('x')).fetch}), 'failed');
  assert.equal(await C.recordConsent({...args, notices: [], fetch: () => assert.fail('no request without notices')}), 'failed');
});
