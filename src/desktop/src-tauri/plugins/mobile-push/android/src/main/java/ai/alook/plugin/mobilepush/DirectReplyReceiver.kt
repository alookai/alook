package ai.alook.plugin.mobilepush

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Bundle
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.app.RemoteInput
import com.fasterxml.jackson.databind.ObjectMapper
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors

internal const val ACTION_DIRECT_REPLY = "ai.alook.plugin.mobilepush.ACTION_DIRECT_REPLY"
internal const val KEY_TEXT_REPLY = "alook_direct_reply_text"
internal const val MAX_DIRECT_REPLY_CHARS = 4000
private const val DR_TIMEOUT_MS = 10_000

internal data class DirectReplyMeta(
    val route: MobilePushRoute,
    val senderName: String,
    val originalBody: String,
    val conversationTitle: String,
    val notificationTag: String,
    val requestCode: Int,
)

internal data class DirectReplyRequestInput(
    val notificationId: String,
    val targetId: String,
    val viewerUserId: String?,
    val replyText: String,
    val providedSecret: String?,
)

internal data class DirectReplyHttpResult(val statusCode: Int, val seq: Long? = null)

internal sealed class DirectReplyOutcome {
    data object Rejected : DirectReplyOutcome()
    data class Sent(val seq: Long?) : DirectReplyOutcome()
    data object Unauthorized : DirectReplyOutcome()
    data object TransientFailure : DirectReplyOutcome()
}

internal fun buildDirectReplyClientNonce(notificationId: String, content: String): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(content.toByteArray(Charsets.UTF_8))
    return "dr:$notificationId:${digest.joinToString("") { "%02x".format(it) }.take(24)}"
}

internal fun buildDirectReplyAction(
    context: Context,
    meta: DirectReplyMeta,
    intentSecret: String,
): NotificationCompat.Action {
    val remoteInput = RemoteInput.Builder(KEY_TEXT_REPLY).setLabel("Reply").build()
    val replyIntent = Intent(context, DirectReplyReceiver::class.java).apply {
        action = ACTION_DIRECT_REPLY
        putExtra(EXTRA_INTENT_SECRET, intentSecret)
        putExtra("notificationId", meta.route.notificationId)
        putExtra("messageId", meta.route.messageId)
        putExtra("targetId", meta.route.targetId)
        meta.route.viewerUserId?.let { putExtra("viewerUserId", it) }
        meta.route.targetKind?.let { putExtra("targetKind", it) }
        meta.route.serverId?.let { putExtra("serverId", it) }
        putExtra("drSenderName", meta.senderName)
        putExtra("drOriginalBody", meta.originalBody)
        putExtra("drConversationTitle", meta.conversationTitle)
        putExtra("drNotificationTag", meta.notificationTag)
        putExtra("drRequestCode", meta.requestCode)
    }
    val pi = PendingIntent.getBroadcast(
        context,
        (meta.requestCode xor 0x5A5A5A5) and Int.MAX_VALUE,
        replyIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
    )
    return NotificationCompat.Action.Builder(R.drawable.ic_alook_notification, "Reply", pi)
        .addRemoteInput(remoteInput)
        .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_REPLY)
        .setShowsUserInterface(false)
        .setAllowGeneratedReplies(false)
        .build()
}

