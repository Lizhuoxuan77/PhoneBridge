package dev.phonebridge.transport.lan

import dev.phonebridge.protocol.HttpRange
import dev.phonebridge.protocol.JsonObject
import dev.phonebridge.protocol.Protocol
import dev.phonebridge.protocol.ProtocolError
import dev.phonebridge.protocol.RangeResult
import dev.phonebridge.protocol.VirtualPath
import dev.phonebridge.protocol.entryJson
import dev.phonebridge.protocol.errorJson
import dev.phonebridge.protocol.fs.FsNode
import dev.phonebridge.protocol.fs.RootFs
import dev.phonebridge.protocol.fs.ServedRoot
import dev.phonebridge.protocol.infoJson
import dev.phonebridge.protocol.jsonObjectOf
import dev.phonebridge.protocol.listJson
import dev.phonebridge.protocol.readTextJson
import dev.phonebridge.protocol.rootInfoJson
import dev.phonebridge.protocol.searchJson
import dev.phonebridge.runtime.DeviceIdentity
import dev.phonebridge.runtime.LanNode
import dev.phonebridge.runtime.LinkEvent
import dev.phonebridge.runtime.LinkFailure
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.security.MessageDigest
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Same-LAN transport (docs/protocol.md v0.1): plain HTTP/1.1 read-only file server plus the
 * optional UDP discovery responder. Authentication, virtual paths, Range and JSON DTOs come
 * from `:core:protocol`; files come from the [RootFs] SPI, so this class never touches SAF.
 *
 * One request per connection, handled on a pooled thread. Streams with a 64 KiB buffer and
 * relies on blocking writes for backpressure.
 */
class PhoneHttpServer(private val log: (String) -> Unit) : LanNode {

    @Volatile
    private var serverSocket: ServerSocket? = null
    private var pool: ExecutorService? = null
    private var discovery: DiscoveryResponder? = null

    @Volatile
    private var running = false

    @Volatile
    private var boundPort: Int = 0

    @Volatile
    private var roots: List<ServedRoot> = emptyList()
    @Volatile
    private var token: String = ""
    @Volatile
    private var deviceId: String = ""
    @Volatile
    private var deviceName: String = ""

    override fun start(
        port: Int,
        roots: List<ServedRoot>,
        token: String,
        device: DeviceIdentity,
        emit: (LinkEvent) -> Unit,
    ): Int {
        require(roots.isNotEmpty()) { "at least one shared root is required" }
        this.roots = roots
        this.token = token
        this.deviceId = device.deviceId
        this.deviceName = device.deviceName

        // Binding failure is fatal: the service cannot serve at all.
        val ss = bindServer(port)
        serverSocket = ss
        running = true
        val executor = Executors.newCachedThreadPool()
        pool = executor
        val bound = ss.localPort
        boundPort = bound
        executor.execute { acceptLoop(executor) }

        // UDP discovery is optional: failure only degrades discovery, HTTP keeps serving.
        discovery?.stop()
        discovery = null
        try {
            val responder = DiscoveryResponder(Protocol.DISCOVERY_PORT, bound, device.deviceId, device.deviceName, log)
            responder.start()
            discovery = responder
            emit(LinkEvent.UdpState(true))
        } catch (e: Exception) {
            emit(LinkEvent.UdpState(false, e.message ?: e.javaClass.simpleName))
        }
        return bound
    }

    override fun stop() {
        running = false
        discovery?.stop()
        discovery = null
        runCatching { serverSocket?.close() }
        serverSocket = null
        pool?.shutdownNow()
        pool = null
    }

    private fun bindServer(port: Int): ServerSocket {
        val ss = ServerSocket()
        try {
            ss.reuseAddress = true
            ss.bind(InetSocketAddress(port))
            return ss
        } catch (e: Exception) {
            runCatching { ss.close() }
            throw LinkFailure.Fatal("HTTP 端口 $port 绑定失败：${e.message ?: e.javaClass.simpleName}")
        }
    }

