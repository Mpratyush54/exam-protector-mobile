// Parses the pairing QR code / deep link shown by the staff console:
//   phoneproctor://pair?v=1&o=<urlencoded https origin>&s=<session uuid>&c=<pairing code>
// Pure (no React Native imports) so it can be unit tested in Node. Returns
// {ok: true, origin, sessionId, code} or {ok: false, error} with a message the
// student can act on. Unknown extra parameters are ignored.

const PREFIX = /^phoneproctor:\/\/pair\/?(?:\?([^#]*))?(?:#.*)?$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Hex is a subset of base64url; optional base64 padding is tolerated.
const CODE = /^[A-Za-z0-9_-]+={0,2}$/;
export const CODE_MIN = 6;
export const CODE_MAX = 256;
const NOT_PAIRING = 'This QR code is not a Phone Proctor pairing code. Scan the code shown on your invigilator\'s screen.';
const DAMAGED = 'This pairing code is incomplete or damaged. Ask your invigilator to show the code again.';

function fail(error) { return {ok: false, error}; }

function decode(value) {
  try { return decodeURIComponent(value.replace(/\+/g, ' ')); } catch (_) { return null; }
}

function parseQuery(query) {
  const params = {};
  for (const part of query.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const key = decode(eq < 0 ? part : part.slice(0, eq));
    const value = decode(eq < 0 ? '' : part.slice(eq + 1));
    if (key === null || value === null) return null;
    if (Object.prototype.hasOwnProperty.call(params, key)) {
      // A repeated known field is ambiguous; repeated unknown fields are ignored.
      if (['v', 'o', 's', 'c'].includes(key)) return null;
      continue;
    }
    params[key] = value;
  }
  return params;
}

function parseOrigin(value, development) {
  let url;
  try { url = new URL(value); } catch (_) { return null; }
  const secure = url.protocol === 'https:';
  if (!secure && !(development && url.protocol === 'http:')) return {insecure: true};
  if (url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== '/')) return null;
  if (!url.hostname) return null;
  return {origin: url.origin};
}

export function parsePairingUri(text, {development = false} = {}) {
  const raw = String(text ?? '').trim();
  if (!raw || raw.length > 2048) return fail(NOT_PAIRING);
  const match = PREFIX.exec(raw);
  if (!match) return fail(NOT_PAIRING);
  const params = parseQuery(match[1] || '');
  if (!params) return fail(DAMAGED);
  if (params.v !== '1') return fail('This pairing code was made for a different version of Phone Proctor. Update the app or ask your invigilator for help.');
  if (!params.o) return fail(DAMAGED);
  const origin = parseOrigin(params.o, development);
  if (!origin) return fail(DAMAGED);
  if (origin.insecure) return fail('This pairing code points to an insecure server address (not https). Ask your invigilator for help.');
  const sessionId = String(params.s || '').trim().toLowerCase();
  if (!UUID.test(sessionId)) return fail(DAMAGED);
  const code = String(params.c || '').trim();
  if (code.length < CODE_MIN || code.length > CODE_MAX || !CODE.test(code)) return fail(DAMAGED);
  return {ok: true, origin: origin.origin, sessionId, code};
}
