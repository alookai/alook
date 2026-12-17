package ai.alook.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.AbstractExecutorService
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit

class AndroidNativeBridgeTest {
    @Test
    fun trustedOriginsExcludeWildcardsAndUntrustedHosts() {
        val prod = AndroidNativeBridge.allowedOriginRules(isDebug = false)
        assertEquals(setOf("https://alook.ai", "http://alook-recovery.localhost"), prod)
        assertFalse(prod.contains("*"))
        assertFalse(AndroidNativeBridge.isAllowedOrigin("http://localhost:3000", isDebug = false))
        assertTrue(AndroidNativeBridge.isAllowedOrigin("https://alook.ai", isDebug = false))
        assertTrue(AndroidNativeBridge.isAllowedOrigin("http://alook-recovery.localhost", isDebug = false))

        val debug = AndroidNativeBridge.allowedOriginRules(isDebug = true)
        assertTrue(debug.contains("http://localhost:3000"))
        assertTrue(AndroidNativeBridge.isAllowedOrigin("http://localhost:3000", isDebug = true))

        for (untrusted in listOf(
            null,
            "",
            "null",
            "about:blank",
            "http://alook.ai",
            "https://alook.ai.evil.example",
            "https://alook.ai:8443",
            "http://localhost:3001",
            "http://127.0.0.1:3000",
            "alook-recovery://localhost",
        )) {
            assertFalse("accepted $untrusted in prod", AndroidNativeBridge.isAllowedOrigin(untrusted, isDebug = false))
            assertFalse("accepted $untrusted in debug", AndroidNativeBridge.isAllowedOrigin(untrusted, isDebug = true))
        }
    }

    @Test
    fun messageParserAcceptsOnlyKnownTypesAndValidColors() {
        assertEquals(
            AndroidNativeBridge.BridgeMessage.Bootstrap,
            AndroidNativeBridge.parseMessage("""{"type":"bootstrap"}"""),
        )
        assertEquals(
            AndroidNativeBridge.BridgeMessage.Theme(dark = true, backgroundHex = "#1a2b3c"),
            AndroidNativeBridge.parseMessage("""{"type":"theme","dark":true,"background":"#1a2b3c"}"""),
        )
        assertEquals(
            AndroidNativeBridge.BridgeMessage.Theme(dark = false, backgroundHex = null),
            AndroidNativeBridge.parseMessage("""{"type":"theme","dark":false,"background":null}"""),
        )
        assertEquals(
            AndroidNativeBridge.BridgeMessage.Theme(dark = true, backgroundHex = null),
            AndroidNativeBridge.parseMessage("""{"type":"theme","dark":true,"background":"red"}"""),
        )
        assertNull(AndroidNativeBridge.parseMessage(null))
        assertNull(AndroidNativeBridge.parseMessage(""))
        assertNull(AndroidNativeBridge.parseMessage("""{"type":"theme"}"""))
        assertNull(AndroidNativeBridge.parseMessage("""{"type":"unknown","dark":true}"""))
    }

    @Test
    fun documentStartScriptGuardsTopFrameAndAvoidsLegacyGlobalBridge() {
        val script = AndroidNativeBridge.BRIDGE_AND_THEME_SCRIPT
        assertTrue(script.contains("if (window.top !== window) return;"))
        assertTrue(script.contains("window.alookNativeBridge"))
        assertTrue(script.contains("__alookNativeBridge"))
        assertTrue(script.contains("alook:keyboard-change"))
        assertTrue(script.contains("keyboard: null"))
        assertFalse(script.contains("window.AlookNative"))
    }

