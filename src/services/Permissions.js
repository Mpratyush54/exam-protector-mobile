/**
 * Android runtime permissions asked when the student pairs (#10).
 *
 * The camera is required. On Android 13 (API 33) and later the app also asks to show
 * notifications, so the ongoing "Live video is on" notice of the camera foreground service is
 * visible; it is optional, because live video works without it. The request is made at pairing,
 * right after the student has read the consent notice and before any live video can start.
 */

export const CAMERA = 'android.permission.CAMERA';
export const POST_NOTIFICATIONS = 'android.permission.POST_NOTIFICATIONS';
/** First API level with the POST_NOTIFICATIONS runtime permission (Android 13). */
export const NOTIFICATIONS_API = 33;

export const CAMERA_DENIED = 'Camera permission was denied. Allow camera access for Phone Proctor in Android Settings, then try again.';
export const NOTIFICATIONS_DENIED = 'Notifications are off, so you will not see the "Live video is on" notice. Live video still works. You can turn notifications on in Android Settings.';

/** Permissions to request when pairing, for an Android API level. */
export function pairingPermissions(apiLevel) {
  const level = Number(apiLevel);
  return Number.isFinite(level) && level >= NOTIFICATIONS_API ? [CAMERA, POST_NOTIFICATIONS] : [CAMERA];
}

/**
 * Reads a requestMultiple() result. `error` blocks pairing (camera denied); `notice` is an
 * optional, non-blocking message (notifications denied).
 */
export function pairingPermissionResult(requested, granted, GRANTED = 'granted') {
  const ok = permission => !!granted && granted[permission] === GRANTED;
  if (requested.includes(CAMERA) && !ok(CAMERA)) return {error: CAMERA_DENIED, notice: ''};
  if (requested.includes(POST_NOTIFICATIONS) && !ok(POST_NOTIFICATIONS)) return {error: '', notice: NOTIFICATIONS_DENIED};
  return {error: '', notice: ''};
}
