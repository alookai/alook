package ai.alook.plugin.mobilepush

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

private class InMemoryWidgetStorage : WidgetKeyValueStorage {
    private val map = mutableMapOf<String, String>()
    override fun getString(key: String): String? = map[key]
    override fun putString(key: String, value: String) {
        map[key] = value
    }
    override fun remove(key: String) {
        map.remove(key)
    }
}

class MobileHomeWidgetTest {
    private fun sampleSnapshot(
        revision: Long = 3L,
        liveCount: Int = 2,
        tasksCount: Int = 3,
        needsYouCount: Int = 1,
        phase: String = "active",
    ) = MobileLiveStatusSnapshot(
        version = 1,
        revision = revision,
        updatedAtMs = 1_767_000_000_000L,
        liveCount = liveCount,
        tasksCount = tasksCount,
        needsYouCount = needsYouCount,
        tasksGlyphState = if (needsYouCount > 0) "blocked_by_you" else "running",
        phase = phase,
        liveBots = listOf(
            MobileLiveStatusBot("b1", "Alli"),
            MobileLiveStatusBot("b2", "Cecilia"),
        ),
        items = if (phase == "ended") {
            emptyList()
        } else {
            listOf(
                MobileLiveStatusRow(
                    kind = "needs_you",
                    title = "Approve deploy",
                    subtitle = "Waiting on you",
                    deepLink = "/c/channels/srv_1/ch_9?seq=7",
                    accent = "amber",
                    updatedAtMs = 1_767_000_000_000L,
                ),
            )
        },
    )

    @Test
    fun widgetStorePersistsDedupesSeparatesSignedInEmptyFromSignedOutAndFailsClosed() {
        val storage = InMemoryWidgetStorage()
        var now = 1_767_000_000_000L
        val store = MobileWidgetSnapshotStore(storage) { now }

        assertNull(store.read())
        assertEquals(MobileWidgetDisplayMode.SignedOut, resolveMobileWidgetDisplayMode(store.read()))
        assertEquals(
            MOBILE_PUSH_OPEN_TASKS_DEEP_LINK,
            resolveMobileWidgetPrimaryDeepLink(MobileWidgetDisplayMode.SignedOut),
        )

        val active = sampleSnapshot()
        assertTrue(store.write("user_1", active))
        val activeMode = resolveMobileWidgetDisplayMode(store.read())
        assertEquals(MobileWidgetDisplayMode.Active(active), activeMode)
        assertEquals("/c/channels/srv_1/ch_9?seq=7", resolveMobileWidgetPrimaryDeepLink(activeMode))

        // Identical snapshot does not re-trigger widget update.
        assertFalse(store.write("user_1", active))

        // Stale lower revision for same viewer is ignored.
        assertFalse(store.write("user_1", sampleSnapshot(revision = 2L)))

        // Viewer switch accepts lower revision.
        assertTrue(store.write("user_2", sampleSnapshot(revision = 1L)))
        assertEquals("user_2", store.read()?.viewerUserId)

        // Signed-in empty (ended 0·0 with non-empty viewer) renders Empty, NOT SignedOut.
        now += 5_000L
        val ended = sampleSnapshot(revision = 4L, liveCount = 0, tasksCount = 0, needsYouCount = 0, phase = "ended")
        assertTrue(store.write("user_2", ended))
        assertEquals(MobileWidgetDisplayMode.Empty, resolveMobileWidgetDisplayMode(store.read()))
        assertEquals(
            MOBILE_PUSH_OPEN_TASKS_DEEP_LINK,
            resolveMobileWidgetPrimaryDeepLink(MobileWidgetDisplayMode.Empty),
        )

        // Empty viewer or clear() wipes cached snapshot -> SignedOut.
        assertTrue(store.write("", active))
        assertNull(store.read())
        assertEquals(MobileWidgetDisplayMode.SignedOut, resolveMobileWidgetDisplayMode(store.read()))
        assertFalse(store.clear())

        // Corrupt or oversized JSON fails closed to null (SignedOut).
        storage.putString("snapshot.v1", "{bad-json")
        assertNull(store.read())
        storage.putString("snapshot.v1", "a".repeat(WIDGET_SNAPSHOT_MAX_BYTES + 1))
        assertNull(store.read())
    }