    /**
     * Accept loop. If the OS aborts the listening socket (network change / doze), the old
     * socket stops accepting forever, so rebuild it on the same port instead of exiting.
     */
    private fun acceptLoop(executor: ExecutorService) {
        while (running) {
            val ss = serverSocket
            if (ss == null) {
                if (!rebind()) {
                    try {
                        Thread.sleep(300)
                    } catch (_: InterruptedException) {
                        break
                    }
                }
                continue
            }
            val socket = try {
                ss.accept()
            } catch (e: Exception) {
                if (!running) break
                log("accept 失败：${e.message}；重建 HTTP 监听")
                runCatching { ss.close() }
                if (serverSocket === ss) serverSocket = null
                if (!rebind()) {
                    try {
                        Thread.sleep(300)
                    } catch (_: InterruptedException) {
                        break
                    }
                }
                continue
            }
            try {
                executor.execute {
                    try {
                        handle(socket)
                    } catch (e: Exception) {
                        log("连接处理异常：${e.message}")
                    } finally {
                        runCatching { socket.close() }
                    }
                }
            } catch (e: Exception) {
                // pool shut down during stop()
                runCatching { socket.close() }
                break
            }
        }
    }

    private fun rebind(): Boolean {
        val port = boundPort
        if (port <= 0 || !running) return false
        return try {
            serverSocket = bindServer(port)
            log("HTTP 监听已重建：端口 $port")
            true
        } catch (e: Exception) {
            log("HTTP 监听重建失败：${e.message ?: e.javaClass.simpleName}")
            false
        }
    }

    // ---------------------------------------------------------------------
    // HTTP plumbing
    // ---------------------------------------------------------------------

    private class Request(
        val method: String,
        val path: String,
        val query: Map<String, String>,
        val headers: Map<String, String>,
    )

    private class Resp(val out: OutputStream) {
        var started: Boolean = false
    }

    private fun handle(socket: Socket) {
        socket.soTimeout = 20_000
        val input = BufferedInputStream(socket.getInputStream())
        val resp = Resp(BufferedOutputStream(socket.getOutputStream()))
        try {
            val req = readRequest(input) ?: return
            route(req, resp)
        } catch (e: ProtocolError) {
            if (!resp.started) runCatching { sendError(resp, e.status, e.code, e.message, e.extraHeaders) }
        } catch (e: IOException) {
            // Client went away or timed out; normal for a short-lived LAN link.
        } catch (e: Exception) {
            log("处理请求出错：${e.javaClass.simpleName}: ${e.message}")
            if (!resp.started) runCatching { sendError(resp, 500, "internal", "internal error") }
        } finally {
            runCatching { resp.out.flush() }
        }
    }

    private fun readRequest(input: InputStream): Request? {
        val requestLine = readLine(input) ?: return null
        if (requestLine.isEmpty()) return null
        val parts = requestLine.split(" ")
        if (parts.size < 3) throw ProtocolError(400, "bad_request", "malformed request line")
        val method = parts[0].uppercase()
        val target = parts[1]

        val headers = HashMap<String, String>()
        var headerCount = 0
        while (true) {
            val line = readLine(input) ?: break
            if (line.isEmpty()) break
            if (++headerCount > 100) throw ProtocolError(400, "bad_request", "too many headers")
            val idx = line.indexOf(':')
            if (idx > 0) headers[line.substring(0, idx).trim().lowercase()] = line.substring(idx + 1).trim()
        }

        val qIdx = target.indexOf('?')
        val rawPath = if (qIdx >= 0) target.substring(0, qIdx) else target
        val rawQuery = if (qIdx >= 0) target.substring(qIdx + 1) else ""
        val query = HashMap<String, String>()
        if (rawQuery.isNotEmpty()) {
            for (pair in rawQuery.split('&')) {
                if (pair.isEmpty()) continue
                val eq = pair.indexOf('=')
                val key = decode(if (eq >= 0) pair.substring(0, eq) else pair)
                val value = decode(if (eq >= 0) pair.substring(eq + 1) else "")
                if (key !in query) query[key] = value
            }
        }
        return Request(method, rawPath, query, headers)
    }

    private fun readLine(input: InputStream): String? {
        val buf = ByteArrayOutputStream()
        var any = false
        while (true) {
            val b = input.read()
            if (b < 0) return if (any) buf.toString("UTF-8") else null
            any = true
            if (b == '\n'.code) break
            if (b != '\r'.code) buf.write(b)
            if (buf.size() > 16_384) throw ProtocolError(400, "bad_request", "header line too long")
        }
        return buf.toString("UTF-8")
    }

    private fun decode(s: String): String = try {
        URLDecoder.decode(s, "UTF-8")
    } catch (e: Exception) {
        throw ProtocolError(400, "bad_request", "invalid url encoding")
    }

    private fun constantTimeEquals(a: String, b: String): Boolean =
        MessageDigest.isEqual(a.toByteArray(Charsets.UTF_8), b.toByteArray(Charsets.UTF_8))

