package ai.alook.plugin.filesave

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResult
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import java.io.File
import java.io.FileInputStream
import java.util.UUID
import java.util.concurrent.Executors

class FileSaveDocumentOwner(private val activity: ComponentActivity) {
    private val generation = UUID.randomUUID().toString()
    private var restoredToken: String? = null
    private var launcher: ActivityResultLauncher<Intent>? = null
    private var activeToken: String? = null

    fun attach(savedInstanceState: Bundle?) {
        restoredToken = savedInstanceState?.getString(STATE_TOKEN)
        FileSaveDocumentCoordinator.attach(this, generation, restoredToken)
        restoredToken?.let { token -> registerLauncher(token) }
    }

    fun saveState(outState: Bundle) {
        val token = FileSaveDocumentCoordinator.tokenForOwner(generation) ?: restoredToken
        if (token != null) outState.putString(STATE_TOKEN, token)
    }

    fun detach() {
        FileSaveDocumentCoordinator.detach(generation, activity.isFinishing)
        launcher?.unregister()
        launcher = null
        activeToken = null
    }

    internal fun launch(token: String, filename: String, mime: String) {
        restoredToken = token
        val current = registerLauncher(token)
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = mime
            putExtra(Intent.EXTRA_TITLE, filename)
        }
        try {
            current.launch(intent)
        } catch (error: Exception) {
            if (restoredToken == token) restoredToken = null
            launcher?.unregister()
            launcher = null
            activeToken = null
            throw error
        }
    }

    private fun registerLauncher(token: String): ActivityResultLauncher<Intent> {
        if (activeToken == token && launcher != null) return launcher!!
        launcher?.unregister()
        activeToken = token
        val key = "alook.fileSave.document.$token"
        val created = activity.activityResultRegistry.register(
            key,
            ActivityResultContracts.StartActivityForResult(),
        ) { result ->
            val finishedToken = token
            launcher?.unregister()
            if (activeToken == finishedToken) {
                launcher = null
                activeToken = null
            }
            if (restoredToken == finishedToken) restoredToken = null
            FileSaveDocumentCoordinator.deliver(generation, finishedToken, result, activity)
        }
        launcher = created
        return created
    }

    companion object {
        private const val STATE_TOKEN = "alook.fileSave.documentToken"
    }
}

internal data class DocumentSaveRequest(
    val attemptId: String,
    val token: String,
    val staging: File,
    val filename: String,
    val mime: String,
    val invoke: Invoke,
    val onSettled: () -> Unit,
)

internal object FileSaveDocumentCoordinator {
    private val executor = Executors.newSingleThreadExecutor()
    private var owner: FileSaveDocumentOwner? = null
    private var ownerGeneration: String? = null
    private var active: DocumentSaveRequest? = null

    @Synchronized
    fun attach(nextOwner: FileSaveDocumentOwner, generation: String, restoredToken: String?) {
        owner = nextOwner
        ownerGeneration = generation
        val pending = active
        if (pending != null && restoredToken != null && pending.token != restoredToken) {
            settleLocked(pending, "cancelled", "")
        }
    }

    @Synchronized
    fun detach(generation: String, finishing: Boolean) {
        if (ownerGeneration != generation) return
        owner = null
        ownerGeneration = null
        val pending = active
        if (finishing && pending != null) {
            settleLocked(pending, "cancelled", "")
        }
    }

    @Synchronized
    fun tokenForOwner(generation: String): String? =
        if (ownerGeneration == generation) active?.token else null

    @Synchronized
    fun cancel(attemptId: String) {
        val pending = active ?: return
        if (pending.attemptId == attemptId) {
            settleLocked(pending, "cancelled", "")
        }
    }

    @Synchronized
    fun begin(request: DocumentSaveRequest) {
        val currentOwner = owner
        if (currentOwner == null || active != null) {
            request.staging.delete()
            request.onSettled()
            request.invoke.reject(
                if (active != null) "Another file is being saved" else "Document picker is unavailable",
                if (active != null) "busy" else "unavailable",
            )
            return
        }
        active = request
        try {
            currentOwner.launch(request.token, request.filename, request.mime)
        } catch (_: Exception) {
            settleLocked(request, "error", "")
        }
    }

    fun deliver(generation: String, token: String, result: ActivityResult, activity: Activity) {
        val request = synchronized(this) {
            val current = active
            if (current == null || current.token != token || ownerGeneration != generation) {
                null
            } else {
                active = null
                current
            }
        }
        if (request == null) {
            File(activity.cacheDir, "${FileSaveShareCache.SAF_DIRECTORY_NAME}/$token.bin").delete()
            return
        }
        val uri: Uri? = result.data?.data?.takeIf { result.resultCode == Activity.RESULT_OK }
        if (uri == null) {
            finishAsync(request, "cancelled", "")
            return
        }
        executor.execute {
            try {
                activity.contentResolver.openOutputStream(uri, "w")?.use { output ->
                    FileInputStream(request.staging).use { input ->
                        input.copyTo(output)
                        output.flush()
                    }
                } ?: throw IllegalStateException("Could not open selected document")
                finishNow(request, "saved", "document")
            } catch (_: Exception) {
                finishNow(request, "error", "")
            }
        }
    }

    private fun settleLocked(request: DocumentSaveRequest, status: String, destination: String) {
        if (active === request) active = null
        finishAsync(request, status, destination)
    }

    private fun finishAsync(request: DocumentSaveRequest, status: String, destination: String) {
        executor.execute { finishNow(request, status, destination) }
    }

    private fun finishNow(request: DocumentSaveRequest, status: String, destination: String) {
        try {
            request.staging.delete()
            if (status == "error") {
                request.invoke.reject("File export failed", "write_failed")
            } else {
                request.invoke.resolve(
                    JSObject().apply {
                        put("attemptId", request.attemptId)
                        put("status", status)
                        put("destination", destination)
                    },
                )
            }
        } finally {
            request.onSettled()
        }
    }
}
