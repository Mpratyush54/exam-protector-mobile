package org.phoneproctor.companion.media

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.PowerManager
import android.util.Log
import android.util.Size
import androidx.camera.core.AspectRatio
import androidx.camera.core.CameraInfo
import androidx.camera.core.CameraSelector
import androidx.camera.core.ConcurrentCamera
import androidx.camera.core.Preview
import androidx.camera.core.UseCaseGroup
import androidx.camera.core.resolutionselector.AspectRatioStrategy
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import io.livekit.android.AudioOptions
import io.livekit.android.ConnectOptions
import io.livekit.android.LiveKit
import io.livekit.android.LiveKitOverrides
import io.livekit.android.RoomOptions
import io.livekit.android.audio.NoAudioHandler
import io.livekit.android.events.DisconnectReason
import io.livekit.android.events.RoomEvent
import io.livekit.android.events.collect
import io.livekit.android.room.Room
import io.livekit.android.room.participant.VideoTrackPublishOptions
import io.livekit.android.room.track.LocalTrackPublication
import io.livekit.android.room.track.LocalVideoTrack
import io.livekit.android.room.track.LocalVideoTrackOptions
import io.livekit.android.room.track.Track
import io.livekit.android.room.track.VideoCaptureParameter
import io.livekit.android.room.track.VideoEncoding
import io.livekit.android.room.track.VideoPreset169
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import livekit.org.webrtc.EglBase
import livekit.org.webrtc.VideoSink
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.random.Random

/** Live camera publishing over LiveKit. All methods run on the main thread. */
internal class PhoneMediaEngine(private val context: Context, private val emit: (String, Map<String, Any?>) -> Unit) {

  data class Config(
    val url: String,
    val token: String,
    val preferDual: Boolean,
    val back: Size,
    val front: Size,
    val fps: Int,
    /** Interval between front-camera glances in switching mode (ms). */
    val glanceMinMs: Long = GLANCE_MIN_MS,
    val glanceMaxMs: Long = GLANCE_MAX_MS,
  )

  class MediaError(val code: String, message: String, val retry: Boolean) : Exception(message)

  private class SessionOwner : LifecycleOwner {
    private val registry = LifecycleRegistry(this).apply { currentState = Lifecycle.State.RESUMED }
    override val lifecycle: Lifecycle get() = registry
    fun destroy() { registry.currentState = Lifecycle.State.DESTROYED }
  }

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
  private var job: Job? = null
  private var config: Config? = null
  @Volatile private var latestToken: String? = null

  // Per-connection resources (released by teardown()).
  private var room: Room? = null
  private var owner: SessionOwner? = null
  private var provider: ProcessCameraProvider? = null
  private var backCapturer: SurfaceCapturer? = null
  private var frontCapturer: SurfaceCapturer? = null
  private var backTrack: LocalVideoTrack? = null
  private var frontTrack: LocalVideoTrack? = null
  private var backPublication: LocalTrackPublication? = null
  private var frontPublication: LocalTrackPublication? = null
  private var backPreview: Preview? = null
  private var frontPreview: Preview? = null
  private var concurrent = false
  private var switchJob: Job? = null
  private var eventsJob: Job? = null

  private var thermalListener: Any? = null
  private var thermalSevere = false

  var cameraMode: String? = null
    private set
  var state: String = "disconnected"
    private set
  /** Track currently carrying camera frames, for the on-screen preview. */
  var activeTrack: LocalVideoTrack? = null
    private set(value) { field = value; previewListeners.toList().forEach { it(value) } }

  val running: Boolean get() = job?.isActive == true

  fun start(next: Config) {
    stop(emitState = false)
    config = next
    latestToken = next.token
    registerThermal()
    job = scope.launch { supervise(next) }
  }

  fun refreshToken(token: String) { if (config != null) latestToken = token }

