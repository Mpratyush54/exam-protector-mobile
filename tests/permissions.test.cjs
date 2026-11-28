const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const babel = require('@babel/core');

const SOURCE = babel.transformSync(fs.readFileSync(require.resolve('../src/services/Permissions.js'), 'utf8'), {babelrc: false, configFile: false, plugins: ['@babel/plugin-transform-modules-commonjs']}).code;
const module_ = {exports: {}};
vm.runInNewContext(SOURCE, {module: module_, exports: module_.exports});
const P = module_.exports;
const same = (actual, expected) => assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected);

test('notifications are asked only on Android 13 (API 33) and later', () => {
  same(P.pairingPermissions(29), [P.CAMERA]);
  same(P.pairingPermissions(32), [P.CAMERA]);
  same(P.pairingPermissions(33), [P.CAMERA, P.POST_NOTIFICATIONS]);
  same(P.pairingPermissions(36), [P.CAMERA, P.POST_NOTIFICATIONS]);
  same(P.pairingPermissions(undefined), [P.CAMERA]);
  same(P.pairingPermissions('ios'), [P.CAMERA]);
});

test('camera denial blocks pairing; notification denial is only a notice', () => {
  const both = [P.CAMERA, P.POST_NOTIFICATIONS];
  same(P.pairingPermissionResult(both, {[P.CAMERA]: 'granted', [P.POST_NOTIFICATIONS]: 'granted'}), {error: '', notice: ''});
  same(P.pairingPermissionResult(both, {[P.CAMERA]: 'granted', [P.POST_NOTIFICATIONS]: 'never_ask_again'}), {error: '', notice: P.NOTIFICATIONS_DENIED});
  same(P.pairingPermissionResult(both, {[P.CAMERA]: 'denied', [P.POST_NOTIFICATIONS]: 'granted'}), {error: P.CAMERA_DENIED, notice: ''});
  same(P.pairingPermissionResult([P.CAMERA], {[P.CAMERA]: 'granted'}), {error: '', notice: ''});
  same(P.pairingPermissionResult([P.CAMERA], null), {error: P.CAMERA_DENIED, notice: ''});
});

test('the manifest declares POST_NOTIFICATIONS and only the camera foreground-service type', () => {
  const manifest = fs.readFileSync(require.resolve('../android/app/src/main/AndroidManifest.xml'), 'utf8');
  assert.match(manifest, /<uses-permission android:name="android\.permission\.POST_NOTIFICATIONS" \/>/);
  assert.match(manifest, /<uses-permission android:name="android\.permission\.FOREGROUND_SERVICE_CAMERA" \/>/);
  assert.match(manifest, /android:name="\.media\.PhoneMediaService"[^>]*android:foregroundServiceType="camera"/);
  assert.match(manifest, /FOREGROUND_SERVICE_MICROPHONE" tools:node="remove"/);
  assert.match(manifest, /RECORD_AUDIO" tools:node="remove"/);
});
