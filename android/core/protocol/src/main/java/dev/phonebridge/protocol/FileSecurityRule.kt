package dev.phonebridge.protocol

/** Ordered path rule shown in 安全中心 → 文件安全. Paths use the shared virtual namespace. */
data class FileSecurityRule(
    val id: String,
    val path: String,
    val read: String = "ask",
    val write: String = "ask",
    val delete: String = "ask",
)

enum class FileSecurityAction { READ, WRITE, DELETE }

object FileSecurityRules {
    val MODES = setOf("allow", "ask", "deny")

    fun normalizePath(raw: String): String {
        var value = raw.trim().replace('\\', '/')
        while (value.length > 1 && value.endsWith('/')) value = value.dropLast(1)
        if (!value.startsWith('/')) value = "/$value"
        val segs = VirtualPath.parse(value)
        if (Protocol.TRASH_DIR in segs) {
            throw ProtocolError(400, "invalid_path", "reserved path segment: ${Protocol.TRASH_DIR}")
        }
        return VirtualPath.join(segs)
    }

    fun matches(rulePath: String, vpath: String): Boolean =
        rulePath == "/" || vpath == rulePath || vpath.startsWith("$rulePath/")

    fun firstMatch(rules: List<FileSecurityRule>, vpath: String): FileSecurityRule? =
        rules.firstOrNull { matches(it.path, vpath) }

    fun mode(rule: FileSecurityRule, action: FileSecurityAction): String = when (action) {
        FileSecurityAction.READ -> rule.read
        FileSecurityAction.WRITE -> rule.write
        FileSecurityAction.DELETE -> rule.delete
    }

    fun modeFor(
        rules: List<FileSecurityRule>,
        vpath: String,
        action: FileSecurityAction,
        fallback: String,
    ): String = firstMatch(rules, vpath)?.let { mode(it, action) } ?: fallback

    /** Combine source and destination policies for move/rename. */
    fun strictest(a: String, b: String): String = when {
        a == "deny" || b == "deny" -> "deny"
        a == "ask" || b == "ask" -> "ask"
        else -> "allow"
    }
}
