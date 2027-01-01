package ai.alook.plugin.mobilepush

import java.math.BigInteger
import java.security.MessageDigest

/**
 * RFC 8032 Ed25519 key derivation and signing using complete twisted Edwards addition (§5.1.4).
 * Zero external dependencies; verified against RFC 8032 §7.1 test vectors.
 */
internal object Ed25519 {
    private val TWO = BigInteger.valueOf(2)
    private val P = BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(19))
    private val L = BigInteger.ONE.shiftLeft(252).add(BigInteger("27742317777372353535851937790883648493"))
    private val D = BigInteger.valueOf(-121665).multiply(BigInteger.valueOf(121666).modInverse(P)).mod(P)
    private val D2 = TWO.multiply(D).mod(P)
    private val BX = BigInteger("15112221349535400772501151409588531511454012693041857206046113283949847762202")
    private val BY = BigInteger.valueOf(4).multiply(BigInteger.valueOf(5).modInverse(P)).mod(P)

    private class Pt(val x: BigInteger, val y: BigInteger, val z: BigInteger, val t: BigInteger)

    private val IDENT = Pt(BigInteger.ZERO, BigInteger.ONE, BigInteger.ONE, BigInteger.ZERO)
    private val BASE = Pt(BX, BY, BigInteger.ONE, BX.multiply(BY).mod(P))

    private fun sha512(vararg parts: ByteArray): ByteArray =
        MessageDigest.getInstance("SHA-512").apply { parts.forEach(::update) }.digest()

    private fun fromLe(b: ByteArray): BigInteger = BigInteger(1, b.reversedArray())

    private fun toLe32(v: BigInteger): ByteArray {
        val raw = v.mod(P).toByteArray()
        val out = ByteArray(32)
        val start = if (raw.size > 1 && raw[0] == 0.toByte()) 1 else 0
        val len = minOf(32, raw.size - start)
        for (i in 0 until len) out[i] = raw[raw.size - 1 - i]
        return out
    }

    private fun add(p: Pt, q: Pt): Pt {
        val a = p.y.subtract(p.x).multiply(q.y.subtract(q.x)).mod(P)
        val b = p.y.add(p.x).multiply(q.y.add(q.x)).mod(P)
        val c = p.t.multiply(q.t).multiply(D2).mod(P)
        val d = TWO.multiply(p.z).multiply(q.z).mod(P)
        val e = b.subtract(a).mod(P)
        val f = d.subtract(c).mod(P)
        val g = d.add(c).mod(P)
        val h = b.add(a).mod(P)
        return Pt(e.multiply(f).mod(P), g.multiply(h).mod(P), f.multiply(g).mod(P), e.multiply(h).mod(P))
    }

    private fun scalarMulBase(s: BigInteger): Pt {
        var q = IDENT
        var p = BASE
        for (i in 0 until s.bitLength()) {
            if (s.testBit(i)) q = add(q, p)
            p = add(p, p)
        }
        return q
    }

    private fun encode(pt: Pt): ByteArray {
        val zInv = pt.z.modInverse(P)
        val x = pt.x.multiply(zInv).mod(P)
        val out = toLe32(pt.y.multiply(zInv).mod(P))
        if (x.testBit(0)) out[31] = (out[31].toInt() or 0x80).toByte()
        return out
    }

    private fun clampScalar(seed: ByteArray): Pair<BigInteger, ByteArray> {
        require(seed.size == 32) { "Ed25519 seed must be 32 bytes" }
        val h = sha512(seed)
        h[0] = (h[0].toInt() and 0xF8).toByte()
        h[31] = ((h[31].toInt() and 0x7F) or 0x40).toByte()
        return fromLe(h.copyOfRange(0, 32)) to h.copyOfRange(32, 64)
    }

    fun publicKeyFromSeed(seed: ByteArray): ByteArray = encode(scalarMulBase(clampScalar(seed).first))

    fun sign(seed: ByteArray, message: ByteArray): ByteArray {
        val (a, prefix) = clampScalar(seed)
        val pub = encode(scalarMulBase(a))
        val r = fromLe(sha512(prefix, message)).mod(L)
        val rEnc = encode(scalarMulBase(r))
        val k = fromLe(sha512(rEnc, pub, message)).mod(L)
        val s = r.add(k.multiply(a)).mod(L)
        return rEnc + toLe32(s)
    }
}
