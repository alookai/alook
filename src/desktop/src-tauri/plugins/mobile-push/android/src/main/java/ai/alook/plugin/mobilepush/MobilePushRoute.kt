package ai.alook.plugin.mobilepush

import java.security.MessageDigest
import java.util.UUID

internal const val MOBILE_PUSH_NOTIFICATION_AUTO_CANCEL = true
internal const val MOBILE_PUSH_MAX_PENDING_ACTIVATIONS = 32
internal const val MOBILE_PUSH_ACTIVATION_TTL_MS = 60_000L
internal const val MOBILE_PUSH_FLAG_LAUNCHED_FROM_HISTORY = 0x00100000
internal const val EXTRA_INTENT_SECRET = "alookIntentSecret"
internal const val MOBILE_PUSH_SYSTEM_TRAY_ACTION = "android.intent.action.MAIN"
internal const val MOBILE_PUSH_OPEN_TASKS_DEEP_LINK = "/c/me?panel=tasks"
internal const val MOBILE_PUSH_ANON_VIEWER = "anon"
private val MOBILE_PUSH_ALLOWED_PANEL_IDS = setOf("tasks")

internal data class PendingMobilePushActivation(
    val route: MobilePushRoute,
    val savedAtMs: Long,
)

internal data class PendingQueueDecodeResult(
    val live: List<PendingMobilePushActivation>,
    val pruned: Boolean,
)

internal fun mobilePushIntentLaunchedFromHistory(flags: Int): Boolean =
    (flags and MOBILE_PUSH_FLAG_LAUNCHED_FROM_HISTORY) != 0

internal fun mobilePushActivationIsFresh(savedAtMs: Long, nowMs: Long): Boolean =
    savedAtMs > 0L && nowMs >= savedAtMs && (nowMs - savedAtMs) <= MOBILE_PUSH_ACTIVATION_TTL_MS

internal fun mobilePushNotificationRequestCode(notificationId: String): Int =
    notificationId.hashCode() and Int.MAX_VALUE

internal fun mobilePushDeterministicNotificationId(seed: String): Int {
    val digest = MessageDigest.getInstance("SHA-256").digest(seed.toByteArray(Charsets.UTF_8))
    val raw = ((digest[0].toInt() and 0xFF) shl 24) or
        ((digest[1].toInt() and 0xFF) shl 16) or
        ((digest[2].toInt() and 0xFF) shl 8) or
        (digest[3].toInt() and 0xFF)
    val positive = raw and Int.MAX_VALUE
    return if (positive == 0) 1 else positive
}

internal fun mobilePushCanonicalViewer(viewerUserId: String?): String =
    viewerUserId?.takeIf(::validMobilePushTargetId) ?: MOBILE_PUSH_ANON_VIEWER

internal fun mobilePushConversationNotificationTag(
    viewerUserId: String?,
    targetId: String,
): String = "alook:v3:conv:${mobilePushCanonicalViewer(viewerUserId)}:$targetId"

internal fun mobilePushConversationNotificationId(
    viewerUserId: String?,
    targetId: String,
): Int = mobilePushDeterministicNotificationId(
    "alook:conv:${mobilePushCanonicalViewer(viewerUserId)}:$targetId",
)

internal fun mobilePushAccountGroupKey(viewerUserId: String?): String =
    "alook:group:v1:${mobilePushCanonicalViewer(viewerUserId)}"

internal fun mobilePushAccountSummaryTag(viewerUserId: String?): String =
    "alook:v3:summary:${mobilePushCanonicalViewer(viewerUserId)}"

internal fun mobilePushAccountSummaryId(viewerUserId: String?): Int =
    mobilePushDeterministicNotificationId(
        "alook:summary:${mobilePushCanonicalViewer(viewerUserId)}",
    )

internal fun mobilePushNotificationAction(packageName: String, notificationId: String): String =
    "$packageName.mobilepush.notification.$notificationId"

internal fun mobilePushPresentationScript(route: MobilePushRoute): String? {
    val viewer = route.viewerUserId ?: return null
    if (!validMobilePushTargetId(viewer) || !validMobilePushTargetId(route.targetId)) return null
    val identity = "{\"viewerUserId\":\"$viewer\",\"targetId\":\"${route.targetId}\"}"
    return "(()=>{try{return window.alookNativeNotificationPresentationV1?.($identity)===true?'suppress':'present'}catch{return 'present'}})()"
}

