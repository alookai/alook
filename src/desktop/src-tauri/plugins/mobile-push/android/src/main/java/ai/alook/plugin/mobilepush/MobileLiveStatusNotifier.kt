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
internal const val LIVE_STATUS_CHIP_MAX_CHARS = 7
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

internal data class LiveStatusCopyStrings(
    val chipLive: (Int) -> String,
    val chipLiveOverflow: String,
    val chipNeed: (Int) -> String,
    val chipNeedOverflow: String,
    val chipTask: (Int) -> String,
    val chipTaskOverflow: String,
    val countLive: (Int) -> String,
    val countNeedsYou: (Int) -> String,
    val countTasks: (Int) -> String,
    val actionReview: String,
    val actionOpenTasks: String,
    val statusReviewReady: String,
    val statusBlocked: String,
    val statusWorking: String,
    val statusLive: String,
    val statusActiveSessions: (Int) -> String,
) {
    companion object {
        val ENGLISH = LiveStatusCopyStrings(
            chipLive = { "$it live" },
            chipLiveOverflow = "99+live",
            chipNeed = { "$it need" },
            chipNeedOverflow = "99+need",
            chipTask = { "$it task" },
            chipTaskOverflow = "99+task",
            countLive = { "$it live" },
            countNeedsYou = { "$it needs you" },
            countTasks = { "$it ${if (it == 1) "task" else "tasks"}" },
            actionReview = "Review",
            actionOpenTasks = "Open Tasks",
            statusReviewReady = "Review ready",
            statusBlocked = "Blocked",
            statusWorking = "Working",
            statusLive = "Live",
            statusActiveSessions = { "$it active" },
        )

        fun from(context: Context): LiveStatusCopyStrings {
            val res = context.resources
            return LiveStatusCopyStrings(
                chipLive = { res.getString(R.string.alook_live_chip_live, it) },
                chipLiveOverflow = res.getString(R.string.alook_live_chip_live_overflow),
                chipNeed = { res.getString(R.string.alook_live_chip_need, it) },
                chipNeedOverflow = res.getString(R.string.alook_live_chip_need_overflow),
                chipTask = { res.getString(R.string.alook_live_chip_task, it) },
                chipTaskOverflow = res.getString(R.string.alook_live_chip_task_overflow),
                countLive = { res.getString(R.string.alook_live_count_live, it) },
                countNeedsYou = { res.getString(R.string.alook_live_count_needs_you, it) },
                countTasks = { res.getQuantityString(R.plurals.alook_live_count_tasks, it, it) },
                actionReview = res.getString(R.string.alook_live_action_review),
                actionOpenTasks = res.getString(R.string.alook_live_action_open_tasks),
                statusReviewReady = res.getString(R.string.alook_live_status_review_ready),
                statusBlocked = res.getString(R.string.alook_live_status_blocked),
                statusWorking = res.getString(R.string.alook_live_status_working),
                statusLive = res.getString(R.string.alook_live_status_live),
                statusActiveSessions = { res.getString(R.string.alook_live_status_active_sessions, it) },
            )
        }
    }
}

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

internal fun filterLiveStatusNeedsYouRows(
    snapshot: MobileLiveStatusSnapshot,
): List<MobileLiveStatusRow> =
    snapshot.items.filter { it.kind == "needs_you" }.take(2)

internal fun effectiveLiveStatusNeedsYouCount(
    snapshot: MobileLiveStatusSnapshot,
): Int = maxOf(snapshot.needsYouCount.coerceAtLeast(0), filterLiveStatusNeedsYouRows(snapshot).size)

internal fun shouldDismissLiveStatusNotification(
    snapshot: MobileLiveStatusSnapshot,
): Boolean =
    snapshot.phase == "ended"
        || (snapshot.liveCount <= 0
            && snapshot.needsYouCount <= 0
            && filterLiveStatusNeedsYouRows(snapshot).isEmpty())

