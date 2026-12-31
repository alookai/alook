package ai.alook.plugin.mobilepush

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.URI
import java.security.MessageDigest
import kotlin.math.min

internal const val LIVE_AVATAR_MAX_PX = 64
internal const val LIVE_AVATAR_MAX_FILE_BYTES = 16 * 1024
internal const val LIVE_AVATAR_MAX_FILES = 32
internal const val LIVE_AVATAR_MAX_TOTAL_BYTES = 512 * 1024
internal const val LIVE_AVATAR_TTL_MS = 7L * 24L * 60L * 60L * 1000L
private val LIVE_AVATAR_PATH_RE = Regex("^/api/community/users/([A-Za-z0-9_-]{1,128})/avatar$")
private val LIVE_AVATAR_VER_RE = Regex("^[1-9]\\d*$")

internal fun normalizeLiveAvatarUrl(raw: String?): String? {
    val resolved = resolveTrustedPushMediaUrl(raw, DEFAULT_ALOOK_API_BASE_URL) ?: return null
    val uri = runCatching { URI(resolved) }.getOrNull() ?: return null
    if (uri.port != -1 && uri.port != 443) return null
    val match = LIVE_AVATAR_PATH_RE.matchEntire(uri.rawPath ?: return null) ?: return null
    val ver = uri.rawQuery?.split('&')?.firstNotNullOfOrNull { p ->
        p.split('=', limit = 2).takeIf { it.size == 2 && it[0] == "v" && LIVE_AVATAR_VER_RE.matches(it[1]) }?.get(1)
    }
    return "/api/community/users/${match.groupValues[1]}/avatar" + (ver?.let { "?v=$it" } ?: "")
}

internal fun liveAvatarCacheFileName(viewerUserId: String?, avatarUrl: String?): String? {
    val viewer = viewerUserId?.takeIf(::validMobilePushTargetId) ?: return null
    val canonical = normalizeLiveAvatarUrl(avatarUrl) ?: return null
    return MessageDigest.getInstance("SHA-256").digest("$viewer\n$canonical".toByteArray(Charsets.UTF_8))
        .joinToString("") { "%02x".format(it) } + ".jpg"
}

internal fun encodeBoundedAvatarBitmap(source: Bitmap): ByteArray? {
    val side = min(source.width, source.height)
    if (side <= 0) return null
    val cropped = if (source.width != source.height) {
        Bitmap.createBitmap(source, (source.width - side) / 2, (source.height - side) / 2, side, side)
    } else source
    val scaled = if (side > LIVE_AVATAR_MAX_PX) {
        Bitmap.createScaledBitmap(cropped, LIVE_AVATAR_MAX_PX, LIVE_AVATAR_MAX_PX, true)
    } else cropped
    try {
        for (q in intArrayOf(80, 65, 50)) {
            val out = ByteArrayOutputStream()
            if (scaled.compress(Bitmap.CompressFormat.JPEG, q, out) && out.size() in 1..LIVE_AVATAR_MAX_FILE_BYTES) {
                return out.toByteArray()
            }
        }
        return null
    } finally {
        if (scaled !== cropped && scaled !== source) scaled.recycle()
        if (cropped !== source) cropped.recycle()
    }
}

private fun transcodeRawAvatarBytes(raw: ByteArray): ByteArray? {
    if (raw.isEmpty() || raw.size > MOBILE_PUSH_MEDIA_MAX_BYTES) return null
    val bm = decodeBoundedBitmap(raw, LIVE_AVATAR_MAX_PX) ?: return null
    return try { encodeBoundedAvatarBitmap(bm) } finally { bm.recycle() }
}

internal class MobileLiveAvatarCache(
    private val directory: File,
    private val nowMs: () -> Long = { System.currentTimeMillis() },
    private val transcoder: (ByteArray) -> ByteArray? = ::transcodeRawAvatarBytes,
    private val maxFiles: Int = LIVE_AVATAR_MAX_FILES,
    private val maxTotalBytes: Long = LIVE_AVATAR_MAX_TOTAL_BYTES.toLong(),
) {
    constructor(context: Context) : this(File(context.applicationContext.cacheDir, "live-avatars"))

    fun storeEncodedBytes(viewerUserId: String?, avatarUrl: String?, rawBytes: ByteArray): Boolean =
        liveAvatarCacheFileName(viewerUserId, avatarUrl)?.let { n ->
            transcoder(rawBytes)?.takeIf { it.size in 1..LIVE_AVATAR_MAX_FILE_BYTES }?.let { writeAtomic(n, it) }
        } ?: false

    fun storeBitmap(viewerUserId: String?, avatarUrl: String?, bitmap: Bitmap): Boolean =
        liveAvatarCacheFileName(viewerUserId, avatarUrl)?.let { n ->
            encodeBoundedAvatarBitmap(bitmap)?.let { writeAtomic(n, it) }
        } ?: false

    fun loadBytes(viewerUserId: String?, avatarUrl: String?): ByteArray? = synchronized(lock) {
        val file = liveAvatarCacheFileName(viewerUserId, avatarUrl)?.let { File(directory, it) } ?: return null
        val current = nowMs()
        if (!isValidFile(file, current - LIVE_AVATAR_TTL_MS)) {
            if (file.isFile) file.delete()
            return null
        }
        val bytes = runCatching { file.readBytes() }.getOrNull()?.takeIf { it.size in 1..LIVE_AVATAR_MAX_FILE_BYTES }
            ?: return null
        runCatching { file.setLastModified(current) }
        bytes
    }

    fun loadBitmap(viewerUserId: String?, avatarUrl: String?): Bitmap? = loadBytes(viewerUserId, avatarUrl)?.let {
        runCatching {
            val bm = BitmapFactory.decodeByteArray(it, 0, it.size) ?: return@runCatching null
            if (bm.width in 1..LIVE_AVATAR_MAX_PX && bm.height in 1..LIVE_AVATAR_MAX_PX) bm
            else {
                bm.recycle()
                null
            }
        }.getOrNull()
    }

    fun clearAll() = synchronized(lock) {
        directory.listFiles()?.forEach { it.deleteRecursively() }
        directory.delete()
    }

    private fun isValidFile(f: File, cutoff: Long): Boolean =
        f.isFile && !f.name.startsWith(".") && f.lastModified() >= cutoff
            && f.length() in 1L..LIVE_AVATAR_MAX_FILE_BYTES.toLong()

    private fun writeAtomic(fileName: String, jpeg: ByteArray): Boolean = synchronized(lock) {
        if (!directory.exists() && !directory.mkdirs()) return false
        val target = File(directory, fileName)
        val tmp = File(directory, ".$fileName.${System.nanoTime()}.tmp")
        val ok = runCatching {
            tmp.writeBytes(jpeg)
            tmp.setLastModified(nowMs())
            tmp.renameTo(target) || (target.delete() && tmp.renameTo(target))
        }.getOrDefault(false)
        if (!ok) tmp.delete() else pruneLocked()
        ok
    }

    private fun pruneLocked() {
        val cutoff = nowMs() - LIVE_AVATAR_TTL_MS
        val kept = directory.listFiles().orEmpty().filter { f ->
            isValidFile(f, cutoff).also { if (!it) f.deleteRecursively() }
        }.sortedBy { it.lastModified() }
        var total = kept.sumOf { it.length() }
        var count = kept.size
        for (file in kept) {
            if (count <= maxFiles && total <= maxTotalBytes) break
            val size = file.length()
            if (file.delete()) {
                count -= 1
                total -= size
            }
        }
    }

    companion object { private val lock = Any() }
}
