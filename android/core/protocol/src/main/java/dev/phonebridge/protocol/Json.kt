package dev.phonebridge.protocol

/**
 * Minimal JSON writer for the phone side (the server only serialises; it never parses JSON).
 * Zero third-party dependencies keeps this module a plain Kotlin/JVM library.
 */
class JsonObject internal constructor(internal val fields: LinkedHashMap<String, Any?>) {
    fun put(key: String, value: Any?): JsonObject {
        fields[key] = value
        return this
    }

    override fun toString(): String = render(this)
}

class JsonArray internal constructor(internal val items: ArrayList<Any?>) {
    fun add(value: Any?): JsonArray {
        items.add(value)
        return this
    }

    val size: Int get() = items.size

    override fun toString(): String = render(this)
}

fun jsonObject(): JsonObject = JsonObject(LinkedHashMap())

fun jsonArray(): JsonArray = JsonArray(ArrayList())

fun jsonObjectOf(vararg pairs: Pair<String, Any?>): JsonObject {
    val obj = jsonObject()
    for ((k, v) in pairs) obj.put(k, v)
    return obj
}

private fun render(value: Any?): String {
    val sb = StringBuilder()
    write(sb, value)
    return sb.toString()
}

private fun write(sb: StringBuilder, value: Any?) {
    when (value) {
        null -> sb.append("null")
        is String -> writeString(sb, value)
        is Boolean -> sb.append(if (value) "true" else "false")
        is Int, is Long, is Short, is Byte -> sb.append(value.toString())
        is Float -> if (value.isFinite()) sb.append(value.toString()) else sb.append("null")
        is Double -> if (value.isFinite()) sb.append(value.toString()) else sb.append("null")
        is JsonObject -> {
            sb.append('{')
            var first = true
            for ((k, v) in value.fields) {
                if (!first) sb.append(',')
                first = false
                writeString(sb, k)
                sb.append(':')
                write(sb, v)
            }
            sb.append('}')
        }
        is JsonArray -> {
            sb.append('[')
            for ((i, item) in value.items.withIndex()) {
                if (i > 0) sb.append(',')
                write(sb, item)
            }
            sb.append(']')
        }
        else -> writeString(sb, value.toString())
    }
}

private fun writeString(sb: StringBuilder, s: String) {
    sb.append('"')
    for (ch in s) {
        when (ch) {
            '"' -> sb.append("\\\"")
            '\\' -> sb.append("\\\\")
            '\b' -> sb.append("\\b")
            '\u000C' -> sb.append("\\f")
            '\n' -> sb.append("\\n")
            '\r' -> sb.append("\\r")
            '\t' -> sb.append("\\t")
            else -> if (ch < ' ') sb.append("\\u").append(ch.code.toString(16).padStart(4, '0')) else sb.append(ch)
        }
    }
    sb.append('"')
}