internal fun resolveLiveStatusPrimaryDeepLink(
    snapshot: MobileLiveStatusSnapshot,
): String = filterLiveStatusNeedsYouRows(snapshot).firstOrNull()?.deepLink
    ?: MOBILE_PUSH_OPEN_TASKS_DEEP_LINK

internal enum class LiveStatusApplyAction { IGNORE, DISMISS, POST }

internal data class LiveStatusPrefsState(
    val lastViewer: String?,
    val lastRevision: Long,
)

internal data class LiveStatusTransition(
    val action: LiveStatusApplyAction,
    val nextPrefs: LiveStatusPrefsState,
)

internal fun shouldApplyLiveStatusUpdate(
    lastViewer: String?,
    lastRevision: Long,
    viewerUserId: String?,
    snapshot: MobileLiveStatusSnapshot,
): Boolean {
    if (shouldDismissLiveStatusNotification(snapshot) || lastRevision <= 0L) return true
    if (!viewerUserId.isNullOrEmpty() && !lastViewer.isNullOrEmpty() && lastViewer != viewerUserId) {
        return true
    }
    return snapshot.revision > lastRevision
}

internal fun resolveLiveStatusTransition(
    current: LiveStatusPrefsState,
    viewerUserId: String?,
    snapshot: MobileLiveStatusSnapshot,
): LiveStatusTransition {
    if (!shouldApplyLiveStatusUpdate(current.lastViewer, current.lastRevision, viewerUserId, snapshot)) {
        return LiveStatusTransition(LiveStatusApplyAction.IGNORE, current)
    }
    if (shouldDismissLiveStatusNotification(snapshot)) {
        return LiveStatusTransition(
            LiveStatusApplyAction.DISMISS,
            LiveStatusPrefsState(lastViewer = null, lastRevision = 0L),
        )
    }
    return LiveStatusTransition(
        LiveStatusApplyAction.POST,
        LiveStatusPrefsState(
            lastViewer = viewerUserId?.takeIf { it.isNotEmpty() } ?: current.lastViewer,
            lastRevision = snapshot.revision,
        ),
    )
}

internal fun formatLiveStatusChipText(
    snapshot: MobileLiveStatusSnapshot,
    copy: LiveStatusCopyStrings = LiveStatusCopyStrings.ENGLISH,
): String {
    if (shouldDismissLiveStatusNotification(snapshot)) return ""
    val needsCount = effectiveLiveStatusNeedsYouCount(snapshot)
    val raw = when {
        snapshot.liveCount > 0 ->
            if (snapshot.liveCount <= 99) copy.chipLive(snapshot.liveCount) else copy.chipLiveOverflow
        needsCount > 0 ->
            if (needsCount <= 99) copy.chipNeed(needsCount) else copy.chipNeedOverflow
        else -> ""
    }
    return raw.take(LIVE_STATUS_CHIP_MAX_CHARS)
}

internal fun formatLiveStatusTitle(
    snapshot: MobileLiveStatusSnapshot,
    copy: LiveStatusCopyStrings = LiveStatusCopyStrings.ENGLISH,
): String {
    if (snapshot.liveCount > 0 && snapshot.liveBots.isNotEmpty()) {
        val names = snapshot.liveBots.take(2).joinToString(", ") { it.name }
        val extra = snapshot.liveCount - minOf(2, snapshot.liveBots.size)
        val liveCountLabel = copy.countLive(snapshot.liveCount)
        return if (extra > 0 && snapshot.liveBots.size >= 2) {
            "$liveCountLabel · $names +$extra"
        } else {
            "$liveCountLabel · $names"
        }
    }
    val needsCount = effectiveLiveStatusNeedsYouCount(snapshot)
    val parts = buildList {
        if (snapshot.liveCount > 0) add(copy.countLive(snapshot.liveCount))
        if (needsCount > 0) add(copy.countNeedsYou(needsCount))
    }
    return if (parts.isEmpty()) "Alook" else parts.joinToString(" · ")
}

