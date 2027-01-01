package ai.alook.plugin.mobilepush

import com.fasterxml.jackson.databind.ObjectMapper

internal const val MAX_CONVERSATION_MESSAGES = 6
internal const val LATEST_MESSAGE_PREVIEW_MAX_CHARS = 80
internal const val OLDER_MESSAGE_PREVIEW_MAX_CHARS = 64
internal const val MAX_SUMMARY_CONVERSATION_LINES = 5

internal const val EXTRA_NOTIFICATION_STACKED_MESSAGES = "alookStackedMessages"
internal const val EXTRA_NOTIFICATION_CONVERSATION_TITLE = "alookConversationTitle"
internal const val EXTRA_NOTIFICATION_CAN_DIRECT_REPLY = "alookCanDirectReply"

private val STACKED_WHITESPACE_REGEX = Regex("\\s+")
private val STACKED_MAPPER = ObjectMapper()

internal data class StackedPushMessage(
    val notificationId: String,
    val messageId: String,
    val seq: Long? = null,
    val senderId: String? = null,
    val senderName: String,
    val text: String,
    val timestampMs: Long,
    val isSelf: Boolean = false,
    val deepLinkPath: String? = null,
    val canDirectReply: Boolean? = null,
    val signMeta: DirectReplySignMeta? = null,
)

internal data class ActiveConversationSummaryLine(
    val viewerUserId: String,
    val targetId: String,
    val title: String,
    val latestText: String,
    val messageCount: Int,
    val latestTimestampMs: Long,
)

internal data class AccountSummaryDecision(
    val shouldShow: Boolean,
    val conversationCount: Int,
    val totalMessageCount: Int,
    val lines: List<String>,
)

internal fun stripDuplicateSenderPrefix(body: String, senderName: String): String {
    val cleaned = body.replace(STACKED_WHITESPACE_REGEX, " ").trim()
    val cleanSender = senderName.replace(STACKED_WHITESPACE_REGEX, " ").trim()
    if (cleaned.isEmpty() || cleanSender.isEmpty()) return cleaned
    if (!cleaned.startsWith(cleanSender)) return cleaned
    val rest = cleaned.substring(cleanSender.length)
    if (!rest.startsWith(":")) return cleaned
    val stripped = rest.substring(1).trimStart()
    return stripped.ifEmpty { cleaned }
}

internal fun clampPushPreviewText(raw: String, maxChars: Int): String {
    val cleaned = raw.replace(STACKED_WHITESPACE_REGEX, " ").trim()
    if (cleaned.isEmpty() || maxChars <= 0) return ""
    if (cleaned.length <= maxChars) return cleaned
    val budget = (maxChars - 1).coerceAtLeast(1)
    val sliced = cleaned.substring(0, budget)
    val lastSpace = sliced.lastIndexOf(' ')
    val clipped = if (lastSpace >= (budget * 55) / 100) sliced.substring(0, lastSpace) else sliced
    return "${clipped.trimEnd()}…"
}

internal fun formatStackedMessageText(entries: List<StackedPushMessage>, index: Int): String {
    val entry = entries[index]
    val cap = if (index == entries.lastIndex) {
        LATEST_MESSAGE_PREVIEW_MAX_CHARS
    } else {
        OLDER_MESSAGE_PREVIEW_MAX_CHARS
    }
    return clampPushPreviewText(entry.text, cap)
}

internal fun shouldUseBigPictureForConversation(
    hasMediaThumb: Boolean,
    stackedCount: Int,
    suppressForSignedReply: Boolean = false,
): Boolean = hasMediaThumb && stackedCount == 1 && !suppressForSignedReply

internal fun shouldEnableDirectReply(
    isRichMessage: Boolean,
    payloadCanDirectReply: String?,
    hasDirectReplyToken: Boolean,
    requiresOwnerSig: Boolean = false,
    canSignOwnerAuth: Boolean = true,
): Boolean = isRichMessage
    && payloadCanDirectReply == "true"
    && hasDirectReplyToken
    && (!requiresOwnerSig || canSignOwnerAuth)

internal fun resolveStackedCanDirectReply(
    entries: List<StackedPushMessage>,
    hasDirectReplyToken: Boolean,
    fallbackCanDirectReply: Boolean,
): Boolean {
    if (!hasDirectReplyToken) return false
    val latestInbound = entries.lastOrNull { !it.isSelf } ?: return false
    return latestInbound.canDirectReply ?: fallbackCanDirectReply
}

internal fun mergeStackedPushMessage(
    existing: List<StackedPushMessage>,
    incoming: StackedPushMessage,
    maxEntries: Int = MAX_CONVERSATION_MESSAGES,
): List<StackedPushMessage> {
    val duplicate = existing.any { entry ->
        entry.notificationId.equals(incoming.notificationId, ignoreCase = true)
            || entry.messageId == incoming.messageId
            || (incoming.seq != null && incoming.seq > 0L && entry.seq == incoming.seq)
    }
    if (duplicate) return existing
    val combined = (existing + incoming).withIndex().sortedWith { a, b ->
        val seqA = a.value.seq?.takeIf { it > 0L }
        val seqB = b.value.seq?.takeIf { it > 0L }
        val cmp = when {
            seqA != null && seqB != null -> seqA.compareTo(seqB)
            else -> a.value.timestampMs.compareTo(b.value.timestampMs)
        }
        if (cmp != 0) cmp else a.index.compareTo(b.index)
    }.map { it.value }
    return combined.takeLast(maxEntries.coerceAtLeast(1))
}

