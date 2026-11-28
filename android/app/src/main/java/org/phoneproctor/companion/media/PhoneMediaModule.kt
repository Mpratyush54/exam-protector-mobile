package org.phoneproctor.companion.media

import android.app.Activity
import android.app.Application
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Size
import androidx.lifecycle.Lifecycle
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.phoneproctor.companion.BuildConfig
import org.phoneproctor.companion.MainActivity
import org.phoneproctor.companion.WindowState

/**
 * JavaScript API (interop layer, like ScreenAwake and EvidenceImage):
 *   start({url, token, preferDual, backResolution: '1280x720', frontResolution: '640x480', fps})
 *   stop(), refreshToken(token), setChecking(bool), diagnostics(), captureStill() -> {base64, bytes, width, height}
 * Events on DeviceEventEmitter / NativeEventEmitter, name "PhoneMediaEvent", body {type, ...}:
 *   state {state: connecting|connected|reconnecting|disconnected|error, reason}
 *   cameraMode {mode: dual|back-only-switching|back-only}
 *   trackPublished {name, sid, ...}
 *   error {code, message, fatal}
 *   glance {camera}, thermal {status, fps}, rotation {rotation}
 *   error CAMERA_STALLED (not fatal) {camera, ageMs, disabled, blank}: no frame for 3 s, or blank
 *     (near-black, flat) frames for 5 s; the camera is being rebound
 *   cameraRecovered {camera}: frames flow again after a rebind
 *   trackUnpublished {reason, camera}: the rebind failed; tracks are down and the session restarts
 *   cameraState {camera, state, error, critical}: CameraX reported a camera error
 * Publishing stops as soon as the activity is no longer visible (error code BACKGROUND)
 * or is shown in split screen or a pop-up window (error code MULTI_WINDOW).
 */
