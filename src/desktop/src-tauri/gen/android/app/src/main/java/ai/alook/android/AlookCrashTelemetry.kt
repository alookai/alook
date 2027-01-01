package ai.alook.android

import android.annotation.SuppressLint
import android.app.ActivityManager
import android.content.Context
import android.content.pm.ApplicationInfo
import android.os.Build
import androidx.annotation.RequiresApi
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

internal object AlookCrashTelemetry {
    internal const val TELEMETRY_ENDPOINT = "https://alook.ai/api/client-errors"
    internal const val ANALYTICS_ENDPOINT = "https://alook.ai/api/analytics/events"
    internal const val PRODUCTION_APPLICATION_ID = "ai.alook.android"
    internal const val NATIVE_CLIENT_HEADER = "X-Alook-Client"
    internal const val NATIVE_CLIENT_VALUE = "native"
    internal const val PENDING_JVM_CRASH_FILENAME = "pending-crash.json"
    internal const val PENDING_RUST_CRASH_FILENAME = "pending-rust-crash.json"
    internal const val PENDING_RUST_NONFATAL_FILENAME = "pending-rust-nonfatal.jsonl"
    internal const val PENDING_DIRECT_REPLY_TELEMETRY_FILENAME = "pending-direct-reply-telemetry.jsonl"
    internal const val PENDING_RUST_ANALYTICS_FILENAME = "pending-rust-analytics.jsonl"
    internal const val LAST_EXIT_WATERMARK_FILENAME = "last-exit-info.txt"

    internal const val EXIT_REASON_LOW_MEMORY = 3
    internal const val EXIT_REASON_CRASH = 4
    internal const val EXIT_REASON_CRASH_NATIVE = 5
    internal const val EXIT_REASON_ANR = 6
    internal const val EXIT_REASON_EXCESSIVE_RESOURCE_USAGE = 9
    internal const val MAX_EXIT_TRACE_READ_BYTES = 16 * 1024
    internal const val MAX_EXIT_EVENTS_PER_LAUNCH = 5

    internal const val MAX_STACK_FRAMES = 8
    internal const val MAX_FRAME_CHARS = 160
    internal const val MAX_MESSAGE_CHARS = 256
    internal const val MAX_NAME_CHARS = 48
    internal const val MAX_PENDING_WRITE_BYTES = 4 * 1024
    internal const val MAX_BATCH_BYTES = MAX_PENDING_WRITE_BYTES
    internal const val MAX_PENDING_READ_BYTES = 8 * 1024L
    internal const val MAX_ANALYTICS_READ_BYTES = 16 * 1024L
    internal const val MAX_CLIENT_ERROR_BATCH_EVENTS = 5
    internal const val MAX_ANALYTICS_BATCH_EVENTS = 25
    internal const val MAX_DRAINING_FILES_PER_QUEUE = 4
    internal const val MAX_PENDING_AGE_SECS = 7L * 24L * 60L * 60L
    internal const val MAX_UPLOAD_ATTEMPTS = 3

    internal const val SESSION_MAX_NON_FATAL_EVENTS = 10
    internal const val SESSION_DEDUP_WINDOW_MS = 60_000L

    private const val HTTP_CONNECT_TIMEOUT_MS = 5_000
    private const val HTTP_READ_TIMEOUT_MS = 10_000

    private val installed = AtomicBoolean(false)
    private val drainSeq = AtomicLong(0L)
    @Volatile private var enabled = false
    @Volatile private var appVersion = "0.0.0"
    @Volatile private var androidRelease = ""
    @Volatile private var crashDir: File? = null

    private val sessionDedup = SessionDedup()
    private val uploaderExecutor: ExecutorService by lazy {
        Executors.newSingleThreadExecutor { task ->
            Thread(task, "alook-native-telemetry").apply { isDaemon = true }
        }
    }

    internal data class TelemetryEvent(
        val platform: String = "android",
        val kind: String,
        val appVersion: String,
        val surface: String = "/other",
        val boundary: String,
        val name: String,
        val code: String,
        val message: String,
        val stack: List<String> = emptyList(),
        val recoveryAttempt: Int? = null,
    )

    internal data class ParsedPendingRecord(
        val createdAtEpochSecs: Long,
        val attempts: Int,
        val eventJson: String,
    )

    internal data class ExitWatermark(
        val timestampMs: Long,
        val pid: Int,
    )

    internal data class ExitReasonRecord(
        val timestampMs: Long,
        val pid: Int,
        val reason: Int,
        val status: Int,
        val importance: Int,
        val pssKb: Long,
        val rssKb: Long,
        val traceLines: List<String> = emptyList(),
    )

    internal enum class UploadDisposition {
        DELETE,
        RETRY_OR_DROP,
    }

    internal class SessionDedup(
        private val maxEvents: Int = SESSION_MAX_NON_FATAL_EVENTS,
        private val windowMs: Long = SESSION_DEDUP_WINDOW_MS,
    ) {
        private var sentCount = 0
        private val lastSentByKey = HashMap<String, Long>()

        @Synchronized
        fun allow(key: String, nowMs: Long): Boolean {
            if (sentCount >= maxEvents) return false
            val previous = lastSentByKey[key]
            if (previous != null && nowMs >= previous && (nowMs - previous) < windowMs) {
                return false
            }
            sentCount += 1
            lastSentByKey[key] = nowMs
            return true
        }

        @Synchronized
        fun currentCount(): Int = sentCount

        @Synchronized
        fun reset() {
            sentCount = 0
            lastSentByKey.clear()
        }
    }

