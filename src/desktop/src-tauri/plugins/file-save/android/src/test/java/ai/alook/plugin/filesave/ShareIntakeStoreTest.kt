package ai.alook.plugin.filesave

import android.content.Intent
import com.fasterxml.jackson.databind.ObjectMapper
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import java.nio.file.Files

class ShareIntakeStoreTest {
    private val mapper = ObjectMapper()

    @Test
    fun ignoresLaunchedFromHistoryAndNonShareActions() {
        assertTrue(ShareIntakeRules.isActionableShareIntent(Intent.ACTION_SEND, 0))
        assertTrue(ShareIntakeRules.isActionableShareIntent(Intent.ACTION_SEND_MULTIPLE, 0))
        assertFalse(
            ShareIntakeRules.isActionableShareIntent(
                Intent.ACTION_SEND,
                Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY,
            ),
        )
        assertFalse(
            ShareIntakeRules.isActionableShareIntent(
                Intent.ACTION_SEND_MULTIPLE,
                Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY,
            ),
        )
        assertFalse(ShareIntakeRules.isActionableShareIntent(Intent.ACTION_VIEW, 0))
        assertFalse(ShareIntakeRules.isActionableShareIntent(Intent.ACTION_MAIN, 0))
        assertFalse(ShareIntakeRules.isActionableShareIntent(null, 0))
    }

    @Test
    fun filtersContentUrisRejectsFileSchemeDeduplicatesAndCapsAtTen() {
        val raw = mutableListOf(
            "file:///data/data/ai.alook.android/files/secret.db",
            "android.resource://ai.alook.android/drawable/icon",
            "content://media/external/images/1",
            "content://media/external/images/1",
            "CONTENT://media/external/images/2",
        )
        for (i in 3..12) {
            raw += "content://media/external/images/$i"
        }
        val filtered = ShareIntakeRules.filterContentUris(raw)
        assertEquals(ShareIntakeRules.MAX_FILES, filtered.accepted.size)
        assertEquals(2, filtered.truncatedCount)
        assertEquals("content://media/external/images/1", filtered.accepted[0])
        assertEquals("CONTENT://media/external/images/2", filtered.accepted[1])
        assertFalse(filtered.accepted.any { it.startsWith("file:") || it.startsWith("android.resource:") })
    }

    @Test
    fun classifiesHttpUrlsVsPlainTextAndRejectsUnsafeSchemesAsUrl() {
        val pureUrl = ShareIntakeRules.classifyTextAndUrl("https://alook.ai/c/123?q=1", null)
        assertNull(pureUrl.text)
        assertEquals("https://alook.ai/c/123?q=1", pureUrl.url)

        val validPortUrl = ShareIntakeRules.classifyTextAndUrl("https://example.com:8443/path", null)
        assertNull(validPortUrl.text)
        assertEquals("https://example.com:8443/path", validPortUrl.url)

        val highPortUrl = ShareIntakeRules.classifyTextAndUrl("https://example.com:70000/path", null)
        assertNull(highPortUrl.url)
        assertEquals("https://example.com:70000/path", highPortUrl.text)

        val zeroPortUrl = ShareIntakeRules.classifyTextAndUrl("https://example.com:0/path", null)
        assertNull(zeroPortUrl.url)
        assertEquals("https://example.com:0/path", zeroPortUrl.text)

        val urlWithSubject = ShareIntakeRules.classifyTextAndUrl("https://alook.ai/docs", "Release notes")
        assertEquals("Release notes", urlWithSubject.text)
        assertEquals("https://alook.ai/docs", urlWithSubject.url)

        val jsScheme = ShareIntakeRules.classifyTextAndUrl("javascript:alert(1)", null)
        assertNull(jsScheme.url)
        assertEquals("javascript:alert(1)", jsScheme.text)

        val fileScheme = ShareIntakeRules.classifyTextAndUrl("file:///etc/passwd", null)
        assertNull(fileScheme.url)
        assertEquals("file:///etc/passwd", fileScheme.text)

        val dataScheme = ShareIntakeRules.classifyTextAndUrl("data:text/html,hi", null)
        assertNull(dataScheme.url)
        assertEquals("data:text/html,hi", dataScheme.text)

        val strippedNul = ShareIntakeRules.classifyTextAndUrl("hello\u0000world", "Sub\u0000ject")
        assertNull(strippedNul.url)
        assertEquals("Subject\nhelloworld", strippedNul.text)

        val oversized = "a".repeat(ShareIntakeRules.MAX_TEXT_BYTES + 200)
        val clamped = ShareIntakeRules.classifyTextAndUrl(oversized, null)
        assertEquals(ShareIntakeRules.MAX_TEXT_BYTES, clamped.text!!.toByteArray(Charsets.UTF_8).size)
    }

