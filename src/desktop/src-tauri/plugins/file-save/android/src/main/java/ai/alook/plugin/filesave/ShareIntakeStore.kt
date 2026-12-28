package ai.alook.plugin.filesave

import android.app.Activity
import android.content.ClipData
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.net.Uri
import android.provider.OpenableColumns
import androidx.core.content.IntentCompat
import com.fasterxml.jackson.annotation.JsonInclude
import com.fasterxml.jackson.databind.ObjectMapper
import java.io.File
import java.io.InputStream
import java.net.URI
import java.text.Normalizer
import java.util.Locale
import java.util.UUID

internal object ShareIntakeRules {
    const val DIRECTORY_NAME = "share-intake"
    const val MAX_FILES = 10
    const val MAX_FILE_BYTES = 25L * 1024L * 1024L
    const val MAX_TEXT_BYTES = 32 * 1024
    const val MAX_URL_BYTES = 4_096
    const val MAX_NAME_BYTES = 180
    const val MAX_MIME_LEN = 127
    const val TTL_MS = 24L * 60L * 60L * 1000L
    const val MAX_CACHE_BYTES = 256L * 1024L * 1024L
    const val COPY_BUFFER_BYTES = 64 * 1024

    private val MIME_PART = Regex("^[A-Za-z0-9!#\$&^_.+-]+$")
    private val RESERVED_WINDOWS_NAMES = setOf(
        "CON", "PRN", "AUX", "NUL",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    )

    fun isActionableShareIntent(action: String?, flags: Int): Boolean {
        if ((flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return false
        return action == Intent.ACTION_SEND || action == Intent.ACTION_SEND_MULTIPLE
    }

    data class ClassifiedText(val text: String?, val url: String?)

    fun classifyTextAndUrl(rawText: String?, rawSubject: String?): ClassifiedText {
        val cleanText = cleanTextField(rawText)
        val cleanSubject = cleanTextField(rawSubject)

        if (cleanText != null && isHttpUrl(cleanText)) {
            val extraText = cleanSubject?.takeIf { it != cleanText }?.let { truncateUtf8(it, MAX_TEXT_BYTES) }
            return ClassifiedText(text = extraText, url = cleanText)
        }

        val combined = when {
            cleanSubject != null && cleanText != null -> {
                if (cleanText.startsWith(cleanSubject)) cleanText else "$cleanSubject\n$cleanText"
            }
            cleanText != null -> cleanText
            cleanSubject != null -> cleanSubject
            else -> null
        }

        if (combined != null && isHttpUrl(combined)) {
            return ClassifiedText(text = null, url = combined)
        }
        return ClassifiedText(text = combined?.let { truncateUtf8(it, MAX_TEXT_BYTES) }, url = null)
    }

    fun isHttpUrl(candidate: String): Boolean {
        if (candidate.isEmpty() || candidate.any { it.isWhitespace() || it == '\u0000' }) return false
        if (candidate.toByteArray(Charsets.UTF_8).size > MAX_URL_BYTES) return false
        return try {
            val parsed = URI(candidate)
            val scheme = parsed.scheme?.lowercase(Locale.ROOT)
            val portValid = parsed.port == -1 || parsed.port in 1..65535
            (scheme == "http" || scheme == "https") && !parsed.host.isNullOrBlank() && portValid
        } catch (_: Exception) {
            false
        }
    }

    data class FilteredUris(val accepted: List<String>, val truncatedCount: Int)

    fun filterContentUris(rawUris: List<String>): FilteredUris {
        val seen = LinkedHashSet<String>()
        for (raw in rawUris) {
            val trimmed = raw.trim()
            if (trimmed.isEmpty()) continue
            val scheme = trimmed.substringBefore(':', "").lowercase(Locale.ROOT)
            if (scheme != ContentResolver.SCHEME_CONTENT) continue
            seen.add(trimmed)
        }
        val all = seen.toList()
        return if (all.size > MAX_FILES) {
            FilteredUris(accepted = all.take(MAX_FILES), truncatedCount = all.size - MAX_FILES)
        } else {
            FilteredUris(accepted = all, truncatedCount = 0)
        }
    }

    fun sanitizeFileName(raw: String?, fallbackIndex: Int): String {
        val base = (raw ?: "").substringAfterLast('/').substringAfterLast('\\')
        val normalized = Normalizer.normalize(base, Normalizer.Form.NFC)
        val filtered = buildString(normalized.length) {
            for (ch in normalized) {
                if (ch.code < 0x20 || ch.code == 0x7F || Character.isISOControl(ch)) continue
                append(if (ch in "<>:\"|?*") '_' else ch)
            }
        }
        var name = filtered.trim { it == '.' || it.isWhitespace() }
        if (name.isEmpty()) {
            name = "file-${fallbackIndex + 1}"
        }
        val stem = name.substringBefore('.').uppercase(Locale.ROOT)
        if (stem in RESERVED_WINDOWS_NAMES) {
            name = "_$name"
        }
        name = truncateUtf8(name, MAX_NAME_BYTES).trimEnd { it == '.' || it.isWhitespace() }
        return if (name.isEmpty()) "file-${fallbackIndex + 1}" else name
    }

    fun normalizeMime(primary: String?, fallback: String?): String {
        for (candidate in listOf(primary, fallback)) {
            val cleaned = candidate?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT) ?: continue
            if (isValidConcreteMime(cleaned)) return cleaned
        }
        return "application/octet-stream"
    }

    fun isValidConcreteMime(mime: String): Boolean {
        if (mime.isEmpty() || mime.length > MAX_MIME_LEN) return false
        val parts = mime.split('/')
        if (parts.size != 2) return false
        val type = parts[0]
        val subtype = parts[1]
        if (type == "*" || subtype == "*") return false
        return MIME_PART.matches(type) && MIME_PART.matches(subtype)
    }

    fun cleanTextField(raw: String?): String? {
        if (raw == null) return null
        val cleaned = raw.replace("\u0000", "").trim()
        return cleaned.takeIf { it.isNotEmpty() }
    }

    fun truncateUtf8(value: String, maxBytes: Int): String {
        val bytes = value.toByteArray(Charsets.UTF_8)
        if (bytes.size <= maxBytes) return value
        val builder = StringBuilder(value.length)
        var used = 0
        var index = 0
        while (index < value.length) {
            val cp = value.codePointAt(index)
            val charCount = Character.charCount(cp)
            val chunk = value.substring(index, index + charCount)
            val chunkBytes = chunk.toByteArray(Charsets.UTF_8).size
            if (used + chunkBytes > maxBytes) break
            builder.append(chunk)
            used += chunkBytes
            index += charCount
        }
        return builder.toString()
    }
}

@JsonInclude(JsonInclude.Include.NON_NULL)
internal data class StagedShareFileEntry(
    val fileId: String,
    val stagedName: String,
    val name: String,
    val mime: String,
    val bytes: Long,
    val width: Int? = null,
    val height: Int? = null,
)

@JsonInclude(JsonInclude.Include.NON_NULL)
internal data class StagedShareManifest(
    val batchId: String,
    val receivedAtMs: Long,
    val text: String? = null,
    val url: String? = null,
    val files: List<StagedShareFileEntry> = emptyList(),
    val truncatedFileCount: Int? = null,
)

internal data class ShareStreamItem(
    val displayName: String?,
    val mimeType: String?,
    val openStream: () -> InputStream?,
    val probeImageBounds: ((File) -> Pair<Int, Int>?)? = null,
)

internal object ShareIntakeStager {
    private val mapper = ObjectMapper()

