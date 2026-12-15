package dev.phonebridge.protocol

/** A protocol-level failure: HTTP status + stable error code + optional extra headers. */
class ProtocolError(
    val status: Int,
    val code: String,
    override val message: String,
    val extraHeaders: Map<String, String> = emptyMap(),
) : Exception(message)
