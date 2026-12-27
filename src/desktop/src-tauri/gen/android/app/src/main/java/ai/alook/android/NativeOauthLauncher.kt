package ai.alook.android

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsIntent

object NativeOauthLauncher {
    private const val MAX_URL_LENGTH = 2048
    private val CONTROL_CHARS = Regex("[\\u0000-\\u001f\\u007f]")

    fun isAllowedStartUrl(rawUrl: String, isDebug: Boolean): Boolean {
        if (rawUrl.isBlank() || rawUrl.length > MAX_URL_LENGTH) return false
        if (CONTROL_CHARS.containsMatchIn(rawUrl)) return false
        if (rawUrl.startsWith("https://")) {
            val remainder = rawUrl.removePrefix("https://")
            return remainder.isNotEmpty() && !remainder.startsWith("/")
        }
        if (isDebug && rawUrl.startsWith("http://localhost:3000/")) {
            return true
        }
        return false
    }

    fun openWith(
        rawUrl: String,
        isDebug: Boolean,
        resolveCustomTabsPackage: () -> String?,
        launchCustomTab: (packageName: String, url: String) -> Boolean,
        launchActionView: (url: String) -> Boolean,
    ): Boolean {
        if (!isAllowedStartUrl(rawUrl, isDebug)) return false
        val provider = try {
            resolveCustomTabsPackage()?.takeIf { it.isNotBlank() }
        } catch (_: Throwable) {
            null
        }
        if (provider != null) {
            val launched = try {
                launchCustomTab(provider, rawUrl)
            } catch (_: Throwable) {
                false
            }
            if (launched) return true
        }
        return try {
            launchActionView(rawUrl)
        } catch (_: Throwable) {
            false
        }
    }

    fun open(activity: Activity, rawUrl: String, isDebug: Boolean): Boolean =
        openWith(
            rawUrl = rawUrl,
            isDebug = isDebug,
            resolveCustomTabsPackage = { CustomTabsClient.getPackageName(activity, null) },
            launchCustomTab = { packageName, url ->
                try {
                    val customTabsIntent = CustomTabsIntent.Builder()
                        .setShowTitle(true)
                        .build()
                    customTabsIntent.intent.setPackage(packageName)
                    customTabsIntent.launchUrl(activity, Uri.parse(url))
                    true
                } catch (_: ActivityNotFoundException) {
                    false
                } catch (_: SecurityException) {
                    false
                }
            },
            launchActionView = { url ->
                try {
                    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
                        .addCategory(Intent.CATEGORY_BROWSABLE)
                    activity.startActivity(intent)
                    true
                } catch (_: ActivityNotFoundException) {
                    false
                } catch (_: SecurityException) {
                    false
                }
            },
        )
}
