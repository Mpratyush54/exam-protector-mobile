#!/usr/bin/env node
// Development only: a minimal stand-in for the exam server's phone endpoints so
// the full Status flow (pair -> phone-status -> media/token -> live video) can be
// exercised on an emulator with a local `livekit-server --dev`. Not the real
// contract implementation (see Phone-Proctor server/src/media.ts and evidence.ts).
//   node mock-exam-server.mjs [port=27870] [livekitUrl=ws://10.0.2.2:27880] [mode=livekit|preview]
// mode=preview answers media/token with 409, so the app falls back to snapshots.
//
// Pre-exam checks (contract v1, phone endpoints only) with scripted verdicts:
//   GET  /api/v1/sessions/:id/checks, POST .../checks/:step/start, POST .../checks/:step/complete
// The session starts in READY (env STATE=IN_EXAM for the old behaviour). After a
// complete, the step is "submitted" for VERDICT_DELAY_MS (default 2500) and then gets
// the next scripted verdict. Script via env VERDICTS, e.g.
//   VERDICTS="room_scan=pass;desk_sweep=review;ear_check=review;placement=fail,pass"
// (that is the default). Helpers: /mock/state?state=IN_EXAM, /mock/redo?step=desk_sweep,
// /mock/checks (dump), /mock/pass (every phone step passed), /mock/rescan (in the exam: room_scan and placement back to
// pending, as the server does after a long laptop outage, #118; the phone may then
// start and complete them in IN_EXAM until both pass). Placement stills are written to STILLS_DIR (default artifacts/mock-stills).
// pair_phone: the app starts and completes it once live video is connected; it passes
// when a media token was issued (the real server checks the phone camera track is live).
// PAIR_AUTO=1 instead passes it when the token is issued (the server-side auto-pass).
import {createServer} from 'node:http';
import {mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash, createHmac, randomBytes, randomUUID} from 'node:crypto';