    @Test
    fun snapshotPayloadCombinesGeometryKeyboardAndGestureRegion() {
        val legacyPayload = AndroidNativeBridge.buildSnapshotPayload(
            geometryJson = """{"top":10,"right":0,"bottom":20,"left":0,"viewportWidth":390,"viewportHeight":844,"caption":false}""",
            systemGestureRegionJson = """{"left":24,"right":24,"width":390}""",
        )
        assertTrue(legacyPayload.contains(""""keyboard":{"resizesViewport":true}"""))
        assertTrue(legacyPayload.contains(""""viewportWidth":390"""))
        assertTrue(legacyPayload.contains(""""systemGestureRegion":{"left":24,"right":24,"width":390}"""))

        val overlayKeyboardJson = AndroidNativeBridge.KeyboardOverlayPacket(
            targetInset = 820,
            viewportWidth = 1080,
            durationMs = 250L,
            phase = "animating",
            sequence = 7L,
        ).toJson()
        val overlayPayload = AndroidNativeBridge.buildSnapshotPayload(
            geometryJson = """{"top":10,"right":0,"bottom":20,"left":0,"viewportWidth":1080,"viewportHeight":2400,"caption":false}""",
            systemGestureRegionJson = "null",
            keyboardJson = overlayKeyboardJson,
        )
        assertTrue(overlayPayload.contains(""""mode":"overlay-gpu""""))
        assertTrue(overlayPayload.contains(""""targetInset":820"""))
        assertTrue(overlayPayload.contains(""""viewportWidth":1080"""))
        assertTrue(overlayPayload.contains(""""durationMs":250"""))
        assertTrue(overlayPayload.contains(""""easing":"cubic-bezier(0.2, 0, 0, 1)""""))
        assertTrue(overlayPayload.contains(""""phase":"animating""""))
        assertTrue(overlayPayload.contains(""""sequence":7"""))
    }

    @Test
    fun keyboardOverlayPacketClampsBoundsAndResolvesImeTargets() {
        val clamped = AndroidNativeBridge.KeyboardOverlayPacket(
            targetInset = -50,
            viewportWidth = -10,
            durationMs = 5000L,
            easing = "",
            phase = "unexpected",
            sequence = -3L,
        ).toJson()
        assertEquals(
            """{"mode":"overlay-gpu","targetInset":0,"viewportWidth":0,"durationMs":1000,"easing":"cubic-bezier(0.2, 0, 0, 1)","phase":"settled","sequence":0}""",
            clamped,
        )
        assertEquals(
            """{"mode":"overlay-gpu","targetInset":0,"viewportWidth":1080,"durationMs":0,"easing":"cubic-bezier(0.2, 0, 0, 1)","phase":"settled","sequence":2}""",
            AndroidNativeBridge.settledOverlayKeyboardJson(0, 1080, 2L),
        )
        assertEquals(840, AndroidNativeBridge.resolveImeAnimationTargetInset(840, 0, 840))
        assertEquals(840, AndroidNativeBridge.resolveImeAnimationTargetInset(0, 0, 840))
        assertEquals(0, AndroidNativeBridge.resolveImeAnimationTargetInset(0, 840, 840))
        assertEquals(0, AndroidNativeBridge.resolveImeAnimationTargetInset(840, 840, 840))
    }

    @Test
    fun imeAnimationTrackerDefersSettledUntilOverlappingAnimationsDrain() {
        val tracker = AndroidNativeBridge.ImeAnimationTracker<String>()
        assertFalse(tracker.isActive)

        tracker.onPrepare("open", currentAppliedImeBottom = 0)
        assertTrue(tracker.isActive)
        assertEquals(840, tracker.onStart("open", currentAppliedImeBottom = 840, upperBoundBottom = 840))

        // Interrupt mid-open with dismiss; open's onEnd must not settle while dismiss is active.
        tracker.onPrepare("dismiss", currentAppliedImeBottom = 840)
        assertEquals(0, tracker.onStart("dismiss", currentAppliedImeBottom = 0, upperBoundBottom = 840))
        assertFalse(tracker.onEnd("open"))
        assertTrue(tracker.isActive)
        assertTrue(tracker.onEnd("dismiss"))
        assertFalse(tracker.isActive)

        // Alternate callback order: dismiss prepares before cancelled open ends.
        tracker.onPrepare("open2", currentAppliedImeBottom = 0)
        tracker.onPrepare("dismiss2", currentAppliedImeBottom = 840)
        assertFalse(tracker.onEnd("open2"))
        assertTrue(tracker.isActive)
        assertEquals(0, tracker.onStart("dismiss2", currentAppliedImeBottom = 0, upperBoundBottom = 840))
        assertTrue(tracker.onEnd("dismiss2"))
        assertFalse(tracker.isActive)

        // Unknown / duplicate onEnd and clear() behave safely.
        assertFalse(tracker.onEnd("dismiss2"))
        tracker.onPrepare("dangling", currentAppliedImeBottom = 0)
        tracker.clear()
        assertFalse(tracker.isActive)
        assertFalse(tracker.onEnd("dangling"))
    }

    @Test
    fun mainFrameIpcGateBlocksSubframesOpaqueOriginsEmbeddedPagesAndDeniedPaths() {
        assertTrue(
            AndroidNativeBridge.shouldDispatchMainFrameIpc(
                isMainFrame = true,
                sourceOrigin = "https://alook.ai",
                currentUrl = "https://alook.ai/c/channels/ch_1",
                isDebug = false,
            ),
        )
        // Valid main-frame routes containing unescaped query/fragment chars must still pass.
        assertTrue(
            AndroidNativeBridge.shouldDispatchMainFrameIpc(
                isMainFrame = true,
                sourceOrigin = "https://alook.ai",
                currentUrl = "https://alook.ai/c/me?q=a b|c#frag with space",
                isDebug = false,
            ),
        )
        // Subframes MUST be rejected even on the trusted origin.
        assertFalse(
            AndroidNativeBridge.shouldDispatchMainFrameIpc(
                isMainFrame = false,
                sourceOrigin = "https://alook.ai",
                currentUrl = "https://alook.ai/c/channels/ch_1",
                isDebug = false,
            ),
        )
        // Sandboxed opaque null origins and embedded Alook Pages MUST be rejected.
        for (badOrigin in listOf("null", "https://art-abc123.alook.page", "https://alook.page", "https://evil.example")) {
            assertFalse(
                "accepted origin $badOrigin",
                AndroidNativeBridge.shouldDispatchMainFrameIpc(
                    isMainFrame = true,
                    sourceOrigin = badOrigin,
                    currentUrl = "https://alook.ai/c/channels/ch_1",
                    isDebug = false,
                ),
            )
        }
        // Denied content paths and percent-encoded bypasses MUST be rejected even in the main frame.
        for (badUrl in listOf(
            "https://alook.ai/c/preview/channels/c1/attachments/a1?preview=html",
            "https://alook.ai/c/preview/123?x=a b|c#frag",
            "https://alook.ai/c/%70review/channels/c1/attachments/a1",
            "https://alook.ai/c/./preview/channels/c1",
            "https://alook.ai/c/foo/../preview/channels/c1",
            "https://alook.ai/p/share-token",
            "https://alook.ai/api/community/channels/c1/attachments/a1?preview=html",
            "https://user:pass@alook.ai/c/channels/ch_1",
        )) {
            assertFalse(
                "accepted url $badUrl",
                AndroidNativeBridge.shouldDispatchMainFrameIpc(
                    isMainFrame = true,
                    sourceOrigin = "https://alook.ai",
                    currentUrl = badUrl,
                    isDebug = false,
                ),
            )
        }
    }

    @Test
    fun ipcDispatcherRunsOffCallerThreadOnDaemonThreadInFifoOrder() {
        val callerThread = Thread.currentThread()
        val firstStarted = CountDownLatch(1)
        val releaseFirst = CountDownLatch(1)
        val allDone = CountDownLatch(3)
        val received = CopyOnWriteArrayList<Triple<String, String, String>>()
        val workerThreads = CopyOnWriteArrayList<Thread>()
        val dispatcher = AndroidNativeBridge.IpcDispatcher { webViewId, currentUrl, payload ->
            workerThreads.add(Thread.currentThread())
            received.add(Triple(webViewId, currentUrl, payload))
            if (payload == "first") {
                firstStarted.countDown()
                assertTrue(releaseFirst.await(5, TimeUnit.SECONDS))
            }
            allDone.countDown()
        }
        try {
            val generation = dispatcher.invalidate()
            assertTrue(dispatcher.enqueue(generation, "main-1", "https://alook.ai/c/me", "first"))
            assertTrue(firstStarted.await(5, TimeUnit.SECONDS))
            assertTrue(dispatcher.enqueue(generation, "main-1", "https://alook.ai/c/me/friends", "second"))
            assertTrue(dispatcher.enqueue(generation, "main-2", "http://alook-recovery.localhost/bootstrap", "third"))
            releaseFirst.countDown()
            assertTrue(allDone.await(5, TimeUnit.SECONDS))

            assertEquals(
                listOf(
                    Triple("main-1", "https://alook.ai/c/me", "first"),
                    Triple("main-1", "https://alook.ai/c/me/friends", "second"),
                    Triple("main-2", "http://alook-recovery.localhost/bootstrap", "third"),
                ),
                received,
            )
            assertEquals(3, workerThreads.size)
            val worker = workerThreads[0]
            assertNotEquals(callerThread, worker)
            assertEquals(AndroidNativeBridge.IPC_DISPATCH_THREAD_NAME, worker.name)
            assertTrue(worker.isDaemon)
            assertTrue(workerThreads.all { it === worker })
        } finally {
            releaseFirst.countDown()
            dispatcher.shutdown()
        }
    }

    @Test
    fun ipcDispatcherDropsQueuedAndLateMessagesOnShutdownWhileInFlightBlocked() {
        val firstStarted = CountDownLatch(1)
        val releaseFirst = CountDownLatch(1)
        val firstFinished = CountDownLatch(1)
        val received = CopyOnWriteArrayList<String>()
        val dispatcher = AndroidNativeBridge.IpcDispatcher { _, _, payload ->
            received.add(payload)
            if (payload == "in-flight") {
                firstStarted.countDown()
                var released = false
                var interrupted = false
                try {
                    while (!released) {
                        try {
                            released = releaseFirst.await(5, TimeUnit.SECONDS)
                            assertTrue("timed out waiting for releaseFirst", released)
                        } catch (_: InterruptedException) {
                            // Simulate a native JNI call that ignores Java thread interruption.
                            interrupted = true
                        }
                    }
                } finally {
                    if (interrupted) Thread.currentThread().interrupt()
                    firstFinished.countDown()
                }
            }
        }
        try {
            val generation = dispatcher.invalidate()
            assertTrue(dispatcher.enqueue(generation, "main", "https://alook.ai/c/me", "in-flight"))
            assertTrue(firstStarted.await(5, TimeUnit.SECONDS))
            assertTrue(dispatcher.enqueue(generation, "main", "https://alook.ai/c/me", "queued-second"))

            // Must return without waiting for the blocked in-flight call and stay idempotent.
            dispatcher.shutdown()
            dispatcher.shutdown()
            assertEquals(1L, firstFinished.count)
            assertFalse(dispatcher.enqueue(generation, "main", "https://alook.ai/c/me", "late-after-shutdown"))

            releaseFirst.countDown()
            assertTrue(firstFinished.await(5, TimeUnit.SECONDS))
            assertEquals(listOf("in-flight"), received)
        } finally {
            releaseFirst.countDown()
            dispatcher.shutdown()
        }
    }

    @Test
    fun ipcDispatcherRechecksStateWhenCapturedRunnableRunsAfterShutdownOrInvalidate() {
        val shutdownExecutor = CapturingExecutorService()
        val shutdownDispatches = mutableListOf<String>()
        val shutdownDispatcher = AndroidNativeBridge.IpcDispatcher(shutdownExecutor) { _, _, payload ->
            shutdownDispatches.add(payload)
        }
        val gen1 = shutdownDispatcher.invalidate()
        assertTrue(shutdownDispatcher.enqueue(gen1, "main", "https://alook.ai/c/me", "captured-shutdown"))
        assertEquals(1, shutdownExecutor.captured.size)
        shutdownDispatcher.shutdown()
        shutdownDispatcher.shutdown()
        assertEquals(1, shutdownExecutor.shutdownNowCalls)
        shutdownExecutor.captured.single().run()
        assertTrue(shutdownDispatches.isEmpty())

        val invalidateExecutor = CapturingExecutorService()
        val invalidateDispatches = mutableListOf<String>()
        val invalidateDispatcher = AndroidNativeBridge.IpcDispatcher(invalidateExecutor) { _, _, payload ->
            invalidateDispatches.add(payload)
        }
        val oldGen = invalidateDispatcher.invalidate()
        assertTrue(invalidateDispatcher.enqueue(oldGen, "main", "https://alook.ai/c/me", "captured-stale"))
        val newGen = invalidateDispatcher.invalidate()
        assertNotEquals(oldGen, newGen)
        assertFalse(invalidateDispatcher.enqueue(oldGen, "main", "https://alook.ai/c/me", "rejected-stale"))
        invalidateExecutor.captured.single().run()
        assertTrue(invalidateDispatches.isEmpty())
        assertTrue(invalidateDispatcher.enqueue(newGen, "main", "https://alook.ai/c/me", "fresh"))
        invalidateExecutor.captured.last().run()
        assertEquals(listOf("fresh"), invalidateDispatches)
    }

    @Test
    fun ipcDispatcherCatchesRejectedExecutionException() {
        val rejectingExecutor = CapturingExecutorService(rejectAll = true)
        val dispatches = mutableListOf<String>()
        val dispatcher = AndroidNativeBridge.IpcDispatcher(rejectingExecutor) { _, _, payload ->
            dispatches.add(payload)
        }
        val generation = dispatcher.invalidate()
        assertFalse(dispatcher.enqueue(generation, "main", "https://alook.ai/c/me", "rejected"))
        assertTrue(dispatches.isEmpty())
    }

    private class CapturingExecutorService(
        private val rejectAll: Boolean = false,
    ) : AbstractExecutorService() {
        val captured = mutableListOf<Runnable>()
        var shutdownNowCalls = 0
        @Volatile
        private var terminated = false

        override fun execute(command: Runnable) {
            if (rejectAll || terminated) throw RejectedExecutionException("rejected")
            captured.add(command)
        }

        override fun shutdown() {
            terminated = true
        }

        override fun shutdownNow(): MutableList<Runnable> {
            terminated = true
            shutdownNowCalls += 1
            return mutableListOf()
        }

        override fun isShutdown(): Boolean = terminated

        override fun isTerminated(): Boolean = terminated

        override fun awaitTermination(timeout: Long, unit: TimeUnit): Boolean =
            throw AssertionError("shutdown must not awaitTermination on the caller thread")
    }
}
