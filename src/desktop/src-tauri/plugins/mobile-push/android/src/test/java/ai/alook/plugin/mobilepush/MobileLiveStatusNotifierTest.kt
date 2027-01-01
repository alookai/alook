package ai.alook.plugin.mobilepush

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private class LiveStatusTestWidgetStorage : WidgetKeyValueStorage {
    private val map = mutableMapOf<String, String>()
    override fun getString(key: String): String? = map[key]
    override fun putString(key: String, value: String) {
        map[key] = value
    }
    override fun remove(key: String) {
        map.remove(key)
    }
}

class MobileLiveStatusNotifierTest {
    private fun activeSnapshotJson(
        revision: Long = 5L,
        liveCount: Int = 2,
        tasksCount: Int = 3,
        needsYouCount: Int = 1,
        subtitle: String = "",
        phase: String = "active",
    ): String = """
        {
          "version": 1,
          "revision": $revision,
          "updatedAtMs": 1767000000000,
          "liveCount": $liveCount,
          "tasksCount": $tasksCount,
          "needsYouCount": $needsYouCount,
          "tasksGlyphState": "${if (needsYouCount > 0) "blocked_by_you" else "running"}",
          "phase": "$phase",
          "liveBots": [
            {"id": "b1", "name": "Alli"},
            {"id": "b2", "name": "Cecilia"}
          ],
          "items": [
            {
              "kind": "needs_you",
              "title": "Alli",
              "subtitle": "$subtitle",
              "deepLink": "/c/channels/srv_1/ch_1?seq=12",
              "accent": "amber",
              "updatedAtMs": 1767000000000
            },
            {
              "kind": "task",
              "title": "Cecilia",
              "subtitle": "Running checks",
              "deepLink": "/c/me/dm_1?seq=5",
              "accent": "green",
              "updatedAtMs": 1766999900000
            }
          ]
        }
    """.trimIndent()

    @Test
    fun parsesSnapshotFormatsBigTextTwoRowsWithoutTruncationAndClampsLegacyTitles() {
        val snap = parseMobileLiveStatusSnapshot(activeSnapshotJson(subtitle = "Review ready"))
        assertNotNull(snap)
        assertEquals(2, snap!!.liveCount)
        assertEquals(3, snap.tasksCount)
        assertEquals(1, snap.needsYouCount)
        assertEquals(2, snap.liveBots.size)
        assertEquals(2, snap.items.size)

        // Short critical text is strictly <= 7 chars across all count bands.
        val chip = formatLiveStatusChipText(snap)
        assertEquals("2 live", chip)
        assertTrue(chip.length <= LIVE_STATUS_CHIP_MAX_CHARS)

        val highLiveChip = formatLiveStatusChipText(snap.copy(liveCount = 142))
        assertEquals("99+live", highLiveChip)
        assertTrue(highLiveChip.length <= LIVE_STATUS_CHIP_MAX_CHARS)

        val needsChip = formatLiveStatusChipText(snap.copy(liveCount = 0, needsYouCount = 3))
        assertEquals("3 need", needsChip)
        assertTrue(needsChip.length <= LIVE_STATUS_CHIP_MAX_CHARS)

        // Ordinary-tasks-only zero-state dismisses Live Updates (empty chip).
        val ordinaryTasksOnly = snap.copy(
            liveCount = 0,
            needsYouCount = 0,
            tasksCount = 4,
            items = listOf(snap.items[1]),
        )
        assertTrue(shouldDismissLiveStatusNotification(ordinaryTasksOnly))
        assertEquals("", formatLiveStatusChipText(ordinaryTasksOnly))

        // Header names live bots cleanly; subText carries needs you count.
        assertEquals("2 live · Alli, Cecilia", formatLiveStatusTitle(snap))
        assertEquals("1 needs you", formatLiveStatusSubText(snap))

        // Presentation filters strictly to needs_you rows (drops task filler row), zero "+1 more".
        val presentation = resolveLiveStatusPresentation(snap)
        assertEquals(listOf("Alli · Review ready"), presentation.rowLines)
        assertEquals("Alli · Review ready", presentation.collapsedText)
        assertEquals("Alli · Review ready", presentation.expandedText)
        assertEquals("/c/channels/srv_1/ch_1?seq=12", presentation.primaryDeepLink)
        assertEquals("/c/channels/srv_1/ch_1?seq=12", presentation.reviewDeepLink)
        assertTrue(presentation.useInboxStyleLegacy)
        assertFalse(presentation.collapsedText.contains("Cecilia"))
        assertFalse(presentation.expandedText.contains("+1 more"))

        // Home Widget still formats all row kinds via shared formatLiveStatusRowLine.
        assertEquals("Cecilia · Running checks", formatLiveStatusRowLine(snap.items[1]))

        // Legacy N-1 long row titles tighten to 16 chars when subtitle is present, preserving the 36-char note.
        val legacyLongRowWithNote = MobileLiveStatusRow(
            kind = "task",
            title = "A very long raw chat message that should clamp tightly",
            subtitle = "Running unit tests for mobile push",
            deepLink = "/c/me?panel=tasks",
            accent = "green",
            updatedAtMs = 1_767_000_000_000L,
        )
        val clampedWithNote = formatLiveStatusRowLine(legacyLongRowWithNote)
        val splitParts = clampedWithNote.split(" · ")
        assertEquals(2, splitParts.size)
        assertTrue(splitParts[0].length <= 16)
        assertTrue(splitParts[0].endsWith("…"))
        assertEquals("Running unit tests for mobile push", splitParts[1])

        // Without a subtitle, row title keeps its full 24-char budget.
        val longTitleOnly = MobileLiveStatusRow(
            kind = "task",
            title = "Deploy mobile release v2",
            subtitle = "",
            deepLink = "/c/me?panel=tasks",
            accent = "green",
            updatedAtMs = 1_767_000_000_000L,
        )
        assertEquals("Deploy mobile release v2", formatLiveStatusRowLine(longTitleOnly))

        // Legacy "Waiting on you" filler is always suppressed.
        val fillerSnap = parseMobileLiveStatusSnapshot(activeSnapshotJson(subtitle = "Waiting on you"))!!
        assertEquals("Alli", formatLiveStatusRowLine(fillerSnap.items[0]))
        assertFalse(formatLiveStatusRowLine(fillerSnap.items[0]).contains("Waiting on you"))
    }

