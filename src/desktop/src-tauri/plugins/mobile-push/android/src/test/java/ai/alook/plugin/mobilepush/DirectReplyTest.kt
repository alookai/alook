package ai.alook.plugin.mobilepush

import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private class InMemoryStorage : KeyValueStorage {
    val map = mutableMapOf<String, String>()
    override fun getString(key: String): String? = map[key]
    override fun putString(key: String, value: String): Boolean {
        map[key] = value
        return true
    }
    override fun remove(key: String): Boolean {
        map.remove(key)
        return true
    }
}

private class TestAesGcmCipher : DirectReplyCipherBridge {
    private val key: SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    private val rng = SecureRandom()

    override fun encrypt(plaintext: ByteArray): Pair<ByteArray, ByteArray> {
        val iv = ByteArray(12).also { rng.nextBytes(it) }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(128, iv))
        return iv to cipher.doFinal(plaintext)
    }

    override fun decrypt(iv: ByteArray, ciphertext: ByteArray): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
        return cipher.doFinal(ciphertext)
    }
}

class DirectReplyTest {
    private val validToken = "adr_${"a".repeat(64)}"
    private val installId = "123e4567-e89b-42d3-a456-426614174000"
    private val notifId = "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e"

    private fun makeStore(storage: InMemoryStorage = InMemoryStorage()): DirectReplyTokenStore =
        DirectReplyTokenStore(
            storage = storage,
            cipher = TestAesGcmCipher(),
            base64Encode = { Base64.getEncoder().encodeToString(it) },
            base64Decode = { Base64.getDecoder().decode(it) },
        )

    @Test
    fun keystoreTokenStoreWrapsWithoutPlaintextAndEnforcesOwnerAndCorruptCleanup() {
        val storage = InMemoryStorage()
        val store = makeStore(storage)
        val saved = store.save(
            DirectReplyRecord(
                token = validToken,
                ownerUserId = "viewer_1",
                installationId = installId,
                apiBaseUrl = "https://staging.alook.ai",
            ),
        )
        assertTrue(saved)
        val rawPersisted = storage.map.values.single()
        assertFalse(rawPersisted.contains(validToken))
        assertFalse(rawPersisted.contains("viewer_1"))

        val read = store.readForViewer("viewer_1")
        assertNotNull(read)
        assertEquals(validToken, read!!.token)
        assertEquals("https://staging.alook.ai", read.apiBaseUrl)
        assertNull(store.readForViewer("viewer_other"))
        assertNull(store.readForViewer(null))

        // Foreign API base URL falls back to canonical https://alook.ai.
        assertTrue(
            store.save(
                DirectReplyRecord(
                    token = validToken,
                    ownerUserId = null,
                    installationId = installId,
                    apiBaseUrl = "https://evil.example",
                ),
            ),
        )
        assertEquals(DEFAULT_ALOOK_API_BASE_URL, store.read()?.apiBaseUrl)

        // Corrupted ciphertext fails closed and self-cleans.
        storage.map["recordV1"] = "corrupted.blob!"
        assertNull(store.read())
        assertTrue(storage.map.isEmpty())

        // Invalid tokens are rejected.
        assertFalse(
            store.save(
                DirectReplyRecord(
                    token = "bad-token",
                    ownerUserId = "viewer_1",
                    installationId = installId,
                    apiBaseUrl = DEFAULT_ALOOK_API_BASE_URL,
                ),
            ),
        )
    }

