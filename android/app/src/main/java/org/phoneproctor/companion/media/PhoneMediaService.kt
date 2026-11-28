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

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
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
    val notification: Notification = NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(R.mipmap.ic_launcher)
      .setContentTitle("Live video is on")
      .setContentText(TEXT)
      .setStyle(NotificationCompat.BigTextStyle().bigText(TEXT))
      .setOngoing(true)
      .setSilent(true)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setContentIntent(open)
      .build()
    try {
      ServiceCompat.startForeground(this, NOTIFICATION_ID, notification,
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA else 0)
    } catch (e: Exception) {
      // Not allowed (for example the app is no longer in the foreground): publishing
      // continues only while the activity is visible, so no service is needed.
      Log.w(PhoneMediaEngine.TAG, "camera foreground service not started: ${e.message}")
      stopSelf()
    }
    return START_NOT_STICKY
  }

  companion object {
    private const val CHANNEL = "live_video"
    private const val NOTIFICATION_ID = 4107
    /** Keep in step with the app's "leaving the app" text (PairScreen LEAVING, HelpScreen, LeaveDetector). */
    const val TEXT = "Your exam can see this phone's camera. Leaving the app, or pulling down notifications for more than 15 seconds, stops sharing."

    fun start(context: Context) {
      try { ContextCompat.startForegroundService(context, Intent(context, PhoneMediaService::class.java)) }
      catch (e: Exception) { Log.w(PhoneMediaEngine.TAG, "foreground service start failed: ${e.message}") }
    }

    fun stop(context: Context) {
      context.stopService(Intent(context, PhoneMediaService::class.java))
    }
  }
}
