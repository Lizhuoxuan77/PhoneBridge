package dev.phonebridge.protocol

/** Protocol v0.3 constants shared by every endpoint implementation (see docs/protocol.md). */
object Protocol {
    const val PROTO_VERSION = "0.3"
    const val DEFAULT_PORT = 8787
    const val DISCOVERY_PORT = 8788

    const val MAX_TEXT_READ = 262_144
    const val MAX_TEXT_FILE = 1_048_576
    const val MAX_LIST_LIMIT = 1000
    const val MAX_SEARCH_LIMIT = 500
    const val MAX_RECENT_LIMIT = 200
    const val DEFAULT_LIST_LIMIT = 200
    const val DEFAULT_SEARCH_LIMIT = 50
    const val DEFAULT_RECENT_LIMIT = 50
    const val SEARCH_MAX_VISITED = 20_000
    const val SEARCH_MATCH_CAP = 2000
    const val SEARCH_TIMEOUT_MS = 3000L

    const val MAX_WRITE_BYTES = 67_108_864
    const val MAX_ZIP_FILES = 20
    const val MAX_ZIP_BYTES = 268_435_456
    const val INDEX_MAX_AGE_MS = 60_000L
    const val APPROVAL_TTL_MS = 60_000L
    const val APPROVAL_RETAIN_MS = 300_000L
    const val APPROVAL_POLL_MAX_MS = 25_000L
    const val AUDIT_MAX = 500
    const val TRASH_DIR = ".phonebridge-trash"
    val TEXT_ENCODINGS = listOf("utf-8", "gbk", "utf-16le", "utf-16be")
}
