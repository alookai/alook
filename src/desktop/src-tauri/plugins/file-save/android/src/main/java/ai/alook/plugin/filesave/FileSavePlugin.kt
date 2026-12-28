package ai.alook.plugin.filesave

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.webkit.WebView
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.io.FileInputStream
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

@InvokeArg
class ExportArgs {
    lateinit var attemptId: String
    lateinit var path: String
    lateinit var name: String
    lateinit var mime: String
    var bytes: Long = -1
    lateinit var sha256: String
    var action: String? = null
}

@InvokeArg
class CopyImageArgs {
    lateinit var attemptId: String
    lateinit var path: String
    var bytes: Long = -1
    lateinit var sha256: String
}

@InvokeArg
class ShareTextArgs {
    var title: String? = null
    var text: String? = null
    var url: String? = null
}

@InvokeArg
class CancelArgs {
    lateinit var attemptId: String
}

@InvokeArg
class RegisterShareIntakeListenerArgs {
    lateinit var channel: Channel
}

internal enum class PhotoMediaKind(val destination: String, val relativePath: String) {
    IMAGE("pictures", "${Environment.DIRECTORY_PICTURES}/Alook"),
    VIDEO("movies", "${Environment.DIRECTORY_MOVIES}/Alook"),
}

internal object FileSaveTransferRules {
    const val MAX_COPY_IMAGE_BYTES = 10L * 1024L * 1024L
    private val PNG_SIGNATURE = byteArrayOf(
        0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
    )

    fun normalizeAction(raw: String?): String = when (raw?.trim()?.lowercase()) {
        null, "", "share_out" -> "share_out"
        "save_to_files" -> "save_to_files"
        "save_to_photos" -> "save_to_photos"
        else -> throw TransferFailure("invalid_request", "Unsupported transfer action")
    }

    fun classifyPhotoMedia(mime: String): PhotoMediaKind {
        val lower = mime.trim().lowercase()
        return when {
            lower.startsWith("image/") -> PhotoMediaKind.IMAGE
            lower.startsWith("video/") -> PhotoMediaKind.VIDEO
            else -> throw TransferFailure("unsupported_media", "Only images and videos can be saved to Photos")
        }
    }

    fun formatShareText(text: String?, url: String?): String {
        val cleanText = text?.trim()?.takeIf { it.isNotEmpty() }
        val cleanUrl = url?.trim()?.takeIf { it.isNotEmpty() }
        return when {
            cleanText != null && cleanUrl != null -> "$cleanText\n$cleanUrl"
            cleanText != null -> cleanText
            cleanUrl != null -> cleanUrl
            else -> throw TransferFailure("invalid_request", "Nothing to share")
        }
    }

    fun isValidPngHeader(file: File): Boolean {
        if (!file.isFile || file.length() < PNG_SIGNATURE.size) return false
        val header = ByteArray(PNG_SIGNATURE.size)
        FileInputStream(file).use { input ->
            if (input.read(header) != PNG_SIGNATURE.size) return false
        }
        return header.contentEquals(PNG_SIGNATURE)
    }
}

internal class TransferFailure(val code: String, override val message: String) : Exception(message)

private class ExportSession(val attemptId: String, val invoke: Invoke) {
    val cancelled = AtomicBoolean(false)
    var terminal = false
}

internal object FileSaveShareCache {
    const val DIRECTORY_NAME = "alook-share"
    const val CLIPBOARD_DIRECTORY_NAME = "alook-clipboard"
    const val SAF_DIRECTORY_NAME = "alook-saf"
    const val DEFAULT_MAX_AGE_MS = 24L * 60L * 60L * 1000L
    const val DEFAULT_MAX_TOTAL_BYTES = 256L * 1024L * 1024L

