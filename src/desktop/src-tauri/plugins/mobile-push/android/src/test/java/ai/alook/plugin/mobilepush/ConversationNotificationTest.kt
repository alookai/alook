package ai.alook.plugin.mobilepush

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ConversationNotificationTest {
    private fun uuidFor(index: Int): String =
        "%08x-5d7f-4a26-8e0e-3ddd1154f71e".format(index + 1)

    private fun entry(
        index: Int,
        seq: Long? = index.toLong(),
        senderName: String = "Alice",
        text: String = "Message $index",
        timestampMs: Long = 1_700_000_000_000L + index * 1_000L,
        isSelf: Boolean = false,
        senderId: String? = "usr_alice",
        deepLinkPath: String? = null,
    ): StackedPushMessage = StackedPushMessage(
        notificationId = uuidFor(index),
        messageId = "msg_$index",
        seq = seq,
        senderId = senderId,
        senderName = senderName,
        text = text,
        timestampMs = timestampMs,
        isSelf = isSelf,
        deepLinkPath = deepLinkPath,
    )

    @Test
    fun derivesDeterministicMultiAccountConversationTagsIdsGroupsAndSummaries() {
        val tagA = mobilePushConversationNotificationTag("viewer_a", "ch_shared")
        val tagB = mobilePushConversationNotificationTag("viewer_b", "ch_shared")
        val idA = mobilePushConversationNotificationId("viewer_a", "ch_shared")
        val idB = mobilePushConversationNotificationId("viewer_b", "ch_shared")

        assertEquals("alook:v3:conv:viewer_a:ch_shared", tagA)
        assertEquals("alook:v3:conv:viewer_b:ch_shared", tagB)
        assertEquals(idA, mobilePushConversationNotificationId("viewer_a", "ch_shared"))
        assertTrue(idA > 0)
        assertTrue(idB > 0)
        assertNotEquals(idA, idB)

        assertEquals("alook:group:v1:viewer_a", mobilePushAccountGroupKey("viewer_a"))
        assertEquals("alook:group:v1:viewer_b", mobilePushAccountGroupKey("viewer_b"))
        assertNotEquals(mobilePushAccountGroupKey("viewer_a"), mobilePushAccountGroupKey("viewer_b"))

        val sumA = mobilePushAccountSummaryTag("viewer_a")
        val sumB = mobilePushAccountSummaryTag("viewer_b")
        assertEquals("alook:v3:summary:viewer_a", sumA)
        assertNotEquals(sumA, sumB)
        assertNotEquals(mobilePushAccountSummaryId("viewer_a"), mobilePushAccountSummaryId("viewer_b"))

        assertEquals(ParsedMobilePushTag.Conversation("viewer_a", "ch_shared"), parseAnyMobilePushNotificationTag(tagA))
        assertEquals(ParsedMobilePushTag.Summary("viewer_a"), parseAnyMobilePushNotificationTag(sumA))
        assertTrue(mobilePushNotificationTagIsSummary(sumA))
        assertFalse(mobilePushNotificationTagIsSummary(tagA))

        for (bad in listOf(
            "alook:v3:conv:../bad:ch_1",
            "alook:v3:conv:viewer_a:../bad",
            "alook:v3:conv:viewer_a",
            "alook:v3:summary:../bad",
            "alook:v3:summary:viewer_a:extra",
            "alook:v4:conv:viewer_a:ch_1",
        )) {
            assertNull("Expected null for $bad", parseAnyMobilePushNotificationTag(bad))
        }
    }

    @Test
    fun stacksMessagesWithDeduplicationChronologicalSortAndSixMessageCap() {
        var stacked = emptyList<StackedPushMessage>()
        for (i in 1..8) {
            stacked = mergeStackedPushMessage(stacked, entry(i, seq = i.toLong()))
        }
        assertEquals(MAX_CONVERSATION_MESSAGES, stacked.size)
        assertEquals(listOf(3L, 4L, 5L, 6L, 7L, 8L), stacked.map { it.seq })

        // Duplicate by notificationId, messageId, or seq is ignored idempotently.
        val dupByNid = entry(99, seq = 99L).copy(notificationId = uuidFor(8))
        val dupByMid = entry(99, seq = 99L).copy(messageId = "msg_7")
        val dupBySeq = entry(99, seq = 6L)
        assertEquals(stacked, mergeStackedPushMessage(stacked, dupByNid))
        assertEquals(stacked, mergeStackedPushMessage(stacked, dupByMid))
        assertEquals(stacked, mergeStackedPushMessage(stacked, dupBySeq))

        // Out-of-order arrival sorts chronologically by seq.
        val outOfOrder = mergeStackedPushMessage(
            listOf(entry(2, seq = 20L, timestampMs = 2000L)),
            entry(1, seq = 10L, timestampMs = 5000L),
        )
        assertEquals(listOf(10L, 20L), outOfOrder.map { it.seq })
    }

    @Test
    fun stripsDuplicateSenderPrefixClampsPreviewAndGuardsBigPicture() {
        assertEquals("Hello team", stripDuplicateSenderPrefix("Alice: Hello team", "Alice"))
        assertEquals("Hello team", stripDuplicateSenderPrefix("Alice:   Hello team", "Alice"))
        assertEquals("Bob: Hello team", stripDuplicateSenderPrefix("Bob: Hello team", "Alice"))
        assertEquals("Alice:", stripDuplicateSenderPrefix("Alice:", "Alice"))
        assertEquals("Plain message", stripDuplicateSenderPrefix("  Plain   message ", "Alice"))

        val longText = "This is a deliberately verbose chat notification body that exceeds eighty characters for testing"
        val entries = listOf(
            entry(1, seq = 1L, text = longText),
            entry(2, seq = 2L, text = longText),
        )
        val olderFormatted = formatStackedMessageText(entries, 0)
        val latestFormatted = formatStackedMessageText(entries, 1)
        assertTrue(olderFormatted.length <= OLDER_MESSAGE_PREVIEW_MAX_CHARS)
        assertTrue(latestFormatted.length <= LATEST_MESSAGE_PREVIEW_MAX_CHARS)
        assertTrue(olderFormatted.endsWith("…"))
        assertTrue(latestFormatted.endsWith("…"))
        assertTrue(latestFormatted.length > olderFormatted.length)

        assertTrue(shouldUseBigPictureForConversation(hasMediaThumb = true, stackedCount = 1))
        assertFalse(shouldUseBigPictureForConversation(hasMediaThumb = true, stackedCount = 2))
        assertFalse(shouldUseBigPictureForConversation(hasMediaThumb = false, stackedCount = 1))
    }

    @Test
    fun postsAccountSummaryAtTwoOrMoreConversationsAndCancelsBelowTwo() {
        val conv1 = ActiveConversationSummaryLine("viewer_a", "dm_1", "Alice", "Hey", 2, 1000L)
        val conv2 = ActiveConversationSummaryLine("viewer_a", "dm_2", "Bob", "Ready?", 3, 2000L)

        val zeroDecision = decideAccountSummary(emptyList())
        assertFalse(zeroDecision.shouldShow)

        val oneDecision = decideAccountSummary(listOf(conv1))
        assertFalse(oneDecision.shouldShow)
        assertEquals(1, oneDecision.conversationCount)
        assertEquals(2, oneDecision.totalMessageCount)

        val twoDecision = decideAccountSummary(listOf(conv1, conv2))
        assertTrue(twoDecision.shouldShow)
        assertEquals(2, twoDecision.conversationCount)
        assertEquals(5, twoDecision.totalMessageCount)
        assertEquals(listOf("Bob: Ready?", "Alice: Hey"), twoDecision.lines)
    }

    @Test
    fun prunesPartialReadAndSingleIdAndRebuildsRouteFromNewestRemainingEntry() {
        val e1 = entry(1, seq = 10L, text = "First")
        val e2 = entry(2, seq = 15L, text = "Second")
        val e3 = entry(3, seq = 20L, text = "Third", deepLinkPath = "/c/channels/srv_1/ch_1?seq=20")
        val stacked = listOf(e1, e2, e3)

        val encoded = encodeStackedPushMessages(stacked)
        assertEquals(stacked, decodeStackedPushMessages(encoded))
        assertTrue(decodeStackedPushMessages("not-json").isEmpty())

        // Partial read through seq=15 leaves only e3 -> rebuilt route points to e3.
        val partialDismiss = MobilePushDismissal("viewer_a", "ch_1", null, 15L, 1_700_000_050_000L)
        val remaining = pruneStackedMessagesForDismissal(stacked, partialDismiss)
        assertEquals(listOf(e3), remaining)
        val rebuilt = rebuildRouteFromStackedMessages(remaining, "ch_1", "viewer_a", "srv_1", "server")
        assertNotNull(rebuilt)
        assertEquals(e3.notificationId, rebuilt!!.notificationId)
        assertEquals(e3.messageId, rebuilt.messageId)
        assertEquals(20L, rebuilt.seq)
        assertEquals("srv_1", rebuilt.serverId)
        assertEquals("/c/channels/srv_1/ch_1?seq=20", rebuilt.deepLinkPath)

        // Single-ID dismissal of e3 leaves [e1, e2] -> rebuilt route shifts to e2 (newest remaining).
        val afterSingleId = pruneStackedMessagesByNotificationId(stacked, e3.notificationId)
        assertEquals(listOf(e1, e2), afterSingleId)
        val rebuiltAfterSingle = rebuildRouteFromStackedMessages(afterSingleId, "ch_1", "viewer_a", "srv_1", "server")
        assertNotNull(rebuiltAfterSingle)
        assertEquals(e2.notificationId, rebuiltAfterSingle!!.notificationId)
        assertEquals(15L, rebuiltAfterSingle.seq)

        // Full read through seq=20 leaves empty list -> null route (cancel).
        val fullDismiss = MobilePushDismissal("viewer_a", "ch_1", null, 20L, 1_700_000_060_000L)
        val noneLeft = pruneStackedMessagesForDismissal(stacked, fullDismiss)
        assertTrue(noneLeft.isEmpty())
        assertNull(rebuildRouteFromStackedMessages(noneLeft, "ch_1", "viewer_a", "srv_1", "server"))
    }

    @Test
    fun disablesSystemGeneratedContextualActionsViaSharedPolicyHelper() {
        assertFalse(ALOOK_ALLOW_SYSTEM_GENERATED_CONTEXTUAL_ACTIONS)

        val recorded = mutableListOf<Boolean>()
        val fakeBuilder = Any()
        val configured = applyAlookNotificationPolicy(fakeBuilder) { builder, allow ->
            recorded.add(allow)
            builder
        }
        assertEquals(fakeBuilder, configured)
        assertEquals(listOf(false), recorded)
    }

    @Test
    fun enablesDirectReplyOnlyWhenRichPayloadAllowsItAndTokenExists() {
        assertTrue(shouldEnableDirectReply(isRichMessage = true, payloadCanDirectReply = "true", hasDirectReplyToken = true))
        assertFalse(shouldEnableDirectReply(isRichMessage = true, payloadCanDirectReply = "false", hasDirectReplyToken = true))
        assertFalse(shouldEnableDirectReply(isRichMessage = true, payloadCanDirectReply = null, hasDirectReplyToken = true))
        assertFalse(shouldEnableDirectReply(isRichMessage = false, payloadCanDirectReply = "true", hasDirectReplyToken = true))
        assertFalse(shouldEnableDirectReply(isRichMessage = true, payloadCanDirectReply = "true", hasDirectReplyToken = false))
    }

    @Test
    fun tracksDirectReplyByNewestMessageSoLateOlderHumanFcmCannotReenableReplyOverNewerBot() {
        val newerBot = entry(2, seq = 20L, senderName = "Elwira", text = "Done", timestampMs = 2000L)
            .copy(canDirectReply = false)
        val olderHuman = entry(1, seq = 10L, senderName = "Alice", text = "Earlier", timestampMs = 5000L)
            .copy(canDirectReply = true)

        // Newer own-bot message arrives first, late older human message arrives second.
        val merged = mergeStackedPushMessage(listOf(newerBot), olderHuman)
        assertEquals(listOf(10L, 20L), merged.map { it.seq })
        assertEquals(merged, decodeStackedPushMessages(encodeStackedPushMessages(merged)))
        assertFalse(
            resolveStackedCanDirectReply(
                entries = merged,
                hasDirectReplyToken = true,
                fallbackCanDirectReply = true,
            ),
        )

        // Pruning the newer bot message restores direct-reply from the remaining human message.
        val afterPrune = pruneStackedMessagesByNotificationId(merged, newerBot.notificationId)
        assertTrue(
            resolveStackedCanDirectReply(
                entries = afterPrune,
                hasDirectReplyToken = true,
                fallbackCanDirectReply = false,
            ),
        )

        // Missing token always disables direct-reply; legacy entries without dr fall back cleanly.
        assertFalse(resolveStackedCanDirectReply(afterPrune, hasDirectReplyToken = false, fallbackCanDirectReply = true))
        val legacyEntry = entry(3, seq = 30L)
        assertTrue(resolveStackedCanDirectReply(listOf(legacyEntry), hasDirectReplyToken = true, fallbackCanDirectReply = true))
        assertFalse(resolveStackedCanDirectReply(listOf(legacyEntry), hasDirectReplyToken = true, fallbackCanDirectReply = false))
    }
}
