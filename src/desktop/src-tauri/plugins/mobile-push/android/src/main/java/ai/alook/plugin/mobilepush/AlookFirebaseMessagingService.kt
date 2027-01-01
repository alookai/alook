package ai.alook.plugin.mobilepush

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.os.Build
import android.os.Bundle
import android.service.notification.StatusBarNotification
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.content.ContextCompat
import androidx.core.graphics.drawable.IconCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.util.UUID

internal const val ALOOK_ALLOW_SYSTEM_GENERATED_CONTEXTUAL_ACTIONS = false

internal fun <T> applyAlookNotificationPolicy(
    builder: T,
    setAllowContextual: (T, Boolean) -> T,
): T = setAllowContextual(builder, ALOOK_ALLOW_SYSTEM_GENERATED_CONTEXTUAL_ACTIONS)

internal fun createAlookNotificationBuilder(
    context: Context,
    channelId: String,
): NotificationCompat.Builder = applyAlookNotificationPolicy(
    NotificationCompat.Builder(context, channelId),
) { builder, allow -> builder.setAllowSystemGeneratedContextualActions(allow) }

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

internal fun extractCachedSenderIcons(notification: Notification): Map<String, IconCompat> {
    val style = runCatching {
        NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(notification)
    }.getOrNull() ?: return emptyMap()
    val icons = mutableMapOf<String, IconCompat>()
    for (msg in style.messages) {
        val person = msg.person ?: continue
        val icon = person.icon ?: continue
        person.key?.takeIf { it.isNotEmpty() }?.let { icons[it] = icon }
        person.name?.toString()?.takeIf { it.isNotEmpty() }?.let { icons[it] = icon }
    }
    return icons
}

internal fun extractExistingStackedMessages(
    active: StatusBarNotification?,
    fallbackRoute: MobilePushRoute?,
    selfName: String,
): List<StackedPushMessage> {
    if (active == null) return emptyList()
    val fromExtras = decodeStackedPushMessages(
        active.notification.extras?.getString(EXTRA_NOTIFICATION_STACKED_MESSAGES),
    )
    if (fromExtras.isNotEmpty()) return fromExtras
    val style = runCatching {
        NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(active.notification)
    }.getOrNull() ?: return emptyList()
    val seedPrefix = fallbackRoute?.targetId ?: active.tag ?: "conv"
    return style.messages.mapIndexedNotNull { idx, msg ->
        val text = msg.text?.toString()?.trim().orEmpty()
        if (text.isEmpty()) return@mapIndexedNotNull null
        val ts = msg.timestamp.takeIf { it > 0L } ?: active.postTime.coerceAtLeast(1L)
        val person = msg.person
        val name = person?.name?.toString()?.trim().orEmpty().ifEmpty { selfName }
        val isSelf = person == null || name == selfName
        val nid = UUID.nameUUIDFromBytes("extracted:$seedPrefix:$idx:$ts".toByteArray()).toString()
        StackedPushMessage(
            notificationId = nid,
            messageId = "ext_${idx}_$ts",
            seq = null,
            senderId = person?.key?.takeIf(::validMobilePushTargetId),
            senderName = name,
            text = text,
            timestampMs = ts,
            isSelf = isSelf,
        )
    }.takeLast(MAX_CONVERSATION_MESSAGES)
}

internal fun buildPublicMessageNotification(
    context: Context,
    messageCount: Int,
): Notification {
    val count = messageCount.coerceAtLeast(1)
    val body = context.resources.getQuantityString(R.plurals.alook_push_new_messages, count, count)
    return createAlookNotificationBuilder(context, AlookFirebaseMessagingService.CHANNEL_ID)
        .setSmallIcon(R.drawable.ic_alook_notification)
        .setContentTitle(context.getString(R.string.alook_widget_brand_name))
        .setContentText(body)
        .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
        .build()
}