internal fun formatLiveStatusSubText(
    snapshot: MobileLiveStatusSnapshot,
    copy: LiveStatusCopyStrings = LiveStatusCopyStrings.ENGLISH,
): String? {
    if (snapshot.liveCount <= 0) return null
    val needsCount = effectiveLiveStatusNeedsYouCount(snapshot)
    return if (needsCount > 0) copy.countNeedsYou(needsCount) else null
}

private const val LIVE_STATUS_ROW_TITLE_MAX_CHARS = 24
private const val LIVE_STATUS_ROW_TITLE_WITH_SUBTITLE_MAX_CHARS = 16
private const val LIVE_STATUS_ROW_SUBTITLE_MAX_CHARS = 36
private val LIVE_STATUS_WHITESPACE_REGEX = Regex("\\s+")
private val LIVE_STATUS_WAITING_FILLER_REGEX = Regex("^waiting on you[.!?]*$", RegexOption.IGNORE_CASE)
private val LIVE_STATUS_ACTIVE_SESSIONS_TOKEN_REGEX = Regex("^([1-9]\\d*) active$")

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

internal fun localizeLiveStatusSubtitleToken(
    rawSubtitle: String,
    copy: LiveStatusCopyStrings = LiveStatusCopyStrings.ENGLISH,
): String = when (rawSubtitle) {
    "Review ready" -> copy.statusReviewReady
    "Blocked" -> copy.statusBlocked
    "Working" -> copy.statusWorking
    "Live" -> copy.statusLive
    else -> {
        val activeCount = LIVE_STATUS_ACTIVE_SESSIONS_TOKEN_REGEX.matchEntire(rawSubtitle)
            ?.groupValues
            ?.getOrNull(1)
            ?.toIntOrNull()
        if (activeCount != null) copy.statusActiveSessions(activeCount) else rawSubtitle
    }
}

internal fun formatLiveStatusRowLine(
    row: MobileLiveStatusRow,
    copy: LiveStatusCopyStrings = LiveStatusCopyStrings.ENGLISH,
): String {
    val rawSub = row.subtitle.replace(LIVE_STATUS_WHITESPACE_REGEX, " ").trim()
    val cleanSub = rawSub
        .takeIf { it.isNotEmpty() && !LIVE_STATUS_WAITING_FILLER_REGEX.matches(it) }
        ?.let { localizeLiveStatusSubtitleToken(it, copy) }
        ?.let { clampLiveStatusCopy(it, LIVE_STATUS_ROW_SUBTITLE_MAX_CHARS) }
        ?.takeIf { it.isNotEmpty() }
    val titleLimit = if (cleanSub != null) {
        LIVE_STATUS_ROW_TITLE_WITH_SUBTITLE_MAX_CHARS
    } else {
        LIVE_STATUS_ROW_TITLE_MAX_CHARS
    }
    val cleanTitle = clampLiveStatusCopy(row.title, titleLimit).ifEmpty { "Alook" }
    return if (cleanSub != null) "$cleanTitle · $cleanSub" else cleanTitle
}

private fun formatLiveStatusEmptyRowsFallback(
    snapshot: MobileLiveStatusSnapshot,
    copy: LiveStatusCopyStrings,
): String = when {
    effectiveLiveStatusNeedsYouCount(snapshot) > 0 -> copy.statusReviewReady
    snapshot.liveCount > 0 -> copy.statusWorking
    else -> "Alook"
}

internal fun formatLiveStatusCollapsedText(
    snapshot: MobileLiveStatusSnapshot,
    rowLines: List<String>,
    copy: LiveStatusCopyStrings = LiveStatusCopyStrings.ENGLISH,
): String = rowLines.firstOrNull() ?: formatLiveStatusEmptyRowsFallback(snapshot, copy)

