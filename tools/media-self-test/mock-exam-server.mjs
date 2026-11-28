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
// Consent notices: copies of the phone notices in Phone-Proctor server/consent/
// notices.v3.json (served) and the retired phone.live_video.v2 (notices.v2.json).
// Consent is enforced like the real server (#123, server/src/consent-gate.ts):
// NOTICES=v2 serves the retired v2 set first (POST answers 409 NOTICE_RETIRED);
// /mock/notices?v=v3 switches. MINOR=1 makes the candidate a minor without the
// guardian consent reference (409 GUARDIAN_CONSENT_REQUIRED on pairing, consent,
// media token, checks, snapshots) until /mock/guardian. /mock/consent dumps the
// records. A granted:false is a withdrawal: the phone's LiveKit participant is
// removed (RoomService.RemoveParticipant) and captures are refused.
const hashed = n => ({...n, sha256: {en: createHash('sha256').update(n.text.en, 'utf8').digest('hex')}});
const NOTICES_V3 = [
  {id: "phone.snapshot.v1", device: 'phone', capabilities: ["snapshot"], text: {en: "This phone will take still photos of your desk and screen while your exam is running and send them to your institution's exam service. Invigilators assigned to your exam can see them. Photos linked to a flag are kept for review for up to one year after the exam closes; other photos are deleted about 90 days after the exam closes, unless your institution must keep them longer for an appeal or a legal reason."}},
  {id: "phone.live_video.v3", device: 'phone', capabilities: ["live_video"], text: {en: "This phone streams live video from both of its cameras to the invigilators assigned to your exam while it is running. The back camera shows your desk and laptop. The front camera shows the room and you, and invigilators may look through it at random moments during the exam. Live video is watched as it happens. What is recorded: the room scan, desk check, ear check and phone placement before the exam are recorded on video. When an automatic check flags a moment, the camera frame that raised the flag is kept as a still photo, and the cameras are recorded in a short clip (usually 30 seconds, at most 2 minutes) that starts when the flag is raised; nothing before the flag is recorded. Phone placement reference: when an invigilator accepts where your phone is placed, the system keeps a small grey picture of what each camera sees, to notice if the phone is moved later. It is kept encrypted, is never shown to anyone, and is deleted when your exam session ends or the exam closes. Evidence of an exam with a flag that was not cleared is kept for one year after the exam closes; other evidence is deleted about 90 days after the exam closes. These are the default periods: your institution may set others, and may keep evidence longer for an appeal or a legal reason."}},
].map(hashed);
const NOTICES_V2 = [NOTICES_V3[0], hashed(
  {id: "phone.live_video.v2", device: 'phone', capabilities: ["live_video"], text: {en: "This phone will stream live video of your desk to the invigilators assigned to your exam while it is running. Live video is watched as it happens. It is recorded only while you do the room scan, desk check, ear check and phone placement before the exam, and in a short clip (usually 30 seconds, at most 2 minutes) that starts when an automatic check flags a moment; nothing before the flag is recorded. The camera frame that raised a flag is also kept as a still photo. Evidence of an exam with a flag that was not cleared is kept for one year after the exam closes; other evidence is deleted about 90 days after the exam closes. These are the default periods: your institution may set others, and may keep evidence longer for an appeal or a legal reason."}}
)];
const RETIRED = new Set(['phone.live_video.v1', 'phone.live_video.v2']);
let NOTICES = process.env.NOTICES === 'v2' ? NOTICES_V2 : NOTICES_V3;
const consents = []; // {notice_id, capabilities, granted, at}
let guardianMissing = process.env.MINOR === '1';
const consented = capability => {
  let latest;
  for (const r of consents) if (r.capabilities.includes(capability)) latest = r;
  return latest?.granted === true;
};
const GUARDIAN = {code: 'GUARDIAN_CONSENT_REQUIRED', error: 'This candidate is under 18. Staff must record the parent or guardian consent reference before the checks, the phone or the exam can start.'};
const consentRequired = name => ({code: 'CONSENT_REQUIRED', error: `The candidate has not agreed to the ${name} notice on this phone. Show the notice again and record the answer before continuing.`});
async function evictPhone() {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({alg: 'HS256', typ: 'JWT'});
  const body = b64({iss: 'devkey', sub: 'mock-admin', nbf: now - 5, exp: now + 60, video: {room: 'exam-test', roomAdmin: true}});
  const jwt = `${head}.${body}.${createHmac('sha256', 'secret').update(`${head}.${body}`).digest('base64url')}`;
  const http = livekitUrl.replace(/^ws/, 'http').replace('10.0.2.2', '127.0.0.1');
  try {
    const r = await fetch(`${http}/twirp/livekit.RoomService/RemoveParticipant`, {method: 'POST', headers: {authorization: `Bearer ${jwt}`, 'content-type': 'application/json'},
      body: JSON.stringify({room: 'exam-test', identity: `${session}:${device}:phone`})});
    console.log(new Date().toISOString(), 'withdrawal: LiveKit participant removed ->', r.status);
  } catch (e) { console.log(new Date().toISOString(), 'withdrawal: LiveKit eviction failed', e.message); }
}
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
  if (path === `/api/v1/sessions/${session}/phone-pair` && guardianMissing) return send(res, 409, GUARDIAN);
  if (path === `/api/v1/sessions/${session}/phone-pair`) return send(res, 200, {session_id: session, kind: 'phone', can_register_agent: false, device_credential_id: device, refresh_token: secret});
  if (path === '/mock/state') { state = new URL(req.url, 'http://x').searchParams.get('state') || state; return send(res, 200, {state}); }
  if (path === '/api/v1/consent/notices') return process.env.CONSENT === 'off' ? send(res, 404, {error: 'not found'}) : send(res, 200, {version: NOTICES === NOTICES_V3 ? 'v3' : 'v2', default_locale: 'en', notices: NOTICES});
  if (path === '/mock/notices') { NOTICES = new URL(req.url, 'http://x').searchParams.get('v') === 'v2' ? NOTICES_V2 : NOTICES_V3; return send(res, 200, {notices: NOTICES.map(n => n.id)}); }
  if (path === '/mock/guardian') { guardianMissing = new URL(req.url, 'http://x').searchParams.get('missing') === '1'; return send(res, 200, {guardian_consent_required: guardianMissing}); }
  if (path === '/mock/consent') return send(res, 200, {consents, snapshot: consented('snapshot'), live_video: consented('live_video')});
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
  if (path.endsWith('/phone-status')) {
    const consent = {snapshot: consented('snapshot'), live_video: consented('live_video')};
    return send(res, 200, {desired: state, observed: state, camera_enabled: true, storage_configured: true, laptop_ready: true, consent, guardian_consent_required: guardianMissing,
      may_capture: state === 'IN_EXAM' && consent.snapshot && !guardianMissing});
  }
  if (path.endsWith('/consent') && req.method === 'POST') return readBody(req).then(body => {
    if (guardianMissing) return send(res, 409, GUARDIAN);
    const all = [...NOTICES_V3, ...NOTICES_V2];
    const records = (body?.consents || []).map(c => ({c, notice: all.find(n => n.id === c.notice_id)}));
    if (!records.length || records.some(r => !r.notice)) return send(res, 400, {code: 'VALIDATION', error: 'unknown notice'});
    const retired = records.find(r => RETIRED.has(r.notice.id) && !consents.some(x => x.notice_id === r.notice.id));
    if (retired) return send(res, 409, {code: 'NOTICE_RETIRED', error: `notice ${retired.notice.id} was replaced; show the current notice from /api/v1/consent/notices`});
    if (records.some(r => r.notice.sha256[r.c.locale || 'en'] !== r.c.notice_sha256)) return send(res, 409, {code: 'NOTICE_MISMATCH', error: 'notice text mismatch'});
    for (const r of records) consents.push({notice_id: r.notice.id, capabilities: r.notice.capabilities, granted: r.c.granted === true, at: new Date().toISOString()});
    console.log(new Date().toISOString(), 'consent recorded', records.map(r => `${r.c.notice_id}:${r.c.granted}`).join(' '));
    if (records.some(r => r.c.granted !== true)) evictPhone();
    return send(res, 201, {records: records.map(r => ({notice_id: r.c.notice_id, granted: r.c.granted}))});
  });
  // Every capture path needs the guardian reference (minors) and the candidate's consent.
  const capture = path.endsWith('/media/token') ? 'live_video' : path.endsWith('/phone-snapshots') ? 'snapshot' : /\/checks\/[a-z_]+\/(start|complete)$/.test(path) && req.method === 'POST' ? 'live_video' : null;
  if (capture && guardianMissing) return send(res, 409, GUARDIAN);
  if (capture && !consented(capture)) return send(res, 403, consentRequired(capture === 'snapshot' ? 'phone photos' : 'phone video'));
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
