package ai.alook.plugin.mobilepush

import java.io.File
import java.io.IOException
import java.net.SocketTimeoutException
import java.nio.file.Files
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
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
    override fun clearAll(): Boolean {
        map.clear()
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
    fun processorSignsProtectedBotDmWithNativeKeystoreAndFailsClosedWithoutCert() {
        val tokenStorage = InMemoryStorage()
        val tokenStore = makeStore(tokenStorage)
        tokenStore.save(
            DirectReplyRecord(
                token = validToken,
                ownerUserId = "viewer_1",
                installationId = installId,
                apiBaseUrl = "https://alook.ai",
            ),
        )
        val authStorage = InMemoryStorage()
        val authStore = OwnerDeviceAuthStore(
            storage = authStorage,
            cipher = TestAesGcmCipher(),
            base64Encode = { Base64.getEncoder().encodeToString(it) },
            base64Decode = { Base64.getDecoder().decode(it) },
            base64UrlEncode = { Base64.getUrlEncoder().withoutPadding().encodeToString(it) },
            base64UrlDecode = { Base64.getUrlDecoder().decode(it) },
        )
        var capturedBody: String? = null
        val processor = DirectReplyProcessor(
            tokenStore = tokenStore,
            expectedSecretProvider = { "secret-xyz" },
            ownerDeviceAuthStore = authStore,
            postReply = { _, _, _, body ->
                capturedBody = body
                DirectReplyHttpResult(statusCode = 201, seq = 77L)
            },
        )
        val signTarget = DirectReplySignTarget(
            conversationKind = "dm",
            conversationRef = null,
            dmRecipientHandle = "elwira#8700",
            threadRootSeq = null,
            displayedSenderName = "Elwira",
            displayedTitle = "Elwira",
        )
        // Without a native cert, requiresOwnerSig=true fails closed to AppRequired with zero HTTP call.
        assertEquals(
            DirectReplyOutcome.AppRequired,
            processor.process(
                DirectReplyRequestInput(
                    notificationId = notifId,
                    targetId = "ch_dm_bot",
                    viewerUserId = "viewer_1",
                    replyText = "hello bot",
                    providedSecret = "secret-xyz",
                    requiresOwnerSig = true,
                    signTarget = signTarget,
                ),
            ),
        )
        assertNull(capturedBody)

        // Pair device key + cert with ownerHandle, then DirectReply attaches ownerMessageAuth!
        val created = authStore.loadOrCreate("viewer_1", "Pixel 9", "gus#1813", create = true)!!
        val rootPub = "A".repeat(43)
        val certJson = """{"v":1,"ownerUserId":"viewer_1","deviceKeyId":"${created.deviceKeyId}","devicePubKey":"${created.devicePubKey}","deviceLabel":"Pixel 9","allowedScopes":"all_delegatable","issuedAt":1700000000000,"enrolledAt":1700000000000,"maxLifetimeExp":4102444800000,"expiresAt":4102444800000,"issuerKeyId":"${"B".repeat(22)}","issuerSig":"${"C".repeat(86)}"}"""
        assertTrue(authStore.saveCert("viewer_1", rootPub, certJson, 2L, "Pixel 9", "gus#1813"))

        val outcome = processor.process(
            DirectReplyRequestInput(
                notificationId = notifId,
                targetId = "ch_dm_bot",
                viewerUserId = "viewer_1",
                replyText = "run status check",
                providedSecret = "secret-xyz",
                requiresOwnerSig = true,
                signTarget = signTarget,
            ),
        )
        assertEquals(DirectReplyOutcome.Sent(77L), outcome)
        assertNotNull(capturedBody)
        assertTrue(capturedBody!!.contains("\"ownerMessageAuth\":{"))
        assertTrue(capturedBody.contains("\"scope\":\"message:send\""))
        assertTrue(capturedBody.contains("\"minRevocationRev\":2"))
    }

    @Test
    fun unauthorizedReplyClearsTokenOnlyWhenStoredOwnerMatchesViewer() {
        val storage = InMemoryStorage()
        val tokenStore = makeStore(storage)
        val tokenA = "adr_${"1".repeat(64)}"
        val tokenB = "adr_${"2".repeat(64)}"
        assertTrue(tokenStore.save(DirectReplyRecord(tokenA, "viewer_a", installId, "https://alook.ai")))

        // Simulate account switch to viewer_b AFTER viewer_a's HTTP request was already dispatched.
        val processor = DirectReplyProcessor(
            tokenStore = tokenStore,
            expectedSecretProvider = { "secret-xyz" },
            postReply = { _, _, _, _ ->
                assertTrue(tokenStore.save(DirectReplyRecord(tokenB, "viewer_b", installId, "https://alook.ai")))
                DirectReplyHttpResult(401)
            },
        )
        val staleOutcome = processor.process(
            DirectReplyRequestInput(
                notificationId = notifId,
                targetId = "ch_1",
                viewerUserId = "viewer_a",
                replyText = "stale reply",
                providedSecret = "secret-xyz",
            ),
        )
        assertEquals(DirectReplyOutcome.Unauthorized, staleOutcome)
        // viewer_b's newly saved token MUST survive viewer_a's stale 401!
        assertEquals(tokenB, tokenStore.readForViewer("viewer_b")?.token)

        // When viewer_b itself receives 401, viewer_b's token IS cleared.
        val activeProcessor = DirectReplyProcessor(
            tokenStore = tokenStore,
            expectedSecretProvider = { "secret-xyz" },
            postReply = { _, _, _, _ -> DirectReplyHttpResult(401) },
        )
        assertEquals(
            DirectReplyOutcome.Unauthorized,
            activeProcessor.process(
                DirectReplyRequestInput(
                    notificationId = notifId,
                    targetId = "ch_1",
                    viewerUserId = "viewer_b",
                    replyText = "active reply",
                    providedSecret = "secret-xyz",
                ),
            ),
        )
        assertNull(tokenStore.read())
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

    @Test
    fun emitsStrictZeroPiiTelemetryForEveryDirectReplyOutcomeAndIgnoresRejected() {
        val tokenStorage = InMemoryStorage()
        var failTokenDecrypt = false
        val tokenCipher = object : DirectReplyCipherBridge {
            private val inner = TestAesGcmCipher()
            override fun encrypt(plaintext: ByteArray) = inner.encrypt(plaintext)
            override fun decrypt(iv: ByteArray, ciphertext: ByteArray): ByteArray {
                if (failTokenDecrypt) throw RuntimeException("Keymaster secret /tmp/secret token=adr_leak")
                return inner.decrypt(iv, ciphertext)
            }
        }
        val tokenStore = DirectReplyTokenStore(
            storage = tokenStorage,
            cipher = tokenCipher,
            base64Encode = { Base64.getEncoder().encodeToString(it) },
            base64Decode = { Base64.getDecoder().decode(it) },
        )
        val authStorage = InMemoryStorage()
        var failAuthDecrypt = false
        val authCipher = object : DirectReplyCipherBridge {
            private val inner = TestAesGcmCipher()
            override fun encrypt(plaintext: ByteArray) = inner.encrypt(plaintext)
            override fun decrypt(iv: ByteArray, ciphertext: ByteArray): ByteArray {
                if (failAuthDecrypt) throw RuntimeException("KeyStore secret alice#1234")
                return inner.decrypt(iv, ciphertext)
            }
        }
        val authStore = OwnerDeviceAuthStore(
            storage = authStorage,
            cipher = authCipher,
            base64Encode = { Base64.getEncoder().encodeToString(it) },
            base64Decode = { Base64.getDecoder().decode(it) },
            base64UrlEncode = { Base64.getUrlEncoder().withoutPadding().encodeToString(it) },
            base64UrlDecode = { Base64.getUrlDecoder().decode(it) },
        )
        val events = mutableListOf<Pair<DirectReplyTelemetryCode, Long>>()
        var nowMs = 1_000L
        var nextAction: () -> DirectReplyHttpResult = { DirectReplyHttpResult(201, 10L) }
        val processor = DirectReplyProcessor(
            tokenStore = tokenStore,
            expectedSecretProvider = { "secret-xyz" },
            ownerDeviceAuthStore = authStore,
            nowMsProvider = {
                val t = nowMs
                nowMs += 15L
                t
            },
            postReply = { _, _, _, _ -> nextAction() },
            onTelemetry = { code, durationMs -> events.add(code to durationMs) },
        )
        fun saveToken() {
            assertTrue(
                tokenStore.save(
                    DirectReplyRecord(validToken, "viewer_1", installId, "https://alook.ai"),
                ),
            )
        }
        fun req(
            secret: String? = "secret-xyz",
            requiresSig: Boolean = false,
            signTarget: DirectReplySignTarget? = null,
            text: String = "Sensitive secret message for @alice#1234",
        ) = DirectReplyRequestInput(notifId, "ch_1", "viewer_1", text, secret, signTarget, requiresSig)

        // 1) Rejected (bad secret / blank) MUST emit zero telemetry (blocks untrusted intent flooding).
        assertEquals(DirectReplyOutcome.Rejected, processor.process(req(secret = "wrong")))
        assertEquals(DirectReplyOutcome.Rejected, processor.process(req(text = "   ")))
        assertTrue(events.isEmpty())

        // 2) Missing token -> TOKEN_MISSING.
        assertEquals(DirectReplyOutcome.Unauthorized, processor.process(req()))
        assertEquals(DirectReplyTelemetryCode.TOKEN_MISSING, events.removeAt(0).first)

        // 3) Token store keystore error -> KEYSTORE_ERROR (token preserved across transient error).
        saveToken()
        failTokenDecrypt = true
        assertEquals(DirectReplyOutcome.Unauthorized, processor.process(req()))
        assertEquals(DirectReplyTelemetryCode.KEYSTORE_ERROR, events.removeAt(0).first)
        failTokenDecrypt = false

        // 4) Requires owner sig without cert -> OWNER_AUTH_REQUIRED.
        val signTarget = DirectReplySignTarget("dm", null, "elwira#8700", null, "Elwira", "Elwira")
        assertEquals(DirectReplyOutcome.AppRequired, processor.process(req(requiresSig = true, signTarget = signTarget)))
        assertEquals(DirectReplyTelemetryCode.OWNER_AUTH_REQUIRED, events.removeAt(0).first)

        // 5) Owner device keystore decrypt failure -> KEYSTORE_ERROR.
        val created = authStore.loadOrCreate("viewer_1", "Pixel 9", "alice#1234", create = true)!!
        val certJson = """{"v":1,"ownerUserId":"viewer_1","deviceKeyId":"${created.deviceKeyId}","devicePubKey":"${created.devicePubKey}","deviceLabel":"Pixel 9","allowedScopes":"all_delegatable","issuedAt":1700000000000,"enrolledAt":1700000000000,"maxLifetimeExp":4102444800000,"expiresAt":4102444800000,"issuerKeyId":"${"B".repeat(22)}","issuerSig":"${"C".repeat(86)}"}"""
        assertTrue(authStore.saveCert("viewer_1", "A".repeat(43), certJson, 1L, "Pixel 9", "alice#1234"))
        failAuthDecrypt = true
        assertEquals(DirectReplyOutcome.AppRequired, processor.process(req(requiresSig = true, signTarget = signTarget)))
        assertEquals(DirectReplyTelemetryCode.KEYSTORE_ERROR, events.removeAt(0).first)
        failAuthDecrypt = false

        // 6) HTTP 200/201 -> OK, 428 -> OWNER_AUTH_REQUIRED, 400 -> HTTP_4XX, 503 -> HTTP_5XX, 302 -> HTTP_OTHER.
        nextAction = { DirectReplyHttpResult(201, 55L) }
        assertEquals(DirectReplyOutcome.Sent(55L), processor.process(req(requiresSig = true, signTarget = signTarget)))
        assertEquals(DirectReplyTelemetryCode.OK, events.removeAt(0).first)

        nextAction = { DirectReplyHttpResult(428) }
        assertEquals(DirectReplyOutcome.AppRequired, processor.process(req()))
        assertEquals(DirectReplyTelemetryCode.OWNER_AUTH_REQUIRED, events.removeAt(0).first)

        nextAction = { DirectReplyHttpResult(429) }
        assertEquals(DirectReplyOutcome.TransientFailure, processor.process(req()))
        assertEquals(DirectReplyTelemetryCode.HTTP_4XX, events.removeAt(0).first)

        nextAction = { DirectReplyHttpResult(503) }
        assertEquals(DirectReplyOutcome.TransientFailure, processor.process(req()))
        assertEquals(DirectReplyTelemetryCode.HTTP_5XX, events.removeAt(0).first)

        nextAction = { DirectReplyHttpResult(302) }
        assertEquals(DirectReplyOutcome.TransientFailure, processor.process(req()))
        assertEquals(DirectReplyTelemetryCode.HTTP_OTHER, events.removeAt(0).first)

        // 7) SocketTimeoutException -> NETWORK_TIMEOUT; IOException -> NETWORK_ERROR.
        nextAction = { throw SocketTimeoutException("https://alook.ai/secret?token=abc") }
        assertEquals(DirectReplyOutcome.TransientFailure, processor.process(req()))
        assertEquals(DirectReplyTelemetryCode.NETWORK_TIMEOUT, events.removeAt(0).first)

        nextAction = { throw IOException("Connection reset by peer alice#1234") }
        assertEquals(DirectReplyOutcome.TransientFailure, processor.process(req()))
        assertEquals(DirectReplyTelemetryCode.NETWORK_ERROR, events.removeAt(0).first)

        // 8) HTTP 401 -> HTTP_401, HTTP 403 -> HTTP_403.
        nextAction = { DirectReplyHttpResult(401) }
        assertEquals(DirectReplyOutcome.Unauthorized, processor.process(req()))
        assertEquals(DirectReplyTelemetryCode.HTTP_401, events.removeAt(0).first)

        saveToken()
        nextAction = { DirectReplyHttpResult(403) }
        assertEquals(DirectReplyOutcome.Unauthorized, processor.process(req()))
        assertEquals(DirectReplyTelemetryCode.HTTP_403, events.removeAt(0).first)

        // 9) Fail-open: throwing telemetry callback MUST NOT break reply delivery.
        saveToken()
        val failOpenProcessor = DirectReplyProcessor(
            tokenStore = tokenStore,
            expectedSecretProvider = { "secret-xyz" },
            postReply = { _, _, _, _ -> DirectReplyHttpResult(200, 99L) },
            onTelemetry = { _, _ -> throw IllegalStateException("disk full") },
        )
        assertEquals(DirectReplyOutcome.Sent(99L), failOpenProcessor.process(req()))
    }

    @Test
    fun directReplyTelemetryQueueEnforcesZeroPiiBoundedCapAndThreadSafety() {
        val dir = Files.createTempDirectory("alook-dr-telemetry").toFile()
        try {
            // Invalid or >32-char semver rejected cleanly (fail-open).
            assertNull(DirectReplyTelemetryQueue.buildEventJson("bad-ver", DirectReplyTelemetryCode.OK, 10L))
            assertNull(
                DirectReplyTelemetryQueue.buildEventJson(
                    "27.1.102-${"a".repeat(24)}",
                    DirectReplyTelemetryCode.OK,
                    10L,
                ),
            )
            assertFalse(DirectReplyTelemetryQueue.appendToDir(dir, "bad-ver", DirectReplyTelemetryCode.OK, 10L))

            // Every enum variant builds valid single-line 0-PII JSON matching /api/client-errors schema.
            for (code in DirectReplyTelemetryCode.entries) {
                val json = DirectReplyTelemetryQueue.buildEventJson("27.1.102", code, -5L)!!
                assertFalse(json.contains('\n'))
                assertTrue(json.contains("\"platform\":\"android\""))
                assertTrue(json.contains("\"kind\":\"notification_pipeline\""))
                assertTrue(json.contains("\"notifStage\":\"direct_reply\""))
                assertTrue(json.contains("\"notifOutcome\":\"${code.notifOutcome}\""))
                assertTrue(json.contains("\"code\":\"direct_reply_${code.slug}\""))
                assertTrue(json.contains("\"durationMs\":0"))
                assertFalse(json.contains("adr_"))
                assertFalse(json.contains("http://"))
                assertFalse(json.contains("https://"))
            }

            // Queue cap: appending 15 events retains only the newest MAX_DIRECT_REPLY_TELEMETRY_LINES (10).
            val codes = DirectReplyTelemetryCode.entries
            for (i in 0 until 15) {
                assertTrue(DirectReplyTelemetryQueue.appendToDir(dir, "27.1", codes[i % codes.size], i.toLong()))
            }
            val queueFile = File(dir, PENDING_DIRECT_REPLY_TELEMETRY_FILENAME)
            val lines = queueFile.readText(Charsets.UTF_8).lines().filter { it.isNotBlank() }
            assertEquals(MAX_DIRECT_REPLY_TELEMETRY_LINES, lines.size)
            assertTrue(lines.first().contains("\"durationMs\":5"))
            assertTrue(lines.last().contains("\"durationMs\":14"))
            assertTrue(queueFile.length() <= MAX_DIRECT_REPLY_TELEMETRY_BYTES.toLong())

            // Concurrent writes from multiple threads never corrupt JSONL or exceed line/byte caps.
            queueFile.delete()
            val pool = Executors.newFixedThreadPool(4)
            val latch = CountDownLatch(24)
            try {
                for (i in 0 until 24) {
                    pool.execute {
                        try {
                            DirectReplyTelemetryQueue.appendToDir(
                                dir, "27.1.102", codes[i % codes.size], (i + 1).toLong(),
                            )
                        } finally {
                            latch.countDown()
                        }
                    }
                }
                assertTrue(latch.await(10, TimeUnit.SECONDS))
            } finally {
                pool.shutdownNow()
            }
            val concurrentLines = queueFile.readText(Charsets.UTF_8).lines().filter { it.isNotBlank() }
            assertEquals(MAX_DIRECT_REPLY_TELEMETRY_LINES, concurrentLines.size)
            for (line in concurrentLines) {
                assertTrue(line.startsWith('{') && line.endsWith('}'))
            }
        } finally {
            dir.deleteRecursively()
        }
    }
}
