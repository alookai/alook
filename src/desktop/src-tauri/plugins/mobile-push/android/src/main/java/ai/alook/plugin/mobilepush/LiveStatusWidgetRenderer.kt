package ai.alook.plugin.mobilepush

import android.graphics.Bitmap
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.Typeface
import androidx.core.graphics.createBitmap
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.roundToInt

internal val WIDGET_DOT_GLYPHS: Map<Char, List<String>> = mapOf(
    '0' to listOf("01110", "10001", "10001", "10001", "10001", "10001", "01110"),
    '1' to listOf("010", "110", "010", "010", "010", "010", "111"),
    '2' to listOf("01110", "10001", "00001", "00110", "01000", "10000", "11111"),
    '3' to listOf("01110", "10001", "00001", "00110", "00001", "10001", "01110"),
    '4' to listOf("00010", "00110", "01010", "10010", "11111", "00010", "00010"),
    '5' to listOf("11111", "10000", "11110", "00001", "00001", "10001", "01110"),
    '6' to listOf("01110", "10000", "11110", "10001", "10001", "10001", "01110"),
    '7' to listOf("11111", "00001", "00010", "00100", "01000", "01000", "01000"),
    '8' to listOf("01110", "10001", "10001", "01110", "10001", "10001", "01110"),
    '9' to listOf("01110", "10001", "10001", "01111", "00001", "00010", "01100"),
    '+' to listOf("000", "000", "010", "111", "010", "000", "000"),
)

private val WIDGET_AVATAR_PALETTE = intArrayOf(
    0xFF45ADA8.toInt(),
    0xFF8A5A9E.toInt(),
    0xFF6A8CAF.toInt(),
    0xFFE55C75.toInt(),
)

internal data class WidgetAvatarSlotLayout(
    val showLiveCluster: Boolean,
    val visibleBots: List<MobileLiveStatusBot>,
    val overflowCount: Int,
)

internal fun formatWidgetCompactCount(count: Int): String {
    val clamped = count.coerceAtLeast(0)
    return if (clamped > 99) "99+" else clamped.toString()
}

internal fun resolveWidgetAvatarSlots(
    liveCount: Int,
    liveBots: List<MobileLiveStatusBot>,
): WidgetAvatarSlotLayout {
    if (liveCount <= 0) {
        return WidgetAvatarSlotLayout(false, emptyList(), 0)
    }
    if (liveCount <= 4) {
        return WidgetAvatarSlotLayout(true, liveBots.take(4), 0)
    }
    val shown = liveBots.take(3)
    return WidgetAvatarSlotLayout(true, shown, max(1, liveCount - shown.size))
}

internal fun sanitizeWidgetTitle(title: String): String =
    clampLiveStatusCopy(title, 24)

internal fun sanitizeWidgetSubtitle(subtitle: String): String {
    val cleaned = clampLiveStatusCopy(subtitle, 36)
    if (cleaned.isEmpty() || cleaned.equals("Waiting on you", ignoreCase = true)) return ""
    return cleaned
}

internal fun formatWidgetTasksPill(snapshot: MobileLiveStatusSnapshot, compact: Boolean): String {
    if (snapshot.needsYouCount > 0) {
        return if (compact || snapshot.tasksCount <= snapshot.needsYouCount) {
            "${snapshot.needsYouCount} needs you"
        } else {
            "${snapshot.needsYouCount} needs you · ${snapshot.tasksCount}"
        }
    }
    return if (snapshot.tasksCount > 0) "Tasks ${snapshot.tasksCount}" else "0 tasks"
}

internal fun formatWidgetRelativeTime(updatedAtMs: Long, nowMs: Long): String {
    val elapsedSec = max(0L, (nowMs - updatedAtMs) / 1000L)
    return when {
        elapsedSec < 60L -> "now"
        elapsedSec < 3600L -> "${elapsedSec / 60L}m"
        elapsedSec < 86_400L -> "${elapsedSec / 3600L}h"
        else -> "${elapsedSec / 86_400L}d"
    }
}

internal fun widgetAvatarColorForId(id: String): Int {
    var hash = 0
    for (ch in id) {
        hash = (hash * 31) + ch.code
    }
    return WIDGET_AVATAR_PALETTE[abs(hash) % WIDGET_AVATAR_PALETTE.size]
}

