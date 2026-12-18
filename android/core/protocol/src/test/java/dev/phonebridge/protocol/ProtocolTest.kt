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
        assertTrue(s.contains(""""protoVersion":"0.3""""))
        assertTrue(s.contains(""""capabilities":{"pairing":"ecdh-p256-sas-v1","recent":true,"thumbnail":true,"searchFilters":true,"index":true,"zip":true,"inbox":true,"audit":true,"writes":true,"screen":false,"control":false,"cast":false,"textEncodings":["utf-8","gbk","utf-16le","utf-16be"]}"""))
        assertTrue(s.contains(""""roots":[{"alias":"files","name":"Download","path":"/files","status":"ok","writable":false,"readMode":"allow","writeMode":"deny"},{"alias":"dcim","name":"DCIM","path":"/dcim","status":"ok","writable":false,"readMode":"allow","writeMode":"deny"}]"""))
        assertTrue(s.contains(""""maxTextReadBytes":262144"""))
        assertTrue(s.contains(""""maxRecentLimit":200"""))
        assertTrue(s.contains(""""timeMs":12345"""))
        assertFalse(s.contains("token"))
    }

    // ---- Pairing (protocol v0.2) ----

    @Test fun pairingCryptoSharedSecretSasAndSealRoundTrip() {
        val pc = PairingCrypto.generateKeyPair()
        val phone = PairingCrypto.generateKeyPair()
        val sharedPc = PairingCrypto.sharedSecret(pc.private, phone.public)
        val sharedPhone = PairingCrypto.sharedSecret(phone.private, pc.public)
        assertArrayEquals(sharedPc, sharedPhone)
        assertEquals(32, sharedPc.size)
        val sas = PairingCrypto.sasCode(sharedPc, "abc123")
        assertEquals(6, sas.length)
        assertEquals(sas, PairingCrypto.sasCode(sharedPhone, "abc123"))
        assertTrue(sas.all { it.isDigit() })
        assertEquals("${sas.substring(0, 3)} ${sas.substring(3)}", PairingCrypto.formatSas(sas))

        val token = PairingCrypto.newDeviceToken()
        val sealed = PairingCrypto.sealToken(token, sharedPhone, "abc123")
        assertEquals(token, PairingCrypto.openToken(sealed, sharedPc, "abc123"))
        // Wrong pairId fails authentication (SAS/context binding).
        try {
            PairingCrypto.openToken(sealed, sharedPc, "other")
            fail("expected decryption failure")
        } catch (_: Exception) {
        }
        assertEquals(64, PairingCrypto.sha256Hex("x").length)
    }

    @Test fun jsonParserObjectsArraysAndEscapes() {
        val obj = JsonParser.parseObject("""{"v":1,"name":"a\"b\n\u4e16","ok":true,"n":-2.5,"arr":[1,"x",null]}""")
        assertEquals(1L, obj["v"])
        assertEquals("a\"b\n世", obj["name"])
        assertEquals(true, obj["ok"])
        assertEquals(-2.5, obj["n"])
        assertEquals(listOf(1L, "x", null), obj["arr"])
        assertProtocolError("bad_request", 400) { JsonParser.parseObject("[1]") }
        assertProtocolError("bad_request", 400) { JsonParser.parseObject("{bad}") }
    }

    @Test fun pairingServerApproveFlowAndTokenSealing() {
        var now = 1_000_000L
        val server = PairingServer("android-test", "Test Phone", "android") { now }
        val client = PairingCrypto.generateKeyPair()
        val body = """{"v":1,"clientId":"pc-1","clientName":"DESKTOP","clientPlatform":"windows","pubKey":"${PairingCrypto.encodePublicKey(client.public)}"}"""
        val request = JsonParser.parseObject(server.handleRequest(body, "192.168.1.9"))
        val pairId = request["pairId"] as String
        assertEquals("android-test", request["phoneDeviceId"])
        assertEquals("Test Phone", request["phoneName"])
        assertEquals(60L, request["expiresInSec"])
        val pending = server.pendingSnapshot()
        assertEquals(1, pending.size)
        assertEquals("DESKTOP", pending[0].clientName)
        assertEquals(6, pending[0].sasCode.length)

        // Idempotent for the same clientId while pending
        val again = JsonParser.parseObject(server.handleRequest(body, "192.168.1.9"))
        assertEquals(pairId, again["pairId"])
        assertEquals(1, server.pendingSnapshot().size)

        val statusPending = JsonParser.parseObject(server.handleStatus(pairId, 0))
        assertEquals("pending", statusPending["status"])

        var storedToken: String? = null
        server.listener = object : PairingServer.Listener {
            override fun onPendingChanged(pending: List<PairRequestInfo>) {}
            override fun onApproved(request: PairRequestInfo, deviceToken: String) {
                storedToken = deviceToken
            }
        }
        assertTrue(server.approve(pairId))
        assertTrue(storedToken!!.isNotEmpty())
        val sharedPc = PairingCrypto.sharedSecret(client.private, PairingCrypto.decodePublicKey(request["pubKey"] as String))
        assertEquals(storedToken, PairingCrypto.openToken(JsonParser.parseObject(server.handleStatus(pairId, 0))["sealed"] as String, sharedPc, pairId))
        // Second approve is a no-op
        assertFalse(server.approve(pairId))

        // Deny flow
        val pair2 = JsonParser.parseObject(server.handleRequest(body, "192.168.1.9"))["pairId"] as String
        assertTrue(server.deny(pair2))
        assertEquals("denied", JsonParser.parseObject(server.handleStatus(pair2, 0))["status"])
        // Unknown pair id -> 404 not_found
        assertProtocolError("not_found", 404) { server.handleStatus("missing", 0) }
        assertProtocolError("bad_request", 400) { server.handleRequest("""{"v":2}""", "ip") }
        assertProtocolError("bad_request", 400) { server.handleRequest("""{"v":1,"clientId":"c","clientName":"n","pubKey":"bad"}""", "ip") }
    }

    @Test fun pairingServerExpiresAndLimitsPending() {
        var now = 5_000_000L
        val server = PairingServer("android-test", "Test Phone", "android") { now }
        fun req(id: String): String {
            val kp = PairingCrypto.generateKeyPair()
            return """{"v":1,"clientId":"$id","clientName":"PC-$id","pubKey":"${PairingCrypto.encodePublicKey(kp.public)}"}"""
        }
        val first = JsonParser.parseObject(server.handleRequest(req("a"), "ip"))["pairId"] as String
        val second = JsonParser.parseObject(server.handleRequest(req("b"), "ip"))["pairId"] as String
        server.handleRequest(req("c"), "ip")
        assertProtocolError("pairing_busy", 429) { server.handleRequest(req("d"), "ip") }

        // Expiry: after 60 s the pending request is expired, freeing capacity.
        now += PairingCrypto.TTL_MS + 1
        val third = JsonParser.parseObject(server.handleRequest(req("d"), "ip"))["pairId"] as String
        assertEquals("expired", JsonParser.parseObject(server.handleStatus(first, 0))["status"])
        assertEquals("expired", JsonParser.parseObject(server.handleStatus(second, 0))["status"])
        assertEquals(1, server.pendingSnapshot().size)
        assertEquals("pending", JsonParser.parseObject(server.handleStatus(third, 0))["status"])
        assertFalse(server.approve("unknown"))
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
