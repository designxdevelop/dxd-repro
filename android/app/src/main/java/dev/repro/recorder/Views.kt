package dev.repro.recorder

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.*
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.*
import androidx.core.graphics.PathParser
import kotlin.math.*

internal const val PAGE = 0xff111113.toInt()
internal const val INK = 0xfff6f4f2.toInt()
internal const val MUTED = 0xffb2b0b5.toInt()
internal const val EDGE = 0xff38383b.toInt()
internal const val PANEL = 0xff1e1e20.toInt()
internal const val CORAL = 0xffff7056.toInt()
internal const val FILL = 0xff232325.toInt()
internal const val MATCH = ViewGroup.LayoutParams.MATCH_PARENT
internal const val WRAP = ViewGroup.LayoutParams.WRAP_CONTENT

internal fun Context.dp(n: Int) = if (n < 0) n else (n * resources.displayMetrics.density).roundToInt()
internal fun Context.surface(color: Int = FILL, radius: Int = 10, edge: Int? = EDGE) = GradientDrawable().apply {
    setColor(color)
    cornerRadius = dp(radius).toFloat()
    if (edge != null) setStroke(dp(1), edge)
}
internal fun View.pad(x: Int, y: Int) {
    val dx = context.dp(x)
    val dy = context.dp(y)
    setPadding(dx, dy, dx, dy)
}
internal fun Context.column() = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
internal fun Context.row() = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
internal fun LinearLayout.put(
    child: View, width: Int = MATCH, height: Int = WRAP, weight: Float = 0f,
    top: Int = 0, left: Int = 0, right: Int = 0, bottom: Int = 0,
) {
    addView(child, LinearLayout.LayoutParams(context.dp(width), context.dp(height), weight).apply {
        setMargins(context.dp(left), context.dp(top), context.dp(right), context.dp(bottom))
    })
}

internal fun Context.label(value: String, size: Float = 14f, color: Int = INK, bold: Boolean = false) =
    TextView(this).apply {
        text = value
        textSize = size
        setTextColor(color)
        includeFontPadding = false
        if (bold) typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        if (size >= 18f) letterSpacing = -0.035f
    }

internal fun TextView.single() = apply {
    maxLines = 1
    ellipsize = TextUtils.TruncateAt.END
}

internal enum class Symbol(val path: String) {
    LINK("M8 8H6a4 4 0 0 0 0 8h3 M16 8h2a4 4 0 0 1 0 8h-3 M8 12h8"),
    HELP("M22 12a10 10 0 1 1-20 0a10 10 0 1 1 20 0 M9 9a3 3 0 1 1 4.6 2.5Q12 12.5 12 14 M12 17h.1"),
    DOWN("M6 9l6 6 6-6"),
    NEXT("M9 6l6 6-6 6"),
    BACK("M20 12H4M11 5l-7 7 7 7"),
    SCREEN("M7 2h10q2 0 2 2v16q0 2-2 2H7q-2 0-2-2V4q0-2 2-2M11 18h2"),
    MIC("M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0z M5 10v1a7 7 0 0 0 14 0v-1 M12 18v4"),
    NO_MIC("M9 5a3 3 0 0 1 6 0v5M9 10v1a3 3 0 0 0 4 2.8M5 10v1a7 7 0 0 0 11.9 5M19 12v-2M12 18v4M3 3l18 18"),
    SAVE("M3 3h14l4 4v14H3zM8 3v6h8V3M8 21v-7h8v7"),
    SEND("M2 10L22 2 14 22 11 13 2 10ZM11 13L22 2"),
    RECORD("M22 12a10 10 0 1 1-20 0a10 10 0 1 1 20 0 M17 12a5 5 0 1 1-10 0a5 5 0 1 1 10 0"),
    STOP("M5 5H19V19H5Z"),
    PLAY("M7 4L20 12 7 20Z"),
    VIDEO("M4 5h11q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2M17 10l5-3v10l-5-3"),
    MARK("M5 3h14v18l-7-5-7 5Z"),
    SHARE("M12 15V2M7 7l5-5 5 5M5 10H3v11h18V10h-2"),
    DOWNLOAD("M12 2v13M6 9l6 6 6-6M3 16v5h18v-5"),
    TRASH("M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7"),
    CHECK("M4 13l5 5L20 6"),
}