class PhoneMediaModule(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  private val main = Handler(Looper.getMainLooper())
  private var engine: PhoneMediaEngine? = null
  private var callbacks: Application.ActivityLifecycleCallbacks? = null
  private val multiWindowListener: (Boolean) -> Unit = { multi -> if (multi) leave("MULTI_WINDOW", "Live video stopped because the app was shown in split screen or a pop-up window.") }

  override fun getName() = NAME

  private fun send(type: String, fields: Map<String, Any?>) {
    val body = Arguments.createMap().apply {
      putString("type", type)
      for ((key, value) in fields) when (value) {
        null -> putNull(key)
        is String -> putString(key, value)
        is Boolean -> putBoolean(key, value)
        is Int -> putInt(key, value)
        is Long -> putDouble(key, value.toDouble())
        is Number -> putDouble(key, value.toDouble())
        else -> putString(key, value.toString())
      }
    }
    if (context.hasActiveReactInstance()) context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java).emit(EVENT, body)
    if (type == "state") {
      when (fields["state"]) {
        "connected" -> PhoneMediaService.start(context)
        "disconnected" -> { PhoneMediaService.stop(context); unwatchActivity() }
      }
    }
  }

  private fun engine(): PhoneMediaEngine = engine ?: PhoneMediaEngine(context.applicationContext) { type, fields -> send(type, fields) }
    .also { engine = it; current = it }

  private fun parseSize(value: String?, fallback: Size): Size {
    val match = Regex("^(\\d{2,4})x(\\d{2,4})$").find(value ?: return fallback) ?: return fallback
    return Size(match.groupValues[1].toInt(), match.groupValues[2].toInt())
  }

  @ReactMethod fun start(options: ReadableMap, promise: Promise) {
    val url = if (options.hasKey("url")) options.getString("url") else null
    val token = if (options.hasKey("token")) options.getString("token") else null
    if (url.isNullOrBlank() || token.isNullOrBlank() || !(url.startsWith("wss://") || (BuildConfig.DEBUG && url.startsWith("ws://")))) {
      promise.reject("INVALID_ARGUMENT", "A wss:// media URL and a token are required.")
      return
    }
    val activity = context.currentActivity
    val visible = (activity as? MainActivity)?.lifecycle?.currentState?.isAtLeast(Lifecycle.State.STARTED) == true
    if (!visible) {
      promise.reject("BACKGROUND", "Live video can only start while the app is open.")
      return
    }
    if (activity?.isInMultiWindowMode == true) {
      promise.reject("MULTI_WINDOW", "Live video cannot start in split screen or a pop-up window.")
      return
    }
    val fps = if (options.hasKey("fps")) options.getInt("fps").coerceIn(5, 30) else 15
    var config = PhoneMediaEngine.Config(
      url = url, token = token,
      preferDual = !options.hasKey("preferDual") || options.getBoolean("preferDual"),
      back = parseSize(if (options.hasKey("backResolution")) options.getString("backResolution") else null, Size(1280, 720)),
      front = parseSize(if (options.hasKey("frontResolution")) options.getString("frontResolution") else null, Size(640, 480)),
      fps = fps,
    )
    // Development self-test only: shorter intervals between front camera views.
    if (BuildConfig.DEBUG && options.hasKey("glanceMinMs") && options.hasKey("glanceMaxMs")) {
      val min = options.getDouble("glanceMinMs").toLong().coerceAtLeast(5_000)
      config = config.copy(glanceMinMs = min, glanceMaxMs = options.getDouble("glanceMaxMs").toLong().coerceAtLeast(min))
    }
    main.post {
      watchActivity()
      engine().start(config)
      promise.resolve(null)
    }
  }

  @ReactMethod fun stop(promise: Promise) {
    main.post {
      engine?.stop()
      PhoneMediaService.stop(context)
      unwatchActivity()
      promise.resolve(null)
    }
  }

  /** A check is open on screen: pause front-camera glances (kept across sessions, #13). */
  @ReactMethod fun setChecking(checking: Boolean) {
    main.post { engine().setChecking(checking) }
  }

  @ReactMethod fun refreshToken(token: String) {
    main.post { engine?.refreshToken(token) }
  }

  @ReactMethod fun diagnostics(promise: Promise) {
    main.post {
      val map = Arguments.createMap()
      for ((key, value) in engine?.diagnostics() ?: emptyMap()) when (value) {
        null -> map.putNull(key)
        is Boolean -> map.putBoolean(key, value)
        is Number -> map.putDouble(key, value.toDouble())
        else -> map.putString(key, value.toString())
      }
      promise.resolve(map)
    }
  }

  /**
   * Silent JPEG still (at most 300 KB, upright, no EXIF) from the back camera
   * frame being published. Resolves {base64, bytes, width, height}; rejects
   * NOT_LIVE when live video is not running (the app then uses a snapshot).
   */
  @ReactMethod fun captureStill(promise: Promise) {
    main.post {
      val running = engine
      if (running == null || !running.running) { promise.reject("NOT_LIVE", "Live video is not running."); return@post }
      running.captureStill(STILL_TIMEOUT_MS) { result ->
        result.fold(
          onSuccess = { still -> promise.resolve(Arguments.createMap().apply {
            putString("base64", android.util.Base64.encodeToString(still.jpeg, android.util.Base64.NO_WRAP))
            putInt("bytes", still.jpeg.size); putInt("width", still.width); putInt("height", still.height)
          }) },
          onFailure = { e -> promise.reject((e as? PhoneMediaEngine.MediaError)?.code ?: "STILL_FAILED", e.message ?: "The still could not be captured.", e) },
        )
      }
    }
  }

  // Required by NativeEventEmitter.
  @ReactMethod fun addListener(eventName: String) = Unit
  @ReactMethod fun removeListeners(count: Double) = Unit

  /** Leaving the app (another app, home, screen off) ends publishing immediately. */
  private fun watchActivity() {
    if (callbacks != null) return
    val app = context.applicationContext as Application
    callbacks = object : Application.ActivityLifecycleCallbacks {
      override fun onActivityStopped(activity: Activity) {
        if (activity is MainActivity) leave("BACKGROUND", "Live video stopped because the app left the foreground.")
      }
      override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
      override fun onActivityStarted(activity: Activity) = Unit
      override fun onActivityResumed(activity: Activity) = Unit
      override fun onActivityPaused(activity: Activity) = Unit
      override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
      override fun onActivityDestroyed(activity: Activity) = Unit
    }.also { app.registerActivityLifecycleCallbacks(it) }
    WindowState.listeners += multiWindowListener
  }

  /** Main thread. Ends publishing because the student left the app (fatal for this session). */
  private fun leave(code: String, message: String) {
    if (engine?.running != true) return
    engine?.stop(reason = code)
    send("error", mapOf("code" to code, "message" to message, "fatal" to true))
    PhoneMediaService.stop(context)
    unwatchActivity()
  }

  private fun unwatchActivity() {
    WindowState.listeners -= multiWindowListener
    val cb = callbacks ?: return
    callbacks = null
    (context.applicationContext as Application).unregisterActivityLifecycleCallbacks(cb)
  }

  override fun invalidate() {
    main.post {
      engine?.stop(emitState = false)
      PhoneMediaService.stop(context)
      unwatchActivity()
    }
    super.invalidate()
  }

  companion object {
    const val NAME = "PhoneMedia"
    const val EVENT = "PhoneMediaEvent"
    const val STILL_TIMEOUT_MS = 8_000L
    /** The running engine, for the on-screen preview view. */
    @Volatile internal var current: PhoneMediaEngine? = null
  }
}
