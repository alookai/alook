package ai.alook.plugin.mobilepush

internal const val MOBILE_PUSH_DISMISSAL_LEDGER_TTL_MS = 24L * 60L * 60L * 1000L
internal const val MOBILE_PUSH_DISMISSAL_LEDGER_MAX_ENTRIES = 256

internal const val EXTRA_NOTIFICATION_VIEWER_USER_ID = "alookViewerUserId"
internal const val EXTRA_NOTIFICATION_TARGET_ID = "alookTargetId"
internal const val EXTRA_NOTIFICATION_TARGET_KIND = "alookTargetKind"
internal const val EXTRA_NOTIFICATION_SERVER_ID = "alookServerId"
internal const val EXTRA_NOTIFICATION_SEQ = "alookSeq"

internal fun validMobilePushDismissScope(value: String): Boolean =
    value == "dm" || value == "server" || value == "all"

data class MobilePushDismissal(
    val viewerUserId: String,
    val targetId: String? = null,
    val scope: String? = null,
    val readThroughSeq: Long? = null,
    val issuedAtMs: Long,
) {
    companion object {
        fun fromMap(values: Map<String, String>, fallbackNowMs: Long): MobilePushDismissal? {
            if (values["kind"] != "dismiss") return null
            val viewerUserId = values["viewerUserId"]?.takeIf(::validMobilePushTargetId) ?: return null
            val targetId = values["targetId"]?.takeIf { it.isNotEmpty() }
            if (targetId != null && !validMobilePushTargetId(targetId)) return null
            val scope = values["scope"]?.takeIf { it.isNotEmpty() }
            if (scope != null && !validMobilePushDismissScope(scope)) return null
            if (targetId == null && scope == null) return null
            val readThroughSeq = values["readThroughSeq"]?.takeIf { it.isNotEmpty() }?.let {
                parseMobilePushPositiveSeq(it) ?: return null
            }
            val issuedAtMs = values["issuedAtMs"]?.takeIf { it.isNotEmpty() }?.let {
                parseMobilePushPositiveSeq(it) ?: return null
            } ?: fallbackNowMs.takeIf { it > 0L } ?: return null
            return MobilePushDismissal(viewerUserId, targetId, scope, readThroughSeq, issuedAtMs)
        }
    }
}

internal data class PushDismissalLedgerEntry(
    val viewerUserId: String,
    val targetId: String,
    val watermarkSeq: Long,
    val updatedAtMs: Long,
)

internal data class PushDismissalLedgerDecodeResult(
    val live: List<PushDismissalLedgerEntry>,
    val pruned: Boolean,
)

internal fun pushDismissalLedgerIsFresh(updatedAtMs: Long, nowMs: Long): Boolean =
    updatedAtMs > 0L && nowMs >= updatedAtMs && (nowMs - updatedAtMs) <= MOBILE_PUSH_DISMISSAL_LEDGER_TTL_MS

internal fun pushDismissalLedgerDecode(raw: String?, nowMs: Long): PushDismissalLedgerDecodeResult {
    if (raw.isNullOrEmpty()) return PushDismissalLedgerDecodeResult(emptyList(), false)
    val byKey = LinkedHashMap<String, PushDismissalLedgerEntry>()
    var pruned = false
    for (line in raw.lineSequence()) {
        if (line.isEmpty()) continue
        val parts = line.split('|')
        val seq = parts.getOrNull(2)?.let(::parseMobilePushPositiveSeq)
        val updatedAtMs = parts.getOrNull(3)?.let(::parseMobilePushPositiveSeq)
        if (parts.size != 4 || !validMobilePushTargetId(parts[0]) || !validMobilePushTargetId(parts[1])
            || seq == null || updatedAtMs == null || !pushDismissalLedgerIsFresh(updatedAtMs, nowMs)
        ) {
            pruned = true
            continue
        }
        val key = "${parts[0]}:${parts[1]}"
        val prev = byKey.remove(key)
        if (prev != null) pruned = true
        byKey[key] = PushDismissalLedgerEntry(
            parts[0], parts[1],
            maxOf(prev?.watermarkSeq ?: 0L, seq),
            maxOf(prev?.updatedAtMs ?: 0L, updatedAtMs),
        )
    }
    val sorted = byKey.values.sortedBy { it.updatedAtMs }
    val bounded = sorted.takeLast(MOBILE_PUSH_DISMISSAL_LEDGER_MAX_ENTRIES)
    return PushDismissalLedgerDecodeResult(bounded, pruned || bounded.size != sorted.size)
}

internal fun pushDismissalLedgerEncode(entries: List<PushDismissalLedgerEntry>): String =
    entries.sortedBy { it.updatedAtMs }
        .takeLast(MOBILE_PUSH_DISMISSAL_LEDGER_MAX_ENTRIES)
        .joinToString("\n") { "${it.viewerUserId}|${it.targetId}|${it.watermarkSeq}|${it.updatedAtMs}" }

