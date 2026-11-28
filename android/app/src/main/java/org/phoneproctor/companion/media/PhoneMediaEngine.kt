package org.phoneproctor.companion.media

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.hardware.display.DisplayManager
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import android.util.Size
import android.view.Display
import android.view.OrientationEventListener
import android.view.Surface
import androidx.camera.core.AspectRatio
import androidx.camera.core.CameraInfo
import androidx.camera.core.CameraSelector
import androidx.camera.core.CameraState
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
import androidx.lifecycle.LiveData
import androidx.lifecycle.Observer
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
import kotlinx.coroutines.withContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import livekit.org.webrtc.EglBase
import livekit.org.webrtc.VideoFrame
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
  private var watchdogJob: Job? = null
  /** Held while cameras are being (re)bound: a front-camera glance or a stall rebind. */
  private val cameraLock = Mutex()
  /** elapsedRealtime of the last (re)bind; frame age is measured from here at the earliest. */
  private var watchSince = 0L
  /** elapsedRealtime of the last camera state error (0: none since the last bind). */
  private var cameraErrorAt = 0L
  /**
   * The camera reported ERROR_CAMERA_DISABLED (camera privacy toggle, device policy) in
   * this session. Such a camera reopens and keeps delivering frames, but they are blank,
   * so it counts as stalled even while frames arrive, and a rebind does not recover it.
   */
  private var cameraDisabled = false
  /**
   * ERROR_CAMERA_DISABLED was seen at some point in this engine's lifetime (#13), not
   * just this session. After a session restart the camera can reopen without any
   * error and stream blank frames, so while this is set a single blank sample counts
   * as stalled (otherwise blank frames must last [BLANK_STALL_MS]).
   */
  private var cameraDisabledSeen = false
  /** Per track: elapsedRealtime of the first blank sample in the current run of blank samples. */
  private val blankSince = mutableMapOf<String, Long>()
  private var blankJob: Job? = null
  /** elapsedRealtime since which the current session has been connected without a camera stall (0: not connected). */
  private var healthySince = 0L
  /** The current session was once connected for STABLE_MS without a stall (a later stall does not undo that). */
  private var stable = false
  /**
   * A check is open on screen (JS setChecking, #13): front-camera glances pause, and one
   * in progress ends early, so the check's video and its still are the back camera.
   * Kept across sessions: the check may open before live video starts.
   */
  @Volatile private var checking = false
  private val observedStates = mutableListOf<Pair<LiveData<CameraState>, Observer<CameraState>>>()

  // Target rotation for the camera use cases: follows how the phone is held.
  private var orientationListener: OrientationEventListener? = null
  private var displayListener: DisplayManager.DisplayListener? = null
  private var targetRotation = Surface.ROTATION_0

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
    registerRotation()
    job = scope.launch { supervise(next) }
  }

  fun refreshToken(token: String) { if (config != null) latestToken = token }

  fun setChecking(value: Boolean) {
    if (checking == value) return
    checking = value
    Log.i(TAG, if (value) "check open: front camera views paused" else "check closed: front camera views resume")
  }

  /** Stops publishing and releases cameras, encoders and the connection. */
  fun stop(emitState: Boolean = true, reason: String? = null) {
    val wasActive = job != null
    job?.cancel()
    job = null
    teardown()
    unregisterThermal()
    unregisterRotation()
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
      // Only a session that stayed connected without a camera stall for STABLE_MS resets
      // the count: one that connects and then stalls again and again (camera privacy
      // toggle, blank video) must still reach MAX_RETRIES (#13).
      val healthyFor = if (connected.isCompleted && healthySince != 0L) SystemClock.elapsedRealtime() - healthySince else 0L
      teardown()
      if (connected.isCompleted && (stable || healthyFor >= STABLE_MS)) failures = 0
      val error = outcome as? MediaError ?: MediaError("CONNECT_FAILED", outcome?.message ?: "The connection ended.", true)
      failures++
      if (!error.retry || failures > MAX_RETRIES) {
        Log.w(TAG, "live video stopped: ${error.code} ${error.message}")
        emit("error", mapOf("code" to error.code, "message" to error.message, "fatal" to true))
        setState("disconnected", error.code)
        unregisterThermal()
        unregisterRotation()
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
    healthySince = 0L
    stable = false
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
    watchSince = SystemClock.elapsedRealtime()
    if (!awaitFrames(back, FIRST_FRAME_TIMEOUT_MS)) throw MediaError("CAMERA_UNAVAILABLE", "The back camera did not start.", true)
    // The camera was turned off by the privacy toggle earlier: it may reopen without an
    // error but deliver blank frames. Do not publish blank video as a working camera.
    if (cameraDisabledSeen && sampleLuma(backTrack)?.blank != false) {
      Log.w(TAG, "back camera blank at start (camera disabled seen)")
      throw MediaError("CAMERA_STALLED", "The camera is sending blank video. It may be turned off in the phone's settings.", true)
    }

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
    healthySince = SystemClock.elapsedRealtime()
    if (mode == "back-only-switching") switchJob = scope.launch {
      try { glances(cfg, provider, owner) } catch (e: MediaError) { dropped.complete(e) }
    }
    watchdogJob = scope.launch {
      try { watchFrames(cfg, provider, owner, room) } catch (e: MediaError) { dropped.complete(e) }
    }
    blankJob = scope.launch { sampleBlank() }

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
    Preview.Builder().setResolutionSelector(selector(size, exact)).setTargetRotation(targetRotation).build().apply {
      setSurfaceProvider(ContextCompat.getMainExecutor(context), capturer.surfaceProvider(ContextCompat.getMainExecutor(context)))
    }

  private fun bindSingle(provider: ProcessCameraProvider, owner: SessionOwner, capturer: SurfaceCapturer, size: Size, selector: CameraSelector): Preview {
    val use = preview(capturer, size, exact = false)
    val camera = try { provider.bindToLifecycle(owner, selector, use) } catch (e: Exception) {
      throw MediaError("CAMERA_UNAVAILABLE", "The camera could not be opened: ${e.message}", true)
    }
    observeCameraState(camera.cameraInfo, owner, capturer.trackName)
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
        val bound = provider.bindToLifecycle(listOf(
          ConcurrentCamera.SingleCameraConfig(b.cameraSelector, UseCaseGroup.Builder().addUseCase(backUse).build(), owner),
          ConcurrentCamera.SingleCameraConfig(f.cameraSelector, UseCaseGroup.Builder().addUseCase(frontUse).build(), owner),
        ))
        bound.cameras.forEach { camera ->
          observeCameraState(camera.cameraInfo, owner, if (camera.cameraInfo.lensFacing == CameraSelector.LENS_FACING_FRONT) FRONT_TRACK else BACK_TRACK)
        }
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
      // No front camera view while a check is open; after it closes, wait a full interval again.
      if (checking) {
        while (checking) delay(CHECKING_POLL_MS)
        continue
      }
      val showed = cameraLock.withLock { if (checking) true else glance(cfg, provider, owner, back, front) }
      if (!showed) {
        emit("error", mapOf("code" to "FRONT_CAMERA_FAILED", "message" to "The front camera did not start; continuing with the back camera only.", "fatal" to false))
        setCameraMode("back-only")
        return
      }
    }
  }

  /** One front-camera view, then back to the back camera. False if the front camera did not show. */
  private suspend fun glance(cfg: Config, provider: ProcessCameraProvider, owner: SessionOwner, back: SurfaceCapturer, front: SurfaceCapturer): Boolean {
    val duration = Random.nextLong(GLANCE_SHOW_MIN_MS, GLANCE_SHOW_MAX_MS + 1)
    backPreview?.let { provider.unbind(it) }
    backPreview = null
    backPublication?.muted = true
    val frontUse = try { bindSingle(provider, owner, front, cfg.front, CameraSelector.DEFAULT_FRONT_CAMERA) } catch (e: MediaError) { null }
    frontPreview = frontUse
    val showed = frontUse != null && awaitFrames(front, GLANCE_START_TIMEOUT_MS)
    if (showed) {
      frontPublication?.muted = false
      activeTrack = frontTrack
      emit("glance", mapOf("camera" to "front", "durationMs" to duration))
      // Ends early when a check opens.
      withTimeoutOrNull(duration) { while (!checking) delay(CHECKING_POLL_MS) }
      frontPublication?.muted = true
    }
    frontUse?.let { provider.unbind(it) }
    frontPreview = null
    backPreview = bindSingle(provider, owner, back, cfg.back, CameraSelector.DEFAULT_BACK_CAMERA)
    if (!awaitFrames(back, FIRST_FRAME_TIMEOUT_MS)) {
      // Treated like a dropped connection: the supervisor restarts the session.
      throw MediaError("CAMERA_UNAVAILABLE", "The back camera did not restart after a front camera view.", true)
    }
    backPublication?.muted = false
    activeTrack = backTrack
    watchSince = SystemClock.elapsedRealtime()
    emit("glance", mapOf("camera" to "back"))
    return showed
  }

  // ------------------------------------------------------------------ camera watchdog

  /**
   * Camera-stall watchdog. The capturer that should be streaming (both in dual
   * mode, else the back camera) must deliver a frame at least every
   * [STALL_MS] ([CAMERA_ERROR_STALL_MS] after a camera state error). A stall
   * emits CAMERA_STALLED and rebinds the camera; if frames do not come back,
   * every camera track is unpublished (the server then reports the phone's
   * camera stream as lost) and the session ends with a retryable error, so the
   * supervisor reconnects and publishes again only once the camera delivers.
   */
  private suspend fun watchFrames(cfg: Config, provider: ProcessCameraProvider, owner: SessionOwner, room: Room) {
    while (true) {
      delay(WATCHDOG_TICK_MS)
      if (cameraLock.isLocked) continue // a glance is switching cameras and checks its own frames
      val stalled = cameraLock.withLock {
        val watched = if (concurrent) listOfNotNull(backCapturer, frontCapturer) else listOfNotNull(backCapturer)
        val now = SystemClock.elapsedRealtime()
        val limit = if (cameraErrorAt != 0L) CAMERA_ERROR_STALL_MS else STALL_MS
        val disabled = cameraDisabled && now - maxOf(cameraErrorAt, watchSince) > CAMERA_ERROR_STALL_MS
        // Frames that are near-black and flat for BLANK_STALL_MS (one sample once the camera
        // was seen disabled) count as no frames: the privacy toggle, a covered lens.
        val blankLimit = if (cameraDisabledSeen) 0L else BLANK_STALL_MS
        val blank = watched.firstOrNull { c -> blankSince[c.trackName]?.let { now - maxOf(it, watchSince) >= blankLimit } == true }
        val late = watched.firstOrNull { now - maxOf(it.lastFrameAtMs, watchSince) > limit }
          ?: (if (disabled) backCapturer else null) ?: blank ?: return@withLock null
        val ageMs = now - maxOf(late.lastFrameAtMs, watchSince)
        val isBlank = late === blank
        if (healthySince != 0L && now - healthySince >= STABLE_MS) stable = true
        healthySince = now
        Log.w(TAG, "camera stalled: ${late.trackName} no frame for $ageMs ms${if (disabled) " (camera disabled)" else ""}${if (isBlank) " (blank frames)" else ""}; rebinding")
        emit("error", mapOf("code" to "CAMERA_STALLED", "message" to "The camera stopped sending video. Restarting it.", "fatal" to false,
          "camera" to late.trackName, "ageMs" to ageMs, "disabled" to disabled, "blank" to isBlank))
        if (rebind(cfg, provider, owner)) {
          Log.i(TAG, "camera recovered after rebind")
          emit("cameraRecovered", mapOf("camera" to late.trackName))
          null
        } else late.trackName
      } ?: continue
      // Not recovered: take the tracks down now so the server sees the loss.
      for (track in listOfNotNull(backTrack, frontTrack)) {
        try { room.localParticipant.unpublishTrack(track, false) } catch (e: Exception) { Log.w(TAG, "unpublish: ${e.message}") }
      }
      Log.w(TAG, "camera did not recover; tracks unpublished")
      emit("trackUnpublished", mapOf("reason" to "CAMERA_STALLED", "camera" to stalled))
      throw MediaError("CAMERA_STALLED", "The camera stopped sending video and could not be restarted.", true)
    }
  }

  /** Rebinds the cameras of the current mode; true when frames flow again. */
  private suspend fun rebind(cfg: Config, provider: ProcessCameraProvider, owner: SessionOwner): Boolean {
    val back = backCapturer ?: return false
    cameraErrorAt = 0L
    return try {
      if (concurrent) {
        val front = frontCapturer ?: return false
        provider.unbindAll()
        backPreview = null; frontPreview = null; concurrent = false
        tryConcurrent(provider, owner, cfg, back, front)
      } else {
        backPreview?.let { provider.unbind(it) }
        backPreview = null
        backPreview = bindSingle(provider, owner, back, cfg.back, CameraSelector.DEFAULT_BACK_CAMERA)
        awaitFrames(back, REBIND_TIMEOUT_MS)
      } && !cameraDisabled && run {
        // Frames alone are not enough: a disabled camera sends blank frames. Let the
        // camera state settle, then require that no disabled error arrived and that
        // the frames are not blank.
        delay(REBIND_SETTLE_MS)
        !cameraDisabled && watchedTracks().all { sampleLuma(it)?.blank == false }
      }
    } catch (e: MediaError) {
      Log.w(TAG, "rebind failed: ${e.message}")
      false
    } finally {
      watchSince = SystemClock.elapsedRealtime()
      blankSince.clear()
    }
  }

  private fun watchedTracks(): List<LocalVideoTrack> = if (concurrent) listOfNotNull(backTrack, frontTrack) else listOfNotNull(backTrack)

  /**
   * Blank-frame detection (#13): about every [BLANK_SAMPLE_MS], one frame of each
   * streaming track is reduced to its luma mean and variance. A camera turned off by
   * the privacy toggle keeps delivering frames, but they are black and flat.
   */
  private suspend fun sampleBlank() {
    while (true) {
      delay(BLANK_SAMPLE_MS)
      if (cameraLock.isLocked) continue // switching cameras: the glance or rebind checks its own frames
      for (track in watchedTracks()) {
        val luma = sampleLuma(track) ?: continue
        val name = track.name
        if (luma.blank) {
          if (blankSince[name] == null) {
            blankSince[name] = SystemClock.elapsedRealtime()
            Log.w(TAG, "blank frames on $name: luma mean ${"%.1f".format(luma.mean)}, variance ${"%.1f".format(luma.variance)}")
          }
        } else if (blankSince.remove(name) != null) Log.i(TAG, "frames on $name are no longer blank")
      }
    }
  }

  /** Luma statistics of the next frame [track] sends; null if none came in time. */
  private suspend fun sampleLuma(track: LocalVideoTrack): FrameLuma? = try {
    withTimeoutOrNull(LUMA_SAMPLE_TIMEOUT_MS) {
      onNextFrame(track) { frame ->
        val i420 = frame.buffer.toI420() ?: return@onNextFrame null
        try { FrameLuma.of(i420) } finally { i420.release() }
      }
    }
  } catch (e: CancellationException) { throw e } catch (e: Exception) { Log.d(TAG, "luma sample: ${e.message}"); null }

  /** Runs [read] on the next frame [track] delivers, on the capture thread (where the texture can be read back). */
  private suspend fun <T> onNextFrame(track: LocalVideoTrack, read: (VideoFrame) -> T): T {
    val result = CompletableDeferred<T>()
    val taken = AtomicBoolean(false)
    val sink = VideoSink { frame ->
      if (!taken.compareAndSet(false, true)) return@VideoSink
      try { result.complete(read(frame)) } catch (e: Throwable) { result.completeExceptionally(e) }
    }
    track.addRenderer(sink)
    try { return result.await() } finally {
      taken.set(true)
      try { track.removeRenderer(sink) } catch (_: Exception) { }
    }
  }

  /** Reports camera state errors (camera turned off by the privacy toggle, in use, fatal) and shortens the stall limit. */
  private fun observeCameraState(info: CameraInfo, owner: SessionOwner, trackName: String) {
    val live = info.cameraState
    if (observedStates.any { it.first === live }) return
    val observer = Observer<CameraState> { state ->
      // cameraDisabled is sticky for the session (the restart clears it); cameraDisabledSeen
      // for the engine's lifetime: with the privacy toggle on, the camera reopens without
      // an error but delivers blank frames, which blank-frame detection then catches.
      val error = state.error ?: return@Observer
      if (error.code == CameraState.ERROR_CAMERA_DISABLED) { cameraDisabled = true; cameraDisabledSeen = true }
      cameraErrorAt = SystemClock.elapsedRealtime()
      Log.w(TAG, "camera state ${state.type} error ${error.code} (${error.type}) on $trackName")
      emit("cameraState", mapOf("camera" to trackName, "state" to state.type.name, "error" to cameraErrorName(error.code),
        "critical" to (error.type == CameraState.ErrorType.CRITICAL)))
    }
    live.observe(owner, observer)
    observedStates += live to observer
  }

  private fun cameraErrorName(code: Int) = when (code) {
    CameraState.ERROR_CAMERA_DISABLED -> "CAMERA_DISABLED"
    CameraState.ERROR_CAMERA_FATAL_ERROR -> "CAMERA_FATAL_ERROR"
    CameraState.ERROR_CAMERA_IN_USE -> "CAMERA_IN_USE"
    CameraState.ERROR_MAX_CAMERAS_IN_USE -> "MAX_CAMERAS_IN_USE"
    CameraState.ERROR_DO_NOT_DISTURB_MODE_ENABLED -> "DO_NOT_DISTURB_MODE_ENABLED"
    CameraState.ERROR_STREAM_CONFIG -> "STREAM_CONFIG"
    CameraState.ERROR_OTHER_RECOVERABLE_ERROR -> "OTHER_RECOVERABLE_ERROR"
    else -> "ERROR_$code"
  }

  // ------------------------------------------------------------------ rotation

  /**
   * Keeps the use cases' target rotation in step with how the phone is held,
   * so frames (and the placement still) stay upright after the phone is turned.
   * The activity handles orientation changes itself and is never recreated, so
   * the rotation a Preview was built with would otherwise stay. Uses the device
   * orientation (also right with auto-rotate off), else the display rotation.
   */
  private fun registerRotation() {
    targetRotation = displayRotation()
    if (orientationListener != null || displayListener != null) return
    val orientation = object : OrientationEventListener(context) {
      override fun onOrientationChanged(degrees: Int) {
        if (degrees == ORIENTATION_UNKNOWN) return
        val rotation = when (degrees) {
          in 45 until 135 -> Surface.ROTATION_270
          in 135 until 225 -> Surface.ROTATION_180
          in 225 until 315 -> Surface.ROTATION_90
          else -> Surface.ROTATION_0
        }
        applyRotation(rotation)
      }
    }
    if (orientation.canDetectOrientation()) {
      orientation.enable()
      orientationListener = orientation
      return
    }
    val displays = context.getSystemService(DisplayManager::class.java) ?: return
    val listener = object : DisplayManager.DisplayListener {
      override fun onDisplayChanged(displayId: Int) { if (displayId == Display.DEFAULT_DISPLAY) applyRotation(displayRotation()) }
      override fun onDisplayAdded(displayId: Int) = Unit
      override fun onDisplayRemoved(displayId: Int) = Unit
    }
    displays.registerDisplayListener(listener, android.os.Handler(android.os.Looper.getMainLooper()))
    displayListener = listener
  }

  private fun unregisterRotation() {
    orientationListener?.disable()
    orientationListener = null
    displayListener?.let { context.getSystemService(DisplayManager::class.java)?.unregisterDisplayListener(it) }
    displayListener = null
  }

  private fun displayRotation(): Int =
    context.getSystemService(DisplayManager::class.java)?.getDisplay(Display.DEFAULT_DISPLAY)?.rotation ?: Surface.ROTATION_0

  /** Main thread. Each bound Preview passes the new rotation to its capturer as frame metadata. */
  private fun applyRotation(rotation: Int) {
    if (rotation == targetRotation) return
    targetRotation = rotation
    Log.i(TAG, "target rotation ${rotation * 90}")
    listOfNotNull(backPreview, frontPreview).forEach { it.targetRotation = rotation }
    emit("rotation", mapOf("rotation" to rotation * 90))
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
   * once, off the main thread, with the still or an error. Holds the camera
   * lock, so it never takes a frame during a front-camera view or a rebind
   * (it waits for one to finish, within [timeoutMs]).
   */
  fun captureStill(timeoutMs: Long, done: (Result<StillEncoder.Still>) -> Unit) {
    if (backTrack == null || state != "connected") { done(Result.failure(MediaError("NOT_LIVE", "Live video is not running.", true))); return }
    scope.launch {
      val result: Result<StillEncoder.Still> = try {
        withTimeoutOrNull(timeoutMs) {
          cameraLock.withLock {
            val track = backTrack
            if (track == null || state != "connected") Result.failure(MediaError("NOT_LIVE", "Live video is not running.", true))
            else {
              val raw = onNextFrame(track) { frame ->
                val i420 = frame.buffer.toI420() ?: throw MediaError("STILL_FAILED", "The camera frame could not be read.", true)
                try { RawStill(StillEncoder.nv21(i420), i420.width, i420.height, frame.rotation) } finally { i420.release() }
              }
              withContext(Dispatchers.Default) { runCatching { StillEncoder.encode(raw.nv21, raw.width, raw.height, raw.rotation) } }
            }
          }
        } ?: Result.failure(MediaError("STILL_TIMEOUT", "The camera did not deliver a frame in time.", true))
      } catch (e: CancellationException) {
        Result.failure(MediaError("NOT_LIVE", "Live video stopped.", true))
      } catch (e: Exception) {
        Result.failure(e as? MediaError ?: MediaError("STILL_FAILED", e.message ?: "Could not read the camera.", true))
      }
      withContext(Dispatchers.Default) { done(result) }
    }
  }

  private class RawStill(val nv21: ByteArray, val width: Int, val height: Int, val rotation: Int)

  // ------------------------------------------------------------------ teardown

  private fun teardown() {
    switchJob?.cancel(); switchJob = null
    eventsJob?.cancel(); eventsJob = null
    watchdogJob?.cancel(); watchdogJob = null
    blankJob?.cancel(); blankJob = null
    blankSince.clear()
    observedStates.forEach { (live, observer) -> live.removeObserver(observer) }
    observedStates.clear()
    cameraErrorAt = 0L
    cameraDisabled = false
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
    "backLastFrameAgeMs" to backCapturer?.lastFrameAtMs?.takeIf { it > 0 }?.let { SystemClock.elapsedRealtime() - it },
    "targetRotation" to targetRotation * 90,
    "checking" to checking, "cameraDisabledSeen" to cameraDisabledSeen, "blankTracks" to blankSince.keys.joinToString(","),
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
    /** No frame for this long while streaming: the camera has stalled. */
    const val STALL_MS = 3_000L
    /** The same after a camera state error (privacy toggle, camera taken by another app). */
    const val CAMERA_ERROR_STALL_MS = 1_000L
    const val WATCHDOG_TICK_MS = 500L
    const val REBIND_TIMEOUT_MS = 3_000L
    const val REBIND_SETTLE_MS = 1_000L
    const val THERMAL_FPS = 10
    const val BACK_BITRATE = 1_200_000
    const val FRONT_BITRATE = 500_000
    const val MAX_RETRIES = 3
    /** A session connected this long without a camera stall resets the failure count. */
    const val STABLE_MS = 60_000L
    /** Blank-frame detection: one luma sample per streaming track this often. */
    const val BLANK_SAMPLE_MS = 2_000L
    /** Near-black, flat frames for this long count as a stalled camera. */
    const val BLANK_STALL_MS = 5_000L
    const val LUMA_SAMPLE_TIMEOUT_MS = 1_000L
    const val CHECKING_POLL_MS = 250L
    val RETRY_BACKOFF_MS = longArrayOf(1_000, 3_000, 8_000)

    /** On-screen preview views (main thread only); told which track carries frames. */
    val previewListeners = mutableSetOf<(LocalVideoTrack?) -> Unit>()

    private var egl: EglBase? = null
    /** One EGL context for every room, so the on-screen preview can render capture textures. */
    fun sharedEgl(): EglBase = egl ?: EglBase.create().also { egl = it }
  }
}