    @Test
    fun resolvesAccentColorEnforcesMonotonicRevisionAndFailsClosedOnInvalidPayloads() {
        val needsSnap = parseMobileLiveStatusSnapshot(activeSnapshotJson(revision = 5, needsYouCount = 1))!!
        assertEquals(LIVE_STATUS_AMBER_COLOR, resolveLiveStatusAccentColor(needsSnap))

        val normalSnap = parseMobileLiveStatusSnapshot(activeSnapshotJson(revision = 6, needsYouCount = 0))!!
            .let { it.copy(items = it.items.filter { row -> row.kind != "needs_you" }) }
        assertEquals(LIVE_STATUS_EMERALD_COLOR, resolveLiveStatusAccentColor(normalSnap))

        // Monotonic revision guard drops stale active snapshots but always applies ended/viewer switches.
        assertTrue(shouldApplyLiveStatusUpdate(null, 0L, "u1", needsSnap))
        assertFalse(shouldApplyLiveStatusUpdate("u1", 5L, "u1", needsSnap))
        assertFalse(shouldApplyLiveStatusUpdate("u1", 6L, "u1", needsSnap))
        assertTrue(shouldApplyLiveStatusUpdate("u1", 5L, "u1", normalSnap))
        assertTrue(shouldApplyLiveStatusUpdate("u1", 6L, "u2", needsSnap))

        val endedSnap = parseMobileLiveStatusSnapshot(
            """{"version":1,"revision":1,"updatedAtMs":1767000000000,"liveCount":0,"tasksCount":0,"needsYouCount":0,"tasksGlyphState":"idle","phase":"ended","liveBots":[],"items":[]}""",
        )!!
        assertEquals("", formatLiveStatusChipText(endedSnap))
        assertTrue(shouldApplyLiveStatusUpdate("u1", 99L, "u1", endedSnap))

        // Invalid JSON / wrong version / invalid counts fail closed.
        assertNull(parseMobileLiveStatusSnapshot("{bad"))
        assertNull(
            parseMobileLiveStatusSnapshot(
                """{"version":2,"revision":1,"liveCount":0,"tasksCount":0,"needsYouCount":0,"phase":"ended"}""",
            ),
        )
        assertNull(
            parseMobileLiveStatusSnapshot(
                """{"version":1,"revision":1,"liveCount":0,"tasksCount":0,"needsYouCount":2,"phase":"active"}""",
            ),
        )
    }

