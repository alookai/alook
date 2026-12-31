package ai.alook.plugin.mobilepush

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.res.Configuration
import android.view.View
import android.widget.RemoteViews
import androidx.core.content.ContextCompat
import java.util.UUID

private const val WIDGET_REQUEST_CODE_BASE = 0x414C5700

class AlookSmallWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray,
    ) {
        if (appWidgetIds.isEmpty()) return
        AlookHomeWidgetUpdater.updateSmall(context, appWidgetManager, appWidgetIds)
    }
}

class AlookMediumWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray,
    ) {
        if (appWidgetIds.isEmpty()) return
        AlookHomeWidgetUpdater.updateMedium(context, appWidgetManager, appWidgetIds)
    }
}

internal object AlookHomeWidgetUpdater {
    fun updateAll(context: Context) {
        val appContext = context.applicationContext
        val manager = runCatching { AppWidgetManager.getInstance(appContext) }.getOrNull() ?: return
        val smallIds = runCatching {
            manager.getAppWidgetIds(ComponentName(appContext, AlookSmallWidgetProvider::class.java))
        }.getOrNull() ?: IntArray(0)
        val mediumIds = runCatching {
            manager.getAppWidgetIds(ComponentName(appContext, AlookMediumWidgetProvider::class.java))
        }.getOrNull() ?: IntArray(0)
        if (smallIds.isEmpty() && mediumIds.isEmpty()) return
        if (smallIds.isNotEmpty()) updateSmall(appContext, manager, smallIds)
        if (mediumIds.isNotEmpty()) updateMedium(appContext, manager, mediumIds)
    }

    fun updateSmall(context: Context, manager: AppWidgetManager, ids: IntArray) {
        if (ids.isEmpty()) return
        val stored = runCatching { MobileWidgetSnapshotStore(context).read() }.getOrNull()
        val mode = resolveMobileWidgetDisplayMode(stored)
        val isDark = isNightMode(context)
        val density = context.resources.displayMetrics.density
        val secret = runCatching { MobilePushStore(context).intentSecret() }.getOrNull()
        val views = buildSmallViews(context, stored?.viewerUserId, mode, isDark, density, secret)
        ids.forEach { id -> runCatching { manager.updateAppWidget(id, views) } }
    }

    fun updateMedium(context: Context, manager: AppWidgetManager, ids: IntArray) {
        if (ids.isEmpty()) return
        val stored = runCatching { MobileWidgetSnapshotStore(context).read() }.getOrNull()
        val mode = resolveMobileWidgetDisplayMode(stored)
        val isDark = isNightMode(context)
        val density = context.resources.displayMetrics.density
        val secret = runCatching { MobilePushStore(context).intentSecret() }.getOrNull()
        val views = buildMediumViews(context, stored?.viewerUserId, mode, isDark, density, secret)
        ids.forEach { id -> runCatching { manager.updateAppWidget(id, views) } }
    }

