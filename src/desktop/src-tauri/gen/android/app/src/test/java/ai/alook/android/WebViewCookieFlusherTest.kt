package ai.alook.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WebViewCookieFlusherTest {
    @Test
    fun skipsFlushWhenNoWebViewIsAttached() {
        var invocations = 0
        val flushed = WebViewCookieFlusher.flush(hasWebView = false) {
            invocations += 1
        }
        assertFalse(flushed)
        assertEquals(0, invocations)
    }

    @Test
    fun flushesOnceWhenWebViewIsAttached() {
        var invocations = 0
        val flushed = WebViewCookieFlusher.flush(hasWebView = true) {
            invocations += 1
        }
        assertTrue(flushed)
        assertEquals(1, invocations)
    }

    @Test
    fun catchesWebViewProviderExceptionsAndLinkageErrorsWithoutThrowing() {
        val failures: List<Throwable> = listOf(
            RuntimeException("missing webview package"),
            IllegalStateException("webview provider updating"),
            UnsatisfiedLinkError("libwebviewchromium.so"),
            NoClassDefFoundError("android/webkit/CookieManager"),
        )
        for (failure in failures) {
            var attempted = false
            val flushed = WebViewCookieFlusher.flush(hasWebView = true) {
                attempted = true
                throw failure
            }
            assertTrue("expected flush lambda to execute for ${failure::class.simpleName}", attempted)
            assertFalse("expected false for ${failure::class.simpleName}", flushed)
        }
    }

    @Test
    fun recoversOnSubsequentFlushAfterTransientFailure() {
        var attempts = 0
        val first = WebViewCookieFlusher.flush(hasWebView = true) {
            attempts += 1
            throw RuntimeException("transient provider failure")
        }
        val second = WebViewCookieFlusher.flush(hasWebView = true) {
            attempts += 1
        }
        assertFalse(first)
        assertTrue(second)
        assertEquals(2, attempts)
    }

    @Test
    fun supportsRepeatedIdempotentFlushesAcrossPauseAndStop() {
        var invocations = 0
        val onPauseResult = WebViewCookieFlusher.flush(hasWebView = true) { invocations += 1 }
        val onStopResult = WebViewCookieFlusher.flush(hasWebView = true) { invocations += 1 }
        assertTrue(onPauseResult)
        assertTrue(onStopResult)
        assertEquals(2, invocations)
    }
}
