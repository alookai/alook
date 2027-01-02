package ai.alook.plugin.mobilepush

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput
import com.fasterxml.jackson.databind.ObjectMapper
import java.io.File
import java.io.InterruptedIOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

internal const val ACTION_DIRECT_REPLY = "ai.alook.plugin.mobilepush.ACTION_DIRECT_REPLY"
internal const val KEY_TEXT_REPLY = "alook_direct_reply_text"
internal const val MAX_DIRECT_REPLY_CHARS = 4000
private const val DR_TIMEOUT_MS = 10_000
internal const val PENDING_DIRECT_REPLY_TELEMETRY_FILENAME = "pending-direct-reply-telemetry.jsonl"
private const val PRODUCTION_ANDROID_PACKAGE = "ai.alook.android"
internal const val MAX_DIRECT_REPLY_TELEMETRY_LINES = 10
internal const val MAX_DIRECT_REPLY_TELEMETRY_BYTES = 8 * 1024
private const val MAX_DIRECT_REPLY_TELEMETRY_DURATION_MS = 86_400_000L
private val DIRECT_REPLY_MAPPER = ObjectMapper()

internal enum class DirectReplyTelemetryCode(val slug: String, val notifOutcome: String) {
    OK("ok", "ok"),
    KEYSTORE_ERROR("keystore_error", "error"),
    TOKEN_MISSING("token_missing", "denied"),
    OWNER_AUTH_REQUIRED("owner_auth_required", "denied"),
    HTTP_401("http_401", "denied"),
    HTTP_403("http_403", "denied"),
    HTTP_4XX("http_4xx", "error"),
    HTTP_5XX("http_5xx", "error"),
    HTTP_OTHER("http_other", "error"),
    NETWORK_TIMEOUT("network_timeout", "timeout"),
    NETWORK_ERROR("network_error", "error"),
}

internal object DirectReplyTelemetryQueue {
    private val QUEUE_LOCK = Any()
    private val TMP_SEQ = AtomicLong(0L)
    private val SEMVER_RE = Regex("^\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]{1,24})?$")
    private val TWO_PART_VER_RE = Regex("^(\\d+\\.\\d+)$")