internal fun formatLiveStatusExpandedSummary(
    snapshot: MobileLiveStatusSnapshot,
    rowLines: List<String>,
    copy: LiveStatusCopyStrings = LiveStatusCopyStrings.ENGLISH,
): String {
    val visibleRows = rowLines.take(2)
    if (visibleRows.isNotEmpty()) {
        return visibleRows.joinToString("\n")
    }
    return formatLiveStatusEmptyRowsFallback(snapshot, copy)
}

internal fun resolveLiveStatusAccentColor(snapshot: MobileLiveStatusSnapshot): Int =
    if (effectiveLiveStatusNeedsYouCount(snapshot) > 0) LIVE_STATUS_AMBER_COLOR else LIVE_STATUS_EMERALD_COLOR

internal data class LiveStatusNotificationPresentation(
    val title: String,
    val subText: String?,
    val collapsedText: String,
    val expandedText: String,
    val rowLines: List<String>,
    val chipText: String,
    val accentColor: Int,
    val primaryDeepLink: String,
    val reviewDeepLink: String?,
    val useInboxStyleLegacy: Boolean,
)

internal fun resolveLiveStatusPresentation(
    snapshot: MobileLiveStatusSnapshot,
    copy: LiveStatusCopyStrings = LiveStatusCopyStrings.ENGLISH,
): LiveStatusNotificationPresentation {
    val needsYouRows = filterLiveStatusNeedsYouRows(snapshot)
    val rowLines = needsYouRows.map { formatLiveStatusRowLine(it, copy) }
    val reviewDeepLink = if (effectiveLiveStatusNeedsYouCount(snapshot) > 0) {
        needsYouRows.firstOrNull()?.deepLink
    } else {
        null
    }
    return LiveStatusNotificationPresentation(
        title = formatLiveStatusTitle(snapshot, copy),
        subText = formatLiveStatusSubText(snapshot, copy),
        collapsedText = formatLiveStatusCollapsedText(snapshot, rowLines, copy),
        expandedText = formatLiveStatusExpandedSummary(snapshot, rowLines, copy),
        rowLines = rowLines,
        chipText = formatLiveStatusChipText(snapshot, copy),
        accentColor = resolveLiveStatusAccentColor(snapshot),
        primaryDeepLink = resolveLiveStatusPrimaryDeepLink(snapshot),
        reviewDeepLink = reviewDeepLink,
        useInboxStyleLegacy = rowLines.isNotEmpty(),
    )
}

internal fun syncWidgetSnapshotForLiveStatus(
    store: MobileWidgetSnapshotStore,
    viewerUserId: String?,
    snapshot: MobileLiveStatusSnapshot,
    clearWhenViewerMissing: Boolean,
): Boolean {
    if (!viewerUserId.isNullOrEmpty()) {
        return store.write(viewerUserId, snapshot)
    }
    return if (clearWhenViewerMissing && snapshot.phase == "ended") {
        store.clear()
    } else {
        false
    }
}

internal object MobileLiveStatusNotifier {
    private val lock = Any()