private class Glyph(symbol: Symbol, tint: Int) : Drawable() {
    private val path = PathParser.createPathFromPathData(symbol.path)
    private val brush = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = tint
        style = if (symbol == Symbol.STOP || symbol == Symbol.PLAY) Paint.Style.FILL else Paint.Style.STROKE
        strokeWidth = 1.75f
        strokeJoin = Paint.Join.ROUND
        strokeCap = Paint.Cap.ROUND
    }
    override fun draw(canvas: Canvas) {
        canvas.save()
        canvas.scale(bounds.width() / 24f, bounds.height() / 24f)
        canvas.drawPath(path, brush)
        canvas.restore()
    }
    override fun setAlpha(value: Int) { brush.alpha = value }
    override fun setColorFilter(filter: ColorFilter?) { brush.colorFilter = filter }
    @Deprecated("Kept for Android's Drawable contract") override fun getOpacity() = PixelFormat.TRANSLUCENT
}

internal fun Context.icon(symbol: Symbol, color: Int = INK) = ImageView(this).apply {
    setImageDrawable(Glyph(symbol, color))
    importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
}

internal fun View.press(description: String, shape: Drawable, perform: (() -> Unit)?) {
    contentDescription = description
    importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
    if (perform != null) {
        background = RippleDrawable(ColorStateList.valueOf(0x30ffffff), shape, null)
        isFocusable = true
        setOnClickListener { perform() }
    } else {
        background = shape
        isEnabled = false
        alpha = 0.6f
    }
}

internal fun Context.control(
    title: String, symbol: Symbol, primary: Boolean = false, selector: Boolean = false,
    plain: Boolean = false, iconOnly: Boolean = false, perform: (() -> Unit)?,
) = row().apply {
    val color = if (primary) 0xff1e0c08.toInt() else INK
    val shape = when {
        primary -> surface(CORAL, 11, 0xffff927c.toInt())
        plain -> surface(Color.TRANSPARENT, 10, null)
        else -> surface()
    }
    press(title, shape, perform)
    gravity = Gravity.CENTER
    minimumHeight = dp(44)
    pad(if (iconOnly) 0 else 11, 9)
    val size = if (iconOnly || primary) 19 else 17
    put(icon(symbol, if (primary) color else 0xffd5d3d6.toInt()), size, size)
    if (!iconOnly) {
        val text = label(title, if (primary) 15f else 13.5f, color, primary).single()
        text.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        if (selector) put(text, 0, WRAP, 1f, left = 7) else put(text, WRAP, left = 7)
        if (selector) put(icon(Symbol.DOWN, MUTED), 15, 15, left = 3)
    }
}

internal val Connection.description get() = "$displayName · ${target.action} · ${endpoint.origin}"

internal fun Context.workspaceRow(entry: Connection, checked: Boolean? = null, choose: () -> Unit) = row().apply {
    val picker = checked == null
    press(if (picker) "Send to ${entry.description}" else entry.description,
        if (picker) surface() else surface(Color.TRANSPARENT, 8, null), choose)
    pad(12, 12)
    isSelected = checked == true
    put(column().apply {
        put(label(entry.displayName, 15f, bold = true))
        put(label(entry.target.action, 13f, MUTED), top = 4)
        put(label(entry.endpoint.origin, 12f, MUTED), top = 3)
    }, 0, WRAP, 1f)
    if (picker) put(icon(Symbol.DOWN, MUTED), 18, 18, left = 8)
    else if (isSelected) put(icon(Symbol.CHECK, CORAL), 21, 21, left = 8)
}

