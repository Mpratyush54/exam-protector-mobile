# Mobile setup and release gates

This is a bare React Native 0.88.1 application (New Architecture, Hermes, no Expo). The native Android sources are checked in and follow the React Native 0.88.1 template (rn-diff-purge). The older `android.expo.backup` directory is archival and is never part of the build or Metro watch tree.

## Versions

| Item | Version |
| --- | --- |
| React Native / React | 0.88.1 / 19.3.0 |
| Gradle / Android Gradle Plugin | 9.4.1 / 9.x (pinned by the React Native Gradle plugin) |
| Kotlin | 2.2.0 |
| compileSdk / targetSdk / minSdk | 37 / 36 / 24 |
| Build tools | 37.0.0 |
| NDK | 27.1.12297006 |
| Native modules | react-native-camera-kit 18.0.1 (patched), react-native-fs 2.20.0 (patched, legacy interop), @react-native-community/netinfo 12.0.1, react-native-svg 15.16.1 with lucide-react-native, react-native-safe-area-context 5.11.1, react-native-url-polyfill 3.0.0 |

## Run locally

Requirements: Node 22.13 or newer, JDK 17, Android SDK platform 37, build tools 37.0.0 and NDK 27.1.12297006. Set `ANDROID_HOME` to your installed SDK. Install the Android command-line tools and accept the SDK licenses.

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

The debug keystore is the standard template development key and is ignored by Git. The debug APK loads JavaScript from Metro (port 8088). Real camera validation requires a physical phone.

On Windows, if the Android SDK path contains a space (for example `C:\Users\First Last\...`), CMake calls `clang++` through its 8.3 short name and clang would link as C. `android/app/cmake/windows-clang-driver.cmake` handles that; nothing to do by hand.

The app has one mode, secure exam pairing: enter the HTTPS server origin (`https://` is added if omitted; release builds reject `http://`), session ID and one-time pairing code from the console (or scan its QR code, or open a `phoneproctor://pair?...` link), then explicitly consent to camera snapshots. A paired phone waits for the controller to start the exam. Camera-disabled policy, pause, end and credential revocation prevent further uploads. The credential stays in memory only. Leaving the app, turning off the screen, or tapping Stop sharing sends a best-effort `POST /api/v1/sessions/{id}/phone-unpair` (2 s cap; a 404 from an older server is ignored) and then discards the credential; the student needs a new code to pair again. The Android permission dialog does not count as leaving the app. No audio is collected, and the app requests no microphone permission. While the exam runs the phone sends sensor features (see Phone lockdown mode below); no location is ever collected. The former debug-only local mode (WebSocket frames, WebRTC audio, raw sensor streams) has been removed together with its native modules.

The app draws edge to edge (required by targetSdk 36). Screens pad themselves with the real system bar and cutout insets from `react-native-safe-area-context`; the tab bar extends under the navigation bar.

### Silent capture

Evidence snapshots are taken silently: `patches/react-native-camera-kit+18.0.1.patch` removes camera-kit's `MediaActionSound` shutter click, forces the `shutterPhotoSound` prop off, removes the viewfinder flash, and makes `capture()` reject instead of hanging when the camera is not bound. After any camera-kit upgrade, confirm `grep -r MediaActionSound node_modules/react-native-camera-kit/android` finds nothing. Snapshots are taken at uniformly random intervals of 3-7 s (plus processing time), well inside the server's 20 s stale threshold. Capture and image preparation each time out after 8 s and a 60 s watchdog restarts a stalled loop. The consent text tells students that the phone captures images silently at random times and that invigilators can see them.

Some jurisdictions (for example Japan and South Korea) require camera phones to play an audible shutter sound when taking photos. Review that requirement before distributing the app in such a region; a build for that region may need the `MediaActionSound` hunk restored in the patch.

### Phone lockdown mode (sensors)

