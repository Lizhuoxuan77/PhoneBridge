package dev.phonebridge.protocol

/**
 * Bounded in-memory audit trail of security-relevant phone-side events (pairing, writes,
 * deletions, inbox clears). Newest first when queried; never stores tokens.
 */
class AuditLog(
    private val max: Int = Protocol.AUDIT_MAX,
    private val clock: () -> Long = { System.currentTimeMillis() },
) {
    data class Entry(
        val atMs: Long,
        val action: String,
        val clientId: String,
        val clientName: String,
        val path: String?,
        val targetPath: String?,
        val ok: Boolean,
        val detail: String?,
    )

    private val entries = ArrayDeque<Entry>()

    fun log(
        action: String,
        clientId: String,
        clientName: String,
        path: String? = null,
        targetPath: String? = null,
        ok: Boolean = true,
        detail: String? = null,
    ) {
        val e = Entry(clock(), action, clientId, clientName, path, targetPath, ok, detail)
        synchronized(entries) {
            entries.addLast(e)
            while (entries.size > max) entries.removeFirst()
        }
    }

    fun snapshot(): List<Entry> = synchronized(entries) { entries.toList() }

    /** Newest-first filtered query as the `/v1/audit` JSON body. */
    fun query(limit: Int, since: Long?, actionPrefix: String?): JsonObject {
        val all = snapshot().asReversed()
        val filtered = all.filter { e ->
            (since == null || e.atMs >= since) &&
                (actionPrefix.isNullOrEmpty() || e.action.startsWith(actionPrefix))
        }
        val arr = jsonArray()
        for (e in filtered.take(limit)) {
            val o = jsonObject()
                .put("atMs", e.atMs)
                .put("action", e.action)
                .put("clientId", e.clientId)
                .put("clientName", e.clientName)
                .put("ok", e.ok)
            e.path?.let { o.put("path", it) }
            e.targetPath?.let { o.put("targetPath", it) }
            e.detail?.let { o.put("detail", it) }
            arr.add(o)
        }
        return jsonObjectOf("entries" to arr, "total" to filtered.size)
    }
}
