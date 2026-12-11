// Phone consent record (Phone-Proctor docs/privacy.md, "Phone consent API").
//
// The consent the student ticks is the exam server's published notice text,
// shown verbatim, so the SHA-256 the server publishes for it is the hash of the
// text displayed:
//   GET  {origin}/api/v1/consent/notices                    (no auth)
//   POST {origin}/api/v1/sessions/{id}/consent              (phone credential)
//        {consents: [{notice_id, notice_sha256, granted, locale, answered_at}]} -> 201
// 404 on either means an older server without consent records: the app falls
// back to its built-in consent copy and pairs without recording. A network
// failure is retried once.
//
// Consent is enforced by the server (Phone-Proctor #123, server/src/consent-gate.ts):
// nothing is captured until the record is stored (201), so the app starts no
// camera, live video or snapshots before that. 409 NOTICE_MISMATCH / NOTICE_RETIRED
// (a retired notice such as phone.live_video.v2) mean: reload the notices and
// ask again. 409 GUARDIAN_CONSENT_REQUIRED (a minor without the guardian consent
// reference) blocks until staff record it. A later granted:false withdraws.
//
// No React Native imports: fetch is injected so this is unit-tested in Node.

// 'sensors': phone lockdown mode (phone.sensors.v1, notice file v4). An older server has no
// such notice; then nothing is shown for it and the app sends no telemetry (sensors_enabled).
export const PHONE_CAPABILITIES = Object.freeze(['live_video', 'snapshot', 'sensors']);
export const NOTICE_TIMEOUT_MS = 8000;
export const NOTICES_UNAVAILABLE = 'Couldn\'t load the consent notice from your exam server. Check the server address and your connection, then try again.';

const HEX64 = /^[0-9a-f]{64}$/;

async function once(fetch, url, init, timeoutMs, Abort) {
  const controller = Abort ? new Abort() : null;
  const timer = setTimeout(() => controller?.abort(), timeoutMs);
  try {
    const response = await fetch(url, {...init, signal: controller?.signal});
    const body = await response.json().catch(() => ({}));
    return {status: response.status, ok: response.ok, body};
  } finally { clearTimeout(timer); }
}

/** One request, retried once if the network fails (not on an HTTP error). */
async function withRetry(fetch, url, init, {timeoutMs = NOTICE_TIMEOUT_MS, Abort = globalThis.AbortController} = {}) {
  try { return await once(fetch, url, init, timeoutMs, Abort); } catch (_) {
    return once(fetch, url, init, timeoutMs, Abort);
  }
}

/**
 * The phone notices to show, live video first: [{id, text, sha256, locale}].
 * Only notices for this device kind with a capability the phone uses, and only
 * texts that come with a well-formed hash for the same locale.
 */
export function selectPhoneNotices(body, preferredLocale = 'en') {
  const all = Array.isArray(body?.notices) ? body.notices : [];
  const fallback = typeof body?.default_locale === 'string' ? body.default_locale : 'en';
  const picked = [];
  for (const capability of PHONE_CAPABILITIES) {
    const notice = [...all].reverse().find(n => n && n.device === 'phone' && Array.isArray(n.capabilities) && n.capabilities.includes(capability));
    if (!notice || picked.some(p => p.id === notice.id)) continue;
    const locale = [preferredLocale, fallback].find(l => typeof notice.text?.[l] === 'string' && notice.text[l].trim() && HEX64.test(String(notice.sha256?.[l] || '')));
    if (!locale) continue;
    picked.push({id: String(notice.id), text: notice.text[locale], sha256: notice.sha256[locale], locale});
  }
  return picked;
}

/**
 * Loads the notices for the server at apiBase. Resolves
 * {status: 'ok', notices} | {status: 'unsupported'} (404: older server) | {status: 'error', message}.
 */
export async function fetchConsentNotices({apiBase, fetch, locale = 'en', ...options}) {
  let result;
  try { result = await withRetry(fetch, `${apiBase}/api/v1/consent/notices`, {method: 'GET'}, options); } catch (_) {
    return {status: 'error', message: NOTICES_UNAVAILABLE};
  }
  if (result.status === 404) return {status: 'unsupported'};
  if (!result.ok) return {status: 'error', message: NOTICES_UNAVAILABLE};
  const notices = selectPhoneNotices(result.body, locale);
  return notices.length ? {status: 'ok', notices} : {status: 'error', message: NOTICES_UNAVAILABLE};
}

