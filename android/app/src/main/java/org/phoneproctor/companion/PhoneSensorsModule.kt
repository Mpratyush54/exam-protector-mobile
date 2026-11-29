package org.phoneproctor.companion

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import kotlin.math.sqrt

/**
 * Phone lockdown mode (Phone-Proctor docs/Software_Design_Document.md §12.6): the phone's
 * accelerometer, gyroscope, proximity, light and magnetometer, read at a low rate while the
 * exam runs and summed up per second. Only these sums cross to JavaScript, where
 * PhoneSensorFeatures.js turns each second into the features sent to the server; raw readings
 * never leave this module and nothing is stored.
 *
 * JavaScript API (interop layer, like RoomScanMotion):
 *   start({rateHz}) -> {accelerometer, gyroscope, proximity, light, magnetometer} (which exist)
 *   drain() -> [{t, acc: {n, mean: [x,y,z], var: [x,y,z], magVar} | null, gyro: {n, mean} | null,
 *                proximity: {distance, range} | null, light: {lux} | null, mag: {mean: [x,y,z]} | null}]
 *              the seconds completed since the last call (at most MAX_SECONDS), t = wall clock ms
 *   stop()
 * The rate is clamped to 1-50 Hz (no HIGH_SAMPLING_RATE_SENSORS permission needed); events are
 * delivered on a background thread. Proximity and light report only on change, so their last
 * value carries over into seconds without an event.
 */
class PhoneSensorsModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context), SensorEventListener {
  private val sensors = context.getSystemService(Context.SENSOR_SERVICE) as? SensorManager
  private val lock = Any()
  private var thread: HandlerThread? = null
  private var listening = false
  private var current: Second? = null
  private val done = ArrayDeque<Second>()
  private var lastDistance: Float? = null
  private var proximityRange = 5f
  private var lastLux: Float? = null

  /** One second's running sums. */
  private class Second(val index: Long) {
    var accN = 0
    val accSum = DoubleArray(3)
    val accSq = DoubleArray(3)
    var accMagSum = 0.0
    var accMagSq = 0.0
    var gyroN = 0
    var gyroSum = 0.0
    var magN = 0
    val magSum = DoubleArray(3)
    var minDistance: Float? = null
    var luxN = 0
    var luxSum = 0.0
    var endWallMs = 0L
  }

  override fun getName() = "PhoneSensors"

  private fun sensor(type: Int) = sensors?.getDefaultSensor(type)

  @ReactMethod fun start(options: ReadableMap?, promise: Promise) {
    stopListening()
    val rate = (if (options?.hasKey("rateHz") == true) options.getDouble("rateHz") else 25.0).coerceIn(1.0, MAX_RATE_HZ)
    val periodUs = (1_000_000 / rate).toInt()
    val available = Arguments.createMap()
    val manager = sensors
    if (manager == null) {
      for (name in NAMES.values) available.putBoolean(name, false)
      promise.resolve(available)
      return
    }
    val worker = HandlerThread("PhoneSensors").also { it.start() }
    thread = worker
    val handler = Handler(worker.looper)
    synchronized(lock) {
      current = null
      done.clear()
      lastDistance = null
      lastLux = null
    }
    for ((type, name) in NAMES) {
      val found = sensor(type)
      if (found != null && type == Sensor.TYPE_PROXIMITY) proximityRange = found.maximumRange.takeIf { it > 0f } ?: 5f
      val registered = found != null && manager.registerListener(this, found, periodUs, handler)
      available.putBoolean(name, registered)
    }
    listening = true
    promise.resolve(available)
  }

  @ReactMethod fun drain(promise: Promise) {
    val out = Arguments.createArray()
    synchronized(lock) {
      // A second that has ended is complete even if no event arrived after it.
      val now = SystemClock.elapsedRealtime() / 1000
      current?.let { if (it.index < now) { close(it); current = null } }
      while (done.isNotEmpty()) out.pushMap(toMap(done.removeFirst()))
    }
    promise.resolve(out)
  }

  @ReactMethod fun stop() = stopListening()

  private fun stopListening() {
    if (listening) sensors?.unregisterListener(this)
    listening = false
    thread?.quitSafely()
    thread = null
    synchronized(lock) { current = null; done.clear() }
  }

