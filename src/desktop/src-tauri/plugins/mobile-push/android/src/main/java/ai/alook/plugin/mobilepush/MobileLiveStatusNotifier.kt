package ai.alook.plugin.mobilepush

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.edit
import com.fasterxml.jackson.databind.ObjectMapper
import java.util.UUID

internal const val LIVE_STATUS_CHANNEL_ID = "alook_live_status"
internal const val LIVE_STATUS_TAG = "alook:live-status:v1"
internal const val LIVE_STATUS_ID = 0x414C5331
internal const val LIVE_STATUS_EMERALD_COLOR = 0xFF22C55E.toInt()
internal const val LIVE_STATUS_AMBER_COLOR = 0xFFF59E0B.toInt()
internal const val LIVE_STATUS_MUTED_COLOR = 0xFF64748B.toInt()
private const val LIVE_STATUS_PREFS = "alook.mobilePush.liveStatus"
private const val KEY_LAST_REVISION = "lastRevision"
private const val KEY_LAST_VIEWER = "lastViewer"
private val LIVE_STATUS_MAPPER = ObjectMapper()

internal data class MobileLiveStatusBot(val id: String, val name: String, val avatarUrl: String? = null)

internal data class MobileLiveStatusRow(
    val kind: String,
    val title: String,
    val subtitle: String,
    val deepLink: String,
    val accent: String,
    val updatedAtMs: Long,
)

internal data class MobileLiveStatusSnapshot(
    val version: Int,
    val revision: Long,
    val updatedAtMs: Long,
    val liveCount: Int,
    val tasksCount: Int,
    val needsYouCount: Int,
    val tasksGlyphState: String,
    val phase: String,
    val liveBots: List<MobileLiveStatusBot>,
    val items: List<MobileLiveStatusRow>,
)

internal data class LiveStatusProgressSegmentSpec(val length: Int, val color: Int)

internal data class LiveStatusProgressSpec(
    val progress: Int,
    val segments: List<LiveStatusProgressSegmentSpec>,
    val alertPointPosition: Int?,
    val accentColor: Int,
)

internal fun parseMobileLiveStatusSnapshot(json: String?): MobileLiveStatusSnapshot? {
    if (json.isNullOrBlank() || json.toByteArray(Charsets.UTF_8).size > 2048) return null
    val root = runCatching { LIVE_STATUS_MAPPER.readTree(json) }.getOrNull()?.takeIf { it.isObject }
        ?: return null
    val version = root.path("version").asInt(-1)
    val revision = root.path("revision").asLong(-1L)
    val updatedAtMs = root.path("updatedAtMs").asLong(1L).coerceAtLeast(1L)
    val liveCount = root.path("liveCount").asInt(-1)
    val tasksCount = root.path("tasksCount").asInt(-1)
    val needsYouCount = root.path("needsYouCount").asInt(-1)
    val phase = root.path("phase").asText("")
    if (version != 1 || revision <= 0L || liveCount < 0 || tasksCount < 0
        || needsYouCount < 0 || needsYouCount > tasksCount || (phase != "active" && phase != "ended")
    ) {
        return null
    }
    val bots = root.path("liveBots").takeIf { it.isArray }?.mapNotNull { n ->
        val id = n.path("id").asText("")
        val name = n.path("name").asText("").trim()
        if (id.isNotEmpty() && name.isNotEmpty()) {
            MobileLiveStatusBot(id, name, n.get("avatarUrl")?.takeIf { it.isTextual }?.asText())
        } else {
            null
        }
    }?.take(4) ?: emptyList()
    val rows = root.path("items").takeIf { it.isArray }?.mapNotNull { n ->
        val kind = n.path("kind").asText("")
        val title = n.path("title").asText("").trim()
        val deepLink = n.path("deepLink").asText("")
        if (title.isNotEmpty() && kind in setOf("needs_you", "task", "live_bot")
            && validMobilePushDeepLinkPath(deepLink)
        ) {
            MobileLiveStatusRow(
                kind, title, n.path("subtitle").asText("").trim(),
                deepLink, n.path("accent").asText("neutral"), n.path("updatedAtMs").asLong(updatedAtMs),
            )
        } else {
            null
        }
    }?.take(2) ?: emptyList()
    return MobileLiveStatusSnapshot(
        version, revision, updatedAtMs, liveCount, tasksCount, needsYouCount,
        root.path("tasksGlyphState").asText(""), phase, bots, rows,
    )
}