    private fun reason(status: Int): String = when (status) {
        200 -> "OK"
        206 -> "Partial Content"
        400 -> "Bad Request"
        401 -> "Unauthorized"
        404 -> "Not Found"
        405 -> "Method Not Allowed"
        413 -> "Payload Too Large"
        415 -> "Unsupported Media Type"
        416 -> "Range Not Satisfiable"
        500 -> "Internal Server Error"
        else -> "Error"
    }

    private fun sendJson(resp: Resp, status: Int, payload: JsonObject, extraHeaders: Map<String, String> = emptyMap()) {
        val body = payload.toString().toByteArray(Charsets.UTF_8)
        val sb = StringBuilder()
        sb.append("HTTP/1.1 ").append(status).append(' ').append(reason(status)).append("\r\n")
        sb.append("Content-Type: application/json; charset=utf-8\r\n")
        sb.append("Content-Length: ").append(body.size).append("\r\n")
        sb.append("Cache-Control: no-store\r\n")
        for ((k, v) in extraHeaders) sb.append(k).append(": ").append(v).append("\r\n")
        sb.append("Connection: close\r\n\r\n")
        resp.started = true
        resp.out.write(sb.toString().toByteArray(Charsets.ISO_8859_1))
        resp.out.write(body)
        resp.out.flush()
    }

    private fun sendError(resp: Resp, status: Int, code: String, message: String, extraHeaders: Map<String, String> = emptyMap()) {
        sendJson(resp, status, errorJson(code, message), extraHeaders)
    }

    private fun route(req: Request, resp: Resp) {
        val path = req.path
        if (path == "/v1" || path.startsWith("/v1/")) {
            val auth = req.headers["authorization"] ?: ""
            if (!constantTimeEquals(auth, "Bearer $token")) {
                throw ProtocolError(401, "unauthorized", "missing or invalid bearer token")
            }
        }
        if (req.method != "GET") {
            if (path.startsWith("/v1/fs/")) {
                throw ProtocolError(400, "read_only", "write operations are not available in protocol v0.1 (P0 is read-only)")
            }
            throw ProtocolError(405, "method_not_allowed", "method not allowed: ${req.method}")
        }
        when (path) {
            "/v1/info" -> sendJson(resp, 200, jsonInfo())
            "/v1/fs/list" -> sendJson(resp, 200, jsonList(req.query))
            "/v1/fs/stat" -> sendJson(resp, 200, jsonStat(req.query))
            "/v1/fs/search" -> sendJson(resp, 200, jsonSearch(req.query))
            "/v1/fs/read_text" -> sendJson(resp, 200, jsonReadText(req.query))
            "/v1/fs/content" -> streamContent(req, resp)
            else -> throw ProtocolError(404, "not_found", "unknown route: $path")
        }
    }

    // ---------------------------------------------------------------------
    // Parameters and path helpers
    // ---------------------------------------------------------------------

    private fun parsePathParam(query: Map<String, String>, key: String = "path"): List<String> =
        VirtualPath.parse(query[key], key)

    private fun intParam(query: Map<String, String>, name: String, default: Long, min: Long, max: Long): Long {
        val raw = query[name]
        if (raw.isNullOrEmpty()) return default
        val n = raw.toLongOrNull() ?: throw ProtocolError(400, "bad_request", "$name must be an integer")
        if (n < min || n > max) throw ProtocolError(400, "bad_request", "$name must be between $min and $max")
        return n
    }

    private fun rootFor(alias: String): ServedRoot =
        roots.firstOrNull { it.alias == alias } ?: throw ProtocolError(404, "not_found", "unknown root: /$alias")

    /** Validate root alias and resolve segments to an existing node. */
    private fun resolveNode(segs: List<String>, vpath: String): FsNode {
        val root = rootFor(segs[0])
        return root.fs.resolve(segs.drop(1)) ?: throw ProtocolError(404, "not_found", "path not found: $vpath")
    }

    // ---------------------------------------------------------------------
    // Endpoints
    // ---------------------------------------------------------------------

    private fun jsonInfo(): JsonObject {
        val rootDtos = roots.map { rootInfoJson(it.alias, it.name) }
        return infoJson(deviceId, deviceName, "android", rootDtos, System.currentTimeMillis())
    }

    private class Listed(val vpath: String, val name: String, val node: FsNode)