  /** The bucket for this event's second (by elapsed time), closing the previous one. */
  private fun bucket(): Second {
    val index = SystemClock.elapsedRealtime() / 1000
    val open = current
    if (open != null && open.index == index) return open
    if (open != null) close(open)
    return Second(index).also { current = it }
  }

  private fun close(second: Second) {
    second.endWallMs = System.currentTimeMillis()
    done.addLast(second)
    while (done.size > MAX_SECONDS) done.removeFirst()
  }

  override fun onSensorChanged(event: SensorEvent) {
    synchronized(lock) {
      if (!listening) return
      val second = bucket()
      val v = event.values
      when (event.sensor.type) {
        Sensor.TYPE_ACCELEROMETER -> {
          second.accN++
          for (i in 0..2) { second.accSum[i] += v[i].toDouble(); second.accSq[i] += v[i].toDouble() * v[i] }
          val magnitude = sqrt((v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).toDouble())
          second.accMagSum += magnitude
          second.accMagSq += magnitude * magnitude
        }
        Sensor.TYPE_GYROSCOPE -> {
          second.gyroN++
          second.gyroSum += sqrt((v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).toDouble())
        }
        Sensor.TYPE_MAGNETIC_FIELD -> {
          second.magN++
          for (i in 0..2) second.magSum[i] += v[i].toDouble()
        }
        Sensor.TYPE_PROXIMITY -> {
          lastDistance = v[0]
          second.minDistance = minOf(second.minDistance ?: v[0], v[0])
        }
        Sensor.TYPE_LIGHT -> {
          lastLux = v[0]
          second.luxN++
          second.luxSum += v[0].toDouble()
        }
      }
    }
  }

  private fun vector(values: DoubleArray, n: Int) = Arguments.createArray().apply { for (x in values) pushDouble(x / n) }

  private fun toMap(s: Second): WritableMap = Arguments.createMap().apply {
    putDouble("t", s.endWallMs.toDouble())
    if (s.accN > 0) putMap("acc", Arguments.createMap().apply {
      val n = s.accN.toDouble()
      putInt("n", s.accN)
      putArray("mean", vector(s.accSum, s.accN))
      putArray("var", Arguments.createArray().apply { for (i in 0..2) { val m = s.accSum[i] / n; pushDouble((s.accSq[i] / n - m * m).coerceAtLeast(0.0)) } })
      val mean = s.accMagSum / n
      putDouble("magVar", (s.accMagSq / n - mean * mean).coerceAtLeast(0.0))
    }) else putNull("acc")
    if (s.gyroN > 0) putMap("gyro", Arguments.createMap().apply { putInt("n", s.gyroN); putDouble("mean", s.gyroSum / s.gyroN) }) else putNull("gyro")
    val distance = s.minDistance ?: lastDistance
    if (distance != null) putMap("proximity", Arguments.createMap().apply { putDouble("distance", distance.toDouble()); putDouble("range", proximityRange.toDouble()) })
    else putNull("proximity")
    val lux = if (s.luxN > 0) s.luxSum / s.luxN else lastLux?.toDouble()
    if (lux != null) putMap("light", Arguments.createMap().apply { putDouble("lux", lux) }) else putNull("light")
    if (s.magN > 0) putMap("mag", Arguments.createMap().apply { putArray("mean", vector(s.magSum, s.magN)) }) else putNull("mag")
  }

  override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit

  override fun invalidate() {
    stopListening()
    super.invalidate()
  }

  companion object {
    /** Never above 50 Hz: no HIGH_SAMPLING_RATE_SENSORS (Android 12+ needs it only above 200 Hz). */
    const val MAX_RATE_HZ = 50.0
    /** Seconds kept between drains (JavaScript drains every 5 s). */
    const val MAX_SECONDS = 30
    private val NAMES = linkedMapOf(
      Sensor.TYPE_ACCELEROMETER to "accelerometer",
      Sensor.TYPE_GYROSCOPE to "gyroscope",
      Sensor.TYPE_PROXIMITY to "proximity",
      Sensor.TYPE_LIGHT to "light",
      Sensor.TYPE_MAGNETIC_FIELD to "magnetometer",
    )
  }
}