    fun install(context: Context) {
        if (!installed.compareAndSet(false, true)) return
        val appContext = context.applicationContext ?: context
        val isDebuggable = (appContext.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
        val disabledProp = isDisableFlagSet(System.getProperty("alook.disableNativeTelemetry"))
        val shouldEnable = shouldEnableTelemetry(
            isDebugBuild = BuildConfig.DEBUG,
            isDebuggableFlag = isDebuggable,
            applicationId = BuildConfig.APPLICATION_ID,
            endpoint = TELEMETRY_ENDPOINT,
            disableFlag = disabledProp,
        )
        enabled = shouldEnable
        if (!shouldEnable) return

        val version = normalizeSemver(BuildConfig.VERSION_NAME) ?: return
        appVersion = version
        androidRelease = Build.VERSION.RELEASE.orEmpty()
        val filesDirectory = appContext.filesDir
        crashDir = filesDirectory

        installUncaughtExceptionHandler(filesDirectory, version)
        uploaderExecutor.execute {
            runCatching {
                flushPendingFiles(
                    dir = filesDirectory,
                    nowEpochSecs = currentEpochSecs(),
                    poster = { batchJson -> postBatch(batchJson, version, androidRelease) },
                )
                flushRustQueuesInDir(
                    dir = filesDirectory,
                    poster = { endpoint, batchJson ->
                        postBatch(batchJson, version, androidRelease, endpoint, maxBytesForEndpoint(endpoint))
                    },
                )
                collectHistoricalExitReasonsFromSystem(appContext, filesDirectory, version, androidRelease)
            }
        }
    }

    fun flushRustQueues() {
        val dir = if (enabled) crashDir else null
        if (dir == null) return
        val version = appVersion
        val release = androidRelease
        uploaderExecutor.execute {
            runCatching {
                flushRustQueuesInDir(dir) { ep, batch ->
                    postBatch(batch, version, release, ep, maxBytesForEndpoint(ep))
                }
            }
        }
    }

    fun reportRenderProcessGone(
        didCrash: Boolean,
        currentUrl: String?,
        recoveryAttempt: Int,
    ) {
        if (!enabled) return
        val version = appVersion
        val code = renderProcessGoneCode(didCrash)
        val message = if (didCrash) {
            "Android WebView render process crashed"
        } else {
            "Android WebView render process killed by OOM"
        }
        reportNonFatal(
            TelemetryEvent(
                kind = "webview_terminated",
                appVersion = version,
                surface = sanitizeSurface(currentUrl),
                boundary = "android_webview",
                name = "WebViewRenderProcessGone",
                code = code,
                message = message,
                recoveryAttempt = recoveryAttempt.coerceAtLeast(1),
            ),
        )
    }

    fun reportBootFailed(code: String, throwable: Throwable?) {
        if (!enabled) return
        val version = appVersion
        val name = sanitizeName(throwable?.javaClass?.simpleName)
        val rawMessage = throwable?.message?.takeIf { it.isNotBlank() } ?: "Android WebView startup failed"
        val stack = throwable?.let { sanitizeStackTrace(it.stackTrace) } ?: emptyList()
        reportNonFatal(
            TelemetryEvent(
                kind = "native_boot_failed",
                appVersion = version,
                surface = "/other",
                boundary = "android_webview_startup",
                name = name,
                code = code,
                message = redactText(rawMessage, MAX_MESSAGE_CHARS),
                stack = stack,
            ),
        )
    }

    private fun reportNonFatal(event: TelemetryEvent) {
        if (!enabled) return
        val dedupKey = "${event.kind}:${event.boundary}:${event.code}"
        if (!sessionDedup.allow(dedupKey, System.currentTimeMillis())) return
        val batchJson = serializeBatch(serializeEvent(event))
        val version = event.appVersion
        val release = androidRelease
        uploaderExecutor.execute {
            runCatching {
                postBatch(batchJson, version, release)
            }
        }
    }

    private fun installUncaughtExceptionHandler(dir: File, version: String) {
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, throwable ->
            try {
                if (enabled) {
                    val event = buildUncaughtExceptionEvent(version, throwable)
                    writePendingCrashTo(
                        dir = dir,
                        fileName = PENDING_JVM_CRASH_FILENAME,
                        event = event,
                        nowEpochSecs = currentEpochSecs(),
                    )
                }
            } catch (_: Throwable) {
                // Never interfere with crash termination or chain delegation.
            } finally {
                previous?.uncaughtException(thread, throwable)
            }
        }
    }

    internal fun isDisableFlagSet(raw: String?): Boolean {
        val normalized = raw?.trim()?.lowercase() ?: return false
        return normalized == "1" || normalized == "true" || normalized == "yes"
    }

    internal fun shouldEnableTelemetry(
        isDebugBuild: Boolean,
        isDebuggableFlag: Boolean,
        applicationId: String,
        endpoint: String = TELEMETRY_ENDPOINT,
        disableFlag: Boolean = false,
    ): Boolean {
        if (isDebugBuild || isDebuggableFlag || disableFlag) return false
        if (applicationId != PRODUCTION_APPLICATION_ID) return false
        if (endpoint != TELEMETRY_ENDPOINT) return false
        return true
    }

    internal fun renderProcessGoneCode(didCrash: Boolean): String =
        if (didCrash) "android_render_process_crashed" else "android_render_process_oom"