    fun sweep(
        root: File,
        nowMs: Long = System.currentTimeMillis(),
        maxAgeMs: Long = DEFAULT_MAX_AGE_MS,
        maxTotalBytes: Long = DEFAULT_MAX_TOTAL_BYTES,
        keepName: String? = null,
        deleteAllPrior: Boolean = false,
    ) {
        val children = root.listFiles() ?: return
        val cutoff = nowMs - maxAgeMs
        val retained = mutableListOf<Pair<File, Long>>()
        var totalBytes = 0L

        for (entry in children) {
            if (keepName != null && entry.name == keepName) continue
            if (deleteAllPrior || entry.lastModified() < cutoff) {
                entry.deleteRecursively()
                continue
            }
            val size = directoryBytes(entry)
            totalBytes += size
            retained += entry to size
        }

        if (totalBytes <= maxTotalBytes) return
        retained.sortBy { it.first.lastModified() }
        for ((entry, size) in retained) {
            if (totalBytes <= maxTotalBytes) break
            entry.deleteRecursively()
            totalBytes -= size
        }
    }

    private fun directoryBytes(file: File): Long {
        if (!file.exists()) return 0L
        if (file.isFile) return file.length()
        return file.listFiles()?.sumOf { directoryBytes(it) } ?: 0L
    }
}

private object FileExporter {
    val executor = Executors.newSingleThreadExecutor()
    private var session: ExportSession? = null
    private val cancelled = mutableSetOf<String>()

    @Synchronized
    fun cancel(id: String) {
        val active = session
        if (active?.attemptId == id) {
            active.cancelled.set(true)
        } else {
            if (cancelled.size > 128) cancelled.clear()
            cancelled.add(id)
        }
        FileSaveDocumentCoordinator.cancel(id)
    }

    @Synchronized
    fun acquire(attemptId: String, invoke: Invoke): ExportSession? {
        if (session != null) {
            invoke.reject("Another file is being saved", "busy")
            return null
        }
        if (cancelled.remove(attemptId)) {
            resolve(invoke, attemptId, "cancelled", "")
            return null
        }
        cancelled.clear()
        return ExportSession(attemptId, invoke).also { session = it }
    }

    @Synchronized
    private fun releaseOnly(s: ExportSession) {
        if (session === s) session = null
        s.terminal = true
    }

    @Synchronized
    private fun settle(
        s: ExportSession,
        status: String,
        destination: String = "",
        errorCode: String = "write_failed",
        errorMessage: String = "File export failed",
    ) {
        if (s.terminal) return
        s.terminal = true
        if (session === s) session = null
        if (status == "error") {
            s.invoke.reject(errorMessage, errorCode)
        } else {
            resolve(s.invoke, s.attemptId, status, destination)
        }
    }

    private fun resolve(invoke: Invoke, id: String, status: String, destination: String) {
        invoke.resolve(
            JSObject().apply {
                put("attemptId", id)
                put("status", status)
                put("destination", destination)
            },
        )
    }

    private fun deleteAsync(target: File) {
        executor.execute { target.deleteRecursively() }
    }

    fun startExport(activity: Activity, args: ExportArgs, invoke: Invoke) {
        val s = acquire(args.attemptId, invoke) ?: return
        executor.execute {
            try {
                val action = FileSaveTransferRules.normalizeAction(args.action)
                val source = validateStagedSource(activity, args.attemptId, args.path, args.bytes, args.name)
                if (s.cancelled.get() || activity.isFinishing || activity.isDestroyed) {
                    settle(s, if (s.cancelled.get()) "cancelled" else "error")
                    return@execute
                }
                when (action) {
                    "save_to_photos" -> handleSaveToPhotos(activity, s, args, source)
                    "save_to_files" -> handleSaveToFiles(activity, s, args.attemptId, source, args.name, args.mime, args.bytes, args.sha256)
                    else -> handleShareOutFile(activity, s, args, source)
                }
            } catch (failure: TransferFailure) {
                settle(s, "error", errorCode = failure.code, errorMessage = failure.message)
            } catch (_: Exception) {
                settle(s, if (s.cancelled.get()) "cancelled" else "error")
            }
        }
    }