    private fun buildSmallViews(
        context: Context,
        viewerUserId: String?,
        mode: MobileWidgetDisplayMode,
        isDark: Boolean,
        density: Float,
        secret: String?,
    ): RemoteViews {
        val views = RemoteViews(context.packageName, R.layout.alook_widget_small)
        val primaryLink = resolveMobileWidgetPrimaryDeepLink(mode)
        buildDeepLinkPendingIntent(context, viewerUserId, primaryLink, secret, WIDGET_REQUEST_CODE_BASE + 1)
            ?.let { views.setOnClickPendingIntent(R.id.widget_small_root, it) }

        when (mode) {
            is MobileWidgetDisplayMode.Active -> {
                val state = mode.state
                val attention = state.needsYouCount > 0
                views.setInt(
                    R.id.widget_small_root,
                    "setBackgroundResource",
                    if (attention) R.drawable.bg_alook_widget_card_amber else R.drawable.bg_alook_widget_card,
                )
                views.setViewVisibility(R.id.widget_small_pill, View.VISIBLE)
                views.setViewVisibility(R.id.widget_small_chevron, View.GONE)
                bindPill(context, views, R.id.widget_small_pill, formatWidgetTasksPill(state, true), attention)

                views.setViewVisibility(R.id.widget_small_hero_row, View.VISIBLE)
                views.setViewVisibility(R.id.widget_small_strip, View.VISIBLE)
                views.setViewVisibility(R.id.widget_small_signed_out, View.GONE)

                val led = LiveStatusWidgetRenderer.renderLedNumeralBitmap(
                    state.liveCount, attention, isIdle = false, isDark = isDark, density = density, dotDp = 3.2f,
                )
                views.setImageViewBitmap(R.id.widget_small_led, led)
                views.setTextViewText(R.id.widget_small_live_label, if (state.liveCount > 0) "Live" else "0 live")

                val layout = resolveWidgetAvatarSlots(state.liveCount, state.liveBots)
                val avatarCache = MobileLiveAvatarCache(context)
                val avatars = LiveStatusWidgetRenderer.renderAvatarStackBitmap(layout, isDark, density, 19f) {
                    avatarCache.loadBitmap(viewerUserId, it.avatarUrl)
                }
                if (avatars != null) {
                    views.setImageViewBitmap(R.id.widget_small_avatars, avatars)
                    views.setViewVisibility(R.id.widget_small_avatars, View.VISIBLE)
                    views.setViewVisibility(R.id.widget_small_idle_sub, View.GONE)
                } else {
                    views.setViewVisibility(R.id.widget_small_avatars, View.GONE)
                    views.setViewVisibility(R.id.widget_small_idle_sub, View.GONE)
                }

                val firstRow = state.items.firstOrNull()
                val stripAmber = attention || firstRow?.kind == "needs_you" || firstRow?.accent == "amber"
                val stripTitle = firstRow?.let { formatLiveStatusRowLine(it) }
                    ?: if (state.liveCount > 0) "${state.liveCount} live" else "Open Tasks"
                views.setInt(
                    R.id.widget_small_strip,
                    "setBackgroundResource",
                    if (stripAmber) R.drawable.bg_alook_widget_row_amber else R.drawable.bg_alook_widget_row_emerald,
                )
                views.setImageViewResource(
                    R.id.widget_small_strip_dot,
                    if (stripAmber) R.drawable.dot_alook_widget_amber else R.drawable.dot_alook_widget_emerald,
                )
                views.setViewVisibility(R.id.widget_small_strip_dot, View.VISIBLE)
                views.setTextViewText(R.id.widget_small_strip_text, stripTitle)
            }

            MobileWidgetDisplayMode.Empty -> {
                views.setInt(R.id.widget_small_root, "setBackgroundResource", R.drawable.bg_alook_widget_card)
                views.setViewVisibility(R.id.widget_small_pill, View.VISIBLE)
                views.setViewVisibility(R.id.widget_small_chevron, View.GONE)
                bindPill(context, views, R.id.widget_small_pill, "0 tasks", attention = false)

                views.setViewVisibility(R.id.widget_small_hero_row, View.VISIBLE)
                views.setViewVisibility(R.id.widget_small_strip, View.VISIBLE)
                views.setViewVisibility(R.id.widget_small_signed_out, View.GONE)

                val led = LiveStatusWidgetRenderer.renderLedNumeralBitmap(
                    0, isAttention = false, isIdle = true, isDark = isDark, density = density, dotDp = 3.2f,
                )
                views.setImageViewBitmap(R.id.widget_small_led, led)
                views.setTextViewText(R.id.widget_small_live_label, "0 live")
                views.setViewVisibility(R.id.widget_small_avatars, View.GONE)
                views.setTextViewText(R.id.widget_small_idle_sub, "Idle")
                views.setViewVisibility(R.id.widget_small_idle_sub, View.VISIBLE)

                views.setInt(R.id.widget_small_strip, "setBackgroundResource", R.drawable.bg_alook_widget_row)
                views.setViewVisibility(R.id.widget_small_strip_dot, View.GONE)
                views.setTextViewText(R.id.widget_small_strip_text, "All caught up")
            }

            MobileWidgetDisplayMode.SignedOut -> {
                views.setInt(R.id.widget_small_root, "setBackgroundResource", R.drawable.bg_alook_widget_card)
                views.setViewVisibility(R.id.widget_small_pill, View.GONE)
                views.setViewVisibility(R.id.widget_small_chevron, View.VISIBLE)
                views.setViewVisibility(R.id.widget_small_hero_row, View.GONE)
                views.setViewVisibility(R.id.widget_small_strip, View.GONE)
                views.setViewVisibility(R.id.widget_small_signed_out, View.VISIBLE)
            }
        }
        return views
    }

