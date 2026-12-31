package ai.alook.plugin.mobilepush

import android.content.Context
import androidx.core.content.edit
import com.fasterxml.jackson.databind.ObjectMapper

internal const val WIDGET_SNAPSHOT_MAX_BYTES = 2048
private const val WIDGET_PREFS_NAME = "alook.mobilePush.homeWidget"
private const val KEY_WIDGET_SNAPSHOT = "snapshot.v1"
private val WIDGET_MAPPER = ObjectMapper()

internal enum class MobileWidgetAuthState(val wireValue: String) {
    SIGNED_IN("signed_in"),
    SIGNED_OUT("signed_out"),
}

internal data class MobileWidgetStoredSnapshot(
    val authState: MobileWidgetAuthState,
    val viewerUserId: String?,
    val state: MobileLiveStatusSnapshot?,
    val savedAtMs: Long,
)

internal sealed interface MobileWidgetDisplayMode {
    data object SignedOut : MobileWidgetDisplayMode
    data object Empty : MobileWidgetDisplayMode
    data class Active(val state: MobileLiveStatusSnapshot) : MobileWidgetDisplayMode
}

internal fun resolveMobileWidgetDisplayMode(
    stored: MobileWidgetStoredSnapshot?,
): MobileWidgetDisplayMode {
    if (stored == null || stored.authState != MobileWidgetAuthState.SIGNED_IN) {
        return MobileWidgetDisplayMode.SignedOut
    }
    val state = stored.state ?: return MobileWidgetDisplayMode.Empty
    val isEmpty = state.phase == "ended"
        || (state.liveCount == 0 && state.tasksCount == 0 && state.needsYouCount == 0)
    return if (isEmpty) MobileWidgetDisplayMode.Empty else MobileWidgetDisplayMode.Active(state)
}

internal fun resolveMobileWidgetPrimaryDeepLink(mode: MobileWidgetDisplayMode): String {
    if (mode is MobileWidgetDisplayMode.Active) {
        val first = mode.state.items.firstOrNull()?.deepLink
        if (first != null && validMobilePushDeepLinkPath(first)) return first
    }
    return MOBILE_PUSH_OPEN_TASKS_DEEP_LINK
}

internal interface WidgetKeyValueStorage {
    fun getString(key: String): String?
    fun putString(key: String, value: String)
    fun remove(key: String)
}

private class PrefsWidgetStorage(context: Context) : WidgetKeyValueStorage {
    private val prefs = context.getSharedPreferences(WIDGET_PREFS_NAME, Context.MODE_PRIVATE)
    override fun getString(key: String): String? = prefs.getString(key, null)
    override fun putString(key: String, value: String) {
        prefs.edit { putString(key, value) }
    }
    override fun remove(key: String) {
        prefs.edit { remove(key) }
    }
}

internal object MobileWidgetSnapshotCodec {
    fun encode(stored: MobileWidgetStoredSnapshot): String? {
        val root = WIDGET_MAPPER.createObjectNode()
        root.put("authState", stored.authState.wireValue)
        stored.viewerUserId?.let { root.put("viewerUserId", it) }
        root.put("savedAtMs", stored.savedAtMs)
        stored.state?.let { s ->
            val st = WIDGET_MAPPER.createObjectNode()
            st.put("version", s.version)
            st.put("revision", s.revision)
            st.put("updatedAtMs", s.updatedAtMs)
            st.put("liveCount", s.liveCount)
            st.put("tasksCount", s.tasksCount)
            st.put("needsYouCount", s.needsYouCount)
            st.put("tasksGlyphState", s.tasksGlyphState)
            st.put("phase", s.phase)
            val bots = WIDGET_MAPPER.createArrayNode()
            s.liveBots.take(4).forEach { b ->
                val node = WIDGET_MAPPER.createObjectNode()
                node.put("id", b.id)
                node.put("name", b.name)
                b.avatarUrl?.let { node.put("avatarUrl", it) }
                bots.add(node)
            }
            st.set<com.fasterxml.jackson.databind.JsonNode>("liveBots", bots)
            val items = WIDGET_MAPPER.createArrayNode()
            s.items.take(2).forEach { r ->
                val node = WIDGET_MAPPER.createObjectNode()
                node.put("kind", r.kind)
                node.put("title", r.title)
                node.put("subtitle", r.subtitle)
                node.put("deepLink", r.deepLink)
                node.put("accent", r.accent)
                node.put("updatedAtMs", r.updatedAtMs)
                items.add(node)
            }
            st.set<com.fasterxml.jackson.databind.JsonNode>("items", items)
            root.set<com.fasterxml.jackson.databind.JsonNode>("state", st)
        }
        val json = runCatching { WIDGET_MAPPER.writeValueAsString(root) }.getOrNull() ?: return null
        return json.takeIf { it.toByteArray(Charsets.UTF_8).size <= WIDGET_SNAPSHOT_MAX_BYTES }
    }