export const CONSENT_FAILED = 'Your agreement could not be recorded by the exam server, so sharing has not started. Check your connection and try again.';
export const CONSENT_RELOAD = 'The consent notice on your exam server has changed. Read the new notice below and agree again to start sharing.';
export const GUARDIAN_REQUIRED = 'This candidate is under 18. Your invigilator must record your parent or guardian’s consent before this phone can share. Ask your invigilator, then try again.';
export const CONSENT_AGAIN = 'The exam server has no agreement from you for sharing this phone’s camera. Read the notice below and agree again to continue.';
export const WITHDRAWN = 'You withdrew your consent. This phone’s camera is off and your invigilator has been told. To share again, read the notice below and agree.';
export const WITHDRAW_FAILED = 'The camera is off, but the exam server has not received your withdrawal yet. Check your connection and send it again.';

const serverText = body => {
  const text = body && typeof body === 'object' ? body.error || body.message : '';
  return typeof text === 'string' && text.trim() && text.length < 400 ? text.trim() : '';
};

/**
 * A refusal because of consent on any phone request (#123): 403 CONSENT_REQUIRED
 * (show the notice again) or 409 GUARDIAN_CONSENT_REQUIRED. null otherwise.
 */
export function consentRefusal(status, body) {
  const code = body && typeof body === 'object' ? body.code : '';
  if (status === 403 && code === 'CONSENT_REQUIRED') return {kind: 'consent', message: CONSENT_AGAIN};
  if (status === 409 && code === 'GUARDIAN_CONSENT_REQUIRED') return {kind: 'guardian', message: serverText(body) || GUARDIAN_REQUIRED};
  return null;
}

async function postConsent({apiBase, credential, notices, answeredAt, granted, fetch, ...options}) {
  if (!apiBase || !credential?.session_id || !Array.isArray(notices) || !notices.length) return {status: 'failed', message: CONSENT_FAILED};
  const body = {consents: notices.map(n => ({notice_id: n.id, notice_sha256: n.sha256, granted, locale: n.locale, answered_at: Math.round(answeredAt)}))};
  let result;
  try {
    result = await withRetry(fetch, `${apiBase}/api/v1/sessions/${encodeURIComponent(credential.session_id)}/consent`, {
      method: 'POST',
      headers: {'content-type': 'application/json', 'authorization': `Bearer ${credential.refresh_token}`, 'x-device-credential-id': credential.device_credential_id},
      body: JSON.stringify(body),
    }, options);
  } catch (_) { return {status: 'failed', message: CONSENT_FAILED}; }
  if (result.status === 201 || result.ok) return {status: 'recorded', message: ''};
  if (result.status === 404) return {status: 'unsupported', message: ''};
  const refusal = consentRefusal(result.status, result.body);
  if (refusal?.kind === 'guardian') return {status: 'guardian', message: refusal.message};
  if (result.status === 409 && result.body?.code === 'NOTICE_RETIRED') return {status: 'retired', message: CONSENT_RELOAD};
  if (result.status === 409) return {status: 'mismatch', message: CONSENT_RELOAD};
  return {status: 'failed', message: CONSENT_FAILED};
}

/**
 * Records the consent the student gave for these notices. Never throws. Resolves
 * {status, message}: status 'recorded' (201) | 'unsupported' (404: older server)
 * | 'mismatch' (409 NOTICE_MISMATCH) | 'retired' (409 NOTICE_RETIRED) | 'guardian'
 * (409 GUARDIAN_CONSENT_REQUIRED) | 'failed'; message is what to show ('' when recorded).
 * Only 'recorded' and 'unsupported' may start capture.
 */
export function submitConsent(options) {
  return postConsent({...options, granted: true});
}

/** Same as submitConsent, resolving the status only. */
export async function recordConsent(options) {
  return (await submitConsent(options)).status;
}

/**
 * Withdraws consent for these notices (granted:false). The caller has already
 * stopped the camera, live video and snapshots; the server evicts the LiveKit
 * participant and refuses further captures. Resolves {status, message}.
 */
export async function withdrawConsent(options) {
  const result = await postConsent({...options, granted: false});
  return result.status === 'recorded' || result.status === 'unsupported' ? result : {status: 'failed', message: WITHDRAW_FAILED};
}