internal fun mobilePushPresentationResultSuppresses(rawResult: String?): Boolean =
    rawResult == "\"suppress\"" || rawResult == "suppress"

internal fun mobilePushNotificationContent(
    data: Map<String, String>,
    fallbackTitle: String?,
    fallbackBody: String?,
): Pair<String, String>? {
    val title = data["title"]?.takeIf { it.isNotBlank() }
        ?: fallbackTitle?.takeIf { it.isNotBlank() }
    val body = data["body"]?.takeIf { it.isNotBlank() }
        ?: fallbackBody?.takeIf { it.isNotBlank() }
    if (title == null && body == null) return null
    return (title ?: "Alook") to (body ?: "New message")
}

internal fun mobilePushCanEvaluateForegroundPresentation(
    isResumed: Boolean,
    isFinishing: Boolean,
    isDestroyed: Boolean,
): Boolean = isResumed && !isFinishing && !isDestroyed

internal fun validMobilePushTargetKind(value: String): Boolean =
    value == "dm" || value == "server"

internal fun validMobilePushDeepLinkPath(value: String): Boolean {
    if (
        value.isEmpty()
        || value.length > 300
        || value.contains("..")
        || value.contains("//")
        || value.contains('|')
        || value.contains('#')
    ) {
        return false
    }
    if (value.any { it.isWhitespace() || it.isISOControl() }) return false
    val qIdx = value.indexOf('?')
    val path = if (qIdx >= 0) value.substring(0, qIdx) else value
    val query = if (qIdx >= 0) value.substring(qIdx + 1) else null
    if (path == "/c/me") {
        if (query == null || !query.startsWith("panel=")) return false
        return query.removePrefix("panel=") in MOBILE_PUSH_ALLOWED_PANEL_IDS
    }
    if (query != null) {
        if (!query.startsWith("seq=")) return false
        if (parseMobilePushPositiveSeq(query.removePrefix("seq=")) == null) return false
    }
    if (path == "/c/me/bots") return true
    if (path.startsWith("/c/me/")) {
        return validMobilePushTargetId(path.removePrefix("/c/me/"))
    }
    if (path.startsWith("/c/channels/")) {
        val rest = path.removePrefix("/c/channels/")
        val slash = rest.indexOf('/')
        if (slash <= 0 || slash != rest.lastIndexOf('/')) return false
        val serverId = rest.substring(0, slash)
        val channelId = rest.substring(slash + 1)
        return validMobilePushTargetId(serverId) && validMobilePushTargetId(channelId)
    }
    return false
}

internal fun mobilePushPendingQueueDecode(
    raw: String?,
    nowMs: Long,
): PendingQueueDecodeResult {
    if (raw.isNullOrEmpty()) return PendingQueueDecodeResult(emptyList(), false)
    val live = mutableListOf<PendingMobilePushActivation>()
    var pruned = false
    for (line in raw.lineSequence()) {
        if (line.isEmpty()) continue
        val parts = line.split('|')
        if (parts.size !in 7..9) {
            pruned = true
            continue
        }
        val savedAtMs = parseMobilePushPositiveSeq(parts[6])
        val targetKind = if (parts.size >= 8) parts[7].ifEmpty { null } else null
        val deepLinkPath = if (parts.size == 9) parts[8].ifEmpty { null } else null
        val route = MobilePushRoute.create(
            parts[0],
            parts[1],
            parts[2],
            parts[3].ifEmpty { null },
            parts[4].ifEmpty { null },
            parts[5].ifEmpty { null },
            targetKind,
            deepLinkPath,
        )
        if (route == null || savedAtMs == null || !mobilePushActivationIsFresh(savedAtMs, nowMs)) {
            pruned = true
            continue
        }
        live += PendingMobilePushActivation(route, savedAtMs)
    }
    val bounded = live.takeLast(MOBILE_PUSH_MAX_PENDING_ACTIVATIONS)
    return PendingQueueDecodeResult(bounded, pruned || bounded.size != live.size)
}

internal fun mobilePushPendingQueueEncode(
    entries: List<PendingMobilePushActivation>,
): String =
    entries.takeLast(MOBILE_PUSH_MAX_PENDING_ACTIVATIONS)
        .joinToString("\n") { entry ->
            val route = entry.route
            val fields = mutableListOf(
                route.notificationId,
                route.messageId,
                route.targetId,
                route.viewerUserId.orEmpty(),
                route.serverId.orEmpty(),
                route.seq?.toString().orEmpty(),
                entry.savedAtMs.toString(),
                route.targetKind.orEmpty(),
            )
            if (route.deepLinkPath != null) {
                fields += route.deepLinkPath
            }
            fields.joinToString("|")
        }

