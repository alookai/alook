package ai.alook.plugin.mobilepush

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.core.content.edit
import com.fasterxml.jackson.databind.ObjectMapper
import java.net.URI
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal const val DEFAULT_ALOOK_API_BASE_URL = "https://alook.ai"
private val DIRECT_REPLY_TOKEN_REGEX = Regex("^adr_[0-9a-f]{64}$")

internal data class DirectReplyRecord(
    val token: String,
    val ownerUserId: String?,
    val installationId: String,
    val apiBaseUrl: String,
)

internal fun validDirectReplyToken(value: String?): Boolean =
    value != null && DIRECT_REPLY_TOKEN_REGEX.matches(value)

internal fun normalizeTrustedApiBaseUrl(raw: String?): String {
    if (raw.isNullOrBlank()) return DEFAULT_ALOOK_API_BASE_URL
    val uri = runCatching { URI(raw.trim()) }.getOrNull() ?: return DEFAULT_ALOOK_API_BASE_URL
    val host = uri.host?.lowercase() ?: return DEFAULT_ALOOK_API_BASE_URL
    if (uri.scheme?.lowercase() != "https" || uri.userInfo != null) return DEFAULT_ALOOK_API_BASE_URL
    if (host != "alook.ai" && !host.endsWith(".alook.ai")) return DEFAULT_ALOOK_API_BASE_URL
    val port = if (uri.port in 1..65535 && uri.port != 443) ":${uri.port}" else ""
    return "https://$host$port"
}

internal interface DirectReplyCipherBridge {
    fun encrypt(plaintext: ByteArray): Pair<ByteArray, ByteArray>
    fun decrypt(iv: ByteArray, ciphertext: ByteArray): ByteArray
}

internal class AndroidKeyStoreDirectReplyCipher(private val alias: String = "alook_direct_reply_v1") :
    DirectReplyCipherBridge {
    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(alias, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(
                alias,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return gen.generateKey()
    }

    override fun encrypt(plaintext: ByteArray): Pair<ByteArray, ByteArray> {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        return cipher.iv to cipher.doFinal(plaintext)
    }

    override fun decrypt(iv: ByteArray, ciphertext: ByteArray): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv))
        return cipher.doFinal(ciphertext)
    }
}

internal interface KeyValueStorage {
    fun getString(key: String): String?
    fun putString(key: String, value: String): Boolean
    fun remove(key: String): Boolean
}

internal class SharedPrefsKeyValueStorage(private val prefs: SharedPreferences) : KeyValueStorage {
    override fun getString(key: String): String? = prefs.getString(key, null)
    override fun putString(key: String, value: String): Boolean {
        prefs.edit(commit = true) { putString(key, value) }
        return true
    }
    override fun remove(key: String): Boolean {
        prefs.edit(commit = true) { remove(key) }
        return true
    }
}

internal class DirectReplyTokenStore(
    private val storage: KeyValueStorage,
    private val cipher: DirectReplyCipherBridge,
    private val base64Encode: (ByteArray) -> String = { Base64.encodeToString(it, Base64.NO_WRAP) },
    private val base64Decode: (String) -> ByteArray = { Base64.decode(it, Base64.NO_WRAP) },
) {
    private val lock = Any()

    constructor(context: Context) : this(
        storage = SharedPrefsKeyValueStorage(
            context.getSharedPreferences("alook.mobilePush.directReply", Context.MODE_PRIVATE),
        ),
        cipher = AndroidKeyStoreDirectReplyCipher(),
    )

    fun save(record: DirectReplyRecord): Boolean = synchronized(lock) {
        if (!validDirectReplyToken(record.token) || record.installationId.isBlank()) return@synchronized false
        if (record.ownerUserId != null && !validMobilePushTargetId(record.ownerUserId)) {
            return@synchronized false
        }
        val payload = MAPPER.writeValueAsBytes(
            mapOf(
                "token" to record.token,
                "ownerUserId" to record.ownerUserId,
                "installationId" to record.installationId,
                "apiBaseUrl" to normalizeTrustedApiBaseUrl(record.apiBaseUrl),
            ),
        )
        runCatching {
            val (iv, ct) = cipher.encrypt(payload)
            storage.putString(KEY_RECORD, "${base64Encode(iv)}.${base64Encode(ct)}")
        }.getOrDefault(false)
    }

    fun read(): DirectReplyRecord? = synchronized(lock) {
        val blob = storage.getString(KEY_RECORD) ?: return@synchronized null
        val dot = blob.indexOf('.')
        if (dot <= 0 || dot != blob.lastIndexOf('.')) {
            storage.remove(KEY_RECORD)
            return@synchronized null
        }
        val decoded = runCatching {
            val iv = base64Decode(blob.substring(0, dot))
            val ct = base64Decode(blob.substring(dot + 1))
            MAPPER.readTree(cipher.decrypt(iv, ct))
        }.getOrNull()?.takeIf { it.isObject } ?: run {
            storage.remove(KEY_RECORD)
            return@synchronized null
        }
        val token = decoded.path("token").asText("")
        val owner = decoded.get("ownerUserId")?.takeIf { !it.isNull }?.asText("")?.takeIf { it.isNotEmpty() }
        val instId = decoded.path("installationId").asText("")
        if (!validDirectReplyToken(token) || instId.isBlank()
            || (owner != null && !validMobilePushTargetId(owner))
        ) {
            storage.remove(KEY_RECORD)
            return@synchronized null
        }
        DirectReplyRecord(token, owner, instId, normalizeTrustedApiBaseUrl(decoded.path("apiBaseUrl").asText("")))
    }

    fun readForViewer(viewerUserId: String?): DirectReplyRecord? {
        val record = read() ?: return null
        if (record.ownerUserId != null && record.ownerUserId != viewerUserId) return null
        return record
    }

    fun clear() = synchronized(lock) { storage.remove(KEY_RECORD) }

    fun clearIfOwnerMatches(viewerUserId: String) = synchronized(lock) {
        val existing = read() ?: return@synchronized
        if (existing.ownerUserId == null || existing.ownerUserId == viewerUserId) storage.remove(KEY_RECORD)
    }

    companion object {
        private const val KEY_RECORD = "recordV1"
        private val MAPPER = ObjectMapper()
    }
}
