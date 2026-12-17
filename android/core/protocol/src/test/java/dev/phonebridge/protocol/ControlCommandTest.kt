package dev.phonebridge.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Test

class ControlCommandTest {
    @Test fun parsesGesturesAndDefaults() {
        val tap = ControlCommand.parse(JsonParser.parseObject("{\"action\":\"tap\",\"x\":120,\"y\":340.5}"))
        assertEquals("tap", tap.action)
        assertEquals(120f, tap.x)
        assertEquals(340.5f, tap.y)
        assertEquals(50L, tap.durationMs)

        val swipe = ControlCommand.parse(JsonParser.parseObject(
            "{\"action\":\"swipe\",\"x\":1,\"y\":2,\"x2\":300,\"y2\":400}",
        ))
        assertEquals(300L, swipe.durationMs)
        assertEquals(400f, swipe.y2)

        val press = ControlCommand.parse(JsonParser.parseObject(
            "{\"action\":\"long_press\",\"x\":1,\"y\":2,\"durationMs\":900}",
        ))
        assertEquals(900L, press.durationMs)
    }

    @Test fun parsesKeysAndText() {
        assertEquals("back", ControlCommand.parse(JsonParser.parseObject("{\"action\":\"key\",\"key\":\"back\"}")).key)
        assertEquals("你好 PhoneBridge", ControlCommand.parse(JsonParser.parseObject(
            "{\"action\":\"set_text\",\"text\":\"你好 PhoneBridge\"}",
        )).text)
    }

    @Test fun rejectsInvalidCommands() {
        val invalid = listOf(
            "{}",
            "{\"action\":\"tap\",\"x\":-1,\"y\":2}",
            "{\"action\":\"swipe\",\"x\":1,\"y\":2}",
            "{\"action\":\"key\",\"key\":\"power\"}",
            "{\"action\":\"set_text\"}",
            "{\"action\":\"long_press\",\"x\":1,\"y\":2,\"durationMs\":99999}",
            "{\"action\":\"long_press\",\"x\":1,\"y\":2,\"durationMs\":1.5}",
        )
        for (json in invalid) {
            try {
                ControlCommand.parse(JsonParser.parseObject(json))
                fail("expected ProtocolError for $json")
            } catch (e: ProtocolError) {
                assertEquals(400, e.status)
                assertEquals("bad_request", e.code)
            }
        }
    }
}