internal fun shouldApplyLiveStatusUpdate(
    lastViewer: String?,
    lastRevision: Long,
    viewerUserId: String?,
    snapshot: MobileLiveStatusSnapshot,
): Boolean {
    if (snapshot.phase == "ended" || lastRevision <= 0L) return true
    if (!viewerUserId.isNullOrEmpty() && !lastViewer.isNullOrEmpty() && lastViewer != viewerUserId) {
        return true
    }
    return snapshot.revision > lastRevision
}

internal fun formatLiveStatusChipText(snapshot: MobileLiveStatusSnapshot): String {
    if (snapshot.phase == "ended") return ""
    return when {
        snapshot.liveCount > 0 -> if (snapshot.liveCount <= 99) "${snapshot.liveCount} live" else "99+live"
        snapshot.needsYouCount > 0 -> if (snapshot.needsYouCount <= 99) "${snapshot.needsYouCount} need" else "99+need"
        snapshot.tasksCount > 0 -> if (snapshot.tasksCount <= 99) "${snapshot.tasksCount} task" else "99+task"
        else -> ""
    }
}

internal fun formatLiveStatusTitle(snapshot: MobileLiveStatusSnapshot): String {
    if (snapshot.liveCount > 0 && snapshot.liveBots.isNotEmpty()) {
        val names = snapshot.liveBots.take(2).joinToString(", ") { it.name }
        val extra = snapshot.liveCount - minOf(2, snapshot.liveBots.size)
        return if (extra > 0 && snapshot.liveBots.size >= 2) {
            "${snapshot.liveCount} live · $names +$extra"
        } else {
            "${snapshot.liveCount} live · $names"
        }
    }
    val parts = buildList {
        if (snapshot.liveCount > 0) add("${snapshot.liveCount} live")
        if (snapshot.needsYouCount > 0) add("${snapshot.needsYouCount} needs you")
        else if (snapshot.tasksCount > 0) {
            add("${snapshot.tasksCount} ${if (snapshot.tasksCount == 1) "task" else "tasks"}")
        }
    }
    return if (parts.isEmpty()) "Alook" else parts.joinToString(" · ")
}

internal fun formatLiveStatusSubText(snapshot: MobileLiveStatusSnapshot): String? {
    if (snapshot.liveCount <= 0) return null
    return when {
        snapshot.needsYouCount > 0 -> "${snapshot.needsYouCount} needs you"
        snapshot.tasksCount > 0 -> "${snapshot.tasksCount} ${if (snapshot.tasksCount == 1) "task" else "tasks"}"
        else -> null
    }
}

private const val LIVE_STATUS_ROW_TITLE_MAX_CHARS = 24
private const val LIVE_STATUS_ROW_SUBTITLE_MAX_CHARS = 36
private val LIVE_STATUS_WHITESPACE_REGEX = Regex("\\s+")
private val LIVE_STATUS_WAITING_FILLER_REGEX = Regex("^waiting on you[.!?]*$", RegexOption.IGNORE_CASE)

internal fun clampLiveStatusCopy(raw: String, maxChars: Int): String {
    val cleaned = raw.replace(LIVE_STATUS_WHITESPACE_REGEX, " ").trim()
    if (cleaned.isEmpty()) return ""
    if (cleaned.length <= maxChars) return cleaned
    val budget = (maxChars - 1).coerceAtLeast(1)
    val sliced = cleaned.substring(0, budget)
    val lastSpace = sliced.lastIndexOf(' ')
    val clipped = if (lastSpace >= (budget * 55) / 100) sliced.substring(0, lastSpace) else sliced
    return "${clipped.trimEnd()}…"
}

