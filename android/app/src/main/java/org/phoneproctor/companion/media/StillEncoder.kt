package org.phoneproctor.companion.media

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageFormat
import android.graphics.Matrix
import android.graphics.Rect
import android.graphics.YuvImage
import livekit.org.webrtc.VideoFrame
import java.io.ByteArrayOutputStream

/**
 * Turns one published camera frame into an upload-ready JPEG for a pre-exam
 * check: upright (frame rotation applied), long side at most [MAX_SIDE], no
 * EXIF (Bitmap.compress writes none) and at most [MAX_BYTES]. No camera use
 * case and no shutter: the still is the frame invigilators already see live.
 */
internal object StillEncoder {
  const val MAX_BYTES = 300_000
  const val MAX_SIDE = 1280

  class Still(val jpeg: ByteArray, val width: Int, val height: Int)

  /** Copies an I420 buffer to NV21 (Y plane, then interleaved V/U). */
  fun nv21(buffer: VideoFrame.I420Buffer): ByteArray {
    val w = buffer.width
    val h = buffer.height
    val out = ByteArray(w * h * 3 / 2)
    val y = buffer.dataY; val u = buffer.dataU; val v = buffer.dataV
    var o = 0
    for (row in 0 until h) {
      y.position(row * buffer.strideY)
      y.get(out, o, w)
      o += w
    }
    val cw = (w + 1) / 2
    val ch = (h + 1) / 2
    for (row in 0 until ch) {
      for (col in 0 until cw) {
        if (o + 1 >= out.size) break
        out[o++] = v.get(row * buffer.strideV + col)
        out[o++] = u.get(row * buffer.strideU + col)
      }
    }
    return out
  }

  fun encode(nv21: ByteArray, width: Int, height: Int, rotation: Int): Still {
    val raw = ByteArrayOutputStream()
    require(YuvImage(nv21, ImageFormat.NV21, width, height, null).compressToJpeg(Rect(0, 0, width, height), 92, raw)) { "Frame could not be encoded" }
    val decoded = BitmapFactory.decodeByteArray(raw.toByteArray(), 0, raw.size()) ?: error("Frame could not be decoded")
    val scale = minOf(1f, MAX_SIDE.toFloat() / maxOf(decoded.width, decoded.height))
    val matrix = Matrix().apply { postScale(scale, scale); postRotate(rotation.toFloat()) }
    val upright = Bitmap.createBitmap(decoded, 0, 0, decoded.width, decoded.height, matrix, true)
    if (upright !== decoded) decoded.recycle()
    try {
      var quality = 82
      while (true) {
        val out = ByteArrayOutputStream()
        require(upright.compress(Bitmap.CompressFormat.JPEG, quality, out)) { "Still could not be compressed" }
        if (out.size() <= MAX_BYTES) return Still(out.toByteArray(), upright.width, upright.height)
        require(quality > 30) { "Still exceeded the upload limit" }
        quality -= 12
      }
    } finally { upright.recycle() }
  }
}