    fun ensureChannel(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        val channelName = context.getString(R.string.alook_channel_live_status)
        manager.createNotificationChannel(
            NotificationChannel(LIVE_STATUS_CHANNEL_ID, channelName, NotificationManager.IMPORTANCE_DEFAULT).apply {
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
        runCatching { MobileLiveAvatarCache(context).clearAll() }
        runCatching {
            if (MobileWidgetSnapshotStore(context).clear()) {
                AlookHomeWidgetUpdater.updateAll(context)
            }
        }
    }

    fun applySnapshotJson(
        context: Context,
        viewerUserId: String?,
        snapshotJson: String?,
        clearWidgetWhenViewerMissing: Boolean = true,
    ): Boolean = parseMobileLiveStatusSnapshot(snapshotJson)?.let {
        applySnapshot(context, viewerUserId, it, clearWidgetWhenViewerMissing)
    } ?: false

    fun applySnapshot(
        context: Context,
        viewerUserId: String?,
        snapshot: MobileLiveStatusSnapshot,
        clearWidgetWhenViewerMissing: Boolean = true,
    ): Boolean {
        runCatching {
            if (viewerUserId.isNullOrEmpty() && clearWidgetWhenViewerMissing && snapshot.phase == "ended") {
                MobileLiveAvatarCache(context).clearAll()
            }
            val widgetChanged = syncWidgetSnapshotForLiveStatus(
                MobileWidgetSnapshotStore(context),
                viewerUserId,
                snapshot,
                clearWhenViewerMissing = clearWidgetWhenViewerMissing,
            )
            if (widgetChanged) AlookHomeWidgetUpdater.updateAll(context)
        }
        val prefs = context.getSharedPreferences(LIVE_STATUS_PREFS, Context.MODE_PRIVATE)
        synchronized(lock) {
            val current = LiveStatusPrefsState(
                lastViewer = prefs.getString(KEY_LAST_VIEWER, null),
                lastRevision = prefs.getLong(KEY_LAST_REVISION, 0L),
            )
            val transition = resolveLiveStatusTransition(current, viewerUserId, snapshot)
            when (transition.action) {
                LiveStatusApplyAction.IGNORE -> return false
                LiveStatusApplyAction.DISMISS -> {
                    prefs.edit { remove(KEY_LAST_REVISION).remove(KEY_LAST_VIEWER) }
                    NotificationManagerCompat.from(context).cancel(LIVE_STATUS_TAG, LIVE_STATUS_ID)
                    return true
                }
                LiveStatusApplyAction.POST -> {
                    prefs.edit {
                        putLong(KEY_LAST_REVISION, transition.nextPrefs.lastRevision)
                        if (!transition.nextPrefs.lastViewer.isNullOrEmpty()) {
                            putString(KEY_LAST_VIEWER, transition.nextPrefs.lastViewer)
                        }
                    }
                }
            }
        }
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return false
        ensureChannel(context)
        val secret = runCatching { MobilePushStore(context).intentSecret() }.getOrNull() ?: return false
        val copy = LiveStatusCopyStrings.from(context)
        val presentation = resolveLiveStatusPresentation(snapshot, copy)
        val primaryIntent = deepLinkIntent(
            context, viewerUserId, presentation.primaryDeepLink, secret, LIVE_STATUS_ID,
        ) ?: return false

        val builder = createAlookNotificationBuilder(context, LIVE_STATUS_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_alook_live_status)
            .setContentTitle(presentation.title)
            .setContentText(presentation.collapsedText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setColor(presentation.accentColor)
            .setContentIntent(primaryIntent)
        if (presentation.subText != null) builder.setSubText(presentation.subText)

        if (Build.VERSION.SDK_INT >= 36) {
            if (presentation.chipText.isNotEmpty()) builder.setShortCriticalText(presentation.chipText)
            builder.setRequestPromotedOngoing(true)
            val style = NotificationCompat.BigTextStyle()
                .setBigContentTitle(presentation.title)
                .bigText(presentation.expandedText)
            if (presentation.subText != null) style.setSummaryText(presentation.subText)
            builder.setStyle(style)
        } else if (presentation.useInboxStyleLegacy) {
            val inbox = NotificationCompat.InboxStyle().setBigContentTitle(presentation.title)
            presentation.rowLines.take(2).forEach(inbox::addLine)
            if (presentation.subText != null) inbox.setSummaryText(presentation.subText)
            builder.setStyle(inbox)
        }

        presentation.reviewDeepLink?.let { reviewLink ->
            deepLinkIntent(context, viewerUserId, reviewLink, secret, LIVE_STATUS_ID + 1)
                ?.let { builder.addAction(0, copy.actionReview, it) }
        }
        deepLinkIntent(context, viewerUserId, MOBILE_PUSH_OPEN_TASKS_DEEP_LINK, secret, LIVE_STATUS_ID + 2)
            ?.let { builder.addAction(0, copy.actionOpenTasks, it) }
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
