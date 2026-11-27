# Phone Proctor mobile design and state contract

The reference images establish a quiet workspace: white canvas, neutral gray dividers, charcoal text, small colored utility icons, generous spacing, and blue primary actions. This app applies those principles to exam participation rather than copying CRM controls.

Tokens live in `src/theme.js`. Platform system typography is used for readable native text. Headings use a restrained 30–37px scale; body text uses 14–15px; secondary labels are 11–13px. Primary buttons are 50px high. Interactive controls expose accessibility roles, labels, checked and disabled states. Color is always paired with text.

Connection states: idle → permissions → connecting → connected; failures transition to failed, and cancellation/background/peer close transitions to disconnected. Each state has visible copy. Retrying is an explicit user action. No background LAN discovery or silent auto-reconnection runs.

Consent precedes native permissions and connection. The microphone choice is fixed for that connection. No camera or microphone mounts before connection consent. Leaving the foreground terminates sharing; restoring the app requires a new explicit connection. Remote camera-change requests require an on-device confirmation. Unknown messages cannot change monitoring settings. No system brightness changes occur.

Camera status reports starting, sending or unavailable based on the actual capture loop. Audio reports off, connecting or live based on the actual WebRTC connection. Network state distinguishes checking, unknown and offline. Being connected never claims that the server stored evidence.

Secure remote pairing is the default. The participant enters the HTTPS server, session ID and one-time code provided by the invigilator. The returned credential stays in memory. The phone checks authoritative session state before each upload; READY, PAUSED, ENDED and camera-disabled policy prevent capture. Successful pairing alone never starts capture. The camera mounts only after the server authorizes capture. Revocation, expired credentials and ended sessions stop sharing. A snapshot is labeled stored only after HTTP 201 with a stored asset receipt. Images are re-encoded without EXIF metadata and temporary files are removed after every attempt. Failed deletion stops sharing and explains the failure. Remote microphone and motion sharing remain visibly off because those uplinks have not been integrated.

Local legacy transport is available only in debug builds and clearly labeled unencrypted. Release and self-contained preview builds refuse local streaming. HTTPS deployment, real identity provisioning, current supported React Native upgrade, release signing and physical device end-to-end validation remain launch gates.
