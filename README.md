# exam-protector-mobile

Android companion app for **[Phone-Proctor](https://github.com/Mpratyush54/Phone-Proctor)**. During a remote exam the student's phone is paired to the exam server and sends camera snapshots of the room or desk, which invigilators can review.

Setup, build and release gates: [docs/SETUP.md](docs/SETUP.md). This checkout is not approved for production exams until the gates listed there are met.

## How it works

```
phone app --HTTPS (pair, status, snapshots, unpair)--> Phone-Proctor server (Node/Express API)
```

1. **Pairing.** The invigilator's console shows the server address, session ID and a one-time pairing code (valid for five minutes, single use). The student enters them, agrees to the disclosure and grants the camera permission. The app redeems the code with `POST /api/v1/sessions/{id}/phone-pair` and receives a phone-only device credential that is kept in memory.
2. **Status.** Before each snapshot the app calls `GET /api/v1/sessions/{id}/phone-status`. It captures only while the exam is running and the policy allows the camera; pause, camera-disabled policy, session end and credential revocation stop capture.
3. **Snapshots.** The phone takes a still image silently at random 3-7 s intervals, re-encodes it on the device (`EvidenceImage` native module, max 300 KB), and uploads it with its SHA-256 to `POST /api/v1/sessions/{id}/phone-snapshots`. The UI shows "Stored securely" only after the server confirms it stored the asset. Temporary image files are deleted after every attempt.
4. **Leaving.** Leaving the app, turning off the screen or tapping Stop sharing sends a best-effort `POST /api/v1/sessions/{id}/phone-unpair` and discards the credential. A new pairing code is needed to continue.

No audio or motion data is collected in this mode. Debug builds also contain an unencrypted local development mode (WebSocket frames, WebRTC audio, sensors) that is excluded from release builds.

## Stack

Bare React Native 0.74.5 (no Expo) with a checked-in native Android project. Camera access uses `react-native-camera-kit`, patched through `patch-package` (see `patches/`) for silent capture. There is no iOS project in this repository.

## Development

```powershell
npm ci
npm test
npm run bundle:android
cd android; .\gradlew.bat assembleDebug --max-workers=2
```

See [docs/SETUP.md](docs/SETUP.md) for requirements, preview APK builds and troubleshooting.