internal fun pruneStackedMessagesForDismissal(
    entries: List<StackedPushMessage>,
    dismissal: MobilePushDismissal,
): List<StackedPushMessage> {
    val readThroughSeq = dismissal.readThroughSeq
    if (dismissal.targetId != null && readThroughSeq != null && readThroughSeq > 0L) {
        return entries.filter { entry ->
            val seq = entry.seq?.takeIf { it > 0L }
            if (seq != null) seq > readThroughSeq else entry.timestampMs > dismissal.issuedAtMs
        }
    }
    return entries.filter { it.timestampMs > dismissal.issuedAtMs }
}

internal fun pruneStackedMessagesByNotificationId(
    entries: List<StackedPushMessage>,
    notificationId: String,
): List<StackedPushMessage> =
    entries.filterNot { it.notificationId.equals(notificationId, ignoreCase = true) }

internal fun rebuildRouteFromStackedMessages(
    remaining: List<StackedPushMessage>,
    targetId: String,
    viewerUserId: String?,
    serverId: String?,
    targetKind: String?,
): MobilePushRoute? {
    val newest = remaining.lastOrNull() ?: return null
    return MobilePushRoute.create(
        notificationId = newest.notificationId,
        messageId = newest.messageId,
        targetId = targetId,
        viewerUserId = viewerUserId,
        serverId = serverId,
        seqRaw = newest.seq?.takeIf { it > 0L }?.toString(),
        targetKind = targetKind,
        deepLinkPath = newest.deepLinkPath,
    )
}

internal fun decideAccountSummary(
    conversations: List<ActiveConversationSummaryLine>,
): AccountSummaryDecision {
    val totalMessages = conversations.sumOf { it.messageCount.coerceAtLeast(1) }
    if (conversations.size < 2) {
        return AccountSummaryDecision(false, conversations.size, totalMessages, emptyList())
    }
    val lines = conversations
        .sortedByDescending { it.latestTimestampMs }
        .take(MAX_SUMMARY_CONVERSATION_LINES)
        .map { conv ->
            val cleanTitle = clampPushPreviewText(conv.title, 32).ifEmpty { "Alook" }
            val cleanPreview = clampPushPreviewText(conv.latestText, OLDER_MESSAGE_PREVIEW_MAX_CHARS)
            if (cleanPreview.isEmpty()) cleanTitle else "$cleanTitle: $cleanPreview"
        }
    return AccountSummaryDecision(true, conversations.size, totalMessages, lines)
}

internal fun encodeStackedPushMessages(entries: List<StackedPushMessage>): String {
    val bounded = entries.takeLast(MAX_CONVERSATION_MESSAGES).map { e ->
        buildMap<String, Any> {
            put("nid", e.notificationId)
            put("mid", e.messageId)
            e.seq?.takeIf { it > 0L }?.let { put("seq", it) }
            e.senderId?.takeIf(::validMobilePushTargetId)?.let { put("sid", it) }
            put("sn", e.senderName)
            put("txt", e.text)
            put("ts", e.timestampMs)
            if (e.isSelf) put("self", true)
            e.deepLinkPath?.takeIf(::validMobilePushDeepLinkPath)?.let { put("dl", it) }
            e.canDirectReply?.let { put("dr", it) }
            e.signMeta?.let { put("sm", it) }
        }
    }
    return STACKED_MAPPER.writeValueAsString(bounded)
}

internal fun decodeStackedPushMessages(raw: String?): List<StackedPushMessage> {
    if (raw.isNullOrBlank()) return emptyList()
    val tree = runCatching { STACKED_MAPPER.readTree(raw) }.getOrNull()?.takeIf { it.isArray }
        ?: return emptyList()
    return tree.mapNotNull { node ->
        val nid = node.path("nid").asText("")
        val mid = node.path("mid").asText("")
        if (MobilePushRoute.create(nid, mid, "target") == null) return@mapNotNull null
        val seq = node.get("seq")?.asLong(-1L)?.takeIf { it > 0L }
        val sid = node.get("sid")?.takeIf { it.isTextual }?.asText()?.takeIf(::validMobilePushTargetId)
        val sn = node.path("sn").asText("").trim().ifEmpty { "Alook" }
        val txt = node.path("txt").asText("")
        val ts = node.path("ts").asLong(-1L).takeIf { it > 0L } ?: return@mapNotNull null
        val self = node.path("self").asBoolean(false)
        val dl = node.get("dl")?.takeIf { it.isTextual }?.asText()?.takeIf(::validMobilePushDeepLinkPath)
        val dr = node.get("dr")?.takeIf { it.isBoolean }?.asBoolean()
        val sm = node.get("sm")?.takeIf { it.isObject }
            ?.let { runCatching { STACKED_MAPPER.treeToValue(it, DirectReplySignMeta::class.java) }.getOrNull() }
        StackedPushMessage(nid, mid, seq, sid, sn, txt, ts, self, dl, dr, sm)
    }.takeLast(MAX_CONVERSATION_MESSAGES)
}
