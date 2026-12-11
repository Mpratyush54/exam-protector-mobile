package org.phoneproctor.companion

import android.view.WindowManager
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.uimanager.ViewManager
import org.phoneproctor.companion.media.PhoneMediaModule
import org.phoneproctor.companion.media.PhoneMediaPreviewManager

class ScreenAwakeModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  override fun getName() = "ScreenAwake"
  @ReactMethod fun setAwake(enabled: Boolean) {
    val activity = reactApplicationContext.currentActivity ?: return
    activity.runOnUiThread {
      if (enabled) activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      else activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }
  }
}
class ScreenAwakePackage : ReactPackage {
  override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> = listOf(ScreenAwakeModule(context), EvidenceImageModule(context), PhoneMediaModule(context), RoomScanMotionModule(context), WindowStateModule(context), PhoneSensorsModule(context), CheckVoiceModule(context))
  override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = listOf(PhoneMediaPreviewManager())
}
