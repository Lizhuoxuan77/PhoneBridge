package dev.phonebridge.protocol

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream

/** Continuous H.264 casting parameters and PBV1 wire framing (protocol §6.18). */
data class CastVideoConfig(
    val maxWidth: Int = 720,
    val fps: Int = 15,
    val bitrate: Int = 2_000_000,
) {
    init {
        require(maxWidth in 320..1920) { "maxWidth must be between 320 and 1920" }
        require(fps in 1..30) { "fps must be between 1 and 30" }
        require(bitrate in 250_000..12_000_000) { "bitrate must be between 250000 and 12000000" }
    }

    companion object {
        fun fromQuery(query: Map<String, String>): CastVideoConfig {
            fun int(name: String, default: Int, min: Int, max: Int): Int {
                val raw = query[name]
                if (raw.isNullOrEmpty()) return default
                val value = raw.toIntOrNull()
                    ?: throw ProtocolError(400, "bad_request", "$name must be an integer")
                if (value < min || value > max) {
                    throw ProtocolError(400, "bad_request", "$name must be between $min and $max")
                }
                return value
            }
            return CastVideoConfig(
                maxWidth = int("maxWidth", 720, 320, 1920),
                fps = int("fps", 15, 1, 30),
                bitrate = int("bitrate", 2_000_000, 250_000, 12_000_000),
            )
        }
    }
}

object CastProtocol {
    const val CONTENT_TYPE = "application/x-phonebridge-h264"
    const val FLAG_CODEC_CONFIG = 1
    const val FLAG_KEY_FRAME = 2
    const val HEADER_BYTES = 32
    const val MAX_PAYLOAD_BYTES = 8 * 1024 * 1024

    /** Big-endian PBV1 header + one Annex B encoded sample. */
    fun frame(
        payload: ByteArray,
        flags: Int,
        width: Int,
        height: Int,
        ptsUs: Long,
        sequence: Long,
    ): ByteArray {
        if (payload.size > MAX_PAYLOAD_BYTES) throw IllegalArgumentException("cast payload too large")
        require(sequence in 0..0xffffffffL) { "sequence out of range" }
        val out = ByteArrayOutputStream(HEADER_BYTES + payload.size)
        val data = DataOutputStream(out)
        data.write(byteArrayOf('P'.code.toByte(), 'B'.code.toByte(), 'V'.code.toByte(), '1'.code.toByte()))
        data.writeShort(HEADER_BYTES)
        data.writeShort(flags)
        data.writeInt(width)
        data.writeInt(height)
        data.writeLong(ptsUs)
        data.writeInt(sequence.toInt())
        data.writeInt(payload.size)
        data.write(payload)
        data.flush()
        return out.toByteArray()
    }
}
