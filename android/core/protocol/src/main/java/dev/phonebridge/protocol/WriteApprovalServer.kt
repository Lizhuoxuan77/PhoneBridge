package dev.phonebridge.protocol

import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/** Identity of the computer presenting a request (from its device token). */
data class LinkClient(val clientId: String, val clientName: String)

/** A pending write/delete operation shown in the phone's approval dialog / notification. */
data class WriteApprovalInfo(
    val approvalId: String,
    val action: String,
    val path: String?,
    val targetPath: String?,
    val bytes: Long?,
    val clientId: String,
    val clientName: String,
    val createdAtMs: Long,
    val expiresAtMs: Long,
) {
    val isRead: Boolean get() = action.startsWith("read.")

    val title: String
        get() = when {
            isRead -> "允许电脑读取文件？"
            action == "write.put" -> "允许写入文件？"
            action == "write.mkdir" -> "允许创建文件夹？"
            action == "write.move" -> "允许移动 / 重命名？"
            action == "write.delete" -> "允许删除（移入回收站）？"
            action == "inbox.clear" -> "允许清空收件箱？"
            else -> "允许电脑操作手机文件？"
        }

    fun summary(): String {
        val sizeText = bytes?.let { " · ${formatBytes(it)}" } ?: ""
        return when {
            action == "write.move" -> "$path → $targetPath$sizeText"
            else -> "${path ?: ""}$sizeText"
        }
    }

    private fun formatBytes(n: Long): String = when {
        n >= 1_048_576 -> String.format(java.util.Locale.US, "%.1f MB", n / 1_048_576.0)
        n >= 1024 -> String.format(java.util.Locale.US, "%.1f KB", n / 1024.0)
        else -> "$n B"
    }
}

/**
 * Phone-side write approval state machine (protocol v0.3 §6.10).
 *
 * Overwrite/move/delete/inbox-clear requests are validated by the HTTP transport first,
 * then queued here as a pending [WriteApprovalInfo] (60 s TTL). New files/directories bypass
 * this queue. The UI approves or denies;
 * approval runs the supplied closure on the caller's thread and stores either its JSON result
 * or the failure. The PC polls `/v1/fs/approval` until a terminal state. Pure JVM, unit-tested.
 */