internal fun mobilePushPendingQueueEnqueue(
    current: List<PendingMobilePushActivation>,
    route: MobilePushRoute,
    savedAtMs: Long,
): List<PendingMobilePushActivation> {
    val nextEntry = PendingMobilePushActivation(route, savedAtMs)
    val filtered = current.filterNot { it.route.notificationId == route.notificationId }
    return (filtered + nextEntry).takeLast(MOBILE_PUSH_MAX_PENDING_ACTIVATIONS)
}

internal fun mobilePushPendingQueuePeekNewest(
    entries: List<PendingMobilePushActivation>,
): MobilePushRoute? {
    var newest: PendingMobilePushActivation? = null
    for (entry in entries) {
        if (newest == null || entry.savedAtMs >= newest.savedAtMs) {
            newest = entry
        }
    }
    return newest?.route
}

internal fun mobilePushPendingQueueAck(
    current: List<PendingMobilePushActivation>,
    notificationId: String,
): List<PendingMobilePushActivation> =
    current.filterNot { it.route.notificationId == notificationId.lowercase() }

internal fun mobilePushPendingQueueClearViewer(
    current: List<PendingMobilePushActivation>,
    viewerUserId: String,
): List<PendingMobilePushActivation> =
    current.filterNot { it.route.viewerUserId == viewerUserId }

internal fun mobilePushLaunchIntentAuthorized(
    packageName: String,
    action: String?,
    expectedSecret: String,
    providedSecret: String?,
    route: MobilePushRoute,
    componentMatchesLauncher: Boolean = false,
): Boolean {
    if (action == MOBILE_PUSH_SYSTEM_TRAY_ACTION) return true
    if (action == null) return componentMatchesLauncher
    if (action != mobilePushNotificationAction(packageName, route.notificationId)) return false
    if (providedSecret.isNullOrEmpty() || expectedSecret.isEmpty()) return false
    return MessageDigest.isEqual(
        expectedSecret.toByteArray(Charsets.UTF_8),
        providedSecret.toByteArray(Charsets.UTF_8),
    )
}

data class MobilePushNotificationTag(
    val viewerUserId: String,
    val targetId: String,
    val notificationId: String,
)

internal sealed class ParsedMobilePushTag {
    data class Conversation(
        val viewerUserId: String,
        val targetId: String,
    ) : ParsedMobilePushTag()

    data class Summary(val viewerUserId: String) : ParsedMobilePushTag()

    data class MessageV2(
        val viewerUserId: String,
        val targetId: String,
        val notificationId: String,
    ) : ParsedMobilePushTag()
}

internal fun mobilePushNotificationTag(
    viewerUserId: String,
    targetId: String,
    notificationId: String,
): String = "alook:v2:$viewerUserId:$targetId:$notificationId"

internal fun validMobilePushTargetId(value: String): Boolean =
    Regex("^[A-Za-z0-9_-]{1,128}$").matches(value)

internal fun parseMobilePushNotificationTag(value: String?): MobilePushNotificationTag? {
    if (value == null) return null
    val parts = value.split(':')
    if (parts.size != 5 || parts[0] != "alook" || parts[1] != "v2") return null
    val route = MobilePushRoute.create(parts[4], "message", parts[3], parts[2]) ?: return null
    return MobilePushNotificationTag(
        route.viewerUserId ?: return null,
        route.targetId,
        route.notificationId,
    )
}

internal fun parseAnyMobilePushNotificationTag(value: String?): ParsedMobilePushTag? {
    if (value == null) return null
    val parts = value.split(':')
    if (parts.size == 5 && parts[0] == "alook" && parts[1] == "v3" && parts[2] == "conv") {
        val viewer = parts[3]
        val target = parts[4]
        if (!validMobilePushTargetId(viewer) || !validMobilePushTargetId(target)) return null
        return ParsedMobilePushTag.Conversation(viewer, target)
    }
    if (parts.size == 4 && parts[0] == "alook" && parts[1] == "v3" && parts[2] == "summary") {
        val viewer = parts[3]
        if (!validMobilePushTargetId(viewer)) return null
        return ParsedMobilePushTag.Summary(viewer)
    }
    val v2 = parseMobilePushNotificationTag(value) ?: return null
    return ParsedMobilePushTag.MessageV2(v2.viewerUserId, v2.targetId, v2.notificationId)
}

