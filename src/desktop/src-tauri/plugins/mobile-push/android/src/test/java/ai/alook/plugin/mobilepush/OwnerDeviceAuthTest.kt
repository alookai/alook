package ai.alook.plugin.mobilepush

import com.fasterxml.jackson.databind.ObjectMapper
import java.security.SecureRandom
import java.util.Base64
import java.util.Locale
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

private class AuthInMemoryStorage : KeyValueStorage {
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
    override fun allKeys(): Set<String> = map.keys.toSet()
}

private class AuthTestAesGcmCipher : DirectReplyCipherBridge {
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

private fun hexToBytes(hex: String): ByteArray {
    val clean = hex.replace("\\s+".toRegex(), "")
    require(clean.length % 2 == 0)
    return ByteArray(clean.length / 2) { i -> clean.substring(i * 2, i * 2 + 2).toInt(16).toByte() }
}

private fun bytesToHex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }

class OwnerDeviceAuthTest {
    private fun makeStore(storage: AuthInMemoryStorage = AuthInMemoryStorage()): OwnerDeviceAuthStore =
        OwnerDeviceAuthStore(
            storage = storage,
            cipher = AuthTestAesGcmCipher(),
            base64Encode = { Base64.getEncoder().encodeToString(it) },
            base64Decode = { Base64.getDecoder().decode(it) },
            base64UrlEncode = { Base64.getUrlEncoder().withoutPadding().encodeToString(it) },
            base64UrlDecode = { Base64.getUrlDecoder().decode(it) },
        )

