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
    private fun key(): SecretKey = synchronized(KEY_GEN_LOCK) {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(alias, null) as? SecretKey)?.let { return@synchronized it }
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
        gen.generateKey()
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

    companion object {
        private val KEY_GEN_LOCK = Any()
    }
}

internal interface KeyValueStorage {
    fun getString(key: String): String?
    fun putString(key: String, value: String): Boolean
    fun remove(key: String): Boolean
    fun clearAll(): Boolean
    fun allKeys(): Set<String> = emptySet()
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
    override fun clearAll(): Boolean {
        prefs.edit(commit = true) { clear() }
        return true
    }
    override fun allKeys(): Set<String> = prefs.all.keys.toSet()
}

internal sealed class ReadJsonResult {
    data class Found(val node: com.fasterxml.jackson.databind.JsonNode) : ReadJsonResult()
    data object Missing : ReadJsonResult()
    data object KeystoreError : ReadJsonResult()
}

internal sealed class DirectReplyTokenReadResult {
    data class Found(val record: DirectReplyRecord) : DirectReplyTokenReadResult()
    data object Missing : DirectReplyTokenReadResult()
    data object KeystoreError : DirectReplyTokenReadResult()
}

internal class EncryptedJsonPrefs(
    private val storage: KeyValueStorage,
    private val cipher: DirectReplyCipherBridge,
    private val base64Encode: (ByteArray) -> String = { Base64.encodeToString(it, Base64.NO_WRAP) },
    private val base64Decode: (String) -> ByteArray = { Base64.decode(it, Base64.NO_WRAP) },
    private val mapper: ObjectMapper = ObjectMapper(),
) {
    fun writeJson(key: String, value: Any): Boolean = runCatching {
        val (iv, ct) = cipher.encrypt(mapper.writeValueAsBytes(value))
        storage.putString(key, "${base64Encode(iv)}.${base64Encode(ct)}")
    }.getOrDefault(false)

    fun readJsonDetailed(key: String): ReadJsonResult {
        val blob = storage.getString(key) ?: return ReadJsonResult.Missing
        val dot = blob.indexOf('.')
        if (dot <= 0 || dot != blob.lastIndexOf('.')) {
            storage.remove(key)
            return ReadJsonResult.Missing
        }
        val iv = try {
            base64Decode(blob.substring(0, dot))
        } catch (_: IllegalArgumentException) {
            storage.remove(key)
            return ReadJsonResult.Missing
        }
        val ct = try {
            base64Decode(blob.substring(dot + 1))
        } catch (_: IllegalArgumentException) {
            storage.remove(key)
            return ReadJsonResult.Missing
        }
        val pt = try {
            cipher.decrypt(iv, ct)
        } catch (err: Throwable) {
            // Wipe permanently undecryptable/corrupted entries; preserve stored key+cert across
            // transient AndroidKeyStore / Keymaster errors.
            if (err is javax.crypto.AEADBadTagException
                || err is javax.crypto.BadPaddingException
                || err is javax.crypto.IllegalBlockSizeException
                || err is IllegalArgumentException
            ) {
                storage.remove(key)
            }
            return ReadJsonResult.KeystoreError
        }
        val node = try {
            mapper.readTree(pt)
        } catch (_: Throwable) {
            storage.remove(key)
            return ReadJsonResult.Missing
        }
        if (node == null || !node.isObject) {
            storage.remove(key)
            return ReadJsonResult.Missing
        }
        return ReadJsonResult.Found(node)
    }

    fun readJson(key: String): com.fasterxml.jackson.databind.JsonNode? =
        (readJsonDetailed(key) as? ReadJsonResult.Found)?.node

    fun remove(key: String) = storage.remove(key)
    fun clearAll() = storage.clearAll()
    fun allKeys() = storage.allKeys()
}

internal class DirectReplyTokenStore(
    private val storage: KeyValueStorage,
    private val cipher: DirectReplyCipherBridge,
    private val base64Encode: (ByteArray) -> String = { Base64.encodeToString(it, Base64.NO_WRAP) },
    private val base64Decode: (String) -> ByteArray = { Base64.decode(it, Base64.NO_WRAP) },
) {
    private val prefs = EncryptedJsonPrefs(storage, cipher, base64Encode, base64Decode, MAPPER)

    constructor(context: Context) : this(
        storage = SharedPrefsKeyValueStorage(
            context.getSharedPreferences("alook.mobilePush.directReply", Context.MODE_PRIVATE),
        ),
        cipher = AndroidKeyStoreDirectReplyCipher(),
    )

    fun save(record: DirectReplyRecord): Boolean = synchronized(LOCK) {
        if (!validDirectReplyToken(record.token) || record.installationId.isBlank()) return@synchronized false
        if (record.ownerUserId != null && !validMobilePushTargetId(record.ownerUserId)) {
            return@synchronized false
        }
        prefs.writeJson(
            KEY_RECORD,
            mapOf(
                "token" to record.token,
                "ownerUserId" to record.ownerUserId,
                "installationId" to record.installationId,
                "apiBaseUrl" to normalizeTrustedApiBaseUrl(record.apiBaseUrl),
            ),
        )
    }

    fun readDetailed(): DirectReplyTokenReadResult = synchronized(LOCK) {
        val decoded = when (val res = prefs.readJsonDetailed(KEY_RECORD)) {
            is ReadJsonResult.Found -> res.node
            is ReadJsonResult.KeystoreError -> return@synchronized DirectReplyTokenReadResult.KeystoreError
            is ReadJsonResult.Missing -> return@synchronized DirectReplyTokenReadResult.Missing
        }
        val token = decoded.path("token").asText("")
        val owner = decoded.get("ownerUserId")?.takeIf { !it.isNull }?.asText("")?.takeIf { it.isNotEmpty() }
        val instId = decoded.path("installationId").asText("")
        if (!validDirectReplyToken(token) || instId.isBlank()
            || (owner != null && !validMobilePushTargetId(owner))
        ) {
            prefs.remove(KEY_RECORD)
            return@synchronized DirectReplyTokenReadResult.Missing
        }
        DirectReplyTokenReadResult.Found(
            DirectReplyRecord(token, owner, instId, normalizeTrustedApiBaseUrl(decoded.path("apiBaseUrl").asText(""))),
        )
    }

    fun read(): DirectReplyRecord? = (readDetailed() as? DirectReplyTokenReadResult.Found)?.record

    fun readForViewerDetailed(viewerUserId: String?): DirectReplyTokenReadResult {
        val res = readDetailed()
        if (res !is DirectReplyTokenReadResult.Found) return res
        if (res.record.ownerUserId != null && res.record.ownerUserId != viewerUserId) {
            return DirectReplyTokenReadResult.Missing
        }
        return res
    }

    fun readForViewer(viewerUserId: String?): DirectReplyRecord? =
        (readForViewerDetailed(viewerUserId) as? DirectReplyTokenReadResult.Found)?.record

    fun clear() = synchronized(LOCK) { storage.remove(KEY_RECORD) }

    fun clearIfOwnerMatches(viewerUserId: String) = synchronized(LOCK) {
        val existing = read() ?: return@synchronized
        if (existing.ownerUserId == null || existing.ownerUserId == viewerUserId) storage.remove(KEY_RECORD)
    }

    companion object {
        private const val KEY_RECORD = "recordV1"
        private val LOCK = Any()
        private val MAPPER = ObjectMapper()
    }
}