internal fun formatLiveStatusRowLine(row: MobileLiveStatusRow): String {
    val cleanTitle = clampLiveStatusCopy(row.title, LIVE_STATUS_ROW_TITLE_MAX_CHARS).ifEmpty { "Alook" }
    val rawSub = row.subtitle.replace(LIVE_STATUS_WHITESPACE_REGEX, " ").trim()
    val cleanSub = rawSub
        .takeIf { it.isNotEmpty() && !LIVE_STATUS_WAITING_FILLER_REGEX.matches(it) }
        ?.let { clampLiveStatusCopy(it, LIVE_STATUS_ROW_SUBTITLE_MAX_CHARS) }
        ?.takeIf { it.isNotEmpty() }
    return if (cleanSub != null) "$cleanTitle · $cleanSub" else cleanTitle
}

internal fun formatLiveStatusExpandedSummary(
    snapshot: MobileLiveStatusSnapshot,
    rowLines: List<String>,
): String {
    val primary = rowLines.firstOrNull()
    val secondary = rowLines.getOrNull(1)
    if (primary != null && secondary != null) {
        return "$primary · +${snapshot.items.size - 1} more"
    }
    return primary ?: formatLiveStatusSubText(snapshot) ?: formatLiveStatusTitle(snapshot)
}

internal fun buildLiveStatusProgressSpec(snapshot: MobileLiveStatusSnapshot): LiveStatusProgressSpec {
    val totalUnits = (snapshot.liveCount + snapshot.tasksCount).coerceAtLeast(1)
    val liveShare = if (snapshot.liveCount > 0) ((snapshot.liveCount * 70) / totalUnits).coerceIn(20, 75) else 0
    val needsShare = if (snapshot.needsYouCount > 0) {
        ((snapshot.needsYouCount * 50) / totalUnits).coerceIn(20, 100 - liveShare)
    } else {
        0
    }
    val remainder = (100 - liveShare - needsShare).coerceAtLeast(0)
    val segments = buildList {
        if (liveShare > 0) add(LiveStatusProgressSegmentSpec(liveShare, LIVE_STATUS_EMERALD_COLOR))
        if (needsShare > 0) add(LiveStatusProgressSegmentSpec(needsShare, LIVE_STATUS_AMBER_COLOR))
        if (remainder > 0) add(LiveStatusProgressSegmentSpec(remainder, LIVE_STATUS_MUTED_COLOR))
    }
    return LiveStatusProgressSpec(
        progress = (liveShare + needsShare).coerceIn(1, 100),
        segments = segments,
        alertPointPosition = if (needsShare > 0) (liveShare + needsShare).coerceIn(1, 99) else null,
        accentColor = if (snapshot.needsYouCount > 0) LIVE_STATUS_AMBER_COLOR else LIVE_STATUS_EMERALD_COLOR,
    )
}

internal object MobileLiveStatusNotifier {
    private val lock = Any()

    fun ensureChannel(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        manager.createNotificationChannel(
            NotificationChannel(LIVE_STATUS_CHANNEL_ID, "Live Status", NotificationManager.IMPORTANCE_DEFAULT).apply {
                setSound(null, null)
                enableVibration(false)
                setShowBadge(false)
            },
        )
    }

    fun cancel(context: Context) {
        synchronized(lock) {
            context.getSharedPreferences(LIVE_STATUS_PREFS, Context.MODE_PRIVATE)
                .edit { remove(KEY_LAST_REVISION).remove(KEY_LAST_VIEWER) }
        }
        NotificationManagerCompat.from(context).cancel(LIVE_STATUS_TAG, LIVE_STATUS_ID)
        runCatching {
            if (MobileWidgetSnapshotStore(context).clear()) {
                AlookHomeWidgetUpdater.updateAll(context)
            }
        }
    }

    fun applySnapshotJson(context: Context, viewerUserId: String?, snapshotJson: String?): Boolean =
        parseMobileLiveStatusSnapshot(snapshotJson)?.let { applySnapshot(context, viewerUserId, it) } ?: false

