package ai.alook.plugin.mobilepush

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput
import com.fasterxml.jackson.databind.ObjectMapper
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.UUID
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
    val signMeta: DirectReplySignMeta? = null,
)

internal data class DirectReplyRequestInput(
    val notificationId: String,
    val targetId: String,
    val viewerUserId: String?,
    val replyText: String,
    val providedSecret: String?,
    val signTarget: DirectReplySignTarget? = null,
    val requiresOwnerSig: Boolean = false,
)

internal data class DirectReplyHttpResult(val statusCode: Int, val seq: Long? = null)

internal sealed class DirectReplyOutcome {
    data object Rejected : DirectReplyOutcome()
    data class Sent(val seq: Long?) : DirectReplyOutcome()
    data object Unauthorized : DirectReplyOutcome()
    data object AppRequired : DirectReplyOutcome()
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
    val replyLabel = context.getString(R.string.alook_direct_reply_label)
    val remoteInput = RemoteInput.Builder(KEY_TEXT_REPLY).setLabel(replyLabel).build()
    val replyIntent = Intent(context, DirectReplyReceiver::class.java).apply {
        action = ACTION_DIRECT_REPLY
        putExtra(EXTRA_INTENT_SECRET, intentSecret)
        putExtra("notificationId", meta.route.notificationId)
        putExtra("messageId", meta.route.messageId)
        putExtra("targetId", meta.route.targetId)
        meta.route.viewerUserId?.let { putExtra("viewerUserId", it) }
        meta.route.targetKind?.let { putExtra("targetKind", it) }
        meta.route.serverId?.let { putExtra("serverId", it) }
        meta.route.seq?.let { putExtra("seq", it.toString()) }
        putExtra("drSenderName", meta.senderName)
        putExtra("drOriginalBody", meta.originalBody)
        putExtra("drConversationTitle", meta.conversationTitle)
        putExtra("drNotificationTag", meta.notificationTag)
        putExtra("drRequestCode", meta.requestCode)
        meta.signMeta?.let { putExtra("drSignMeta", OwnerDeviceAuthStore.toJson(it)) }
    }
    val pi = PendingIntent.getBroadcast(
        context,
        (meta.requestCode xor 0x5A5A5A5) and Int.MAX_VALUE,
        replyIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
    )
    return NotificationCompat.Action.Builder(R.drawable.ic_alook_notification, replyLabel, pi)
        .addRemoteInput(remoteInput)
        .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_REPLY)
        .setShowsUserInterface(false)
        .setAllowGeneratedReplies(false)
        .build()
}

internal fun applyDirectReplyOutcomeToStackedMessages(
    existing: List<StackedPushMessage>,
    meta: DirectReplyMeta,
    replyText: String,
    selfName: String,
    outcome: DirectReplyOutcome,
    nowMs: Long,
): List<StackedPushMessage> {
    val base = if (existing.isNotEmpty()) {
        existing
    } else if (meta.originalBody.isNotEmpty()) {
        listOf(
            StackedPushMessage(
                notificationId = meta.route.notificationId,
                messageId = meta.route.messageId,
                seq = meta.route.seq,
                senderName = meta.senderName,
                text = meta.originalBody,
                timestampMs = (nowMs - 1_000L).coerceAtLeast(1L),
                isSelf = false,
                signMeta = meta.signMeta,
            ),
        )
    } else {
        emptyList()
    }
    if (outcome is DirectReplyOutcome.AppRequired) {
        return base.map { it.copy(canDirectReply = false) }
    }
    if (outcome !is DirectReplyOutcome.Sent) return base
    val replyNid = UUID.nameUUIDFromBytes(
        "dr:${meta.route.notificationId}:$nowMs:$replyText".toByteArray(Charsets.UTF_8),
    ).toString()
    val replyEntry = StackedPushMessage(
        notificationId = replyNid,
        messageId = "dr_${outcome.seq ?: nowMs}",
        seq = outcome.seq,
        senderId = meta.route.viewerUserId,
        senderName = selfName,
        text = replyText,
        timestampMs = nowMs.coerceAtLeast(1L),
        isSelf = true,
    )
    return mergeStackedPushMessage(base, replyEntry)
}