    @Test
    fun enforcesSevenCharChipBudgetAndCanonicalTokenLocalizationAcrossAllFiveLocales() {
        val zhCn = LiveStatusCopyStrings(
            chipLive = { "$it\u8FDB\u884C\u4E2D" },
            chipLiveOverflow = "99+\u8FDB\u884C\u4E2D",
            chipNeed = { "$it\u5F85\u5904\u7406" },
            chipNeedOverflow = "99+\u5F85\u5904\u7406",
            chipTask = { "$it\u4EFB\u52A1" },
            chipTaskOverflow = "99+\u4EFB\u52A1",
            countLive = { "$it \u8FDB\u884C\u4E2D" },
            countNeedsYou = { "$it \u5F85\u5904\u7406" },
            countTasks = { "$it \u4E2A\u4EFB\u52A1" },
            actionReview = "\u53BB\u786E\u8BA4",
            actionOpenTasks = "\u67E5\u770B\u4EFB\u52A1",
            statusReviewReady = "\u5F85\u786E\u8BA4",
            statusBlocked = "\u5DF2\u963B\u585E",
            statusWorking = "\u5904\u7406\u4E2D",
            statusLive = "\u8FDB\u884C\u4E2D",
            statusActiveSessions = { "$it \u4E2A\u6D3B\u8DC3" },
        )
        val zhTw = LiveStatusCopyStrings(
            chipLive = { "$it\u9032\u884C\u4E2D" },
            chipLiveOverflow = "99+\u9032\u884C\u4E2D",
            chipNeed = { "$it\u5F85\u8655\u7406" },
            chipNeedOverflow = "99+\u5F85\u8655\u7406",
            chipTask = { "$it\u4EFB\u52D9" },
            chipTaskOverflow = "99+\u4EFB\u52D9",
            countLive = { "$it \u9032\u884C\u4E2D" },
            countNeedsYou = { "$it \u5F85\u8655\u7406" },
            countTasks = { "$it \u500B\u4EFB\u52D9" },
            actionReview = "\u53BB\u78BA\u8A8D",
            actionOpenTasks = "\u67E5\u770B\u4EFB\u52D9",
            statusReviewReady = "\u5F85\u78BA\u8A8D",
            statusBlocked = "\u5DF2\u53D7\u963B",
            statusWorking = "\u8655\u7406\u4E2D",
            statusLive = "\u9032\u884C\u4E2D",
            statusActiveSessions = { "$it \u500B\u6D3B\u8E8D" },
        )
        val ja = LiveStatusCopyStrings(
            chipLive = { "$it\u5B9F\u884C\u4E2D" },
            chipLiveOverflow = "99+\u5B9F\u884C\u4E2D",
            chipNeed = { "$it\u8981\u78BA\u8A8D" },
            chipNeedOverflow = "99+\u8981\u78BA\u8A8D",
            chipTask = { "$it\u4EF6" },
            chipTaskOverflow = "99+\u4EF6",
            countLive = { "$it\u4EF6\u5B9F\u884C\u4E2D" },
            countNeedsYou = { "$it\u4EF6\u8981\u78BA\u8A8D" },
            countTasks = { "\u30BF\u30B9\u30AF$it\u4EF6" },
            actionReview = "\u78BA\u8A8D\u3059\u308B",
            actionOpenTasks = "\u30BF\u30B9\u30AF\u3092\u958B\u304F",
            statusReviewReady = "\u78BA\u8A8D\u5F85\u3061",
            statusBlocked = "\u30D6\u30ED\u30C3\u30AF\u4E2D",
            statusWorking = "\u4F5C\u696D\u4E2D",
            statusLive = "\u5B9F\u884C\u4E2D",
            statusActiveSessions = { "$it\u4EF6\u7A3C\u50CD\u4E2D" },
        )
        val ko = LiveStatusCopyStrings(
            chipLive = { "$it \uC9C4\uD589" },
            chipLiveOverflow = "99+\uC9C4\uD589",
            chipNeed = { "$it \uD655\uC778" },
            chipNeedOverflow = "99+\uD655\uC778",
            chipTask = { "$it \uC791\uC5C5" },
            chipTaskOverflow = "99+\uC791\uC5C5",
            countLive = { "$it\uAC1C \uC9C4\uD589 \uC911" },
            countNeedsYou = { "$it\uAC74 \uD655\uC778 \uD544\uC694" },
            countTasks = { "\uC791\uC5C5 $it\uAC1C" },
            actionReview = "\uD655\uC778\uD558\uAE30",
            actionOpenTasks = "\uC791\uC5C5 \uC5F4\uAE30",
            statusReviewReady = "\uAC80\uD1A0 \uB300\uAE30",
            statusBlocked = "\uCC28\uB2E8\uB428",
            statusWorking = "\uC791\uC5C5 \uC911",
            statusLive = "\uC9C4\uD589 \uC911",
            statusActiveSessions = { "$it\uAC1C \uD65C\uC131" },
        )

        val snap = parseMobileLiveStatusSnapshot(activeSnapshotJson(subtitle = "Review ready"))!!
        val runningOnly = snap.copy(
            liveCount = 2,
            needsYouCount = 0,
            tasksCount = 3,
            items = listOf(snap.items[1]),
        )
        val locales = listOf(LiveStatusCopyStrings.ENGLISH, zhCn, zhTw, ja, ko)
        for (copy in locales) {
            val samples = listOf(
                formatLiveStatusChipText(snap.copy(liveCount = 99), copy),
                formatLiveStatusChipText(snap.copy(liveCount = 120), copy),
                formatLiveStatusChipText(snap.copy(liveCount = 0, needsYouCount = 99, tasksCount = 99), copy),
                formatLiveStatusChipText(snap.copy(liveCount = 0, needsYouCount = 120, tasksCount = 120), copy),
            )
            samples.forEach { chip ->
                assertTrue("Chip '$chip' must be non-empty", chip.isNotEmpty())
                assertTrue("Chip '$chip' exceeds 7 chars", chip.length <= LIVE_STATUS_CHIP_MAX_CHARS)
            }
            assertEquals(copy.chipLive(99), samples[0])
            assertEquals(copy.chipLiveOverflow, samples[1])
            assertEquals(copy.chipNeed(99), samples[2])
            assertEquals(copy.chipNeedOverflow, samples[3])

            // Running-only drops filler rows and uses localized statusWorking without repeating title.
            val runningPresentation = resolveLiveStatusPresentation(runningOnly, copy)
            assertEquals(emptyList<String>(), runningPresentation.rowLines)
            assertNull(runningPresentation.subText)
            assertEquals(copy.statusWorking, runningPresentation.collapsedText)
            assertEquals(copy.statusWorking, runningPresentation.expandedText)
            assertFalse(runningPresentation.useInboxStyleLegacy)

            assertEquals(copy.statusReviewReady, localizeLiveStatusSubtitleToken("Review ready", copy))
            assertEquals(copy.statusBlocked, localizeLiveStatusSubtitleToken("Blocked", copy))
            assertEquals(copy.statusWorking, localizeLiveStatusSubtitleToken("Working", copy))
            assertEquals(copy.statusLive, localizeLiveStatusSubtitleToken("Live", copy))
            assertEquals(copy.statusActiveSessions(3), localizeLiveStatusSubtitleToken("3 active", copy))
            assertEquals("Custom deploy note", localizeLiveStatusSubtitleToken("Custom deploy note", copy))
        }

        assertEquals("Alli · \u5F85\u786E\u8BA4", formatLiveStatusRowLine(snap.items[0], zhCn))
        assertEquals("2 \u8FDB\u884C\u4E2D · Alli, Cecilia", formatLiveStatusTitle(snap, zhCn))
        assertEquals("1 \u5F85\u5904\u7406", formatLiveStatusSubText(snap, zhCn))
        assertEquals("Alli · \u78BA\u8A8D\u5F85\u3061", formatLiveStatusRowLine(snap.items[0], ja))
        assertEquals("Alli · \uAC80\uD1A0 \uB300\uAE30", formatLiveStatusRowLine(snap.items[0], ko))
    }

