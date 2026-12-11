import RNFS from 'react-native-fs';
import {NativeModules} from 'react-native';

// Snapshot cadence is randomized so students cannot predict when the next
// image is taken. The server marks the feed stale after 20 s (live-desk.ts),
// so the normal gap (3-7 s plus ~1 s of processing) stays well under it.
export const CADENCE_MIN_MS = 3000;
export const CADENCE_MAX_MS = 7000;
export const FIRST_CAPTURE_MS = 700;
export const STEP_TIMEOUT_MS = 8000;
export const REQUEST_TIMEOUT_MS = 15000;
export const WATCHDOG_MS = 60000;
export const UNPAIR_TIMEOUT_MS = 2000;
// Loops without a mounted camera before the UI shows an error instead of "Starting…".
export const CAMERA_WAIT_LIMIT = 3;
// Consecutive failed server round trips before the connection is shown as an error.
export const SERVER_ERROR_LIMIT = 3;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const ADDRESS_HINT = 'Enter the exam server address from your invigilator, for example https://exams.your-school.edu (no path or credentials).';

export function normalizeApiBase(value, development = false) {
  let text = String(value || '').trim();
  if (!text) throw new Error(ADDRESS_HINT);
  if (!SCHEME.test(text)) text = `https://${text}`;
  let url;
  try { url = new URL(text); } catch (_) { throw new Error(ADDRESS_HINT); }
  const localHttp = development && url.protocol === 'http:' && ['localhost', '127.0.0.1', '10.0.2.2'].includes(url.hostname);
  if (url.protocol === 'http:' && !localHttp) throw new Error('The exam server address must use https://. Unencrypted http:// addresses are not allowed.');
  if (url.protocol !== 'https:' && !localHttp) throw new Error(ADDRESS_HINT);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error(ADDRESS_HINT);
  return url.origin;
}

export function normalizeSessionId(value) {
  const id = String(value || '').trim().toLowerCase();
  if (!UUID.test(id)) throw new Error('Enter the session ID provided by your invigilator. It looks like 1b4e28ba-2fa1-11d2-883f-0016d3cca427.');
  return id;
}

const GUARDIAN_PAIR = 'This candidate is under 18. Your invigilator must record your parent or guardian’s consent before this phone can be paired.';
const CONSENT_AGAIN = 'The exam server has no agreement from you for sharing this phone’s camera. Read the notice and agree again to continue.';
const GUARDIAN_WAIT = 'This candidate is under 18. Your invigilator must record your parent or guardian’s consent before sharing can start.';

/** 403 CONSENT_REQUIRED or 409 GUARDIAN_CONSENT_REQUIRED on a phone request (#123), else null. Same as Consent.consentRefusal. */
function consentRefusal(status, body) {
  const code = body && typeof body === 'object' ? body.code : '';
  const text = typeof body?.error === 'string' && body.error.length < 400 ? body.error : '';
  if (status === 403 && code === 'CONSENT_REQUIRED') return {kind: 'consent', message: CONSENT_AGAIN};
  if (status === 409 && code === 'GUARDIAN_CONSENT_REQUIRED') return {kind: 'guardian', message: text || GUARDIAN_WAIT};
  return null;
}

export function pairingErrorMessage(status, body = {}) {
  const detail = String(body?.error || body?.message || '');
  if (status === 400) return 'The session ID or pairing code is not in the expected format. Check the details from your invigilator and try again.';
  if (status === 401 || status === 403) return 'This pairing code is invalid, expired or does not belong to this session. Ask your invigilator for a new code.';
  if (status === 404) return 'This exam session was not found on this server. Check the server address and session ID.';
  if (status === 409) {
    // A candidate under 18 without the guardian consent reference (#123): the server's text says what to do.
    if (body?.code === 'GUARDIAN_CONSENT_REQUIRED') return detail && detail.length < 400 ? detail : GUARDIAN_PAIR;
    if (/ended/i.test(detail)) return 'This exam session has already ended. Phones can no longer be paired to it.';
    if (/replay|used|redeem/i.test(detail)) return 'This pairing code was already used. Ask your invigilator for a new code.';
    return 'This pairing code was already used, or the exam session has ended. Ask your invigilator for a new code.';
  }
  if (status === 429) return 'Too many pairing attempts. Wait a minute, then try again.';
  if (status >= 500) return 'The exam server is unavailable right now. Try again in a moment or contact your invigilator.';
  return 'The exam server could not pair your phone. Try again or contact your invigilator.';
}

