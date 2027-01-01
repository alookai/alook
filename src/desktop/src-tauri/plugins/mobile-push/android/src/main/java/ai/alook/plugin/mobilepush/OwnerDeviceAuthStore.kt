package ai.alook.plugin.mobilepush

import android.content.Context
import android.util.Base64
import com.fasterxml.jackson.annotation.JsonIgnoreProperties
import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Locale

private val OWNER_PUBKEY_RE = Regex("^[A-Za-z0-9_-]{43}$")
private val OWNER_KEY_ID_RE = Regex("^[A-Za-z0-9_-]{22}$")
private val OWNER_DISC_RE = Regex("^[0-9]{4,}$")
private val SERVER_CONV_REF_RE =
    Regex("^/([^/\\s#]{1,80})#([0-9]{4,})/([^/\\s#]{1,80})(?:/#([1-9]\\d{0,11}))?$")
private val SIGN_DOMAINS = listOf("alook-owner-msg-v1\n", "alook-owner-ctrl-v1\n", "alook-owner-renew-v1\n")
private const val MAX_SIGN_INPUT_BYTES = 16 * 1024
private const val MIN_DM_TRUNC_PREFIX = 64
private const val KEY_PREFIX = "owner_"

@JsonIgnoreProperties(ignoreUnknown = true)
internal data class OwnerDeviceAuthPublic(
    val deviceId: String = "",
    val deviceKeyId: String = "",
    val devicePubKey: String = "",
    val deviceLabel: String = "",
    val ownerUserId: String = "",
    val ownerHandle: String? = null,
    val ownerRootPubKey: String? = null,
    val certJson: String? = null,
    val minRevocationRev: Long = 0L,
)

@JsonIgnoreProperties(ignoreUnknown = true)
private data class OwnerDeviceAuthSecretRecord(
    val seedB64: String = "",
    val pub: OwnerDeviceAuthPublic = OwnerDeviceAuthPublic(),
)

@JsonIgnoreProperties(ignoreUnknown = true)
internal data class DirectReplySignMeta(
    val requiresOwnerSig: Boolean = false,
    val conversationKind: String? = null,
    val conversationRef: String? = null,
    val dmRecipientHandle: String? = null,
    val threadRootSeq: Long? = null,
) {
    fun toSignTarget(sender: String, title: String) =
        DirectReplySignTarget(conversationKind, conversationRef, dmRecipientHandle, threadRootSeq, sender, title)
}

internal data class DirectReplySignTarget(
    val conversationKind: String?,
    val conversationRef: String?,
    val dmRecipientHandle: String?,
    val threadRootSeq: Long?,
    val displayedSenderName: String,
    val displayedTitle: String,
)

internal fun foldAsciiLower(raw: String): String = buildString(raw.length) {
    for (c in raw) append(if (c in 'A'..'Z') (c.code + 32).toChar() else c)
}
private fun isJsWs(c: Char): Boolean = Character.isWhitespace(c) || c == '\u00A0' || c == '\u2007'
    || c == '\u202F' || c == '\uFEFF' || Character.getType(c) == Character.SPACE_SEPARATOR.toInt()
internal fun trimJsWhitespace(raw: String): String {
    var s = 0
    var e = raw.length
    while (s < e && isJsWs(raw[s])) s++
    while (e > s && isJsWs(raw[e - 1])) e--
    return if (s == 0 && e == raw.length) raw else raw.substring(s, e)
}
private fun isInvisibleOrCtrl(c: Char): Boolean {
    if (Character.isISOControl(c)) return true
    val type = Character.getType(c).toByte()
    return type == Character.FORMAT || type == Character.CONTROL || type == Character.SURROGATE
        || type == Character.LINE_SEPARATOR || type == Character.PARAGRAPH_SEPARATOR
        || c == '\u00AD' || c == '\u034F' || c == '\u061C' || c == '\u115F'
        || c == '\u1160' || c == '\u180E' || c == '\u3164' || c == '\uFFA0'
}

