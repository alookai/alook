package ai.alook.plugin.mobilepush

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.os.Bundle
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

class AlookFirebaseMessagingService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        super.onNewToken(token)
        if (runCatching { MobilePushStore(applicationContext).updateCurrentToken(token) }.getOrDefault(false)) {
            MobilePushPlugin.signalCurrent()
        }
    }

    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)
        if (message.data["kind"] == "dismiss") {
            handleSilentDismissal(message.data)
            return
        }
        val route = MobilePushRoute.fromMap(message.data) ?: return
        val (title, body) = mobilePushNotificationContent(
            message.data,
            message.notification?.title,
            message.notification?.body,
        ) ?: return
        if (!NotificationManagerCompat.from(this).areNotificationsEnabled()) return
        val store = MobilePushStore(applicationContext)
        if (runCatching { store.shouldSuppressAlert(route) }.getOrDefault(false)) return
        if (MobilePushPlugin.shouldSuppressForeground(route)) return

        val intentSecret = runCatching { store.intentSecret() }.getOrNull() ?: return

        MobilePushPlugin.createNotificationChannel(applicationContext)
        val launchComponent = packageManager.getLaunchIntentForPackage(packageName)?.component ?: return
        val launchIntent = Intent(mobilePushNotificationAction(packageName, route.notificationId)).apply {
            component = launchComponent
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                Intent.FLAG_ACTIVITY_CLEAR_TOP or
                Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("notificationId", route.notificationId)
            putExtra("messageId", route.messageId)
            putExtra("targetId", route.targetId)
            route.viewerUserId?.let { putExtra("viewerUserId", it) }
            route.targetKind?.let { putExtra("targetKind", it) }
            route.serverId?.let { putExtra("serverId", it) }
            route.seq?.let { putExtra("seq", it.toString()) }
            putExtra(EXTRA_INTENT_SECRET, intentSecret)
        }
        val requestCode = mobilePushNotificationRequestCode(route.notificationId)
        val pendingIntent = PendingIntent.getActivity(
            this,
            requestCode,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notificationExtras = Bundle().apply {
            route.viewerUserId?.let { putString(EXTRA_NOTIFICATION_VIEWER_USER_ID, it) }
            putString(EXTRA_NOTIFICATION_TARGET_ID, route.targetId)
            route.targetKind?.let { putString(EXTRA_NOTIFICATION_TARGET_KIND, it) }
            route.serverId?.let { putString(EXTRA_NOTIFICATION_SERVER_ID, it) }
            route.seq?.let { putLong(EXTRA_NOTIFICATION_SEQ, it) }
        }
        val notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(ai.alook.plugin.mobilepush.R.drawable.ic_alook_notification)
            .setContentTitle(title)
            .setContentText(body)
            .setAutoCancel(MOBILE_PUSH_NOTIFICATION_AUTO_CANCEL)
            .setContentIntent(pendingIntent)
            .setGroup(route.targetId)
            .addExtras(notificationExtras)
            .build()
        NotificationManagerCompat.from(this).notify(
            route.viewerUserId?.let {
                mobilePushNotificationTag(it, route.targetId, route.notificationId)
            } ?: route.notificationId,
            requestCode,
            notification,
        )
        MobilePushPlugin.signalCurrent()
    }

    private fun handleSilentDismissal(data: Map<String, String>) {
        val dismissal = MobilePushDismissal.fromMap(data, System.currentTimeMillis()) ?: return
        runCatching { MobilePushStore(applicationContext).recordDismissal(dismissal) }
        val manager = getSystemService(NotificationManager::class.java) ?: return
        manager.activeNotifications
            .filter { active ->
                val extras = active.notification.extras
                val seq = extras?.getLong(EXTRA_NOTIFICATION_SEQ, -1L)?.takeIf { it > 0L }
                val targetKind = extras?.getString(EXTRA_NOTIFICATION_TARGET_KIND)
                val serverId = extras?.getString(EXTRA_NOTIFICATION_SERVER_ID)
                mobilePushNotificationShouldCancelForDismissal(
                    tag = active.tag,
                    extrasSeq = seq,
                    extrasTargetKind = targetKind,
                    extrasServerId = serverId,
                    postTimeMs = active.postTime,
                    dismissal = dismissal,
                )
            }
            .forEach { manager.cancel(it.tag, it.id) }
    }

    companion object {
        const val CHANNEL_ID = "alook_messages"
    }
}