internal class DirectReplyProcessor(
    private val tokenStore: DirectReplyTokenStore,
    private val expectedSecretProvider: () -> String,
    private val postReply: (String, String, String, String) -> DirectReplyHttpResult,
    private val ownerDeviceAuthStore: OwnerDeviceAuthStore? = null,
    private val nowMsProvider: () -> Long = { System.currentTimeMillis() },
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
        val trimmed = trimJsWhitespace(input.replyText)
        if (trimmed.isEmpty() || trimmed.length > MAX_DIRECT_REPLY_CHARS) {
            return DirectReplyOutcome.Rejected
        }
        val record = tokenStore.readForViewer(input.viewerUserId)
            ?: return DirectReplyOutcome.Unauthorized
        val nonce = buildDirectReplyClientNonce(input.notificationId, trimmed)
        val ownerAuth = if (input.requiresOwnerSig) {
            val authStore = ownerDeviceAuthStore
            val viewer = input.viewerUserId
            val signTarget = input.signTarget
            if (authStore == null || viewer == null || signTarget == null) {
                return DirectReplyOutcome.AppRequired
            }
            runCatching {
                authStore.buildSignedDirectReplyAuth(
                    viewer, trimmed, nonce, signTarget, nowMsProvider(),
                )
            }.getOrNull() ?: return DirectReplyOutcome.AppRequired
        } else null
        val bodyMap = buildMap<String, Any> {
            put("targetId", input.targetId)
            put("content", trimmed)
            put("clientNonce", nonce)
            if (ownerAuth != null) put("ownerMessageAuth", ownerAuth)
        }
        val payload = MAPPER.writeValueAsString(bodyMap)
        val url = "${normalizeTrustedApiBaseUrl(record.apiBaseUrl)}/api/community/notifications/direct-reply"
        val res = runCatching {
            postReply(url, record.token, record.installationId, payload)
        }.getOrNull() ?: return DirectReplyOutcome.TransientFailure
        return when (res.statusCode) {
            200, 201 -> DirectReplyOutcome.Sent(res.seq)
            401, 403 -> {
                if (input.viewerUserId != null) {
                    tokenStore.clearIfOwnerMatches(input.viewerUserId)
                } else {
                    tokenStore.clear()
                }
                DirectReplyOutcome.Unauthorized
            }
            428 -> DirectReplyOutcome.AppRequired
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
            ?.getCharSequence(KEY_TEXT_REPLY)?.toString()?.let(::trimJsWhitespace) ?: return
        val route = MobilePushRoute.create(
            intent.getStringExtra("notificationId"),
            intent.getStringExtra("messageId"),
            intent.getStringExtra("targetId"),
            intent.getStringExtra("viewerUserId"),
            intent.getStringExtra("serverId"),
            intent.getStringExtra("seq"),
            intent.getStringExtra("targetKind"),
        ) ?: return
        val senderName = intent.getStringExtra("drSenderName") ?: "Alook"
        val tag = intent.getStringExtra("drNotificationTag")
            ?: mobilePushConversationNotificationTag(route.viewerUserId, route.targetId)
        val reqCode = intent.getIntExtra(
            "drRequestCode",
            mobilePushConversationNotificationId(route.viewerUserId, route.targetId),
        )
        val meta = DirectReplyMeta(
            route, senderName, intent.getStringExtra("drOriginalBody") ?: "",
            intent.getStringExtra("drConversationTitle") ?: senderName, tag, reqCode,
            OwnerDeviceAuthStore.parseSignMeta(intent.getStringExtra("drSignMeta")),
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
                    ownerDeviceAuthStore = OwnerDeviceAuthStore(appContext),
                )
                val req = DirectReplyRequestInput(
                    route.notificationId, route.targetId, route.viewerUserId, replyText, providedSecret,
                    meta.signMeta?.toSignTarget(meta.senderName, meta.conversationTitle),
                    meta.signMeta?.requiresOwnerSig == true,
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
        if (outcome is DirectReplyOutcome.Rejected) return
        val selfName = context.getString(R.string.alook_push_self_name)
        val manager = context.getSystemService(NotificationManager::class.java)
        val active = manager?.activeNotifications?.firstOrNull {
            it.tag == meta.notificationTag && it.id == meta.requestCode
        }
        val existing = extractExistingStackedMessages(active, meta.route, selfName)
        val updatedEntries = applyDirectReplyOutcomeToStackedMessages(
            existing = existing,
            meta = meta,
            replyText = replyText,
            selfName = selfName,
            outcome = outcome,
            nowMs = nowMs,
        )
        val transientNotice = when (outcome) {
            is DirectReplyOutcome.Sent -> null
            is DirectReplyOutcome.Unauthorized -> context.getString(R.string.alook_direct_reply_sign_in)
            is DirectReplyOutcome.AppRequired -> context.getString(R.string.alook_direct_reply_open_app)
            is DirectReplyOutcome.TransientFailure -> context.getString(R.string.alook_direct_reply_retry)
            is DirectReplyOutcome.Rejected -> return
        }
        val updatedRoute = if (outcome is DirectReplyOutcome.Sent && outcome.seq != null && outcome.seq > 0L) {
            meta.route.copy(seq = maxOf(meta.route.seq ?: 0L, outcome.seq))
        } else {
            meta.route
        }
        val icons = active?.let { extractCachedSenderIcons(it.notification) } ?: emptyMap()
        val keepReplyAction = outcome is DirectReplyOutcome.Sent || outcome is DirectReplyOutcome.TransientFailure
        val entriesForBuild = updatedEntries.ifEmpty {
            listOf(
                StackedPushMessage(
                    notificationId = updatedRoute.notificationId,
                    messageId = updatedRoute.messageId,
                    seq = updatedRoute.seq,
                    senderName = meta.senderName,
                    text = meta.originalBody.ifEmpty { context.getString(R.string.alook_push_fallback_body) },
                    timestampMs = (nowMs - 1_000L).coerceAtLeast(1L),
                    isSelf = false,
                    canDirectReply = if (outcome is DirectReplyOutcome.AppRequired) false else null,
                    signMeta = meta.signMeta,
                ),
            )
        }
        val rebuilt = buildConversationNotification(
            context = context,
            route = updatedRoute,
            conversationTitle = meta.conversationTitle,
            entries = entriesForBuild,
            intentSecret = intentSecret,
            canDirectReply = keepReplyAction,
            senderIcons = icons,
            silent = true,
            transientNotice = transientNotice,
            transientNoticeTimeMs = nowMs,
        ) ?: return
        notifyIfPermitted(context, meta.notificationTag, meta.requestCode, rebuilt)
        reconcileAccountNotificationSummary(context, meta.route.viewerUserId)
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