    fun applySnapshot(context: Context, viewerUserId: String?, snapshot: MobileLiveStatusSnapshot): Boolean {
        runCatching {
            val widgetChanged = if (viewerUserId.isNullOrEmpty()) {
                MobileWidgetSnapshotStore(context).clear()
            } else {
                MobileWidgetSnapshotStore(context).write(viewerUserId, snapshot)
            }
            if (widgetChanged) AlookHomeWidgetUpdater.updateAll(context)
        }
        val prefs = context.getSharedPreferences(LIVE_STATUS_PREFS, Context.MODE_PRIVATE)
        synchronized(lock) {
            val lastViewer = prefs.getString(KEY_LAST_VIEWER, null)
            val lastRevision = prefs.getLong(KEY_LAST_REVISION, 0L)
            if (!shouldApplyLiveStatusUpdate(lastViewer, lastRevision, viewerUserId, snapshot)) return false
            if (snapshot.phase == "ended") {
                prefs.edit { remove(KEY_LAST_REVISION).remove(KEY_LAST_VIEWER) }
                NotificationManagerCompat.from(context).cancel(LIVE_STATUS_TAG, LIVE_STATUS_ID)
                return true
            }
            prefs.edit {
                putLong(KEY_LAST_REVISION, snapshot.revision)
                if (!viewerUserId.isNullOrEmpty()) putString(KEY_LAST_VIEWER, viewerUserId)
            }
        }
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return false
        ensureChannel(context)
        val secret = runCatching { MobilePushStore(context).intentSecret() }.getOrNull() ?: return false
        val primaryLink = snapshot.items.firstOrNull()?.deepLink ?: MOBILE_PUSH_OPEN_TASKS_DEEP_LINK
        val primaryIntent = deepLinkIntent(context, viewerUserId, primaryLink, secret, LIVE_STATUS_ID)
            ?: return false

        val title = formatLiveStatusTitle(snapshot)
        val rowLines = snapshot.items.map(::formatLiveStatusRowLine)
        val subText = formatLiveStatusSubText(snapshot)
        val spec = buildLiveStatusProgressSpec(snapshot)
        val builder = NotificationCompat.Builder(context, LIVE_STATUS_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_alook_live_status)
            .setContentTitle(title)
            .setContentText(formatLiveStatusExpandedSummary(snapshot, rowLines))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setColor(spec.accentColor)
            .setContentIntent(primaryIntent)
        if (subText != null) builder.setSubText(subText)

        if (Build.VERSION.SDK_INT >= 36) {
            val chip = formatLiveStatusChipText(snapshot)
            if (chip.isNotEmpty()) builder.setShortCriticalText(chip)
            builder.setRequestPromotedOngoing(true)
            val style = NotificationCompat.ProgressStyle().setProgress(spec.progress).setStyledByProgress(true)
            spec.segments.forEach { seg ->
                style.addProgressSegment(NotificationCompat.ProgressStyle.Segment(seg.length).setColor(seg.color))
            }
            spec.alertPointPosition?.let { pos ->
                style.addProgressPoint(NotificationCompat.ProgressStyle.Point(pos).setColor(LIVE_STATUS_AMBER_COLOR))
            }
            builder.setStyle(style)
        } else {
            val inbox = NotificationCompat.InboxStyle().setBigContentTitle(title)
            rowLines.take(2).forEach(inbox::addLine)
            if (subText != null) inbox.setSummaryText(subText)
            builder.setStyle(inbox)
        }

        val needsRow = snapshot.items.firstOrNull { it.kind == "needs_you" }
        if (snapshot.needsYouCount > 0 && needsRow != null) {
            deepLinkIntent(context, viewerUserId, needsRow.deepLink, secret, LIVE_STATUS_ID + 1)
                ?.let { builder.addAction(0, "Review", it) }
        }
        deepLinkIntent(context, viewerUserId, MOBILE_PUSH_OPEN_TASKS_DEEP_LINK, secret, LIVE_STATUS_ID + 2)
            ?.let { builder.addAction(0, "Open Tasks", it) }
        return notifyIfPermitted(context, LIVE_STATUS_TAG, LIVE_STATUS_ID, builder.build())
    }

    private fun deepLinkIntent(
        context: Context,
        viewerUserId: String?,
        deepLinkPath: String,
        intentSecret: String,
        requestCode: Int,
    ): PendingIntent? {
        val id = UUID.nameUUIDFromBytes("alook-live-status:$deepLinkPath".toByteArray()).toString()
        val route = MobilePushRoute.create(
            id, "live_status", "live_status",
            viewerUserId?.takeIf(::validMobilePushTargetId), deepLinkPath = deepLinkPath,
        ) ?: return null
        val intent = buildMobilePushLaunchIntent(context, route, intentSecret) ?: return null
        return PendingIntent.getActivity(
            context, requestCode, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }
}
