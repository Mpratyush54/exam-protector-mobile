# Play Console declarations

Text to paste into Play Console (App content). Keep it in step with `android/app/src/main/AndroidManifest.xml` and the consent notice in `src/screens/PairScreen.js`.

## Foreground service permissions

**Type declared:** Camera (`FOREGROUND_SERVICE_CAMERA`, service `org.phoneproctor.companion.media.PhoneMediaService`, `foregroundServiceType="camera"`). No other foreground-service type is declared. The app does not use the microphone and does not declare `FOREGROUND_SERVICE_MICROPHONE` or `RECORD_AUDIO`.

**Description of the feature (paste):**

> Phone Proctor is the companion app for remotely invigilated exams. After a student pairs the phone with their exam session and agrees to the on-screen notice, the phone streams live video from its camera to the exam's invigilators while the exam runs, and during the pre-exam checks (room scan, desk check, phone placement). A camera foreground service keeps that stream steady while the student is working on the laptop. It is started only while live video is being published from the open app and stops when the stream stops, the exam ends, the student taps "Stop sharing", or the app leaves the screen. An ongoing notification ("Live video is on") tells the student the camera is in use for the whole time.

**Why it cannot be deferred or interrupted (paste):**

> The exam requires a continuous camera view of the candidate's surroundings for its whole duration. Deferring the work (WorkManager) or pausing it would leave gaps in the live view that invigilators rely on, so the stream must run as a user-visible, user-started foreground task.

**User impact if the system stops the service:** live video stops, the exam server records that the phone left, and the invigilator is told to follow up.

**Demo video:** still to record on a physical phone (issue #10): pair, accept the notice, show the "Live video is on" notification during a pre-exam check, then tap "Stop sharing" and show the notification disappear. Upload it unlisted and paste the link.

## Notifications (Android 13+)

`POST_NOTIFICATIONS` is requested when the student pairs, right after the camera permission and the consent notice, and only so the "Live video is on" notification is visible. Declining does not block the exam; the app shows a short note on the Status screen saying the notice is hidden and how to turn it back on.

## Data safety (camera)

Camera images and live video are collected only during a paired exam session, sent encrypted in transit to the exam organisation's server, used for exam invigilation only, and not shared with third parties. No audio is collected. Motion-sensor readings used to guide the room scan stay on the phone; only the room scan's total turn estimate (degrees), its duration, the fastest turn rate and how often the student was asked to slow down are sent with the room scan, as a hint next to its video. The spoken check prompts use the phone's own text-to-speech engine and play on the phone only.

## Sensors (phone lockdown mode)

The app reads the accelerometer, gyroscope, proximity, ambient light and magnetometer while a paired exam is running (not before it starts, not while it is paused, not after it ends). Android needs no runtime permission for these sensors, so none is requested and nothing is added to the manifest.

- **Sampling rate:** 25 Hz (`SENSOR_OPTIONS` in `src/services/PhoneSensorSession.js`), never above 50 Hz. Android 12+ caps apps without `HIGH_SAMPLING_RATE_SENSORS` at 200 Hz; the app stays far below that and does **not** declare `HIGH_SAMPLING_RATE_SENSORS`.
- **No body sensors:** `BODY_SENSORS` / `BODY_SENSORS_BACKGROUND` (heart rate and similar) are not used or declared.
- **No location:** no location permission; the magnetometer is used only as a change of field strength, never as a compass heading or position.
- **No background use:** sensors are registered only while the app is in front during the exam; leaving the app ends sharing and unregisters them.

## Data safety (sensors)

Declare under **App activity → Other actions** (the Data safety form has no sensor category): "Phone movement and handling during the exam". Collected, not shared, processed ephemerally on the phone into per-second numbers (how much the phone moved or turned, whether something covers the screen, a light level, a magnetic field change); only those numbers are sent, encrypted in transit, to the exam organisation's server. Purpose: **Fraud prevention, security and compliance** (exam integrity). Required for exams that use the phone; the student agrees to the sensor notice before pairing and can withdraw consent. Not used for advertising, analytics or profiling, and not linked to location. The server deletes the recent numbers when the exam session ends; review flags derived from them are kept with the exam evidence.