    @Test
    fun missingViewerUserIdNeverWipesHomeWidgetSnapshotOnBackgroundPush() {
        val storage = LiveStatusTestWidgetStorage()
        var now = 1_767_000_000_000L
        val store = MobileWidgetSnapshotStore(storage) { now }
        val initial = parseMobileLiveStatusSnapshot(activeSnapshotJson(revision = 5, subtitle = "Review ready"))!!
        val newer = parseMobileLiveStatusSnapshot(activeSnapshotJson(revision = 6, subtitle = "Running tests"))!!
        val ended = parseMobileLiveStatusSnapshot(
            """{"version":1,"revision":7,"updatedAtMs":1767000005000,"liveCount":0,"tasksCount":0,"needsYouCount":0,"tasksGlyphState":"idle","phase":"ended","liveBots":[],"items":[]}""",
        )!!

        // Seed signed-in widget state for user "u1".
        assertTrue(syncWidgetSnapshotForLiveStatus(store, "u1", initial, clearWhenViewerMissing = false))
        assertEquals(MobileWidgetDisplayMode.Active(initial), resolveMobileWidgetDisplayMode(store.read()))

        // Background FCM push without viewerUserId (active or ended) must NEVER wipe the widget.
        assertFalse(syncWidgetSnapshotForLiveStatus(store, null, newer, clearWhenViewerMissing = false))
        assertFalse(syncWidgetSnapshotForLiveStatus(store, "", newer, clearWhenViewerMissing = false))
        assertFalse(syncWidgetSnapshotForLiveStatus(store, null, ended, clearWhenViewerMissing = false))
        assertEquals("u1", store.read()?.viewerUserId)
        assertEquals(MobileWidgetDisplayMode.Active(initial), resolveMobileWidgetDisplayMode(store.read()))

        // Even foreground sync with missing viewerUserId does not wipe on an active snapshot.
        assertFalse(syncWidgetSnapshotForLiveStatus(store, null, newer, clearWhenViewerMissing = true))
        assertEquals("u1", store.read()?.viewerUserId)

        // Valid viewerUserId updates the widget snapshot normally.
        now += 1_000L
        assertTrue(syncWidgetSnapshotForLiveStatus(store, "u1", newer, clearWhenViewerMissing = false))
        assertEquals(MobileWidgetDisplayMode.Active(newer), resolveMobileWidgetDisplayMode(store.read()))

        // Explicit foreground sign-out (empty viewer + ended phase) clears widget to SignedOut.
        assertTrue(syncWidgetSnapshotForLiveStatus(store, null, ended, clearWhenViewerMissing = true))
        assertNull(store.read())
        assertEquals(MobileWidgetDisplayMode.SignedOut, resolveMobileWidgetDisplayMode(store.read()))
    }