internal object LiveStatusWidgetRenderer {
    fun renderLedNumeralBitmap(
        count: Int,
        isAttention: Boolean,
        isIdle: Boolean,
        isDark: Boolean,
        density: Float,
        dotDp: Float = 3.2f,
    ): Bitmap {
        val text = formatWidgetCompactCount(count)
        val glyphs = text.mapNotNull { WIDGET_DOT_GLYPHS[it] }.ifEmpty { listOf(WIDGET_DOT_GLYPHS['0']!!) }
        val d = density.coerceIn(1f, 4f)
        val dotPx = dotDp * d
        val gapPx = max(1f, dotDp * 0.48f * d)
        val stepPx = dotPx + gapPx
        val charGapPx = dotPx * 1.1f
        val padX = 9f * d
        val padY = 6.5f * d
        val radiusPx = 10f * d

        val totalCols = glyphs.sumOf { it.first().length }
        val contentW = totalCols * stepPx - gapPx + max(0, glyphs.size - 1) * charGapPx
        val contentH = 7f * stepPx - gapPx
        val width = ceil(contentW + padX * 2f).toInt().coerceIn(24, 320)
        val height = ceil(contentH + padY * 2f).toInt().coerceIn(24, 240)

        val bitmap = createBitmap(width, height)
        val canvas = Canvas(bitmap)
        val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.FILL
            color = when {
                isIdle -> if (isDark) 0x0DFFFFFF else 0x0D1A1714
                isAttention -> if (isDark) 0x1FFBBF24 else 0x1AD97706
                else -> if (isDark) 0x1C22C55E else 0x1415803D
            }
        }
        val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeWidth = max(1f, 1f * d)
            color = when {
                isIdle -> if (isDark) 0x17FFFFFF else 0x171A1714
                isAttention -> if (isDark) 0x4DFBBF24 else 0x40D97706
                else -> if (isDark) 0x4222C55E else 0x3615803D
            }
        }
        val inset = borderPaint.strokeWidth / 2f
        val bounds = RectF(inset, inset, width - inset, height - inset)
        canvas.drawRoundRect(bounds, radiusPx, radiusPx, bgPaint)
        canvas.drawRoundRect(bounds, radiusPx, radiusPx, borderPaint)

        val litColor = when {
            isIdle -> if (isDark) 0x47FFFFFF else 0x421A1714
            isAttention -> if (isDark) 0xFFFBBF24.toInt() else 0xFFD97706.toInt()
            else -> if (isDark) 0xFF22C55E.toInt() else 0xFF15803D.toInt()
        }
        val unlitColor = if (isDark) 0x1CFFFFFF else 0x17000000
        val dotPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
        val r = dotPx / 2f

        var ox = padX
        for (glyph in glyphs) {
            for ((rowIdx, row) in glyph.withIndex()) {
                for ((colIdx, ch) in row.withIndex()) {
                    dotPaint.color = if (ch == '1') litColor else unlitColor
                    canvas.drawCircle(ox + colIdx * stepPx + r, padY + rowIdx * stepPx + r, r, dotPaint)
                }
            }
            ox += glyph.first().length * stepPx - gapPx + charGapPx
        }
        return bitmap
    }

    fun renderAvatarStackBitmap(
        layout: WidgetAvatarSlotLayout,
        isDark: Boolean,
        density: Float,
        avatarDp: Float = 19f,
        avatarLoader: (MobileLiveStatusBot) -> Bitmap? = { null },
    ): Bitmap? {
        val totalSlots = layout.visibleBots.size + if (layout.overflowCount > 0) 1 else 0
        if (!layout.showLiveCluster || totalSlots <= 0) return null

        val d = density.coerceIn(1f, 4f)
        val sizePx = avatarDp * d
        val overlapPx = 5f * d
        val strokePx = max(1.5f, 1.5f * d)
        val haloPx = max(1.5f, 1.5f * d)
        val pad = strokePx + haloPx
        val width = ceil(sizePx + (totalSlots - 1) * (sizePx - overlapPx) + pad * 2f).toInt()
            .coerceIn(24, 360)
        val height = ceil(sizePx + pad * 2f).toInt().coerceIn(24, 120)

        val bitmap = createBitmap(width, height)
        val canvas = Canvas(bitmap)
        val haloColor = if (isDark) 0xFF14161A.toInt() else 0xFFFAF6EE.toInt()
        val ringColor = if (isDark) 0xFF22C55E.toInt() else 0xFF16A34A.toInt()
        val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
        val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
        val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            textAlign = Paint.Align.CENTER
            typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
        }
        val radius = sizePx / 2f
        val cy = height / 2f

        fun drawChip(
            index: Int,
            fill: Int,
            label: String,
            textColor: Int,
            textScale: Float,
            photo: Bitmap? = null,
        ) {
            val cx = pad + radius + index * (sizePx - overlapPx)
            strokePaint.color = haloColor
            strokePaint.strokeWidth = strokePx + haloPx * 2f
            canvas.drawCircle(cx, cy, radius, strokePaint)

            if (photo != null) {
                val scale = max(sizePx / photo.width.toFloat(), sizePx / photo.height.toFloat())
                val shader = BitmapShader(photo, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP)
                shader.setLocalMatrix(
                    Matrix().apply {
                        setScale(scale, scale)
                        postTranslate(cx - (photo.width * scale) / 2f, cy - (photo.height * scale) / 2f)
                    },
                )
                val imgPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG).apply {
                    this.shader = shader
                }
                canvas.drawCircle(cx, cy, radius, imgPaint)
            } else {
                fillPaint.color = fill
                canvas.drawCircle(cx, cy, radius, fillPaint)
            }

            strokePaint.color = ringColor
            strokePaint.strokeWidth = strokePx
            canvas.drawCircle(cx, cy, radius - strokePx / 2f, strokePaint)

            if (photo == null) {
                textPaint.color = textColor
                textPaint.textSize = sizePx * textScale
                val baseline = cy - (textPaint.descent() + textPaint.ascent()) / 2f
                canvas.drawText(label, cx, baseline.roundToInt().toFloat(), textPaint)
            }
        }

        layout.visibleBots.forEachIndexed { idx, bot ->
            val cached = runCatching { avatarLoader(bot) }.getOrNull()
                ?.takeIf { !it.isRecycled && it.width > 0 && it.height > 0 }
            val initial = bot.name.trim().firstOrNull()?.uppercaseChar()?.toString() ?: "A"
            try {
                drawChip(idx, widgetAvatarColorForId(bot.id), initial, 0xFFFFFFFF.toInt(), 0.48f, cached)
            } finally {
                cached?.recycle()
            }
        }
        if (layout.overflowCount > 0) {
            val overflowFill = if (isDark) 0xFF2B2E36.toInt() else 0xFFE6E1D7.toInt()
            val overflowFg = if (isDark) 0xFFFFFFFF.toInt() else 0xFF1C1917.toInt()
            drawChip(layout.visibleBots.size, overflowFill, "+${layout.overflowCount}", overflowFg, 0.40f)
        }
        return bitmap
    }
}
