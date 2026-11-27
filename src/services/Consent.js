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
// No React Native imports: fetch is injected so this is unit-tested in Node.

export const PHONE_CAPABILITIES = Object.freeze(['live_video', 'snapshot']);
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

/**
 * Records the consent the student gave for these notices. Never throws. Resolves
 * 'recorded' (201) | 'unsupported' (404) | 'mismatch' (409 NOTICE_MISMATCH) | 'failed'.
 */
export async function recordConsent({apiBase, credential, notices, answeredAt, fetch, ...options}) {
  if (!apiBase || !credential?.session_id || !Array.isArray(notices) || !notices.length) return 'failed';
  const body = {consents: notices.map(n => ({notice_id: n.id, notice_sha256: n.sha256, granted: true, locale: n.locale, answered_at: Math.round(answeredAt)}))};
  let result;
  try {
    result = await withRetry(fetch, `${apiBase}/api/v1/sessions/${encodeURIComponent(credential.session_id)}/consent`, {
      method: 'POST',
      headers: {'content-type': 'application/json', 'authorization': `Bearer ${credential.refresh_token}`, 'x-device-credential-id': credential.device_credential_id},
      body: JSON.stringify(body),
    }, options);
  } catch (_) { return 'failed'; }
  if (result.status === 201 || result.ok) return 'recorded';
  if (result.status === 404) return 'unsupported';
  if (result.status === 409) return 'mismatch';
  return 'failed';
}