Restored on 2026-11-29 by the owner's decision (Phone-Proctor `docs/Software_Design_Document.md`
§12.6); an earlier privacy pass had removed all sensors without approval. It is always on for
exams that take phone evidence, and it is covered by its own consent notice, `phone.sensors.v1`
(server notice file v4), which the app shows with the camera notices.

- **When:** only while the server's `GET phone-status` says `sensors_enabled` (the candidate is
  in the exam, the exam takes phone evidence, the laptop is online and the sensor notice was
  agreed). `PhoneSession`'s status loop starts `PhoneSensorSession` then and stops it on pause,
  end, revocation and any consent problem; leaving the app, Stop sharing and unpairing reset it.
  Nothing is read before the exam starts.
- **Sensors read (native `PhoneSensors`, `PhoneSensorsModule.kt`):** accelerometer, gyroscope,
  proximity, ambient light and magnetometer, at 25 Hz (`SENSOR_OPTIONS`, never above 50 Hz, so
  no `HIGH_SAMPLING_RATE_SENSORS` permission is needed). Android needs no runtime permission for
  them; `BODY_SENSORS` (heart rate) and location are not used.
- **What is sent:** the native module sums each second up; `PhoneSensorFeatures.js` turns each
  second into a few numbers per second: `motion` (linear acceleration RMS, m/s²), `motion_var`, `rotation` (mean turn
  rate, °/s), `tilt` (degrees between the phone's "down" now and its baseline), `proximity`
  (`near`/`far`), `light` (bucket 0-4: under 5, 50, 200, 1000 lx, brighter) and `magnetic`
  (change of the field's magnitude from the baseline, µT). The baseline is the mean of the first
  3 seconds after the exam starts (the phone lies where the placement check accepted it) and is
  kept for the pairing, also across a pause. A sensor the phone lacks sends `null`. Raw readings
  are never sent or stored. No location is read or sent.
- **How:** every 5 s, one batch per period with the next sequence number, to
  `POST /api/v1/sessions/{id}/phone-sensors` with the phone credential (at most 12 batches per
  request, 15 seconds per batch). While offline, at most 60 batches (5 minutes) wait in memory;
  older ones are dropped and counted (`dropped`). 409 drops the batch, 401/403 stop sending, 404
  (an older server) turns telemetry off for the pairing, 429/5xx/no network keep the batch.
- **Who decides:** the server alone (`server/src/signals.ts`, `PHONE_SENSORS`): phone moved, held
  to the ear, covered (only when its own AI worker also sees the phone camera dark), magnetic
  anomaly, and missing telemetry. They are review signals for staff, never a fail.
- **iOS gaps:** there is no iOS project in this repository. The JavaScript is platform-neutral; an
  iOS build needs a `PhoneSensors` native module with the same `start({rateHz})`/`drain()`/`stop()`
  API: CoreMotion (`CMMotionManager`: accelerometer, gyroscope, magnetometer, or device motion's
  gravity and calibrated field) and `UIDevice.proximityMonitoringEnabled` for proximity, which
  also turns the screen off while something is near. iOS has no public ambient light sensor API,
  so `light` is always `null` there and the server judges "covered" on proximity alone (with the
  camera dark). Without the module the app still reports, with every sensor `false`, and the
  server shows "no sensors" to staff rather than silence.

### Live video (PhoneMedia)

When the exam policy sets `media_transport: "livekit"`, the app asks the server for a
publish-only token (`POST /api/v1/sessions/{id}/media/token`) once the exam is running and
streams the cameras with the native `PhoneMedia` module (LiveKit Android SDK 2.30.0 +
CameraX 1.4.2). A 409/503 reply, a network error or a native failure keeps the HTTPS
snapshot loop; live video is retried after 60 s. The token is refreshed 2 minutes before
expiry. Pause, end, revocation, Stop sharing and leaving the app stop it like snapshots.

- Tracks: `phone-back` (1280x720, 15 fps, simulcast with a 360p layer) and `phone-front`
  (640x480). With a concurrent front+back camera pair both stream all the time (`dual`).
  Otherwise both tracks are published once and the front track is muted except during
  3-5 s views every 45-120 s (`back-only-switching`); the back track is muted during a view.
  Tracks are never unpublished mid-exam because the server reports any camera
  `track_unpublished` as `STREAM_LOST`; track names cannot change and the phone token
  cannot update metadata.
- A camera-type foreground service (with a silent "Live video is on" notification) runs
  only while publishing; publishing stops as soon as the activity stops. Play Console
  requires a foreground service type declaration for `camera`.
- No audio: LiveKit's audio handling is replaced by `NoAudioHandler`; RECORD_AUDIO,
  MODIFY_AUDIO_SETTINGS, Bluetooth permissions and LiveKit's screen share service are
  removed from the manifest. At `THERMAL_STATUS_SEVERE` capture drops to 10 fps.

Self-test without the exam server (debug builds only; not in release bundles):

```sh
livekit-server --dev --config <yaml with port 27880, rtc.tcp_port 27881, rtc.port_range 27890-27899>
node tools/media-self-test/mint-token.mjs publish        # phone token, room exam-test
adb shell am start -n org.phoneproctor.companion/.MainActivity   -d "phoneproctor://media-self-test?url=ws://10.0.2.2:27880&token=<token>"
python tools/media-self-test/subscribe.py ws://127.0.0.1:27880 "$(node tools/media-self-test/mint-token.mjs subscribe)" 60
```

`tools/media-self-test/mock-exam-server.mjs` stands in for the phone endpoints so the full
pair -> Status -> live video flow runs on an emulator (`preview` mode answers 409).
It also implements the phone side of the pre-exam checks contract (session starts in READY;
scripted verdicts via `VERDICTS`, `/mock/redo?step=...` for a staff redo, `/mock/state?state=IN_EXAM`).

## Build types

| Build type | JavaScript | Debuggable | R8 / resource shrinking | Signing | Screenshots |
| --- | --- | --- | --- | --- | --- |
| `debug` | Metro | yes | no | development key | allowed |
| `preview` | bundled | no | yes | development key (review only) | blocked unless built with `-P reviewScreenshots` |
| `release` | bundled | no | yes | upload key from the environment; without it the development key and a `-devsigned` version (strict mode fails instead) | blocked (`FLAG_SECURE`) |

### Preview (review) APK

A self-contained APK that opens without Metro, built exactly like release except for the signing key:

```powershell
cd android
.\gradlew.bat assemblePreview --max-workers=2
# Optional, for UI review screenshots only:
.\gradlew.bat assemblePreview -P reviewScreenshots
```

The result is `android/app/build/outputs/apk/preview/app-preview.apk`. It is signed with the **development key** so reviewers can install it, and must never be uploaded to a store.

### Release signing

Release builds read the upload key from environment variables or from Gradle properties with the same names in `~/.gradle/gradle.properties` (your user home, never this repository):

| Name | Meaning |
| --- | --- |
| `PHONE_PROCTOR_UPLOAD_STORE_FILE` | Absolute path to the upload keystore (`.jks` or `.p12`) |
| `PHONE_PROCTOR_UPLOAD_STORE_PASSWORD` | Keystore password |
| `PHONE_PROCTOR_UPLOAD_KEY_ALIAS` | Key alias |
| `PHONE_PROCTOR_UPLOAD_KEY_PASSWORD` | Key password |

```powershell
cd android
.\gradlew.bat bundleRelease    # Play upload (.aab)
.\gradlew.bat assembleRelease  # signed APK
```

If any value is missing, or the keystore file does not exist, release falls back to the **development key**: Gradle prints a warning naming the missing values and the APK's version name gets the suffix `-devsigned` (for example `0.2.0-devsigned`). Such a build is for local testing only; never distribute it (Play rejects debug-signed uploads anyway). For store builds and CI, set `PHONE_PROCTOR_REQUIRE_RELEASE_SIGNING=true` (environment variable or Gradle property): then a missing value fails every release assemble/bundle/package/install task before it runs. Keystores (`*.jks`, `*.p12`, `*.key`) are git-ignored.

#### Creating the upload keystore

Do this once, on the owner's machine, outside this repository. Keep the keystore and both passwords in a password manager and a second offline backup: with Play App Signing, a lost upload key can be reset through Play support, but it takes days.

```powershell
# keytool ships with the JDK (for example C:\Program Files\Eclipse Adoptium\jdk-17...\bin).
New-Item -ItemType Directory -Force "$env:USERPROFILE\keys" | Out-Null
keytool -genkeypair -v -storetype PKCS12 `
  -keystore "$env:USERPROFILE\keys\phone-proctor-upload.p12" `
  -alias phone-proctor-upload -keyalg RSA -keysize 4096 -validity 10000 `
  -dname "CN=Phone Proctor, O=<organisation>, C=<country code>"
```

keytool asks for the keystore password (with PKCS12 the key password is the same). Then add to `%USERPROFILE%\.gradle\gradle.properties` (not the project's `android/gradle.properties`):

```properties
PHONE_PROCTOR_UPLOAD_STORE_FILE=C:/Users/<you>/keys/phone-proctor-upload.p12
PHONE_PROCTOR_UPLOAD_STORE_PASSWORD=<password>
PHONE_PROCTOR_UPLOAD_KEY_ALIAS=phone-proctor-upload
PHONE_PROCTOR_UPLOAD_KEY_PASSWORD=<password>
PHONE_PROCTOR_REQUIRE_RELEASE_SIGNING=true
```

On CI, pass the same names as secret environment variables and decode the keystore from a secret into a temporary file. Check the result with `keytool -list -v -keystore <file>` and, after a build, `apksigner verify --print-certs app-release.apk` (from the SDK build-tools): the certificate must be the upload key, not `CN=Android Debug`. Enroll the app in Play App Signing at the first upload.

### Release workflow (CI)

Pushing a tag `vX.Y.Z` (or `vX.Y.Z-rc.N`) runs `.github/workflows/release.yml`: `npm test`, then `bundleRelease` and `assembleRelease`, checks the application ID, version and signing certificate, and attaches `phone-proctor-companion-<version>.aab`, `.apk` and `SHA256SUMS` to a GitHub Release. `versionName` is the tag without `v`; `versionCode` is `MAJOR*1000000 + MINOR*10000 + PATCH*100 + (pre-release number, or 99 for a final release)` (MINOR and PATCH below 100), passed to Gradle as `PHONE_PROCTOR_VERSION_NAME` / `PHONE_PROCTOR_VERSION_CODE` (environment or Gradle properties; local builds default to `0.2.0` / `2`).

Repository secrets (Settings -> Secrets and variables -> Actions) for an upload-key build: `ANDROID_UPLOAD_KEYSTORE_BASE64` (`base64 -w0 phone-proctor-upload.p12`, or `[Convert]::ToBase64String([IO.File]::ReadAllBytes(...))` in PowerShell), `PHONE_PROCTOR_UPLOAD_STORE_PASSWORD`, `PHONE_PROCTOR_UPLOAD_KEY_ALIAS`, `PHONE_PROCTOR_UPLOAD_KEY_PASSWORD`. With them the workflow sets `PHONE_PROCTOR_REQUIRE_RELEASE_SIGNING=true`. Without them it generates a throwaway development key on the runner, the files and version are named `-devsigned`, the release is a pre-release and says not to distribute it. Uploading the `.aab` to Play Console stays manual.

### Application ID

The application ID and Kotlin package are `org.phoneproctor.companion` (the desktop app uses `org.phoneproctor.exam`, the probe `org.phoneproctor.probe`). The owner confirmed this ID on 2026-11-28; it can never change once the app is published. The launcher name is "Phone Proctor". Version: `versionCode 2`, `versionName 0.2.0` for local builds; release builds take them from the tag (see Release workflow).

## 16 KB page size

Android 15+ devices may use 16 KB memory pages, and Play requires 16 KB support for apps targeting Android 15+. NDK r27+ links with `-z max-page-size=16384` (React Native passes `ANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON`), and AGP 9 stores native libraries uncompressed and 16 KB aligned in the APK.

**Status (0.2.0 preview APK, verified 2026-11-28): compatible.**

- `zipalign -c -P 16 -v 4` (build tools 37.0.0): "Verification successful"; all 60 native libraries report `(OK)`.
- `llvm-readelf -lW` on every library: all 30 64-bit libraries (`arm64-v8a`, `x86_64`, including Hermes, `libreactnative`, `libappmodules`, ML Kit `libbarhopper_v3`, CameraX and the svg/safe-area codegen libraries) have LOAD alignment `0x4000`. The 32-bit `armeabi-v7a` and `x86` copies are 4 KB aligned, which is expected and allowed: 16 KB pages exist only on 64-bit devices.
- The preview APK installs, launches, opens deep links and runs the scanner without native-library load errors on the Android 15 `google_apis_ps16k` x86_64 emulator (`getconf PAGE_SIZE` = 16384). This has not yet been run on a physical 16 KB arm64 device.

To re-check a build:

```powershell
$bt = "$env:ANDROID_HOME\build-tools\37.0.0"
& "$bt\zipalign.exe" -c -P 16 -v 4 android\app\build\outputs\apk\preview\app-preview.apk
# ELF LOAD segment alignment of each library (expect Align 0x4000 or larger):
& "$env:ANDROID_HOME\ndk\27.1.12297006\toolchains\llvm\prebuilt\windows-x86_64\bin\llvm-readelf.exe" -lW libexample.so
```

## Verification

`npm test` exercises the phone snapshot session (random cadence, capture timeouts and watchdog, unpair on stop, pairing error mapping, address and session ID normalization), sensor telemetry (feature extraction, baseline, batching, the offline queue, server answers, and start/stop with the exam), pairing links, privacy cleanup races and theme contrast. `npm run bundle:android` compiles the complete release JavaScript graph. Gradle validates the actual native application separately. Dependency compatibility fixes are committed under `patches/` and automatically applied by `npm ci`.

## Release gates

This checkout is **not approved for production exams** until deployment and physical-device validation are completed. Authenticated phone snapshots are implemented against the control-plane API. A successful pairing must not be treated as proof of durable evidence storage; the UI reports storage only after a server receipt.

Required before launch:

- Deploy the HTTPS API with private evidence storage and persistent server secrets; verify phone enrollment, revoked credentials and server-verified media storage on the deployed stack.
- Provision the upload key outside the repository (see Release signing) and enroll in Play App Signing.
- Complete a physical device test (including a 16 KB page-size device or emulator) of permission denial, camera failures, bad network, server restart, background/resume, disconnect cleanup and retention of temporary capture files.
- react-native-fs 2.20.0 is unmaintained and runs through React Native's legacy module interop; plan a move to a maintained file-system module.
- Supply and validate an iOS native project on macOS if iOS distribution is required. This Windows checkout contains no active iOS project.

These gates are explicit because a visual preview is not proof of a safe production deployment.

## Troubleshooting

- Metro cannot find a module: `npm start -- --reset-cache`.
- Gradle errors after switching branches or changing the application ID (for example `package com.anonymous.mobileapp does not exist` in generated autolinking code): delete `android/build/generated/autolinking` and `android/app/build/generated/autolinking`, or run `cd android; .\gradlew.bat clean`, then build again.
- JavaScript logs from a connected device: `adb logcat *:S ReactNative:V ReactNativeJS:V`.
- Camera preview stays blank: check Settings > Apps > Phone Proctor > Permissions, and close other apps that hold the camera. Camera behaviour differs on emulators; validate on a physical phone.
