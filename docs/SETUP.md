# Mobile setup and release gates

This is a bare React Native 0.74.5 application. The native Android sources are now checked in; they are restored from the exact installed React Native template, without Expo. The older `android.expo.backup` directory is archival and is never part of the build or Metro watch tree.

## Run locally

Requirements: Node 22, JDK 17, Android SDK 34 and NDK 26.1.10909125. Set ANDROID_HOME to your installed SDK. Install Android command-line tools and accept the SDK licenses.

```powershell
npm ci
npm test
npm run bundle:android
cd android
.\gradlew.bat assembleDebug --max-workers=2
cd ..
npm start
# In another terminal, with an attached emulator or physical phone:
npm run android
```

The debug keystore is a standard template development key and is ignored by Git. The debug APK requires Metro to display JavaScript. For emulator-to-host local mode, use `10.0.2.2` as the laptop address. Real camera, audio and motion validation requires a physical phone.

The default screen uses secure exam pairing: enter the HTTPS server origin (`https://` is added if omitted; release builds reject `http://`), session ID and one-time pairing code from the console, then explicitly consent to camera snapshots. A paired phone waits for the controller to start the exam. Camera-disabled policy, pause, end and credential revocation prevent further uploads. The credential stays in memory only. Leaving the app, turning off the screen, or tapping Stop sharing sends a best-effort `POST /api/v1/sessions/{id}/phone-unpair` (2 s cap; a 404 from an older server is ignored) and then discards the credential; the student needs a new code to pair again. The Android permission dialog does not count as leaving the app. Remote microphone and movement sharing are explicitly off.

### Silent capture

Evidence snapshots are taken silently: `patches/react-native-camera-kit+13.0.0.patch` removes camera-kit's `MediaActionSound` shutter click and the viewfinder flash, and makes `capture()` reject instead of hanging when the camera is not bound. Snapshots are taken at uniformly random intervals of 3-7 s (plus processing time), well inside the server's 20 s stale threshold. Capture and image preparation each time out after 8 s and a 60 s watchdog restarts a stalled loop. The consent text tells students that the phone captures images silently at random times and that invigilators can see them.

Some jurisdictions (for example Japan and South Korea) require camera phones to play an audible shutter sound when taking photos. Review that requirement before distributing the app in such a region; a build for that region may need the `MediaActionSound` hunk restored in the patch.

Debug builds additionally expose local development mode, clearly labeled unencrypted. Its modules (WebRTC, WebSocket frame streaming, sensors) are loaded through `__DEV__`-guarded lazy requires and are absent from the release JavaScript bundle; the `RECORD_AUDIO` and `MODIFY_AUDIO_SETTINGS` permissions live only in `android/app/src/debug/AndroidManifest.xml`. The user must choose microphone sharing, agree to the disclosure, and grant permissions before a local connection starts. There is no automatic scanning or automatic background reconnection.

To create a self-contained APK that opens without Metro:

```powershell
cd android
.\gradlew.bat assemblePreview '-PreactNativeArchitectures=arm64-v8a,x86_64' --max-workers=2
```

The result is `android/app/build/outputs/apk/preview/app-preview.apk`. This uses a development signing key and the release JavaScript graph; remote HTTPS pairing is available and local unencrypted mode is disabled. It is a review build, not an app store release.

## Verification

`npm test` exercises the phone snapshot session (random cadence, capture timeouts and watchdog, unpair on stop, pairing error mapping, address and session ID normalization), connection replacement isolation and privacy cleanup races. `npm run bundle:android` compiles the complete release JavaScript graph. Gradle validates the actual native application separately. Dependency compatibility fixes are committed under `patches/` and automatically applied by `npm ci`.

## Release gates

This checkout is **not approved for production exams** until deployment and physical-device validation are completed. Authenticated phone snapshots are implemented against the control-plane API. A successful pairing or WebSocket connection must not be treated as proof of durable evidence storage; the UI reports storage only after a server receipt.

Required before launch:

- Deploy the HTTPS API with private evidence storage and persistent server secrets; verify phone enrollment, revoked credentials and server-verified media storage on the deployed stack.
- Upgrade the old React Native runtime/native modules and validate current Android distribution target requirements. Security overrides pin patched XML/image/glob parsers; Metro has a small compatibility patch for the updated image parser. Re-run npm audit when dependencies change.
- Provision release signing outside the repository. Release signing deliberately does not fall back to the debug key.
- Complete a physical device test of permission denial, camera/mic failures, sensor absence, bad network, server restart, background/resume, disconnect cleanup and retention of temporary capture files.
- Supply and validate an iOS native project on macOS if iOS distribution is required. This Windows checkout contains no active iOS project.

These gates are explicit because a visual preview is not proof of a safe production deployment.

## Troubleshooting

- The Android application ID is `com.anonymous.mobileapp`; the launcher name is "Phone Proctor".
- Metro cannot find a module: `npm start -- --reset-cache`.
- Gradle resource merge errors after switching branches: `cd android; .\gradlew.bat clean; .\gradlew.bat assembleDebug --max-workers=2`.
- JavaScript logs from a connected device: `adb logcat *:S ReactNative:V ReactNativeJS:V`.
- Camera preview stays blank: check Settings > Apps > Phone Proctor > Permissions, and close other apps that hold the camera. Sensors and camera behave differently on emulators; validate on a physical phone.
