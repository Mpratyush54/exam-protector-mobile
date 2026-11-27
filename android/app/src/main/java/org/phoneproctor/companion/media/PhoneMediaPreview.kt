package org.phoneproctor.companion.media

import com.facebook.react.uimanager.SimpleViewManager
import com.facebook.react.uimanager.ThemedReactContext
import io.livekit.android.renderer.TextureViewRenderer
import io.livekit.android.room.track.LocalVideoTrack
import livekit.org.webrtc.RendererCommon

/**
 * Shows the student exactly what is being published: the local track that is
 * currently carrying camera frames (phone-back, or phone-front during a glance).
 * Rendering only; it never opens a camera itself.
 */
class PhoneMediaPreviewView(context: ThemedReactContext) : TextureViewRenderer(context) {
  private var initialized = false
  private var track: LocalVideoTrack? = null
  private val listener: (LocalVideoTrack?) -> Unit = { attach(it) }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    if (!initialized) {
      init(PhoneMediaEngine.sharedEgl().eglBaseContext, null)
      setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FILL)
      setEnableHardwareScaler(false)
      initialized = true
    }
    PhoneMediaEngine.previewListeners.add(listener)
    attach(PhoneMediaModule.current?.activeTrack)
  }

  override fun onDetachedFromWindow() {
    cleanup()
    super.onDetachedFromWindow()
  }

  fun cleanup() {
    PhoneMediaEngine.previewListeners.remove(listener)
    attach(null)
    if (initialized) { release(); initialized = false }
  }

  private fun attach(next: LocalVideoTrack?) {
    if (next === track) return
    try { track?.removeRenderer(this) } catch (_: Exception) { }
    track = next
    try { next?.addRenderer(this) } catch (_: Exception) { track = null }
  }
}

class PhoneMediaPreviewManager : SimpleViewManager<PhoneMediaPreviewView>() {
  override fun getName() = "PhoneMediaPreview"
  override fun createViewInstance(context: ThemedReactContext) = PhoneMediaPreviewView(context)
  override fun onDropViewInstance(view: PhoneMediaPreviewView) {
    view.cleanup()
    super.onDropViewInstance(view)
  }
}
