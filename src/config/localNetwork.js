// Plain http to this device's own loopback (adb reverse to a local test server) is accepted only
// in development (Metro) builds and in the localtest APK, whose entry file (index.localtest.js)
// sets the flag before the app loads. Release and preview bundles start from index.js, never set
// it, and their manifest forbids cleartext anyway.
export const LOCAL_TEST_NETWORK = __DEV__ || global.__PP_LOCAL_TEST__ === true;
