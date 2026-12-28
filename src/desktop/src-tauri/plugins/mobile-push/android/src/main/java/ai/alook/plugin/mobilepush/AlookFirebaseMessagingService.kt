package ai.alook.plugin.mobilepush

import android.app.PendingIntent
import android.content.Intent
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
        val route = MobilePushRoute.fromMap(message.data) ?: return
        val (title, body) = mobilePushNotificationContent(
            message.data,
            message.notification?.title,
            message.notification?.body,
        ) ?: return
        if (!NotificationManagerCompat.from(this).areNotificationsEnabled()) return
        if (MobilePushPlugin.shouldSuppressForeground(route)) return

        val store = MobilePushStore(applicationContext)
        val intentSecret = runCatching { store.intentSecret() }.getOrNull() ?: return

        MobilePushPlugin.createNotificationChannel(applicationContext)
        val launchIntent = packageManager.getLaunchIntentForPackage(packageName) ?: return
        launchIntent.flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
        launchIntent.action = mobilePushNotificationAction(packageName, route.notificationId)
        launchIntent.putExtra("notificationId", route.notificationId)
        launchIntent.putExtra("messageId", route.messageId)
        launchIntent.putExtra("targetId", route.targetId)
        route.viewerUserId?.let { launchIntent.putExtra("viewerUserId", it) }
        route.serverId?.let { launchIntent.putExtra("serverId", it) }
        route.seq?.let { launchIntent.putExtra("seq", it.toString()) }
        launchIntent.putExtra(EXTRA_INTENT_SECRET, intentSecret)
        val requestCode = mobilePushNotificationRequestCode(route.notificationId)
        val pendingIntent = PendingIntent.getActivity(
            this,
            requestCode,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(ai.alook.plugin.mobilepush.R.drawable.ic_alook_notification)
            .setContentTitle(title)
            .setContentText(body)
            .setAutoCancel(MOBILE_PUSH_NOTIFICATION_AUTO_CANCEL)
            .setContentIntent(pendingIntent)
            .setGroup(route.targetId)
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

    companion object {
        const val CHANNEL_ID = "alook_messages"
    }
}
