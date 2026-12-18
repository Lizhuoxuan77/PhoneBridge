package dev.phonebridge.protocol

import java.nio.ByteBuffer
import org.junit.Assert.assertEquals
import org.junit.Test

class CastProtocolTest {
    @Test fun writesBoundedBigEndianFrames() {
        val payload = byteArrayOf(0, 0, 0, 1, 0x65, 9, 8, 7)
        val out = CastProtocol.frame(payload, CastProtocol.FLAG_KEY_FRAME, 720, 1280, 66_666L, 42L)
        val b = ByteBuffer.wrap(out)
        assertEquals('P'.code.toByte(), b.get())
        assertEquals('B'.code.toByte(), b.get())
        assertEquals('V'.code.toByte(), b.get())
        assertEquals('1'.code.toByte(), b.get())
        assertEquals(32, b.short.toInt())
        assertEquals(2, b.short.toInt())
        assertEquals(720, b.int)
        assertEquals(1280, b.int)
        assertEquals(66_666L, b.long)
        assertEquals(42, b.int)
        assertEquals(payload.size, b.int)
        assertEquals(32 + payload.size, out.size)
    }

    @Test fun validatesVideoParameters() {
        val config = CastVideoConfig.fromQuery(mapOf("maxWidth" to "1080", "fps" to "30", "bitrate" to "4000000"))
        assertEquals(1080, config.maxWidth)
        assertEquals(30, config.fps)
        assertEquals(4_000_000, config.bitrate)
        try {
            CastVideoConfig.fromQuery(mapOf("fps" to "60"))
            throw AssertionError("expected ProtocolError")
        } catch (e: ProtocolError) {
            assertEquals("bad_request", e.code)
        }
    }
}
