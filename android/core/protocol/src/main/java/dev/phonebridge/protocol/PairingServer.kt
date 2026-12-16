package dev.phonebridge.protocol

import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/** A pending pairing request as shown in the phone's approval dialog / notification. */
data class PairRequestInfo(
    val pairId: String,
    val clientId: String,
    val clientName: String,
    val clientPlatform: String,
    val ip: String,
    val sasCode: String,
    val createdAtMs: Long,
    val expiresAtMs: Long,
) {
    val displayCode: String get() = PairingCrypto.formatSas(sasCode)
}

/**
 * Phone-side pairing state machine (protocol v0.2 §6.7).
 *
 * Unauthenticated PC requests create pending records (max 3, 60 s TTL). The UI approves
 * or denies; approval generates a per-device token, encrypts it with a key derived from
 * the P-256 ECDH secret, and hands it to the [Listener] so it can be persisted before the
 * PC polls the sealed token. Pure JVM, so it is covered by unit tests.
 */
class PairingServer(
    private val phoneDeviceId: String,
    private val phoneName: String,
    private val phonePlatform: String,
    private val clock: () -> Long = { System.currentTimeMillis() },
) {
    interface Listener {
        /** Called when the pending list changes (new request, approved, denied, expired). */
        fun onPendingChanged(pending: List<PairRequestInfo>)

        /** Called while the server lock is held when a request is approved; persist the token here. */
        fun onApproved(request: PairRequestInfo, deviceToken: String)
    }

    @Volatile
    var listener: Listener? = null

    private val lock = ReentrantLock()
    private val changed = lock.newCondition()
    private val records = HashMap<String, Record>()

    private class Record(
        val info: PairRequestInfo,
        val shared: ByteArray,
        val phonePubKey: String,
        var decision: String = "pending",
        var sealed: String? = null,
        var retainUntil: Long = 0L,
    )

    fun handleRequest(body: String, ip: String): String {
        val map = JsonParser.parseObject(body)
        val version = (map["v"] as? Number)?.toInt()
        if (version != 1) throw ProtocolError(400, "bad_request", "unsupported pairing version")
        val clientId = stringField(map, "clientId", 128)
        val clientName = stringField(map, "clientName", 128)
        val clientPlatform = (map["clientPlatform"] as? String)?.trim()?.take(32)?.ifEmpty { "unknown" } ?: "unknown"
        val pubKey = stringField(map, "pubKey", 2048)

        // Crypto before touching shared state: invalid keys never create a record.
        val peerPublic = PairingCrypto.decodePublicKey(pubKey)
        val keyPair = PairingCrypto.generateKeyPair()
        val shared = PairingCrypto.sharedSecret(keyPair.private, peerPublic)
        val phonePubKey = PairingCrypto.encodePublicKey(keyPair.public)
        val pairId = PairingCrypto.randomHex(16)
        val sas = PairingCrypto.sasCode(shared, pairId)
        val now = clock()

        val reply: JsonObject
        lock.withLock {
            pruneLocked(now)
            val pending = records.values.filter { it.decision == "pending" }
            val existing = pending.firstOrNull { it.info.clientId == clientId }
            if (existing != null) {
                reply = requestReply(existing)
            } else {
                if (pending.size >= PairingCrypto.MAX_PENDING) {
                    throw ProtocolError(429, "pairing_busy", "too many pending pairing requests; try again later")
                }
                val info = PairRequestInfo(
                    pairId = pairId,
                    clientId = clientId,
                    clientName = clientName,
                    clientPlatform = clientPlatform,
                    ip = ip,
                    sasCode = sas,
                    createdAtMs = now,
                    expiresAtMs = now + PairingCrypto.TTL_MS,
                )
                records[pairId] = Record(info = info, shared = shared, phonePubKey = phonePubKey)
                reply = requestReply(records[pairId]!!)
            }
        }
        notifyPending()
        return reply.toString()
    }

    private fun requestReply(rec: Record): JsonObject = jsonObjectOf(
        "v" to 1,
        "pairId" to rec.info.pairId,
        "phoneDeviceId" to phoneDeviceId,
        "phoneName" to phoneName,
        "phonePlatform" to phonePlatform,
        "pubKey" to rec.phonePubKey,
        "expiresInSec" to (PairingCrypto.TTL_MS / 1000).toInt(),
    )

    private fun stringField(map: Map<String, Any?>, name: String, maxLen: Int): String {
        val v = (map[name] as? String)?.trim()
        if (v.isNullOrEmpty() || v.length > maxLen) {
            throw ProtocolError(400, "bad_request", "invalid or missing field: $name")
        }
        return v
    }

    /**
     * Long-poll pairing status. Blocks up to [waitMs] while the request is pending.
     * Returns JSON: pending / approved (+sealed, phone) / denied / expired.
     */
    fun handleStatus(pairId: String, waitMs: Long): String {
        if (pairId.isEmpty()) throw ProtocolError(400, "bad_request", "missing query parameter: pairId")
        if (waitMs < 0 || waitMs > PairingCrypto.POLL_MAX_MS) {
            throw ProtocolError(400, "bad_request", "wait must be between 0 and ${PairingCrypto.POLL_MAX_MS}")
        }
        val deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(waitMs)
        lock.withLock {
            while (true) {
                val now = clock()
                pruneLocked(now)
                val rec = records[pairId] ?: throw ProtocolError(404, "not_found", "pairing session not found or expired")
                if (rec.decision != "pending") return statusJson(rec)
                val remainingNanos = deadlineNanos - System.nanoTime()
                if (remainingNanos <= 0) return statusJson(rec)
                val untilExpiryNanos = TimeUnit.MILLISECONDS.toNanos((rec.info.expiresAtMs - now).coerceAtLeast(1))
                try {
                    changed.awaitNanos(minOf(remainingNanos, untilExpiryNanos))
                } catch (e: InterruptedException) {
                    Thread.currentThread().interrupt()
                    return statusJson(rec)
                }
            }
        }
    }

    private fun statusJson(rec: Record): String {
        if (rec.decision == "approved") {
            return jsonObjectOf(
                "status" to "approved",
                "sealed" to rec.sealed,
                "phone" to jsonObjectOf(
                    "deviceId" to phoneDeviceId,
                    "name" to phoneName,
                    "platform" to phonePlatform,
                ),
            ).toString()
        }
        return jsonObjectOf("status" to rec.decision).toString()
    }

    /** Approve a pending request: create + store the device token, then release the sealed copy. */
    fun approve(pairId: String): Boolean {
        var approved = false
        lock.withLock {
            val now = clock()
            pruneLocked(now)
            val rec = records[pairId] ?: return false
            if (rec.decision != "pending") return false
            val token = PairingCrypto.newDeviceToken()
            rec.sealed = PairingCrypto.sealToken(token, rec.shared, pairId)
            rec.decision = "approved"
            rec.retainUntil = now + PairingCrypto.RETAIN_MS
            listener?.onApproved(rec.info, token)
            changed.signalAll()
            approved = true
        }
        if (approved) notifyPending()
        return approved
    }

    fun deny(pairId: String): Boolean {
        var denied = false
        lock.withLock {
            val now = clock()
            pruneLocked(now)
            val rec = records[pairId] ?: return false
            if (rec.decision != "pending") return false
            rec.decision = "denied"
            rec.retainUntil = now + PairingCrypto.RETAIN_MS
            changed.signalAll()
            denied = true
        }
        if (denied) notifyPending()
        return denied
    }

    fun pendingSnapshot(): List<PairRequestInfo> {
        val list = lock.withLock {
            pruneLocked(clock())
            records.values.filter { it.decision == "pending" }.map { it.info }.sortedBy { it.createdAtMs }
        }
        return list
    }

    /** Expire stale records and return the current pending list. */
    fun pruneAndList(): List<PairRequestInfo> {
        var changedList = false
        val list: List<PairRequestInfo>
        lock.withLock {
            val before = records.values.count { it.decision == "pending" }
            pruneLocked(clock())
            val after = records.values.count { it.decision == "pending" }
            changedList = before != after
            list = records.values.filter { it.decision == "pending" }.map { it.info }.sortedBy { it.createdAtMs }
        }
        if (changedList) notifyPendingFrom(list)
        return list
    }

    private fun pruneLocked(now: Long) {
        val it = records.entries.iterator()
        while (it.hasNext()) {
            val rec = it.next().value
            if (rec.decision == "pending" && now >= rec.info.expiresAtMs) {
                rec.decision = "expired"
                rec.retainUntil = now + PairingCrypto.RETAIN_MS
            }
            if (rec.decision != "pending" && rec.retainUntil > 0 && now > rec.retainUntil) {
                it.remove()
            }
        }
    }

    private fun notifyPending() {
        val pending = pendingSnapshot()
        listener?.onPendingChanged(pending)
    }

    private fun notifyPendingFrom(pending: List<PairRequestInfo>) {
        listener?.onPendingChanged(pending)
    }
}
