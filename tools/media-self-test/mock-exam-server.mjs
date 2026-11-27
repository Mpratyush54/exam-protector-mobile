#!/usr/bin/env node
// Development only: a minimal stand-in for the exam server's phone endpoints so
// the full Status flow (pair -> phone-status -> media/token -> live video) can be
// exercised on an emulator with a local `livekit-server --dev`. Not the real
// contract implementation (see Phone-Proctor server/src/media.ts and evidence.ts).
//   node mock-exam-server.mjs [port=27870] [livekitUrl=ws://10.0.2.2:27880] [mode=livekit|preview]
// mode=preview answers media/token with 409, so the app falls back to snapshots.
import {createServer} from 'node:http';
import {createHmac, randomBytes, randomUUID} from 'node:crypto';

const port = Number(process.argv[2] || 27870);
const livekitUrl = process.argv[3] || 'ws://10.0.2.2:27880';
const mode = process.argv[4] || 'livekit';
const session = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
const device = randomUUID();
const secret = randomBytes(16).toString('hex');
let state = 'IN_EXAM';
const b64 = v => Buffer.from(JSON.stringify(v)).toString('base64url');
function token() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({alg: 'HS256', typ: 'JWT'});
  const body = b64({iss: 'devkey', sub: `${session}:${device}:phone`, nbf: now - 5, iat: now, exp: now + 600,
    video: {room: 'exam-test', roomJoin: true, canPublish: true, canSubscribe: false, canPublishData: false, canUpdateOwnMetadata: false, canPublishSources: ['camera']}});
  return {token: `${head}.${body}.${createHmac('sha256', 'secret').update(`${head}.${body}`).digest('base64url')}`, expires_at: new Date((now + 600) * 1000).toISOString()};
}
const send = (res, status, body) => { res.writeHead(status, {'content-type': 'application/json'}); res.end(JSON.stringify(body ?? {})); };
createServer((req, res) => {
  const authorized = req.headers.authorization === `Bearer ${secret}` && req.headers['x-device-credential-id'] === device;
  const path = req.url.split('?')[0];
  console.log(new Date().toISOString(), req.method, path);
  if (path === `/api/v1/sessions/${session}/phone-pair`) return send(res, 200, {session_id: session, kind: 'phone', can_register_agent: false, device_credential_id: device, refresh_token: secret});
  if (path === '/mock/state') { state = new URL(req.url, 'http://x').searchParams.get('state') || state; return send(res, 200, {state}); }
  if (!authorized) return send(res, 401, {error: 'invalid device credential'});
  if (path.endsWith('/phone-status')) return send(res, 200, {desired: state, observed: state, camera_enabled: true, may_capture: state === 'IN_EXAM', storage_configured: true, laptop_ready: true});
  if (path.endsWith('/media/token')) return mode === 'livekit' && state === 'IN_EXAM' ? send(res, 200, {url: livekitUrl, room: 'exam-test', identity: `${session}:${device}:phone`, sources: ['camera'], ...token()}) : send(res, 409, {error: 'live media not allowed'});
  if (path.endsWith('/phone-unpair')) { res.writeHead(204); return res.end(); }
  if (path.endsWith('/phone-snapshots')) return send(res, 201, {stored: true, asset_id: randomUUID(), received_at: new Date().toISOString()});
  send(res, 404, {error: 'not found'});
}).listen(port, '127.0.0.1', () => console.log(`mock exam server on ${port}, session ${session}, mode ${mode}`));
