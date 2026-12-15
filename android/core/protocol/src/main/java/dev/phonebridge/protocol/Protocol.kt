package dev.phonebridge.protocol

/** Protocol v0.1 constants shared by every endpoint implementation (see docs/protocol.md). */
object Protocol {
    const val PROTO_VERSION = "0.1"
    const val DEFAULT_PORT = 8787
    const val DISCOVERY_PORT = 8788

    const val MAX_TEXT_READ = 262_144
    const val MAX_TEXT_FILE = 1_048_576
    const val MAX_LIST_LIMIT = 1000
    const val MAX_SEARCH_LIMIT = 500
    const val DEFAULT_LIST_LIMIT = 200
    const val DEFAULT_SEARCH_LIMIT = 50
    const val SEARCH_MAX_VISITED = 20_000
    const val SEARCH_TIMEOUT_MS = 3000L
}