    fun copyBounded(input: InputStream, destination: File, maxBytes: Long): Long? {
        var total = 0L
        val buffer = ByteArray(ShareIntakeRules.COPY_BUFFER_BYTES)
        destination.outputStream().use { output ->
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                if (read == 0) continue
                total += read
                if (total > maxBytes) {
                    return null
                }
                output.write(buffer, 0, read)
            }
            output.fd.sync()
        }
        return if (total <= 0L) null else total
    }

    fun stageBatch(
        rootDir: File,
        text: String?,
        subject: String?,
        items: List<ShareStreamItem>,
        extraTruncatedCount: Int = 0,
        fallbackMime: String? = null,
        nowMs: Long = System.currentTimeMillis(),
        batchId: String = UUID.randomUUID().toString().lowercase(Locale.ROOT),
    ): StagedShareManifest? {
        rootDir.mkdirs()
        FileSaveShareCache.sweep(
            root = rootDir,
            nowMs = nowMs,
            maxAgeMs = ShareIntakeRules.TTL_MS,
            maxTotalBytes = ShareIntakeRules.MAX_CACHE_BYTES,
            keepName = batchId,
        )

        val classified = ShareIntakeRules.classifyTextAndUrl(text, subject)
        val batchDir = File(rootDir, batchId)
        if (!batchDir.mkdirs() && !batchDir.isDirectory) return null

        val stagedFiles = mutableListOf<StagedShareFileEntry>()
        var skippedCount = extraTruncatedCount.coerceAtLeast(0)

        for ((index, item) in items.withIndex()) {
            if (stagedFiles.size >= ShareIntakeRules.MAX_FILES) {
                skippedCount += 1
                continue
            }
            val slot = stagedFiles.size
            val stagedName = "item-$slot.bin"
            val destFile = File(batchDir, stagedName)
            val copiedBytes = try {
                item.openStream()?.use { stream ->
                    copyBounded(stream, destFile, ShareIntakeRules.MAX_FILE_BYTES)
                }
            } catch (_: Exception) {
                null
            }
            if (copiedBytes == null) {
                destFile.delete()
                skippedCount += 1
                continue
            }
            val mime = ShareIntakeRules.normalizeMime(item.mimeType, fallbackMime)
            val bounds = if (mime.startsWith("image/")) {
                runCatching { item.probeImageBounds?.invoke(destFile) }.getOrNull()
            } else {
                null
            }
            val width = bounds?.first?.takeIf { it > 0 }
            val height = bounds?.second?.takeIf { it > 0 }
            stagedFiles += StagedShareFileEntry(
                fileId = "item-$slot",
                stagedName = stagedName,
                name = ShareIntakeRules.sanitizeFileName(item.displayName, index),
                mime = mime,
                bytes = copiedBytes,
                width = width,
                height = height,
            )
        }

        if (classified.text == null && classified.url == null && stagedFiles.isEmpty()) {
            batchDir.deleteRecursively()
            return null
        }

        val manifest = StagedShareManifest(
            batchId = batchId,
            receivedAtMs = nowMs.coerceAtLeast(1L),
            text = classified.text,
            url = classified.url,
            files = stagedFiles,
            truncatedFileCount = skippedCount.takeIf { it > 0 },
        )

        val tmpFile = File(batchDir, "manifest.json.tmp")
        val finalFile = File(batchDir, "manifest.json")
        return try {
            val bytes = mapper.writeValueAsBytes(manifest)
            tmpFile.outputStream().use { out ->
                out.write(bytes)
                out.fd.sync()
            }
            if (!tmpFile.renameTo(finalFile)) {
                tmpFile.delete()
                batchDir.deleteRecursively()
                null
            } else {
                manifest
            }
        } catch (_: Exception) {
            tmpFile.delete()
            batchDir.deleteRecursively()
            null
        }
    }

