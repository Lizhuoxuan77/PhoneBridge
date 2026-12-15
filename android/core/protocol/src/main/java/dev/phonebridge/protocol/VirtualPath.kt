package dev.phonebridge.protocol

/** Virtual path rules: absolute, '/'-separated, no empty/"."/".."/backslash/NUL segments. */
object VirtualPath {
    const val ROOT = "/"

    /** Parse the raw `path` query parameter into segments; `"/"` is the empty segment list. */
    fun parse(raw: String?, key: String = "path"): List<String> {
        val value = raw ?: throw ProtocolError(400, "bad_request", "missing query parameter: $key")
        if (value == ROOT) return emptyList()
        if (!value.startsWith("/")) throw ProtocolError(400, "invalid_path", "path must be absolute: $value")
        val segs = value.substring(1).split('/')
        for (seg in segs) {
            if (seg.isEmpty() || seg == "." || seg == ".." || seg.contains('\\') || seg.contains('\u0000')) {
                throw ProtocolError(400, "invalid_path", "illegal path segment in '$value'")
            }
        }
        return segs
    }

    fun join(segs: List<String>): String = if (segs.isEmpty()) ROOT else "/" + segs.joinToString("/")
}
