package ai.alook.plugin.mobilepush

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MobilePushRouteTest {
    @Test
    fun autoCancelsTappedNotificationOnTap() {
        assertTrue(MOBILE_PUSH_NOTIFICATION_AUTO_CANCEL)
    }

    @Test
    fun derivesOneStableNonNegativeNotificationRequestCode() {
        val notificationId = "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e"
        assertEquals(
            mobilePushNotificationRequestCode(notificationId),
            mobilePushNotificationRequestCode(notificationId),
        )
        assertTrue(mobilePushNotificationRequestCode(notificationId) >= 0)
    }

    @Test
    fun roundTripsOneUniqueConversationTagWithoutCollapsingSiblingNotifications() {
        val first = "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e"
        val second = "5f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e"
        val firstTag = mobilePushNotificationTag("viewer_1", "channel_1", first)
        val secondTag = mobilePushNotificationTag("viewer_1", "channel_1", second)

        assertEquals("alook:v2:viewer_1:channel_1:$first", firstTag)
        assertTrue(firstTag != secondTag)
        assertEquals(
            MobilePushNotificationTag("viewer_1", "channel_1", first),
            parseMobilePushNotificationTag(firstTag),
        )
    }

    @Test
    fun rejectsMalformedV2TagsWithoutGuessingLegacyValues() {
        val notificationId = "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e"
        listOf(
            notificationId,
            "alook:channel_1:$notificationId",
            "alook:v2:viewer_1:channel_1",
            "alook:v2::channel_1:$notificationId",
            "alook:v2:viewer_1::${notificationId}",
            "alook:v2:viewer_1:channel_1:",
            "alook:v2:../viewer:channel_1:$notificationId",
            "alook:v2:viewer_1:../channel:$notificationId",
            "alook:v2:viewer_1:channel_1:bad",
            "alook:v2:viewer_1:channel_1:$notificationId:extra",
        ).forEach { assertNull(parseMobilePushNotificationTag(it)) }
    }

    @Test
    fun bulkSelectionMatchesOnlyTheExactViewerAndConversation() {
        val b1 = mobilePushNotificationTag(
            "viewer_b",
            "channel_1",
            "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
        )
        val b2 = mobilePushNotificationTag(
            "viewer_b",
            "channel_1",
            "5f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
        )
        val a1 = mobilePushNotificationTag(
            "viewer_a",
            "channel_1",
            "6f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
        )
        val a2 = mobilePushNotificationTag(
            "viewer_a",
            "channel_1",
            "7f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
        )
        val other = mobilePushNotificationTag(
            "viewer_b",
            "channel_2",
            "8f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
        )

        assertTrue(mobilePushNotificationTagMatchesConversation(b1, "viewer_b", "channel_1"))
        assertTrue(mobilePushNotificationTagMatchesConversation(b2, "viewer_b", "channel_1"))
        assertFalse(mobilePushNotificationTagMatchesConversation(a1, "viewer_b", "channel_1"))
        assertFalse(mobilePushNotificationTagMatchesConversation(a2, "viewer_b", "channel_1"))
        assertFalse(mobilePushNotificationTagMatchesConversation(other, "viewer_b", "channel_1"))
        assertFalse(mobilePushNotificationTagMatchesConversation(
            "alook:channel_1:4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "viewer_b",
            "channel_1",
        ))
    }

    @Test
    fun singleIdSelectionRecognizesV2AndLegacyTagsOnlyByExactId() {
        val notificationId = "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e"
        assertTrue(mobilePushNotificationTagMatchesNotification(
            mobilePushNotificationTag("viewer_1", "channel_1", notificationId),
            notificationId,
        ))
        assertTrue(mobilePushNotificationTagMatchesNotification(
            "alook:channel_1:$notificationId",
            notificationId,
        ))
        assertTrue(mobilePushNotificationTagMatchesNotification(notificationId, notificationId))
        assertFalse(mobilePushNotificationTagMatchesNotification(
            "alook:channel_1:5f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            notificationId,
        ))
    }

    @Test
    fun keepsPendingIntentIdentityExactAcrossRequestCodeCollisions() {
        val first = "4f5dff4f-8ecf-4e12-8df0-09deeca44cad"
        val second = "f0880472-8b15-4842-a905-c57cb4b94702"
        assertEquals(
            mobilePushNotificationRequestCode(first),
            mobilePushNotificationRequestCode(second),
        )
        assertTrue(
            mobilePushNotificationAction("ai.alook.android", first) !=
                mobilePushNotificationAction("ai.alook.android", second),
        )
    }

    @Test
    fun acceptsOnlyCanonicalAllowlistedRouteValues() {
        val route = MobilePushRoute.create(
            "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "message_1",
            "channel-2",
            "viewer_1",
        )
        assertEquals("message_1", route?.messageId)
        assertEquals("viewer_1", route?.viewerUserId)
        assertNull(MobilePushRoute.create("bad", "message_1", "channel-2", "viewer_1"))
        assertNull(MobilePushRoute.create(
            "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "../message",
            "channel-2",
            "viewer_1",
        ))
        assertNull(MobilePushRoute.create(
            "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "message_1",
            "channel-2",
            "../viewer",
        ))
    }

    @Test
    fun ignoresTransportExtrasAndExtractsOptionalServerIdAndSeq() {
        val route = MobilePushRoute.fromMap(mapOf(
            "notificationId" to "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "messageId" to "message_1",
            "targetId" to "channel_2",
            "viewerUserId" to "viewer_1",
            "serverId" to "server_1",
            "seq" to "42",
            "from" to "transport",
        ))
        assertEquals(
            MobilePushRoute(
                "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
                "message_1",
                "channel_2",
                "viewer_1",
                "server_1",
                42L,
            ),
            route,
        )
        assertNull(MobilePushRoute.fromMap(mapOf(
            "notificationId" to "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "messageId" to "message_1",
            "targetId" to "channel_2",
            "serverId" to "../bad",
        )))
        assertNull(MobilePushRoute.fromMap(mapOf(
            "notificationId" to "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "messageId" to "message_1",
            "targetId" to "channel_2",
            "seq" to "0",
        )))
        assertNull(MobilePushRoute.fromMap(mapOf(
            "notificationId" to "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "messageId" to "message_1",
            "targetId" to "channel_2",
            "seq" to "abc",
        )))
        assertEquals(null, MobilePushRoute.fromMap(mapOf(
            "notificationId" to "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "messageId" to "message_1",
            "targetId" to "channel_2",
        ))?.viewerUserId)
        val dmRoute = MobilePushRoute.fromMap(mapOf(
            "notificationId" to "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "messageId" to "message_1",
            "targetId" to "dm_2",
            "viewerUserId" to "viewer_1",
            "targetKind" to "dm",
            "seq" to "9",
        ))
        assertEquals("dm", dmRoute?.targetKind)
        assertNull(dmRoute?.serverId)
        assertEquals(9L, dmRoute?.seq)
        assertNull(MobilePushRoute.fromMap(mapOf(
            "notificationId" to "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "messageId" to "message_1",
            "targetId" to "channel_2",
            "targetKind" to "invalid",
        )))
        assertNull(MobilePushRoute.fromMap(mapOf(
            "notificationId" to "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "messageId" to "message_1",
            "targetId" to "channel_2",
            "targetKind" to "dm",
            "serverId" to "server_1",
        )))
    }

    @Test
    fun pendingQueueSupportsLegacySevenPartAndEightPartWithNewestFirstPeek() {
        val t0 = 1_700_000_000_000L
        val older = MobilePushRoute(
            "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "message_1",
            "dm_1",
            "viewer_a",
            null,
            5L,
            "dm",
        )
        val newer = MobilePushRoute(
            "5f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "message_2",
            "channel_2",
            "viewer_a",
            "server_1",
            12L,
            "server",
        )
        val queued = mobilePushPendingQueueEnqueue(
            mobilePushPendingQueueEnqueue(emptyList(), older, t0),
            newer,
            t0 + 5_000L,
        )
        val encoded = mobilePushPendingQueueEncode(queued)
        val decoded = mobilePushPendingQueueDecode(encoded, t0 + 10_000L)
        assertFalse(decoded.pruned)
        assertEquals(newer, mobilePushPendingQueuePeekNewest(decoded.live))
        assertEquals("dm", decoded.live.first().route.targetKind)

        // Tie-breaker picks newer insertion; refreshing older moves it to newest.
        val tied = mobilePushPendingQueueEnqueue(
            mobilePushPendingQueueEnqueue(emptyList(), older, t0),
            newer,
            t0,
        )
        assertEquals(newer, mobilePushPendingQueuePeekNewest(tied))
        val refreshedOlder = mobilePushPendingQueueEnqueue(tied, older, t0 + 1_000L)
        assertEquals(older, mobilePushPendingQueuePeekNewest(refreshedOlder))

        // Backward-compatible 7-part legacy line decodes cleanly with targetKind == null.
        val legacySevenPart =
            "6f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e|message_3|channel_3|viewer_c|server_1|7|$t0"
        val legacyDecoded = mobilePushPendingQueueDecode(legacySevenPart, t0 + 1_000L)
        assertFalse(legacyDecoded.pruned)
        assertEquals(1, legacyDecoded.live.size)
        assertNull(legacyDecoded.live.single().route.targetKind)
        assertEquals("server_1", legacyDecoded.live.single().route.serverId)
    }

    @Test
    fun pendingQueueEnforcesTtlClockRollbackDuplicateRefreshAndDropsLegacyEntries() {
        val t0 = 1_700_000_000_000L
        val first = MobilePushRoute(
            "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "message_1",
            "channel_1",
            "viewer_a",
            "server_1",
            42L,
        )
        val second = MobilePushRoute(
            "5f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "message_2",
            "channel_2",
            "viewer_b",
        )
        val queued = mobilePushPendingQueueEnqueue(
            mobilePushPendingQueueEnqueue(emptyList(), first, t0),
            second,
            t0 + 10_000L,
        )
        val encoded = mobilePushPendingQueueEncode(queued)

        val exactBoundary = mobilePushPendingQueueDecode(encoded, t0 + MOBILE_PUSH_ACTIVATION_TTL_MS)
        assertFalse(exactBoundary.pruned)
        assertEquals(listOf(first, second), exactBoundary.live.map { it.route })
        assertEquals(
            listOf(second),
            mobilePushPendingQueueAck(exactBoundary.live, first.notificationId).map { it.route },
        )
        assertEquals(
            listOf(second),
            mobilePushPendingQueueClearViewer(exactBoundary.live, "viewer_a").map { it.route },
        )

        val firstExpired = mobilePushPendingQueueDecode(encoded, t0 + MOBILE_PUSH_ACTIVATION_TTL_MS + 1L)
        assertTrue(firstExpired.pruned)
        assertEquals(listOf(second), firstExpired.live.map { it.route })

        val clockRollback = mobilePushPendingQueueDecode(encoded, t0 - 1L)
        assertTrue(clockRollback.pruned)
        assertTrue(clockRollback.live.isEmpty())

        val refreshed = mobilePushPendingQueueEnqueue(queued, first, t0 + 50_000L)
        val afterRefresh = mobilePushPendingQueueDecode(
            mobilePushPendingQueueEncode(refreshed),
            t0 + 90_000L,
        )
        assertTrue(afterRefresh.pruned)
        assertEquals(listOf(first), afterRefresh.live.map { it.route })

        val legacyFourPart = mobilePushPendingQueueDecode(
            "6f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e|message_3|channel_3|viewer_c",
            t0,
        )
        assertTrue(legacyFourPart.pruned)
        assertTrue(legacyFourPart.live.isEmpty())

        val legacySixPart = mobilePushPendingQueueDecode(
            "6f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e|message_3|channel_3|viewer_c|server_1|7",
            t0,
        )
        assertTrue(legacySixPart.pruned)
        assertTrue(legacySixPart.live.isEmpty())
    }

    @Test
    fun detectsLaunchedFromHistoryIntentFlag() {
        assertFalse(mobilePushIntentLaunchedFromHistory(0))
        assertTrue(mobilePushIntentLaunchedFromHistory(MOBILE_PUSH_FLAG_LAUNCHED_FROM_HISTORY))
        assertTrue(mobilePushIntentLaunchedFromHistory(MOBILE_PUSH_FLAG_LAUNCHED_FROM_HISTORY or 0x10000000))
    }

    @Test
    fun launchIntentAuthorizationRequiresSecretWithoutDeliveredIdCap() {
        val route = MobilePushRoute(
            "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "message_1",
            "channel_1",
            "viewer_a",
        )
        val action = mobilePushNotificationAction("ai.alook.android", route.notificationId)
        val secret = "install-secret-uuid"

        assertTrue(
            mobilePushLaunchIntentAuthorized(
                "ai.alook.android",
                action,
                secret,
                secret,
                route,
            ),
        )
        assertTrue(
            mobilePushLaunchIntentAuthorized(
                "ai.alook.android",
                MOBILE_PUSH_SYSTEM_TRAY_ACTION,
                secret,
                null,
                route,
            ),
        )
        assertTrue(
            mobilePushLaunchIntentAuthorized(
                "ai.alook.android",
                MOBILE_PUSH_SYSTEM_TRAY_ACTION,
                "",
                null,
                route,
            ),
        )
        assertFalse(
            mobilePushLaunchIntentAuthorized(
                "ai.alook.android",
                action,
                "",
                "",
                route,
            ),
        )
        assertFalse(
            mobilePushLaunchIntentAuthorized(
                "ai.alook.android",
                null,
                secret,
                secret,
                route,
            ),
        )
        assertTrue(
            mobilePushLaunchIntentAuthorized(
                "ai.alook.android",
                null,
                secret,
                null,
                route,
                componentMatchesLauncher = true,
            ),
        )
        assertFalse(
            mobilePushLaunchIntentAuthorized(
                "ai.alook.android",
                "android.intent.action.VIEW",
                secret,
                secret,
                route,
                componentMatchesLauncher = true,
            ),
        )
        assertFalse(
            mobilePushLaunchIntentAuthorized(
                "ai.alook.android",
                action,
                secret,
                "wrong-secret",
                route,
            ),
        )
    }

    @Test
    fun foregroundPresentationRequiresResumedNonFinishingNonDestroyedActivity() {
        assertTrue(mobilePushCanEvaluateForegroundPresentation(true, false, false))
        assertFalse(mobilePushCanEvaluateForegroundPresentation(false, false, false))
        assertFalse(mobilePushCanEvaluateForegroundPresentation(true, true, false))
        assertFalse(mobilePushCanEvaluateForegroundPresentation(true, false, true))
    }

    @Test
    fun presentationScriptAndSuppressionResultMatchExpectedContract() {
        val noViewer = MobilePushRoute(
            "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "message_1",
            "channel_1",
        )
        assertNull(mobilePushPresentationScript(noViewer))
        val script = mobilePushPresentationScript(noViewer.copy(viewerUserId = "viewer_1"))!!
        assertTrue(script.contains("alookNativeNotificationPresentationV1"))
        assertTrue(script.contains("\"viewerUserId\":\"viewer_1\""))
        assertTrue(script.contains("\"targetId\":\"channel_1\""))
        assertTrue(mobilePushPresentationResultSuppresses("\"suppress\""))
        assertTrue(mobilePushPresentationResultSuppresses("suppress"))
        assertFalse(mobilePushPresentationResultSuppresses("\"present\""))
        assertFalse(mobilePushPresentationResultSuppresses(null))
        assertTrue(
            mobilePushNotificationTagMatchesViewer(
                mobilePushNotificationTag("viewer_1", "channel_1", noViewer.notificationId),
                "viewer_1",
            ),
        )
        assertFalse(
            mobilePushNotificationTagMatchesViewer(
                mobilePushNotificationTag("viewer_2", "channel_1", noViewer.notificationId),
                "viewer_1",
            ),
        )
    }

    @Test
    fun notificationContentPrefersDataPayloadAndFallsBackToNotificationFields() {
        assertEquals(
            "Data Title" to "Data Body",
            mobilePushNotificationContent(
                mapOf("title" to "Data Title", "body" to "Data Body"),
                "Fallback Title",
                "Fallback Body",
            ),
        )
        assertEquals(
            "Fallback Title" to "Fallback Body",
            mobilePushNotificationContent(emptyMap(), "Fallback Title", "Fallback Body"),
        )
        assertEquals(
            "Alook" to "Only Body",
            mobilePushNotificationContent(mapOf("body" to "Only Body"), null, null),
        )
        assertNull(mobilePushNotificationContent(emptyMap(), null, ""))
    }

    @Test
    fun androidBadgeSyncClearsChannelNotificationsOnlyWhenAllRead() {
        assertTrue(mobilePushShouldClearAndroidNotificationsForBadge(0, false))
        assertTrue(mobilePushShouldClearAndroidNotificationsForBadge(-1, false))
        assertFalse(mobilePushShouldClearAndroidNotificationsForBadge(0, true))
        assertFalse(mobilePushShouldClearAndroidNotificationsForBadge(3, true))
        assertFalse(mobilePushShouldClearAndroidNotificationsForBadge(1, false))

        assertTrue(
            mobilePushNotificationMatchesMessageBadgeClear(
                sdkInt = 26,
                channelId = AlookFirebaseMessagingService.CHANNEL_ID,
                targetChannelId = AlookFirebaseMessagingService.CHANNEL_ID,
                hasAlookTargetExtra = false,
            ),
        )
        assertFalse(
            mobilePushNotificationMatchesMessageBadgeClear(
                sdkInt = 26,
                channelId = "other_channel",
                targetChannelId = AlookFirebaseMessagingService.CHANNEL_ID,
                hasAlookTargetExtra = true,
            ),
        )
        assertFalse(
            mobilePushNotificationMatchesMessageBadgeClear(
                sdkInt = 26,
                channelId = null,
                targetChannelId = AlookFirebaseMessagingService.CHANNEL_ID,
                hasAlookTargetExtra = true,
            ),
        )

        // Pre-Oreo (API 24-25) has no notification channels and matches Alook extras safely.
        assertTrue(
            mobilePushNotificationMatchesMessageBadgeClear(
                sdkInt = 25,
                channelId = null,
                targetChannelId = AlookFirebaseMessagingService.CHANNEL_ID,
                hasAlookTargetExtra = true,
            ),
        )
        assertFalse(
            mobilePushNotificationMatchesMessageBadgeClear(
                sdkInt = 25,
                channelId = null,
                targetChannelId = AlookFirebaseMessagingService.CHANNEL_ID,
                hasAlookTargetExtra = false,
            ),
        )
        assertTrue(
            mobilePushNotificationMatchesMessageBadgeClear(
                sdkInt = 24,
                channelId = null,
                targetChannelId = AlookFirebaseMessagingService.CHANNEL_ID,
                hasAlookTargetExtra = true,
            ),
        )
        assertFalse(
            mobilePushNotificationMatchesMessageBadgeClear(
                sdkInt = 24,
                channelId = null,
                targetChannelId = AlookFirebaseMessagingService.CHANNEL_ID,
                hasAlookTargetExtra = false,
            ),
        )

        // v3 per-account summary tags are cleared on badge == 0 across API 24-36.
        val summaryTag = mobilePushAccountSummaryTag("viewer_1")
        assertTrue(
            mobilePushNotificationMatchesMessageBadgeClear(
                sdkInt = 36,
                channelId = null,
                targetChannelId = AlookFirebaseMessagingService.CHANNEL_ID,
                hasAlookTargetExtra = false,
                tag = summaryTag,
            ),
        )
        assertTrue(
            mobilePushNotificationMatchesMessageBadgeClear(
                sdkInt = 25,
                channelId = null,
                targetChannelId = AlookFirebaseMessagingService.CHANNEL_ID,
                hasAlookTargetExtra = false,
                tag = summaryTag,
            ),
        )
        assertTrue(mobilePushNotificationTagMatchesViewer(summaryTag, "viewer_1"))
        assertFalse(mobilePushNotificationTagMatchesViewer(summaryTag, "viewer_2"))
        val convTag = mobilePushConversationNotificationTag("viewer_1", "channel_1")
        assertTrue(mobilePushNotificationTagMatchesConversation(convTag, "viewer_1", "channel_1"))
        assertFalse(mobilePushNotificationTagMatchesConversation(convTag, "viewer_2", "channel_1"))
    }

    @Test
    fun androidHapticsGateApi30ConstantsAndRejectUnknownStyles() {
        // API 24 and 29 fall back to API 24-safe constants for success/warning/error.
        for (sdk in listOf(24, 29)) {
            assertEquals(3, mobilePushAndroidHapticConstant("light", sdk))
            assertEquals(0, mobilePushAndroidHapticConstant("medium", sdk))
            assertEquals(4, mobilePushAndroidHapticConstant("selection", sdk))
            assertEquals(6, mobilePushAndroidHapticConstant("success", sdk))
            assertEquals(0, mobilePushAndroidHapticConstant("warning", sdk))
            assertEquals(0, mobilePushAndroidHapticConstant("error", sdk))
        }

        // API 30+ uses CONFIRM (16) and REJECT (17).
        for (sdk in listOf(30, 35)) {
            assertEquals(3, mobilePushAndroidHapticConstant("light", sdk))
            assertEquals(0, mobilePushAndroidHapticConstant("medium", sdk))
            assertEquals(4, mobilePushAndroidHapticConstant("selection", sdk))
            assertEquals(16, mobilePushAndroidHapticConstant("success", sdk))
            assertEquals(17, mobilePushAndroidHapticConstant("warning", sdk))
            assertEquals(17, mobilePushAndroidHapticConstant("error", sdk))
        }

        assertNull(mobilePushAndroidHapticConstant("", 30))
        assertNull(mobilePushAndroidHapticConstant("heavy", 30))
        assertNull(mobilePushAndroidHapticConstant("LIGHT", 30))
    }

    @Test
    fun routeDeepLinkPathValidatesFailClosedAndRoundTripsNinePartPendingQueue() {
        val t0 = 1_700_000_000_000L
        val valid = MobilePushRoute.create(
            "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "live_status",
            "live_status",
            "viewer_a",
            deepLinkPath = "/c/channels/srv_1/ch_1?seq=12",
        )
        assertNotNull(valid)
        assertEquals("/c/channels/srv_1/ch_1?seq=12", valid!!.deepLinkPath)

        val tasksPanelRoute = MobilePushRoute.create(
            "6f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "live_status",
            "live_status",
            "viewer_a",
            deepLinkPath = MOBILE_PUSH_OPEN_TASKS_DEEP_LINK,
        )
        assertNotNull(tasksPanelRoute)
        assertEquals("/c/me?panel=tasks", tasksPanelRoute!!.deepLinkPath)
        val panelDecoded = mobilePushPendingQueueDecode(
            mobilePushPendingQueueEncode(listOf(PendingMobilePushActivation(tasksPanelRoute, t0))),
            t0 + 1_000L,
        )
        assertFalse(panelDecoded.pruned)
        assertEquals(tasksPanelRoute, panelDecoded.live.single().route)

        val botsRoute = MobilePushRoute.create(
            "5f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
            "live_status",
            "live_status",
            "viewer_a",
            deepLinkPath = "/c/me/bots",
        )
        assertNotNull(botsRoute)

        val encoded = mobilePushPendingQueueEncode(
            listOf(PendingMobilePushActivation(valid, t0)),
        )
        val decoded = mobilePushPendingQueueDecode(encoded, t0 + 1_000L)
        assertFalse(decoded.pruned)
        assertEquals(valid, decoded.live.single().route)

        for (bad in listOf(
            "//evil.example/c/me/bots",
            "https://evil.example/c/me/bots",
            "/c/me/../admin",
            "/c/me",
            "/c/me?panel=unknown",
            "/c/me?panel=tasks&extra=1",
            "/c/me?panel=tasks|pipe",
            "/c/me?panel=tasks#frag",
            "/c/me/bots?foo=1",
            "/c/me/bots?seq=0",
            "/c/me/bots bad",
            "/settings/account",
        )) {
            assertNull(
                "Expected rejection for $bad",
                MobilePushRoute.create(
                    "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
                    "live_status",
                    "live_status",
                    deepLinkPath = bad,
                ),
            )
        }
    }
}
