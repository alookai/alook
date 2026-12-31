package ai.alook.plugin.mobilepush

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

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
              "title": "Approve deploy",
              "subtitle": "$subtitle",
              "deepLink": "/c/channels/srv_1/ch_1?seq=12",
              "accent": "amber",
              "updatedAtMs": 1767000000000
            },
            {
              "kind": "task",
              "title": "Run nightly suite",
              "subtitle": "Running checks",
              "deepLink": "/c/me/dm_1?seq=5",
              "accent": "green",
              "updatedAtMs": 1766999900000
            }
          ]
        }
    """.trimIndent()

    @Test
    fun parsesSnapshotEnforcesChipLengthAndFormatsHeaderAndRowsWithoutFiller() {
        val snap = parseMobileLiveStatusSnapshot(activeSnapshotJson())
        assertNotNull(snap)
        assertEquals(2, snap!!.liveCount)
        assertEquals(3, snap.tasksCount)
        assertEquals(1, snap.needsYouCount)
        assertEquals(2, snap.liveBots.size)
        assertEquals(2, snap.items.size)

        // Short critical text is strictly <= 7 chars across all count bands.
        val chip = formatLiveStatusChipText(snap)
        assertEquals("2 live", chip)
        assertTrue(chip.length <= 7)

        val highLiveChip = formatLiveStatusChipText(snap.copy(liveCount = 142))
        assertEquals("99+live", highLiveChip)
        assertTrue(highLiveChip.length <= 7)

        val needsChip = formatLiveStatusChipText(snap.copy(liveCount = 0, needsYouCount = 3))
        assertEquals("3 need", needsChip)
        assertTrue(needsChip.length <= 7)

        val taskChip = formatLiveStatusChipText(
            snap.copy(liveCount = 0, needsYouCount = 0, tasksCount = 4),
        )
        assertEquals("4 task", taskChip)
        assertTrue(taskChip.length <= 7)

        // Header names live bots cleanly; subText carries needs you count.
        assertEquals("2 live · Alli, Cecilia", formatLiveStatusTitle(snap))
        assertEquals("1 needs you", formatLiveStatusSubText(snap))

        // Row formatting clamps long N-1 strings and never emits "Waiting on you" filler.
        assertEquals("Approve deploy", formatLiveStatusRowLine(snap.items[0]))
        assertEquals("Run nightly suite · Running checks", formatLiveStatusRowLine(snap.items[1]))
        assertEquals(
            "Approve deploy · +1 more",
            formatLiveStatusExpandedSummary(snap, snap.items.map(::formatLiveStatusRowLine)),
        )

        val longRow = MobileLiveStatusRow(
            kind = "task",
            title = "A very long raw chat message that should be clamped cleanly",
            subtitle = "A very long progress subtitle that should also clamp cleanly without overflowing",
            deepLink = "/c/me?panel=tasks",
            accent = "green",
            updatedAtMs = 1_767_000_000_000L,
        )
        val clamped = formatLiveStatusRowLine(longRow)
        assertTrue(clamped.contains("…"))
        assertTrue(clamped.length <= 64)

        val fillerSnap = parseMobileLiveStatusSnapshot(activeSnapshotJson(subtitle = "Waiting on you"))!!
        assertEquals("Approve deploy", formatLiveStatusRowLine(fillerSnap.items[0]))
        assertFalse(formatLiveStatusRowLine(fillerSnap.items[0]).contains("Waiting on you"))
    }

    @Test
    fun buildsProgressSegmentsForNormalAndNeedsYouStatesAndEnforcesMonotonicRevision() {
        val needsSnap = parseMobileLiveStatusSnapshot(activeSnapshotJson(revision = 5, needsYouCount = 1))!!
        val needsSpec = buildLiveStatusProgressSpec(needsSnap)
        assertEquals(LIVE_STATUS_AMBER_COLOR, needsSpec.accentColor)
        assertNotNull(needsSpec.alertPointPosition)
        assertEquals(100, needsSpec.segments.sumOf { it.length })
        assertTrue(needsSpec.segments.any { it.color == LIVE_STATUS_EMERALD_COLOR })
        assertTrue(needsSpec.segments.any { it.color == LIVE_STATUS_AMBER_COLOR })

        val normalSnap = parseMobileLiveStatusSnapshot(activeSnapshotJson(revision = 6, needsYouCount = 0))!!
        val normalSpec = buildLiveStatusProgressSpec(normalSnap)
        assertEquals(LIVE_STATUS_EMERALD_COLOR, normalSpec.accentColor)
        assertNull(normalSpec.alertPointPosition)
        assertEquals(100, normalSpec.segments.sumOf { it.length })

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
        assertNull(parseMobileLiveStatusSnapshot("""{"version":2,"revision":1,"liveCount":0,"tasksCount":0,"needsYouCount":0,"phase":"ended"}"""))
        assertNull(parseMobileLiveStatusSnapshot("""{"version":1,"revision":1,"liveCount":0,"tasksCount":0,"needsYouCount":2,"phase":"active"}"""))
    }
}
