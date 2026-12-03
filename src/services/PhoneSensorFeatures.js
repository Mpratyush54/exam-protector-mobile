// Phone lockdown mode (Phone-Proctor docs/Software_Design_Document.md §12.6): the
// per-second features the phone sends instead of raw sensor readings.
//
// The native PhoneSensors module reads the accelerometer, gyroscope, proximity,
// light and magnetometer at a low rate (25 Hz, never above 50 Hz) and reduces each
// second to a few sums (native: PhoneSensorsModule.kt). This module turns one such
// second into the features the exam server judges (server/src/signals.ts,
// PHONE_SENSORS):
//   motion      linear acceleration RMS in m/s² (the spread of the acceleration
//               around its mean over the second: gravity and sensor offset drop out)
//   motion_var  variance of the acceleration's magnitude
//   rotation    mean turn rate, degrees per second (gyroscope)
//   tilt        degrees between the phone's "down" now and at the baseline
//   proximity   'near' or 'far'
//   light       a bucket: 0 under 5 lx, 1 under 50, 2 under 200, 3 under 1000, 4 brighter
//   magnetic    change of the magnetic field's magnitude from the baseline, µT
// A sensor the phone does not have (iOS has no ambient light API) gives null.
// No raw readings, no location: nothing else leaves the phone.
//
// No React Native imports: unit-tested in Node (tests/phone-sensors.test.cjs).

/** Upper bounds (lux) of light buckets 0-3; anything brighter is 4. */
export const LUX_BUCKETS = Object.freeze([5, 50, 200, 1000]);
/** Seconds averaged for the baseline when telemetry first starts (the phone lies where the placement check accepted it). */
export const BASELINE_SECONDS = 3;
/** A proximity reading under this many centimetres (and under the sensor's range) is "near". */
export const NEAR_CM = 5;

const finite = value => typeof value === 'number' && Number.isFinite(value);
const vector = value => Array.isArray(value) && value.length === 3 && value.every(finite);
const length = v => Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
const round = (value, digits) => { const f = 10 ** digits; return Math.round(value * f) / f; };

export function luxBucket(lux) {
  if (!finite(lux) || lux < 0) return null;
  const index = LUX_BUCKETS.findIndex(limit => lux < limit);
  return index < 0 ? LUX_BUCKETS.length : index;
}

/** Degrees between two vectors (0-180); null when either is missing or zero. */
export function angleBetween(a, b) {
  if (!vector(a) || !vector(b)) return null;
  const la = length(a), lb = length(b);
  if (la < 1e-6 || lb < 1e-6) return null;
  const cos = Math.min(1, Math.max(-1, (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (la * lb)));
  return (Math.acos(cos) * 180) / Math.PI;
}

export function proximityState(reading) {
  if (!reading || !finite(reading.distance)) return null;
  const range = finite(reading.range) && reading.range > 0 ? reading.range : NEAR_CM;
  return reading.distance < Math.min(range, NEAR_CM) ? 'near' : 'far';
}

/**
 * The baseline from the first seconds of telemetry: the mean "down" (gravity)
 * vector and the mean magnetic field magnitude. Kept for the whole pairing (also
 * across a pause), so a phone moved during a pause still reads as moved.
 */
export function makeBaseline(seconds) {
  const downs = seconds.map(s => s?.acc?.mean).filter(vector);
  const fields = seconds.map(s => s?.mag?.mean).filter(vector).map(length);
  if (!downs.length && !fields.length) return null;
  const down = downs.length ? [0, 1, 2].map(i => downs.reduce((sum, v) => sum + v[i], 0) / downs.length) : null;
  return {down, field: fields.length ? fields.reduce((a, b) => a + b, 0) / fields.length : null};
}

/** One second from the native module, as the features sent to the server. */
export function extractFeatures(second, baseline) {
  const acc = second?.acc;
  const hasAcc = acc && finite(acc.n) && acc.n > 0 && vector(acc.mean) && vector(acc.var);
  const motion = hasAcc ? round(Math.sqrt(Math.max(0, acc.var[0]) + Math.max(0, acc.var[1]) + Math.max(0, acc.var[2])), 2) : null;
  const motionVar = hasAcc && finite(acc.magVar) ? round(Math.max(0, acc.magVar), 3) : null;
  const gyro = second?.gyro;
  const rotation = gyro && finite(gyro.mean) && gyro.n > 0 ? round((Math.max(0, gyro.mean) * 180) / Math.PI, 1) : null;
  const tilt = hasAcc && baseline?.down ? angleBetween(acc.mean, baseline.down) : null;
  const field = vector(second?.mag?.mean) ? length(second.mag.mean) : null;
  const magnetic = field !== null && baseline && finite(baseline.field) ? round(Math.abs(field - baseline.field), 1) : null;
  return {
    t: Math.round(Number(second?.t) || 0),
    motion: motion === null ? null : Math.min(motion, 200),
    motion_var: motionVar === null ? null : Math.min(motionVar, 40000),
    rotation: rotation === null ? null : Math.min(rotation, 10000),
    tilt: tilt === null ? null : Math.min(180, round(tilt, 1)),
    proximity: proximityState(second?.proximity),
    light: luxBucket(second?.light?.lux),
    magnetic: magnetic === null ? null : Math.min(magnetic, 5000),
  };
}
