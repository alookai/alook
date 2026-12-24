package ai.alook.android

import java.io.File
import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AlookCrashTelemetryTest {
    private fun createTempDir(prefix: String): File =
        Files.createTempDirectory(prefix).toFile()

    @Test
    fun pureKotlinJsonEscapingAndSchemaValidity() {
        val event = AlookCrashTelemetry.TelemetryEvent(
            kind = "webview_terminated",
            appVersion = "0.1.113",
            surface = "/c/channel",
            boundary = "android_webview",
            name = "WebViewRenderProcessGone",
            code = "android_render_process_crashed",
            message = "Quote \"here\", backslash \\, newline\n\tcontrol\u0007end",
            stack = listOf("ai.alook.android.MainActivity.onCreate(MainActivity.kt:85)"),
            recoveryAttempt = 2,
        )
        val eventJson = AlookCrashTelemetry.serializeEvent(event)
        val batchJson = AlookCrashTelemetry.serializeBatch(eventJson)

        assertTrue(batchJson.startsWith("{\"events\":[{"))
        assertTrue(batchJson.endsWith("}]}"))
        assertTrue(eventJson.contains("\"platform\":\"android\""))
        assertTrue(eventJson.contains("\"kind\":\"webview_terminated\""))
        assertTrue(eventJson.contains("\"appVersion\":\"0.1.113\""))
        assertTrue(eventJson.contains("\"surface\":\"/c/channel\""))
        assertTrue(eventJson.contains("\"boundary\":\"android_webview\""))
        assertTrue(eventJson.contains("\"code\":\"android_render_process_crashed\""))
        assertTrue(eventJson.contains("\\\"here\\\""))
        assertTrue(eventJson.contains("\\\\"))
        assertTrue(eventJson.contains("\\n\\tcontrol\\u0007end"))
        assertTrue(eventJson.contains("\"state\":{\"recoveryAttempt\":2}"))
        assertFalse(eventJson.contains("\"userId\""))

        val wrapped = AlookCrashTelemetry.serializePendingRecord(1_700_000_000L, 0, eventJson)
        val parsed = AlookCrashTelemetry.parsePendingRecord(wrapped)
        assertNotNull(parsed)
        assertEquals(1_700_000_000L, parsed!!.createdAtEpochSecs)
        assertEquals(0, parsed.attempts)
        assertEquals(eventJson, parsed.eventJson)
    }

    @Test
    fun redactsPathsTokensEmailsIpv4UrlsAndMultibyteCjkSafely() {
        val jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig12345678"
        val cjkUser = "\u5f20\u4f1f" // cjk-fixture
        val raw = "崩溃于 /data/user/0/ai.alook.android/files/secret.db " + // cjk-fixture
            "/storage/emulated/0/Download/private.pdf " +
            "/Users/$cjkUser/work/a.kt C:\\Users\\bob\\AppData\\x.log " +
            "alice@example.com Bearer $jwt key=alook_secret_99 auth=anon_12345 " +
            "peer 10.0.2.2 https://alook.ai/c/invite/invSecret?token=abc " +
            "content://media/external/images/media/42 release 0.1.113"
        val clean = AlookCrashTelemetry.redactText(raw, 512)

        for (forbidden in listOf(
            "secret.db",
            "ai.alook.android",
            "private.pdf",
            cjkUser,
            "bob",
            "alice@example.com",
            jwt,
            "alook_secret_99",
            "anon_12345",
            "10.0.2.2",
            "invSecret",
            "token=abc",
            "media/42",
        )) {
            assertFalse("leaked $forbidden in: $clean", clean.contains(forbidden))
        }
        assertTrue("semver preserved: $clean", clean.contains("release 0.1.113"))
    }

    @Test
    fun capsStackFramesAtEightAndPreservesClassMethodFileLineOnly() {
        val frames = Array(14) { idx ->
            StackTraceElement(
                "ai.alook.android.Sample$idx",
                "runStep$idx",
                "Sample$idx.kt",
                100 + idx,
            )
        }
        val sanitized = AlookCrashTelemetry.sanitizeStackTrace(frames)
        assertEquals(AlookCrashTelemetry.MAX_STACK_FRAMES, sanitized.size)
        assertEquals("ai.alook.android.Sample0.runStep0(Sample0.kt:100)", sanitized[0])
        assertEquals("ai.alook.android.Sample7.runStep7(Sample7.kt:107)", sanitized[7])
        sanitized.forEach { frame ->
            assertTrue(frame.length <= AlookCrashTelemetry.MAX_FRAME_CHARS)
        }
    }

    @Test
    fun atomicSingleSlotWriteRetryAndAgeEvictionAlsoFlushesRustPanicFile() {
        val dir = createTempDir("alook-android-telemetry")
        try {
            val ev1 = AlookCrashTelemetry.TelemetryEvent(
                kind = "native_exception",
                appVersion = "0.1.113",
                boundary = "android_uncaught",
                name = "IllegalStateException",
                code = "uncaught_exception",
                message = "first crash",
            )
            val ev2 = ev1.copy(message = "second crash")

            assertTrue(
                AlookCrashTelemetry.writePendingCrashTo(
                    dir,
                    AlookCrashTelemetry.PENDING_JVM_CRASH_FILENAME,
                    ev1,
                    1_000L,
                ),
            )
            assertTrue(
                AlookCrashTelemetry.writePendingCrashTo(
                    dir,
                    AlookCrashTelemetry.PENDING_JVM_CRASH_FILENAME,
                    ev2,
                    1_100L,
                ),
            )

            val jvmFile = File(dir, AlookCrashTelemetry.PENDING_JVM_CRASH_FILENAME)
            val loaded = AlookCrashTelemetry.loadValidPendingCrash(jvmFile, 1_200L)
            assertNotNull(loaded)
            assertTrue(loaded!!.eventJson.contains("second crash"))
            assertEquals(0, loaded.attempts)

            // Retry increments attempts and deletes at >= 3
            AlookCrashTelemetry.applyPendingUploadOutcome(jvmFile, loaded, 503)
            val attempt1 = AlookCrashTelemetry.loadValidPendingCrash(jvmFile, 1_250L)!!
            assertEquals(1, attempt1.attempts)
            AlookCrashTelemetry.applyPendingUploadOutcome(jvmFile, attempt1, null)
            val attempt2 = AlookCrashTelemetry.loadValidPendingCrash(jvmFile, 1_300L)!!
            assertEquals(2, attempt2.attempts)
            AlookCrashTelemetry.applyPendingUploadOutcome(jvmFile, attempt2, 429)
            assertFalse(jvmFile.exists())

            // Permanent 4xx deletes immediately
            assertTrue(
                AlookCrashTelemetry.writePendingCrashTo(
                    dir,
                    AlookCrashTelemetry.PENDING_JVM_CRASH_FILENAME,
                    ev2,
                    2_000L,
                ),
            )
            val rec403 = AlookCrashTelemetry.loadValidPendingCrash(jvmFile, 2_010L)!!
            AlookCrashTelemetry.applyPendingUploadOutcome(jvmFile, rec403, 403)
            assertFalse(jvmFile.exists())

            // Older than 7 days is dropped
            assertTrue(
                AlookCrashTelemetry.writePendingCrashTo(
                    dir,
                    AlookCrashTelemetry.PENDING_JVM_CRASH_FILENAME,
                    ev2,
                    100L,
                ),
            )
            assertNull(
                AlookCrashTelemetry.loadValidPendingCrash(
                    jvmFile,
                    100L + AlookCrashTelemetry.MAX_PENDING_AGE_SECS + 1L,
                ),
            )
            assertFalse(jvmFile.exists())

            // Flush handles BOTH JVM pending-crash.json AND Rust pending-rust-crash.json in the same filesDir
            assertTrue(
                AlookCrashTelemetry.writePendingCrashTo(
                    dir,
                    AlookCrashTelemetry.PENDING_JVM_CRASH_FILENAME,
                    ev2,
                    5_000L,
                ),
            )
            val rustJson = """{"createdAtEpochSecs":5000,"attempts":0,"event":{"platform":"android","kind":"rust_panic","appVersion":"0.1.113","surface":"/other","boundary":"rust_panic","name":"RustPanic","code":"panic_hook","message":"rust panic","stack":["panic at src/desktop/src-tauri/src/lib.rs:42:5"]}}"""
            val rustFile = File(dir, AlookCrashTelemetry.PENDING_RUST_CRASH_FILENAME)
            rustFile.writeText(rustJson, Charsets.UTF_8)

            val posted = ArrayList<String>()
            AlookCrashTelemetry.flushPendingFiles(dir, nowEpochSecs = 5_010L) { batch ->
                posted.add(batch)
                204
            }
            assertEquals(2, posted.size)
            assertTrue(posted[0].contains("\"kind\":\"native_exception\""))
            assertTrue(posted[1].contains("\"kind\":\"rust_panic\""))
            assertFalse(jvmFile.exists())
            assertFalse(rustFile.exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun enforcesStrictMuteGateForDebugDebuggableNonProdPackageAndOptOut() {
        assertTrue(
            AlookCrashTelemetry.shouldEnableTelemetry(
                isDebugBuild = false,
                isDebuggableFlag = false,
                applicationId = "ai.alook.android",
            ),
        )
        assertFalse(
            AlookCrashTelemetry.shouldEnableTelemetry(
                isDebugBuild = true,
                isDebuggableFlag = false,
                applicationId = "ai.alook.android",
            ),
        )
        assertFalse(
            AlookCrashTelemetry.shouldEnableTelemetry(
                isDebugBuild = false,
                isDebuggableFlag = true,
                applicationId = "ai.alook.android",
            ),
        )
        assertFalse(
            AlookCrashTelemetry.shouldEnableTelemetry(
                isDebugBuild = false,
                isDebuggableFlag = false,
                applicationId = "ai.alook.android.debug",
            ),
        )
        assertFalse(
            AlookCrashTelemetry.shouldEnableTelemetry(
                isDebugBuild = false,
                isDebuggableFlag = false,
                applicationId = "ai.alook.android",
                endpoint = "http://localhost:3000/api/client-errors",
            ),
        )
        assertFalse(
            AlookCrashTelemetry.shouldEnableTelemetry(
                isDebugBuild = false,
                isDebuggableFlag = false,
                applicationId = "ai.alook.android",
                disableFlag = true,
            ),
        )
    }

    @Test
    fun distinguishesDidCrashVsOomAndEnforcesSessionDedup() {
        assertEquals(
            "android_render_process_crashed",
            AlookCrashTelemetry.renderProcessGoneCode(didCrash = true),
        )
        assertEquals(
            "android_render_process_oom",
            AlookCrashTelemetry.renderProcessGoneCode(didCrash = false),
        )
        assertEquals(
            "/c/channel",
            AlookCrashTelemetry.sanitizeSurface("https://alook.ai/c/channels/ch_123?secret=1"),
        )
        assertEquals(
            "AlookNative/0.1.113 (Android 15)",
            AlookCrashTelemetry.nativeUserAgent("0.1.113", "15"),
        )
        assertEquals(
            "AlookNative/0.1.113 (Android 14)",
            AlookCrashTelemetry.nativeUserAgent("0.1.113", "14.1"),
        )

        val dedup = AlookCrashTelemetry.SessionDedup()
        assertTrue(dedup.allow("webview_terminated:android_webview:android_render_process_crashed", 1_000L))
        assertFalse(dedup.allow("webview_terminated:android_webview:android_render_process_crashed", 30_000L))
        assertTrue(dedup.allow("webview_terminated:android_webview:android_render_process_crashed", 61_000L))

        for (i in 0 until 20) {
            dedup.allow("k:$i", 100_000L + i * 1_000L)
        }
        assertEquals(AlookCrashTelemetry.SESSION_MAX_NON_FATAL_EVENTS, dedup.currentCount())
    }

    @Test
    fun boundsSerializedPendingCrashRecordWithinFourKilobytes() {
        val hugeMessage = "x".repeat(3000)
        val longFrames = List(12) { idx -> "ai.alook.android.VeryLongClassName$idx.method(" + "a".repeat(140) + ":$idx)" }
        val event = AlookCrashTelemetry.TelemetryEvent(
            kind = "native_exception",
            appVersion = "0.1.113",
            boundary = "android_uncaught",
            name = "RuntimeException",
            code = "uncaught_exception",
            message = hugeMessage,
            stack = longFrames,
        )
        val bytes = AlookCrashTelemetry.serializeBoundedPendingRecord(event, nowEpochSecs = 10_000L)
        assertNotNull(bytes)
        assertTrue("serialized size ${bytes!!.size} exceeded 4 KiB", bytes.size <= AlookCrashTelemetry.MAX_PENDING_WRITE_BYTES)
    }

    @Test
    fun flushesRustNonFatalAndAnalyticsJsonlQueuesToMatchingEndpoints() {
        val dir = createTempDir("alook-rust-queues")
        try {
            val nonFatal = File(dir, AlookCrashTelemetry.PENDING_RUST_NONFATAL_FILENAME)
            val analytics = File(dir, AlookCrashTelemetry.PENDING_RUST_ANALYTICS_FILENAME)
            nonFatal.writeText("{\"kind\":\"webview_terminated\",\"code\":\"oom\"}\nnot-json\n{\"kind\":\"native_boot_failed\",\"code\":\"boot\"}\n")
            analytics.writeText("{\"kind\":\"lifecycle\",\"name\":\"native.startup\",\"outcome\":\"ok\"}\n")

            val posted = mutableListOf<Pair<String, String>>()
            AlookCrashTelemetry.flushRustQueuesInDir(dir) { endpoint, batchJson ->
                posted.add(endpoint to batchJson)
                204
            }

            assertEquals(2, posted.size)
            assertEquals(AlookCrashTelemetry.TELEMETRY_ENDPOINT, posted[0].first)
            assertTrue(posted[0].second.contains("\"webview_terminated\""))
            assertTrue(posted[0].second.contains("\"native_boot_failed\""))
            assertFalse(posted[0].second.contains("not-json"))
            assertEquals(AlookCrashTelemetry.ANALYTICS_ENDPOINT, posted[1].first)
            assertTrue(posted[1].second.contains("\"native.startup\""))
            assertFalse(nonFatal.exists())
            assertFalse(analytics.exists())
            assertTrue(dir.listFiles().orEmpty().isEmpty())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun chunksNonFatalAndAnalyticsBatchesWithinApiEventAndByteLimits() {
        val nonFatalLines = (1..8).map { idx -> "{\"kind\":\"webview_terminated\",\"code\":\"err_$idx\"}" }
        val nonFatalChunks = AlookCrashTelemetry.chunkJsonObjects(
            nonFatalLines,
            AlookCrashTelemetry.MAX_CLIENT_ERROR_BATCH_EVENTS,
            AlookCrashTelemetry.MAX_PENDING_READ_BYTES.toInt(),
        )
        assertEquals(2, nonFatalChunks.size)
        assertTrue(nonFatalChunks[0].contains("\"err_1\"") && nonFatalChunks[0].contains("\"err_5\""))
        assertFalse(nonFatalChunks[0].contains("\"err_6\""))
        assertTrue(nonFatalChunks[1].contains("\"err_6\"") && nonFatalChunks[1].contains("\"err_8\""))
        for (chunk in nonFatalChunks) {
            assertTrue(chunk.toByteArray(Charsets.UTF_8).size <= AlookCrashTelemetry.MAX_PENDING_READ_BYTES.toInt())
        }

        val bigPad = "a".repeat(2033)
        val rawNear8k = (1..4).map { idx -> "{\"k\":$idx,\"m\":\"$bigPad\"}" }
        val rawByteLen = rawNear8k.joinToString("\n").toByteArray(Charsets.UTF_8).size
        assertTrue("expected raw near 8 KiB, got $rawByteLen", rawByteLen in 8180..8192)
        val splitNear8k = AlookCrashTelemetry.chunkJsonObjects(
            rawNear8k,
            AlookCrashTelemetry.MAX_CLIENT_ERROR_BATCH_EVENTS,
            AlookCrashTelemetry.MAX_PENDING_READ_BYTES.toInt(),
        )
        assertEquals(2, splitNear8k.size)
        for (chunk in splitNear8k) {
            assertTrue(chunk.toByteArray(Charsets.UTF_8).size <= AlookCrashTelemetry.MAX_PENDING_READ_BYTES.toInt())
        }

        val analyticsLines = (1..30).map { idx -> "{\"kind\":\"operation\",\"name\":\"native.op\",\"seq\":$idx}" }
        val analyticsChunks = AlookCrashTelemetry.chunkJsonObjects(
            analyticsLines,
            AlookCrashTelemetry.MAX_ANALYTICS_BATCH_EVENTS,
            AlookCrashTelemetry.MAX_ANALYTICS_READ_BYTES.toInt(),
        )
        assertEquals(2, analyticsChunks.size)
        assertTrue(analyticsChunks[0].contains("\"seq\":25"))
        assertFalse(analyticsChunks[0].contains("\"seq\":26"))
        assertTrue(analyticsChunks[1].contains("\"seq\":26") && analyticsChunks[1].contains("\"seq\":30"))
        for (chunk in analyticsChunks) {
            assertTrue(chunk.toByteArray(Charsets.UTF_8).size <= AlookCrashTelemetry.MAX_ANALYTICS_READ_BYTES.toInt())
        }
    }

    @Test
    fun preservesOfflineNonFatalDrainingQueueWhileDeletingOnSuccessAndAnalytics() {
        val dir = createTempDir("alook-rust-offline")
        try {
            val nonFatal = File(dir, AlookCrashTelemetry.PENDING_RUST_NONFATAL_FILENAME)
            val analytics = File(dir, AlookCrashTelemetry.PENDING_RUST_ANALYTICS_FILENAME)
            nonFatal.writeText((1..7).joinToString("\n") { idx -> "{\"kind\":\"webview_terminated\",\"code\":\"c_$idx\"}" })
            analytics.writeText("{\"kind\":\"lifecycle\",\"name\":\"native.startup\",\"outcome\":\"ok\"}\n")

            var nonFatalCalls = 0
            AlookCrashTelemetry.flushRustQueuesInDir(dir) { endpoint, _ ->
                if (endpoint == AlookCrashTelemetry.TELEMETRY_ENDPOINT) {
                    nonFatalCalls += 1
                    if (nonFatalCalls == 1) 204 else null
                } else {
                    null
                }
            }
            assertEquals(2, nonFatalCalls)
            assertFalse(nonFatal.exists())
            assertFalse(analytics.exists())
            val remainingDraining = dir.listFiles().orEmpty()
                .filter { it.name.startsWith("${AlookCrashTelemetry.PENDING_RUST_NONFATAL_FILENAME}.draining.") }
            assertEquals(1, remainingDraining.size)
            val remainingText = remainingDraining[0].readText(Charsets.UTF_8)
            assertFalse("already-sent chunk should not remain", remainingText.contains("\"c_1\""))
            assertTrue("unsent chunk must be preserved", remainingText.contains("\"c_6\"") && remainingText.contains("\"c_7\""))

            val retried = mutableListOf<String>()
            AlookCrashTelemetry.flushRustQueuesInDir(dir) { endpoint, batchJson ->
                if (endpoint == AlookCrashTelemetry.TELEMETRY_ENDPOINT) retried.add(batchJson)
                204
            }
            assertEquals(1, retried.size)
            assertTrue(retried[0].contains("\"c_6\"") && retried[0].contains("\"c_7\""))
            assertTrue(dir.listFiles().orEmpty().isEmpty())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun atomicRenameDrainPreservesConcurrentLiveWritesAndDrainsPreExistingFiles() {
        val dir = createTempDir("alook-rust-drain-rename")
        try {
            val preExisting = File(dir, "${AlookCrashTelemetry.PENDING_RUST_NONFATAL_FILENAME}.draining.1")
            preExisting.writeText("{\"kind\":\"native_boot_failed\",\"code\":\"old\"}\n")
            val live = File(dir, AlookCrashTelemetry.PENDING_RUST_NONFATAL_FILENAME)
            live.writeText("{\"kind\":\"webview_terminated\",\"code\":\"live\"}\n")

            val posted = mutableListOf<String>()
            AlookCrashTelemetry.flushRustQueuesInDir(dir) { endpoint, batchJson ->
                if (endpoint == AlookCrashTelemetry.TELEMETRY_ENDPOINT) {
                    posted.add(batchJson)
                    if (posted.size == 1) {
                        live.writeText("{\"kind\":\"webview_terminated\",\"code\":\"concurrent_new\"}\n")
                    }
                }
                204
            }
            assertEquals(2, posted.size)
            assertTrue(posted.any { it.contains("\"old\"") })
            assertTrue(posted.any { it.contains("\"live\"") })
            assertTrue("new live write during flush must remain intact", live.exists())
            assertTrue(live.readText(Charsets.UTF_8).contains("\"concurrent_new\""))
        } finally {
            dir.deleteRecursively()
        }
    }
}
