package dev.phonebridge.protocol

import dev.phonebridge.protocol.ble.BleRendezvous
import dev.phonebridge.protocol.fs.FsNode
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.security.MessageDigest

class ProtocolTest {

    // ---- VirtualPath ----

    @Test fun pathRootIsEmptyList() {
        assertEquals(emptyList<String>(), VirtualPath.parse("/"))
        assertEquals("/", VirtualPath.join(emptyList()))
    }

    @Test fun pathSegments() {
        val segs = VirtualPath.parse("/files/Download/a.pdf")
        assertEquals(listOf("files", "Download", "a.pdf"), segs)
        assertEquals("/files/Download/a.pdf", VirtualPath.join(segs))
    }

    @Test fun pathRejectsMissingAndRelative() {
        assertProtocolError("bad_request", 400) { VirtualPath.parse(null) }
        assertProtocolError("invalid_path", 400) { VirtualPath.parse("files/x") }
        assertProtocolError("invalid_path", 400) { VirtualPath.parse("/a/../b") }
        assertProtocolError("invalid_path", 400) { VirtualPath.parse("/a//b") }
        assertProtocolError("invalid_path", 400) { VirtualPath.parse("/a/") }
        assertProtocolError("invalid_path", 400) { VirtualPath.parse("/a/./b") }
        assertProtocolError("invalid_path", 400) { VirtualPath.parse("/a\\b") }
    }

    // ---- HttpRange ----

    @Test fun rangeAbsentOrUnsupportedHeaderIsFull() {
        assertEquals(RangeResult.Full, HttpRange.parse(null, 10))
        assertEquals(RangeResult.Full, HttpRange.parse("  ", 10))
        assertEquals(RangeResult.Full, HttpRange.parse("items=0-3", 10))
        assertEquals(RangeResult.Full, HttpRange.parse("bytes=-", 10))
    }

    @Test fun rangePartialForms() {
        assertEquals(RangeResult.Partial(0, 3), HttpRange.parse("bytes=0-3", 10))
        assertEquals(RangeResult.Partial(5, 9), HttpRange.parse("bytes=5-", 10))
        assertEquals(RangeResult.Partial(7, 9), HttpRange.parse("bytes=-3", 10))
        assertEquals(RangeResult.Partial(0, 9), HttpRange.parse("bytes=-100", 10))
        assertEquals(RangeResult.Partial(0, 9), HttpRange.parse("bytes=0-100", 10))
        assertEquals(RangeResult.Partial(0, 0), HttpRange.parse("bytes=0-0", 1))
    }

    @Test fun rangeUnsatisfiable() {
        assertEquals(RangeResult.Unsatisfiable, HttpRange.parse("bytes=10-", 10))
        assertEquals(RangeResult.Unsatisfiable, HttpRange.parse("bytes=0-", 0))
        assertEquals(RangeResult.Unsatisfiable, HttpRange.parse("bytes=5-2", 10))
    }

    // ---- Json + DTOs ----

    @Test fun jsonWriterEscapesAndSerialises() {
        val obj = jsonObjectOf(
            "path" to "/a\"b\\c\n\t",
            "n" to 1,
            "big" to 9_000_000_000L,
            "flag" to true,
            "none" to null,
            "arr" to jsonArray().add("x").add(2).add(null),
            "obj" to jsonObjectOf("k" to "v"),
        )
        assertEquals(
            """{"path":"/a\"b\\c\n\t","n":1,"big":9000000000,"flag":true,"none":null,"arr":["x",2,null],"obj":{"k":"v"}}""",
            obj.toString(),
        )
    }

    @Test fun entryJsonShapesFileAndDir() {
        val file = fakeNode("a.txt", "text/plain", 12, 111L, isDir = false)
        val fileJson = entryJson("/files/a.txt", "a.txt", file)
        assertEquals(
            """{"path":"/files/a.txt","name":"a.txt","kind":"file","size":12,"mtimeMs":111,"mime":"text/plain"}""",
            fileJson.toString(),
        )

        val dir = fakeNode("Download", "", -1, null, isDir = true)
        assertEquals(
            """{"path":"/download","name":"download","kind":"dir","size":0}""",
            entryJson("/download", "download", dir).toString(),
        )

        val unknown = fakeNode("x.bin", "", -1, null, isDir = false)
        assertEquals(
            """{"path":"/files/x.bin","name":"x.bin","kind":"file","size":0,"mime":"application/octet-stream"}""",
            entryJson("/files/x.bin", "x.bin", unknown).toString(),
        )
    }