internal fun buildConversationNotification(
    context: Context,
    route: MobilePushRoute,
    conversationTitle: String,
    entries: List<StackedPushMessage>,
    intentSecret: String,
    canDirectReply: Boolean,
    senderIcons: Map<String, IconCompat> = emptyMap(),
    latestAvatar: Bitmap? = null,
    mediaThumb: Bitmap? = null,
    silent: Boolean = false,
    transientNotice: String? = null,
    transientNoticeTimeMs: Long = 0L,
): Notification? {
    if (entries.isEmpty()) return null
    val convTag = mobilePushConversationNotificationTag(route.viewerUserId, route.targetId)
    val convId = mobilePushConversationNotificationId(route.viewerUserId, route.targetId)
    val launchIntent = buildMobilePushLaunchIntent(context, route, intentSecret) ?: return null
    val pendingIntent = PendingIntent.getActivity(
        context,
        convId,
        launchIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    val maxSeq = entries.mapNotNull { it.seq?.takeIf { s -> s > 0L } }.maxOrNull() ?: route.seq
    val latest = entries.last()
    val latestDisplay = formatStackedMessageText(entries, entries.lastIndex)
    val selfName = context.getString(R.string.alook_push_self_name)
    val selfPerson = Person.Builder().setName(selfName).build()

    val extras = Bundle().apply {
        route.viewerUserId?.let { putString(EXTRA_NOTIFICATION_VIEWER_USER_ID, it) }
        putString(EXTRA_NOTIFICATION_TARGET_ID, route.targetId)
        route.targetKind?.let { putString(EXTRA_NOTIFICATION_TARGET_KIND, it) }
        route.serverId?.let { putString(EXTRA_NOTIFICATION_SERVER_ID, it) }
        maxSeq?.takeIf { it > 0L }?.let { putLong(EXTRA_NOTIFICATION_SEQ, it) }
        putString(EXTRA_NOTIFICATION_STACKED_MESSAGES, encodeStackedPushMessages(entries))
        putString(EXTRA_NOTIFICATION_CONVERSATION_TITLE, conversationTitle)
        putBoolean(EXTRA_NOTIFICATION_CAN_DIRECT_REPLY, canDirectReply)
    }

    val latestInbound = entries.lastOrNull { !it.isSelf }
    val activeRequiresOwnerSig = latestInbound?.signMeta?.requiresOwnerSig == true

    val builder = createAlookNotificationBuilder(context, AlookFirebaseMessagingService.CHANNEL_ID)
        .setSmallIcon(R.drawable.ic_alook_notification)
        .setContentTitle(conversationTitle)
        .setContentText(transientNotice ?: latestDisplay)
        .setNumber(entries.size)
        .setAutoCancel(MOBILE_PUSH_NOTIFICATION_AUTO_CANCEL)
        .setContentIntent(pendingIntent)
        .setGroup(mobilePushAccountGroupKey(route.viewerUserId))
        .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
        .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
        .setPublicVersion(buildPublicMessageNotification(context, entries.size))
        .addExtras(extras)
    if (silent) {
        builder.setOnlyAlertOnce(true).setSilent(true)
    }

    if (shouldUseBigPictureForConversation(mediaThumb != null, entries.size, canDirectReply && activeRequiresOwnerSig)
        && transientNotice == null
    ) {
        builder.setLargeIcon(mediaThumb)
        builder.setStyle(
            NotificationCompat.BigPictureStyle()
                .bigPicture(mediaThumb)
                .bigLargeIcon(latestAvatar)
                .setBigContentTitle(conversationTitle)
                .setSummaryText(latestDisplay),
        )
    } else {
        val styleTitle = conversationTitle.takeIf {
            it != latest.senderName || route.targetKind == "server"
        }
        val messagingStyle = NotificationCompat.MessagingStyle(selfPerson)
            .setConversationTitle(styleTitle)
            .setGroupConversation(route.targetKind == "server")
        entries.forEachIndexed { idx, entry ->
            val display = formatStackedMessageText(entries, idx)
            if (entry.isSelf) {
                messagingStyle.addMessage(display, entry.timestampMs, selfPerson)
            } else {
                val pb = Person.Builder().setName(entry.senderName)
                entry.senderId?.let { pb.setKey(it) }
                val icon = entry.senderId?.let { senderIcons[it] } ?: senderIcons[entry.senderName]
                icon?.let { pb.setIcon(it) }
                messagingStyle.addMessage(display, entry.timestampMs, pb.build())
            }
        }
        if (!transientNotice.isNullOrEmpty()) {
            val noticeSender = entries.lastOrNull { !it.isSelf }?.senderName ?: conversationTitle
            val noticePerson = Person.Builder().setName(noticeSender).build()
            val noticeTs = transientNoticeTimeMs.takeIf { it > 0L } ?: System.currentTimeMillis()
            messagingStyle.addMessage(transientNotice, noticeTs, noticePerson)
        }
        builder.setStyle(messagingStyle)
        (mediaThumb ?: latestAvatar)?.let { builder.setLargeIcon(it) }
    }

    if (canDirectReply) {
        val replySender = latestInbound?.senderName ?: conversationTitle
        val meta = DirectReplyMeta(
            route, replySender, latestDisplay, conversationTitle, convTag, convId, latestInbound?.signMeta,
        )
        builder.addAction(buildDirectReplyAction(context, meta, intentSecret))
    }
    return builder.build()
}

internal fun repostPrunedConversationNotification(
    context: Context,
    active: StatusBarNotification,
    remaining: List<StackedPushMessage>,
    intentSecret: String,
): Boolean {
    val parsed = parseAnyMobilePushNotificationTag(active.tag)
    val (viewer, targetId) = when (parsed) {
        is ParsedMobilePushTag.Conversation ->
            parsed.viewerUserId.takeIf { it != MOBILE_PUSH_ANON_VIEWER } to parsed.targetId
        else -> return false
    }
    val extras = active.notification.extras
    val serverId = extras?.getString(EXTRA_NOTIFICATION_SERVER_ID)
    val targetKind = extras?.getString(EXTRA_NOTIFICATION_TARGET_KIND)
    val newestRoute = rebuildRouteFromStackedMessages(remaining, targetId, viewer, serverId, targetKind)
        ?: return false
    val title = extras?.getString(EXTRA_NOTIFICATION_CONVERSATION_TITLE)
        ?.takeIf { it.isNotBlank() }
        ?: extras?.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.takeIf { it.isNotBlank() }
        ?: remaining.last().senderName
    val wantsReply = extras?.getBoolean(EXTRA_NOTIFICATION_CAN_DIRECT_REPLY, false) == true
    val hasToken = runCatching {
        DirectReplyTokenStore(context).readForViewer(newestRoute.viewerUserId) != null
    }.getOrDefault(false)
    val canReply = resolveStackedCanDirectReply(
        entries = remaining,
        hasDirectReplyToken = hasToken,
        fallbackCanDirectReply = wantsReply,
    )
    val icons = extractCachedSenderIcons(active.notification)
    val rebuilt = buildConversationNotification(
        context = context,
        route = newestRoute,
        conversationTitle = title,
        entries = remaining,
        intentSecret = intentSecret,
        canDirectReply = canReply,
        senderIcons = icons,
        silent = true,
    ) ?: return false
    return notifyIfPermitted(context, active.tag, active.id, rebuilt)
}

internal fun reconcileAccountNotificationSummary(
    context: Context,
    viewerUserId: String?,
) {
    val manager = context.getSystemService(NotificationManager::class.java) ?: return
    val canonicalViewer = mobilePushCanonicalViewer(viewerUserId)
    val summaryTag = mobilePushAccountSummaryTag(viewerUserId)
    val summaryId = mobilePushAccountSummaryId(viewerUserId)

    val activeConvs = manager.activeNotifications.mapNotNull { active ->
        val parsed = parseAnyMobilePushNotificationTag(active.tag) ?: return@mapNotNull null
        val (viewer, targetId) = when (parsed) {
            is ParsedMobilePushTag.Conversation -> parsed.viewerUserId to parsed.targetId
            is ParsedMobilePushTag.MessageV2 -> parsed.viewerUserId to parsed.targetId
            is ParsedMobilePushTag.Summary -> return@mapNotNull null
        }
        if (viewer != canonicalViewer) return@mapNotNull null
        val extras = active.notification.extras
        val stacked = decodeStackedPushMessages(extras?.getString(EXTRA_NOTIFICATION_STACKED_MESSAGES))
        val title = extras?.getString(EXTRA_NOTIFICATION_CONVERSATION_TITLE)
            ?.takeIf { it.isNotBlank() }
            ?: extras?.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.takeIf { it.isNotBlank() }
            ?: context.getString(R.string.alook_widget_brand_name)
        val latestText = stacked.lastOrNull()?.text
            ?: extras?.getCharSequence(Notification.EXTRA_TEXT)?.toString().orEmpty()
        val count = stacked.size.coerceAtLeast(1)
        val latestTs = stacked.lastOrNull()?.timestampMs ?: active.postTime
        ActiveConversationSummaryLine(viewer, targetId, title, latestText, count, latestTs)
    }

    val decision = decideAccountSummary(activeConvs)
    if (!decision.shouldShow) {
        manager.cancel(summaryTag, summaryId)
        return
    }
    val brand = context.getString(R.string.alook_widget_brand_name)
    val convText = context.resources.getQuantityString(
        R.plurals.alook_push_group_conversations,
        decision.conversationCount,
        decision.conversationCount,
    )
    val msgText = context.resources.getQuantityString(
        R.plurals.alook_push_new_messages,
        decision.totalMessageCount,
        decision.totalMessageCount,
    )
    val summaryText = context.getString(R.string.alook_push_group_summary, convText, msgText)
    val inbox = NotificationCompat.InboxStyle()
        .setBigContentTitle(brand)
        .setSummaryText(summaryText)
    decision.lines.forEach(inbox::addLine)

    val launchIntent = context.packageManager.getLaunchIntentForPackage(context.packageName)
    val contentIntent = launchIntent?.let {
        PendingIntent.getActivity(
            context,
            summaryId,
            it,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }
    val summaryBuilder = createAlookNotificationBuilder(context, AlookFirebaseMessagingService.CHANNEL_ID)
        .setSmallIcon(R.drawable.ic_alook_notification)
        .setContentTitle(brand)
        .setContentText(summaryText)
        .setNumber(decision.totalMessageCount)
        .setStyle(inbox)
        .setGroup(mobilePushAccountGroupKey(viewerUserId))
        .setGroupSummary(true)
        .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
        .setOnlyAlertOnce(true)
        .setSilent(true)
        .setAutoCancel(true)
        .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
        .setPublicVersion(buildPublicMessageNotification(context, decision.totalMessageCount))
    contentIntent?.let(summaryBuilder::setContentIntent)
    notifyIfPermitted(context, summaryTag, summaryId, summaryBuilder.build())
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
        val convTag = mobilePushConversationNotificationTag(route.viewerUserId, route.targetId)
        val convId = mobilePushConversationNotificationId(route.viewerUserId, route.targetId)
        val manager = getSystemService(NotificationManager::class.java)
        val active = manager?.activeNotifications?.firstOrNull { it.tag == convTag && it.id == convId }

        val data = message.data
        val isRich = data["kind"] == "message_alert"
        val tokenStore = DirectReplyTokenStore(applicationContext)
        val directReplyRecord = if (isRich) {
            runCatching { tokenStore.readForViewer(route.viewerUserId) }.getOrNull()
        } else {
            null
        }
        val apiBaseUrl = directReplyRecord?.apiBaseUrl ?: DEFAULT_ALOOK_API_BASE_URL
        val senderName = data["senderName"]?.takeIf { it.isNotBlank() } ?: title
        val conversationTitle = data["conversationTitle"]?.takeIf { it.isNotBlank() } ?: title
        val senderId = data["senderId"]?.takeIf(::validMobilePushTargetId)
        val avatarBitmap = if (isRich) {
            MobilePushMediaFetcher.fetchAvatar(data["senderAvatarUrl"], apiBaseUrl)
        } else {
            null
        }
        if (avatarBitmap != null && route.viewerUserId != null) {
            runCatching {
                if (MobileLiveAvatarCache(applicationContext)
                        .storeBitmap(route.viewerUserId, data["senderAvatarUrl"], avatarBitmap)
                ) {
                    AlookHomeWidgetUpdater.updateAll(applicationContext)
                }
            }
        }
        val mediaThumb = if (isRich) {
            MobilePushMediaFetcher.fetchThumbnail(data["mediaThumbUrl"], apiBaseUrl)
        } else {
            null
        }

        val selfName = getString(R.string.alook_push_self_name)
        val existingEntries = extractExistingStackedMessages(active, route, selfName)
        val cleanBody = stripDuplicateSenderPrefix(body, senderName)
            .ifEmpty { getString(R.string.alook_push_fallback_body) }
        val signMeta = DirectReplySignMeta(
            requiresOwnerSig = data["requiresOwnerSig"] == "true",
            conversationKind = data["conversationKind"]?.takeIf(String::isNotBlank),
            conversationRef = data["conversationRef"]?.takeIf(String::isNotBlank),
            dmRecipientHandle = data["dmRecipientHandle"]?.takeIf(String::isNotBlank),
            threadRootSeq = data["threadRootSeq"]?.toLongOrNull()?.takeIf { it > 0L },
        ).takeIf { it.requiresOwnerSig || it.conversationKind != null }
        val canSignOwnerAuth = signMeta?.requiresOwnerSig != true || runCatching {
            OwnerDeviceAuthStore(applicationContext).canSignDirectReply(
                route.viewerUserId, signMeta.toSignTarget(senderName, conversationTitle),
            )
        }.getOrDefault(false)
        val incomingCanDirectReply = shouldEnableDirectReply(
            isRich, data["canDirectReply"], directReplyRecord != null,
            signMeta?.requiresOwnerSig == true, canSignOwnerAuth,
        )
        val nowMs = System.currentTimeMillis()
        val incoming = StackedPushMessage(
            notificationId = route.notificationId,
            messageId = route.messageId,
            seq = route.seq,
            senderId = senderId,
            senderName = senderName,
            text = cleanBody,
            timestampMs = nowMs,
            isSelf = false,
            deepLinkPath = route.deepLinkPath,
            canDirectReply = incomingCanDirectReply,
            signMeta = signMeta,
        )
        val merged = mergeStackedPushMessage(existingEntries, incoming)
        if (merged === existingEntries) return

        val senderIcons = active?.let { extractCachedSenderIcons(it.notification) }
            ?.toMutableMap()
            ?: mutableMapOf()
        if (avatarBitmap != null) {
            val icon = IconCompat.createWithBitmap(avatarBitmap)
            senderId?.let { senderIcons[it] = icon }
            senderIcons[senderName] = icon
        }

        val canDirectReply = resolveStackedCanDirectReply(
            entries = merged,
            hasDirectReplyToken = directReplyRecord != null,
            fallbackCanDirectReply = incomingCanDirectReply,
        )
        val newestRoute = rebuildRouteFromStackedMessages(
            merged,
            route.targetId,
            route.viewerUserId,
            route.serverId,
            route.targetKind,
        ) ?: route
        val notification = buildConversationNotification(
            context = this,
            route = newestRoute,
            conversationTitle = conversationTitle,
            entries = merged,
            intentSecret = intentSecret,
            canDirectReply = canDirectReply,
            senderIcons = senderIcons,
            latestAvatar = avatarBitmap,
            mediaThumb = mediaThumb,
            silent = false,
        ) ?: return

        notifyIfPermitted(this, convTag, convId, notification)
        reconcileAccountNotificationSummary(this, route.viewerUserId)
        MobilePushPlugin.signalCurrent()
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
        val store = MobilePushStore(applicationContext)
        runCatching { store.recordDismissal(dismissal) }
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val intentSecret = runCatching { store.intentSecret() }.getOrNull()
        for (active in manager.activeNotifications) {
            val extras = active.notification.extras
            val seq = extras?.getLong(EXTRA_NOTIFICATION_SEQ, -1L)?.takeIf { it > 0L }
            val targetKind = extras?.getString(EXTRA_NOTIFICATION_TARGET_KIND)
            val serverId = extras?.getString(EXTRA_NOTIFICATION_SERVER_ID)
            val stacked = decodeStackedPushMessages(
                extras?.getString(EXTRA_NOTIFICATION_STACKED_MESSAGES),
            )
            when (
                decideConversationDismissAction(
                    tag = active.tag,
                    stackedEntries = stacked,
                    extrasSeq = seq,
                    extrasTargetKind = targetKind,
                    extrasServerId = serverId,
                    postTimeMs = active.postTime,
                    dismissal = dismissal,
                )
            ) {
                ConversationDismissAction.CANCEL -> manager.cancel(active.tag, active.id)
                ConversationDismissAction.REPOST_PRUNED -> {
                    val remaining = pruneStackedMessagesForDismissal(stacked, dismissal)
                    if (remaining.isEmpty() || intentSecret == null
                        || !repostPrunedConversationNotification(this, active, remaining, intentSecret)
                    ) {
                        manager.cancel(active.tag, active.id)
                    }
                }
                ConversationDismissAction.IGNORE -> Unit
            }
        }
        reconcileAccountNotificationSummary(this, dismissal.viewerUserId)
    }

    companion object {
        const val CHANNEL_ID = "alook_messages"
    }
}
