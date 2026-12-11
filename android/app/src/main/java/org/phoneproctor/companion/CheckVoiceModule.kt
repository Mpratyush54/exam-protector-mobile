package org.phoneproctor.companion

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.speech.tts.TextToSpeech
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.util.Locale

/**
 * Spoken prompts, beeps and vibration for the phone's video checks (room scan,
 * desk sweep, ear check): while the student turns the phone or their head they
 * cannot read the screen. Platform TextToSpeech, ToneGenerator and Vibrator only;
 * no audio is recorded and nothing leaves the phone.
 *   prepare() -> {tts: boolean, quiet: boolean}  (quiet: media volume is 0)
 *   play(cue: 'start'|'next'|'warn'|'done'|'', text: string, flush: boolean)
 *   stop()
 */
class CheckVoiceModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  private val main = Handler(Looper.getMainLooper())
  /** Delayed speech only, so stop() cancels it without touching the engine start-up timeout. */
  private val speech = Handler(Looper.getMainLooper())
  private var tts: TextToSpeech? = null
  @Volatile private var ready = false
  private var failed = false
  private val waiting = mutableListOf<Promise>()
  private var tones: ToneGenerator? = null
  private var utterance = 0

  override fun getName() = "CheckVoice"

  private fun audio() = reactApplicationContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager

  private fun quiet() = try { (audio()?.getStreamVolume(AudioManager.STREAM_MUSIC) ?: 1) == 0 } catch (_: Exception) { false }

  private fun answer(promise: Promise) = promise.resolve(Arguments.createMap().apply {
    putBoolean("tts", ready)
    putBoolean("quiet", quiet())
  })

  /** Starts the speech engine once (it takes a moment); resolves when it is ready or failed. */
  @ReactMethod fun prepare(promise: Promise) {
    main.post {
      if (ready || failed) { answer(promise); return@post }
      waiting += promise
      if (tts != null) return@post
      try {
        tts = TextToSpeech(reactApplicationContext.applicationContext) { status -> main.post { onInit(status) } }
      } catch (e: Exception) {
        Log.w(TAG, "speech unavailable: ${e.message}")
        onInit(TextToSpeech.ERROR)
      }
      // An engine that never calls back must not leave the check waiting.
      main.postDelayed({ if (!ready && !failed) { Log.w(TAG, "speech engine did not start in time"); flushWaiting() } }, INIT_TIMEOUT_MS)
    }
  }

  private fun onInit(status: Int) {
    val engine = tts
    if (status == TextToSpeech.SUCCESS && engine != null) {
      // The prompts are English: prefer the phone's English variant, else US English.
      val device = Locale.getDefault()
      val wanted = if (device.language == "en") device else Locale.US
      val result = try { engine.setLanguage(wanted) } catch (_: Exception) { TextToSpeech.LANG_NOT_SUPPORTED }
      if (result == TextToSpeech.LANG_MISSING_DATA || result == TextToSpeech.LANG_NOT_SUPPORTED) {
        try { engine.setLanguage(Locale.ENGLISH) } catch (_: Exception) {}
      }
      engine.setAudioAttributes(AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
      engine.setSpeechRate(0.95f)
      ready = true
    } else {
      failed = true
      Log.w(TAG, "speech engine failed to start ($status)")
    }
    flushWaiting()
  }

  private fun flushWaiting() {
    val all = waiting.toList()
    waiting.clear()
    all.forEach { answer(it) }
  }

  @ReactMethod fun play(cue: String?, text: String?, flush: Boolean) {
    main.post {
      if (!cue.isNullOrEmpty()) { beep(cue); buzz(cue) }
      if (text.isNullOrBlank()) return@post
      val engine = tts
      if (!ready || engine == null) return@post
      // Let the beep sound first.
      speech.postDelayed({
        try {
          engine.speak(text, if (flush) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD, Bundle(), "check-${++utterance}")
        } catch (e: Exception) { Log.w(TAG, "speak: ${e.message}") }
      }, if (cue.isNullOrEmpty()) 0L else 250L)
    }
  }

  @ReactMethod fun stop() {
    main.post {
      speech.removeCallbacksAndMessages(null)
      try { tts?.stop() } catch (_: Exception) {}
      try { tones?.stopTone() } catch (_: Exception) {}
    }
  }

  private fun beep(cue: String) {
    val generator = tones ?: try { ToneGenerator(AudioManager.STREAM_MUSIC, 90).also { tones = it } } catch (e: Exception) {
      Log.w(TAG, "tones unavailable: ${e.message}"); null
    } ?: return
    val (tone, ms) = when (cue) {
      "start" -> ToneGenerator.TONE_PROP_BEEP to 200
      "next" -> ToneGenerator.TONE_PROP_BEEP2 to 300
      "warn" -> ToneGenerator.TONE_SUP_ERROR to 500
      "done" -> ToneGenerator.TONE_PROP_ACK to 400
      else -> return
    }
    try { generator.startTone(tone, ms) } catch (e: Exception) { Log.w(TAG, "tone: ${e.message}") }
  }

  private fun buzz(cue: String) {
    val pattern = when (cue) {
      "start" -> longArrayOf(0, 120)
      "next" -> longArrayOf(0, 120, 120, 120)
      "warn" -> longArrayOf(0, 500)
      "done" -> longArrayOf(0, 120, 100, 120, 100, 400)
      else -> return
    }
    try {
      val vibrator = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        (reactApplicationContext.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)?.defaultVibrator
      } else {
        @Suppress("DEPRECATION")
        reactApplicationContext.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
      } ?: return
      if (!vibrator.hasVibrator()) return
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) vibrator.vibrate(VibrationEffect.createWaveform(pattern, -1))
      else @Suppress("DEPRECATION") vibrator.vibrate(pattern, -1)
    } catch (e: Exception) { Log.w(TAG, "vibrate: ${e.message}") }
  }

  override fun invalidate() {
    speech.removeCallbacksAndMessages(null)
    main.removeCallbacksAndMessages(null)
    flushWaiting()
    try { tts?.stop(); tts?.shutdown() } catch (_: Exception) {}
    tts = null
    ready = false
    try { tones?.release() } catch (_: Exception) {}
    tones = null
    super.invalidate()
  }

  companion object {
    private const val TAG = "CheckVoice"
    private const val INIT_TIMEOUT_MS = 4000L
  }
}
