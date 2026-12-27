package ai.alook.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeOauthLauncherTest {
    @Test
    fun launchesCustomTabWhenProviderIsAvailable() {
        val calls = mutableListOf<String>()
        val opened = NativeOauthLauncher.openWith(
            rawUrl = "https://alook.ai/auth/native/start?attempt=abc123",
            isDebug = false,
            resolveCustomTabsPackage = { "com.android.chrome" },
            launchCustomTab = { pkg, url ->
                calls.add("custom:$pkg:$url")
                true
            },
            launchActionView = { url ->
                calls.add("view:$url")
                true
            },
        )
        assertTrue(opened)
        assertEquals(
            listOf("custom:com.android.chrome:https://alook.ai/auth/native/start?attempt=abc123"),
            calls,
        )
    }

    @Test
    fun fallsBackToActionViewWhenCustomTabsProviderIsMissing() {
        val calls = mutableListOf<String>()
        val opened = NativeOauthLauncher.openWith(
            rawUrl = "https://alook.ai/auth/native/start?attempt=abc123",
            isDebug = false,
            resolveCustomTabsPackage = { null },
            launchCustomTab = { _, _ ->
                calls.add("custom")
                true
            },
            launchActionView = { url ->
                calls.add("view:$url")
                true
            },
        )
        assertTrue(opened)
        assertEquals(
            listOf("view:https://alook.ai/auth/native/start?attempt=abc123"),
            calls,
        )
    }

    @Test
    fun fallsBackToActionViewWhenCustomTabLaunchThrows() {
        val calls = mutableListOf<String>()
        val opened = NativeOauthLauncher.openWith(
            rawUrl = "https://alook.ai/auth/native/start?attempt=abc123",
            isDebug = false,
            resolveCustomTabsPackage = { "com.android.chrome" },
            launchCustomTab = { _, _ ->
                calls.add("custom-threw")
                throw SecurityException("blocked")
            },
            launchActionView = { url ->
                calls.add("view:$url")
                true
            },
        )
        assertTrue(opened)
        assertEquals(
            listOf("custom-threw", "view:https://alook.ai/auth/native/start?attempt=abc123"),
            calls,
        )
    }

    @Test
    fun returnsFalseWhenBothCustomTabsAndActionViewFail() {
        val opened = NativeOauthLauncher.openWith(
            rawUrl = "https://alook.ai/auth/native/start?attempt=abc123",
            isDebug = false,
            resolveCustomTabsPackage = { "com.android.chrome" },
            launchCustomTab = { _, _ -> false },
            launchActionView = { false },
        )
        assertFalse(opened)
    }

    @Test
    fun rejectsDisallowedSchemesAndDebugOnlyLocalhost() {
        val calls = mutableListOf<String>()
        val disallowed = listOf(
            "",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "intent://auth/native/return",
            "http://alook.ai/auth/native/start",
            "http://localhost:3000/auth/native/start?attempt=dev",
            "https://alook.ai/auth\nnewline",
        )
        for (url in disallowed) {
            assertFalse(
                "expected release to reject $url",
                NativeOauthLauncher.openWith(
                    rawUrl = url,
                    isDebug = false,
                    resolveCustomTabsPackage = { "com.android.chrome" },
                    launchCustomTab = { _, _ -> calls.add("custom"); true },
                    launchActionView = { calls.add("view"); true },
                ),
            )
        }
        assertTrue(calls.isEmpty())

        // Debug builds allow localhost:3000 dev auth start URL
        assertTrue(
            NativeOauthLauncher.isAllowedStartUrl(
                "http://localhost:3000/auth/native/start?attempt=dev",
                isDebug = true,
            ),
        )
    }
}
