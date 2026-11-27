// Retain legacy source/dependencies for migration, but do not load inactive
// transports or modules that change system settings in the native application.
const inactive = ['react-native-audio-record','react-native-keep-awake','react-native-system-setting','react-native-tcp-socket','react-native-udp','react-native-device-info','react-native-video'];
module.exports={dependencies:Object.fromEntries(inactive.map(name=>[name,{platforms:{android:null,ios:null}}]))};