    @Test
    fun processorVerifiesHmacOwnerDeterministicNonceAndHandles200And401AndTransient() {
        val storage = InMemoryStorage()
        val store = makeStore(storage)
        store.save(
            DirectReplyRecord(
                token = validToken,
                ownerUserId = "viewer_1",
                installationId = installId,
                apiBaseUrl = "https://alook.ai",
            ),
        )

        var capturedUrl: String? = null
        var capturedToken: String? = null
        var capturedInstall: String? = null
        var capturedBody: String? = null
        var nextResult = DirectReplyHttpResult(statusCode = 201, seq = 42L)

        val processor = DirectReplyProcessor(
            tokenStore = store,
            expectedSecretProvider = { "secret-xyz" },
            postReply = { url, token, inst, body ->
                capturedUrl = url
                capturedToken = token
                capturedInstall = inst
                capturedBody = body
                nextResult
            },
        )

        // Bad secret / blank / oversize / invalid targetId -> Rejected without HTTP call.
        assertEquals(
            DirectReplyOutcome.Rejected,
            processor.process(
                DirectReplyRequestInput(notifId, "ch_1", "viewer_1", "hi", "wrong-secret"),
            ),
        )
        assertEquals(
            DirectReplyOutcome.Rejected,
            processor.process(
                DirectReplyRequestInput(notifId, "ch_1", "viewer_1", "   ", "secret-xyz"),
            ),
        )
        assertEquals(
            DirectReplyOutcome.Rejected,
            processor.process(
                DirectReplyRequestInput(notifId, "ch_1", "viewer_1", "x".repeat(4001), "secret-xyz"),
            ),
        )
        assertNull(capturedUrl)

        // Owner mismatch -> Unauthorized without clearing valid owner's token.
        assertEquals(
            DirectReplyOutcome.Unauthorized,
            processor.process(
                DirectReplyRequestInput(notifId, "ch_1", "viewer_other", "hi", "secret-xyz"),
            ),
        )
        assertNotNull(store.read())

        // Valid reply -> 201 Sent with deterministic clientNonce.
        val expectedNonce = buildDirectReplyClientNonce(notifId, "On it!")
        assertEquals(expectedNonce, buildDirectReplyClientNonce(notifId, "On it!"))
        val sent = processor.process(
            DirectReplyRequestInput(notifId, "ch_1", "viewer_1", "  On it!  ", "secret-xyz"),
        )
        assertEquals(DirectReplyOutcome.Sent(42L), sent)
        assertEquals("https://alook.ai/api/community/notifications/direct-reply", capturedUrl)
        assertEquals(validToken, capturedToken)
        assertEquals(installId, capturedInstall)
        assertTrue(capturedBody!!.contains("\"clientNonce\":\"$expectedNonce\""))

        // 503 -> TransientFailure keeps token intact for retry.
        nextResult = DirectReplyHttpResult(statusCode = 503)
        assertEquals(
            DirectReplyOutcome.TransientFailure,
            processor.process(
                DirectReplyRequestInput(notifId, "ch_1", "viewer_1", "retry me", "secret-xyz"),
            ),
        )
        assertNotNull(store.read())

        // 428 -> AppRequired (e.g. Owner-Auth bot DM stopgap) keeps token intact for human chats.
        nextResult = DirectReplyHttpResult(statusCode = 428)
        assertEquals(
            DirectReplyOutcome.AppRequired,
            processor.process(
                DirectReplyRequestInput(notifId, "ch_1", "viewer_1", "bot reply", "secret-xyz"),
            ),
        )
        assertNotNull(store.read())

        // 401 -> Unauthorized AND wipes Keystore token atomically.
        nextResult = DirectReplyHttpResult(statusCode = 401)
        assertEquals(
            DirectReplyOutcome.Unauthorized,
            processor.process(
                DirectReplyRequestInput(notifId, "ch_1", "viewer_1", "revoked", "secret-xyz"),
            ),
        )
        assertNull(store.read())
    }

