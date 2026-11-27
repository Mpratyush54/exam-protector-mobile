package org.phoneproctor.companion

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.io.File
import java.io.FileOutputStream

/** Re-encoding strips EXIF metadata and bounds upload dimensions and memory use. */
class EvidenceImageModule(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  override fun getName() = "EvidenceImage"
  @ReactMethod fun prepareImage(input: String, promise: Promise) {
    Thread {
      var bitmap: Bitmap? = null
      var resized: Bitmap? = null
      var output: File? = null
      try {
        val source = File(input).canonicalFile
        val allowed = context.cacheDir.canonicalFile
        require(source.isFile && generateSequence(source.parentFile) { it.parentFile }.any { it == allowed }) { "Image must be an app camera cache file" }
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(source.path, bounds)
        require(bounds.outWidth > 0 && bounds.outHeight > 0) { "Camera image could not be decoded" }
        var sample = 1
        while (bounds.outWidth / sample > 1280 || bounds.outHeight / sample > 1280) sample *= 2
        bitmap = BitmapFactory.decodeFile(source.path, BitmapFactory.Options().apply { inSampleSize = sample }) ?: error("Image decoding failed")
        val ratio = minOf(1.0, 640.0 / maxOf(bitmap!!.width, bitmap!!.height))
        resized = Bitmap.createScaledBitmap(bitmap!!, maxOf(1, (bitmap!!.width * ratio).toInt()), maxOf(1, (bitmap!!.height * ratio).toInt()), true)
        output = File.createTempFile("proctor-upload-", ".jpg", context.cacheDir)
        FileOutputStream(output).use { require(resized!!.compress(Bitmap.CompressFormat.JPEG, 60, it)) }
        require(output!!.length() <= 300000) { "Prepared camera image exceeded the upload limit" }
        val result = Arguments.createMap().apply { putString("path", output!!.path) }
        promise.resolve(result)
      } catch (error: Exception) {
        output?.delete()
        promise.reject("IMAGE_PREPARATION_FAILED", error.message, error)
      } finally {
        if (resized !== bitmap) resized?.recycle()
        bitmap?.recycle()
      }
    }.start()
  }
}