    internal fun normalizeSemver(raw: String?): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        val semverPattern = Regex("^\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]{1,24})?$")
        if (semverPattern.matches(trimmed)) return trimmed
        val twoPartPattern = Regex("^(\\d+\\.\\d+)$")
        val twoPart = twoPartPattern.matchEntire(trimmed)
        if (twoPart != null) return "${twoPart.groupValues[1]}.0"
        return null
    }

    internal fun nativeUserAgent(version: String, release: String?): String {
        val majorDigits = release
            ?.trim()
            ?.takeWhile { it in '0'..'9' }
            ?.take(2)
            .orEmpty()
        return if (majorDigits.isNotEmpty()) {
            "AlookNative/$version (Android $majorDigits)"
        } else {
            "AlookNative/$version (Android)"
        }
    }

    internal fun sanitizeName(raw: String?): String {
        if (raw.isNullOrBlank()) return "NativeException"
        val sb = StringBuilder(minOf(raw.length, MAX_NAME_CHARS))
        for (ch in raw) {
            if (sb.length >= MAX_NAME_CHARS) break
            if (ch in 'a'..'z' || ch in 'A'..'Z' || ch in '0'..'9' || ch == '_' || ch == '.' || ch == '-') {
                sb.append(ch)
            }
        }
        return if (sb.isEmpty()) "NativeException" else sb.toString()
    }

    internal fun sanitizeSurface(url: String?): String {
        if (url.isNullOrBlank()) return "/other"
        val path = runCatching { URI(url).path }.getOrNull() ?: return "/other"
        return when {
            path == "/c" || path.startsWith("/c/") -> when {
                path.startsWith("/c/channels/") -> "/c/channel"
                path.startsWith("/c/dms/") -> "/c/dm"
                path.startsWith("/c/me") -> "/c/me"
                path.startsWith("/c/invite") -> "/c/invite"
                else -> "/c"
            }
            path == "/sign-in" || path.startsWith("/sign-in/") -> "/sign-in"
            else -> "/other"
        }
    }

    internal fun buildUncaughtExceptionEvent(version: String, throwable: Throwable): TelemetryEvent {
        val name = sanitizeName(throwable.javaClass.simpleName)
        val rawMessage = throwable.message?.takeIf { it.isNotBlank() } ?: name
        val cleanMessage = redactText(rawMessage, MAX_MESSAGE_CHARS).ifEmpty { "Uncaught exception" }
        val stack = sanitizeStackTrace(throwable.stackTrace)
        return TelemetryEvent(
            platform = "android",
            kind = "native_exception",
            appVersion = version,
            surface = "/other",
            boundary = "android_uncaught",
            name = name,
            code = "uncaught_exception",
            message = cleanMessage,
            stack = stack,
        )
    }

    internal fun sanitizeStackTrace(elements: Array<StackTraceElement>): List<String> {
        if (elements.isEmpty()) return emptyList()
        val frames = ArrayList<String>(minOf(elements.size, MAX_STACK_FRAMES))
        for (element in elements) {
            if (frames.size >= MAX_STACK_FRAMES) break
            val location = when {
                element.isNativeMethod -> "Native Method"
                element.fileName != null && element.lineNumber >= 0 -> "${element.fileName}:${element.lineNumber}"
                element.fileName != null -> element.fileName
                else -> "Unknown"
            }
            val rawFrame = "${element.className}.${element.methodName}($location)"
            val clean = redactText(rawFrame, MAX_FRAME_CHARS)
            if (clean.isNotEmpty()) {
                frames.add(clean)
            }
        }
        return frames
    }

    internal fun redactText(raw: String, maxChars: Int): String {
        if (raw.isEmpty() || maxChars <= 0) return ""
        val stripped = stripUrlsAndSchemes(stripSensitivePaths(raw))
        val tokensOut = ArrayList<String>()
        var redactNext = false
        for (word in stripped.split(Regex("\\s+"))) {
            if (word.isEmpty()) continue
            if (redactNext) {
                tokensOut.add("[r]")
                redactNext = false
                continue
            }
            if (word.equals("bearer", ignoreCase = true)) {
                tokensOut.add("Bearer")
                redactNext = true
                continue
            }
            if (looksLikeEmail(word) ||
                looksLikeJwt(word) ||
                looksLikeSecretPrefixed(word) ||
                looksLikeIpv4(word) ||
                looksLikeQuerySecret(word)
            ) {
                tokensOut.add("[r]")
            } else {
                tokensOut.add(word)
            }
        }
        return truncateCodePoints(tokensOut.joinToString(" "), maxChars)
    }

    private fun isPathTerminator(ch: Char): Boolean =
        ch.isWhitespace() || ch == '"' || ch == '\'' || ch == ')' || ch == '>' || ch == ',' || ch == ';'

    private fun regionMatchesAsciiCi(text: String, offset: Int, prefix: String): Boolean {
        if (offset + prefix.length > text.length) return false
        return text.regionMatches(offset, prefix, 0, prefix.length, ignoreCase = true)
    }

    @SuppressLint("SdCardPath")
    private fun stripSensitivePaths(input: String): String {
        val out = StringBuilder(input.length)
        var i = 0
        val len = input.length
        while (i < len) {
            val userHomePrefixLen = when {
                regionMatchesAsciiCi(input, i, "/users/") -> 7
                regionMatchesAsciiCi(input, i, "/home/") -> 6
                i + 9 <= len &&
                    input[i].isAsciiLetter() &&
                    input[i + 1] == ':' &&
                    (input[i + 2] == '\\' || input[i + 2] == '/') &&
                    regionMatchesAsciiCi(input, i + 3, "users") &&
                    (input[i + 8] == '\\' || input[i + 8] == '/') -> 9
                else -> 0
            }
            if (userHomePrefixLen > 0) {
                var end = i + userHomePrefixLen
                while (end < len && input[end] != '/' && input[end] != '\\' && !isPathTerminator(input[end])) {
                    end += 1
                }
                out.append("[home]")
                i = end
                continue
            }

            val containerPrefixLen = when {
                regionMatchesAsciiCi(input, i, "/data/user/") -> 11
                regionMatchesAsciiCi(input, i, "/data/data/") -> 11
                regionMatchesAsciiCi(input, i, "/storage/emulated/") -> 18
                regionMatchesAsciiCi(input, i, "/sdcard/") -> 8
                regionMatchesAsciiCi(input, i, "/var/mobile/containers/") -> 23
                else -> 0
            }
            if (containerPrefixLen > 0) {
                var end = i + containerPrefixLen
                while (end < len && !isPathTerminator(input[end])) {
                    end += 1
                }
                out.append("[container]")
                i = end
                continue
            }

            out.append(input[i])
            i += 1
        }
        return out.toString()
    }

    private fun stripUrlsAndSchemes(input: String): String {
        val out = StringBuilder(input.length)
        var i = 0
        val len = input.length
        while (i < len) {
            val isUrl = regionMatchesAsciiCi(input, i, "https://") ||
                regionMatchesAsciiCi(input, i, "http://") ||
                regionMatchesAsciiCi(input, i, "wss://") ||
                regionMatchesAsciiCi(input, i, "ws://") ||
                regionMatchesAsciiCi(input, i, "file://") ||
                regionMatchesAsciiCi(input, i, "content://") ||
                regionMatchesAsciiCi(input, i, "ai.alook://") ||
                regionMatchesAsciiCi(input, i, "ai.alook.desktop://") ||
                regionMatchesAsciiCi(input, i, "alook-recovery://") ||
                regionMatchesAsciiCi(input, i, "tauri://") ||
                regionMatchesAsciiCi(input, i, "intent://")
            if (isUrl) {
                var end = i
                while (end < len && !isPathTerminator(input[end])) {
                    end += 1
                }
                out.append("[url]")
                i = end
                continue
            }
            out.append(input[i])
            i += 1
        }
        return out.toString()
    }

    private fun Char.isAsciiLetter(): Boolean = this in 'a'..'z' || this in 'A'..'Z'
    private fun Char.isAsciiDigit(): Boolean = this in '0'..'9'
    private fun Char.isTokenChar(): Boolean =
        isAsciiLetter() || isAsciiDigit() || this == '_' || this == '-' || this == '.' || this == '~' || this == '+' || this == '/' || this == '='

    private fun looksLikeIpv4(word: String): Boolean {
        val trimmed = word.trim { !it.isAsciiDigit() && it != '.' }
        val parts = trimmed.split('.')
        if (parts.size != 4) return false
        for (part in parts) {
            if (part.isEmpty() || part.length > 3 || !part.all { it.isAsciiDigit() }) return false
            val value = part.toIntOrNull() ?: return false
            if (value !in 0..255) return false
        }
        return true
    }

    private fun looksLikeJwt(word: String): Boolean {
        val trimmed = word.trim { !it.isTokenChar() }
        if (!trimmed.startsWith("eyJ")) return false
        val parts = trimmed.split('.')
        return parts.size == 3 && parts[0].length >= 8 && parts[1].length >= 8 && parts[2].length >= 4
    }

    private fun looksLikeSecretPrefixed(word: String): Boolean {
        val prefixes = arrayOf("alook_", "cmk_", "cmt_", "crk_", "sk_", "anon_", "bearer_")
        for (segment in word.split('=', ':')) {
            val trimmed = segment.trim { !it.isTokenChar() }
            val lower = trimmed.lowercase()
            for (prefix in prefixes) {
                if (lower.startsWith(prefix) && trimmed.length >= prefix.length + 4) {
                    return true
                }
            }
        }
        return false
    }

    private fun looksLikeEmail(word: String): Boolean {
        val trimmed = word.trim {
            !(it.isAsciiLetter() || it.isAsciiDigit() || it == '@' || it == '.' || it == '_' || it == '-' || it == '+' || it == '%')
        }
        val atIndex = trimmed.indexOf('@')
        if (atIndex <= 0 || atIndex != trimmed.lastIndexOf('@')) return false
        val domain = trimmed.substring(atIndex + 1)
        return domain.contains('.') && !domain.startsWith('.') && !domain.endsWith('.')
    }

    private fun looksLikeQuerySecret(word: String): Boolean {
        val lower = word.lowercase()
        return lower.contains("token=") ||
            lower.contains("target=") ||
            lower.contains("secret=") ||
            lower.contains("code=") ||
            lower.contains("state=") ||
            lower.contains("attempt=") ||
            lower.contains("ticket=") ||
            lower.contains("nonce=") ||
            lower.contains("verifier=") ||
            lower.contains("ott=")
    }

    internal fun classifyAbnormalExitReason(reason: Int): String? = when (reason) {
        EXIT_REASON_CRASH -> "crash"
        EXIT_REASON_CRASH_NATIVE -> "crash_native"
        EXIT_REASON_ANR -> "anr"
        EXIT_REASON_LOW_MEMORY -> "low_memory"
        EXIT_REASON_EXCESSIVE_RESOURCE_USAGE -> "excessive_resource_usage"
        else -> null
    }

    internal fun bucketMemoryKb(kb: Long): String = when {
        kb <= 0L -> "0"
        kb < 64L * 1024L -> "<64m"
        kb < 128L * 1024L -> "64-128m"
        kb < 256L * 1024L -> "128-256m"
        kb < 512L * 1024L -> "256-512m"
        kb < 1024L * 1024L -> "512m-1g"
        else -> ">=1g"
    }

    internal fun parseExitWatermark(raw: String?): ExitWatermark? {
        val parts = raw?.trim()?.split(':') ?: return null
        if (parts.size != 2) return null
        val timestampMs = parts[0].toLongOrNull()?.takeIf { it > 0L } ?: return null
        val pid = parts[1].toIntOrNull()?.takeIf { it >= 0 } ?: return null
        return ExitWatermark(timestampMs, pid)
    }

    internal fun isAfterExitWatermark(
        timestampMs: Long,
        pid: Int,
        watermark: ExitWatermark?,
    ): Boolean {
        if (timestampMs <= 0L) return false
        if (watermark == null) return true
        return timestampMs > watermark.timestampMs ||
            (timestampMs == watermark.timestampMs && pid > watermark.pid)
    }

    internal fun extractRedactedTraceLines(
        stream: InputStream?,
        maxBytes: Int = MAX_EXIT_TRACE_READ_BYTES,
        maxLines: Int = MAX_STACK_FRAMES,
    ): List<String> {
        if (stream == null || maxBytes <= 0 || maxLines <= 0) return emptyList()
        var truncated = false
        val rawBytes = runCatching {
            stream.use { input ->
                val out = ByteArrayOutputStream(minOf(maxBytes, 4096))
                val buf = ByteArray(2048)
                var remaining = maxBytes
                while (remaining > 0) {
                    val read = input.read(buf, 0, minOf(buf.size, remaining))
                    if (read <= 0) break
                    out.write(buf, 0, read)
                    remaining -= read
                }
                if (remaining == 0 && input.read() != -1) {
                    truncated = true
                }
                out.toByteArray()
            }
        }.getOrNull() ?: return emptyList()
        if (rawBytes.isEmpty()) return emptyList()

        // Reject binary streams (e.g. Android 12+ tombstone.proto) containing NUL,
        // non-whitespace ASCII control bytes, or DEL before decoding.
        for (byte in rawBytes) {
            val value = byte.toInt() and 0xFF
            if (value == 0x00 ||
                (value < 0x20 && value != 0x09 && value != 0x0A && value != 0x0D) ||
                value == 0x7F
            ) {
                return emptyList()
            }
        }

        // If truncated at maxBytes, trim to the last newline so multi-byte UTF-8 lines stay intact.
        val decodeLength = if (truncated) {
            val lastNewline = rawBytes.indexOfLast { it == '\n'.code.toByte() }
            if (lastNewline > 0) lastNewline else rawBytes.size
        } else {
            rawBytes.size
        }
        val rawText = runCatching {
            Charsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(rawBytes, 0, decodeLength))
                .toString()
        }.getOrNull() ?: return emptyList()
        if (rawText.indexOf('\uFFFD') >= 0) return emptyList()

        val lines = ArrayList<String>(maxLines)
        for (rawLine in rawText.lineSequence()) {
            if (lines.size >= maxLines) break
            val clean = redactText(rawLine.trim(), MAX_FRAME_CHARS)
            if (clean.isNotEmpty()) {
                lines.add(clean)
            }
        }
        return lines
    }

    internal fun buildExitInfoEvent(version: String, record: ExitReasonRecord): TelemetryEvent? {
        val reasonSlug = classifyAbnormalExitReason(record.reason) ?: return null
        val message = "reason=$reasonSlug status=${record.status} importance=${record.importance} " +
            "pss=${bucketMemoryKb(record.pssKb)} rss=${bucketMemoryKb(record.rssKb)}"
        return TelemetryEvent(
            platform = "android",
            kind = "native_exception",
            appVersion = version,
            surface = "/other",
            boundary = "android_exit_info",
            name = "ApplicationExitInfo",
            code = "exit_$reasonSlug",
            message = truncateCodePoints(message, MAX_MESSAGE_CHARS),
            stack = record.traceLines.take(MAX_STACK_FRAMES),
        )
    }

    internal fun collectAndUploadExitReasons(
        dir: File,
        version: String,
        records: List<ExitReasonRecord>,
        poster: (String) -> Int?,
    ): Int {
        val watermarkFile = File(dir, LAST_EXIT_WATERMARK_FILENAME)
        var watermark = runCatching {
            if (watermarkFile.isFile && watermarkFile.length() <= 128L) {
                parseExitWatermark(watermarkFile.readText(Charsets.UTF_8))
            } else {
                null
            }
        }.getOrNull()

        val pending = records
            .filter {
                classifyAbnormalExitReason(it.reason) != null &&
                    isAfterExitWatermark(it.timestampMs, it.pid, watermark)
            }
            .sortedWith(compareBy<ExitReasonRecord> { it.timestampMs }.thenBy { it.pid })
            .takeLast(MAX_EXIT_EVENTS_PER_LAUNCH)

        var uploaded = 0
        for (record in pending) {
            val event = buildExitInfoEvent(version, record) ?: continue
            val batchJson = serializeBoundedBatch(event) ?: continue
            val status = runCatching { poster(batchJson) }.getOrNull()
            if (classifyUploadStatus(status) == UploadDisposition.DELETE) {
                watermark = ExitWatermark(record.timestampMs, record.pid)
                writeAtomic(watermarkFile, "${watermark.timestampMs}:${watermark.pid}".toByteArray(Charsets.UTF_8))
                uploaded += 1
            } else {
                break
            }
        }
        return uploaded
    }

    private fun collectHistoricalExitReasonsFromSystem(
        context: Context,
        dir: File,
        version: String,
        release: String,
    ) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
        val records = runCatching { readHistoricalExitRecordsApi30(context) }.getOrDefault(emptyList())
        if (records.isEmpty()) return
        collectAndUploadExitReasons(dir, version, records) { batchJson ->
            postBatch(batchJson, version, release)
        }
    }

    @RequiresApi(Build.VERSION_CODES.R)
    private fun readHistoricalExitRecordsApi30(context: Context): List<ExitReasonRecord> {
        val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager ?: return emptyList()
        val historical = manager.getHistoricalProcessExitReasons(context.packageName, 0, 16)
        val records = ArrayList<ExitReasonRecord>(historical.size)
        for (info in historical) {
            if (classifyAbnormalExitReason(info.reason) == null) continue
            val trace = runCatching { extractRedactedTraceLines(info.traceInputStream) }.getOrDefault(emptyList())
            records.add(
                ExitReasonRecord(
                    timestampMs = info.timestamp,
                    pid = info.pid,
                    reason = info.reason,
                    status = info.status,
                    importance = info.importance,
                    pssKb = info.pss,
                    rssKb = info.rss,
                    traceLines = trace,
                ),
            )
        }
        return records
    }

    private fun truncateCodePoints(text: String, maxCodePoints: Int): String {
        if (maxCodePoints <= 0) return ""
        val total = text.codePointCount(0, text.length)
        if (total <= maxCodePoints) return text
        val endIndex = text.offsetByCodePoints(0, maxCodePoints)
        return text.substring(0, endIndex)
    }

    internal fun jsonEscape(value: String): String {
        val sb = StringBuilder(value.length + 2)
        sb.append('"')
        for (ch in value) {
            when (ch) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\b' -> sb.append("\\b")
                '\u000C' -> sb.append("\\f")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> if (ch.code < 0x20) {
                    val hex = ch.code.toString(16).padStart(4, '0')
                    sb.append("\\u").append(hex)
                } else {
                    sb.append(ch)
                }
            }
        }
        sb.append('"')
        return sb.toString()
    }

    internal fun serializeEvent(event: TelemetryEvent): String {
        val sb = StringBuilder(256)
        sb.append('{')
        sb.append("\"platform\":").append(jsonEscape(event.platform))
        sb.append(",\"kind\":").append(jsonEscape(event.kind))
        sb.append(",\"appVersion\":").append(jsonEscape(event.appVersion))
        sb.append(",\"surface\":").append(jsonEscape(event.surface))
        sb.append(",\"boundary\":").append(jsonEscape(event.boundary))
        sb.append(",\"name\":").append(jsonEscape(event.name))
        sb.append(",\"code\":").append(jsonEscape(event.code))
        sb.append(",\"message\":").append(jsonEscape(event.message))
        if (event.stack.isNotEmpty()) {
            sb.append(",\"stack\":[")
            event.stack.take(MAX_STACK_FRAMES).forEachIndexed { idx, frame ->
                if (idx > 0) sb.append(',')
                sb.append(jsonEscape(frame))
            }
            sb.append(']')
        }
        if (event.recoveryAttempt != null) {
            sb.append(",\"state\":{\"recoveryAttempt\":").append(event.recoveryAttempt).append('}')
        }
        sb.append('}')
        return sb.toString()
    }

    internal fun serializeBatch(eventJson: String): String = "{\"events\":[$eventJson]}"

    internal fun serializeBoundedBatch(
        event: TelemetryEvent,
        maxBytes: Int = MAX_BATCH_BYTES,
    ): String? {
        var current = event.copy(stack = event.stack.take(MAX_STACK_FRAMES))
        var batch = serializeBatch(serializeEvent(current))
        if (batch.toByteArray(Charsets.UTF_8).size <= maxBytes) return batch

        current = current.copy(stack = current.stack.take(4))
        batch = serializeBatch(serializeEvent(current))
        if (batch.toByteArray(Charsets.UTF_8).size <= maxBytes) return batch

        current = current.copy(
            stack = emptyList(),
            message = truncateCodePoints(current.message, 128),
        )
        batch = serializeBatch(serializeEvent(current))
        return if (batch.toByteArray(Charsets.UTF_8).size <= maxBytes) batch else null
    }

    internal fun serializePendingRecord(
        createdAtEpochSecs: Long,
        attempts: Int,
        eventJson: String,
    ): String = "{\"createdAtEpochSecs\":$createdAtEpochSecs,\"attempts\":$attempts,\"event\":$eventJson}"

    internal fun serializeBoundedPendingRecord(
        event: TelemetryEvent,
        nowEpochSecs: Long,
        attempts: Int = 0,
    ): ByteArray? {
        var current = event.copy(stack = event.stack.take(MAX_STACK_FRAMES))
        var bytes = serializePendingRecord(nowEpochSecs, attempts, serializeEvent(current)).toByteArray(Charsets.UTF_8)
        if (bytes.size <= MAX_PENDING_WRITE_BYTES) return bytes

        current = current.copy(stack = current.stack.take(4))
        bytes = serializePendingRecord(nowEpochSecs, attempts, serializeEvent(current)).toByteArray(Charsets.UTF_8)
        if (bytes.size <= MAX_PENDING_WRITE_BYTES) return bytes

        current = current.copy(stack = emptyList(), message = truncateCodePoints(current.message, 128))
        bytes = serializePendingRecord(nowEpochSecs, attempts, serializeEvent(current)).toByteArray(Charsets.UTF_8)
        return if (bytes.size <= MAX_PENDING_WRITE_BYTES) bytes else null
    }

    internal fun writeAtomic(file: File, bytes: ByteArray): Boolean {
        val parent = file.parentFile
        if (parent != null && !parent.exists()) {
            parent.mkdirs()
        }
        val tmp = File(parent, "${file.name}.tmp")
        return try {
            tmp.writeBytes(bytes)
            if (tmp.renameTo(file)) {
                true
            } else {
                tmp.delete()
                file.writeBytes(bytes)
                true
            }
        } catch (_: Throwable) {
            runCatching { tmp.delete() }
            runCatching {
                file.writeBytes(bytes)
                true
            }.getOrDefault(false)
        }
    }

    internal fun writePendingCrashTo(
        dir: File,
        fileName: String,
        event: TelemetryEvent,
        nowEpochSecs: Long,
    ): Boolean {
        val bytes = serializeBoundedPendingRecord(event, nowEpochSecs, attempts = 0) ?: return false
        return writeAtomic(File(dir, fileName), bytes)
    }

    internal fun parsePendingRecord(raw: String): ParsedPendingRecord? {
        val scanner = JsonScanner(raw)
        scanner.skipWhitespace()
        if (!scanner.consume('{')) return null

        var createdAt: Long? = null
        var attempts: Int? = null
        var eventJson: String? = null

        scanner.skipWhitespace()
        if (scanner.peek() == '}') return null

        while (true) {
            scanner.skipWhitespace()
            val key = scanner.readString() ?: return null
            scanner.skipWhitespace()
            if (!scanner.consume(':')) return null
            scanner.skipWhitespace()
            when (key) {
                "createdAtEpochSecs" -> createdAt = scanner.readUnsignedLong() ?: return null
                "attempts" -> {
                    val value = scanner.readUnsignedLong() ?: return null
                    if (value > Int.MAX_VALUE.toLong()) return null
                    attempts = value.toInt()
                }
                "event" -> eventJson = scanner.readObjectRaw() ?: return null
                else -> if (!scanner.skipValue()) return null
            }
            scanner.skipWhitespace()
            if (scanner.consume(',')) continue
            if (scanner.consume('}')) break
            return null
        }

        scanner.skipWhitespace()
        if (!scanner.isAtEnd()) return null
        val c = createdAt ?: return null
        val a = attempts ?: return null
        val e = eventJson ?: return null
        if (!e.contains("\"platform\"") || !e.contains("\"kind\"") || !e.contains("\"appVersion\"")) {
            return null
        }
        return ParsedPendingRecord(c, a, e)
    }

    internal fun loadValidPendingCrash(file: File, nowEpochSecs: Long): ParsedPendingRecord? {
        if (!file.exists()) return null
        if (!file.isFile || file.length() > MAX_PENDING_READ_BYTES) {
            runCatching { file.delete() }
            return null
        }
        val raw = runCatching { file.readText(Charsets.UTF_8) }.getOrNull() ?: run {
            runCatching { file.delete() }
            return null
        }
        val parsed = parsePendingRecord(raw) ?: run {
            runCatching { file.delete() }
            return null
        }
        val age = (nowEpochSecs - parsed.createdAtEpochSecs).coerceAtLeast(0L)
        if (age > MAX_PENDING_AGE_SECS || parsed.attempts >= MAX_UPLOAD_ATTEMPTS) {
            runCatching { file.delete() }
            return null
        }
        return parsed
    }

    internal fun classifyUploadStatus(statusCode: Int?): UploadDisposition = when {
        statusCode != null && statusCode in 200..299 -> UploadDisposition.DELETE
        statusCode != null && statusCode in 400..499 && statusCode != 408 && statusCode != 429 -> UploadDisposition.DELETE
        else -> UploadDisposition.RETRY_OR_DROP
    }

    internal fun applyPendingUploadOutcome(
        file: File,
        record: ParsedPendingRecord,
        statusCode: Int?,
    ) {
        when (classifyUploadStatus(statusCode)) {
            UploadDisposition.DELETE -> {
                runCatching { file.delete() }
            }
            UploadDisposition.RETRY_OR_DROP -> {
                val nextAttempts = record.attempts + 1
                if (nextAttempts >= MAX_UPLOAD_ATTEMPTS) {
                    runCatching { file.delete() }
                } else {
                    val updated = serializePendingRecord(
                        createdAtEpochSecs = record.createdAtEpochSecs,
                        attempts = nextAttempts,
                        eventJson = record.eventJson,
                    ).toByteArray(Charsets.UTF_8)
                    if (updated.size <= MAX_PENDING_WRITE_BYTES) {
                        writeAtomic(file, updated)
                    } else {
                        runCatching { file.delete() }
                    }
                }
            }
        }
    }

    internal fun flushPendingFiles(
        dir: File,
        nowEpochSecs: Long,
        poster: (String) -> Int?,
    ) {
        val fileNames = arrayOf(PENDING_JVM_CRASH_FILENAME, PENDING_RUST_CRASH_FILENAME)
        for (name in fileNames) {
            val file = File(dir, name)
            val record = loadValidPendingCrash(file, nowEpochSecs) ?: continue
            val batchJson = serializeBatch(record.eventJson)
            val status = runCatching { poster(batchJson) }.getOrNull()
            applyPendingUploadOutcome(file, record, status)
        }
    }

    internal fun chunkJsonObjects(lines: List<String>, maxEvents: Int, maxBytes: Int): List<String> =
        chunkJsonObjectGroups(lines, maxEvents, maxBytes).map { it.second }

    private fun chunkJsonObjectGroups(
        lines: List<String>,
        maxEvents: Int,
        maxBytes: Int,
    ): List<Pair<List<String>, String>> {
        val wrapperBytes = 13
        if (maxEvents <= 0 || maxBytes <= wrapperBytes + 1) return emptyList()
        val batches = mutableListOf<Pair<List<String>, String>>()
        val current = mutableListOf<String>()
        var currentBytes = wrapperBytes
        for (rawLine in lines) {
            val trimmed = rawLine.trim()
            if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue
            val lineBytes = trimmed.toByteArray(Charsets.UTF_8).size
            if (wrapperBytes + lineBytes > maxBytes) continue
            val sep = if (current.isEmpty()) 0 else 1
            if (current.isNotEmpty() && (current.size >= maxEvents || currentBytes + sep + lineBytes > maxBytes)) {
                batches.add(current.toList() to "{\"events\":[${current.joinToString(",")}]}")
                current.clear()
                currentBytes = wrapperBytes
            }
            val nextSep = if (current.isEmpty()) 0 else 1
            current.add(trimmed)
            currentBytes += nextSep + lineBytes
        }
        if (current.isNotEmpty()) {
            batches.add(current.toList() to "{\"events\":[${current.joinToString(",")}]}")
        }
        return batches
    }

    private fun maxBytesForEndpoint(endpoint: String): Int =
        if (endpoint == ANALYTICS_ENDPOINT) MAX_ANALYTICS_READ_BYTES.toInt() else MAX_PENDING_READ_BYTES.toInt()

    internal fun flushRustQueuesInDir(
        dir: File,
        nowMs: Long = System.currentTimeMillis(),
        poster: (endpoint: String, batchJson: String) -> Int?,
    ) {
        flushRustJsonlFile(
            dir = dir,
            fileName = PENDING_RUST_NONFATAL_FILENAME,
            endpoint = TELEMETRY_ENDPOINT,
            maxEvents = MAX_CLIENT_ERROR_BATCH_EVENTS,
            maxBytes = MAX_PENDING_READ_BYTES.toInt(),
            preserveOnTransientFailure = true,
            nowMs = nowMs,
            poster = poster,
        )
        flushRustJsonlFile(
            dir = dir,
            fileName = PENDING_DIRECT_REPLY_TELEMETRY_FILENAME,
            endpoint = TELEMETRY_ENDPOINT,
            maxEvents = MAX_CLIENT_ERROR_BATCH_EVENTS,
            maxBytes = MAX_PENDING_READ_BYTES.toInt(),
            preserveOnTransientFailure = true,
            nowMs = nowMs,
            poster = poster,
        )
        flushRustJsonlFile(
            dir = dir,
            fileName = PENDING_RUST_ANALYTICS_FILENAME,
            endpoint = ANALYTICS_ENDPOINT,
            maxEvents = MAX_ANALYTICS_BATCH_EVENTS,
            maxBytes = MAX_ANALYTICS_READ_BYTES.toInt(),
            preserveOnTransientFailure = false,
            nowMs = nowMs,
            poster = poster,
        )
    }

    private fun flushRustJsonlFile(
        dir: File,
        fileName: String,
        endpoint: String,
        maxEvents: Int,
        maxBytes: Int,
        preserveOnTransientFailure: Boolean,
        nowMs: Long,
        poster: (String, String) -> Int?,
    ) {
        val liveFile = File(dir, fileName)
        if (liveFile.exists()) {
            if (!liveFile.isFile || liveFile.length() > maxBytes.toLong()) {
                runCatching { liveFile.delete() }
            } else {
                val drainingTarget = File(dir, "$fileName.draining.${System.nanoTime()}.${drainSeq.incrementAndGet()}")
                liveFile.renameTo(drainingTarget)
            }
        }
        val prefix = "$fileName.draining."
        val drainingFiles = dir.listFiles()
            ?.filter { it.isFile && it.name.startsWith(prefix) }
            ?.sortedBy { it.name }
            .orEmpty()
        if (drainingFiles.size > MAX_DRAINING_FILES_PER_QUEUE) {
            for (stale in drainingFiles.dropLast(MAX_DRAINING_FILES_PER_QUEUE)) {
                runCatching { stale.delete() }
            }
        }
        val activeFiles = drainingFiles.takeLast(MAX_DRAINING_FILES_PER_QUEUE)
        for (drainFile in activeFiles) {
            val modified = drainFile.lastModified()
            val expired = modified > 0L && nowMs > modified && (nowMs - modified) > MAX_PENDING_AGE_SECS * 1000L
            if (expired || drainFile.length() > maxBytes.toLong()) {
                runCatching { drainFile.delete() }
                continue
            }
            val raw = runCatching { drainFile.readText(Charsets.UTF_8) }.getOrNull()
            val groups = chunkJsonObjectGroups(raw.orEmpty().lines(), maxEvents, maxBytes)
            if (groups.isEmpty()) {
                runCatching { drainFile.delete() }
                continue
            }
            var preserved = false
            for (idx in groups.indices) {
                val batchJson = groups[idx].second
                val status = runCatching { poster(endpoint, batchJson) }.getOrNull()
                if (preserveOnTransientFailure && classifyUploadStatus(status) == UploadDisposition.RETRY_OR_DROP) {
                    if (idx > 0) {
                        val remaining = groups.drop(idx).flatMap { it.first }.joinToString("\n")
                        writeAtomic(drainFile, remaining.toByteArray(Charsets.UTF_8))
                    }
                    preserved = true
                    break
                }
            }
            if (!preserved) {
                runCatching { drainFile.delete() }
            } else {
                return
            }
        }
    }

    private fun postBatch(
        batchJson: String,
        version: String,
        release: String?,
        endpoint: String = TELEMETRY_ENDPOINT,
        maxBytes: Int = MAX_PENDING_READ_BYTES.toInt(),
    ): Int? {
        val payloadBytes = batchJson.toByteArray(Charsets.UTF_8)
        if (payloadBytes.size > maxBytes) return 413
        var connection: HttpURLConnection? = null
        return try {
            connection = (URL(endpoint).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = HTTP_CONNECT_TIMEOUT_MS
                readTimeout = HTTP_READ_TIMEOUT_MS
                instanceFollowRedirects = false
                useCaches = false
                doOutput = true
                setFixedLengthStreamingMode(payloadBytes.size)
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                setRequestProperty(NATIVE_CLIENT_HEADER, NATIVE_CLIENT_VALUE)
                setRequestProperty("User-Agent", nativeUserAgent(version, release))
            }
            connection.outputStream.use { out ->
                out.write(payloadBytes)
                out.flush()
            }
            connection.responseCode
        } catch (_: Throwable) {
            null
        } finally {
            connection?.disconnect()
        }
    }

    private fun currentEpochSecs(): Long = System.currentTimeMillis() / 1000L

    private class JsonScanner(private val src: String) {
        private var pos = 0

        fun isAtEnd(): Boolean = pos >= src.length

        fun peek(): Char? = if (pos < src.length) src[pos] else null

        fun skipWhitespace() {
            while (pos < src.length) {
                val ch = src[pos]
                if (ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n') {
                    pos += 1
                } else {
                    break
                }
            }
        }

        fun consume(expected: Char): Boolean {
            if (pos < src.length && src[pos] == expected) {
                pos += 1
                return true
            }
            return false
        }

        fun readString(): String? {
            if (!consume('"')) return null
            val sb = StringBuilder()
            while (pos < src.length) {
                val ch = src[pos++]
                when (ch) {
                    '"' -> return sb.toString()
                    '\\' -> {
                        if (pos >= src.length) return null
                        when (val esc = src[pos++]) {
                            '"', '\\', '/' -> sb.append(esc)
                            'b' -> sb.append('\b')
                            'f' -> sb.append('\u000C')
                            'n' -> sb.append('\n')
                            'r' -> sb.append('\r')
                            't' -> sb.append('\t')
                            'u' -> {
                                if (pos + 4 > src.length) return null
                                val code = src.substring(pos, pos + 4).toIntOrNull(16) ?: return null
                                sb.append(code.toChar())
                                pos += 4
                            }
                            else -> return null
                        }
                    }
                    else -> {
                        if (ch.code < 0x20) return null
                        sb.append(ch)
                    }
                }
            }
            return null
        }

        fun readUnsignedLong(): Long? {
            val start = pos
            while (pos < src.length && src[pos] in '0'..'9') {
                pos += 1
            }
            if (pos == start) return null
            return src.substring(start, pos).toLongOrNull()
        }

        fun readObjectRaw(): String? {
            if (peek() != '{') return null
            val start = pos
            if (!skipComposite('{', '}', depth = 0)) return null
            return src.substring(start, pos)
        }

        fun skipValue(depth: Int = 0): Boolean {
            if (depth > 16) return false
            skipWhitespace()
            val ch = peek() ?: return false
            return when (ch) {
                '"' -> readString() != null
                '{' -> skipComposite('{', '}', depth)
                '[' -> skipComposite('[', ']', depth)
                't' -> consumeLiteral("true")
                'f' -> consumeLiteral("false")
                'n' -> consumeLiteral("null")
                '-', in '0'..'9' -> skipNumber()
                else -> false
            }
        }

        private fun skipComposite(open: Char, close: Char, depth: Int): Boolean {
            if (depth > 16 || !consume(open)) return false
            var nesting = 1
            while (pos < src.length && nesting > 0) {
                val ch = src[pos]
                when (ch) {
                    '"' -> if (readString() == null) return false
                    open -> {
                        nesting += 1
                        if (depth + nesting > 24) return false
                        pos += 1
                    }
                    close -> {
                        nesting -= 1
                        pos += 1
                    }
                    else -> pos += 1
                }
            }
            return nesting == 0
        }

        private fun consumeLiteral(literal: String): Boolean {
            if (!src.startsWith(literal, pos)) return false
            pos += literal.length
            return true
        }

        private fun skipNumber(): Boolean {
            val start = pos
            if (pos < src.length && src[pos] == '-') pos += 1
            val digitsStart = pos
            while (pos < src.length && src[pos] in '0'..'9') pos += 1
            if (pos == digitsStart) return false
            if (pos < src.length && src[pos] == '.') {
                pos += 1
                val fracStart = pos
                while (pos < src.length && src[pos] in '0'..'9') pos += 1
                if (pos == fracStart) return false
            }
            if (pos < src.length && (src[pos] == 'e' || src[pos] == 'E')) {
                pos += 1
                if (pos < src.length && (src[pos] == '+' || src[pos] == '-')) pos += 1
                val expStart = pos
                while (pos < src.length && src[pos] in '0'..'9') pos += 1
                if (pos == expStart) return false
            }
            return pos > start
        }
    }
}
