package ai.alook.plugin.mobilepush

import android.Manifest
import android.app.Activity
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Base64
import android.view.HapticFeedbackConstants
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationManagerCompat
import androidx.lifecycle.Lifecycle
import app.tauri.PermissionState
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.google.firebase.messaging.FirebaseMessaging
import java.lang.ref.WeakReference
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

@InvokeArg
class AcknowledgeRegistrationArgs {
    lateinit var providerToken: String
}

@InvokeArg
class AckActivationArgs {
    lateinit var notificationId: String
}

@InvokeArg
class DismissNotificationArgs {
    lateinit var notificationId: String
}

@InvokeArg
class DismissConversationArgs {
    lateinit var viewerUserId: String
    lateinit var targetId: String
}

@InvokeArg
class ClearViewerArgs {
    lateinit var viewerUserId: String
}

@InvokeArg
class MobilePushListenArgs {
    lateinit var channel: Channel
}

@InvokeArg
class MobilePushUnlistenArgs {
    var registrationId: Long = 0
}

@InvokeArg
class SetBadgeCountArgs {
    var count: Int = 0
    var hasUnread: Boolean = false
}

@InvokeArg
class TriggerHapticArgs {
    var style: String = ""
}

@InvokeArg
class SetDirectReplyTokenArgs {
    var token: String? = null
    var ownerUserId: String? = null
    var apiBaseUrl: String? = null
}

@InvokeArg
class SyncLiveStatusArgs {
    var viewerUserId: String = ""
    var snapshotJson: String = ""
}

@InvokeArg
class CacheLiveStatusAvatarArgs {
    var viewerUserId: String = ""
    var avatarUrl: String = ""
    var dataBase64: String = ""
}

@InvokeArg
class OwnerDeviceAuthArgs {
    var action: String = ""
    var ownerUserId: String? = null
    var deviceLabel: String? = null
    var ownerHandle: String? = null
    var create: Boolean = false
    var ownerRootPubKey: String? = null
    var certJson: String? = null
    var minRevocationRev: Long = 0L
    var signingInput: String? = null
    var certOnly: Boolean = false
}

// HapticFeedbackConstants.CONFIRM (16) and REJECT (17) were added in API 30 (Android 11).
private const val MOBILE_PUSH_HAPTIC_CONFIRM_API30 = 16
private const val MOBILE_PUSH_HAPTIC_REJECT_API30 = 17

internal fun mobilePushAndroidHapticConstant(
    style: String,
    sdkInt: Int,
): Int? = when (style) {
    "light" -> HapticFeedbackConstants.KEYBOARD_TAP
    "medium" -> HapticFeedbackConstants.LONG_PRESS
    "selection" -> HapticFeedbackConstants.CLOCK_TICK
    "success" -> if (sdkInt >= Build.VERSION_CODES.R) {
        MOBILE_PUSH_HAPTIC_CONFIRM_API30
    } else {
        HapticFeedbackConstants.CONTEXT_CLICK
    }
    "warning", "error" -> if (sdkInt >= Build.VERSION_CODES.R) {
        MOBILE_PUSH_HAPTIC_REJECT_API30
    } else {
        HapticFeedbackConstants.LONG_PRESS
    }
    else -> null
}

internal fun mobilePushShouldClearAndroidNotificationsForBadge(
    count: Int,
    hasUnread: Boolean,
): Boolean = count <= 0 && !hasUnread

internal fun mobilePushNotificationMatchesMessageBadgeClear(
    sdkInt: Int,
    channelId: String?,
    targetChannelId: String,
    hasAlookTargetExtra: Boolean,
    tag: String? = null,
): Boolean = if (sdkInt >= Build.VERSION_CODES.O) {
    channelId == targetChannelId || mobilePushNotificationTagIsSummary(tag)
} else {
    hasAlookTargetExtra || mobilePushNotificationTagIsSummary(tag)
}

internal fun mobilePushPermissionState(
    notificationsEnabled: Boolean,
    declaredState: String?,
): String = when {
    notificationsEnabled -> "granted"
    declaredState == PermissionState.PROMPT.toString() ||
        declaredState == PermissionState.PROMPT_WITH_RATIONALE.toString() -> "prompt"
    else -> "denied"
}

