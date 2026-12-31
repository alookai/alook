package ai.alook.plugin.mobilepush

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.Rect
import androidx.core.graphics.createBitmap
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL

internal const val MOBILE_PUSH_MEDIA_TIMEOUT_MS = 5_000
internal const val MOBILE_PUSH_MEDIA_MAX_BYTES = 2 * 1024 * 1024
internal const val MOBILE_PUSH_AVATAR_MAX_PX = 128
internal const val MOBILE_PUSH_THUMB_MAX_PX = 512

internal fun resolveTrustedPushMediaUrl(rawUrl: String?, apiBaseUrl: String): String? {
    val trimmed = rawUrl?.trim()?.takeIf { it.isNotEmpty() && it.none { c -> c.isWhitespace() || c.isISOControl() } }
        ?: return null
    val base = normalizeTrustedApiBaseUrl(apiBaseUrl)
    val baseHost = runCatching { URI(base).host?.lowercase() }.getOrNull() ?: return null
    val candidate = when {
        trimmed.startsWith("/api/community/users/") || trimmed.startsWith("/media/v1/") -> "$base$trimmed"
        trimmed.startsWith("https://") -> trimmed
        else -> return null
    }
    val uri = runCatching { URI(candidate) }.getOrNull() ?: return null
    val host = uri.host?.lowercase() ?: return null
    val path = uri.rawPath ?: return null
    if (uri.scheme?.lowercase() != "https" || uri.userInfo != null || path.contains("..")) return null
    if (host != baseHost && host != "alook.ai" && !host.endsWith(".alook.ai")) return null
    if (!path.startsWith("/api/community/users/") && !path.startsWith("/media/v1/")) return null
    return uri.toASCIIString()
}

internal fun computeSampleSize(width: Int, height: Int, maxDim: Int): Int {
    if (width <= 0 || height <= 0 || maxDim <= 0) return 1
    var sample = 1
    while (width / (sample * 2) >= maxDim && height / (sample * 2) >= maxDim) sample *= 2
    return sample
}

internal fun decodeBoundedBitmap(bytes: ByteArray, maxDim: Int): Bitmap? = runCatching {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return@runCatching null
    val opts = BitmapFactory.Options().apply {
        inSampleSize = computeSampleSize(bounds.outWidth, bounds.outHeight, maxDim)
    }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
}.getOrNull()

internal object MobilePushMediaFetcher {
    fun fetchAvatar(rawUrl: String?, apiBaseUrl: String): Bitmap? =
        fetchBoundedBitmap(rawUrl, apiBaseUrl, MOBILE_PUSH_AVATAR_MAX_PX)?.let(::cropCircular)

    fun fetchThumbnail(rawUrl: String?, apiBaseUrl: String): Bitmap? =
        fetchBoundedBitmap(rawUrl, apiBaseUrl, MOBILE_PUSH_THUMB_MAX_PX)

    private fun fetchBoundedBitmap(rawUrl: String?, apiBaseUrl: String, maxDim: Int): Bitmap? {
        val url = resolveTrustedPushMediaUrl(rawUrl, apiBaseUrl) ?: return null
        val bytes = downloadBoundedBytes(url) ?: return null
        return decodeBoundedBitmap(bytes, maxDim)
    }

    private fun downloadBoundedBytes(urlString: String): ByteArray? = runCatching {
        val conn = (URL(urlString).openConnection() as? HttpURLConnection) ?: return@runCatching null
        try {
            conn.requestMethod = "GET"
            conn.connectTimeout = MOBILE_PUSH_MEDIA_TIMEOUT_MS
            conn.readTimeout = MOBILE_PUSH_MEDIA_TIMEOUT_MS
            conn.instanceFollowRedirects = false
            conn.useCaches = false
            conn.setRequestProperty("Accept", "image/webp,image/png,image/jpeg")
            if (conn.responseCode !in 200..299 || conn.contentLengthLong > MOBILE_PUSH_MEDIA_MAX_BYTES) {
                return@runCatching null
            }
            conn.inputStream.use { input ->
                val out = ByteArrayOutputStream()
                val buf = ByteArray(8192)
                var total = 0
                while (true) {
                    val read = input.read(buf)
                    if (read <= 0) break
                    total += read
                    if (total > MOBILE_PUSH_MEDIA_MAX_BYTES) return@runCatching null
                    out.write(buf, 0, read)
                }
                out.toByteArray()
            }
        } finally {
            conn.disconnect()
        }
    }.getOrNull()

    private fun cropCircular(source: Bitmap): Bitmap {
        val size = minOf(source.width, source.height).coerceAtMost(MOBILE_PUSH_AVATAR_MAX_PX)
        if (size <= 0) return source
        val output = createBitmap(size, size)
        val canvas = Canvas(output)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        val radius = size / 2f
        canvas.drawCircle(radius, radius, radius, paint)
        paint.xfermode = PorterDuffXfermode(PorterDuff.Mode.SRC_IN)
        val left = (source.width - size) / 2
        val top = (source.height - size) / 2
        canvas.drawBitmap(source, Rect(left, top, left + size, top + size), Rect(0, 0, size, size), paint)
        if (output !== source) source.recycle()
        return output
    }
}
