// Entry file of the localtest APK only (ENTRY_FILE=index.localtest.js ./gradlew assembleLocaltest):
// a self-contained build, no Metro, that may reach a local test server over adb reverse.
global.__PP_LOCAL_TEST__ = true;
require('./index');