@TauriPlugin(
    permissions = [
        Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "permissionState"),
    ],
)
class MobilePushPlugin(private val activity: Activity) : Plugin(activity) {
    private val store = MobilePushStore(activity.applicationContext)
    private val directReplyStore = DirectReplyTokenStore(activity.applicationContext)
    private val ownerDeviceStore = OwnerDeviceAuthStore(activity.applicationContext)
    private val mainHandler = Handler(Looper.getMainLooper())
    private val listenerLock = Any()
    private var listener: Channel? = null
    @Volatile
    private var presentationWebView: WeakReference<WebView>? = null

    override fun load(webView: WebView) {
        super.load(webView)
        presentationWebView = WeakReference(webView)
        instance = WeakReference(this)
        createNotificationChannel(activity)
        intake(activity.intent)
        refreshToken()
    }

    override fun onResume(activity: AppCompatActivity) {
        super.onResume(activity)
        intake(activity.intent)
        refreshToken()
        scheduleSignal()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        activity.intent = intent
        intake(intent)
    }

    @Command
    override fun checkPermissions(invoke: Invoke) {
        resolvePermission(invoke)
    }

    @Command
    override fun requestPermissions(invoke: Invoke) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
            || permissionState() != PermissionState.PROMPT.toString()
        ) {
            resolvePermission(invoke)
        } else {
            requestPermissionForAlias("permissionState", invoke, "permissionCallback")
        }
    }

    @PermissionCallback
    private fun permissionCallback(invoke: Invoke) {
        resolvePermission(invoke)
    }

    @Command
    fun snapshot(invoke: Invoke) {
        refreshToken()
        try {
            val registration = store.registration()
            val capabilities = JSArray().apply {
                put("direct_reply_android")
                if (runCatching { ownerDeviceStore.hasAnyCert() }.getOrDefault(false)) {
                    put("direct_reply_signed_android")
                }
                put("live_updates_android")
            }
            val promotedEnabled = if (Build.VERSION.SDK_INT >= 36) {
                activity.getSystemService(NotificationManager::class.java)
                    ?.canPostPromotedNotifications() == true
            } else {
                false
            }
            val response = JSObject()
            response.put("installationId", store.installationId())
            response.put("platform", "android")
            response.put("providerEnvironment", "production")
            response.put("providerToken", registration.currentToken)
            response.put("previousProviderToken", registration.previousToken())
            response.put("appVersion", appVersion())
            response.put("capabilities", capabilities)
            response.put("promotedNotificationsEnabled", promotedEnabled)
            invoke.resolve(response)
        } catch (_: Exception) {
            invoke.reject("Native push storage is unavailable", "store_unavailable")
        }
    }

    @Command
    fun acknowledgeRegistration(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(AcknowledgeRegistrationArgs::class.java)
        } catch (_: Exception) {
            invoke.reject("Registration acknowledgement is invalid", "invalid_request")
            return
        }
        try {
            if (!store.acknowledge(args.providerToken)) {
                invoke.reject("Registration token changed", "stale_token")
                return
            }
            invoke.resolve()
        } catch (_: Exception) {
            invoke.reject("Native push storage is unavailable", "store_unavailable")
        }
    }

    @Command
    fun peekActivation(invoke: Invoke) {
        try {
            val route = store.peekActivation()
            if (route == null) {
                invoke.resolve()
                return
            }
            val response = JSObject()
            response.put("notificationId", route.notificationId)
            response.put("messageId", route.messageId)
            response.put("targetId", route.targetId)
            if (route.viewerUserId != null) {
                response.put("viewerUserId", route.viewerUserId)
            }
            if (route.targetKind != null) {
                response.put("targetKind", route.targetKind)
            }
            if (route.serverId != null) {
                response.put("serverId", route.serverId)
            }
            if (route.seq != null) {
                response.put("seq", route.seq)
            }
            if (route.deepLinkPath != null) {
                response.put("deepLinkPath", route.deepLinkPath)
            }
            invoke.resolve(response)
        } catch (_: Exception) {
            invoke.reject("Native push storage is unavailable", "store_unavailable")
        }
    }

    @Command
    fun ackActivation(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(AckActivationArgs::class.java)
        } catch (_: Exception) {
            invoke.reject("Notification acknowledgement is invalid", "invalid_request")
            return
        }
        if (MobilePushRoute.create(args.notificationId, "message", "target") == null) {
            invoke.reject("Notification acknowledgement is invalid", "invalid_request")
            return
        }
        try {
            store.ackActivation(args.notificationId)
            invoke.resolve()
        } catch (_: Exception) {
            invoke.reject("Native push storage is unavailable", "store_unavailable")
        }
    }

    @Command
    fun dismissNotification(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(DismissNotificationArgs::class.java)
        } catch (_: Exception) {
            invoke.reject("Notification dismissal is invalid", "invalid_request")
            return
        }
        if (MobilePushRoute.create(args.notificationId, "message", "target") == null) {
            invoke.reject("Notification dismissal is invalid", "invalid_request")
            return
        }
        val manager = activity.getSystemService(NotificationManager::class.java)
        if (manager == null) {
            invoke.reject("Notification manager is unavailable", "notification_unavailable")
            return
        }
        val intentSecret = runCatching { store.intentSecret() }.getOrNull()
        val affectedViewers = mutableSetOf<String?>()
        for (active in manager.activeNotifications) {
            if (mobilePushNotificationTagMatchesNotification(active.tag, args.notificationId)) {
                manager.cancel(active.tag, active.id)
                (parseAnyMobilePushNotificationTag(active.tag) as? ParsedMobilePushTag.MessageV2)
                    ?.let { affectedViewers += it.viewerUserId }
                continue
            }
            val parsed = parseAnyMobilePushNotificationTag(active.tag)
            if (parsed !is ParsedMobilePushTag.Conversation) continue
            val stacked = decodeStackedPushMessages(
                active.notification.extras?.getString(EXTRA_NOTIFICATION_STACKED_MESSAGES),
            )
            val remaining = pruneStackedMessagesByNotificationId(stacked, args.notificationId)
            if (remaining.size == stacked.size) continue
            val viewer = parsed.viewerUserId.takeIf { it != MOBILE_PUSH_ANON_VIEWER }
            affectedViewers += viewer
            if (remaining.isEmpty() || intentSecret == null
                || !repostPrunedConversationNotification(activity.applicationContext, active, remaining, intentSecret)
            ) {
                manager.cancel(active.tag, active.id)
            }
        }
        affectedViewers.forEach { reconcileAccountNotificationSummary(activity.applicationContext, it) }
        invoke.resolve()
    }

    @Command
    fun dismissConversation(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(DismissConversationArgs::class.java)
        } catch (_: Exception) {
            invoke.reject("Conversation dismissal is invalid", "invalid_request")
            return
        }
        if (!validMobilePushTargetId(args.viewerUserId)
            || !validMobilePushTargetId(args.targetId)
        ) {
            invoke.reject("Conversation dismissal is invalid", "invalid_request")
            return
        }
        dismissMatchingNotifications(invoke, reconcileViewer = args.viewerUserId) { tag ->
            mobilePushNotificationTagMatchesConversation(tag, args.viewerUserId, args.targetId)
        }
    }

    @Command
    fun clearViewer(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(ClearViewerArgs::class.java)
        } catch (_: Exception) {
            invoke.reject("Viewer notification clear is invalid", "invalid_request")
            return
        }
        if (!validMobilePushTargetId(args.viewerUserId)) {
            invoke.reject("Viewer notification clear is invalid", "invalid_request")
            return
        }
        runCatching { store.clearViewerPending(args.viewerUserId) }
        runCatching { directReplyStore.clearIfOwnerMatches(args.viewerUserId) }
        runCatching { MobileLiveAvatarCache(activity.applicationContext).clearAll() }
        runCatching { MobileLiveStatusNotifier.cancel(activity.applicationContext) }
        dismissMatchingNotifications(invoke) { tag ->
            mobilePushNotificationTagMatchesViewer(tag, args.viewerUserId)
        }
    }

    private fun dismissMatchingNotifications(
        invoke: Invoke,
        reconcileViewer: String? = null,
        matches: (String?) -> Boolean,
    ) {
        val manager = activity.getSystemService(NotificationManager::class.java)
        if (manager == null) {
            invoke.reject("Notification manager is unavailable", "notification_unavailable")
            return
        }
        manager.activeNotifications.filter { matches(it.tag) }
            .forEach { manager.cancel(it.tag, it.id) }
        reconcileViewer?.let { reconcileAccountNotificationSummary(activity.applicationContext, it) }
        invoke.resolve()
    }

    @Command
    fun listen(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(MobilePushListenArgs::class.java)
        } catch (_: Exception) {
            invoke.reject("Notification listener is invalid", "invalid_request")
            return
        }
        synchronized(listenerLock) {
            listener = args.channel
        }
        invoke.resolveObject(args.channel.id)
    }

    @Command
    fun unlisten(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(MobilePushUnlistenArgs::class.java)
        } catch (_: Exception) {
            invoke.reject("Notification listener is invalid", "invalid_request")
            return
        }
        synchronized(listenerLock) {
            if (listener?.id == args.registrationId) listener = null
        }
        invoke.resolve()
    }

    @Command
    fun retireListener(invoke: Invoke) {
        synchronized(listenerLock) {
            listener = null
        }
        invoke.resolve()
    }

    @Command
    fun setBadgeCount(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(SetBadgeCountArgs::class.java)
        } catch (_: Exception) {
            invoke.reject("Unread badge update is invalid", "invalid_request")
            return
        }
        if (mobilePushShouldClearAndroidNotificationsForBadge(args.count, args.hasUnread)) {
            val manager = activity.getSystemService(NotificationManager::class.java)
            if (manager != null) {
                manager.activeNotifications
                    .filter {
                        val channelId = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                            it.notification.channelId
                        } else {
                            null
                        }
                        val hasAlookTargetExtra = !it.notification.extras
                            ?.getString(EXTRA_NOTIFICATION_TARGET_ID)
                            .isNullOrEmpty()
                        mobilePushNotificationMatchesMessageBadgeClear(
                            sdkInt = Build.VERSION.SDK_INT,
                            channelId = channelId,
                            targetChannelId = AlookFirebaseMessagingService.CHANNEL_ID,
                            hasAlookTargetExtra = hasAlookTargetExtra,
                            tag = it.tag,
                        )
                    }
                    .forEach { manager.cancel(it.tag, it.id) }
            }
        }
        invoke.resolve()
    }

    @Command
    fun triggerHaptic(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(TriggerHapticArgs::class.java)
        } catch (_: Exception) {
            invoke.reject("Haptic style is invalid", "invalid_request")
            return
        }
        val feedbackConstant = mobilePushAndroidHapticConstant(args.style, Build.VERSION.SDK_INT)
        if (feedbackConstant == null) {
            invoke.reject("Haptic style is invalid", "invalid_request")
            return
        }
        if (activity.isDestroyed || activity.isFinishing) {
            invoke.resolve()
            return
        }
        activity.runOnUiThread {
            try {
                if (!activity.isDestroyed && !activity.isFinishing) {
                    val targetView = presentationWebView?.get() ?: activity.window?.decorView
                    targetView?.performHapticFeedback(feedbackConstant)
                }
            } catch (_: Exception) {
                // Best-effort tactile feedback only.
            } finally {
                invoke.resolve()
            }
        }
    }

    @Command
    fun setDirectReplyToken(invoke: Invoke) {
        val args = runCatching { invoke.parseArgs(SetDirectReplyTokenArgs::class.java) }.getOrNull()
            ?: return invoke.reject("Direct reply token payload is invalid", "invalid_request")
        val token = args.token ?: run {
            runCatching { directReplyStore.clear() }
            return invoke.resolve()
        }
        val owner = args.ownerUserId?.takeIf { it.isNotEmpty() }
        if (!validDirectReplyToken(token) || (owner != null && !validMobilePushTargetId(owner))) {
            return invoke.reject("Direct reply token payload is invalid", "invalid_request")
        }
        val saved = runCatching {
            val baseUrl = normalizeTrustedApiBaseUrl(args.apiBaseUrl)
            directReplyStore.save(DirectReplyRecord(token, owner, store.installationId(), baseUrl))
        }.getOrDefault(false)
        if (!saved) invoke.reject("Direct reply storage is unavailable", "store_unavailable") else invoke.resolve()
    }

    @Command
    fun syncLiveStatus(invoke: Invoke) {
        val args = runCatching { invoke.parseArgs(SyncLiveStatusArgs::class.java) }.getOrNull()
            ?: return invoke.reject("Live status payload is invalid", "invalid_request")
        val viewer = args.viewerUserId.takeIf { it.isNotEmpty() }
        if (viewer != null && !validMobilePushTargetId(viewer)) {
            return invoke.reject("Live status viewer is invalid", "invalid_request")
        }
        runCatching {
            MobileLiveStatusNotifier.applySnapshotJson(activity.applicationContext, viewer, args.snapshotJson)
        }
        invoke.resolve()
    }

    @Command
    fun cacheLiveStatusAvatar(invoke: Invoke) {
        val args = runCatching { invoke.parseArgs(CacheLiveStatusAvatarArgs::class.java) }.getOrNull()
        val rawBytes = args?.let { runCatching { Base64.decode(it.dataBase64, Base64.DEFAULT) }.getOrNull() }
        if (args == null || !validMobilePushTargetId(args.viewerUserId)
            || normalizeLiveAvatarUrl(args.avatarUrl) == null
            || rawBytes == null || rawBytes.size !in 1..LIVE_AVATAR_MAX_FILE_BYTES
        ) {
            return invoke.reject("Live status avatar payload is invalid", "invalid_request")
        }
        runCatching {
            if (MobileLiveAvatarCache(activity.applicationContext)
                    .storeEncodedBytes(args.viewerUserId, args.avatarUrl, rawBytes)
            ) {
                AlookHomeWidgetUpdater.updateAll(activity.applicationContext)
            }
        }
        invoke.resolve()
    }

    @Command
    fun openLiveStatusSettings(invoke: Invoke) {
        if (activity.isDestroyed || activity.isFinishing) return invoke.resolve()
        activity.runOnUiThread {
            try {
                if (activity.isDestroyed || activity.isFinishing) return@runOnUiThread
                val primary = settingsIntentFor(
                    if (Build.VERSION.SDK_INT >= 36) Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS else null,
                )
                runCatching { activity.startActivity(primary) }.onFailure {
                    runCatching { activity.startActivity(settingsIntentFor(null)) }
                }
            } finally {
                invoke.resolve()
            }
        }
    }

    @Command
    fun ownerDeviceAuth(invoke: Invoke) {
        val a = runCatching { invoke.parseArgs(OwnerDeviceAuthArgs::class.java) }.getOrNull()
            ?: return invoke.reject("Owner device auth payload is invalid", "invalid_request")
        val uid = a.ownerUserId
        when (a.action) {
            "load" -> if (uid == null) invoke.reject("Owner user id is required", "invalid_request") else {
                val hadCert = runCatching { ownerDeviceStore.hasAnyCert() }.getOrDefault(false)
                val rec = runCatching {
                    ownerDeviceStore.loadOrCreate(uid, a.deviceLabel, a.ownerHandle, a.create)
                }.getOrNull()
                if (!hadCert && runCatching { ownerDeviceStore.hasAnyCert() }.getOrDefault(false)) {
                    scheduleSignal()
                }
                if (rec != null) invoke.resolve(JSObject(OwnerDeviceAuthStore.toJson(rec))) else invoke.resolve()
            }
            "saveCert" -> {
                val ok = uid != null && a.ownerRootPubKey != null && a.certJson != null && runCatching {
                    ownerDeviceStore.saveCert(
                        uid, a.ownerRootPubKey!!, a.certJson!!, a.minRevocationRev, a.deviceLabel, a.ownerHandle,
                    )
                }.getOrDefault(false)
                if (!ok) return invoke.reject("Owner device cert could not be stored", "store_unavailable")
                scheduleSignal()
                invoke.resolve()
            }
            "sign" -> {
                val sig = if (uid != null && a.signingInput != null) {
                    runCatching { ownerDeviceStore.sign(uid, a.signingInput!!) }.getOrNull()
                } else null
                if (sig == null) invoke.reject("Owner device signing failed", "sign_failed")
                else invoke.resolve(JSObject().put("signature", sig))
            }
            "clear" -> {
                runCatching { ownerDeviceStore.clear(uid, a.certOnly) }
                scheduleSignal()
                invoke.resolve()
            }
            else -> invoke.reject("Unknown owner device action", "invalid_request")
        }
    }

    private fun settingsIntentFor(preferredAction: String?): Intent {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            return Intent(preferredAction ?: Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName)
        }
        return Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = android.net.Uri.fromParts("package", activity.packageName, null)
        }
    }

    private fun resolvePermission(invoke: Invoke) {
        val response = JSObject()
        response.put("permissionState", permissionState())
        invoke.resolve(response)
    }

    private fun permissionState(): String = mobilePushPermissionState(
        NotificationManagerCompat.from(activity).areNotificationsEnabled(),
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            getPermissionState("permissionState")?.toString()
        } else {
            null
        },
    )

    private fun refreshToken() {
        try {
            FirebaseMessaging.getInstance().token.addOnSuccessListener { token ->
                if (runCatching { store.updateCurrentToken(token) }.getOrDefault(false)) {
                    scheduleSignal()
                }
            }
        } catch (_: Exception) {
            return
        }
    }

    private fun intake(intent: Intent?) {
        if (intent == null || mobilePushIntentLaunchedFromHistory(intent.flags)) return
        val seqRaw = intent.getStringExtra("seq")
            ?: if (intent.hasExtra("seq")) {
                intent.getLongExtra("seq", -1L).takeIf { v -> v > 0L }?.toString()
            } else {
                null
            }
        val route = MobilePushRoute.create(
            intent.getStringExtra("notificationId"),
            intent.getStringExtra("messageId"),
            intent.getStringExtra("targetId"),
            intent.getStringExtra("viewerUserId"),
            intent.getStringExtra("serverId"),
            seqRaw,
            intent.getStringExtra("targetKind"),
            intent.getStringExtra("deepLinkPath"),
        ) ?: return
        val secret = intent.getStringExtra(EXTRA_INTENT_SECRET)
        val componentMatchesLauncher = intent.component?.let {
            it.packageName == activity.packageName && it.className == activity.componentName.className
        } == true
        try {
            if (!store.verifyLaunchIntent(
                    activity.packageName,
                    intent.action,
                    secret,
                    route,
                    componentMatchesLauncher,
                )
            ) {
                return
            }
            store.saveActivation(route)
            intent.removeExtra("notificationId")
            intent.removeExtra("messageId")
            intent.removeExtra("targetId")
            intent.removeExtra("viewerUserId")
            intent.removeExtra("targetKind")
            intent.removeExtra("serverId")
            intent.removeExtra("seq")
            intent.removeExtra("deepLinkPath")
            intent.removeExtra(EXTRA_INTENT_SECRET)
            scheduleSignal()
        } catch (_: Exception) {
            return
        }
    }

    private fun shouldSuppressForeground(route: MobilePushRoute): Boolean {
        val isResumed = (activity as? AppCompatActivity)
            ?.lifecycle
            ?.currentState
            ?.isAtLeast(Lifecycle.State.RESUMED) == true
        if (!mobilePushCanEvaluateForegroundPresentation(
                isResumed,
                activity.isFinishing,
                activity.isDestroyed,
            )
        ) {
            return false
        }
        val script = mobilePushPresentationScript(route) ?: return false
        val webView = presentationWebView?.get() ?: return false
        val latch = CountDownLatch(1)
        val suppress = AtomicBoolean(false)
        try {
            activity.runOnUiThread {
                try {
                    webView.evaluateJavascript(script) { result ->
                        suppress.set(mobilePushPresentationResultSuppresses(result))
                        latch.countDown()
                    }
                } catch (_: Exception) {
                    latch.countDown()
                }
            }
            latch.await(500, TimeUnit.MILLISECONDS)
        } catch (_: Exception) {
            return false
        }
        return suppress.get()
    }

    private fun scheduleSignal() {
        mainHandler.post { signal() }
    }

    private fun signal() {
        val current = synchronized(listenerLock) { listener } ?: return
        runCatching { current.send(JSObject()) }
    }

    private fun appVersion(): String? = runCatching {
        activity.packageManager.getPackageInfo(activity.packageName, 0).versionName
    }.getOrNull()

    companion object {
        @Volatile
        private var instance: WeakReference<MobilePushPlugin>? = null

        fun signalCurrent() {
            instance?.get()?.scheduleSignal()
        }

        fun shouldSuppressForeground(route: MobilePushRoute): Boolean =
            instance?.get()?.shouldSuppressForeground(route) ?: false

        fun createNotificationChannel(activity: Activity) {
            createNotificationChannel(activity.applicationContext)
        }

        fun createNotificationChannel(context: android.content.Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val manager = context.getSystemService(NotificationManager::class.java) ?: return
            manager.createNotificationChannel(
                NotificationChannel(
                    AlookFirebaseMessagingService.CHANNEL_ID,
                    context.getString(R.string.alook_channel_messages),
                    NotificationManager.IMPORTANCE_DEFAULT,
                ).apply {
                    setShowBadge(true)
                },
            )
        }
    }
}
