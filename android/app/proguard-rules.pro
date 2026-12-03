# R8 rules for release and preview builds (minify + resource shrinking).
#
# React Native, Hermes, fbjni, SoLoader, CameraX, ML Kit and react-native-svg
# ship consumer rules inside their AARs. React Native's rules keep every
# com.facebook.react.bridge.NativeModule implementation, @ReactProp setters,
# JNI entry points and @DoNotStrip members. The rules below cover libraries
# that ship none, and names R8 cannot see being used.

# react-native-camera-kit: view managers, Fabric delegate and native module
# are reached from codegen/JNI and by name from JavaScript.
-keep class com.rncamerakit.** { *; }

# react-native-fs: legacy bridge module called through the interop layer.
-keep class com.rnfs.** { *; }

# netinfo and safe-area-context: modules and views registered by name.
-keep class com.reactnativecommunity.netinfo.** { *; }
-keep class com.th3rdwave.safeareacontext.** { *; }

# This app's legacy modules (ScreenAwake, EvidenceImage) and @ReactMethods.
-keep class org.phoneproctor.companion.** { *; }
-keepclassmembers class * {
    @com.facebook.react.bridge.ReactMethod <methods>;
}

# Readable crash stack traces without original file names.
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile

# ML Kit barcode scanning (react-native-camera-kit's QR analyzer). Its internal protobuf-lite
# messages are read by reflection; R8 stripped fields and the release build crashed on the first
# camera frame (NullPointerException in mlkit_vision_common zzmj.<init>). Keep ML Kit intact.
-keep class com.google.mlkit.** { *; }
-keep class com.google.android.gms.internal.mlkit_vision_common.** { *; }
-keep class com.google.android.gms.internal.mlkit_vision_barcode.** { *; }
-keep class com.google.android.gms.internal.mlkit_vision_barcode_bundled.** { *; }
-keep class com.google.android.gms.internal.mlkit_common.** { *; }
-dontwarn com.google.mlkit.**