    fun startCopyImage(activity: Activity, args: CopyImageArgs, invoke: Invoke) {
        val s = acquire(args.attemptId, invoke) ?: return
        executor.execute {
            var published: File? = null
            try {
                if (args.bytes <= 0) throw TransferFailure("invalid_png", "Image payload is empty")
                if (args.bytes > FileSaveTransferRules.MAX_COPY_IMAGE_BYTES) {
                    throw TransferFailure("image_too_large", "Image exceeds the mobile limit")
                }
                val source = validateStagedSource(activity, args.attemptId, args.path, args.bytes, null)
                if (!FileSaveTransferRules.isValidPngHeader(source)) {
                    throw TransferFailure("invalid_png", "Image payload is not a valid PNG")
                }
                val clipDir = File(activity.cacheDir, FileSaveShareCache.CLIPBOARD_DIRECTORY_NAME)
                clipDir.mkdirs()
                val dest = File(clipDir, "${args.attemptId}.png")
                published = dest
                FileInputStream(source).use { input ->
                    dest.outputStream().use { output ->
                        FileSaveCopy.write(input, output, args.bytes, args.sha256) { s.cancelled.get() }
                    }
                }
                val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.file-share", dest)
                activity.runOnUiThread {
                    try {
                        val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                            ?: throw TransferFailure("unavailable", "Clipboard is unavailable")
                        clipboard.setPrimaryClip(ClipData.newUri(activity.contentResolver, "Alook image", uri))
                        executor.execute {
                            FileSaveShareCache.sweep(clipDir, keepName = dest.name, deleteAllPrior = true)
                        }
                        settle(s, "copied", "clipboard")
                    } catch (failure: TransferFailure) {
                        deleteAsync(dest)
                        settle(s, "error", errorCode = failure.code, errorMessage = failure.message)
                    } catch (_: Exception) {
                        deleteAsync(dest)
                        settle(s, "error", errorCode = "write_failed", errorMessage = "Could not copy image")
                    }
                }
            } catch (failure: TransferFailure) {
                published?.let { deleteAsync(it) }
                settle(s, "error", errorCode = failure.code, errorMessage = failure.message)
            } catch (_: Exception) {
                published?.let { deleteAsync(it) }
                settle(s, "error", errorCode = "write_failed", errorMessage = "Could not copy image")
            }
        }
    }

    fun startShareText(activity: Activity, args: ShareTextArgs, invoke: Invoke) {
        val body = try {
            FileSaveTransferRules.formatShareText(args.text, args.url)
        } catch (failure: TransferFailure) {
            invoke.reject(failure.message, failure.code)
            return
        }
        val title = args.title?.trim()?.takeIf { it.isNotEmpty() }
        activity.runOnUiThread {
            try {
                if (activity.isFinishing || activity.isDestroyed) {
                    invoke.reject("Share unavailable", "unavailable")
                    return@runOnUiThread
                }
                val send = Intent(Intent.ACTION_SEND).apply {
                    type = "text/plain"
                    putExtra(Intent.EXTRA_TEXT, body)
                    if (title != null) putExtra(Intent.EXTRA_SUBJECT, title)
                }
                activity.startActivity(Intent.createChooser(send, title))
                invoke.resolve(JSObject().apply {
                    put("status", "started")
                    put("destination", "share")
                })
            } catch (_: Exception) {
                invoke.reject("Share failed", "write_failed")
            }
        }
    }

