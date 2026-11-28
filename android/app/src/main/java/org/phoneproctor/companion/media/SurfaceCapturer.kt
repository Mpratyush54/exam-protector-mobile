package org.phoneproctor.companion.media

import android.content.Context
import android.os.SystemClock
import android.util.Size
import android.view.Surface
import androidx.camera.core.Preview
import livekit.org.webrtc.CapturerObserver
import livekit.org.webrtc.SurfaceTextureHelper
import livekit.org.webrtc.VideoCapturer
import livekit.org.webrtc.VideoFrame
import java.util.concurrent.Executor

/**
 * A WebRTC [VideoCapturer] fed by a CameraX [Preview] use case.
 *
 * LiveKit creates one [SurfaceTextureHelper] per track (with the room's EGL
 * context) and hands it to [initialize]. CameraX renders into a Surface backed
 * by that helper's SurfaceTexture, so frames stay on the GPU (no YUV copies).
 * One Surface is reused for every camera binding of this track, so switching
 * cameras never reconnects a second producer to the same SurfaceTexture.
 *
 * Frames are throttled here to [fps] (CameraX runs the sensor at its own AE
 * rate). Lowering [fps] at runtime takes effect on the next frame; this is how
 * the thermal listener drops to 10 fps.
 */
internal class SurfaceCapturer(val trackName: String) : VideoCapturer {
  private var helper: SurfaceTextureHelper? = null
  private var observer: CapturerObserver? = null
  private var surface: Surface? = null
  private var textureSize: Size? = null
  @Volatile private var listening = false
  @Volatile private var lastFrameNs = 0L
  @Volatile var fps: Int = 15
  /** Frames delivered to the encoder since start (after throttling). */
  @Volatile var deliveredFrames = 0L
    private set
  /** Wall time (elapsedRealtime) of the last delivered frame, 0 if none. */
  @Volatile var lastFrameAtMs = 0L
    private set

  override fun initialize(helper: SurfaceTextureHelper, context: Context, observer: CapturerObserver) {
    this.helper = helper
    this.observer = observer
  }

  override fun startCapture(width: Int, height: Int, framerate: Int) {
    val h = helper ?: return
    if (framerate > 0) fps = framerate
    if (listening) return
    listening = true
    observer?.onCapturerStarted(true)
    h.startListening { frame -> deliver(frame) }
  }

  private fun deliver(frame: VideoFrame) {
    val interval = 1_000_000_000L / fps.coerceAtLeast(1)
    // 15% slack so a 30 fps sensor throttled to 15 fps does not alias down to 10.
    if (lastFrameNs != 0L && frame.timestampNs - lastFrameNs < interval * 85 / 100) return
    lastFrameNs = frame.timestampNs
    deliveredFrames++
    lastFrameAtMs = SystemClock.elapsedRealtime()
    observer?.onFrameCaptured(frame)
  }

  override fun stopCapture() {
    if (!listening) return
    listening = false
    helper?.stopListening()
    observer?.onCapturerStopped()
  }

  override fun changeCaptureFormat(width: Int, height: Int, framerate: Int) {
    if (framerate > 0) fps = framerate
  }

  override fun dispose() {
    stopCapture()
    surface?.release()
    surface = null
    helper = null
    observer = null
  }

  override fun isScreencast() = false

  /**
   * SurfaceProvider for a CameraX Preview. The SurfaceTexture is sized to the
   * resolution CameraX picked; rotation travels as frame metadata.
   */
  fun surfaceProvider(executor: Executor): Preview.SurfaceProvider = Preview.SurfaceProvider { request ->
    val h = helper
    if (h == null) { request.willNotProvideSurface(); return@SurfaceProvider }
    val size = request.resolution
    if (textureSize != size) {
      // Size the buffer queue now (the camera session is configured before the
      // helper thread runs), and tell the helper for the frames it builds.
      h.surfaceTexture.setDefaultBufferSize(size.width, size.height)
      h.setTextureSize(size.width, size.height)
      textureSize = size
    }
    val target = surface ?: Surface(h.surfaceTexture).also { surface = it }
    request.setTransformationInfoListener(executor) { info ->
      android.util.Log.d("PhoneMedia", "$trackName frame rotation ${info.rotationDegrees}")
      h.setFrameRotation(info.rotationDegrees)
    }
    // The Surface outlives each binding and is released in dispose().
    request.provideSurface(target, executor) { }
  }

  val resolution: Size? get() = textureSize
}