    @Test fun errorAndListJson() {
        assertEquals(
            """{"error":{"code":"not_found","message":"path not found: /x"}}""",
            errorJson("not_found", "path not found: /x").toString(),
        )
        val list = listJson("/", listOf(jsonObjectOf("name" to "A")), null)
        assertEquals("""{"path":"/","entries":[{"name":"A"}],"nextOffset":null}""", list.toString())
        val more = listJson("/", emptyList(), 200)
        assertEquals("""{"path":"/","entries":[],"nextOffset":200}""", more.toString())
    }

    @Test fun infoJsonCarriesProtoVersionLimitsAndMultiRoots() {
        val json = infoJson(
            "android-abc",
            "Pixel",
            "android",
            listOf(rootInfoJson("files", "Download"), rootInfoJson("dcim", "DCIM")),
            12345L,
        )
        val s = json.toString()
        assertTrue(s.contains(""""protoVersion":"0.1""""))
        assertTrue(s.contains(""""roots":[{"alias":"files","name":"Download","path":"/files"},{"alias":"dcim","name":"DCIM","path":"/dcim"}]"""))
        assertTrue(s.contains(""""maxTextReadBytes":262144"""))
        assertTrue(s.contains(""""timeMs":12345"""))
        assertFalse(s.contains("token"))
    }

    // ---- Discovery / BLE rendezvous ----

    @Test fun discoveryReplyJson() {
        assertEquals(
            """{"phonebridge":1,"deviceId":"android-1","deviceName":"LMR-AL00","platform":"android","port":8787}""",
            DiscoveryProtocol.replyJson("android-1", "LMR-AL00", 8787),
        )
    }

    @Test fun advertBytesMatchProtocol() {
        val deviceId = "android-c4564091dfcc"
        val payload = BleRendezvous.encodeAdvert(deviceId, 8787, "192.168.43.1", p2pReady = true)
        assertEquals(14, payload.size)
        assertEquals('P'.code.toByte(), payload[0])
        assertEquals('L'.code.toByte(), payload[1])
        assertEquals(1.toByte(), payload[2])
        assertEquals(3.toByte(), payload[3]) // bit0 ipv4 + bit1 p2p
        assertEquals(0x53.toByte(), payload[4]) // 8787 & 0xFF
        assertEquals(0x22.toByte(), payload[5]) // 8787 ushr 8
        assertEquals(192.toByte(), payload[6])
        assertEquals(168.toByte(), payload[7])
        assertEquals(43.toByte(), payload[8])
        assertEquals(1.toByte(), payload[9])
        val digest = MessageDigest.getInstance("SHA-256").digest(deviceId.toByteArray(Charsets.UTF_8))
        assertArrayEquals(digest.copyOfRange(0, 4), payload.copyOfRange(10, 14))

        val noIp = BleRendezvous.encodeAdvert(deviceId, 9001, null, p2pReady = false)
        assertEquals(0.toByte(), noIp[3])
        assertEquals(0x29.toByte(), noIp[4]) // 9001 = 0x2329
        assertEquals(0x23.toByte(), noIp[5])
        for (i in 6..9) assertEquals(0.toByte(), noIp[i])
    }

    @Test fun gattInfoJsonReadyAndNotReady() {
        val ready = BleRendezvous.gattInfoJson(true, "192.168.49.1", "DIRECT-x", "PhoneBridge", 8787, "LMR-AL00")
        assertEquals(
            """{"v":1,"ready":true,"port":8787,"deviceName":"LMR-AL00","goIp":"192.168.49.1","ssid":"DIRECT-x","p2pDeviceName":"PhoneBridge"}""",
            ready,
        )
        val notReady = BleRendezvous.gattInfoJson(false, null, null, null, 8787, "LMR-AL00")
        assertEquals("""{"v":1,"ready":false,"port":8787,"deviceName":"LMR-AL00"}""", notReady)
        val noOptional = BleRendezvous.gattInfoJson(true, "192.168.49.1", " ", "", 8787, "LMR-AL00")
        assertEquals("""{"v":1,"ready":true,"port":8787,"deviceName":"LMR-AL00","goIp":"192.168.49.1"}""", noOptional)
    }

    // ---- helpers ----

    private fun fakeNode(
        name: String,
        mime: String,
        size: Long,
        mtime: Long?,
        isDir: Boolean,
    ): FsNode = object : FsNode {
        override val docId: String = "doc-$name"
        override val name: String = name
        override val mime: String = mime
        override val size: Long = size
        override val lastModifiedMs: Long? = mtime
        override val isDir: Boolean = isDir
    }

    private fun assertProtocolError(code: String, status: Int, block: () -> Unit) {
        try {
            block()
            fail("expected ProtocolError $code")
        } catch (e: ProtocolError) {
            assertEquals(code, e.code)
            assertEquals(status, e.status)
        }
    }
}
