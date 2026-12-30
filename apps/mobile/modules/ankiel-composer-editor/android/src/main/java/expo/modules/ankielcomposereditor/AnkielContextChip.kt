package expo.modules.ankielcomposereditor

import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffColorFilter
import android.graphics.RectF
import android.graphics.Typeface
import android.text.TextPaint
import android.text.TextUtils
import com.facebook.react.common.assets.ReactFontManager
import kotlin.math.ceil
import kotlin.math.min

class AnkielContextChip(
  content: Content,
  fontSize: Float,
  private val color: Int,
  maximumWidth: Float,
  density: Float,
  private val pixelFrames: List<String> = emptyList(),
  private val pixelStart: Long? = null,
  private val invalidate: (Long) -> Unit = {}
) {
  /** What the chip says: its name, the size beside it, and the glyph that leads it. */
  data class Content(
    val label: String,
    val detail: String = "",
    val iconUri: String = "",
    val tintsIcon: Boolean = false
  )

  private val paint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
    textSize = fontSize
    typeface = chipTypeface()
    color = this@AnkielContextChip.color
  }
  private val em = fontSize

  private val detailPaint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
    textSize = fontSize * 0.84f
    typeface = chipTypeface()
    color = this@AnkielContextChip.color
  }
  private val detailText = if (content.detail.isEmpty()) "" else " ${content.detail}"
  private val detailWidth = if (detailText.isEmpty()) 0f else detailPaint.measureText(detailText)

  val iconUri = content.iconUri
  private val iconPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG).apply {
    if (content.tintsIcon) {
      colorFilter =
        PorterDuffColorFilter(this@AnkielContextChip.color, PorterDuff.Mode.SRC_IN)
    }
  }
  private val padding = density * 5
  private val iconSlot = if (iconUri.isEmpty() && pixelFrames.isEmpty()) 0f else em * 1.25f
  val width = ceil(
    min(
      maximumWidth.coerceAtLeast(em * 3),
      paint.measureText(content.label) + detailWidth + iconSlot + padding * 2
    )
  )
  val height = ceil(paint.fontMetrics.descent - paint.fontMetrics.ascent)
  private val text = TextUtils.ellipsize(
    content.label,
    paint,
    (width - iconSlot - padding * 2 - detailWidth).coerceAtLeast(0f),
    TextUtils.TruncateAt.MIDDLE
  ).toString()

  fun draw(canvas: Canvas, x: Float, y: Float) {
    canvas.save()
    canvas.translate(x, y)
    if (pixelFrames.isNotEmpty() && pixelStart != null) {
      val elapsed = android.os.SystemClock.uptimeMillis() - pixelStart
      val last = pixelFrames.lastIndex
      val animated = android.os.Build.VERSION.SDK_INT < 26 || android.animation.ValueAnimator.areAnimatorsEnabled()
      val tick = if (animated) minOf(elapsed / 80, last.toLong()).toInt() else last
      val unit = em / 16
      iconPaint.colorFilter = null
      iconPaint.color = color
      pixelFrames[tick].forEachIndexed { i, level ->
        iconPaint.alpha = when (level) {
          '3' -> 255
          '2' -> 179
          '1' -> 102
          else -> 38
        }
        val left = padding + (i % 5 * 3 + 1) * unit
        val top = (height - em) / 2 + (i / 5 * 3 + 1) * unit
        canvas.drawRect(left, top, left + 2 * unit, top + 2 * unit, iconPaint)
      }
      if (tick < last) invalidate(80 - elapsed % 80)
    } else AnkielChipIcons.cached(iconUri)?.let {
      val top = (height - em) / 2
      canvas.drawBitmap(it, null, RectF(padding, top, padding + em, top + em), iconPaint)
    }
    val baseline = -paint.fontMetrics.ascent
    canvas.drawText(text, padding + iconSlot, baseline, paint)
    if (detailText.isNotEmpty()) {
      canvas.drawText(
        detailText,
        padding + iconSlot + paint.measureText(text),
        baseline,
        detailPaint
      )
    }
    canvas.restore()
  }

  companion object {
    private const val CHIP_FONT_FAMILY = "Geist-Medium"

    // Matches the iOS chips; builds without the bundled font keep the platform medium.
    private fun chipTypeface(): Typeface {
      val fonts = ReactFontManager.getInstance()
      return if (CHIP_FONT_FAMILY in fonts.customFontFamilies) {
        fonts.getTypeface(CHIP_FONT_FAMILY, Typeface.NORMAL, null)
      } else {
        Typeface.create("sans-serif-medium", Typeface.NORMAL)
      }
    }

    fun color(
      value: String,
      fallback: Int
    ): Int = runCatching {
      // React Native hex colors put alpha last; Android's parser puts it first.
      val androidColor = if (value.length == 9 && value.startsWith("#")) {
        "#${value.takeLast(2)}${value.substring(1, 7)}"
      } else {
        value
      }
      Color.parseColor(androidColor)
    }.getOrDefault(fallback)
  }
}
