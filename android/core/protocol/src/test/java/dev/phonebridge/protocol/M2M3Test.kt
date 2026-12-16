package dev.phonebridge.protocol

import dev.phonebridge.protocol.fs.BuiltIndex
import dev.phonebridge.protocol.fs.FsNode
import dev.phonebridge.protocol.fs.RootFs
import dev.phonebridge.protocol.fs.ServedRoot
import java.io.ByteArrayInputStream
import java.io.InputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class M2M3Test {

    // ---- TextCodec: encodings + line ranges ---------------------------------

    @Test fun gbkAndUtf16BomDecode() {
        val gbk = byteArrayOf(
            0xc4.toByte(), 0xe3.toByte(), 0xba.toByte(), 0xc3.toByte(), 0x0a,
            0xb5.toByte(), 0xda.toByte(), 0xb6.toByte(), 0xfe.toByte(), 0xd0.toByte(), 0xd0.toByte(), 0x0a,
        )
        val d = TextCodec.decode(gbk, "gbk")
        assertEquals("gbk", d.encoding)
        assertEquals("你好\n第二行\n", d.text)

        val utf16 = byteArrayOf(0xff.toByte(), 0xfe.toByte()) + "第一行\nsecond\n".toByteArray(Charsets.UTF_16LE)
        val auto = TextCodec.decode(utf16, "auto")
        assertEquals("utf-16le", auto.encoding)
        assertEquals("第一行\nsecond\n", auto.text)

        val be = byteArrayOf(0xfe.toByte(), 0xff.toByte()) + "AB".toByteArray(Charsets.UTF_16BE)
        val autoBe = TextCodec.decode(be, "auto")
        assertEquals("utf-16be", autoBe.encoding)
        assertEquals("AB", autoBe.text)

        val utf8Bom = byteArrayOf(0xef.toByte(), 0xbb.toByte(), 0xbf.toByte()) + "hi".toByteArray()
        val auto8 = TextCodec.decode(utf8Bom, "auto")
        assertEquals("utf-8", auto8.encoding)
        assertEquals("hi", auto8.text)
    }

    @Test fun invalidEncodingRejected() {
        try {
            TextCodec.normalizeEncoding("latin1")
            fail("expected ProtocolError")
        } catch (e: ProtocolError) {
            assertEquals(400, e.status)
            assertEquals("bad_request", e.code)
        }
    }

    @Test fun lineRangesAreOneBasedInclusive() {
        val text = "line one\nline two\nline three\nline four\nline five\n"
        val sel = TextCodec.selectLines(text, TextCodec.parseLinesSpec("2-3")!!)
        assertEquals("line two\nline three", sel.text)
        assertEquals(2, sel.lineStart)
        assertEquals(3, sel.lineEnd)
        assertEquals(5, sel.totalLines)
        assertFalse(sel.truncated)

        val open = TextCodec.selectLines(text, TextCodec.parseLinesSpec("4-")!!)
        assertEquals("line four\nline five", open.text)
        assertEquals(4, open.lineStart)
        assertEquals(5, open.lineEnd)

        val single = TextCodec.selectLines(text, TextCodec.parseLinesSpec("3")!!)
        assertEquals("line three", single.text)
        assertEquals(3, single.lineStart)
        assertEquals(3, single.lineEnd)

        val out = TextCodec.selectLines(text, TextCodec.parseLinesSpec("99-")!!)
        assertEquals("", out.text)
        assertEquals(5, out.totalLines)

        assertEquals(0, TextCodec.selectLines("", TextCodec.parseLinesSpec("1-")!!).totalLines)
        try {
            TextCodec.parseLinesSpec("abc")
            fail("expected ProtocolError")
        } catch (e: ProtocolError) {
            assertEquals("bad_request", e.code)
        }
        try {
            TextCodec.parseLinesSpec("5-2")
            fail("expected ProtocolError")
        } catch (e: ProtocolError) {
            assertEquals("bad_request", e.code)
        }
    }

    // ---- WriteApprovalServer: queue, approve, deny, expire, failed ----------

    private class FixedClock(var now: Long = 1_000_000L) {
        fun get(): Long = now
    }

    @Test fun approvalLifecycleAuditsEverything() {
        val clock = FixedClock()
        val audit = AuditLog(clock = clock::get)
        val server = WriteApprovalServer(audit, clock::get)
        var ran = 0
        val client = LinkClient("client-1", "DESKTOP-X")
        val pending = server.submit("write.put", "/docs/a.txt", null, 12L, client) {
            ran++
            jsonObjectOf("path" to "/docs/a.txt", "size" to 12L)
        }
        val id = pending.fields["approvalId"] as String
        assertEquals("pending", pending.fields["status"])
        assertEquals("write.put", pending.fields["action"])
        assertEquals(1, server.pendingSnapshot().size)
        assertEquals("/docs/a.txt", server.pendingSnapshot()[0].path)

        // status pending with wait=0
        val s0 = JsonParser.parseObject(server.handleStatus(id, 0))
        assertEquals("pending", s0["status"])
        assertEquals(0, ran)

        assertTrue(server.approve(id))
        assertEquals(1, ran)
        val s1 = JsonParser.parseObject(server.handleStatus(id, 0))
        assertEquals("approved", s1["status"])
        @Suppress("UNCHECKED_CAST")
        val result = s1["result"] as Map<String, Any?>
        assertEquals("/docs/a.txt", result["path"])
        assertFalse(server.approve(id)) // no double execution

        // deny path
        val p2 = server.submit("write.delete", "/docs/b.txt", null, null, client) { throw AssertionError("must not run") }
        val id2 = p2.fields["approvalId"] as String
        assertTrue(server.deny(id2))
        assertEquals("denied", JsonParser.parseObject(server.handleStatus(id2, 0))["status"])

        // execution failure becomes status=failed with error JSON
        val p3 = server.submit("write.mkdir", "/docs/c", null, null, client) {
            throw ProtocolError(409, "already_exists", "already exists: /docs/c")
        }
        val id3 = p3.fields["approvalId"] as String
        assertTrue(server.approve(id3))
        val s3 = JsonParser.parseObject(server.handleStatus(id3, 0))
        assertEquals("failed", s3["status"])
        @Suppress("UNCHECKED_CAST")
        val err = s3["error"] as Map<String, Any?>
        assertEquals("already_exists", err["code"])

        // expiry: pending record past TTL becomes expired, never runs
        var ranExpired = false
        val p4 = server.submit("write.put", "/docs/d.txt", null, 1L, client) { ranExpired = true; jsonObject() }
        val id4 = p4.fields["approvalId"] as String
        clock.now += Protocol.APPROVAL_TTL_MS + 1
        val s4 = JsonParser.parseObject(server.handleStatus(id4, 0))
        assertEquals("expired", s4["status"])
        assertFalse(server.approve(id4))
        assertFalse(ranExpired)

        // unknown id -> 404 not_found
        try {
            server.handleStatus("nope", 0)
            fail("expected ProtocolError")
        } catch (e: ProtocolError) {
            assertEquals(404, e.status)
            assertEquals("not_found", e.code)
        }

        // audit has approved + denied + failed + expired entries for the right client
        val entries = audit.snapshot()
        val actions = entries.map { it.action }
        assertTrue(actions.contains("write.put"))
        assertTrue(actions.contains("write.delete.denied"))
        assertTrue(actions.contains("write.mkdir"))
        assertTrue(actions.contains("write.put.expired"))
        val approvedEntry = entries.first { it.action == "write.put" && it.ok }
        assertEquals("client-1", approvedEntry.clientId)
        assertEquals("DESKTOP-X", approvedEntry.clientName)
        assertEquals("/docs/a.txt", approvedEntry.path)
        val query = audit.query(10, null, "write.delete")
        assertEquals(1, query.fields["total"])
    }

    @Test fun waitParamValidationAndLongPollReturnsWhenApproved() {
        val server = WriteApprovalServer()
        val id = server.submit("write.mkdir", "/docs/x", null, null, LinkClient("c", "pc")) { jsonObjectOf("ok" to true) }
            .fields["approvalId"] as String
        val t = Thread {
            Thread.sleep(120)
            server.approve(id)
        }
        t.start()
        val started = System.currentTimeMillis()
        val json = JsonParser.parseObject(server.handleStatus(id, 2_000))
        t.join()
        assertEquals("approved", json["status"])
        assertTrue(System.currentTimeMillis() - started >= 80)
        try {
            server.handleStatus(id, 60_000)
            fail("expected ProtocolError")
        } catch (e: ProtocolError) {
            assertEquals(400, e.status)
        }
    }

    // ---- AuditLog query filters/order/limit ---------------------------------

    @Test fun auditLogNewestFirstFilterAndLimit() {
        val clock = FixedClock(5000L)
        val log = AuditLog(max = 3, clock = clock::get)
        for (i in 1..5) {
            clock.now = 5000L + i
            log.log("write.put", "c$i", "PC$i", path = "/docs/f$i.txt", ok = i % 2 == 0)
        }
        // ring keeps last 3
        assertEquals(3, log.snapshot().size)
        val all = log.query(10, null, null)
        assertEquals(3, all.fields["total"])
        val s = all.fields["entries"].toString()
        assertTrue(s.indexOf("f5") < s.indexOf("f4"))
        assertTrue(s.indexOf("f4") < s.indexOf("f3"))
        assertTrue(s.contains("\"ok\":true"))
        assertTrue(s.contains("\"ok\":false"))
        val limited = log.query(1, null, null)
        assertEquals(1, (limited.fields["entries"] as JsonArray).size)
        assertEquals(3, (limited.fields["total"] as Number).toInt())
        val since = log.query(10, 5004L, null)
        assertEquals(2, (since.fields["total"] as Number).toInt())
        val pref = log.query(10, null, "write.put")
        assertEquals(3, (pref.fields["total"] as Number).toInt())
        assertEquals(0, (log.query(10, null, "pair").fields["total"] as Number).toInt())
    }

    // ---- BuiltIndex: bounded index + search/recent queries ------------------

    private class MemNode(
        override val docId: String,
        override val name: String,
        override val isDir: Boolean,
        override val size: Long = 0,
        override val lastModifiedMs: Long? = null,
        override val mime: String = if (isDir) "inode/directory" else "text/plain",
    ) : FsNode

    private class MemFs(private val nodes: Map<String, MemNode>, private val kids: Map<String, List<String>>) : RootFs {
        override fun rootNode(): FsNode = nodes["root"]!!
        override fun queryNode(docId: String): FsNode? = nodes[docId]
        override fun children(dirDocId: String): List<FsNode> = kids[dirDocId].orEmpty().map { nodes[it]!! }
        override fun resolve(relative: List<String>): FsNode? {
            var cur: FsNode = rootNode()
            for (seg in relative) {
                cur = children(cur.docId).firstOrNull { it.name == seg } ?: return null
            }
            return cur
        }
        override fun openStream(node: FsNode, offset: Long): InputStream = ByteArrayInputStream(ByteArray(0))
        override fun readRange(node: FsNode, offset: Long, maxBytes: Int): ByteArray = ByteArray(0)
    }

    @Test fun builtIndexSearchRecentSkipTrashAndSort() {
        val nodes = mapOf(
            "root" to MemNode("root", "root", true),
            "a" to MemNode("a", "a.png", false, 10, 100),
            "b" to MemNode("b", "b.txt", false, 300, 300),
            "d" to MemNode("d", "sub", true, 0, 50),
            "e" to MemNode("e", "c.txt", false, 200, 200),
            "t" to MemNode("t", Protocol.TRASH_DIR, true, 0, 999),
            "t1" to MemNode("t1", "secret.txt", false, 1, 999),
        )
        val kids = mapOf(
            "root" to listOf("a", "b", "d", "t"),
            "d" to listOf("e"),
            "t" to listOf("t1"),
        )
        val root = ServedRoot("files", "Files", MemFs(nodes, kids), writable = true)
        val index = BuiltIndex.build(listOf(root))
        assertFalse(index.truncated)
        assertEquals(4, index.entries.size) // trash skipped
        assertEquals(4, index.perRoot["files"]!!.entries)

        val txt = index.query("", "txt", { _, n -> !n.isDir }, "size", 10)
        assertEquals(listOf("/files/b.txt", "/files/sub/c.txt"), txt.hits.map { it.vpath })
        assertEquals(2, txt.total)
        assertFalse(txt.truncated)

        val recent = index.query("", null, { _, n -> !n.isDir }, "mtime", 1)
        assertEquals("/files/b.txt", recent.hits[0].vpath)
        assertEquals(3, recent.total)
        assertTrue(recent.truncated)

        val prefix = index.query("/files/sub", null, { _, _ -> true }, null, 10)
        assertEquals(listOf("/files/sub/c.txt"), prefix.hits.map { it.vpath })

        val none = index.query("", "secret", { _, _ -> true }, null, 10)
        assertEquals(0, none.total)
    }
}
