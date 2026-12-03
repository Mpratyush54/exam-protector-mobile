package org.phoneproctor.companion

import android.content.res.Configuration
import android.os.Bundle
import android.view.WindowManager

import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import com.facebook.react.defaults.DefaultReactActivityDelegate

class MainActivity : ReactActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    // Block screenshots and the recents thumbnail in release and preview builds.
    // Only a preview built for UI review with -P reviewScreenshots allows them.
    if (!BuildConfig.DEBUG && !BuildConfig.REVIEW_SCREENSHOTS) window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
    WindowState.update(isInMultiWindowMode)
  }

  override fun onResume() {
    super.onResume()
    WindowState.update(isInMultiWindowMode)
  }

  /** Split screen or a pop-up window: sharing ends (PhoneMedia stops, the app unpairs). */
  override fun onMultiWindowModeChanged(isInMultiWindowMode: Boolean, newConfig: Configuration) {
    super.onMultiWindowModeChanged(isInMultiWindowMode, newConfig)
    WindowState.update(isInMultiWindowMode)
  }

  /**
   * Returns the name of the main component registered from JavaScript. This is used to schedule
   * rendering of the component.
   */
  override fun getMainComponentName(): String = "mobile-app"

  /**
   * Returns the instance of the [ReactActivityDelegate]. We use [DefaultReactActivityDelegate]
   * which allows you to enable New Architecture with a single boolean flags [fabricEnabled]
   */
  override fun createReactActivityDelegate(): ReactActivityDelegate =
      DefaultReactActivityDelegate(this, mainComponentName, fabricEnabled)
}
