package dev.phonebridge.protocol

/** Validated POST /v1/control command, kept platform-independent for JVM unit tests. */
data class ControlCommand(
    val action: String,
    val x: Float = 0f,
    val y: Float = 0f,
    val x2: Float = 0f,
    val y2: Float = 0f,
    val durationMs: Long = 0L,
    val key: String? = null,
    val text: String? = null,
) {
    companion object {
        private val KEYS = setOf("back", "home", "recents", "notifications", "quick_settings")

        fun parse(body: Map<String, Any?>): ControlCommand {
            val action = (body["action"] as? String)?.trim()?.lowercase()
                ?: throw bad("missing field: action")
            return when (action) {
                "tap" -> ControlCommand(action, x = coordinate(body, "x"), y = coordinate(body, "y"), durationMs = 50L)
                "long_press" -> ControlCommand(
                    action,
                    x = coordinate(body, "x"),
                    y = coordinate(body, "y"),
                    durationMs = duration(body, 700L, 100L, 10_000L),
                )
                "swipe" -> ControlCommand(
                    action,
                    x = coordinate(body, "x"),
                    y = coordinate(body, "y"),
                    x2 = coordinate(body, "x2"),
                    y2 = coordinate(body, "y2"),
                    durationMs = duration(body, 300L, 50L, 5_000L),
                )
                "key" -> {
                    val key = (body["key"] as? String)?.trim()?.lowercase()
                    if (key !in KEYS) throw bad("key must be one of: " + KEYS.joinToString(", "))
                    ControlCommand(action, key = key)
                }
                "set_text" -> {
                    val text = body["text"] as? String ?: throw bad("missing field: text")
                    if (text.length > 4096) throw bad("text must be at most 4096 characters")
                    ControlCommand(action, text = text)
                }
                else -> throw bad("action must be one of: tap, long_press, swipe, key, set_text")
            }
        }

        private fun coordinate(body: Map<String, Any?>, name: String): Float {
            val n = body[name] as? Number ?: throw bad("missing numeric field: $name")
            val v = n.toFloat()
            if (!v.isFinite() || v < 0f || v > 20_000f) throw bad("$name must be between 0 and 20000")
            return v
        }

        private fun duration(body: Map<String, Any?>, default: Long, min: Long, max: Long): Long {
            val raw = body["durationMs"] ?: return default
            val number = raw as? Number ?: throw bad("durationMs must be an integer")
            val double = number.toDouble()
            if (!double.isFinite() || double != kotlin.math.floor(double)) throw bad("durationMs must be an integer")
            val n = number.toLong()
            if (n < min || n > max) throw bad("durationMs must be between $min and $max")
            return n
        }

        private fun bad(message: String): ProtocolError = ProtocolError(400, "bad_request", message)
    }
}
