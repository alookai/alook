package ai.alook.plugin.mobilepush

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PushDismissalLedgerTest {
    @Test
    fun parsesSingleConversationAndScopedDismissPayloadsStrictly() {
        val t0 = 1_700_000_000_000L
        val single = MobilePushDismissal.fromMap(
            mapOf(
                "kind" to "dismiss",
                "viewerUserId" to "viewer_1",
                "targetId" to "dm_1",
                "readThroughSeq" to "15",
                "issuedAtMs" to t0.toString(),
            ),
            t0,
        )
        assertEquals(MobilePushDismissal("viewer_1", "dm_1", null, 15L, t0), single)

        val scoped = MobilePushDismissal.fromMap(
            mapOf("kind" to "dismiss", "viewerUserId" to "viewer_1", "scope" to "dm"),
            t0,
        )
        assertEquals(MobilePushDismissal("viewer_1", null, "dm", null, t0), scoped)

        assertNull(MobilePushDismissal.fromMap(mapOf("kind" to "alert", "viewerUserId" to "v1", "scope" to "all"), t0))
        assertNull(MobilePushDismissal.fromMap(mapOf("kind" to "dismiss", "viewerUserId" to "v1"), t0))
        assertNull(MobilePushDismissal.fromMap(mapOf("kind" to "dismiss", "viewerUserId" to "../bad", "scope" to "all"), t0))
        assertNull(MobilePushDismissal.fromMap(mapOf("kind" to "dismiss", "viewerUserId" to "v1", "scope" to "bad"), t0))
        assertNull(
            MobilePushDismissal.fromMap(
                mapOf("kind" to "dismiss", "viewerUserId" to "v1", "targetId" to "ch_1", "readThroughSeq" to "0"),
                t0,
            ),
        )
    }

    @Test
    fun ledgerEnforcesMonotonicSeq24hTtlClockRollbackCapAndStaleSuppression() {
        val t0 = 1_700_000_000_000L
        val d10 = MobilePushDismissal("viewer_1", "dm_1", null, 10L, t0)
        val d7 = MobilePushDismissal("viewer_1", "dm_1", null, 7L, t0 + 1_000L)
        val d20 = MobilePushDismissal("viewer_1", "dm_1", null, 20L, t0 + 2_000L)

        var ledger = pushDismissalLedgerRecord(emptyList(), d10, t0)
        ledger = pushDismissalLedgerRecord(ledger, d7, t0 + 1_000L)
        assertEquals(10L, ledger.single().watermarkSeq)
        ledger = pushDismissalLedgerRecord(ledger, d20, t0 + 2_000L)
        assertEquals(20L, ledger.single().watermarkSeq)

        val encoded = pushDismissalLedgerEncode(ledger)
        val decoded = pushDismissalLedgerDecode(encoded, t0 + MOBILE_PUSH_DISMISSAL_LEDGER_TTL_MS)
        assertFalse(decoded.pruned)
        assertEquals(1, decoded.live.size)

        val staleRoute = MobilePushRoute(
            "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "m_20",
            "dm_1",
            "viewer_1",
            null,
            20L,
            "dm",
        )
        val newerRoute = staleRoute.copy(messageId = "m_21", seq = 21L)
        assertTrue(pushDismissalLedgerShouldSuppressAlert(decoded.live, staleRoute, t0 + 5_000L))
        assertFalse(pushDismissalLedgerShouldSuppressAlert(decoded.live, newerRoute, t0 + 5_000L))

        val expired = pushDismissalLedgerDecode(encoded, t0 + 2_000L + MOBILE_PUSH_DISMISSAL_LEDGER_TTL_MS + 1L)
        assertTrue(expired.pruned)
        assertTrue(expired.live.isEmpty())

        val rollback = pushDismissalLedgerDecode(encoded, t0 - 1L)
        assertTrue(rollback.pruned)
        assertTrue(rollback.live.isEmpty())

        var capped = emptyList<PushDismissalLedgerEntry>()
        for (i in 0..(MOBILE_PUSH_DISMISSAL_LEDGER_MAX_ENTRIES + 4)) {
            capped = pushDismissalLedgerRecord(
                capped,
                MobilePushDismissal("viewer_1", "ch_$i", null, 1L, t0 + i),
                t0 + i,
            )
        }
        assertEquals(MOBILE_PUSH_DISMISSAL_LEDGER_MAX_ENTRIES, capped.size)
        assertEquals("ch_${MOBILE_PUSH_DISMISSAL_LEDGER_MAX_ENTRIES + 4}", capped.last().targetId)
        assertTrue(pushDismissalLedgerClearViewer(capped, "viewer_1").isEmpty())
    }

    @Test
    fun cancellationFencesStrictlyBySeqAndScopeWithoutCancellingNewerAlerts() {
        val t0 = 1_700_000_000_000L
        val tag = mobilePushNotificationTag("viewer_1", "ch_1", "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e")
        val otherViewerTag = mobilePushNotificationTag("viewer_2", "ch_1", "5f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e")
        val convDismiss = MobilePushDismissal("viewer_1", "ch_1", null, 10L, t0)

        assertTrue(mobilePushNotificationShouldCancelForDismissal(tag, 10L, "dm", null, t0, convDismiss))
        assertTrue(mobilePushNotificationShouldCancelForDismissal(tag, 4L, "dm", null, t0, convDismiss))
        assertFalse(mobilePushNotificationShouldCancelForDismissal(tag, 11L, "dm", null, t0, convDismiss))
        assertFalse(mobilePushNotificationShouldCancelForDismissal(otherViewerTag, 4L, "dm", null, t0, convDismiss))
        assertTrue(mobilePushNotificationShouldCancelForDismissal(tag, null, "dm", null, t0 - 1L, convDismiss))
        assertFalse(mobilePushNotificationShouldCancelForDismissal(tag, null, "dm", null, t0 + 1L, convDismiss))

        val dmScope = MobilePushDismissal("viewer_1", null, "dm", null, t0)
        assertTrue(mobilePushNotificationShouldCancelForDismissal(tag, 5L, "dm", null, t0, dmScope))
        assertFalse(mobilePushNotificationShouldCancelForDismissal(tag, 5L, "server", "s1", t0, dmScope))
        assertFalse(mobilePushNotificationShouldCancelForDismissal(tag, 5L, "dm", null, t0 + 1L, dmScope))

        val serverScope = MobilePushDismissal("viewer_1", null, "server", null, t0)
        assertTrue(mobilePushNotificationShouldCancelForDismissal(tag, 5L, "server", "s1", t0, serverScope))
        assertFalse(mobilePushNotificationShouldCancelForDismissal(tag, 5L, "dm", null, t0, serverScope))

        val allScope = MobilePushDismissal("viewer_1", null, "all", null, t0)
        assertNotNull(allScope.scope)
        assertTrue(mobilePushNotificationShouldCancelForDismissal(tag, 5L, "dm", null, t0, allScope))
        assertTrue(mobilePushNotificationShouldCancelForDismissal(tag, 5L, "server", "s1", t0, allScope))
    }

    @Test
    fun v3ConversationDismissActionHandlesPartialReadFullCancelScopeAndSummary() {
        val t0 = 1_700_000_000_000L
        val convTag = mobilePushConversationNotificationTag("viewer_1", "ch_1")
        val otherViewerConvTag = mobilePushConversationNotificationTag("viewer_2", "ch_1")
        val summaryTag = mobilePushAccountSummaryTag("viewer_1")
        val stacked = listOf(
            StackedPushMessage("00000001-5d7f-4a26-8e0e-3ddd1154f71e", "m1", 10L, "u1", "Alice", "Hi", t0 - 2_000L),
            StackedPushMessage("00000002-5d7f-4a26-8e0e-3ddd1154f71e", "m2", 15L, "u1", "Alice", "Update", t0 - 1_000L),
        )

        // Partial read (seq=10) -> REPOST_PRUNED so seq=15 survives.
        val partial = MobilePushDismissal("viewer_1", "ch_1", null, 10L, t0)
        assertEquals(
            ConversationDismissAction.REPOST_PRUNED,
            decideConversationDismissAction(convTag, stacked, 15L, "dm", null, t0, partial),
        )

        // Full read (seq=15) -> CANCEL.
        val full = MobilePushDismissal("viewer_1", "ch_1", null, 15L, t0)
        assertEquals(
            ConversationDismissAction.CANCEL,
            decideConversationDismissAction(convTag, stacked, 15L, "dm", null, t0, full),
        )

        // Older read (seq=5) -> IGNORE.
        val older = MobilePushDismissal("viewer_1", "ch_1", null, 5L, t0)
        assertEquals(
            ConversationDismissAction.IGNORE,
            decideConversationDismissAction(convTag, stacked, 15L, "dm", null, t0, older),
        )

        // Other viewer and summary tags are never cancelled as child conversations.
        assertEquals(
            ConversationDismissAction.IGNORE,
            decideConversationDismissAction(otherViewerConvTag, stacked, 15L, "dm", null, t0, full),
        )
        assertEquals(
            ConversationDismissAction.IGNORE,
            decideConversationDismissAction(summaryTag, emptyList(), null, null, null, t0, full),
        )

        // Scoped dm dismiss cancels matching dm card and ignores server card.
        val dmScope = MobilePushDismissal("viewer_1", null, "dm", null, t0)
        assertEquals(
            ConversationDismissAction.CANCEL,
            decideConversationDismissAction(convTag, stacked, 15L, "dm", null, t0, dmScope),
        )
        assertEquals(
            ConversationDismissAction.IGNORE,
            decideConversationDismissAction(convTag, stacked, 15L, "server", "srv_1", t0, dmScope),
        )
    }
}