class WriteApprovalServer(
    private val audit: AuditLog? = null,
    private val clock: () -> Long = { System.currentTimeMillis() },
) {
    interface Listener {
        fun onPendingChanged(pending: List<WriteApprovalInfo>)
        fun onFinished(info: WriteApprovalInfo, decision: String)
    }

    @Volatile
    var listener: Listener? = null

    private val lock = ReentrantLock()
    private val changed = lock.newCondition()
    private val records = HashMap<String, Record>()

    private class Record(
        val info: WriteApprovalInfo,
        val run: () -> JsonObject,
        var decision: String = "pending",
        var result: JsonObject? = null,
        var error: JsonObject? = null,
        var retainUntil: Long = 0L,
    )

    /**
     * Queue an operation for approval. Returns the 202 response body:
     * `{status:"pending", approvalId, action, path?, targetPath?, bytes?, expiresInSec}`.
     */
    fun submit(
        action: String,
        path: String?,
        targetPath: String?,
        bytes: Long?,
        client: LinkClient,
        run: () -> JsonObject,
    ): JsonObject {
        val now = clock()
        val info: WriteApprovalInfo
        lock.withLock {
            pruneLocked(now)
            val id = PairingCrypto.randomHex(12)
            info = WriteApprovalInfo(
                approvalId = id,
                action = action,
                path = path,
                targetPath = targetPath,
                bytes = bytes,
                clientId = client.clientId,
                clientName = client.clientName,
                createdAtMs = now,
                expiresAtMs = now + Protocol.APPROVAL_TTL_MS,
            )
            records[id] = Record(info, run)
        }
        notifyPending()
        val reply = jsonObject()
            .put("status", "pending")
            .put("approvalId", info.approvalId)
            .put("action", info.action)
            .put("expiresInSec", (Protocol.APPROVAL_TTL_MS / 1000).toInt())
        path?.let { reply.put("path", it) }
        targetPath?.let { reply.put("targetPath", it) }
        bytes?.let { reply.put("bytes", it) }
        return reply
    }

    /** Long-poll `/v1/fs/approval?approvalId=&wait=`. @throws ProtocolError 404 when unknown. */
    fun handleStatus(approvalId: String, waitMs: Long): String {
        if (approvalId.isEmpty()) throw ProtocolError(400, "bad_request", "missing query parameter: approvalId")
        if (waitMs < 0 || waitMs > Protocol.APPROVAL_POLL_MAX_MS) {
            throw ProtocolError(400, "bad_request", "wait must be between 0 and ${Protocol.APPROVAL_POLL_MAX_MS}")
        }
        val deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(waitMs)
        return lock.withLock {
            while (true) {
                val now = clock()
                pruneLocked(now)
                val rec = records[approvalId]
                    ?: throw ProtocolError(404, "not_found", "approval request not found or expired")
                if (rec.decision != "pending") return statusJson(rec)
                val remaining = deadlineNanos - System.nanoTime()
                if (remaining <= 0) return statusJson(rec)
                val untilExpiry = TimeUnit.MILLISECONDS.toNanos((rec.info.expiresAtMs - now).coerceAtLeast(1))
                try {
                    changed.awaitNanos(minOf(remaining, untilExpiry))
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    return statusJson(rec)
                }
            }
            @Suppress("UNREACHABLE_CODE")
            ""
        }
    }

    private fun statusJson(rec: Record): String {
        val o = jsonObject().put("status", rec.decision).put("action", rec.info.action)
        when (rec.decision) {
            "approved" -> rec.result?.let { o.put("result", it) }
            "failed" -> rec.error?.let { o.put("error", it) }
        }
        return o.toString()
    }

    fun approve(approvalId: String): Boolean {
        var finished: WriteApprovalInfo? = null
        var finalDecision = "approved"
        val ok: Boolean = lock.withLock {
            val now = clock()
            pruneLocked(now)
            val rec = records[approvalId] ?: return false
            if (rec.decision != "pending") return false
            if (now >= rec.info.expiresAtMs) {
                markExpiredLocked(rec, now)
                true
            } else {
                try {
                    rec.result = rec.run()
                    rec.decision = "approved"
                    rec.retainUntil = now + Protocol.APPROVAL_RETAIN_MS
                    audit?.log(rec.info.action, rec.info.clientId, rec.info.clientName, rec.info.path, rec.info.targetPath, true)
                } catch (e: ProtocolError) {
                    rec.decision = "failed"
                    rec.error = jsonObjectOf("code" to e.code, "message" to e.message)
                    rec.retainUntil = now + Protocol.APPROVAL_RETAIN_MS
                    audit?.log(
                        rec.info.action, rec.info.clientId, rec.info.clientName, rec.info.path, rec.info.targetPath,
                        false, "${e.code}: ${e.message}",
                    )
                } catch (e: Exception) {
                    rec.decision = "failed"
                    rec.error = jsonObjectOf("code" to "internal", "message" to (e.message ?: "operation failed"))
                    rec.retainUntil = now + Protocol.APPROVAL_RETAIN_MS
                    audit?.log(
                        rec.info.action, rec.info.clientId, rec.info.clientName, rec.info.path, rec.info.targetPath,
                        false, e.message ?: "internal",
                    )
                }
                finished = rec.info
                finalDecision = rec.decision
                changed.signalAll()
                true
            }
        }
        finished?.let { listener?.onFinished(it, finalDecision) }
        if (ok) notifyPending()
        return ok
    }

    fun deny(approvalId: String): Boolean {
        var finished: WriteApprovalInfo? = null
        var did = false
        lock.withLock {
            val now = clock()
            pruneLocked(now)
            val rec = records[approvalId] ?: return false
            if (rec.decision != "pending") return false
            rec.decision = "denied"
            rec.retainUntil = now + Protocol.APPROVAL_RETAIN_MS
            audit?.log(
                "${rec.info.action}.denied", rec.info.clientId, rec.info.clientName, rec.info.path, rec.info.targetPath,
                false, "denied on phone",
            )
            finished = rec.info
            did = true
            changed.signalAll()
        }
        finished?.let { listener?.onFinished(it, "denied") }
        if (did) notifyPending()
        return did
    }

    fun pendingSnapshot(): List<WriteApprovalInfo> = lock.withLock {
        pruneLocked(clock())
        records.values.filter { it.decision == "pending" }.map { it.info }.sortedBy { it.createdAtMs }
    }

    fun pruneAndList(): List<WriteApprovalInfo> {
        var before = 0
        var after = 0
        val list: List<WriteApprovalInfo>
        lock.withLock {
            before = records.values.count { it.decision == "pending" }
            pruneLocked(clock())
            val pending = records.values.filter { it.decision == "pending" }.map { it.info }.sortedBy { it.createdAtMs }
            after = pending.size
            list = pending
        }
        if (before != after) listener?.onPendingChanged(list)
        return list
    }

    /** Deny pending requests when the link service stops so PCs fail fast (records retained briefly). */
    fun onServiceStopped() {
        val pending = pendingSnapshot()
        for (p in pending) deny(p.approvalId)
    }

    private fun markExpiredLocked(rec: Record, now: Long) {
        rec.decision = "expired"
        rec.retainUntil = now + Protocol.APPROVAL_RETAIN_MS
        audit?.log(
            "${rec.info.action}.expired", rec.info.clientId, rec.info.clientName, rec.info.path, rec.info.targetPath,
            false, "expired before approval",
        )
    }

    private fun pruneLocked(now: Long) {
        val it = records.entries.iterator()
        while (it.hasNext()) {
            val rec = it.next().value
            if (rec.decision == "pending" && now >= rec.info.expiresAtMs) {
                markExpiredLocked(rec, now)
            }
            if (rec.decision != "pending" && rec.retainUntil > 0 && now > rec.retainUntil) {
                it.remove()
            }
        }
    }

    private fun notifyPending() {
        listener?.onPendingChanged(pendingSnapshot())
    }
}