    private fun handleSaveToPhotos(activity: Activity, s: ExportSession, args: ExportArgs, source: File) {
        val kind = FileSaveTransferRules.classifyPhotoMedia(args.mime)
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            handleSaveToFiles(activity, s, args.attemptId, source, args.name, args.mime, args.bytes, args.sha256)
            return
        }
        val resolver = activity.contentResolver
        val collection = if (kind == PhotoMediaKind.VIDEO) {
            MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        } else {
            MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        }
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, args.name)
            put(MediaStore.MediaColumns.MIME_TYPE, args.mime)
            put(MediaStore.MediaColumns.RELATIVE_PATH, kind.relativePath)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = resolver.insert(collection, values)
            ?: throw TransferFailure("write_failed", "Could not create MediaStore entry")
        try {
            resolver.openOutputStream(uri, "w")?.use { output ->
                FileInputStream(source).use { input ->
                    FileSaveCopy.write(input, output, args.bytes, args.sha256) { s.cancelled.get() }
                }
            } ?: throw TransferFailure("write_failed", "Could not open MediaStore stream")
            if (s.cancelled.get()) {
                resolver.delete(uri, null, null)
                settle(s, "cancelled")
                return
            }
            val published = resolver.update(
                uri,
                ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) },
                null,
                null,
            )
            if (published <= 0) {
                resolver.delete(uri, null, null)
                throw TransferFailure("write_failed", "Could not publish MediaStore entry")
            }
            settle(s, "saved", kind.destination)
        } catch (error: Exception) {
            try {
                resolver.delete(uri, null, null)
            } catch (_: Exception) {
            }
            throw error
        }
    }

    private fun handleSaveToFiles(
        activity: Activity,
        s: ExportSession,
        attemptId: String,
        source: File,
        name: String,
        mime: String,
        bytes: Long,
        sha256: String,
    ) {
        val safRoot = File(activity.cacheDir, FileSaveShareCache.SAF_DIRECTORY_NAME)
        safRoot.mkdirs()
        val token = UUID.randomUUID().toString().replace("-", "")
        val staging = File(safRoot, "$token.bin")
        try {
            FileInputStream(source).use { input ->
                staging.outputStream().use { output ->
                    FileSaveCopy.write(input, output, bytes, sha256) { s.cancelled.get() }
                }
            }
            if (s.cancelled.get() || activity.isFinishing || activity.isDestroyed) {
                staging.delete()
                settle(s, if (s.cancelled.get()) "cancelled" else "error")
                return
            }
            activity.runOnUiThread {
                if (s.cancelled.get() || activity.isFinishing || activity.isDestroyed) {
                    deleteAsync(staging)
                    settle(s, if (s.cancelled.get()) "cancelled" else "error")
                    return@runOnUiThread
                }
                FileSaveDocumentCoordinator.begin(
                    DocumentSaveRequest(
                        attemptId = attemptId,
                        token = token,
                        staging = staging,
                        filename = name,
                        mime = mime,
                        invoke = s.invoke,
                        onSettled = { releaseOnly(s) },
                    ),
                )
            }
        } catch (error: Exception) {
            staging.delete()
            throw error
        }
    }

    private fun handleShareOutFile(activity: Activity, s: ExportSession, args: ExportArgs, source: File) {
        val root = File(activity.cacheDir, FileSaveShareCache.DIRECTORY_NAME)
        root.mkdirs()
        FileSaveShareCache.sweep(root, keepName = args.attemptId)
        val directory = File(root, args.attemptId)
        check(directory.mkdirs())
        val destination = File(directory, args.name)
        try {
            FileInputStream(source).use { input ->
                destination.outputStream().use { output ->
                    FileSaveCopy.write(input, output, args.bytes, args.sha256) { s.cancelled.get() }
                }
            }
            if (s.cancelled.get() || activity.isFinishing || activity.isDestroyed) {
                directory.deleteRecursively()
                settle(s, if (s.cancelled.get()) "cancelled" else "error")
                return
            }
            activity.runOnUiThread {
                synchronized(this) {
                    try {
                        if (s.cancelled.get()) {
                            deleteAsync(directory)
                            settle(s, "cancelled")
                        } else if (activity.isFinishing || activity.isDestroyed) {
                            deleteAsync(directory)
                            settle(s, "error")
                        } else {
                            val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.file-share", destination)
                            val send = Intent(Intent.ACTION_SEND).apply {
                                type = args.mime
                                putExtra(Intent.EXTRA_STREAM, uri)
                                putExtra(Intent.EXTRA_TITLE, args.name)
                                clipData = ClipData.newRawUri(args.name, uri)
                                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                            }
                            val chooser = Intent.createChooser(send, null).apply {
                                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                            }
                            activity.startActivity(chooser)
                            settle(s, "started", "share")
                        }
                    } catch (_: Exception) {
                        deleteAsync(directory)
                        settle(s, "error")
                    }
                }
            }
        } catch (error: Exception) {
            directory.deleteRecursively()
            throw error
        }
    }

    private fun validateStagedSource(
        context: Context,
        attemptId: String,
        path: String,
        bytes: Long,
        name: String?,
    ): File {
        require(UUID.fromString(attemptId).toString() == attemptId)
        require(bytes >= 0)
        if (name != null) {
            require(name.isNotEmpty() && File(name).name == name && name != "." && name != "..")
        }
        val cacheRoot = context.cacheDir.canonicalPath
        val source = File(path).canonicalFile
        require(source.path.startsWith("$cacheRoot/"))
        val parentName = source.parentFile?.name
        val validFileSave = parentName == "user-file-save" && source.name == "$attemptId.partial"
        val validShareImage = parentName == "mobile-share-image-staging" && source.name == "$attemptId.png"
        require(validFileSave || validShareImage)
        require(source.length() == bytes)
        return source
    }

    fun repair(context: Context) {
        val activeId = synchronized(this) { session?.attemptId }
        val shareRoot = File(context.cacheDir, FileSaveShareCache.DIRECTORY_NAME)
        FileSaveShareCache.sweep(root = shareRoot, keepName = activeId, deleteAllPrior = activeId == null)
        val safRoot = File(context.cacheDir, FileSaveShareCache.SAF_DIRECTORY_NAME)
        FileSaveShareCache.sweep(root = safRoot, deleteAllPrior = activeId == null)
        val clipRoot = File(context.cacheDir, FileSaveShareCache.CLIPBOARD_DIRECTORY_NAME)
        FileSaveShareCache.sweep(root = clipRoot)
    }
}