    private fun buildMediumViews(
        context: Context,
        viewerUserId: String?,
        mode: MobileWidgetDisplayMode,
        isDark: Boolean,
        density: Float,
        secret: String?,
    ): RemoteViews {
        val views = RemoteViews(context.packageName, R.layout.alook_widget_medium)
        val primaryLink = resolveMobileWidgetPrimaryDeepLink(mode)
        buildDeepLinkPendingIntent(context, viewerUserId, primaryLink, secret, WIDGET_REQUEST_CODE_BASE + 10)
            ?.let { views.setOnClickPendingIntent(R.id.widget_med_root, it) }

        when (mode) {
            is MobileWidgetDisplayMode.Active -> {
                val state = mode.state
                val attention = state.needsYouCount > 0
                views.setInt(
                    R.id.widget_med_root,
                    "setBackgroundResource",
                    if (attention) R.drawable.bg_alook_widget_card_amber else R.drawable.bg_alook_widget_card,
                )
                views.setViewVisibility(R.id.widget_med_pill, View.VISIBLE)
                views.setViewVisibility(R.id.widget_med_chevron, View.GONE)
                bindPill(context, views, R.id.widget_med_pill, formatWidgetTasksPill(state, false), attention)

                val layout = resolveWidgetAvatarSlots(state.liveCount, state.liveBots)
                if (layout.showLiveCluster) {
                    views.setTextViewText(R.id.widget_med_header_label, "Live")
                    views.setViewVisibility(R.id.widget_med_header_label, View.VISIBLE)
                    val avatarCache = MobileLiveAvatarCache(context)
                    val avatars = LiveStatusWidgetRenderer.renderAvatarStackBitmap(layout, isDark, density, 19f) {
                        avatarCache.loadBitmap(viewerUserId, it.avatarUrl)
                    }
                    if (avatars != null) {
                        views.setImageViewBitmap(R.id.widget_med_avatars, avatars)
                        views.setViewVisibility(R.id.widget_med_avatars, View.VISIBLE)
                    } else {
                        views.setViewVisibility(R.id.widget_med_avatars, View.GONE)
                    }
                } else {
                    views.setViewVisibility(R.id.widget_med_header_label, View.GONE)
                    views.setViewVisibility(R.id.widget_med_avatars, View.GONE)
                }

                views.setViewVisibility(R.id.widget_med_rows, View.VISIBLE)
                views.setViewVisibility(R.id.widget_med_empty_card, View.GONE)
                views.setViewVisibility(R.id.widget_med_signed_out_card, View.GONE)

                val nowMs = System.currentTimeMillis()
                bindMediumRow(
                    context, views, state.items.getOrNull(0), viewerUserId, secret, nowMs,
                    WIDGET_REQUEST_CODE_BASE + 11,
                    R.id.widget_med_row1, R.id.widget_med_row1_dot, R.id.widget_med_row1_title,
                    R.id.widget_med_row1_sub, R.id.widget_med_row1_time,
                )
                bindMediumRow(
                    context, views, state.items.getOrNull(1), viewerUserId, secret, nowMs,
                    WIDGET_REQUEST_CODE_BASE + 12,
                    R.id.widget_med_row2, R.id.widget_med_row2_dot, R.id.widget_med_row2_title,
                    R.id.widget_med_row2_sub, R.id.widget_med_row2_time,
                )
            }

            MobileWidgetDisplayMode.Empty -> {
                views.setInt(R.id.widget_med_root, "setBackgroundResource", R.drawable.bg_alook_widget_card)
                views.setTextViewText(R.id.widget_med_header_label, "Alook")
                views.setViewVisibility(R.id.widget_med_header_label, View.VISIBLE)
                views.setViewVisibility(R.id.widget_med_avatars, View.GONE)
                views.setViewVisibility(R.id.widget_med_pill, View.VISIBLE)
                views.setViewVisibility(R.id.widget_med_chevron, View.GONE)
                bindPill(context, views, R.id.widget_med_pill, "0 tasks", attention = false)

                views.setViewVisibility(R.id.widget_med_rows, View.GONE)
                views.setViewVisibility(R.id.widget_med_empty_card, View.VISIBLE)
                views.setViewVisibility(R.id.widget_med_signed_out_card, View.GONE)

                val led = LiveStatusWidgetRenderer.renderLedNumeralBitmap(
                    0, isAttention = false, isIdle = true, isDark = isDark, density = density, dotDp = 2.9f,
                )
                views.setImageViewBitmap(R.id.widget_med_empty_led, led)
            }

            MobileWidgetDisplayMode.SignedOut -> {
                views.setInt(R.id.widget_med_root, "setBackgroundResource", R.drawable.bg_alook_widget_card)
                views.setTextViewText(R.id.widget_med_header_label, "Alook")
                views.setViewVisibility(R.id.widget_med_header_label, View.VISIBLE)
                views.setViewVisibility(R.id.widget_med_avatars, View.GONE)
                views.setViewVisibility(R.id.widget_med_pill, View.GONE)
                views.setViewVisibility(R.id.widget_med_chevron, View.VISIBLE)

                views.setViewVisibility(R.id.widget_med_rows, View.GONE)
                views.setViewVisibility(R.id.widget_med_empty_card, View.GONE)
                views.setViewVisibility(R.id.widget_med_signed_out_card, View.VISIBLE)
            }
        }
        return views
    }

