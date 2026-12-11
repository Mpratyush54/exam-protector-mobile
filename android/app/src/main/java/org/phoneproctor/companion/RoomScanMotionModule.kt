package org.phoneproctor.companion

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import kotlin.math.sqrt

/**
 * Rough on-device turn estimate for the room-scan guidance ring: the gyroscope
 * rate projected on gravity (rotation about the vertical axis, whatever way the
 * phone is held), integrated while a room scan runs. Guidance for the student
 * (progress ring, "slow down"); its total is sent with the room scan's
 * `complete` as a hint in `notes` (gyro_deg), while the server/worker judges
 * coverage from the video.
 *   start() -> {available}, read() -> {available, coverage (0-360 degrees), yaw (signed degrees since start)}, stop()
 */
class RoomScanMotionModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context), SensorEventListener {
  private val sensors = context.getSystemService(Context.SENSOR_SERVICE) as? SensorManager
  private val gravity = floatArrayOf(0f, 0f, 9.81f)
  private var lastNs = 0L
  @Volatile private var yaw = 0.0
  @Volatile private var minYaw = 0.0
  @Volatile private var maxYaw = 0.0
  private var listening = false

  override fun getName() = "RoomScanMotion"

  private fun gyroscope() = sensors?.getDefaultSensor(Sensor.TYPE_GYROSCOPE)
  private fun gravitySensor() = sensors?.getDefaultSensor(Sensor.TYPE_GRAVITY) ?: sensors?.getDefaultSensor(Sensor.TYPE_ACCELEROMETER)

  @ReactMethod fun start(promise: Promise) {
    stopListening()
    yaw = 0.0; minYaw = 0.0; maxYaw = 0.0; lastNs = 0L
    val gyro = gyroscope()
    val down = gravitySensor()
    if (sensors == null || gyro == null || down == null) { promise.resolve(Arguments.createMap().apply { putBoolean("available", false) }); return }
    sensors.registerListener(this, gyro, SensorManager.SENSOR_DELAY_GAME)
    sensors.registerListener(this, down, SensorManager.SENSOR_DELAY_GAME)
    listening = true
    promise.resolve(Arguments.createMap().apply { putBoolean("available", true) })
  }

  @ReactMethod fun read(promise: Promise) {
    promise.resolve(Arguments.createMap().apply {
      putBoolean("available", listening)
      putDouble("coverage", Math.toDegrees(maxYaw - minYaw).coerceIn(0.0, 360.0))
      putDouble("yaw", Math.toDegrees(yaw))
    })
  }

  @ReactMethod fun stop() = stopListening()

  private fun stopListening() {
    if (listening) sensors?.unregisterListener(this)
    listening = false
  }

  override fun onSensorChanged(event: SensorEvent) {
    when (event.sensor.type) {
      Sensor.TYPE_GRAVITY -> event.values.copyInto(gravity, 0, 0, 3)
      Sensor.TYPE_ACCELEROMETER -> for (i in 0..2) gravity[i] = 0.9f * gravity[i] + 0.1f * event.values[i]
      Sensor.TYPE_GYROSCOPE -> {
        val previous = lastNs
        lastNs = event.timestamp
        if (previous == 0L) return
        val dt = (event.timestamp - previous) / 1e9
        if (dt <= 0 || dt > 0.5) return
        val norm = sqrt((gravity[0] * gravity[0] + gravity[1] * gravity[1] + gravity[2] * gravity[2]).toDouble())
        if (norm < 1e-3) return
        val rate = (event.values[0] * gravity[0] + event.values[1] * gravity[1] + event.values[2] * gravity[2]) / norm
        if (kotlin.math.abs(rate) < 0.02) return // sensor noise at rest
        yaw += rate * dt
        if (yaw < minYaw) minYaw = yaw
        if (yaw > maxYaw) maxYaw = yaw
      }
    }
  }

  override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit

  override fun invalidate() {
    stopListening()
    super.invalidate()
  }
}
