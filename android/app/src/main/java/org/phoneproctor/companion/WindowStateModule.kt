package org.phoneproctor.companion

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule

/**
 * Multi-window (split screen, pop-up window) state of MainActivity. The
 * manifest sets resizeableActivity="false", but large screens and freeform
 * windows can still show the app next to others; sharing must then end.
 */
object WindowState {
  /** Main thread. Told when MainActivity enters or leaves multi-window mode. */
  val listeners = mutableSetOf<(Boolean) -> Unit>()
  @Volatile var multiWindow = false
    private set

  fun update(inMultiWindow: Boolean) {
    if (inMultiWindow == multiWindow) return
    multiWindow = inMultiWindow
    listeners.toList().forEach { it(inMultiWindow) }
  }
}

/**
 * JavaScript API: isInMultiWindowMode() -> boolean.
 * Event "WindowStateEvent" {multiWindow: boolean} when the mode changes.
 */
class WindowStateModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  private val listener: (Boolean) -> Unit = { multi ->
    if (reactApplicationContext.hasActiveReactInstance()) {
      reactApplicationContext.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
        .emit(EVENT, Arguments.createMap().apply { putBoolean("multiWindow", multi) })
    }
  }

  override fun getName() = "WindowState"

  override fun initialize() {
    super.initialize()
    reactApplicationContext.runOnUiQueueThread { WindowState.listeners += listener }
  }

  override fun invalidate() {
    reactApplicationContext.runOnUiQueueThread { WindowState.listeners -= listener }
    super.invalidate()
  }

  @ReactMethod fun isInMultiWindowMode(promise: Promise) {
    val activity = reactApplicationContext.currentActivity
    promise.resolve(activity?.isInMultiWindowMode ?: WindowState.multiWindow)
  }

  // Required by NativeEventEmitter.
  @ReactMethod fun addListener(eventName: String) = Unit
  @ReactMethod fun removeListeners(count: Double) = Unit

  companion object { const val EVENT = "WindowStateEvent" }
}