export async function pairPhone(apiBase, sessionId, token, signal) {
  const id = normalizeSessionId(sessionId);
  if (!String(token || '').trim()) throw new Error('Enter the one-time pairing code from your invigilator.');
  const response = await fetch(`${apiBase}/api/v1/sessions/${encodeURIComponent(id)}/phone-pair`, {method: 'POST', signal, headers: {'content-type': 'application/json'}, body: JSON.stringify({token: String(token).trim()})});
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(pairingErrorMessage(response.status, result));
  if (String(result.session_id || '').toLowerCase() !== id || result.kind !== 'phone' || result.can_register_agent !== false || !result.device_credential_id || !result.refresh_token) throw new Error('The server returned an unsupported pairing credential. Sharing has not started.');
  return {...result, session_id: id};
}

/**
 * Best-effort notice to the server that this phone stopped sharing. Resolves
 * to 'unpaired' (2xx), 'unsupported' (404: older server), 'failed' or
 * 'skipped'. Never throws and never waits longer than timeoutMs.
 */
export async function unpairPhone(apiBase, credential, {timeoutMs = UNPAIR_TIMEOUT_MS} = {}) {
  if (!apiBase || !credential?.session_id || !credential.refresh_token || !credential.device_credential_id) return 'skipped';
  const controller = new AbortController();
  let timer;
  const deadline = new Promise(resolve => { timer = setTimeout(() => { controller.abort(); resolve('failed'); }, timeoutMs); });
  const request = (async () => {
    try {
      const response = await fetch(`${apiBase}/api/v1/sessions/${encodeURIComponent(credential.session_id)}/phone-unpair`, {
        method: 'POST', signal: controller.signal,
        headers: {'authorization': `Bearer ${credential.refresh_token}`, 'x-device-credential-id': credential.device_credential_id},
      });
      if (response.status === 204 || response.ok) return 'unpaired';
      return response.status === 404 ? 'unsupported' : 'failed';
    } catch (_) { return 'failed'; }
  })();
  try { return await Promise.race([request, deadline]); } finally { clearTimeout(timer); }
}

export function nextCaptureDelay(random = Math.random) {
  const r = Math.min(Math.max(Number(random()) || 0, 0), 1);
  return Math.round(CADENCE_MIN_MS + r * (CADENCE_MAX_MS - CADENCE_MIN_MS));
}

