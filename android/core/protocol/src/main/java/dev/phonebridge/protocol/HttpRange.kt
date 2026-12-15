package dev.phonebridge.protocol

/** Single-range HTTP `Range: bytes=...` parsing (docs/protocol.md §6.6). */
sealed interface RangeResult {
    /** No usable single-range header: serve 200 with the full content. */
    data object Full : RangeResult

    /** Inclusive byte range to serve as 206. */
    data class Partial(val start: Long, val endInclusive: Long) : RangeResult

    /** Range outside the file: caller answers 416 with `Content-Range: bytes *\/size`. */
    data object Unsatisfiable : RangeResult
}

object HttpRange {
    private val RANGE_RE = Regex("^bytes=(\\d*)-(\\d*)$")

    /** @throws ProtocolError 400 `bad_request` when the header is a malformed `bytes=` range. */
    fun parse(header: String?, size: Long): RangeResult {
        if (header.isNullOrBlank()) return RangeResult.Full
        val m = RANGE_RE.matchEntire(header.trim()) ?: return RangeResult.Full
        val g1 = m.groupValues[1]
        val g2 = m.groupValues[2]
        if (g1.isEmpty() && g2.isEmpty()) return RangeResult.Full

        val start: Long
        var end = size - 1
        if (g1.isEmpty()) {
            val suffix = g2.toLongOrNull() ?: throw ProtocolError(400, "bad_request", "invalid Range header")
            start = maxOf(0L, size - suffix)
        } else {
            start = g1.toLongOrNull() ?: throw ProtocolError(400, "bad_request", "invalid Range header")
            if (g2.isNotEmpty()) {
                val e = g2.toLongOrNull() ?: throw ProtocolError(400, "bad_request", "invalid Range header")
                end = minOf(e, size - 1)
            }
        }
        if (start < 0 || start >= size || start > end) return RangeResult.Unsatisfiable
        return RangeResult.Partial(start, end)
    }
}