internal fun validOwnerHandle(raw: String?): String? {
    val body = raw?.let(::trimJsWhitespace)?.removePrefix("@") ?: return null
    val hashIdx = body.lastIndexOf('#')
    if (hashIdx <= 0) return null
    val name = body.substring(0, hashIdx)
    val disc = body.substring(hashIdx + 1)
    if (!OWNER_DISC_RE.matches(disc) || name.length > 80) return null
    if (name.startsWith(' ') || name.endsWith(' ') || name.contains("  ")) return null
    if (name.any { c -> (c != ' ' && isJsWs(c)) || isInvisibleOrCtrl(c) || c == '/' || c == '@' || c == '#' }) {
        return null
    }
    return body
}
private fun matchesThread(disp: String, base: String) = disp.startsWith("$base · ") && disp.length > base.length + 3
private fun matchesPlainDm(disp: String, exp: String): Boolean {
    if (disp == exp) return true
    val prefix = if (disp.endsWith("…")) trimJsWhitespace(disp.dropLast(1)) else return false
    return prefix.length >= MIN_DM_TRUNC_PREFIX && exp.length > prefix.length && exp.startsWith(prefix)
}

internal fun isDmDisplayConsistentWithRecipient(
    dmRecipientHandle: String, displayedSenderName: String, displayedTitle: String, isThread: Boolean = false,
): Boolean {
    val peer = dmRecipientHandle.lowercase(Locale.ROOT)
    val name = trimJsWhitespace(peer.substringBefore('#'))
    val sender = trimJsWhitespace(displayedSenderName).lowercase(Locale.ROOT)
    val title = trimJsWhitespace(displayedTitle).lowercase(Locale.ROOT)
    if (name.isEmpty() || title.isEmpty() || (sender != name && sender != peer)) return false
    return if (isThread) matchesThread(title, name) || matchesThread(title, peer)
    else matchesPlainDm(title, name) || matchesPlainDm(title, peer)
}

internal fun resolveDirectReplyCanonicalTarget(
    signTarget: DirectReplySignTarget, localOwnerHandle: String?,
): Pair<String, String?>? {
    val kind = signTarget.conversationKind?.trim()?.lowercase(Locale.ROOT) ?: return null
    if (kind == "dm" || kind == "dm_thread") {
        val owner = validOwnerHandle(localOwnerHandle)?.let(::foldAsciiLower) ?: return null
        val peer = validOwnerHandle(signTarget.dmRecipientHandle)?.lowercase(Locale.ROOT) ?: return null
        val isThread = kind == "dm_thread"
        val consistent = isDmDisplayConsistentWithRecipient(
            peer, signTarget.displayedSenderName, signTarget.displayedTitle, isThread,
        )
        if (!consistent) return null
        val suffix = if (isThread) "/#${signTarget.threadRootSeq?.takeIf { it > 0L } ?: return null}" else ""
        return "/.dm/$owner$suffix" to peer
    }
    if (kind != "channel" && kind != "thread") return null
    val ref = signTarget.conversationRef?.trim()?.takeIf { it.length <= 256 } ?: return null
    val m = SERVER_CONV_REF_RE.matchEntire(ref) ?: return null
    val refSeq = m.groupValues[4].takeIf { it.isNotEmpty() }?.toLongOrNull()
    val base = "${m.groupValues[1]} · #${m.groupValues[3]}".lowercase(Locale.ROOT)
    val disp = trimJsWhitespace(signTarget.displayedTitle).lowercase(Locale.ROOT)
    val ok = if (kind == "thread") refSeq != null && refSeq == signTarget.threadRootSeq && matchesThread(disp, base)
    else refSeq == null && signTarget.threadRootSeq == null && disp == base
    return if (ok) ref to null else null
}

private fun certMatchesDevice(c: JsonNode, uid: String, keyId: String, pubKey: String) =
    c.path("ownerUserId").asText("") == uid && c.path("deviceKeyId").asText("") == keyId
        && c.path("devicePubKey").asText("") == pubKey
internal fun certAllowsMessageSend(
    certNode: JsonNode, expectedOwner: String, expectedKeyId: String, expectedPubKey: String, nowMs: Long,
): Boolean {
    if (!certNode.isObject || certNode.path("v").asInt(-1) != 1 || certNode.path("expiresAt").asLong(-1L) <= nowMs
        || !certMatchesDevice(certNode, expectedOwner, expectedKeyId, expectedPubKey)
    ) return false
    val scopes = certNode.get("allowedScopes") ?: return false
    if (scopes.isTextual) return scopes.asText() == "all_delegatable"
    if (!scopes.isArray) return false
    val list = (0 until scopes.size()).mapNotNull { scopes[it]?.takeIf(JsonNode::isTextual)?.asText() }
    return list.isNotEmpty() && !(list.size == 1 && list[0] == "bot:message") && list.contains("message:send")
}