    internal fun normalizeSemver(raw: String?): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.length > 32) return null
        if (SEMVER_RE.matches(trimmed)) return trimmed
        return TWO_PART_VER_RE.matchEntire(trimmed)?.let { "${it.groupValues[1]}.0" }
    }

    internal fun buildEventJson(
        appVersion: String?,
        code: DirectReplyTelemetryCode,
        durationMs: Long,
    ): String? {
        val version = normalizeSemver(appVersion) ?: return null
        val clampedMs = durationMs.coerceIn(0L, MAX_DIRECT_REPLY_TELEMETRY_DURATION_MS)
        val payload = linkedMapOf<String, Any>(
            "platform" to "android",
            "kind" to "notification_pipeline",
            "appVersion" to version,
            "surface" to "/c",
            "boundary" to "notification_pipeline",
            "name" to "NotificationPipeline",
            "code" to "direct_reply_${code.slug}",
            "message" to "Notification direct_reply: ${code.slug}",
            "state" to linkedMapOf(
                "notifStage" to "direct_reply",
                "notifOutcome" to code.notifOutcome,
                "durationMs" to clampedMs,
            ),
        )
        return runCatching { DIRECT_REPLY_MAPPER.writeValueAsString(payload) }.getOrNull()
    }

    internal fun appendToDir(
        dir: File,
        appVersion: String?,
        code: DirectReplyTelemetryCode,
        durationMs: Long,
    ): Boolean {
        val line = buildEventJson(appVersion, code, durationMs) ?: return false
        if (line.contains('\n') || line.toByteArray(Charsets.UTF_8).size > MAX_DIRECT_REPLY_TELEMETRY_BYTES) {
            return false
        }
        return synchronized(QUEUE_LOCK) {
            runCatching {
                if (!dir.exists()) dir.mkdirs()
                val file = File(dir, PENDING_DIRECT_REPLY_TELEMETRY_FILENAME)
                val kept = if (file.isFile && file.length() <= MAX_DIRECT_REPLY_TELEMETRY_BYTES.toLong()) {
                    file.readText(Charsets.UTF_8).lines()
                        .map(String::trim)
                        .filter { it.startsWith('{') && it.endsWith('}') }
                        .takeLast(MAX_DIRECT_REPLY_TELEMETRY_LINES - 1)
                        .toMutableList()
                } else mutableListOf()
                kept.add(line)
                var bytes = kept.joinToString("\n").toByteArray(Charsets.UTF_8)
                while (bytes.size > MAX_DIRECT_REPLY_TELEMETRY_BYTES && kept.size > 1) {
                    kept.removeAt(0)
                    bytes = kept.joinToString("\n").toByteArray(Charsets.UTF_8)
                }
                if (bytes.size > MAX_DIRECT_REPLY_TELEMETRY_BYTES) return@runCatching false
                val tmp = File(dir, "$PENDING_DIRECT_REPLY_TELEMETRY_FILENAME.tmp.${TMP_SEQ.incrementAndGet()}")
                val renamed = runCatching {
                    tmp.writeBytes(bytes)
                    tmp.renameTo(file)
                }.getOrDefault(false)
                if (!renamed) {
                    runCatching { tmp.delete() }
                    file.writeBytes(bytes)
                }
                true
            }.getOrDefault(false)
        }
    }

    fun recordForContext(context: Context, code: DirectReplyTelemetryCode, durationMs: Long) {
        runCatching {
            val disabled = System.getProperty("alook.disableNativeTelemetry")?.trim()?.lowercase()
            if (disabled == "1" || disabled == "true" || disabled == "yes") return@runCatching
            val isDebuggable = (context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
            if (isDebuggable || context.packageName != PRODUCTION_ANDROID_PACKAGE) return@runCatching
            val version = context.packageManager.getPackageInfo(context.packageName, 0).versionName
            appendToDir(context.filesDir, version, code, durationMs)
        }
    }
}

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
    private val onTelemetry: ((DirectReplyTelemetryCode, Long) -> Unit)? = null,
) {
    private fun emitTelemetry(code: DirectReplyTelemetryCode, startedMs: Long) {
        runCatching {
            val elapsed = (nowMsProvider() - startedMs).coerceAtLeast(0L)
            onTelemetry?.invoke(code, elapsed)
        }
    }

    fun process(input: DirectReplyRequestInput): DirectReplyOutcome {
        val startedMs = nowMsProvider()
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
        val record = when (val tokenRes = tokenStore.readForViewerDetailed(input.viewerUserId)) {
            is DirectReplyTokenReadResult.Found -> tokenRes.record
            is DirectReplyTokenReadResult.KeystoreError -> {
                emitTelemetry(DirectReplyTelemetryCode.KEYSTORE_ERROR, startedMs)
                return DirectReplyOutcome.Unauthorized
            }
            is DirectReplyTokenReadResult.Missing -> {
                emitTelemetry(DirectReplyTelemetryCode.TOKEN_MISSING, startedMs)
                return DirectReplyOutcome.Unauthorized
            }
        }
        val nonce = buildDirectReplyClientNonce(input.notificationId, trimmed)
        val ownerAuth = if (input.requiresOwnerSig) {
            val authStore = ownerDeviceAuthStore
            val viewer = input.viewerUserId
            val signTarget = input.signTarget
            if (authStore == null || viewer == null || signTarget == null) {
                emitTelemetry(DirectReplyTelemetryCode.OWNER_AUTH_REQUIRED, startedMs)
                return DirectReplyOutcome.AppRequired
            }
            val signRes = runCatching {
                authStore.buildSignedDirectReplyAuthDetailed(
                    viewer, trimmed, nonce, signTarget, nowMsProvider(),
                )
            }.getOrElse { DirectReplySignResult.KeystoreError }
            when (signRes) {
                is DirectReplySignResult.Signed -> signRes.auth
                is DirectReplySignResult.KeystoreError -> {
                    emitTelemetry(DirectReplyTelemetryCode.KEYSTORE_ERROR, startedMs)
                    return DirectReplyOutcome.AppRequired
                }
                is DirectReplySignResult.AuthRequired -> {
                    emitTelemetry(DirectReplyTelemetryCode.OWNER_AUTH_REQUIRED, startedMs)
                    return DirectReplyOutcome.AppRequired
                }
            }
        } else null
        val bodyMap = buildMap<String, Any> {
            put("targetId", input.targetId)
            put("content", trimmed)
            put("clientNonce", nonce)
            if (ownerAuth != null) put("ownerMessageAuth", ownerAuth)
        }
        val payload = DIRECT_REPLY_MAPPER.writeValueAsString(bodyMap)
        val url = "${normalizeTrustedApiBaseUrl(record.apiBaseUrl)}/api/community/notifications/direct-reply"
        val res = try {
            postReply(url, record.token, record.installationId, payload)
        } catch (_: InterruptedIOException) {
            emitTelemetry(DirectReplyTelemetryCode.NETWORK_TIMEOUT, startedMs)
            return DirectReplyOutcome.TransientFailure
        } catch (_: Throwable) {
            emitTelemetry(DirectReplyTelemetryCode.NETWORK_ERROR, startedMs)
            return DirectReplyOutcome.TransientFailure
        }
        return when (res.statusCode) {
            200, 201 -> DirectReplyOutcome.Sent(res.seq).also { emitTelemetry(DirectReplyTelemetryCode.OK, startedMs) }
            401, 403 -> {
                if (input.viewerUserId != null) {
                    tokenStore.clearIfOwnerMatches(input.viewerUserId)
                } else {
                    tokenStore.clear()
                }
                val code = if (res.statusCode == 401) {
                    DirectReplyTelemetryCode.HTTP_401
                } else {
                    DirectReplyTelemetryCode.HTTP_403
                }
                emitTelemetry(code, startedMs)
                DirectReplyOutcome.Unauthorized
            }
            428 -> DirectReplyOutcome.AppRequired.also {
                emitTelemetry(DirectReplyTelemetryCode.OWNER_AUTH_REQUIRED, startedMs)
            }
            in 400..499 -> DirectReplyOutcome.TransientFailure.also {
                emitTelemetry(DirectReplyTelemetryCode.HTTP_4XX, startedMs)
            }
            in 500..599 -> DirectReplyOutcome.TransientFailure.also {
                emitTelemetry(DirectReplyTelemetryCode.HTTP_5XX, startedMs)
            }
            else -> DirectReplyOutcome.TransientFailure.also {
                emitTelemetry(DirectReplyTelemetryCode.HTTP_OTHER, startedMs)
            }
        }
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
                    onTelemetry = { code, durationMs ->
                        DirectReplyTelemetryQueue.recordForContext(appContext, code, durationMs)
                    },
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
                runCatching {
                    DIRECT_REPLY_MAPPER.readTree(conn.inputStream).path("seq").asLong(-1L).takeIf { it > 0L }
                }.getOrNull()
            } else {
                null
            }
            DirectReplyHttpResult(status, seq)
        } finally {
            conn.disconnect()
        }
    }

    companion object {
        private val EXECUTOR = Executors.newCachedThreadPool()
    }
}