    @Test
    fun ed25519MatchesRfc8032Section71Vectors() {
        val seed1 = hexToBytes("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
        val pub1 = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"
        val sig1 = "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155" +
            "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"
        assertEquals(pub1, bytesToHex(Ed25519.publicKeyFromSeed(seed1)))
        assertEquals(sig1, bytesToHex(Ed25519.sign(seed1, ByteArray(0))))

        val seed2 = hexToBytes("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb")
        val pub2 = "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c"
        val sig2 = "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da" +
            "085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"
        assertEquals(pub2, bytesToHex(Ed25519.publicKeyFromSeed(seed2)))
        assertEquals(sig2, bytesToHex(Ed25519.sign(seed2, hexToBytes("72"))))

        val seed3 = hexToBytes("c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7")
        val pub3 = "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025"
        val sig3 = "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac" +
            "18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a"
        assertEquals(pub3, bytesToHex(Ed25519.publicKeyFromSeed(seed3)))
        assertEquals(sig3, bytesToHex(Ed25519.sign(seed3, hexToBytes("af82"))))
    }

    @Test
    fun encryptedStoreIsolatesAccountsHandlesRootReplacementAndTracksHasAnyCert() {
        val storage = AuthInMemoryStorage()
        val store = makeStore(storage)
        assertFalse(store.hasAnyCert())
        val a = store.loadOrCreate("u_alice", "Pixel 9", "@alice#1234", create = true)!!
        val b = store.loadOrCreate("u_bob", "Galaxy S25", "bob#5678", create = true)!!
        assertFalse(store.hasAnyCert())
        assertEquals("alice#1234", a.ownerHandle)
        assertFalse(a.devicePubKey == b.devicePubKey)

        for (blob in storage.map.values) {
            assertFalse(blob.contains(a.devicePubKey))
            assertFalse(blob.contains("alice#1234"))
        }

        assertNotNull(store.sign("u_alice", "alook-owner-msg-v1\n{\"v\":1}"))
        assertNull(store.sign("u_alice", "alook-owner-root-v1\n{\"v\":1}"))

        val root1 = "A".repeat(43)
        val root2 = "B".repeat(43)
        val certJson = """{"v":1,"ownerUserId":"u_alice","deviceKeyId":"${a.deviceKeyId}","devicePubKey":"${a.devicePubKey}","allowedScopes":"all_delegatable","expiresAt":4102444800000}"""
        assertTrue(store.saveCert("u_alice", root1, certJson, 7L, null, null))
        assertTrue(store.hasAnyCert())
        // Same root preserves monotonic floor; new root resets minRevocationRev (P1-5).
        assertTrue(store.saveCert("u_alice", root1, certJson, 3L, null, null))
        assertEquals(7L, store.loadOrCreate("u_alice", null, null, create = false)!!.minRevocationRev)
        assertTrue(store.saveCert("u_alice", root2, certJson, 1L, null, null))
        assertEquals(1L, store.loadOrCreate("u_alice", null, null, create = false)!!.minRevocationRev)

        assertTrue(store.clear("u_alice", certOnly = true))
        assertFalse(store.hasAnyCert())
        val reloaded = store.loadOrCreate("u_alice", null, null, create = false)!!
        assertEquals(a.devicePubKey, reloaded.devicePubKey)
        assertNull(reloaded.certJson)
    }

    @Test
    fun visualBindingBlocksTargetSwapAndHandlesLocaleAndWhitespaceCorrectly() {
        // P0-1: DM exact, dm_thread requires " · " marker; short truncation rejected; >= 64ch DM truncation allowed.
        assertTrue(isDmDisplayConsistentWithRecipient("elwira#8700", "Elwira", "Elwira", isThread = false))
        assertTrue(isDmDisplayConsistentWithRecipient("elwira#8700", "Elwira", "Elwira · Thread", isThread = true))
        assertFalse(isDmDisplayConsistentWithRecipient("elwira#8700", "Elwira", "Elwira", isThread = true))
        assertFalse(isDmDisplayConsistentWithRecipient("elwira-long#8700", "Elwira-Long", "Elwira…", isThread = false))
        assertFalse(
            isDmDisplayConsistentWithRecipient(
                "very-long-assistant-name#8700", "Very-Long-Assistant-Name", "Very-Long-Assist…", isThread = false,
            ),
        )
        val longPeerName = "a".repeat(70)
        assertTrue(
            isDmDisplayConsistentWithRecipient(
                "$longPeerName#8700", longPeerName, "${"a".repeat(64)}…", isThread = false,
            ),
        )
        assertFalse(isDmDisplayConsistentWithRecipient("elwira#8700", "Bob", "Bob", isThread = false))

        // P0-1 adversarial: never allow "…" truncation to hide server · #channel or DM-to-dm_thread separator.
        assertNull(
            resolveDirectReplyCanonicalTarget(
                DirectReplySignTarget(
                    "channel", "/PersonalWorkspace#1234/prod-ops", null, null, "OpsBot", "PersonalWorkspace…",
                ),
                localOwnerHandle = "gus#1813",
            ),
        )
        assertNull(
            resolveDirectReplyCanonicalTarget(
                DirectReplySignTarget(
                    "channel", "/Alook#5620/deploy-prod", null, null, "DeployBot", "Alook · #deploy-…",
                ),
                localOwnerHandle = "gus#1813",
            ),
        )
        assertNull(
            resolveDirectReplyCanonicalTarget(
                DirectReplySignTarget(
                    "dm_thread", null, "productionhelper#8700", 12L, "ProductionHelper", "ProductionHelper…",
                ),
                localOwnerHandle = "gus#1813",
            ),
        )
        assertEquals(
            "/.dm/gus#1813/#12" to "productionhelper#8700",
            resolveDirectReplyCanonicalTarget(
                DirectReplySignTarget(
                    "dm_thread", null, "productionhelper#8700", 12L, "ProductionHelper", "ProductionHelper · Deploy",
                ),
                localOwnerHandle = "gus#1813",
            ),
        )

        // P0-1: Opaque group_dm / group_dm_thread MUST be rejected.
        assertNull(
            resolveDirectReplyCanonicalTarget(
                DirectReplySignTarget("group_dm", "/.group/grp_1", null, null, "Alice", "Family"),
                localOwnerHandle = "gus#1813",
            ),
        )
        assertNull(
            resolveDirectReplyCanonicalTarget(
                DirectReplySignTarget("group_dm_thread", "/.group/grp_1/#12", null, 12L, "Alice", "Family · Topic"),
                localOwnerHandle = "gus#1813",
            ),
        )

        // P0-1: Channel and thread refs MUST match displayedTitle ("$serverName · #$channelName").
        assertEquals(
            "/Alook#5620/gus-issues" to null,
            resolveDirectReplyCanonicalTarget(
                DirectReplySignTarget("channel", "/Alook#5620/gus-issues", null, null, "Elwira", "Alook · #gus-issues"),
                localOwnerHandle = "gus#1813",
            ),
        )
        assertNull(
            resolveDirectReplyCanonicalTarget(
                DirectReplySignTarget("channel", "/Alook#5620/gus-issues", null, null, "Elwira", "Other · #general"),
                localOwnerHandle = "gus#1813",
            ),
        )
        assertEquals(
            "/Alook#5620/gus-issues/#569" to null,
            resolveDirectReplyCanonicalTarget(
                DirectReplySignTarget(
                    "thread", "/Alook#5620/gus-issues/#569", null, 569L, "Elwira", "Alook · #gus-issues · Auth",
                ),
                localOwnerHandle = "gus#1813",
            ),
        )
        assertNull(
            resolveDirectReplyCanonicalTarget(
                DirectReplySignTarget("thread", "/Alook#5620/gus-issues/#569", null, 569L, "Elwira", "Alook · #gus-issues"),
                localOwnerHandle = "gus#1813",
            ),
        )

        // P0-1: BigPictureStyle suppressed on signable replies.
        assertFalse(shouldUseBigPictureForConversation(hasMediaThumb = true, stackedCount = 1, suppressForSignedReply = true))
        assertTrue(shouldUseBigPictureForConversation(hasMediaThumb = true, stackedCount = 1, suppressForSignedReply = false))

        // P1-1: Turkish locale safety, non-ASCII Éric#1234 preservation, and JS Unicode whitespace trim.
        val prevLocale = Locale.getDefault()
        try {
            Locale.setDefault(Locale.forLanguageTag("tr-TR"))
            assertEquals("istanbul#1234", foldAsciiLower("ISTANBUL#1234"))
            assertEquals("Éric#1234", foldAsciiLower("Éric#1234"))
            val dm = resolveDirectReplyCanonicalTarget(
                DirectReplySignTarget("dm", null, "IRENE#8700", null, "IRENE", "IRENE"),
                localOwnerHandle = "Éric#1234",
            )
            assertEquals("/.dm/Éric#1234" to "irene#8700", dm)
        } finally {
            Locale.setDefault(prevLocale)
        }
        assertEquals("hello", trimJsWhitespace("\uFEFF\u00A0\u3000 hello \u3000\u00A0"))

        // End-to-end signed envelope check.
        val store = makeStore()
        val dev = store.loadOrCreate("u_gus", "Pixel 9", "gus#1813", create = true)!!
        val certJson = """{"v":1,"ownerUserId":"u_gus","deviceKeyId":"${dev.deviceKeyId}","devicePubKey":"${dev.devicePubKey}","deviceLabel":"Pixel 9","allowedScopes":["message:send"],"issuedAt":1700000000000,"enrolledAt":1700000000000,"maxLifetimeExp":4102444800000,"expiresAt":4102444800000,"issuerKeyId":"${"B".repeat(22)}","issuerSig":"${"C".repeat(86)}"}"""
        assertTrue(store.saveCert("u_gus", "A".repeat(43), certJson, 3L, null, null))
        val auth = store.buildSignedDirectReplyAuth(
            ownerUserId = "u_gus", content = "approve deployment", clientMsgId = "dr_test_001",
            signTarget = DirectReplySignTarget("dm", null, "elwira#8700", null, "Elwira", "Elwira"),
            nowMs = 1_750_000_000_000L,
        )
        assertNotNull(auth)
        val tree = ObjectMapper().valueToTree<com.fasterxml.jackson.databind.JsonNode>(auth)
        assertEquals("dr_test_001", tree.path("clientMsgId").asText())
        assertEquals(64, tree.path("envelope").path("payloadHash").asText().length)
        assertEquals(86, tree.path("envelope").path("sig").asText().length)
    }

    @Test
    fun encryptedJsonPrefsPreservesRecordOnTransientKeyStoreErrorAndClearsOnAeadFailure() {
        val storage = AuthInMemoryStorage()
        val inner = AuthTestAesGcmCipher()
        var failMode: String? = null
        val flakyCipher = object : DirectReplyCipherBridge {
            override fun encrypt(plaintext: ByteArray): Pair<ByteArray, ByteArray> = inner.encrypt(plaintext)
            override fun decrypt(iv: ByteArray, ciphertext: ByteArray): ByteArray = when (failMode) {
                "transient" -> throw java.security.KeyStoreException("Keystore temporarily unavailable")
                "aead" -> throw javax.crypto.AEADBadTagException("Corrupt GCM tag")
                else -> inner.decrypt(iv, ciphertext)
            }
        }
        val store = OwnerDeviceAuthStore(
            storage = storage,
            cipher = flakyCipher,
            base64Encode = { Base64.getEncoder().encodeToString(it) },
            base64Decode = { Base64.getDecoder().decode(it) },
            base64UrlEncode = { Base64.getUrlEncoder().withoutPadding().encodeToString(it) },
            base64UrlDecode = { Base64.getUrlDecoder().decode(it) },
        )
        val created = store.loadOrCreate("u_gus", "Pixel 9", "gus#1813", create = true)!!
        assertEquals(1, storage.map.size)

        // Transient KeyStoreException MUST return null without deleting the stored Ed25519 key+cert.
        failMode = "transient"
        assertNull(store.loadOrCreate("u_gus", null, null, create = false))
        assertEquals(1, storage.map.size)

        // Once the transient KeyStore error clears, the original device key is intact.
        failMode = null
        val recovered = store.loadOrCreate("u_gus", null, null, create = false)
        assertNotNull(recovered)
        assertEquals(created.deviceKeyId, recovered!!.deviceKeyId)

        // Permanent AEADBadTagException MUST clear the corrupted ciphertext.
        failMode = "aead"
        assertNull(store.loadOrCreate("u_gus", null, null, create = false))
        assertTrue(storage.map.isEmpty())
    }

    @Test
    fun validOwnerHandleAllowsInternalSingleSpacesAndRejectsUnsafeCharacters() {
        assertEquals("Evan You#6524", validOwnerHandle("@Evan You#6524"))
        assertEquals("John Doe#1234", validOwnerHandle("  John Doe#1234  "))
        assertEquals(
            "/.dm/john doe#1234" to "evan you#6524",
            resolveDirectReplyCanonicalTarget(
                DirectReplySignTarget("dm", null, "Evan You#6524", null, "Evan You", "Evan You"),
                "John Doe#1234",
            ),
        )
        for (bad in listOf(
            "Evan  You#6524",
            "Evan\tYou#6524",
            "Evan\nYou#6524",
            "Evan\u00A0You#6524",
            "Evan\u3000You#6524",
            "@ Evan#6524",
            "Evan #6524",
            "Evan/You#6524",
            "Evan@You#6524",
            "Evan#You#6524",
            "Evan#123",
        )) {
            assertNull("Expected rejection for $bad", validOwnerHandle(bad))
        }
    }

    @Test
    fun hasAnyCertRequiresUnexpiredMessageSendCertAndValidOwnerHandle() {
        val store = makeStore()
        val dev = store.loadOrCreate("u_gus", "Pixel 9", null, create = true)!!
        val rootPub = "A".repeat(43)
        val nowMs = 1_750_000_000_000L
        fun cert(scopes: String, exp: Long) =
            """{"v":1,"ownerUserId":"u_gus","deviceKeyId":"${dev.deviceKeyId}","devicePubKey":"${dev.devicePubKey}","deviceLabel":"Pixel 9","allowedScopes":$scopes,"issuedAt":1700000000000,"enrolledAt":1700000000000,"maxLifetimeExp":4102444800000,"expiresAt":$exp,"issuerKeyId":"${"B".repeat(22)}","issuerSig":"${"C".repeat(86)}"}"""

        // Missing ownerHandle -> false even with valid cert.
        assertTrue(store.saveCert("u_gus", rootPub, cert("\"all_delegatable\"", nowMs + 60_000L), 1L, null, null))
        assertFalse(store.hasAnyCert(nowMs))

        // bot:message-only cert -> false even with ownerHandle.
        assertTrue(store.saveCert("u_gus", rootPub, cert("[\"bot:message\"]", nowMs + 60_000L), 1L, null, "gus#1813"))
        assertFalse(store.hasAnyCert(nowMs))

        // Expired cert -> false.
        assertTrue(store.saveCert("u_gus", rootPub, cert("\"all_delegatable\"", nowMs - 1L), 1L, null, "gus#1813"))
        assertFalse(store.hasAnyCert(nowMs))

        // Unexpired message:send-capable cert + ownerHandle -> true.
        assertTrue(store.saveCert("u_gus", rootPub, cert("\"all_delegatable\"", nowMs + 60_000L), 1L, null, "gus#1813"))
        assertTrue(store.hasAnyCert(nowMs))
    }

    @Test
    fun multipleStoreInstancesSerializeReadsAndWritesAcrossThreads() {
        val sharedStorage = AuthInMemoryStorage()
        val sharedCipher = AuthTestAesGcmCipher()
        fun makeInstance() = OwnerDeviceAuthStore(
            storage = sharedStorage,
            cipher = sharedCipher,
            base64Encode = { Base64.getEncoder().encodeToString(it) },
            base64Decode = { Base64.getDecoder().decode(it) },
            base64UrlEncode = { Base64.getUrlEncoder().withoutPadding().encodeToString(it) },
            base64UrlDecode = { Base64.getUrlDecoder().decode(it) },
        )
        val instA = makeInstance()
        val instB = makeInstance()
        val dev = instA.loadOrCreate("u_race", "Pixel 9", "gus#1813", create = true)!!
        val rootPub = "A".repeat(43)
        val certJson = """{"v":1,"ownerUserId":"u_race","deviceKeyId":"${dev.deviceKeyId}","devicePubKey":"${dev.devicePubKey}","deviceLabel":"Pixel 9","allowedScopes":"all_delegatable","issuedAt":1700000000000,"enrolledAt":1700000000000,"maxLifetimeExp":4102444800000,"expiresAt":4102444800000,"issuerKeyId":"${"B".repeat(22)}","issuerSig":"${"C".repeat(86)}"}"""
        val errors = java.util.concurrent.CopyOnWriteArrayList<Throwable>()
        val t1 = Thread {
            runCatching {
                repeat(40) { i ->
                    assertTrue(instA.saveCert("u_race", rootPub, certJson, i.toLong(), "Pixel 9", "gus#1813"))
                }
            }.onFailure(errors::add)
        }
        val t2 = Thread {
            runCatching {
                repeat(40) { i ->
                    val loaded = instB.loadOrCreate("u_race", "Pixel 9 #$i", "gus#1813", create = false)
                    assertNotNull(loaded)
                    assertEquals(dev.deviceKeyId, loaded!!.deviceKeyId)
                }
            }.onFailure(errors::add)
        }
        t1.start()
        t2.start()
        t1.join(5_000L)
        t2.join(5_000L)
        assertTrue("Unexpected concurrency errors: $errors", errors.isEmpty())
        val finalRec = instB.loadOrCreate("u_race", null, null, create = false)!!
        assertEquals(certJson, finalRec.certJson)
        assertEquals(39L, finalRec.minRevocationRev)
    }
}
