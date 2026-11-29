package org.phoneproctor.companion.media

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import org.phoneproctor.companion.MainActivity
import org.phoneproctor.companion.R

/**
 * Foreground service of type camera, running only while live video is being
 * published (started from the foreground, stopped when publishing stops or the
 * app leaves the foreground). It keeps camera access stable while the exam runs
 * and shows the student an ongoing, silent notice that live video is shared.
 */
class PhoneMediaService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  /** The ongoing "Live video is on" notice (creates its channel on first use). */
  private fun notification(): Notification {
    val manager = getSystemService(NotificationManager::class.java)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && manager.getNotificationChannel(CHANNEL) == null) {
      manager.createNotificationChannel(NotificationChannel(CHANNEL, "Live exam video", NotificationManager.IMPORTANCE_LOW).apply {
        description = "Shown while this phone shares live camera video with your exam"
        setSound(null, null)
        enableVibration(false)
        setShowBadge(false)
      })
    }
    val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java)
      .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE)
    return NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(R.mipmap.ic_launcher)
      .setContentTitle("Live video is on")
      .setContentText(TEXT)
      .setStyle(NotificationCompat.BigTextStyle().bigText(TEXT))
      .setOngoing(true)
      .setSilent(true)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setContentIntent(open)
      .build()
  }

  /** Fallback when building the full notice failed. */
  private fun minimalNotification(): Notification = NotificationCompat.Builder(this, CHANNEL)
    .setSmallIcon(R.mipmap.ic_launcher)
    .setContentTitle("Live video is on")
    .setSilent(true)
    .build()

  /**
   * Calls startForeground (#17). A service started with startForegroundService
   * must call it before it stops, or Android raises "Context.startForegroundService()
   * did not then call Service.startForeground()". Everything that can fail (the
   * channel, the PendingIntent, the notification) is inside the try, and a failure
   * there is retried with a minimal notification. Returns true when the service is
   * in the foreground; false when Android refused (for example the app is no longer
   * in the foreground: publishing then continues only while the activity is
   * visible, so no service is needed).
   */
  private fun enterForeground(): Boolean {
    try {
      ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(), CAMERA_TYPE)
      return true
    } catch (e: Exception) {
      Log.w(PhoneMediaEngine.TAG, "camera foreground service not started: ${e.message}")
    }
    try {
      ServiceCompat.startForeground(this, NOTIFICATION_ID, minimalNotification(), CAMERA_TYPE)
      return true
    } catch (e: Exception) {
      Log.w(PhoneMediaEngine.TAG, "camera foreground service refused: ${e.message}")
    }
    return false
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    // startForeground first, on every path: stopSelf comes only after it.
    val foreground = enterForeground()
    val stopNow = synchronized(lock) {
      pending = (pending - 1).coerceAtLeast(0)
      (stopRequested && pending == 0).also { if (it) stopRequested = false }
    }
    // A stop() that arrived before this start ran (leave() racing the start), or Android refused.
    if (!foreground || stopNow) {
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
      stopSelf()
    }
    return START_NOT_STICKY
  }

  companion object {
    private const val CHANNEL = "live_video"
    private const val NOTIFICATION_ID = 4107
    private val CAMERA_TYPE = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA else 0
    /** Keep in step with the app's "leaving the app" text (PairScreen LEAVING, HelpScreen, LeaveDetector). */
    const val TEXT = "Your exam can see this phone's camera. Leaving the app, or pulling down notifications for more than 15 seconds, stops sharing."

    // Starts sent with startForegroundService whose onStartCommand has not run yet,
    // and a stop() that arrived meanwhile (#17). Stopping such a service before it
    // calls startForeground crashes the app, so that stop is left to onStartCommand,
    // which enters the foreground first. start() and stop() run on several threads.
    private val lock = Any()
    private var pending = 0
    private var stopRequested = false

    fun start(context: Context) {
      synchronized(lock) { stopRequested = false; pending++ }
      try { ContextCompat.startForegroundService(context, Intent(context, PhoneMediaService::class.java)) }
      catch (e: Exception) {
        // A stop() that arrived while this start was pending was deferred to it; with the start
        // failed, honour it here so an earlier instance does not stay up (#149).
        synchronized(lock) {
          pending = (pending - 1).coerceAtLeast(0)
          if (stopRequested && pending == 0) {
            stopRequested = false
            context.stopService(Intent(context, PhoneMediaService::class.java))
          }
        }
        Log.w(PhoneMediaEngine.TAG, "foreground service start failed: ${e.message}")
      }
    }

    // stopService runs under the lock (#18): checked and called outside one critical
    // section, a start() in between could be stopped before its startForeground.
    // stopService only asks the system to stop the service (onDestroy runs later on
    // the main thread), so holding the lock across it cannot deadlock onStartCommand.
    fun stop(context: Context) {
      synchronized(lock) {
        if (pending > 0) stopRequested = true
        else context.stopService(Intent(context, PhoneMediaService::class.java))
      }
    }
  }
}
