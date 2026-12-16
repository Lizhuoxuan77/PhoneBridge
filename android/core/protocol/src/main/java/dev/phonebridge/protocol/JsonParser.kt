package dev.phonebridge.protocol

/**
 * Minimal JSON parser for small protocol payloads (pairing requests, persisted records).
 * The server side is mostly a writer ([JsonObject]); this fills the gap for the few request
 * bodies it needs to read. Accepts RFC 8259 JSON with a depth limit.
 */
object JsonParser {
    fun parse(text: String): Any? {
        val state = State(text)
        val value = state.value(0)
        state.skipWs()
        if (!state.atEnd()) throw ProtocolError(400, "bad_request", "trailing characters in JSON")
        return value
    }

    @Suppress("UNCHECKED_CAST")
    fun parseObject(text: String): Map<String, Any?> {
        val parsed = parse(text)
        if (parsed !is Map<*, *>) throw ProtocolError(400, "bad_request", "JSON body must be an object")
        return parsed as Map<String, Any?>
    }

    private class State(private val s: String) {
        private var i = 0

        fun atEnd(): Boolean = i >= s.length

        fun skipWs() {
            while (i < s.length && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r')) i++
        }

        private fun fail(msg: String): Nothing = throw ProtocolError(400, "bad_request", msg)

        fun value(depth: Int): Any? {
            if (depth > 16) fail("JSON nested too deeply")
            skipWs()
            if (atEnd()) fail("unexpected end of JSON")
            return when (val c = s[i]) {
                '{' -> obj(depth + 1)
                '[' -> arr(depth + 1)
                '"' -> str()
                't' -> literal("true", true)
                'f' -> literal("false", false)
                'n' -> literal("null", null)
                else -> if (c == '-' || c in '0'..'9') num() else fail("unexpected character in JSON")
            }
        }

        private fun literal(word: String, value: Any?): Any? {
            if (!s.startsWith(word, i)) fail("invalid JSON literal")
            i += word.length
            return value
        }

        private fun obj(depth: Int): Map<String, Any?> {
            i++ // {
            val map = LinkedHashMap<String, Any?>()
            skipWs()
            if (!atEnd() && s[i] == '}') {
                i++
                return map
            }
            while (true) {
                skipWs()
                if (atEnd() || s[i] != '"') fail("expected JSON object key")
                val key = str()
                skipWs()
                if (atEnd() || s[i] != ':') fail("expected ':' in JSON object")
                i++
                map[key] = value(depth)
                skipWs()
                if (atEnd()) fail("unterminated JSON object")
                when (s[i]) {
                    ',' -> i++
                    '}' -> {
                        i++
                        return map
                    }
                    else -> fail("expected ',' or '}' in JSON object")
                }
            }
        }

        private fun arr(depth: Int): List<Any?> {
            i++ // [
            val list = ArrayList<Any?>()
            skipWs()
            if (!atEnd() && s[i] == ']') {
                i++
                return list
            }
            while (true) {
                list.add(value(depth))
                skipWs()
                if (atEnd()) fail("unterminated JSON array")
                when (s[i]) {
                    ',' -> i++
                    ']' -> {
                        i++
                        return list
                    }
                    else -> fail("expected ',' or ']' in JSON array")
                }
            }
        }

        private fun str(): String {
            i++ // opening quote
            val sb = StringBuilder()
            while (i < s.length) {
                val c = s[i++]
                when (c) {
                    '"' -> return sb.toString()
                    '\\' -> {
                        if (atEnd()) fail("unterminated escape")
                        when (val e = s[i++]) {
                            '"' -> sb.append('"')
                            '\\' -> sb.append('\\')
                            '/' -> sb.append('/')
                            'b' -> sb.append('\b')
                            'f' -> sb.append('\u000C')
                            'n' -> sb.append('\n')
                            'r' -> sb.append('\r')
                            't' -> sb.append('\t')
                            'u' -> {
                                if (i + 4 > s.length) fail("truncated \\u escape")
                                val hex = s.substring(i, i + 4)
                                val code = hex.toIntOrNull(16) ?: fail("invalid \\u escape")
                                sb.append(code.toChar())
                                i += 4
                            }
                            else -> fail("invalid escape: \\$e")
                        }
                    }
                    else -> if (c < ' ') fail("control character in JSON string") else sb.append(c)
                }
            }
            fail("unterminated JSON string")
        }

        private fun num(): Number {
            val start = i
            if (s[i] == '-') i++
            while (i < s.length && s[i] in '0'..'9') i++
            var isFloat = false
            if (i < s.length && s[i] == '.') {
                isFloat = true
                i++
                while (i < s.length && s[i] in '0'..'9') i++
            }
            if (i < s.length && (s[i] == 'e' || s[i] == 'E')) {
                isFloat = true
                i++
                if (i < s.length && (s[i] == '+' || s[i] == '-')) i++
                while (i < s.length && s[i] in '0'..'9') i++
            }
            val raw = s.substring(start, i)
            return if (isFloat) raw.toDoubleOrNull() ?: fail("invalid JSON number")
            else raw.toLongOrNull() ?: raw.toDoubleOrNull() ?: fail("invalid JSON number")
        }
    }
}
