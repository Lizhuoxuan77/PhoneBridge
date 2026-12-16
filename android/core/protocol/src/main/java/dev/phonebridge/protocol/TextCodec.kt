package dev.phonebridge.protocol

import java.nio.charset.Charset

/**
 * Text decoding for `/v1/fs/read_text`: encoding detection/selection (auto | utf-8 | gbk |
 * utf-16 | utf-16le | utf-16be) plus 1-based line range selection. Pure JVM, unit-tested.
 */
object TextCodec {
    data class Decoded(val text: String, val encoding: String)

    data class LineSpec(val start: Int, val end: Int?)

    data class LineSelection(
        val text: String,
        val lineStart: Int,
        val lineEnd: Int,
        val totalLines: Int,
        val truncated: Boolean,
    )

    private val LINE_SPLIT = Regex("\r\n|\n|\r")
    private val LINES_SPEC = Regex("^(\\d+)(?:-(\\d*))?$")

    fun normalizeEncoding(raw: String?): String {
        val key = (raw ?: "auto").trim().lowercase()
        return when (key) {
            "auto" -> "auto"
            "utf-8", "utf8" -> "utf-8"
            "gbk" -> "gbk"
            "utf-16", "utf16" -> "utf-16"
            "utf-16le", "utf16le" -> "utf-16le"
            "utf-16be", "utf16be" -> "utf-16be"
            else -> throw ProtocolError(400, "bad_request", "encoding must be auto, utf-8, gbk, utf-16, utf-16le or utf-16be")
        }
    }

    /** @return detected encoding + BOM length, or null when there is no BOM. */
    fun detectBom(bytes: ByteArray): Pair<String, Int>? {
        if (bytes.size >= 3 && bytes[0] == 0xEF.toByte() && bytes[1] == 0xBB.toByte() && bytes[2] == 0xBF.toByte()) {
            return "utf-8" to 3
        }
        if (bytes.size >= 2 && bytes[0] == 0xFF.toByte() && bytes[1] == 0xFE.toByte()) return "utf-16le" to 2
        if (bytes.size >= 2 && bytes[0] == 0xFE.toByte() && bytes[1] == 0xFF.toByte()) return "utf-16be" to 2
        return null
    }

    private fun charsetFor(encoding: String): Charset = when (encoding) {
        "gbk" -> Charset.forName("GBK")
        "utf-16le" -> Charsets.UTF_16LE
        "utf-16be" -> Charsets.UTF_16BE
        else -> Charsets.UTF_8
    }

    fun decode(bytes: ByteArray, requestedRaw: String?): Decoded {
        val requested = normalizeEncoding(requestedRaw)
        var encoding = requested
        var slice = bytes
        if (requested == "auto" || requested == "utf-16") {
            val bom = detectBom(bytes)
            if (bom != null) {
                encoding = bom.first
                slice = bytes.copyOfRange(bom.second, bytes.size)
            } else {
                encoding = if (requested == "utf-16") "utf-16le" else "utf-8"
            }
        } else if (requested == "utf-8") {
            val bom = detectBom(bytes)
            if (bom != null && bom.first == "utf-8") slice = bytes.copyOfRange(bom.second, bytes.size)
        }
        var text = String(slice, charsetFor(encoding))
        if (text.isNotEmpty() && text[0] == '\uFEFF') text = text.substring(1)
        return Decoded(text, encoding)
    }

    fun parseLinesSpec(raw: String?): LineSpec? {
        if (raw == null || raw.trim().isEmpty()) return null
        val m = LINES_SPEC.matchEntire(raw.trim())
            ?: throw ProtocolError(400, "bad_request", "lines must look like '10-20', '10-' or '10'")
        val start = m.groupValues[1].toLongOrNull()
        if (start == null || start < 1 || start > Int.MAX_VALUE) {
            throw ProtocolError(400, "bad_request", "lines start must be >= 1")
        }
        val endRaw = m.groupValues[2]
        val hasDash = m.value.contains('-')
        val end: Int? = if (!hasDash) start.toInt() else if (endRaw.isEmpty()) null else {
            val e = endRaw.toLongOrNull()
            if (e == null || e > Int.MAX_VALUE || e < start) {
                throw ProtocolError(400, "bad_request", "lines end must be >= start")
            }
            e.toInt()
        }
        return LineSpec(start.toInt(), end)
    }

    /** Split into lines; a trailing newline does not produce an extra empty line. */
    fun splitLines(text: String): List<String> {
        if (text.isEmpty()) return emptyList()
        val parts = text.split(LINE_SPLIT).toMutableList()
        if (parts.size > 1 && parts[parts.size - 1].isEmpty()) parts.removeAt(parts.size - 1)
        return parts
    }

    fun selectLines(text: String, spec: LineSpec, maxChars: Int = Protocol.MAX_TEXT_READ): LineSelection {
        val parts = splitLines(text)
        val totalLines = parts.size
        val endLine = if (spec.end == null) totalLines else minOf(spec.end, totalLines)
        val lineEnd = maxOf(0, endLine)
        var picked = ""
        if (spec.start <= totalLines && endLine >= spec.start) {
            picked = parts.subList(spec.start - 1, endLine).joinToString("\n")
        }
        var truncated = false
        if (picked.length > maxChars) {
            picked = picked.substring(0, maxChars)
            truncated = true
        }
        return LineSelection(picked, spec.start, lineEnd, totalLines, truncated)
    }
}