internal fun mobilePushNotificationTagIsSummary(value: String?): Boolean =
    parseAnyMobilePushNotificationTag(value) is ParsedMobilePushTag.Summary

internal fun mobilePushNotificationTagMatchesConversation(
    value: String?,
    viewerUserId: String,
    targetId: String,
): Boolean {
    if (!validMobilePushTargetId(viewerUserId) || !validMobilePushTargetId(targetId)) return false
    return when (val parsed = parseAnyMobilePushNotificationTag(value)) {
        is ParsedMobilePushTag.Conversation ->
            parsed.viewerUserId == viewerUserId && parsed.targetId == targetId
        is ParsedMobilePushTag.MessageV2 ->
            parsed.viewerUserId == viewerUserId && parsed.targetId == targetId
        else -> false
    }
}

internal fun mobilePushNotificationTagMatchesViewer(
    value: String?,
    viewerUserId: String,
): Boolean {
    if (!validMobilePushTargetId(viewerUserId)) return false
    return when (val parsed = parseAnyMobilePushNotificationTag(value)) {
        is ParsedMobilePushTag.Conversation -> parsed.viewerUserId == viewerUserId
        is ParsedMobilePushTag.Summary -> parsed.viewerUserId == viewerUserId
        is ParsedMobilePushTag.MessageV2 -> parsed.viewerUserId == viewerUserId
        null -> false
    }
}

private fun legacyMobilePushNotificationId(value: String?): String? {
    if (value == null) return null
    val parts = value.split(':')
    if (parts.size != 3 || parts[0] != "alook" || !validMobilePushTargetId(parts[1])) return null
    return MobilePushRoute.create(parts[2], "message", parts[1])?.notificationId
}

internal fun mobilePushNotificationTagMatchesNotification(
    value: String?,
    notificationId: String,
): Boolean {
    val expected = MobilePushRoute.create(notificationId, "message", "target")?.notificationId
        ?: return false
    if (value == expected) return true
    return parseMobilePushNotificationTag(value)?.notificationId == expected
        || legacyMobilePushNotificationId(value) == expected
}

internal fun parseMobilePushPositiveSeq(value: String?): Long? {
    if (value == null || !Regex("^[1-9]\\d*$").matches(value)) return null
    return value.toLongOrNull()?.takeIf { it > 0L }
}

data class MobilePushRoute(
    val notificationId: String,
    val messageId: String,
    val targetId: String,
    val viewerUserId: String? = null,
    val serverId: String? = null,
    val seq: Long? = null,
    val targetKind: String? = null,
    val deepLinkPath: String? = null,
) {
    companion object {
        fun create(
            notificationId: String?,
            messageId: String?,
            targetId: String?,
            viewerUserId: String? = null,
            serverId: String? = null,
            seqRaw: String? = null,
            targetKind: String? = null,
            deepLinkPath: String? = null,
        ): MobilePushRoute? {
            if (notificationId == null || messageId == null || targetId == null) return null
            val canonicalNotificationId = try {
                UUID.fromString(notificationId).toString()
            } catch (_: IllegalArgumentException) {
                return null
            }
            if (canonicalNotificationId != notificationId.lowercase()) return null
            if (!validMobilePushTargetId(messageId) || !validMobilePushTargetId(targetId)) return null
            if (viewerUserId != null && !validMobilePushTargetId(viewerUserId)) return null
            if (serverId != null && !validMobilePushTargetId(serverId)) return null
            if (targetKind != null && !validMobilePushTargetKind(targetKind)) return null
            if (targetKind == "dm" && serverId != null) return null
            if (deepLinkPath != null && !validMobilePushDeepLinkPath(deepLinkPath)) return null
            val parsedSeq = if (seqRaw != null) parseMobilePushPositiveSeq(seqRaw) ?: return null else null
            return MobilePushRoute(
                canonicalNotificationId,
                messageId,
                targetId,
                viewerUserId,
                serverId,
                parsedSeq,
                targetKind,
                deepLinkPath,
            )
        }

        fun fromMap(values: Map<String, String>): MobilePushRoute? = create(
            values["notificationId"],
            values["messageId"],
            values["targetId"],
            values["viewerUserId"],
            values["serverId"],
            values["seq"],
            values["targetKind"],
            values["deepLinkPath"],
        )
    }
}
