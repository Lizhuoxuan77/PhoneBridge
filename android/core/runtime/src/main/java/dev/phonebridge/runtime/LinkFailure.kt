package dev.phonebridge.runtime

/** Failure classification used between transports/storage and the orchestrator. */
sealed class LinkFailure(message: String) : Exception(message) {
    /** Cannot serve at all: tear the whole session down and release the WakeLock. */
    class Fatal(reason: String) : LinkFailure(reason)

    /** Optional capability is off, the rest of the session keeps running. */
    class Degraded(reason: String) : LinkFailure(reason)

    class Io(reason: String, cause: Throwable? = null) : LinkFailure(reason)
}