/** Rejects with a TimeoutError after ms. A result that arrives late is passed to onLate. */
export function withTimeout(promise, ms, message, onLate) {
  let timer;
  let timedOut = false;
  const work = Promise.resolve(promise);
  work.then(value => { if (timedOut) onLate?.(value); }, () => {});
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => { timedOut = true; const error = new Error(message); error.name = 'TimeoutError'; reject(error); }, ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

export function examState(status = {}) {
  const states = [status.desired, status.observed];
  if (states.includes('ENDED')) return 'ended';
  if (states.includes('PAUSED')) return 'paused';
  if (status.desired === 'IN_EXAM' || status.observed === 'IN_EXAM' || status.may_capture === true) return 'in_progress';
  return 'waiting';
}

const CLEANUP_FAILED = 'Sharing stopped because a temporary camera image could not be removed. Close the app and contact your invigilator.';
const filePath = uri => (uri ? String(uri).replace('file://', '') : undefined);

export class PhoneSession {
  constructor() { this.generation = 0; this.controller = null; this.cleanupFailed = false; this.random = Math.random; }

  _cleanupFailure() {
    if (this.cleanupFailed) return;
    this.cleanupFailed = true;
    this.stop();
    this.onCleanupFailure?.(CLEANUP_FAILED);
  }

  start(options) {
    this.stop();
    // media: optional PhoneMediaSession. When it owns the camera (live video), the
    // loop keeps polling phone-status but takes no snapshots.
    // keepMedia: optional () => boolean, true while a pre-exam check is on screen.
    // onConsent: optional ({kind: 'consent'|'guardian', message}) => void (#123): the
    // server has no consent from this phone (or a guardian consent is missing); the
    // loop has stopped live video and takes no snapshots until consent is recorded.
    // cameraFacing: the snapshot camera ('back' or 'front'), sent with each snapshot.
    // sensors: optional PhoneSensorSession (phone lockdown mode). It runs while the
    // server says sensors_enabled (the exam is running) and stops with live video:
    // pause, end, revocation, a consent problem.
    const {apiBase, credential, cameraRef, onStatus, onTerminal, media, sensors, keepMedia, onConsent, cameraFacing = 'back'} = options;
    this.onCleanupFailure = onTerminal;
    if (this.cleanupFailed) { onTerminal(CLEANUP_FAILED); return; }
    const generation = this.generation;
    const current = () => generation === this.generation;
    const base = `${apiBase}/api/v1/sessions/${encodeURIComponent(credential.session_id)}`;
    const headers = {'content-type': 'application/json', 'authorization': `Bearer ${credential.refresh_token}`, 'x-device-credential-id': credential.device_credential_id};
    let captureAllowed = false;
    let serverFailures = 0;
    let cameraWaits = 0;
    // Exam state as last reported by the server: waiting, in_progress, paused or ended.
    let exam = 'waiting';
    const connection = () => (serverFailures === 0 ? 'connected' : serverFailures < SERVER_ERROR_LIMIT ? 'reconnecting' : 'error');
    const report = status => { if (current()) onStatus({captureAllowed, connection: connection(), exam, ...status}); };
    const terminal = message => { this.stop(); media?.stop('ended'); sensors?.stop('ended'); onTerminal(message); };
    const discardLate = path => { if (path) RNFS.unlink(filePath(path)).catch(() => this._cleanupFailure()); };
    const request = async (url, init) => {
      const controller = new AbortController();
      this.controller = controller;
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      this.requestTimeout = timeout;
      try {
        const response = await fetch(url, {...init, signal: controller.signal});
        const body = await response.json().catch(() => ({}));
        return {response, body};
      } finally { clearTimeout(timeout); }
    };
    const serverUnreachable = error => {
      serverFailures++;
      report({state: 'reconnecting', message: error?.name === 'AbortError' ? 'The exam server did not respond. Retrying…' : 'The exam server cannot be reached. Retrying…'});
    };

    const loop = async () => {
      if (!current()) return;
      let original;
      let prepared;
      // Backstop for anything below that never settles: restart the loop.
      const watchdog = setTimeout(() => {
        if (!current()) return;
        report({state: 'error', message: 'Camera sharing stopped responding and is restarting.'});
        this.start(options);
      }, WATCHDOG_MS);
      this.watchdog = watchdog;
      try {
        let status;
        try {
          const {response, body} = await request(`${base}/phone-status`, {headers});
          if (!current()) return;
          if ([401, 403, 404].includes(response.status)) { terminal('Your pairing is no longer authorized. Sharing stopped. Ask your invigilator for a new code.'); return; }
          if (!response.ok) throw new Error(`status ${response.status}`);
          status = body;
          serverFailures = 0;
        } catch (error) {
          if (current()) serverUnreachable(error);
          return;
        }
        exam = examState(status);
        if (exam === 'ended') { report({state: 'waiting'}); terminal('Your exam session has ended. Camera sharing has stopped.'); return; }
        // Consent (#123): the server reports what it accepts from this phone. Nothing
        // is captured without it; the app shows the notice again.
        const refusal = status.guardian_consent_required === true ? {kind: 'guardian', message: GUARDIAN_WAIT}
          : status.consent && typeof status.consent === 'object' && (status.consent.snapshot === false || status.consent.live_video === false) ? {kind: 'consent', message: CONSENT_AGAIN} : null;
        if (refusal) {
          captureAllowed = false;
          media?.stop('consent');
          sensors?.stop('consent');
          report({state: 'waiting', message: refusal.message});
          onConsent?.(refusal);
          return;
        }
        // Sensor telemetry follows the server's sensors_enabled, not snapshot storage:
        // on while the exam runs, off at a pause or whenever the server says so.
        if (status.sensors_enabled === true) sensors?.ensure({apiBase, credential});
        else sensors?.stop(exam === 'paused' ? 'paused' : 'not_enabled');
        if (status.may_capture !== true || status.camera_enabled !== true) {
          const message = status.camera_enabled === false ? 'Your exam policy has camera sharing turned off.'
            : status.desired === 'PAUSED' || status.observed === 'PAUSED' ? 'Your exam is paused. Camera sharing is off.'
            : status.storage_configured === false ? 'Evidence storage is unavailable. Camera sharing is off.'
            : status.laptop_ready === false ? 'Waiting for your laptop to reconnect and pass its camera checks.'
            : 'Waiting for your invigilator to start the exam. Camera sharing is off.';
          captureAllowed = false;
          // A check on screen keeps its live video (the server issues media
          // tokens in READY and IN_EXAM): a pre-exam check, or the in-exam
          // re-scan while the laptop is not ready (#13). Otherwise live video stops.
          if (exam !== 'paused' && keepMedia?.()) report({state: 'waiting', message: exam === 'waiting' ? 'Pre-exam check in progress. Live video is on while you do it.' : 'Check in progress. Live video is on while you do it.'});
          else { media?.stop(exam === 'paused' ? 'paused' : 'not_capturing'); report({state: 'waiting', message}); }
          return;
        }
        captureAllowed = true;
        if (media?.ensure({apiBase, credential})) { cameraWaits = 0; report({state: 'live'}); return; }
        if (!NativeModules.EvidenceImage?.prepareImage) { terminal('This device build cannot prepare secure snapshots. Camera sharing is off. Ask your invigilator for a supported build.'); return; }
        const camera = cameraRef.current;
        if (!camera) {
          cameraWaits++;
          report(cameraWaits >= CAMERA_WAIT_LIMIT
            ? {state: 'error', message: 'The camera did not start. Close other apps that use the camera; if this continues, stop sharing and ask your invigilator for a new code.'}
            : {state: 'starting'});
          return;
        }
        cameraWaits = 0;
        try {
          const capture = await withTimeout(camera.capture({}), STEP_TIMEOUT_MS, 'The camera did not respond.', late => discardLate(late?.uri));
          original = filePath(capture?.uri);
          if (!original) throw new Error('The camera could not capture an image.');
          if (!current()) return;
          const image = await withTimeout(NativeModules.EvidenceImage.prepareImage(original), STEP_TIMEOUT_MS, 'The snapshot could not be prepared in time.', late => discardLate(late?.path));
          prepared = image?.path;
          if (!prepared) throw new Error('The snapshot could not be prepared.');
        } catch (error) {
          report({state: 'error', message: `${error.message || 'The camera could not capture an image.'} Retrying.`});
          return;
        }
        if (!current()) return;
        const stat = await RNFS.stat(prepared);
        if (Number(stat.size) > 300000) throw new Error('The camera snapshot is too large. Ask your invigilator for help.');
        const sha256 = await RNFS.hash(prepared, 'sha256');
        const data_base64 = await RNFS.readFile(prepared, 'base64');
        if (!current()) return;
        let upload;
        try {
          upload = await request(`${base}/phone-snapshots`, {method: 'POST', headers, body: JSON.stringify({content_type: 'image/jpeg', sha256, data_base64, camera: cameraFacing === 'front' ? 'front' : 'back'})});
          serverFailures = 0;
        } catch (error) {
          if (current()) serverUnreachable(error);
          return;
        }
        if (!current()) return;
        const {response, body} = upload;
        // Consent refusals (#123) before the generic 401/403: they keep the pairing.
        const refused = consentRefusal(response.status, body);
        if (refused) { captureAllowed = false; media?.stop('consent'); sensors?.stop('consent'); report({state: 'waiting', message: refused.message}); onConsent?.(refused); return; }
        if ([401, 403].includes(response.status)) { terminal('Your phone pairing expired or was revoked. Camera sharing has stopped. Ask your invigilator for a new code.'); return; }
        if (response.status === 409) { captureAllowed = false; report({state: 'waiting', message: 'Your exam state changed. Camera sharing is paused while the state is checked.'}); return; }
        if (response.status !== 201 || body.stored !== true || !body.asset_id) {
          const message = response.status === 503 ? 'The exam server cannot store snapshots. Waiting to retry.' : response.status === 429 ? 'The server requested a slower upload. Waiting to retry.' : response.status === 413 ? 'The snapshot was rejected as too large. Contact your invigilator.' : 'The snapshot was not accepted. Waiting to retry.';
          report({state: 'unavailable', message});
        } else report({state: 'stored', receivedAt: body.received_at, assetId: body.asset_id});
      } catch (error) {
        report({state: 'unavailable', message: error.message || 'The snapshot could not be sent. Retrying.'});
      } finally {
        clearTimeout(watchdog);
        let cleanupFailed = false;
        for (const file of new Set([original, prepared].filter(Boolean))) {
          try { await RNFS.unlink(file); } catch (_) { cleanupFailed = true; }
        }
        if (cleanupFailed) this._cleanupFailure();
        if (current()) this.timer = setTimeout(loop, nextCaptureDelay(this.random));
      }
    };
    onStatus({state: 'starting', captureAllowed: false, connection: 'connected'});
    this.timer = setTimeout(loop, FIRST_CAPTURE_MS);
  }

  stop() {
    this.generation++;
    clearTimeout(this.timer);
    clearTimeout(this.watchdog);
    clearTimeout(this.requestTimeout);
    this.controller?.abort();
    this.controller = null;
  }
}
export default new PhoneSession();