internal class DirectReplyProcessor(
    private val tokenStore: DirectReplyTokenStore,
    private val expectedSecretProvider: () -> String,
    private val postReply: (String, String, String, String) -> DirectReplyHttpResult,
) {
    fun process(input: DirectReplyRequestInput): DirectReplyOutcome {
        val expected = expectedSecretProvider()
        val provided = input.providedSecret
        if (expected.isEmpty() || provided.isNullOrEmpty()
            || !MessageDigest.isEqual(expected.toByteArray(), provided.toByteArray())
        ) {
            return DirectReplyOutcome.Rejected
        }
        if (!validMobilePushTargetId(input.targetId)) return DirectReplyOutcome.Rejected
        val trimmed = input.replyText.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_DIRECT_REPLY_CHARS) {
            return DirectReplyOutcome.Rejected
        }
        val record = tokenStore.readForViewer(input.viewerUserId)
            ?: return DirectReplyOutcome.Unauthorized
        val nonce = buildDirectReplyClientNonce(input.notificationId, trimmed)
        val payload = MAPPER.writeValueAsString(
            mapOf("targetId" to input.targetId, "content" to trimmed, "clientNonce" to nonce),
        )
        val url = "${normalizeTrustedApiBaseUrl(record.apiBaseUrl)}/api/community/notifications/direct-reply"
        val res = runCatching {
            postReply(url, record.token, record.installationId, payload)
        }.getOrNull() ?: return DirectReplyOutcome.TransientFailure
        return when (res.statusCode) {
            200, 201 -> DirectReplyOutcome.Sent(res.seq)
            401, 403 -> {
                tokenStore.clear()
                DirectReplyOutcome.Unauthorized
            }
            else -> DirectReplyOutcome.TransientFailure
        }
    }

    companion object {
        private val MAPPER = ObjectMapper()
    }
}

class DirectReplyReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_DIRECT_REPLY) return
        val replyText = RemoteInput.getResultsFromIntent(intent)
            ?.getCharSequence(KEY_TEXT_REPLY)?.toString()?.trim() ?: return
        val route = MobilePushRoute.create(
            intent.getStringExtra("notificationId"),
            intent.getStringExtra("messageId"),
            intent.getStringExtra("targetId"),
            intent.getStringExtra("viewerUserId"),
            intent.getStringExtra("serverId"),
            null,
            intent.getStringExtra("targetKind"),
        ) ?: return
        val senderName = intent.getStringExtra("drSenderName") ?: "Alook"
        val tag = intent.getStringExtra("drNotificationTag")
            ?: route.viewerUserId?.let { mobilePushNotificationTag(it, route.targetId, route.notificationId) }
            ?: route.notificationId
        val reqCode = intent.getIntExtra("drRequestCode", mobilePushNotificationRequestCode(route.notificationId))
        val meta = DirectReplyMeta(
            route = route,
            senderName = senderName,
            originalBody = intent.getStringExtra("drOriginalBody") ?: "",
            conversationTitle = intent.getStringExtra("drConversationTitle") ?: senderName,
            notificationTag = tag,
            requestCode = reqCode,
        )
        val providedSecret = intent.getStringExtra(EXTRA_INTENT_SECRET)
        val appContext = context.applicationContext
        val pendingResult = goAsync()
        EXECUTOR.execute {
            try {
                val store = MobilePushStore(appContext)
                val processor = DirectReplyProcessor(
                    tokenStore = DirectReplyTokenStore(appContext),
                    expectedSecretProvider = { runCatching { store.intentSecret() }.getOrDefault("") },
                    postReply = ::executeHttpDirectReply,
                )
                val req = DirectReplyRequestInput(
                    route.notificationId, route.targetId, route.viewerUserId, replyText, providedSecret,
                )
                val outcome = processor.process(req)
                if (outcome is DirectReplyOutcome.Rejected) return@execute
                val now = System.currentTimeMillis()
                if (outcome is DirectReplyOutcome.Sent && outcome.seq != null && outcome.seq > 0L) {
                    route.viewerUserId?.let { viewer ->
                        runCatching {
                            store.recordDismissal(
                                MobilePushDismissal(viewer, route.targetId, null, outcome.seq, now),
                            )
                        }
                    }
                }
                val secret = runCatching { store.intentSecret() }.getOrNull() ?: return@execute
                repostAfterReply(appContext, meta, secret, replyText, outcome, now)
            } finally {
                pendingResult.finish()
            }
        }
    }

    private fun repostAfterReply(
        context: Context,
        meta: DirectReplyMeta,
        intentSecret: String,
        replyText: String,
        outcome: DirectReplyOutcome,
        nowMs: Long,
    ) {
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return
        val selfPerson = Person.Builder().setName("You").build()
        val senderPerson = Person.Builder().setName(meta.senderName).build()
        val style = NotificationCompat.MessagingStyle(selfPerson)
            .setConversationTitle(meta.conversationTitle.takeIf { it != meta.senderName })
            .setGroupConversation(meta.route.targetKind == "server")
        if (meta.originalBody.isNotEmpty()) style.addMessage(meta.originalBody, nowMs - 1_000L, senderPerson)
        when (outcome) {
            is DirectReplyOutcome.Sent -> style.addMessage(replyText, nowMs, selfPerson)
            is DirectReplyOutcome.Unauthorized -> style.addMessage("Sign in to reply", nowMs, senderPerson)
            is DirectReplyOutcome.TransientFailure ->
                style.addMessage("Couldn't send — tap Reply to retry", nowMs, senderPerson)
            is DirectReplyOutcome.Rejected -> return
        }
        val launchIntent = buildMobilePushLaunchIntent(context, meta.route, intentSecret) ?: return
        val contentIntent = PendingIntent.getActivity(
            context, meta.requestCode, launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val extras = Bundle().apply {
            meta.route.viewerUserId?.let { putString(EXTRA_NOTIFICATION_VIEWER_USER_ID, it) }
            putString(EXTRA_NOTIFICATION_TARGET_ID, meta.route.targetId)
            meta.route.targetKind?.let { putString(EXTRA_NOTIFICATION_TARGET_KIND, it) }
            meta.route.serverId?.let { putString(EXTRA_NOTIFICATION_SERVER_ID, it) }
            if (outcome is DirectReplyOutcome.Sent && outcome.seq != null && outcome.seq > 0L) {
                putLong(EXTRA_NOTIFICATION_SEQ, outcome.seq)
            }
        }
        val builder = NotificationCompat.Builder(context, AlookFirebaseMessagingService.CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_alook_notification)
            .setStyle(style)
            .setAutoCancel(MOBILE_PUSH_NOTIFICATION_AUTO_CANCEL)
            .setOnlyAlertOnce(true)
            .setContentIntent(contentIntent)
            .setGroup(meta.route.targetId)
            .addExtras(extras)
        if (outcome is DirectReplyOutcome.TransientFailure) {
            builder.addAction(buildDirectReplyAction(context, meta, intentSecret))
        }
        notifyIfPermitted(context, meta.notificationTag, meta.requestCode, builder.build())
    }

    private fun executeHttpDirectReply(
        url: String,
        token: String,
        installationId: String,
        bodyJson: String,
    ): DirectReplyHttpResult {
        val conn = URL(url).openConnection() as HttpURLConnection
        return try {
            conn.requestMethod = "POST"
            conn.connectTimeout = DR_TIMEOUT_MS
            conn.readTimeout = DR_TIMEOUT_MS
            conn.instanceFollowRedirects = false
            conn.doOutput = true
            conn.setRequestProperty("Authorization", "Bearer $token")
            conn.setRequestProperty("X-Alook-Push-Installation-Id", installationId)
            conn.setRequestProperty("Content-Type", "application/json")
            conn.setRequestProperty("Accept", "application/json")
            conn.outputStream.use { it.write(bodyJson.toByteArray(Charsets.UTF_8)) }
            val status = conn.responseCode
            val seq = if (status in 200..299) {
                runCatching { MAPPER.readTree(conn.inputStream).path("seq").asLong(-1L).takeIf { it > 0L } }.getOrNull()
            } else {
                null
            }
            DirectReplyHttpResult(status, seq)
        } finally {
            conn.disconnect()
        }
    }

    companion object {
        private val MAPPER = ObjectMapper()
        private val EXECUTOR = Executors.newCachedThreadPool()
    }
}
