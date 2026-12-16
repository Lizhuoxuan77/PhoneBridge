package dev.phonebridge.protocol

import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.PublicKey
import java.security.SecureRandom
import java.security.spec.ECGenParameterSpec
import java.security.spec.X509EncodedKeySpec
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Pairing cryptography shared by the phone server (protocol v0.2 §6.7):
 * P-256 ECDH → HKDF-SHA256 → 6-digit SAS + AES-256-GCM sealed device token.
 * Standard JCA only, so the same code runs on Android (API 26+) and JVM unit tests.
 */
object PairingCrypto {
    const val CAPABILITY = "ecdh-p256-sas-v1"
    const val TTL_MS = 60_000L
    const val POLL_MAX_MS = 25_000L
    const val MAX_PENDING = 3
    const val RETAIN_MS = 300_000L
    private const val SAS_INFO = "phonebridge-sas"
    private const val TOKEN_INFO = "phonebridge-token"

    private val random = SecureRandom()

    fun generateKeyPair(): KeyPair {
        val gen = KeyPairGenerator.getInstance("EC")
        gen.initialize(ECGenParameterSpec("secp256r1"), random)
        return gen.generateKeyPair()
    }

    fun encodePublicKey(key: PublicKey): String = Base64.getEncoder().encodeToString(key.encoded)

    fun decodePublicKey(base64: String): PublicKey {
        val der = try {
            Base64.getDecoder().decode(base64)
        } catch (e: Exception) {
            throw ProtocolError(400, "bad_request", "invalid pubKey")
        }
        return try {
            KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(der))
        } catch (e: Exception) {
            throw ProtocolError(400, "bad_request", "invalid pubKey")
        }
    }

    fun sharedSecret(privateKey: PrivateKey, peerPublicKey: PublicKey): ByteArray {
        return try {
            val ka = KeyAgreement.getInstance("ECDH")
            ka.init(privateKey)
            ka.doPhase(peerPublicKey, true)
            ka.generateSecret()
        } catch (e: Exception) {
            throw ProtocolError(400, "bad_request", "pubKey is not a P-256 EC key")
        }
    }

    fun hkdf(shared: ByteArray, salt: ByteArray, info: ByteArray, length: Int): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(if (salt.isEmpty()) ByteArray(32) else salt, "HmacSHA256"))
        val prk = mac.doFinal(shared)
        val blocks = (length + 31) / 32
        val out = ByteArray(blocks * 32)
        var t = ByteArray(0)
        var offset = 0
        for (i in 1..blocks) {
            mac.init(SecretKeySpec(prk, "HmacSHA256"))
            mac.update(t)
            mac.update(info)
            mac.update(i.toByte())
            t = mac.doFinal()
            System.arraycopy(t, 0, out, offset, 32)
            offset += 32
        }
        return out.copyOf(length)
    }

    /** 6 digits derived from the shared secret + pairId; displayed on both screens. */
    fun sasCode(shared: ByteArray, pairId: String): String {
        val d = hkdf(shared, pairId.toByteArray(Charsets.UTF_8), SAS_INFO.toByteArray(Charsets.UTF_8), 4)
        val n = ((d[0].toLong() and 0xFF) shl 24) or
            ((d[1].toLong() and 0xFF) shl 16) or
            ((d[2].toLong() and 0xFF) shl 8) or
            (d[3].toLong() and 0xFF)
        return (n % 1_000_000L).toString().padStart(6, '0')
    }

    fun formatSas(code: String): String =
        if (code.length == 6) "${code.substring(0, 3)} ${code.substring(3)}" else code

    fun sealToken(token: String, shared: ByteArray, pairId: String): String {
        val key = hkdf(shared, pairId.toByteArray(Charsets.UTF_8), TOKEN_INFO.toByteArray(Charsets.UTF_8), 32)
        val nonce = ByteArray(12).also { random.nextBytes(it) }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
        cipher.updateAAD(pairId.toByteArray(Charsets.UTF_8))
        val ct = cipher.doFinal(token.toByteArray(Charsets.UTF_8))
        val out = ByteArray(nonce.size + ct.size)
        System.arraycopy(nonce, 0, out, 0, nonce.size)
        System.arraycopy(ct, 0, out, nonce.size, ct.size)
        return Base64.getEncoder().encodeToString(out)
    }

    fun openToken(sealedBase64: String, shared: ByteArray, pairId: String): String {
        val raw = Base64.getDecoder().decode(sealedBase64)
        require(raw.size > 12 + 16) { "sealed token too short" }
        val key = hkdf(shared, pairId.toByteArray(Charsets.UTF_8), TOKEN_INFO.toByteArray(Charsets.UTF_8), 32)
        val nonce = raw.copyOfRange(0, 12)
        val ct = raw.copyOfRange(12, raw.size)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
        cipher.updateAAD(pairId.toByteArray(Charsets.UTF_8))
        return String(cipher.doFinal(ct), Charsets.UTF_8)
    }

    fun newDeviceToken(): String {
        val bytes = ByteArray(32).also { random.nextBytes(it) }
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
    }

    fun randomHex(bytes: Int): String {
        val buf = ByteArray(bytes).also { random.nextBytes(it) }
        val sb = StringBuilder(bytes * 2)
        for (b in buf) sb.append("%02x".format(b))
        return sb.toString()
    }

    fun sha256Hex(text: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }

    fun constantTimeEqualsHex(a: String, b: String): Boolean {
        return MessageDigest.isEqual(a.toByteArray(Charsets.UTF_8), b.toByteArray(Charsets.UTF_8))
    }

    @Suppress("unused")
    private fun bigInt(bytes: ByteArray): BigInteger = BigInteger(1, bytes)
}