    @Test
    fun mediaUrlResolverEnforcesHttpsTrustedOriginAndRejectsSsrfPaths() {
        assertEquals(
            "https://alook.ai/api/community/users/u1/avatar?v=2&exp=123&sig=abc",
            resolveTrustedPushMediaUrl(
                "/api/community/users/u1/avatar?v=2&exp=123&sig=abc",
                "https://alook.ai",
            ),
        )
        assertEquals(
            "https://staging.alook.ai/media/v1/c/ch1/a/att1/thumb/tok.sig",
            resolveTrustedPushMediaUrl(
                "/media/v1/c/ch1/a/att1/thumb/tok.sig",
                "https://staging.alook.ai",
            ),
        )
        assertEquals(
            "https://alook.ai/media/v1/c/ch1/a/att1/thumb/tok.sig",
            resolveTrustedPushMediaUrl(
                "https://alook.ai/media/v1/c/ch1/a/att1/thumb/tok.sig",
                "https://alook.ai",
            ),
        )
        for (bad in listOf(
            "http://alook.ai/api/community/users/u1/avatar",
            "https://evil.example/api/community/users/u1/avatar",
            "https://lh3.googleusercontent.com/a/avatar",
            "https://alook.ai/api/community/bots/b1/avatar",
            "/media-edge/c/ch1/a/att1/thumb/tok.sig",
            "https://alook.ai/media-edge/c/ch1/a/att1/thumb/tok.sig",
            "/api/community/users/../admin",
            "javascript:alert(1)",
            "/api/community/users/u1/avatar bad",
        )) {
            assertNull("Expected rejection for $bad", resolveTrustedPushMediaUrl(bad, "https://alook.ai"))
        }
        assertEquals(8, computeSampleSize(1024, 1024, 128))
        assertEquals(1, computeSampleSize(64, 64, 128))
    }

    @Test
    fun directReplyPreservesStackedConversationHistoryAndUpdatesMaxSeq() {
        val route = MobilePushRoute(notifId, "m_2", "ch_1", "viewer_1", null, 20L, "dm")
        val tag = mobilePushConversationNotificationTag("viewer_1", "ch_1")
        val id = mobilePushConversationNotificationId("viewer_1", "ch_1")
        val meta = DirectReplyMeta(route, "Alice", "Second msg", "Alice", tag, id)
        val existing = listOf(
            StackedPushMessage("00000001-5d7f-4a26-8e0e-3ddd1154f71e", "m_1", 10L, "u_a", "Alice", "First", 1000L),
            StackedPushMessage(notifId, "m_2", 20L, "u_a", "Alice", "Second msg", 2000L),
        )

        val afterSent = applyDirectReplyOutcomeToStackedMessages(
            existing = existing,
            meta = meta,
            replyText = "On my way!",
            selfName = "You",
            outcome = DirectReplyOutcome.Sent(seq = 25L),
            nowMs = 3000L,
        )
        assertEquals(3, afterSent.size)
        assertEquals(listOf("First", "Second msg", "On my way!"), afterSent.map { it.text })
        assertTrue(afterSent.last().isSelf)
        assertEquals(25L, afterSent.last().seq)

        // Failure outcomes retain prior stacked messages without polluting ledger.
        val afterTransient = applyDirectReplyOutcomeToStackedMessages(
            existing = existing,
            meta = meta,
            replyText = "Failed",
            selfName = "You",
            outcome = DirectReplyOutcome.TransientFailure,
            nowMs = 3000L,
        )
        assertEquals(existing, afterTransient)

        val afterAppRequired = applyDirectReplyOutcomeToStackedMessages(
            existing = existing.map { it.copy(canDirectReply = true) },
            meta = meta,
            replyText = "Open app",
            selfName = "You",
            outcome = DirectReplyOutcome.AppRequired,
            nowMs = 3000L,
        )
        assertEquals(existing.map { it.text }, afterAppRequired.map { it.text })
        assertTrue(afterAppRequired.all { it.canDirectReply == false })
        // Even after pruning the newest entry, remaining stacked entries stay non-replyable.
        val afterPrune = pruneStackedMessagesByNotificationId(afterAppRequired, notifId)
        assertEquals(1, afterPrune.size)
        assertFalse(
            resolveStackedCanDirectReply(
                entries = afterPrune,
                hasDirectReplyToken = true,
                fallbackCanDirectReply = true,
            ),
        )

        // Swiped card fallback reconstructs original body + reply.
        val fromSwiped = applyDirectReplyOutcomeToStackedMessages(
            existing = emptyList(),
            meta = meta,
            replyText = "Got it",
            selfName = "You",
            outcome = DirectReplyOutcome.Sent(seq = 26L),
            nowMs = 4000L,
        )
        assertEquals(2, fromSwiped.size)
        assertEquals(listOf("Second msg", "Got it"), fromSwiped.map { it.text })
    }
}
