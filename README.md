# exam-protector-mobile

Android companion app for **[Phone-Proctor](https://github.com/Mpratyush54/Phone-Proctor)**. During a remote exam the student's phone is paired to the exam server and sends camera snapshots of the room or desk, which invigilators can review.

Setup, build and release gates: [docs/SETUP.md](docs/SETUP.md). This checkout is not approved for production exams until the gates listed there are met.

## How it works

```
phone app --HTTPS (pair, status, snapshots, sensors, unpair)--> Phone-Proctor server (Node/Express API)
```

1. **Pairing.** The invigilator's console shows the server address, session ID and a one-time pairing code (valid for five minutes, single use). The student enters them, agrees to the disclosure and grants the camera permission. The app redeems the code with `POST /api/v1/sessions/{id}/phone-pair` and receives a phone-only device credential that is kept in memory.
2. **Status.** Before each snapshot the app calls `GET /api/v1/sessions/{id}/phone-status`. It captures only while the exam is running and the policy allows the camera; pause, camera-disabled policy, session end and credential revocation stop capture.
3. **Snapshots.** The phone takes a still image silently at random 3-7 s intervals, re-encodes it on the device (`EvidenceImage` native module, max 300 KB), and uploads it with its SHA-256 to `POST /api/v1/sessions/{id}/phone-snapshots`. The UI shows "Stored securely" only after the server confirms it stored the asset. Temporary image files are deleted after every attempt.
4. **Sensors (phone lockdown mode).** While the exam runs (`sensors_enabled` in phone-status), the native `PhoneSensors` module reads the accelerometer, gyroscope, proximity, light and magnetometer at 25 Hz (never above 50 Hz); each second is reduced on the phone to a few features (motion, turn rate, degrees turned since the exam started, proximity near or far, a light bucket, magnetic field change), sent every 5 s in sequenced batches to `POST /api/v1/sessions/{id}/phone-sensors` and queued (bounded) while offline. The server decides what they mean. Pause, end, revocation and leaving stop it.
5. **Leaving.** Leaving the app, turning off the screen or tapping Stop sharing sends a best-effort `POST /api/v1/sessions/{id}/phone-unpair` and discards the credential. A new pairing code is needed to continue.

No audio is collected and the app does not request the microphone. Sensor readings stay on the phone; only the per-second features above are sent, and never a location. Pairing details can be typed, scanned from the console's QR code, or opened from a `phoneproctor://pair?...` link; they only fill the form, and the student still reviews, consents and pairs.

## Stack

Bare React Native 0.88.1 (New Architecture, Hermes, no Expo) with a checked-in native Android project: targetSdk 36, compileSdk 37, NDK 27.1, 16 KB page-size compatible native libraries, edge-to-edge layout. Application ID `org.phoneproctor.companion` (confirmed by the owner). Camera access uses `react-native-camera-kit`, patched through `patch-package` (see `patches/`) for silent capture. Release builds are minified with R8 and are signed with an upload key supplied through environment variables or `~/.gradle/gradle.properties`; without it they fall back to the development key and are marked `-devsigned` (set `PHONE_PROCTOR_REQUIRE_RELEASE_SIGNING=true` to fail instead; see docs/SETUP.md). There is no iOS project in this repository.

## Development

```powershell
npm ci
npm test
npm run bundle:android
cd android; .\gradlew.bat assembleDebug --max-workers=2
```

See [docs/SETUP.md](docs/SETUP.md) for requirements, build types, release signing, the 16 KB page-size check, preview APK builds and troubleshooting.
