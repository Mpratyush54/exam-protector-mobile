package org.phoneproctor.companion.media

import livekit.org.webrtc.VideoFrame

/**
 * Luma (Y plane) mean and variance of one camera frame, sampled on a grid of
 * every [STEP]th pixel in both directions. A camera turned off by the privacy
 * toggle (or a covered lens) keeps sending frames, but they are near-black and
 * flat: [blank]. Keep the thresholds in step with tests/issue-13.test.cjs.
 */
internal class FrameLuma(val mean: Double, val variance: Double) {
  val blank: Boolean get() = isBlank(mean, variance)

  companion object {
    const val STEP = 8
    /** Near-black: video black is Y = 16, a disabled camera usually sends 0 or 16. */
    const val BLANK_MAX_MEAN = 24.0
    /** Flat: a standard deviation of at most 3 levels (a dark room still has sensor noise and edges). */
    const val BLANK_MAX_VARIANCE = 9.0

    fun isBlank(mean: Double, variance: Double) = mean <= BLANK_MAX_MEAN && variance <= BLANK_MAX_VARIANCE

    fun of(frame: VideoFrame.I420Buffer): FrameLuma {
      val y = frame.dataY
      val stride = frame.strideY
      var n = 0L
      var sum = 0.0
      var squares = 0.0
      var row = 0
      while (row < frame.height) {
        var col = 0
        val base = row * stride
        while (col < frame.width) {
          val v = (y.get(base + col).toInt() and 0xFF).toDouble()
          sum += v
          squares += v * v
          n++
          col += STEP
        }
        row += STEP
      }
      if (n == 0L) return FrameLuma(0.0, 0.0)
      val mean = sum / n
      return FrameLuma(mean, (squares / n - mean * mean).coerceAtLeast(0.0))
    }
  }
}
