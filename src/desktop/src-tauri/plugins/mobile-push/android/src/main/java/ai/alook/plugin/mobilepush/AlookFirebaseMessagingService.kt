package ai.alook.plugin.mobilepush

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.content.ContextCompat
import androidx.core.graphics.drawable.IconCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

internal fun notifyIfPermitted(
    context: Context,
    tag: String,
    id: Int,
    notification: Notification,
): Boolean {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
        && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED
    ) {
        return false
    }
    return try {
        NotificationManagerCompat.from(context).notify(tag, id, notification)
        true
    } catch (_: SecurityException) {
        false
    }
}

internal fun buildMobilePushLaunchIntent(
    context: Context,
    route: MobilePushRoute,
    intentSecret: String,
): Intent? {
    val launchComponent = context.packageManager.getLaunchIntentForPackage(context.packageName)
        ?.component
        ?: return null
    return Intent(mobilePushNotificationAction(context.packageName, route.notificationId)).apply {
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
        route.deepLinkPath?.let { putExtra("deepLinkPath", it) }
        putExtra(EXTRA_INTENT_SECRET, intentSecret)
    }
}

class AlookFirebaseMessagingService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        super.onNewToken(token)
        if (runCatching { MobilePushStore(applicationContext).updateCurrentToken(token) }.getOrDefault(false)) {
            MobilePushPlugin.signalCurrent()
        }
    }

    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)
        when (message.data["kind"]) {
            "dismiss" -> {
                handleSilentDismissal(message.data)
                return
            }
            "live_status" -> {
                handleLiveStatusMessage(message.data)
                return
            }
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
        val launchIntent = buildMobilePushLaunchIntent(this, route, intentSecret) ?: return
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
        val notificationTag = route.viewerUserId?.let {
            mobilePushNotificationTag(it, route.targetId, route.notificationId)
        } ?: route.notificationId

        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_alook_notification)
            .setContentTitle(title)
            .setContentText(body)
            .setAutoCancel(MOBILE_PUSH_NOTIFICATION_AUTO_CANCEL)
            .setContentIntent(pendingIntent)
            .setGroup(route.targetId)
            .addExtras(notificationExtras)

        if (message.data["kind"] == "message_alert") {
            applyRichMessageAlert(
                builder = builder,
                data = message.data,
                route = route,
                title = title,
                body = body,
                intentSecret = intentSecret,
                notificationTag = notificationTag,
                requestCode = requestCode,
            )
        }

        notifyIfPermitted(this, notificationTag, requestCode, builder.build())
        MobilePushPlugin.signalCurrent()
    }

    private fun applyRichMessageAlert(
        builder: NotificationCompat.Builder,
        data: Map<String, String>,
        route: MobilePushRoute,
        title: String,
        body: String,
        intentSecret: String,
        notificationTag: String,
        requestCode: Int,
    ) {
        val tokenStore = DirectReplyTokenStore(applicationContext)
        val directReplyRecord = runCatching { tokenStore.readForViewer(route.viewerUserId) }.getOrNull()
        val apiBaseUrl = directReplyRecord?.apiBaseUrl ?: DEFAULT_ALOOK_API_BASE_URL
        val senderName = data["senderName"]?.takeIf { it.isNotBlank() } ?: title
        val conversationTitle = data["conversationTitle"]?.takeIf { it.isNotBlank() } ?: title
        val avatarBitmap = MobilePushMediaFetcher.fetchAvatar(data["senderAvatarUrl"], apiBaseUrl)
        val mediaThumb = MobilePushMediaFetcher.fetchThumbnail(data["mediaThumbUrl"], apiBaseUrl)

        val senderBuilder = Person.Builder().setName(senderName)
        data["senderId"]?.takeIf(::validMobilePushTargetId)?.let { senderBuilder.setKey(it) }
        avatarBitmap?.let { senderBuilder.setIcon(IconCompat.createWithBitmap(it)) }
        val senderPerson = senderBuilder.build()
        val selfPerson = Person.Builder().setName("You").build()

        if (mediaThumb != null) {
            builder.setLargeIcon(mediaThumb)
            builder.setStyle(
                NotificationCompat.BigPictureStyle()
                    .bigPicture(mediaThumb)
                    .bigLargeIcon(avatarBitmap)
                    .setBigContentTitle(conversationTitle)
                    .setSummaryText(body),
            )
        } else {
            val messagingStyle = NotificationCompat.MessagingStyle(selfPerson)
                .setConversationTitle(conversationTitle.takeIf { it != senderName })
                .setGroupConversation(route.targetKind == "server")
                .addMessage(body, System.currentTimeMillis(), senderPerson)
            builder.setStyle(messagingStyle)
            avatarBitmap?.let { builder.setLargeIcon(it) }
        }

        if (data["canDirectReply"] == "true" && directReplyRecord != null) {
            val meta = DirectReplyMeta(route, senderName, body, conversationTitle, notificationTag, requestCode)
            builder.addAction(buildDirectReplyAction(this, meta, intentSecret))
        }
    }

    private fun handleLiveStatusMessage(data: Map<String, String>) {
        val viewer = data["viewerUserId"]?.takeIf(::validMobilePushTargetId)
        val snapshotJson = data["snapshot"] ?: return
        runCatching {
            MobileLiveStatusNotifier.applySnapshotJson(
                applicationContext,
                viewer,
                snapshotJson,
                clearWidgetWhenViewerMissing = false,
            )
        }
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