  /** Stops publishing and releases cameras, encoders and the connection. */
  fun stop(emitState: Boolean = true, reason: String? = null) {
    val wasActive = job != null
    job?.cancel()
    job = null
    teardown()
    unregisterThermal()
    config = null
    latestToken = null
    if (emitState && wasActive) setState("disconnected", reason)
  }

  private suspend fun supervise(cfg: Config) {
    var failures = 0
    while (true) {
      val connected = CompletableDeferred<Unit>()
      val outcome: Throwable? = try {
        session(cfg, connected, retrying = failures > 0)
        null
      } catch (e: CancellationException) {
        throw e
      } catch (e: Throwable) { e }
      teardown()
      if (connected.isCompleted) failures = 0
      val error = outcome as? MediaError ?: MediaError("CONNECT_FAILED", outcome?.message ?: "The connection ended.", true)
      failures++
      if (!error.retry || failures > MAX_RETRIES) {
        Log.w(TAG, "live video stopped: ${error.code} ${error.message}")
        emit("error", mapOf("code" to error.code, "message" to error.message, "fatal" to true))
        setState("disconnected", error.code)
        unregisterThermal()
        config = null
        job = null
        return
      }
      Log.w(TAG, "live video interrupted (${error.code}); retry $failures/$MAX_RETRIES")
      emit("error", mapOf("code" to error.code, "message" to error.message, "fatal" to false))
      setState("reconnecting")
      delay(RETRY_BACKOFF_MS[(failures - 1).coerceAtMost(RETRY_BACKOFF_MS.size - 1)])
    }
  }

  /** One connection: connect, start cameras, publish, then wait until the room drops. */
  private suspend fun session(cfg: Config, connected: CompletableDeferred<Unit>, retrying: Boolean) {
    if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
      throw MediaError("NO_CAMERA_PERMISSION", "Camera permission is not granted.", false)
    }
    setState(if (retrying) "reconnecting" else "connecting")
    val provider = awaitProvider().also { provider = it }
    val owner = SessionOwner().also { owner = it }
    val room = LiveKit.create(
      context.applicationContext,
      RoomOptions(adaptiveStream = false, dynacast = true),
      // No audio is published or played: never take audio focus or change routing.
      LiveKitOverrides(audioOptions = AudioOptions(audioHandler = NoAudioHandler()), eglBase = sharedEgl()),
    ).also { room = it }

    val dropped = CompletableDeferred<MediaError>()
    eventsJob = scope.launch {
      room.events.collect { event ->
        when (event) {
          is RoomEvent.Reconnecting -> setState("reconnecting")
          is RoomEvent.Reconnected -> setState("connected")
          is RoomEvent.Disconnected -> dropped.complete(disconnectError(event.reason))
          else -> Unit
        }
      }
    }

    try {
      room.connect(cfg.url, latestToken ?: cfg.token, ConnectOptions(autoSubscribe = false))
    } catch (e: CancellationException) { throw e } catch (e: Throwable) {
      throw MediaError("CONNECT_FAILED", e.message ?: "Could not connect to the media server.", true)
    }