    private fun bindMediumRow(
        context: Context,
        views: RemoteViews,
        row: MobileLiveStatusRow?,
        viewerUserId: String?,
        secret: String?,
        nowMs: Long,
        requestCode: Int,
        containerId: Int,
        dotId: Int,
        titleId: Int,
        subId: Int,
        timeId: Int,
    ) {
        if (row == null) {
            views.setViewVisibility(containerId, View.GONE)
            return
        }
        views.setViewVisibility(containerId, View.VISIBLE)
        val amber = row.kind == "needs_you" || row.accent == "amber"
        views.setInt(
            containerId,
            "setBackgroundResource",
            if (amber) R.drawable.bg_alook_widget_row_amber else R.drawable.bg_alook_widget_row,
        )
        views.setImageViewResource(
            dotId,
            if (amber) R.drawable.dot_alook_widget_amber else R.drawable.dot_alook_widget_emerald,
        )
        views.setTextViewText(titleId, sanitizeWidgetTitle(row.title).ifEmpty { "Alook" })
        val cleanSub = sanitizeWidgetSubtitle(row.subtitle)
        if (cleanSub.isNotEmpty()) {
            views.setTextViewText(subId, cleanSub)
            views.setViewVisibility(subId, View.VISIBLE)
        } else {
            views.setViewVisibility(subId, View.GONE)
        }
        views.setTextViewText(timeId, formatWidgetRelativeTime(row.updatedAtMs, nowMs))
        buildDeepLinkPendingIntent(context, viewerUserId, row.deepLink, secret, requestCode)
            ?.let { views.setOnClickPendingIntent(containerId, it) }
    }

    private fun bindPill(
        context: Context,
        views: RemoteViews,
        pillId: Int,
        label: String,
        attention: Boolean,
    ) {
        views.setTextViewText(pillId, label)
        views.setInt(
            pillId,
            "setBackgroundResource",
            if (attention) R.drawable.bg_alook_widget_pill_amber else R.drawable.bg_alook_widget_pill_neutral,
        )
        views.setTextColor(
            pillId,
            ContextCompat.getColor(
                context,
                if (attention) R.color.alook_widget_amber_text else R.color.alook_widget_text_secondary,
            ),
        )
    }

    private fun buildDeepLinkPendingIntent(
        context: Context,
        viewerUserId: String?,
        deepLinkPath: String,
        intentSecret: String?,
        requestCode: Int,
    ): PendingIntent? {
        val intent = if (!intentSecret.isNullOrEmpty() && validMobilePushDeepLinkPath(deepLinkPath)) {
            val id = UUID.nameUUIDFromBytes("alook-widget:$deepLinkPath".toByteArray()).toString()
            val route = MobilePushRoute.create(
                id,
                "live_status",
                "live_status",
                viewerUserId?.takeIf(::validMobilePushTargetId),
                deepLinkPath = deepLinkPath,
            )
            route?.let { buildMobilePushLaunchIntent(context, it, intentSecret) }
        } else {
            null
        } ?: context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return null

        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun isNightMode(context: Context): Boolean {
        val mode = context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
        return mode == Configuration.UI_MODE_NIGHT_YES
    }
}