    @Test
    fun enforcesNeedsYouOnlyRowsRunningOnlyCleanStatusAndSkewFallbacks() {
        val needsOne = MobileLiveStatusRow(
            kind = "needs_you",
            title = "Alli",
            subtitle = "Approve deploy",
            deepLink = "/c/channels/srv_1/ch_1?seq=12",
            accent = "amber",
            updatedAtMs = 1_767_000_000_000L,
        )
        val needsTwo = MobileLiveStatusRow(
            kind = "needs_you",
            title = "Cecilia",
            subtitle = "Confirm release",
            deepLink = "/c/me/dm_2?seq=9",
            accent = "amber",
            updatedAtMs = 1_766_999_950_000L,
        )
        val ordinaryTask = MobileLiveStatusRow(
            kind = "task",
            title = "Madox",
            subtitle = "Running checks",
            deepLink = "/c/me/dm_3?seq=4",
            accent = "green",
            updatedAtMs = 1_766_999_900_000L,
        )
        val liveBotRow = MobileLiveStatusRow(
            kind = "live_bot",
            title = "Alli",
            subtitle = "2 active",
            deepLink = "/c/me/bots",
            accent = "green",
            updatedAtMs = 1_767_000_000_000L,
        )
        val base = MobileLiveStatusSnapshot(
            version = 1,
            revision = 10L,
            updatedAtMs = 1_767_000_000_000L,
            liveCount = 2,
            tasksCount = 4,
            needsYouCount = 3,
            tasksGlyphState = "blocked_by_you",
            phase = "active",
            liveBots = listOf(MobileLiveStatusBot("b1", "Alli"), MobileLiveStatusBot("b2", "Cecilia")),
            items = listOf(needsOne, needsTwo),
        )

        // Two needs_you rows with needsYouCount > items.size renders both cleanly with zero "+1 more".
        val twoNeeds = resolveLiveStatusPresentation(base)
        assertEquals("2 live · Alli, Cecilia", twoNeeds.title)
        assertEquals("3 needs you", twoNeeds.subText)
        assertEquals(listOf("Alli · Approve deploy", "Cecilia · Confirm release"), twoNeeds.rowLines)
        assertEquals("Alli · Approve deploy\nCecilia · Confirm release", twoNeeds.expandedText)
        assertEquals("/c/channels/srv_1/ch_1?seq=12", twoNeeds.primaryDeepLink)
        assertEquals("/c/channels/srv_1/ch_1?seq=12", twoNeeds.reviewDeepLink)
        assertEquals(LIVE_STATUS_AMBER_COLOR, twoNeeds.accentColor)
        assertTrue(twoNeeds.useInboxStyleLegacy)

        // Running-only with task/live_bot filler rows drops rows, hides tasksCount, and opens Tasks.
        val runningWithTask = base.copy(
            liveCount = 2,
            tasksCount = 3,
            needsYouCount = 0,
            tasksGlyphState = "running",
            liveBots = emptyList(),
            items = listOf(ordinaryTask, liveBotRow),
        )
        assertFalse(shouldDismissLiveStatusNotification(runningWithTask))
        val runPres = resolveLiveStatusPresentation(runningWithTask)
        assertEquals("2 live", runPres.title)
        assertNull(runPres.subText)
        assertEquals(emptyList<String>(), runPres.rowLines)
        assertEquals("Working", runPres.collapsedText)
        assertEquals("Working", runPres.expandedText)
        assertEquals("2 live", runPres.chipText)
        assertEquals(LIVE_STATUS_EMERALD_COLOR, runPres.accentColor)
        assertEquals(MOBILE_PUSH_OPEN_TASKS_DEEP_LINK, runPres.primaryDeepLink)
        assertNull(runPres.reviewDeepLink)
        assertFalse(runPres.useInboxStyleLegacy)

        // Skew: needsYouCount > 0 with empty items stays active with statusReviewReady fallback (no title dup).
        val needsEmptyItems = base.copy(
            liveCount = 0,
            tasksCount = 2,
            needsYouCount = 2,
            liveBots = emptyList(),
            items = emptyList(),
        )
        assertFalse(shouldDismissLiveStatusNotification(needsEmptyItems))
        val emptyItemsPres = resolveLiveStatusPresentation(needsEmptyItems)
        assertEquals("2 needs you", emptyItemsPres.title)
        assertNull(emptyItemsPres.subText)
        assertEquals("Review ready", emptyItemsPres.collapsedText)
        assertEquals("Review ready", emptyItemsPres.expandedText)
        assertEquals("2 need", emptyItemsPres.chipText)
        assertEquals(LIVE_STATUS_AMBER_COLOR, emptyItemsPres.accentColor)
        assertEquals(MOBILE_PUSH_OPEN_TASKS_DEEP_LINK, emptyItemsPres.primaryDeepLink)
        assertNull(emptyItemsPres.reviewDeepLink)
        assertFalse(emptyItemsPres.useInboxStyleLegacy)

        // Reverse skew: needsYouCount == 0 with a needs_you item must NOT falsely dismiss.
        val reverseSkew = base.copy(
            liveCount = 0,
            tasksCount = 1,
            needsYouCount = 0,
            liveBots = emptyList(),
            items = listOf(needsOne),
        )
        assertFalse(shouldDismissLiveStatusNotification(reverseSkew))
        assertEquals(1, effectiveLiveStatusNeedsYouCount(reverseSkew))
        val skewPres = resolveLiveStatusPresentation(reverseSkew)
        assertEquals("1 needs you", skewPres.title)
        assertEquals("1 need", skewPres.chipText)
        assertEquals(LIVE_STATUS_AMBER_COLOR, skewPres.accentColor)
        assertEquals("/c/channels/srv_1/ch_1?seq=12", skewPres.primaryDeepLink)
        assertEquals("/c/channels/srv_1/ch_1?seq=12", skewPres.reviewDeepLink)
    }

