package ai.alook.plugin.mobilepush

import android.content.Context
import android.content.SharedPreferences
import java.util.UUID

data class MobilePushRegistrationState(
    val currentToken: String? = null,
    val acknowledgedToken: String? = null,
) {
    fun withCurrentToken(token: String): MobilePushRegistrationState =
        if (token == currentToken) this else copy(currentToken = token)

    fun acknowledge(token: String): MobilePushRegistrationState =
        copy(acknowledgedToken = token)

    fun previousToken(): String? = acknowledgedToken?.takeIf { it != currentToken }
}

class MobilePushStore(
    context: Context,
    private val nowMs: () -> Long = System::currentTimeMillis,
) {
    private val preferences: SharedPreferences = context.getSharedPreferences(
        "alook.mobilePush",
        Context.MODE_PRIVATE,
    )
    private val lock = Any()

    fun installationId(): String = synchronized(lock) {
        preferences.getString(INSTALLATION_ID, null)?.let { return@synchronized it }
        val created = UUID.randomUUID().toString()
        check(preferences.edit().putString(INSTALLATION_ID, created).commit())
        created
    }

    fun registration(): MobilePushRegistrationState = synchronized(lock) {
        MobilePushRegistrationState(
            currentToken = preferences.getString(CURRENT_TOKEN, null),
            acknowledgedToken = preferences.getString(ACKNOWLEDGED_TOKEN, null),
        )
    }

    fun updateCurrentToken(token: String): Boolean = synchronized(lock) {
        require(token.length in 16..4096 && token.none { it.isISOControl() })
        val current = registration()
        val next = current.withCurrentToken(token)
        if (next == current) return@synchronized false
        check(preferences.edit().putString(CURRENT_TOKEN, next.currentToken).commit())
        true
    }

    fun acknowledge(token: String): Boolean = synchronized(lock) {
        require(token.length in 16..4096 && token.none { it.isISOControl() })
        val current = registration()
        val next = current.acknowledge(token)
        if (next == current) return@synchronized true
        check(preferences.edit().putString(ACKNOWLEDGED_TOKEN, next.acknowledgedToken).commit())
        true
    }

    fun intentSecret(): String = synchronized(lock) {
        preferences.getString(INTENT_SECRET, null)?.let { return@synchronized it }
        val created = UUID.randomUUID().toString()
        check(preferences.edit().putString(INTENT_SECRET, created).commit())
        created
    }

    fun verifyLaunchIntent(
        packageName: String,
        action: String?,
        providedSecret: String?,
        route: MobilePushRoute,
        componentMatchesLauncher: Boolean = false,
    ): Boolean = synchronized(lock) {
        val secret = preferences.getString(INTENT_SECRET, null).orEmpty()
        mobilePushLaunchIntentAuthorized(
            packageName = packageName,
            action = action,
            expectedSecret = secret,
            providedSecret = providedSecret,
            route = route,
            componentMatchesLauncher = componentMatchesLauncher,
        )
    }

    fun saveActivation(route: MobilePushRoute) = synchronized(lock) {
        val now = nowMs()
        val next = mobilePushPendingQueueEnqueue(readPendingUnlocked(now), route, now)
        writePendingUnlocked(next)
    }

    fun peekActivation(): MobilePushRoute? = synchronized(lock) {
        mobilePushPendingQueuePeekNewest(readPendingUnlocked(nowMs()))
    }

    fun ackActivation(notificationId: String): Boolean = synchronized(lock) {
        val current = readPendingUnlocked(nowMs())
        val next = mobilePushPendingQueueAck(current, notificationId)
        if (next.size == current.size) return@synchronized false
        writePendingUnlocked(next)
        true
    }

    fun clearViewerPending(viewerUserId: String) = synchronized(lock) {
        val now = nowMs()
        val current = readPendingUnlocked(now)
        val next = mobilePushPendingQueueClearViewer(current, viewerUserId)
        if (next.size != current.size) {
            writePendingUnlocked(next)
        }
        val ledger = readDismissalLedgerUnlocked(now)
        val nextLedger = pushDismissalLedgerClearViewer(ledger, viewerUserId)
        if (nextLedger.size != ledger.size) {
            writeDismissalLedgerUnlocked(nextLedger)
        }
    }

    fun recordDismissal(dismissal: MobilePushDismissal) = synchronized(lock) {
        val now = nowMs()
        val current = readDismissalLedgerUnlocked(now)
        val next = pushDismissalLedgerRecord(current, dismissal, now)
        if (next != current) {
            writeDismissalLedgerUnlocked(next)
        }
    }

    fun shouldSuppressAlert(route: MobilePushRoute): Boolean = synchronized(lock) {
        val now = nowMs()
        pushDismissalLedgerShouldSuppressAlert(readDismissalLedgerUnlocked(now), route, now)
    }

    private fun readDismissalLedgerUnlocked(now: Long): List<PushDismissalLedgerEntry> {
        val decoded = pushDismissalLedgerDecode(
            preferences.getString(DISMISSAL_LEDGER, null),
            now,
        )
        if (decoded.pruned) {
            writeDismissalLedgerUnlocked(decoded.live)
        }
        return decoded.live
    }

    private fun writeDismissalLedgerUnlocked(entries: List<PushDismissalLedgerEntry>) {
        val editor = preferences.edit()
        if (entries.isEmpty()) {
            editor.remove(DISMISSAL_LEDGER)
        } else {
            editor.putString(DISMISSAL_LEDGER, pushDismissalLedgerEncode(entries))
        }
        check(editor.commit())
    }

    private fun readPendingUnlocked(now: Long): List<PendingMobilePushActivation> {
        val decoded = mobilePushPendingQueueDecode(
            preferences.getString(PENDING_ACTIVATIONS, null),
            now,
        )
        val hasLegacyScalar = preferences.contains(PENDING_NOTIFICATION_ID)
            || preferences.contains(PENDING_MESSAGE_ID)
            || preferences.contains(PENDING_TARGET_ID)
            || preferences.contains(PENDING_VIEWER_USER_ID)
        if (decoded.pruned || hasLegacyScalar) {
            writePendingUnlocked(decoded.live)
        }
        return decoded.live
    }

    private fun writePendingUnlocked(entries: List<PendingMobilePushActivation>) {
        val editor = preferences.edit()
            .remove(PENDING_NOTIFICATION_ID)
            .remove(PENDING_MESSAGE_ID)
            .remove(PENDING_TARGET_ID)
            .remove(PENDING_VIEWER_USER_ID)
        if (entries.isEmpty()) {
            editor.remove(PENDING_ACTIVATIONS)
        } else {
            editor.putString(PENDING_ACTIVATIONS, mobilePushPendingQueueEncode(entries))
        }
        check(editor.commit())
    }

    companion object {
        private const val INSTALLATION_ID = "installationId"
        private const val INTENT_SECRET = "intentSecret"
        private const val CURRENT_TOKEN = "currentToken"
        private const val ACKNOWLEDGED_TOKEN = "acknowledgedToken"
        private const val PENDING_ACTIVATIONS = "pendingActivations"
        private const val DISMISSAL_LEDGER = "dismissalLedger"
        private const val PENDING_NOTIFICATION_ID = "pendingNotificationId"
        private const val PENDING_MESSAGE_ID = "pendingMessageId"
        private const val PENDING_TARGET_ID = "pendingTargetId"
        private const val PENDING_VIEWER_USER_ID = "pendingViewerUserId"
    }
}