    private fun jsonList(query: Map<String, String>): JsonObject {
        val segs = parsePathParam(query)
        val offset = intParam(query, "offset", 0, 0, Int.MAX_VALUE.toLong()).toInt()
        val limit = intParam(query, "limit", Protocol.DEFAULT_LIST_LIMIT.toLong(), 1, Protocol.MAX_LIST_LIMIT.toLong()).toInt()
        val vpath = VirtualPath.join(segs)

        val all = ArrayList<Listed>()
        if (segs.isEmpty()) {
            for (root in roots) all.add(Listed("/${root.alias}", root.alias, root.fs.rootNode()))
        } else {
            val node = resolveNode(segs, vpath)
            if (!node.isDir) throw ProtocolError(400, "not_a_directory", "not a directory: $vpath")
            val root = rootFor(segs[0])
            for (child in root.fs.children(node.docId)) {
                all.add(Listed("$vpath/${child.name}", child.name, child))
            }
            all.sortWith(compareBy<Listed> { if (it.node.isDir) 0 else 1 }.thenBy { it.name.lowercase() })
        }

        val page = if (offset >= all.size) emptyList() else all.subList(offset, minOf(all.size, offset + limit))
        val entries = page.map { entryJson(it.vpath, it.name, it.node) }
        val next = if (offset + page.size < all.size) offset + page.size else null
        return listJson(vpath, entries, next)
    }

    private fun jsonStat(query: Map<String, String>): JsonObject {
        val segs = parsePathParam(query)
        if (segs.isEmpty()) {
            return jsonObjectOf("path" to "/", "name" to "/", "kind" to "dir", "size" to 0L)
        }
        val vpath = VirtualPath.join(segs)
        val node = resolveNode(segs, vpath)
        val name = if (segs.size == 1) segs[0] else segs.last()
        return entryJson(vpath, name, node)
    }

    private class DirRef(val vpath: String, val node: FsNode, val fs: RootFs)

    private fun jsonSearch(query: Map<String, String>): JsonObject {
        val q = (query["q"] ?: "").lowercase()
        if (q.isEmpty()) throw ProtocolError(400, "bad_request", "missing query parameter: q")
        val rootRaw = query["root"]
        val rootSegs = if (rootRaw.isNullOrEmpty() || rootRaw == "/") emptyList() else parsePathParam(query, "root")
        val kind = query["kind"] ?: "any"
        if (kind != "any" && kind != "file" && kind != "dir") {
            throw ProtocolError(400, "bad_request", "kind must be any, file or dir")
        }
        val limit = intParam(query, "limit", Protocol.DEFAULT_SEARCH_LIMIT.toLong(), 1, Protocol.MAX_SEARCH_LIMIT.toLong()).toInt()

        val starts = ArrayList<DirRef>()
        if (rootSegs.isEmpty()) {
            // Search from "/" covers every shared root.
            for (root in roots) starts.add(DirRef("/${root.alias}", root.fs.rootNode(), root.fs))
        } else {
            val vpath = VirtualPath.join(rootSegs)
            val node = resolveNode(rootSegs, vpath)
            if (!node.isDir) throw ProtocolError(400, "not_a_directory", "search root is not a directory: $vpath")
            starts.add(DirRef(vpath, node, rootFor(rootSegs[0]).fs))
        }

        val deadline = System.currentTimeMillis() + Protocol.SEARCH_TIMEOUT_MS
        val matches = ArrayList<JsonObject>()
        var visited = 0
        var truncated = false
        val stack = ArrayDeque<DirRef>()
        for (i in starts.indices.reversed()) stack.addLast(starts[i])

        loop@ while (stack.isNotEmpty()) {
            if (System.currentTimeMillis() > deadline || visited >= Protocol.SEARCH_MAX_VISITED) {
                truncated = true
                break
            }
            val cur = stack.removeLast()
            val children = try {
                cur.fs.children(cur.node.docId)
            } catch (e: Exception) {
                continue
            }
            val subdirs = ArrayList<FsNode>()
            for (child in children.sortedBy { it.name.lowercase() }) {
                if (System.currentTimeMillis() > deadline || visited >= Protocol.SEARCH_MAX_VISITED) {
                    truncated = true
                    break@loop
                }
                visited++
                val childV = "${cur.vpath}/${child.name}"
                val kindOk = kind == "any" || (kind == "file" && !child.isDir) || (kind == "dir" && child.isDir)
                if (kindOk && child.name.lowercase().contains(q)) {
                    matches.add(entryJson(childV, child.name, child))
                    if (matches.size >= limit) {
                        truncated = true
                        break@loop
                    }
                }
                if (child.isDir) subdirs.add(child)
            }
            for (i in subdirs.indices.reversed()) stack.addLast(DirRef("${cur.vpath}/${subdirs[i].name}", subdirs[i], cur.fs))
        }
        return searchJson(matches, truncated, visited)
    }