    val hasFront = try { provider.hasCamera(CameraSelector.DEFAULT_FRONT_CAMERA) } catch (_: Exception) { false }
    if (!provider.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA)) throw MediaError("CAMERA_UNAVAILABLE", "This phone has no back camera.", false)
    val back = SurfaceCapturer(BACK_TRACK).also { it.fps = currentFps(cfg); backCapturer = it }
    val backTrack = room.localParticipant.createVideoTrack(BACK_TRACK, back,
      LocalVideoTrackOptions(position = null, captureParams = VideoCaptureParameter(cfg.back.width, cfg.back.height, cfg.fps, adaptOutputToDimensions = false)))
      .also { this.backTrack = it }
    backTrack.startCapture()
    var front: SurfaceCapturer? = null
    var frontTrack: LocalVideoTrack? = null
    if (hasFront) {
      front = SurfaceCapturer(FRONT_TRACK).also { it.fps = currentFps(cfg); frontCapturer = it }
      frontTrack = room.localParticipant.createVideoTrack(FRONT_TRACK, front,
        LocalVideoTrackOptions(position = null, captureParams = VideoCaptureParameter(cfg.front.width, cfg.front.height, cfg.fps, adaptOutputToDimensions = false)))
        .also { this.frontTrack = it }
      frontTrack.startCapture()
    }

    // Cameras: both at once when the phone supports it, else the back camera.
    var mode = if (hasFront) "back-only-switching" else "back-only"
    if (cfg.preferDual && front != null && tryConcurrent(provider, owner, cfg, back, front)) mode = "dual"
    else bindSingle(provider, owner, back, cfg.back, CameraSelector.DEFAULT_BACK_CAMERA).also { backPreview = it }
    if (!awaitFrames(back, FIRST_FRAME_TIMEOUT_MS)) throw MediaError("CAMERA_UNAVAILABLE", "The back camera did not start.", true)

    // Publish. The front track stays published (muted) in switching mode: unpublishing a
    // camera track makes the server report the phone's camera stream as lost.
    val backOk = room.localParticipant.publishVideoTrack(backTrack, VideoTrackPublishOptions(
      name = BACK_TRACK, source = Track.Source.CAMERA, simulcast = true,
      videoEncoding = VideoEncoding(BACK_BITRATE, cfg.fps), simulcastLayers = listOf(VideoPreset169.H360)))
    if (!backOk) throw MediaError("PUBLISH_FAILED", "The media server did not accept the back camera track.", true)
    backPublication = room.localParticipant.getTrackPublicationByName(BACK_TRACK) as? LocalTrackPublication
    emit("trackPublished", mapOf("name" to BACK_TRACK, "sid" to backPublication?.sid, "simulcast" to true,
      "width" to back.resolution?.width, "height" to back.resolution?.height))
    if (frontTrack != null) {
      val frontOk = room.localParticipant.publishVideoTrack(frontTrack, VideoTrackPublishOptions(
        name = FRONT_TRACK, source = Track.Source.CAMERA, simulcast = false, videoEncoding = VideoEncoding(FRONT_BITRATE, cfg.fps)))
      if (!frontOk) throw MediaError("PUBLISH_FAILED", "The media server did not accept the front camera track.", true)
      frontPublication = room.localParticipant.getTrackPublicationByName(FRONT_TRACK) as? LocalTrackPublication
      if (mode != "dual") frontPublication?.muted = true
      emit("trackPublished", mapOf("name" to FRONT_TRACK, "sid" to frontPublication?.sid, "simulcast" to false, "muted" to (mode != "dual")))
    }
    activeTrack = backTrack
    setCameraMode(mode)
    setState("connected")
    connected.complete(Unit)
    if (mode == "back-only-switching") switchJob = scope.launch {
      try { glances(cfg, provider, owner) } catch (e: MediaError) { dropped.complete(e) }
    }

    val error = dropped.await()
    throw error
  }

  private fun disconnectError(reason: DisconnectReason): MediaError = when (reason) {
    DisconnectReason.PARTICIPANT_REMOVED, DisconnectReason.ROOM_DELETED, DisconnectReason.ROOM_CLOSED,
    DisconnectReason.DUPLICATE_IDENTITY, DisconnectReason.CLIENT_INITIATED ->
      MediaError("DISCONNECTED", "The media server ended this connection ($reason).", false)
    else -> MediaError("CONNECTION_LOST", "The connection to the media server was lost ($reason).", true)
  }

  // ------------------------------------------------------------------ cameras

  private fun selector(size: Size, exact: Boolean) = ResolutionSelector.Builder()
    .setAspectRatioStrategy(AspectRatioStrategy(
      if (size.width * 3 == size.height * 4) AspectRatio.RATIO_4_3 else AspectRatio.RATIO_16_9, AspectRatioStrategy.FALLBACK_RULE_AUTO))
    .setResolutionStrategy(ResolutionStrategy(size,
      if (exact) ResolutionStrategy.FALLBACK_RULE_NONE else ResolutionStrategy.FALLBACK_RULE_CLOSEST_LOWER_THEN_HIGHER))
    .build()

  private fun preview(capturer: SurfaceCapturer, size: Size, exact: Boolean) =
    Preview.Builder().setResolutionSelector(selector(size, exact)).build().apply {
      setSurfaceProvider(ContextCompat.getMainExecutor(context), capturer.surfaceProvider(ContextCompat.getMainExecutor(context)))
    }

  private fun bindSingle(provider: ProcessCameraProvider, owner: SessionOwner, capturer: SurfaceCapturer, size: Size, selector: CameraSelector): Preview {
    val use = preview(capturer, size, exact = false)
    try { provider.bindToLifecycle(owner, selector, use) } catch (e: Exception) {
      throw MediaError("CAMERA_UNAVAILABLE", "The camera could not be opened: ${e.message}", true)
    }
    return use
  }

  /** Binds a front + back pair concurrently at the exact sizes; false (and unbound) if no pair streams. */
  private suspend fun tryConcurrent(provider: ProcessCameraProvider, owner: SessionOwner, cfg: Config, back: SurfaceCapturer, front: SurfaceCapturer): Boolean {
    val combos: List<List<CameraInfo>> = try { provider.availableConcurrentCameraInfos } catch (_: Exception) { emptyList() }
    val pairs = combos.flatMap { infos ->
      infos.filter { it.lensFacing == CameraSelector.LENS_FACING_BACK }.flatMap { b ->
        infos.filter { it.lensFacing == CameraSelector.LENS_FACING_FRONT }.map { f -> b to f }
      }
    }
    Log.i(TAG, "concurrent camera pairs: ${pairs.size}")
    for ((b, f) in pairs) {
      val backUse = preview(back, cfg.back, exact = true)
      val frontUse = preview(front, cfg.front, exact = true)
      try {
        provider.bindToLifecycle(listOf(
          ConcurrentCamera.SingleCameraConfig(b.cameraSelector, UseCaseGroup.Builder().addUseCase(backUse).build(), owner),
          ConcurrentCamera.SingleCameraConfig(f.cameraSelector, UseCaseGroup.Builder().addUseCase(frontUse).build(), owner),
        ))
        if (awaitFrames(back, FIRST_FRAME_TIMEOUT_MS) && awaitFrames(front, FIRST_FRAME_TIMEOUT_MS)) {
          backPreview = backUse; frontPreview = frontUse; concurrent = true
          return true
        }
        Log.w(TAG, "concurrent pair bound but did not stream")
      } catch (e: Exception) {
        Log.w(TAG, "concurrent pair failed: ${e.message}")
      }
      provider.unbindAll() // concurrent mode can only be left with unbindAll()
    }
    return false
  }

  private suspend fun awaitFrames(capturer: SurfaceCapturer, timeoutMs: Long): Boolean {
    val start = capturer.deliveredFrames
    return withTimeoutOrNull(timeoutMs) {
      while (capturer.deliveredFrames <= start) delay(50)
      true
    } ?: false
  }

  /** Switching mode: show the front camera for 3-5 s at random 45-120 s intervals. */
  private suspend fun glances(cfg: Config, provider: ProcessCameraProvider, owner: SessionOwner) {
    val back = backCapturer ?: return
    val front = frontCapturer ?: return
    while (true) {
      delay(Random.nextLong(cfg.glanceMinMs, cfg.glanceMaxMs + 1))
      val duration = Random.nextLong(GLANCE_SHOW_MIN_MS, GLANCE_SHOW_MAX_MS + 1)
      backPreview?.let { provider.unbind(it) }
      backPreview = null
      backPublication?.muted = true
      val frontUse = try { bindSingle(provider, owner, front, cfg.front, CameraSelector.DEFAULT_FRONT_CAMERA) } catch (e: MediaError) { null }
      val showed = frontUse != null && awaitFrames(front, GLANCE_START_TIMEOUT_MS)
      if (showed) {
        frontPublication?.muted = false
        activeTrack = frontTrack
        emit("glance", mapOf("camera" to "front", "durationMs" to duration))
        delay(duration)
        frontPublication?.muted = true
      }
      frontUse?.let { provider.unbind(it) }
      backPreview = bindSingle(provider, owner, back, cfg.back, CameraSelector.DEFAULT_BACK_CAMERA)
      if (!awaitFrames(back, FIRST_FRAME_TIMEOUT_MS)) {
        // Treated like a dropped connection: the supervisor restarts the session.
        throw MediaError("CAMERA_UNAVAILABLE", "The back camera did not restart after a front camera view.", true)
      }
      backPublication?.muted = false
      activeTrack = backTrack
      emit("glance", mapOf("camera" to "back"))
      if (!showed) {
        emit("error", mapOf("code" to "FRONT_CAMERA_FAILED", "message" to "The front camera did not start; continuing with the back camera only.", "fatal" to false))
        setCameraMode("back-only")
        return
      }
    }
  }

  private suspend fun awaitProvider(): ProcessCameraProvider = suspendCancellableCoroutine { continuation ->
    val future = ProcessCameraProvider.getInstance(context)
    future.addListener({
      try { continuation.resume(future.get()) } catch (e: Exception) {
        continuation.resumeWithException(MediaError("CAMERA_UNAVAILABLE", "CameraX is unavailable: ${e.message}", false))
      }
    }, ContextCompat.getMainExecutor(context))
  }

  // ------------------------------------------------------------------ stills

  /**
   * One JPEG from the next back-camera frame being published (pre-exam
   * placement check). Silent: no capture use case, no shutter. [done] runs
   * once, on a worker thread, with the still or an error.
   */
  fun captureStill(timeoutMs: Long, done: (Result<StillEncoder.Still>) -> Unit) {
    val track = backTrack
    if (track == null || state != "connected") { done(Result.failure(MediaError("NOT_LIVE", "Live video is not running.", true))); return }
    val taken = AtomicBoolean(false)
    lateinit var sink: VideoSink
    val detach = { scope.launch { try { track.removeRenderer(sink) } catch (_: Exception) { } } }
    sink = VideoSink { frame ->
      if (!taken.compareAndSet(false, true)) return@VideoSink
      // Runs on the capture thread, where the texture can be read back.
      val i420 = try { frame.buffer.toI420() } catch (e: Exception) { null }
      val rotation = frame.rotation
      detach()
      if (i420 == null) { done(Result.failure(MediaError("STILL_FAILED", "The camera frame could not be read.", true))); return@VideoSink }
      val width = i420.width
      val height = i420.height
      val bytes = try { StillEncoder.nv21(i420) } finally { i420.release() }
      Thread { done(runCatching { StillEncoder.encode(bytes, width, height, rotation) }) }.start()
    }
    try { track.addRenderer(sink) } catch (e: Exception) { done(Result.failure(MediaError("STILL_FAILED", e.message ?: "Could not read the camera.", true))); return }
    scope.launch {
      delay(timeoutMs)
      if (taken.compareAndSet(false, true)) {
        detach()
        done(Result.failure(MediaError("STILL_TIMEOUT", "The camera did not deliver a frame in time.", true)))
      }
    }
  }

  // ------------------------------------------------------------------ teardown

  private fun teardown() {
    switchJob?.cancel(); switchJob = null
    eventsJob?.cancel(); eventsJob = null
    activeTrack = null
    // Stop the cameras first so nothing renders into surfaces being released.
    try { if (concurrent) provider?.unbindAll() else listOfNotNull(backPreview, frontPreview).forEach { provider?.unbind(it) } } catch (e: Exception) { Log.w(TAG, "unbind: ${e.message}") }
    owner?.destroy()
    owner = null
    backPreview = null; frontPreview = null; concurrent = false
    val room = room
    this.room = null
    try { room?.disconnect() } catch (e: Exception) { Log.w(TAG, "disconnect: ${e.message}") }
    for (track in listOfNotNull(backTrack, frontTrack)) {
      try { track.stop(); track.dispose() } catch (e: Exception) { Log.d(TAG, "track release: ${e.message}") }
    }
    backTrack = null; frontTrack = null; backPublication = null; frontPublication = null
    backCapturer = null; frontCapturer = null
    try { room?.release() } catch (e: Exception) { Log.w(TAG, "room release: ${e.message}") }
    if (cameraMode != null) cameraMode = null
  }

  // ------------------------------------------------------------------ thermal

  private fun currentFps(cfg: Config) = if (thermalSevere) minOf(cfg.fps, THERMAL_FPS) else cfg.fps

  private fun registerThermal() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || thermalListener != null) return
    val power = context.getSystemService(PowerManager::class.java) ?: return
    val listener = PowerManager.OnThermalStatusChangedListener { status -> onThermal(status) }
    power.addThermalStatusListener(ContextCompat.getMainExecutor(context), listener)
    thermalListener = listener
  }

  private fun unregisterThermal() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
    val listener = thermalListener as? PowerManager.OnThermalStatusChangedListener ?: return
    context.getSystemService(PowerManager::class.java)?.removeThermalStatusListener(listener)
    thermalListener = null
    thermalSevere = false
  }

  private fun onThermal(status: Int) {
    val cfg = config ?: return
    val severe = status >= PowerManager.THERMAL_STATUS_SEVERE
    if (severe == thermalSevere) return
    thermalSevere = severe
    val fps = currentFps(cfg)
    listOfNotNull(backCapturer, frontCapturer).forEach { it.fps = fps }
    emit("thermal", mapOf("status" to status, "fps" to fps))
  }

  // ------------------------------------------------------------------ events

  private fun setState(next: String, reason: String? = null) {
    if (state == next && reason == null) return
    state = next
    emit("state", mapOf("state" to next, "reason" to reason))
  }

  private fun setCameraMode(mode: String) {
    cameraMode = mode
    emit("cameraMode", mapOf("mode" to mode))
  }

  fun diagnostics(): Map<String, Any?> = mapOf(
    "state" to state, "cameraMode" to cameraMode, "thermalSevere" to thermalSevere,
    "backFrames" to backCapturer?.deliveredFrames, "frontFrames" to frontCapturer?.deliveredFrames,
    "backResolution" to backCapturer?.resolution?.toString(), "frontResolution" to frontCapturer?.resolution?.toString(),
  )

  companion object {
    const val TAG = "PhoneMedia"
    const val BACK_TRACK = "phone-back"
    const val FRONT_TRACK = "phone-front"
    const val GLANCE_MIN_MS = 45_000L
    const val GLANCE_MAX_MS = 120_000L
    const val GLANCE_SHOW_MIN_MS = 3_000L
    const val GLANCE_SHOW_MAX_MS = 5_000L
    const val GLANCE_START_TIMEOUT_MS = 3_000L
    const val FIRST_FRAME_TIMEOUT_MS = 8_000L
    const val THERMAL_FPS = 10
    const val BACK_BITRATE = 1_200_000
    const val FRONT_BITRATE = 500_000
    const val MAX_RETRIES = 3
    val RETRY_BACKOFF_MS = longArrayOf(1_000, 3_000, 8_000)

    /** On-screen preview views (main thread only); told which track carries frames. */
    val previewListeners = mutableSetOf<(LocalVideoTrack?) -> Unit>()

    private var egl: EglBase? = null
    /** One EGL context for every room, so the on-screen preview can render capture textures. */
    fun sharedEgl(): EglBase = egl ?: EglBase.create().also { egl = it }
  }
}