const port = Number(process.argv[2] || 27870);
const livekitUrl = process.argv[3] || 'ws://10.0.2.2:27880';
const mode = process.argv[4] || 'livekit';
const session = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
const device = randomUUID();
const secret = randomBytes(16).toString('hex');
let state = process.env.STATE || 'READY';
let mediaIssued = false;
let rescan = false;
const RESCAN_STEPS = ['room_scan', 'placement'];
const verdictDelay = Number(process.env.VERDICT_DELAY_MS || 2500);
const stillsDir = process.env.STILLS_DIR || 'artifacts/mock-stills';
const script = {};
for (const part of (process.env.VERDICTS || 'room_scan=pass;desk_sweep=review;ear_check=review;placement=fail,pass').split(';')) {
  const [step, list] = part.split('=');
  if (step && list) script[step.trim()] = list.split(',').map(v => v.trim());
}
const REASONS = {pass: '', review: 'Sent to your invigilator for review.', fail: 'The laptop screen code was not visible. Move the phone so the laptop screen is in view.'};
const PHONE = ['pair_phone', 'room_scan', 'desk_sweep', 'ear_check', 'placement'];
const checks = Object.fromEntries(PHONE.map(step => [step, {step, required: true, state: 'pending', attempt: 1, performed_on: 'phone', instructions: '', message: ''}]));
checks.id_face = {step: 'id_face', required: true, state: 'passed', attempt: 1, performed_on: 'laptop', instructions: '', message: ''};
// Consent notices (copy of the phone notices in Phone-Proctor server/consent/notices.v1.json).
const NOTICES = [
  {id: 'phone.snapshot.v1', device: 'phone', capabilities: ['snapshot'], text: {en: "This phone will take still photos of your desk and screen while your exam is running and send them to your institution's exam service. Invigilators assigned to your exam can see them. Photos linked to a flag are kept for review for up to one year after the exam closes; other photos are deleted about 90 days after the exam closes, unless your institution must keep them longer for an appeal or a legal reason."}},
  {id: 'phone.live_video.v1', device: 'phone', capabilities: ['live_video'], text: {en: 'This phone will stream live video of your desk to the invigilators assigned to your exam while it is running. Live video is watched as it happens and is not recorded or stored.'}},
].map(n => ({...n, sha256: {en: createHash('sha256').update(n.text.en, 'utf8').digest('hex')}}));
const ready = () => Object.values(checks).every(c => !c.required || c.state === 'passed');
const readBody = req => new Promise(resolve => { let data = ''; req.on('data', c => { data += c; }); req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (_) { resolve(null); } }); });
function verdict(step) {
  const c = checks[step];
  if (rescan && RESCAN_STEPS.every(s => s === step || checks[s].state === 'passed')) setTimeout(() => { if (RESCAN_STEPS.every(s => checks[s].state === 'passed')) { rescan = false; console.log(new Date().toISOString(), 'rescan cleared'); } }, 0);
  const list = script[step] || ['pass'];
  const v = list[Math.min(c.attempt - 1, list.length - 1)];
  c.state = v === 'pass' ? 'passed' : v === 'fail' ? 'failed' : 'needs_review';
  c.message = REASONS[v] || '';
  console.log(new Date().toISOString(), 'verdict', step, 'attempt', c.attempt, '->', c.state);
}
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
  if (path === '/api/v1/consent/notices') return process.env.CONSENT === 'off' ? send(res, 404, {error: 'not found'}) : send(res, 200, {version: 'v1', default_locale: 'en', notices: NOTICES});
  if (path === '/mock/checks') return send(res, 200, {steps: Object.values(checks), ready: ready()});
  if (path === '/mock/pass') {
    for (const step of PHONE) Object.assign(checks[step], {state: 'passed', message: ''});
    return send(res, 200, {steps: Object.values(checks)});
  }
  if (path === '/mock/rescan') {
    rescan = true;
    for (const step of RESCAN_STEPS) Object.assign(checks[step], {state: 'pending', attempt: Math.min(3, checks[step].attempt + 1), message: 'Your laptop was offline for a while. Scan your room and place your phone again to continue.'});
    console.log(new Date().toISOString(), 'rescan required');
    return send(res, 200, {steps: RESCAN_STEPS.map(step => checks[step])});
  }
  if (path === '/mock/redo') {
    const step = new URL(req.url, 'http://x').searchParams.get('step');
    if (!checks[step]) return send(res, 404, {error: 'unknown step'});
    Object.assign(checks[step], {state: 'pending', attempt: checks[step].attempt + 1, message: 'Please do this check again more slowly.'});
    return send(res, 200, checks[step]);
  }
  if (!authorized) return send(res, 401, {error: 'invalid device credential'});
  if (path.endsWith('/phone-status')) return send(res, 200, {desired: state, observed: state, camera_enabled: true, may_capture: state === 'IN_EXAM', storage_configured: true, laptop_ready: true});
  if (path.endsWith('/consent') && req.method === 'POST') return readBody(req).then(body => {
    const records = (body?.consents || []).map(c => ({c, notice: NOTICES.find(n => n.id === c.notice_id)}));
    if (!records.length || records.some(r => !r.notice)) return send(res, 400, {error: 'unknown notice'});
    if (records.some(r => r.notice.sha256[r.c.locale || 'en'] !== r.c.notice_sha256)) return send(res, 409, {code: 'NOTICE_MISMATCH', error: 'notice text mismatch'});
    console.log(new Date().toISOString(), 'consent recorded', records.map(r => `${r.c.notice_id}:${r.c.granted}`).join(' '));
    return send(res, 201, {records: records.map(r => ({notice_id: r.c.notice_id, granted: r.c.granted}))});
  });
  const check = /\/checks\/([a-z_]+)\/(start|complete)$/.exec(path);
  if (path.endsWith('/checks') && req.method === 'GET') return send(res, 200, {steps: Object.values(checks), ready: ready()});
  if (check && req.method === 'POST') {
    const [, step, action] = check;
    const c = checks[step];
    if (!c) return send(res, 404, {error: 'unknown step'});
    if (c.performed_on !== 'phone') return send(res, 403, {error: 'This step is not performed on the phone.'});
    const recheck = state === 'IN_EXAM' && rescan && RESCAN_STEPS.includes(step);
    if (state !== 'READY' && !recheck) return send(res, 409, {error: 'The exam has already started.'});
    if (action === 'start') {
      if (c.state === 'passed') return send(res, 409, {code: 'CONFLICT', error: 'This step has already passed.'});
      if (c.state === 'failed' && c.attempt < 3) { c.attempt++; c.state = 'pending'; }
      if (!['pending', 'in_progress'].includes(c.state)) return send(res, 409, {error: `This check is ${c.state.replace('_', ' ')}.`});
      c.state = 'in_progress'; c.message = ''; c.startedAt = new Date().toISOString();
      return send(res, 200, {step, state: c.state, started_at: c.startedAt});
    }
    if (c.state !== 'in_progress') return send(res, 409, {error: 'Start this check first.'});
    return readBody(req).then(body => {
      if (!body) return send(res, 400, {error: 'invalid JSON'});
      if (step === 'placement' && body.still_base64) {
        const jpeg = Buffer.from(body.still_base64, 'base64');
        if (jpeg.length > 300000) return send(res, 413, {error: 'still too large'});
        mkdirSync(stillsDir, {recursive: true});
        const file = join(stillsDir, `placement-${c.attempt}-${Date.now()}.jpg`);
        writeFileSync(file, jpeg);
        console.log(new Date().toISOString(), 'still', file, jpeg.length, 'bytes', jpeg[0] === 0xff && jpeg[1] === 0xd8 ? 'JPEG' : 'NOT JPEG');
      }
      console.log(new Date().toISOString(), 'complete', step, 'window', c.startedAt, '->', new Date().toISOString(), 'still', !!body.still_base64);
      if (step === 'pair_phone') {
        Object.assign(c, mediaIssued ? {state: 'passed', message: ''} : {state: 'failed', message: 'This did not work. Try again.'});
        console.log(new Date().toISOString(), 'verdict pair_phone attempt', c.attempt, '->', c.state);
        return send(res, 200, {step, state: c.state});
      }
      c.state = 'submitted';
      setTimeout(() => verdict(step), verdictDelay);
      return send(res, 200, {step, state: c.state});
    });
  }
  if (path.endsWith('/media/token') && mode === 'livekit' && ['READY', 'IN_EXAM'].includes(state)) { mediaIssued = true; if (process.env.PAIR_AUTO === '1') checks.pair_phone.state = 'passed'; }
  if (path.endsWith('/media/token')) return mode === 'livekit' && ['READY', 'IN_EXAM'].includes(state) ? send(res, 200, {url: livekitUrl, room: 'exam-test', identity: `${session}:${device}:phone`, sources: ['camera'], ...token()}) : send(res, 409, {error: 'live media not allowed'});
  if (path.endsWith('/phone-unpair')) { res.writeHead(204); return res.end(); }
  if (path.endsWith('/phone-snapshots')) return readBody(req).then(body => { console.log(new Date().toISOString(), 'snapshot camera', body?.camera); send(res, 201, {stored: true, asset_id: randomUUID(), received_at: new Date().toISOString()}); });
  send(res, 404, {error: 'not found'});
}).listen(port, '127.0.0.1', () => console.log(`mock exam server on ${port}, session ${session}, mode ${mode}`));