    private fun jsonReadText(query: Map<String, String>): JsonObject {
        val segs = parsePathParam(query)
        val offset = intParam(query, "offset", 0, 0, Long.MAX_VALUE)
        val limit = intParam(query, "limit", 65_536, 1, Protocol.MAX_TEXT_READ.toLong()).toInt()
        if (segs.isEmpty()) throw ProtocolError(400, "not_a_file", "not a file: /")
        val vpath = VirtualPath.join(segs)
        val node = resolveNode(segs, vpath)
        if (node.isDir) throw ProtocolError(400, "not_a_file", "not a file: $vpath")

        val size = node.size
        if (size > Protocol.MAX_TEXT_FILE) {
            throw ProtocolError(413, "too_large", "file is $size bytes; text reads are limited to ${Protocol.MAX_TEXT_FILE} bytes")
        }
        if (size >= 0 && offset >= size) {
            return readTextJson(vpath, offset, 0, size, false, "")
        }
        val readLen = if (size >= 0) minOf(limit.toLong(), size - offset).toInt() else limit + 1
        val bytes = rootFor(segs[0]).fs.readRange(node, offset, readLen)
        if (size < 0 && offset == 0L && bytes.size > Protocol.MAX_TEXT_FILE) {
            throw ProtocolError(413, "too_large", "file is larger than ${Protocol.MAX_TEXT_FILE} bytes")
        }
        val slice = if (bytes.size > limit) bytes.copyOfRange(0, limit) else bytes
        if (slice.contains(0.toByte())) {
            throw ProtocolError(415, "not_text", "content contains NUL bytes; use /v1/fs/content instead")
        }
        val total = if (size >= 0) size else offset + slice.size
        val bytesRead = slice.size
        return readTextJson(vpath, offset, bytesRead, total, offset + bytesRead < total, String(slice, Charsets.UTF_8))
    }

    private fun streamContent(req: Request, resp: Resp) {
        val segs = parsePathParam(req.query)
        if (segs.isEmpty()) throw ProtocolError(400, "not_a_file", "not a file: /")
        val vpath = VirtualPath.join(segs)
        val node = resolveNode(segs, vpath)
        if (node.isDir) throw ProtocolError(400, "not_a_file", "not a file: $vpath")

        val knownSize = node.size >= 0
        val size = node.size
        var start = 0L
        var end = if (knownSize) size - 1 else 0L
        var partial = false
        if (knownSize) {
            when (val range = HttpRange.parse(req.headers["range"], size)) {
                is RangeResult.Partial -> {
                    start = range.start
                    end = range.endInclusive
                    partial = true
                }
                RangeResult.Unsatisfiable -> throw ProtocolError(
                    416,
                    "range_not_satisfiable",
                    "range not satisfiable for size $size",
                    mapOf("Content-Range" to "bytes */$size"),
                )
                RangeResult.Full -> Unit
            }
        }
        val length = if (knownSize) (if (size == 0L) 0L else end - start + 1) else -1L

        val headers = StringBuilder()
        headers.append("HTTP/1.1 ").append(if (partial) "206 Partial Content" else "200 OK").append("\r\n")
        headers.append("Content-Type: ").append(node.mime.ifEmpty { "application/octet-stream" }).append("\r\n")
        if (knownSize) headers.append("Content-Length: ").append(length).append("\r\n")
        headers.append("Accept-Ranges: bytes\r\n")
        if (partial) {
            headers.append("Content-Range: bytes ").append(start).append('-').append(end).append('/').append(size).append("\r\n")
        }
        headers.append("Cache-Control: no-store\r\n")
        headers.append("Connection: close\r\n\r\n")

        resp.started = true
        resp.out.write(headers.toString().toByteArray(Charsets.ISO_8859_1))
        resp.out.flush()
        if (knownSize && length == 0L) return

        rootFor(segs[0]).fs.openStream(node, start).use { input ->
            val buf = ByteArray(64 * 1024)
            var remaining = if (knownSize) length else Long.MAX_VALUE
            while (remaining > 0) {
                val want = minOf(buf.size.toLong(), remaining).toInt()
                val n = input.read(buf, 0, want)
                if (n < 0) break
                if (n == 0) continue
                resp.out.write(buf, 0, n)
                remaining -= n
            }
        }
        resp.out.flush()
    }
}