internal sealed class DirectReplySignResult {
    data class Signed(val auth: Map<String, Any>) : DirectReplySignResult()
    data object KeystoreError : DirectReplySignResult()
    data object AuthRequired : DirectReplySignResult()
}

internal class OwnerDeviceAuthStore(
    storage: KeyValueStorage, cipher: DirectReplyCipherBridge,
    base64Encode: (ByteArray) -> String = { Base64.encodeToString(it, Base64.NO_WRAP) },
    base64Decode: (String) -> ByteArray = { Base64.decode(it, Base64.NO_WRAP) },
    private val base64UrlEncode: (ByteArray) -> String = { Base64.encodeToString(it, URL_B64_FLAGS) },
    private val base64UrlDecode: (String) -> ByteArray = { Base64.decode(it, URL_B64_FLAGS) },
    private val rng: SecureRandom = SecureRandom(),
) {
    private val prefs = EncryptedJsonPrefs(storage, cipher, base64Encode, base64Decode, MAPPER)
    constructor(context: Context) : this(
        SharedPrefsKeyValueStorage(context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)),
        AndroidKeyStoreDirectReplyCipher("alook_owner_device_v1"),
    )
    private fun sha256(b: ByteArray) = MessageDigest.getInstance("SHA-256").digest(b)
    private fun sha256Hex(b: ByteArray) = sha256(b).joinToString("") { "%02x".format(it) }
    private fun randB64Url(n: Int) = base64UrlEncode(ByteArray(n).also(rng::nextBytes))
    private fun cleanLabel(s: String?) = s?.trim()?.takeIf { it.isNotEmpty() && it.length <= 120 }
    private fun writeSecret(r: OwnerDeviceAuthSecretRecord) = prefs.writeJson("$KEY_PREFIX${r.pub.ownerUserId}", r)
    private fun decodeSeed(b64: String) = runCatching { base64UrlDecode(b64) }.getOrNull()?.takeIf { it.size == 32 }

    private fun readSecretDetailed(uid: String): Pair<OwnerDeviceAuthSecretRecord?, Boolean> {
        if (!validMobilePushTargetId(uid)) return null to false
        val node = when (val res = prefs.readJsonDetailed("$KEY_PREFIX$uid")) {
            is ReadJsonResult.Found -> res.node
            is ReadJsonResult.KeystoreError -> return null to true
            is ReadJsonResult.Missing -> return null to false
        }
        val rec = runCatching { MAPPER.treeToValue(node, OwnerDeviceAuthSecretRecord::class.java) }.getOrNull()
        val pub = rec?.pub?.copy(
            ownerHandle = validOwnerHandle(rec.pub.ownerHandle),
            ownerRootPubKey = rec.pub.ownerRootPubKey?.takeIf(OWNER_PUBKEY_RE::matches),
            certJson = rec.pub.certJson?.takeIf(String::isNotBlank),
            minRevocationRev = rec.pub.minRevocationRev.coerceAtLeast(0L),
        )
        if (rec == null || pub == null || rec.seedB64.isEmpty() || pub.deviceId.isEmpty()
            || !OWNER_KEY_ID_RE.matches(pub.deviceKeyId) || !OWNER_PUBKEY_RE.matches(pub.devicePubKey)
            || pub.deviceLabel.isEmpty() || pub.ownerUserId != uid
        ) {
            prefs.remove("$KEY_PREFIX$uid")
            return null to false
        }
        return OwnerDeviceAuthSecretRecord(rec.seedB64, pub) to false
    }

    private sealed class DirectReplyCtxResult {
        data class Ready(
            val rec: OwnerDeviceAuthSecretRecord,
            val cert: JsonNode,
            val target: Pair<String, String?>,
        ) : DirectReplyCtxResult()
        data object KeystoreError : DirectReplyCtxResult()
        data object AuthRequired : DirectReplyCtxResult()
    }

    private fun readSecret(uid: String): OwnerDeviceAuthSecretRecord? = readSecretDetailed(uid).first

    private fun resolveDirectReplyCtx(
        uid: String?,
        target: DirectReplySignTarget,
        nowMs: Long,
    ): DirectReplyCtxResult {
        val ownerId = uid ?: return DirectReplyCtxResult.AuthRequired
        val (rec, keystoreErr) = readSecretDetailed(ownerId)
        if (keystoreErr) return DirectReplyCtxResult.KeystoreError
        val secret = rec ?: return DirectReplyCtxResult.AuthRequired
        val cert = secret.pub.certJson?.let { runCatching { MAPPER.readTree(it) }.getOrNull() }
            ?.takeIf { certAllowsMessageSend(it, ownerId, secret.pub.deviceKeyId, secret.pub.devicePubKey, nowMs) }
            ?: return DirectReplyCtxResult.AuthRequired
        val resolved = resolveDirectReplyCanonicalTarget(target, secret.pub.ownerHandle)
            ?: return DirectReplyCtxResult.AuthRequired
        return DirectReplyCtxResult.Ready(secret, cert, resolved)
    }
    fun hasAnyCert(nowMs: Long = System.currentTimeMillis()): Boolean = synchronized(LOCK) {
        prefs.allKeys().any { k ->
            if (!k.startsWith(KEY_PREFIX)) return@any false
            val uid = k.removePrefix(KEY_PREFIX)
            val rec = readSecret(uid) ?: return@any false
            if (rec.pub.ownerRootPubKey.isNullOrBlank() || rec.pub.ownerHandle.isNullOrBlank()) return@any false
            val cert = rec.pub.certJson?.let { runCatching { MAPPER.readTree(it) }.getOrNull() } ?: return@any false
            certAllowsMessageSend(cert, uid, rec.pub.deviceKeyId, rec.pub.devicePubKey, nowMs)
        }
    }
    fun loadOrCreate(uid: String, deviceLabel: String?, ownerHandle: String?, create: Boolean) = synchronized(LOCK) {
        if (!validMobilePushTargetId(uid)) return@synchronized null
        val label = cleanLabel(deviceLabel)
        val handle = validOwnerHandle(ownerHandle)
        readSecret(uid)?.let { ex ->
            val next = ex.pub.copy(
                deviceLabel = label ?: ex.pub.deviceLabel, ownerHandle = handle ?: ex.pub.ownerHandle,
            )
            return@synchronized if (next != ex.pub && writeSecret(ex.copy(pub = next))) next else ex.pub
        }
        if (!create || label == null) return@synchronized null
        val seed = ByteArray(32).also(rng::nextBytes)
        val rawPub = Ed25519.publicKeyFromSeed(seed)
        val pub = OwnerDeviceAuthPublic(
            "dev_${randB64Url(12)}", base64UrlEncode(sha256(rawPub).copyOfRange(0, 16)),
            base64UrlEncode(rawPub), label, uid, handle,
        )
        if (writeSecret(OwnerDeviceAuthSecretRecord(base64UrlEncode(seed), pub))) pub else null
    }
    fun saveCert(
        uid: String, rootPubKey: String, certJson: String, minRev: Long, deviceLabel: String?, ownerHandle: String?,
    ): Boolean = synchronized(LOCK) {
        val ex = if (OWNER_PUBKEY_RE.matches(rootPubKey)) readSecret(uid) else null
        val certNode = ex?.let { runCatching { MAPPER.readTree(certJson) }.getOrNull()?.takeIf(JsonNode::isObject) }
            ?: return@synchronized false
        if (!certMatchesDevice(certNode, uid, ex.pub.deviceKeyId, ex.pub.devicePubKey)) return@synchronized false
        val incRev = minRev.coerceAtLeast(0L)
        val nextRev = if (ex.pub.ownerRootPubKey == rootPubKey) maxOf(ex.pub.minRevocationRev, incRev) else incRev
        writeSecret(ex.copy(pub = ex.pub.copy(
            deviceLabel = cleanLabel(deviceLabel) ?: ex.pub.deviceLabel,
            ownerHandle = validOwnerHandle(ownerHandle) ?: ex.pub.ownerHandle,
            ownerRootPubKey = rootPubKey, certJson = certJson, minRevocationRev = nextRev,
        )))
    }
    fun sign(uid: String, signingInput: String): String? = synchronized(LOCK) {
        if (SIGN_DOMAINS.none(signingInput::startsWith)) return@synchronized null
        val bytes = signingInput.toByteArray(Charsets.UTF_8).takeIf { it.size <= MAX_SIGN_INPUT_BYTES }
            ?: return@synchronized null
        val seed = readSecret(uid)?.let { decodeSeed(it.seedB64) } ?: return@synchronized null
        base64UrlEncode(Ed25519.sign(seed, bytes))
    }
    fun clear(uid: String?, certOnly: Boolean): Boolean = synchronized(LOCK) {
        if (uid == null) return@synchronized prefs.clearAll()
        if (!validMobilePushTargetId(uid)) return@synchronized false
        if (!certOnly) return@synchronized prefs.remove("$KEY_PREFIX$uid")
        val ex = readSecret(uid) ?: return@synchronized true
        writeSecret(ex.copy(pub = ex.pub.copy(ownerRootPubKey = null, certJson = null, minRevocationRev = 0L)))
    }
    fun canSignDirectReply(uid: String?, target: DirectReplySignTarget, nowMs: Long = System.currentTimeMillis()) =
        synchronized(LOCK) { resolveDirectReplyCtx(uid, target, nowMs) is DirectReplyCtxResult.Ready }
    fun buildSignedDirectReplyAuthDetailed(
        ownerUserId: String, content: String, clientMsgId: String,
        signTarget: DirectReplySignTarget, nowMs: Long = System.currentTimeMillis(),
    ): DirectReplySignResult = synchronized(LOCK) {
        val ready = when (val ctx = resolveDirectReplyCtx(ownerUserId, signTarget, nowMs)) {
            is DirectReplyCtxResult.Ready -> ctx
            is DirectReplyCtxResult.KeystoreError -> return@synchronized DirectReplySignResult.KeystoreError
            is DirectReplyCtxResult.AuthRequired -> return@synchronized DirectReplySignResult.AuthRequired
        }
        val (secret, certNode, target) = ready
        val seed = decodeSeed(secret.seedB64) ?: return@synchronized DirectReplySignResult.AuthRequired
        val payloadMap = sortedMapOf<String, Any?>(
            "attachmentIds" to emptyList<String>(), "clientMsgId" to clientMsgId, "conversationRef" to target.first,
            "replyToRef" to null, "senderUserId" to ownerUserId,
            "textHash" to sha256Hex(content.toByteArray(Charsets.UTF_8)), "type" to "message:send",
        ).apply { target.second?.let { put("dmRecipientHandle", it) } }
        val signObj = sortedMapOf<String, Any>(
            "iat" to nowMs, "keyId" to secret.pub.deviceKeyId, "nonce" to randB64Url(16), "ownerUserId" to ownerUserId,
            "payloadHash" to sha256Hex(MAPPER.writeValueAsBytes(payloadMap)), "scope" to "message:send", "v" to 1,
        ).apply { if (secret.pub.minRevocationRev > 0L) put("minRevocationRev", secret.pub.minRevocationRev) }
        val sigInput = ("alook-owner-msg-v1\n" + MAPPER.writeValueAsString(signObj)).toByteArray(Charsets.UTF_8)
        val sig = runCatching { base64UrlEncode(Ed25519.sign(seed, sigInput)) }.getOrNull()
            ?: return@synchronized DirectReplySignResult.KeystoreError
        val env = linkedMapOf<String, Any>(
            "alg" to "ed25519", "pubKey" to secret.pub.devicePubKey, "cert" to certNode, "sig" to sig,
        ).apply { putAll(signObj) }
        DirectReplySignResult.Signed(mapOf("envelope" to env, "clientMsgId" to clientMsgId))
    }

    fun buildSignedDirectReplyAuth(
        ownerUserId: String, content: String, clientMsgId: String,
        signTarget: DirectReplySignTarget, nowMs: Long = System.currentTimeMillis(),
    ): Map<String, Any>? =
        (buildSignedDirectReplyAuthDetailed(ownerUserId, content, clientMsgId, signTarget, nowMs)
            as? DirectReplySignResult.Signed)?.auth
    companion object {
        private const val PREFS_NAME = "alook.mobilePush.ownerDeviceAuth"
        private const val URL_B64_FLAGS = Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP
        private val LOCK = Any()
        private val MAPPER = ObjectMapper()
        fun toJson(value: Any): String = MAPPER.writeValueAsString(value)
        fun parseSignMeta(raw: String?): DirectReplySignMeta? = raw?.takeIf(String::isNotBlank)?.let {
            runCatching { MAPPER.readValue(it, DirectReplySignMeta::class.java) }.getOrNull()
        }
    }
}