    @Test
    fun widgetFormattingEnforcesDotGlyphsAvatarSlotsCopyMinimalismAndRelativeTimes() {
        for (ch in listOf('0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '+')) {
            assertEquals(7, WIDGET_DOT_GLYPHS[ch]?.size)
        }
        assertEquals("0", formatWidgetCompactCount(0))
        assertEquals("2", formatWidgetCompactCount(2))
        assertEquals("99+", formatWidgetCompactCount(140))

        val bots = (1..4).map { MobileLiveStatusBot("b$it", "Bot$it") }
        val zero = resolveWidgetAvatarSlots(0, emptyList())
        assertFalse(zero.showLiveCluster)
        assertEquals(0, zero.overflowCount)

        val four = resolveWidgetAvatarSlots(4, bots)
        assertTrue(four.showLiveCluster)
        assertEquals(4, four.visibleBots.size)
        assertEquals(0, four.overflowCount)

        val five = resolveWidgetAvatarSlots(5, bots)
        assertTrue(five.showLiveCluster)
        assertEquals(3, five.visibleBots.size)
        assertEquals(2, five.overflowCount)

        assertEquals("", sanitizeWidgetSubtitle("Waiting on you"))
        assertEquals("", sanitizeWidgetSubtitle("  waiting on you  "))
        assertEquals("#release · Building", sanitizeWidgetSubtitle(" #release · Building "))

        assertEquals("1 needs you", formatWidgetTasksPill(sampleSnapshot(tasksCount = 3, needsYouCount = 1), true))
        assertEquals("1 needs you · 3", formatWidgetTasksPill(sampleSnapshot(tasksCount = 3, needsYouCount = 1), false))
        assertEquals("Tasks 3", formatWidgetTasksPill(sampleSnapshot(tasksCount = 3, needsYouCount = 0), false))
        assertEquals("0 tasks", formatWidgetTasksPill(sampleSnapshot(tasksCount = 0, needsYouCount = 0), false))

        assertEquals("now", formatWidgetRelativeTime(1_000_000L, 1_040_000L))
        assertEquals("5m", formatWidgetRelativeTime(1_000_000L, 1_300_000L))
        assertEquals("2h", formatWidgetRelativeTime(1_000_000L, 8_200_000L))
        assertEquals("1d", formatWidgetRelativeTime(1_000_000L, 87_400_000L))
        assertNotNull(widgetAvatarColorForId("b1"))
    }

    @Test
    fun liveAvatarCacheEnforcesAllowlistBoundsIsolationLruTtlAndClear() {
        assertEquals("/api/community/users/b1/avatar?v=2", normalizeLiveAvatarUrl("/api/community/users/b1/avatar?v=2"))
        assertEquals(
            "/api/community/users/b1/avatar?v=2",
            normalizeLiveAvatarUrl("https://alook.ai/api/community/users/b1/avatar?v=2&exp=123&sig=abc"),
        )
        assertEquals(
            "/api/community/users/b1/avatar",
            normalizeLiveAvatarUrl("https://staging.alook.ai/api/community/users/b1/avatar?exp=1&sig=s"),
        )
        for (bad in listOf(
            "/api/community/bots/b1/avatar",
            "https://lh3.googleusercontent.com/a/example",
            "http://alook.ai/api/community/users/b1/avatar",
            "https://alook.ai:8443/api/community/users/b1/avatar",
            "/api/community/users/../bots/b1/avatar",
        )) {
            assertNull(normalizeLiveAvatarUrl(bad))
        }
        val keyA = liveAvatarCacheFileName("viewer_a", "/api/community/users/b1/avatar?v=2")
        val keyB = liveAvatarCacheFileName("viewer_b", "/api/community/users/b1/avatar?v=2")
        assertNotNull(keyA)
        assertNotEquals(keyA, keyB)

        val dir = Files.createTempDirectory("alook-live-avatars").toFile()
        try {
            var now = 1_767_000_000_000L
            val cache = MobileLiveAvatarCache(
                dir,
                nowMs = { now },
                transcoder = { it },
                maxFiles = 2,
                maxTotalBytes = 500,
            )
            val jpeg = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte(), 1, 2, 3, 4)

            assertFalse(
                cache.storeEncodedBytes(
                    "viewer_a",
                    "/api/community/users/b1/avatar",
                    ByteArray(LIVE_AVATAR_MAX_FILE_BYTES + 1),
                ),
            )
            assertTrue(cache.storeEncodedBytes("viewer_a", "/api/community/users/b1/avatar?v=2", jpeg))
            assertArrayEquals(
                jpeg,
                cache.loadBytes("viewer_a", "https://alook.ai/api/community/users/b1/avatar?v=2&exp=1&sig=s"),
            )
            assertNull(cache.loadBytes("viewer_b", "/api/community/users/b1/avatar?v=2"))

            // LRU eviction by maxFiles = 2 evicts oldest entry.
            now += 1_000L
            assertTrue(cache.storeEncodedBytes("viewer_a", "/api/community/users/b2/avatar", jpeg))
            now += 1_000L
            assertTrue(cache.storeEncodedBytes("viewer_a", "/api/community/users/b3/avatar", jpeg))
            assertNull(cache.loadBytes("viewer_a", "/api/community/users/b1/avatar?v=2"))
            assertNotNull(cache.loadBytes("viewer_a", "/api/community/users/b3/avatar"))

            // TTL expiry purges stale file on read.
            now += LIVE_AVATAR_TTL_MS + 1_000L
            assertNull(cache.loadBytes("viewer_a", "/api/community/users/b3/avatar"))

            // Corrupt/oversized on-disk file fails closed; clearAll purges directory.
            assertTrue(cache.storeEncodedBytes("viewer_a", "/api/community/users/b4/avatar", jpeg))
            val corruptName = liveAvatarCacheFileName("viewer_a", "/api/community/users/b5/avatar")!!
            File(dir, corruptName).writeBytes(ByteArray(LIVE_AVATAR_MAX_FILE_BYTES + 10))
            assertNull(cache.loadBytes("viewer_a", "/api/community/users/b5/avatar"))
            cache.clearAll()
            assertFalse(dir.exists())
        } finally {
            dir.deleteRecursively()
        }
    }
}