    @Test
    fun dismissesOrdinaryTasksOnlyBypassesRevisionSplitAllowsReentryAndKeepsWidgetIntact() {
        val storage = LiveStatusTestWidgetStorage()
        var now = 1_767_000_000_000L
        val store = MobileWidgetSnapshotStore(storage) { now }
        val activeFcm = parseMobileLiveStatusSnapshot(activeSnapshotJson(revision = 50L, subtitle = "Review ready"))!!
        val ordinaryTasksOnlyFcm = activeFcm.copy(
            revision = 51L,
            liveCount = 0,
            tasksCount = 3,
            needsYouCount = 0,
            tasksGlyphState = "running",
            phase = "active",
            liveBots = emptyList(),
            items = listOf(activeFcm.items[1]),
        )
        val ordinaryTasksOnlyFg = ordinaryTasksOnlyFcm.copy(revision = 2L)
        val reentryFg = activeFcm.copy(
            revision = 1L,
            liveCount = 1,
            tasksCount = 1,
            needsYouCount = 0,
            tasksGlyphState = "running",
            phase = "active",
            items = listOf(activeFcm.items[1]),
        )

        // 1. Background FCM posts at rev=50 (even with null viewerUserId, never falsely dismisses).
        assertFalse(shouldDismissLiveStatusNotification(activeFcm))
        assertTrue(syncWidgetSnapshotForLiveStatus(store, "u1", activeFcm, clearWhenViewerMissing = false))
        val afterFcm = resolveLiveStatusTransition(LiveStatusPrefsState(null, 0L), null, activeFcm)
        assertEquals(LiveStatusApplyAction.POST, afterFcm.action)
        assertEquals(50L, afterFcm.nextPrefs.lastRevision)

        // 2. Background ordinary-tasks-only zero-state at rev=51 updates Home Widget to Active(tasks=3)
        //    and dismisses Live Updates; foreground zero-state at rev=2 also bypasses FCM rev=50.
        assertTrue(shouldDismissLiveStatusNotification(ordinaryTasksOnlyFcm))
        assertTrue(shouldDismissLiveStatusNotification(ordinaryTasksOnlyFg))
        assertTrue(shouldApplyLiveStatusUpdate("u1", 50L, "u1", ordinaryTasksOnlyFg))
        now += 1_000L
        assertTrue(syncWidgetSnapshotForLiveStatus(store, "u1", ordinaryTasksOnlyFcm, clearWhenViewerMissing = false))
        assertEquals(
            MobileWidgetDisplayMode.Active(ordinaryTasksOnlyFcm),
            resolveMobileWidgetDisplayMode(store.read()),
        )

        val afterDismiss = resolveLiveStatusTransition(
            LiveStatusPrefsState("u1", 50L),
            "u1",
            ordinaryTasksOnlyFg,
        )
        assertEquals(LiveStatusApplyAction.DISMISS, afterDismiss.action)
        assertEquals(0L, afterDismiss.nextPrefs.lastRevision)
        assertNull(afterDismiss.nextPrefs.lastViewer)
        // Widget snapshot remains Active (never cleared to SignedOut or Empty on zero-state notification dismiss).
        assertEquals(
            MobileWidgetDisplayMode.Active(ordinaryTasksOnlyFcm),
            resolveMobileWidgetDisplayMode(store.read()),
        )

        // 3. Subsequent foreground active re-entry at rev=1 is accepted because prefs were cleared.
        val afterReentry = resolveLiveStatusTransition(afterDismiss.nextPrefs, "u1", reentryFg)
        assertEquals(LiveStatusApplyAction.POST, afterReentry.action)
        assertEquals(1L, afterReentry.nextPrefs.lastRevision)
        assertEquals("u1", afterReentry.nextPrefs.lastViewer)

        // 4. Stale active update while active is still dropped.
        val staleActive = resolveLiveStatusTransition(
            LiveStatusPrefsState("u1", 50L),
            "u1",
            reentryFg,
        )
        assertEquals(LiveStatusApplyAction.IGNORE, staleActive.action)
        assertEquals(50L, staleActive.nextPrefs.lastRevision)
    }
}