    fun hasPendingManifest(rootDir: File): Boolean {
        val children = rootDir.listFiles() ?: return false
        return children.any { it.isDirectory && File(it, "manifest.json").isFile }
    }
}

internal object ShareIntakeAndroid {
    data class ExtractedIntent(
        val text: String?,
        val subject: String?,
        val fallbackMime: String?,
        val contentUris: List<Uri>,
        val truncatedCount: Int,
    )

    fun extractFromIntent(intent: Intent?): ExtractedIntent? {
        if (intent == null) return null
        if (!ShareIntakeRules.isActionableShareIntent(intent.action, intent.flags)) return null

        val rawText = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
        val rawSubject = intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.toString()
        val rawUriStrings = mutableListOf<String>()

        if (intent.action == Intent.ACTION_SEND) {
            IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
                ?.let { rawUriStrings += it.toString() }
        } else if (intent.action == Intent.ACTION_SEND_MULTIPLE) {
            IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
                ?.forEach { uri -> rawUriStrings += uri.toString() }
        }

        val clip: ClipData? = intent.clipData
        if (clip != null) {
            for (i in 0 until clip.itemCount) {
                clip.getItemAt(i)?.uri?.let { rawUriStrings += it.toString() }
            }
        }

        val filtered = ShareIntakeRules.filterContentUris(rawUriStrings)
        val parsedUris = filtered.accepted.mapNotNull { runCatching { Uri.parse(it) }.getOrNull() }
        val hasText = ShareIntakeRules.cleanTextField(rawText) != null ||
            ShareIntakeRules.cleanTextField(rawSubject) != null
        if (!hasText && parsedUris.isEmpty()) return null

        return ExtractedIntent(
            text = rawText,
            subject = rawSubject,
            fallbackMime = intent.type,
            contentUris = parsedUris,
            truncatedCount = filtered.truncatedCount,
        )
    }

    fun consumeShareIntent(activity: Activity, intent: Intent?): ExtractedIntent? {
        val extracted = extractFromIntent(intent) ?: return null
        if (intent === activity.intent) {
            activity.intent = Intent(Intent.ACTION_MAIN)
        }
        return extracted
    }

    fun stageExtracted(context: Context, extracted: ExtractedIntent): StagedShareManifest? {
        val resolver = context.contentResolver
        val items = extracted.contentUris.map { uri ->
            ShareStreamItem(
                displayName = queryDisplayName(resolver, uri),
                mimeType = runCatching { resolver.getType(uri) }.getOrNull(),
                openStream = { resolver.openInputStream(uri) },
                probeImageBounds = { file -> probeImageBounds(file) },
            )
        }
        val rootDir = File(context.cacheDir, ShareIntakeRules.DIRECTORY_NAME)
        return ShareIntakeStager.stageBatch(
            rootDir = rootDir,
            text = extracted.text,
            subject = extracted.subject,
            items = items,
            extraTruncatedCount = extracted.truncatedCount,
            fallbackMime = extracted.fallbackMime,
        )
    }

    private fun queryDisplayName(resolver: ContentResolver, uri: Uri): String? = runCatching {
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            val col = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (col >= 0 && cursor.moveToFirst()) cursor.getString(col) else null
        }
    }.getOrNull()

    private fun probeImageBounds(file: File): Pair<Int, Int>? {
        val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.absolutePath, options)
        return if (options.outWidth > 0 && options.outHeight > 0) {
            options.outWidth to options.outHeight
        } else {
            null
        }
    }
}