    @Test
    fun sanitizesFilenamesAndNormalizesMimeTypes() {
        assertEquals("photo.jpg", ShareIntakeRules.sanitizeFileName("../../secret/photo.jpg", 0))
        assertEquals("note_1.txt", ShareIntakeRules.sanitizeFileName("C:\\tmp\\note:1.txt", 0))
        assertEquals("_CON.txt", ShareIntakeRules.sanitizeFileName("CON.txt", 0))
        assertEquals("file-2", ShareIntakeRules.sanitizeFileName("...\u0000\n...", 1))
        val longName = "x".repeat(250) + ".png"
        assertTrue(ShareIntakeRules.sanitizeFileName(longName, 0).toByteArray(Charsets.UTF_8).size <= 180)

        assertEquals("image/png", ShareIntakeRules.normalizeMime("IMAGE/PNG; charset=binary", "*/*"))
        assertEquals("application/pdf", ShareIntakeRules.normalizeMime("*/*", "application/pdf"))
        assertEquals("application/octet-stream", ShareIntakeRules.normalizeMime("*/*", "invalid"))
    }

    @Test
    fun copyBoundedAbortsAtLimitPlusOneAndRejectsEmpty() {
        val dir = Files.createTempDirectory("alook-share-copy-").toFile()
        try {
            val okDest = File(dir, "ok.bin")
            val okPayload = ByteArray(16) { it.toByte() }
            assertEquals(16L, ShareIntakeStager.copyBounded(ByteArrayInputStream(okPayload), okDest, 16L))
            assertEquals(16L, okDest.length())

            val overDest = File(dir, "over.bin")
            val overPayload = ByteArray(17) { 1 }
            assertNull(ShareIntakeStager.copyBounded(ByteArrayInputStream(overPayload), overDest, 16L))

            val emptyDest = File(dir, "empty.bin")
            assertNull(ShareIntakeStager.copyBounded(ByteArrayInputStream(ByteArray(0)), emptyDest, 16L))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun stagesAtomicManifestSkipsOversizedEnforcesTenCapAndSweepsExpired() {
        val root = Files.createTempDirectory("alook-share-stage-").toFile()
        try {
            val now = 1_700_000_000_000L
            val staleDir = File(root, "11111111-1111-4111-8111-111111111111").apply { mkdirs() }
            val staleManifest = File(staleDir, "manifest.json").apply { writeText("{}") }
            staleDir.setLastModified(now - ShareIntakeRules.TTL_MS - 60_000L)
            staleManifest.setLastModified(now - ShareIntakeRules.TTL_MS - 60_000L)

            val oversizedStream = object : InputStream() {
                private var remaining = ShareIntakeRules.MAX_FILE_BYTES + 1
                override fun read(): Int {
                    if (remaining <= 0) return -1
                    remaining -= 1
                    return 0x41
                }
                override fun read(b: ByteArray, off: Int, len: Int): Int {
                    if (remaining <= 0) return -1
                    val toRead = minOf(len.toLong(), remaining).toInt()
                    b.fill(0x41, off, off + toRead)
                    remaining -= toRead
                    return toRead
                }
            }

            val items = listOf(
                ShareStreamItem(
                    displayName = "../pic.png",
                    mimeType = "image/png",
                    openStream = { ByteArrayInputStream(byteArrayOf(1, 2, 3, 4)) },
                    probeImageBounds = { 640 to 480 },
                ),
                ShareStreamItem(
                    displayName = "huge.bin",
                    mimeType = "application/octet-stream",
                    openStream = { oversizedStream },
                ),
            )

            val batchId = "22222222-2222-4222-8222-222222222222"
            val manifest = ShareIntakeStager.stageBatch(
                rootDir = root,
                text = "Check this",
                subject = null,
                items = items,
                extraTruncatedCount = 2,
                nowMs = now,
                batchId = batchId,
            )

            assertNotNull(manifest)
            assertFalse(staleDir.exists())
            assertEquals(batchId, manifest!!.batchId)
            assertEquals("Check this", manifest.text)
            assertNull(manifest.url)
            assertEquals(1, manifest.files.size)
            assertEquals("item-0", manifest.files[0].fileId)
            assertEquals("item-0.bin", manifest.files[0].stagedName)
            assertEquals("pic.png", manifest.files[0].name)
            assertEquals("image/png", manifest.files[0].mime)
            assertEquals(4L, manifest.files[0].bytes)
            assertEquals(640, manifest.files[0].width)
            assertEquals(480, manifest.files[0].height)
            assertEquals(3, manifest.truncatedFileCount)

            val batchDir = File(root, batchId)
            assertFalse(File(batchDir, "manifest.json.tmp").exists())
            assertTrue(File(batchDir, "manifest.json").isFile)
            assertTrue(File(batchDir, "item-0.bin").isFile)
            assertFalse(File(batchDir, "item-1.bin").exists())
            assertTrue(ShareIntakeStager.hasPendingManifest(root))

            val parsed = mapper.readTree(File(batchDir, "manifest.json"))
            assertEquals(batchId, parsed["batchId"].asText())
            assertEquals(3, parsed["truncatedFileCount"].asInt())

            val emptyBatch = ShareIntakeStager.stageBatch(
                rootDir = root,
                text = "   ",
                subject = null,
                items = emptyList(),
                nowMs = now,
                batchId = "33333333-3333-4333-8333-333333333333",
            )
            assertNull(emptyBatch)
            assertFalse(File(root, "33333333-3333-4333-8333-333333333333").exists())
        } finally {
            root.deleteRecursively()
        }
    }
}
