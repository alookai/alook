package ai.alook.android

import android.webkit.CookieManager

internal object WebViewCookieFlusher {
    fun flush(
        hasWebView: Boolean,
        performFlush: () -> Unit = { CookieManager.getInstance().flush() },
    ): Boolean {
        if (!hasWebView) return false
        return try {
            performFlush()
            true
        } catch (_: Throwable) {
            false
        }
    }
}