@TauriPlugin
class FileSavePlugin(private val activity: Activity) : Plugin(activity) {
    private val shareIntakeExecutor = Executors.newSingleThreadExecutor()
    private val shareIntakeLock = Any()
    private var shareIntakeChannel: Channel? = null

    init {
        FileExporter.executor.execute { FileExporter.repair(activity.applicationContext) }
        shareIntakeExecutor.execute {
            val root = File(activity.applicationContext.cacheDir, ShareIntakeRules.DIRECTORY_NAME)
            FileSaveShareCache.sweep(
                root = root,
                maxAgeMs = ShareIntakeRules.TTL_MS,
                maxTotalBytes = ShareIntakeRules.MAX_CACHE_BYTES,
            )
        }
    }

    override fun load(webView: WebView) {
        super.load(webView)
        intakeShareIntent(activity.intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        intakeShareIntent(intent)
    }

    @Command
    fun registerShareIntakeListener(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(RegisterShareIntakeListenerArgs::class.java)
        } catch (_: Exception) {
            invoke.reject("Invalid share intake listener", "invalid_request")
            return
        }
        synchronized(shareIntakeLock) {
            shareIntakeChannel = args.channel
        }
        invoke.resolve()
        shareIntakeExecutor.execute {
            val root = File(activity.applicationContext.cacheDir, ShareIntakeRules.DIRECTORY_NAME)
            if (ShareIntakeStager.hasPendingManifest(root)) {
                notifyShareIntake()
            }
        }
    }

    private fun intakeShareIntent(intent: Intent?) {
        val extracted = ShareIntakeAndroid.consumeShareIntent(activity, intent) ?: return
        val appContext = activity.applicationContext
        shareIntakeExecutor.execute {
            val staged = ShareIntakeAndroid.stageExtracted(appContext, extracted)
            if (staged != null) {
                notifyShareIntake()
            }
        }
    }

    private fun notifyShareIntake() {
        val channel = synchronized(shareIntakeLock) { shareIntakeChannel } ?: return
        runCatching { channel.send(JSObject()) }
    }

    @Command
    fun exportFile(invoke: Invoke) {
        try {
            FileExporter.startExport(activity, invoke.parseArgs(ExportArgs::class.java), invoke)
        } catch (_: Exception) {
            invoke.reject("Invalid file export", "invalid_request")
        }
    }

    @Command
    fun copyImage(invoke: Invoke) {
        try {
            FileExporter.startCopyImage(activity, invoke.parseArgs(CopyImageArgs::class.java), invoke)
        } catch (_: Exception) {
            invoke.reject("Invalid image copy", "invalid_png")
        }
    }

    @Command
    fun shareText(invoke: Invoke) {
        try {
            FileExporter.startShareText(activity, invoke.parseArgs(ShareTextArgs::class.java), invoke)
        } catch (_: Exception) {
            invoke.reject("Invalid share text", "invalid_request")
        }
    }

    @Command
    fun cancel(invoke: Invoke) {
        try {
            FileExporter.cancel(invoke.parseArgs(CancelArgs::class.java).attemptId)
            invoke.resolve()
        } catch (_: Exception) {
            invoke.reject("Invalid save cancellation", "invalid_request")
        }
    }
}