/** A display-density version of the web recorder's idle trace, never a microphone measurement. */
internal class Signal(context: Context) : View(context) {
    private val brush = Paint(Paint.ANTI_ALIAS_FLAG)
    private val trace = Picture()

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        if (w <= 0 || h <= 0) return
        val canvas = trace.beginRecording(w, h)
        drawTrace(canvas)
        trace.endRecording()
    }

    override fun onDraw(canvas: Canvas) = canvas.drawPicture(trace)

    private fun drawTrace(canvas: Canvas) {
        val density = resources.displayMetrics.density
        canvas.save()
        canvas.scale(density, density)
        val w = width / density
        val h = height / density
        val extent = (w - min(200f, w * .42f)) / 2
        val tau = 2.0 * PI
        val size = min(extent * .31, h * .39)
        val noise = java.util.Random(37L)
        fun wave(t: Double, u: Double, side: Int): Float {
            val envelope = sin(PI * (.085 + t * .915)).coerceAtLeast(0.0).pow(1.35)
            val x = t * 1.36 + u * .37 + side * .12
            val strand = sin(x * tau + sin(6 * t + u) * .83) * (.62 + cos(u * 4.2) * .2)
            val edge = sin(tau * (2.32 * t - u * .52 + .08 * side)) * .32
            val ripple = cos((3.48 * t + u * .23) * tau) * .09
            return (envelope * size * (strand + edge + ripple + (.48 - u) * .75)).toFloat()
        }
        for (side in 0..1) {
            canvas.save()
            canvas.translate(side * w, .49f * h)
            if (side == 1) canvas.scale(-1f, -1f)
            brush.style = Paint.Style.FILL
            brush.shader = RadialGradient(extent * .4f, 0f, extent * .72f, 0x2ddd4625, 0x00c22a0e, Shader.TileMode.CLAMP)
            canvas.drawRect(0f, -h, extent, h, brush)
            brush.shader = LinearGradient(0f, 0f, extent, 0f, intArrayOf(
                0xff7b3022.toInt(), 0xffec5134.toInt(), 0xffff8d5e.toInt(), 0xffeb4a32.toInt(), 0xff431a12.toInt()
            ), null, Shader.TileMode.CLAMP)
            brush.blendMode = BlendMode.PLUS
            for (row in 0..61) {
                val u = row / 61.0
                brush.style = Paint.Style.STROKE
                brush.strokeWidth = if (row % 7 == 0) .75f else .45f
                brush.alpha = (40 + sin(u * 12 + 2.1) * 17).toInt()
                val path = Path()
                for (i in 0..80) {
                    val x = extent * i / 80f
                    val y = wave(i / 80.0, u, side)
                    if (i == 0) path.moveTo(x, y) else path.lineTo(x, y)
                }
                canvas.drawPath(path, brush)
                brush.style = Paint.Style.FILL
                var x = noise.nextDouble() * 4
                while (x < extent) {
                    val t = x / extent
                    val intensity = noise.nextDouble()
                    val jitter = (noise.nextDouble() - .5) * if (intensity > .75) 1.5 else 13.0
                    val y = wave(t, u, side) + jitter.toFloat()
                    brush.alpha = ((.11 + intensity * .74) * (1 - max(0.0, t - .68) / .32) * 255).toInt()
                    val dot = .45f + noise.nextFloat() * .95f
                    canvas.drawRect(x.toFloat(), y, x.toFloat() + dot, y + dot, brush)
                    x += 2.3 + noise.nextDouble() * 3
                }
            }
            brush.shader = null
            brush.blendMode = null
            brush.alpha = 255
            canvas.restore()
        }
        brush.strokeWidth = 1f
        for (i in -(w / 13).toInt()..(w / 13).toInt()) {
            val x = w / 2 + i * 6
            val tick = when {
                i == 0 -> 14
                i % 10 == 0 -> 10
                i % 5 == 0 -> 6
                else -> 3
            }
            brush.color = if (i == 0) CORAL else Color.argb((82 - 64 * abs(i) * 12 / w).toInt(), 229, 210, 201)
            canvas.drawLine(x, h - 18, x, h - 18 - tick, brush)
        }
        brush.color = 0x664e4f54
        for (x in listOf(20f, w - 20)) for (y in listOf(21f, h - 21)) {
            canvas.drawLine(x, y, x + if (x > w / 2) -11 else 11, y, brush)
            canvas.drawLine(x, y, x, y + if (y > h / 2) -11 else 11, brush)
        }
        canvas.restore()
    }
}