internal fun pushDismissalLedgerRecord(
    current: List<PushDismissalLedgerEntry>,
    dismissal: MobilePushDismissal,
    nowMs: Long,
): List<PushDismissalLedgerEntry> {
    val targetId = dismissal.targetId ?: return current
    val seq = dismissal.readThroughSeq ?: return current
    val next = current.toMutableList()
    val idx = next.indexOfFirst { it.viewerUserId == dismissal.viewerUserId && it.targetId == targetId }
    val prev = if (idx >= 0) next.removeAt(idx) else null
    next += PushDismissalLedgerEntry(
        dismissal.viewerUserId, targetId,
        maxOf(prev?.watermarkSeq ?: 0L, seq),
        maxOf(prev?.updatedAtMs ?: 0L, nowMs),
    )
    return next.sortedBy { it.updatedAtMs }.takeLast(MOBILE_PUSH_DISMISSAL_LEDGER_MAX_ENTRIES)
}

internal fun pushDismissalLedgerClearViewer(
    current: List<PushDismissalLedgerEntry>,
    viewerUserId: String,
): List<PushDismissalLedgerEntry> = current.filterNot { it.viewerUserId == viewerUserId }

internal fun pushDismissalLedgerShouldSuppressAlert(
    entries: List<PushDismissalLedgerEntry>,
    route: MobilePushRoute,
    nowMs: Long,
): Boolean {
    val viewer = route.viewerUserId ?: return false
    val seq = route.seq ?: return false
    val match = entries.firstOrNull { it.viewerUserId == viewer && it.targetId == route.targetId } ?: return false
    return pushDismissalLedgerIsFresh(match.updatedAtMs, nowMs) && seq <= match.watermarkSeq
}

internal enum class ConversationDismissAction {
    IGNORE,
    REPOST_PRUNED,
    CANCEL,
}

internal fun mobilePushNotificationShouldCancelForDismissal(
    tag: String?,
    extrasSeq: Long?,
    extrasTargetKind: String?,
    extrasServerId: String?,
    postTimeMs: Long,
    dismissal: MobilePushDismissal,
): Boolean {
    val parsed = parseAnyMobilePushNotificationTag(tag) ?: return false
    val (viewerUserId, targetId) = when (parsed) {
        is ParsedMobilePushTag.Conversation -> parsed.viewerUserId to parsed.targetId
        is ParsedMobilePushTag.MessageV2 -> parsed.viewerUserId to parsed.targetId
        is ParsedMobilePushTag.Summary -> return false
    }
    if (viewerUserId != dismissal.viewerUserId) return false
    if (dismissal.targetId != null) {
        if (targetId != dismissal.targetId) return false
        val readThroughSeq = dismissal.readThroughSeq
        if (readThroughSeq != null && extrasSeq != null && extrasSeq > 0L) return extrasSeq <= readThroughSeq
        return postTimeMs <= dismissal.issuedAtMs
    }
    val scopeMatches = when (dismissal.scope) {
        "all" -> true
        "dm" -> extrasTargetKind == "dm" || (extrasTargetKind == null && extrasServerId == null)
        "server" -> extrasTargetKind == "server" || extrasServerId != null
        else -> false
    }
    return scopeMatches && postTimeMs <= dismissal.issuedAtMs
}

internal fun decideConversationDismissAction(
    tag: String?,
    stackedEntries: List<StackedPushMessage>,
    extrasSeq: Long?,
    extrasTargetKind: String?,
    extrasServerId: String?,
    postTimeMs: Long,
    dismissal: MobilePushDismissal,
): ConversationDismissAction {
    val parsed = parseAnyMobilePushNotificationTag(tag) ?: return ConversationDismissAction.IGNORE
    if (parsed is ParsedMobilePushTag.Summary) return ConversationDismissAction.IGNORE
    val (viewerUserId, targetId) = when (parsed) {
        is ParsedMobilePushTag.Conversation -> parsed.viewerUserId to parsed.targetId
        is ParsedMobilePushTag.MessageV2 -> parsed.viewerUserId to parsed.targetId
        is ParsedMobilePushTag.Summary -> return ConversationDismissAction.IGNORE
    }
    if (viewerUserId != dismissal.viewerUserId) return ConversationDismissAction.IGNORE
    if (dismissal.targetId != null && targetId != dismissal.targetId) {
        return ConversationDismissAction.IGNORE
    }
    if (dismissal.targetId == null) {
        val scopeMatches = when (dismissal.scope) {
            "all" -> true
            "dm" -> extrasTargetKind == "dm" || (extrasTargetKind == null && extrasServerId == null)
            "server" -> extrasTargetKind == "server" || extrasServerId != null
            else -> false
        }
        if (!scopeMatches) return ConversationDismissAction.IGNORE
    }
    if (stackedEntries.isEmpty()) {
        return if (mobilePushNotificationShouldCancelForDismissal(
                tag, extrasSeq, extrasTargetKind, extrasServerId, postTimeMs, dismissal,
            )
        ) {
            ConversationDismissAction.CANCEL
        } else {
            ConversationDismissAction.IGNORE
        }
    }
    val remaining = pruneStackedMessagesForDismissal(stackedEntries, dismissal)
    return when {
        remaining.isEmpty() -> ConversationDismissAction.CANCEL
        remaining.size < stackedEntries.size -> ConversationDismissAction.REPOST_PRUNED
        else -> ConversationDismissAction.IGNORE
    }
}