    fun decode(raw: String?): MobileWidgetStoredSnapshot? {
        if (raw.isNullOrBlank() || raw.toByteArray(Charsets.UTF_8).size > WIDGET_SNAPSHOT_MAX_BYTES) {
            return null
        }
        val root = runCatching { WIDGET_MAPPER.readTree(raw) }.getOrNull()
            ?.takeIf { it.isObject }
            ?: return null
        val authRaw = root.path("authState").asText("")
        if (authRaw != MobileWidgetAuthState.SIGNED_IN.wireValue) return null
        val viewer = root.get("viewerUserId")?.takeIf { it.isTextual }?.asText()
            ?.takeIf(::validMobilePushTargetId)
            ?: return null
        val savedAtMs = root.path("savedAtMs").asLong(0L).coerceAtLeast(1L)
        val stateNode = root.get("state")
        val parsedState = if (stateNode != null && !stateNode.isNull) {
            val stateJson = runCatching { WIDGET_MAPPER.writeValueAsString(stateNode) }.getOrNull()
            parseMobileLiveStatusSnapshot(stateJson) ?: return null
        } else {
            null
        }
        return MobileWidgetStoredSnapshot(
            authState = MobileWidgetAuthState.SIGNED_IN,
            viewerUserId = viewer,
            state = parsedState,
            savedAtMs = savedAtMs,
        )
    }
}

internal class MobileWidgetSnapshotStore(
    private val storage: WidgetKeyValueStorage,
    private val nowMs: () -> Long = { System.currentTimeMillis() },
) {
    constructor(context: Context) : this(PrefsWidgetStorage(context.applicationContext))

    fun read(): MobileWidgetStoredSnapshot? = synchronized(lock) {
        MobileWidgetSnapshotCodec.decode(storage.getString(KEY_WIDGET_SNAPSHOT))
    }

    fun write(viewerUserId: String?, state: MobileLiveStatusSnapshot): Boolean {
        if (viewerUserId.isNullOrEmpty() || !validMobilePushTargetId(viewerUserId)) {
            return clear()
        }
        synchronized(lock) {
            val prev = MobileWidgetSnapshotCodec.decode(storage.getString(KEY_WIDGET_SNAPSHOT))
            if (prev != null && prev.viewerUserId == viewerUserId && prev.state != null) {
                if (prev.state == state) return false
                if (state.phase != "ended" && state.revision < prev.state.revision) return false
            }
            val next = MobileWidgetStoredSnapshot(
                authState = MobileWidgetAuthState.SIGNED_IN,
                viewerUserId = viewerUserId,
                state = state,
                savedAtMs = nowMs(),
            )
            val encoded = MobileWidgetSnapshotCodec.encode(next) ?: return false
            storage.putString(KEY_WIDGET_SNAPSHOT, encoded)
            return true
        }
    }

    fun clear(): Boolean = synchronized(lock) {
        val hadData = storage.getString(KEY_WIDGET_SNAPSHOT) != null
        storage.remove(KEY_WIDGET_SNAPSHOT)
        hadData
    }

    companion object {
        private val lock = Any()
    }
}
