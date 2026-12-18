package dev.phonebridge.transport.lan

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import dev.phonebridge.protocol.AuditLog
import dev.phonebridge.protocol.ControlCommand
import dev.phonebridge.protocol.FileSecurityAction
import dev.phonebridge.protocol.FileSecurityRule
import dev.phonebridge.protocol.FileSecurityRules
import dev.phonebridge.protocol.CastProtocol
import dev.phonebridge.protocol.CastVideoConfig
import dev.phonebridge.protocol.HttpRange
import dev.phonebridge.protocol.JsonArray
import dev.phonebridge.protocol.JsonObject
import dev.phonebridge.protocol.JsonParser
import dev.phonebridge.protocol.LinkClient
import dev.phonebridge.protocol.PairingCrypto
import dev.phonebridge.protocol.PairingServer
import dev.phonebridge.protocol.Protocol
import dev.phonebridge.protocol.ProtocolError
import dev.phonebridge.protocol.RangeResult
import dev.phonebridge.protocol.TextCodec
import dev.phonebridge.protocol.VirtualPath
import dev.phonebridge.protocol.WriteApprovalServer
import dev.phonebridge.protocol.capabilitiesJson
import dev.phonebridge.protocol.entryJson
import dev.phonebridge.protocol.errorJson
import dev.phonebridge.protocol.fs.BuiltIndex
import dev.phonebridge.protocol.fs.FsNode
import dev.phonebridge.protocol.fs.RootFs
import dev.phonebridge.protocol.fs.ServedRoot
import dev.phonebridge.protocol.infoJson
import dev.phonebridge.protocol.jsonArray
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
import java.io.ByteArrayInputStream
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
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/** Extra runtime configuration for the LAN HTTP server (wired by LinkOrchestrator). */
data class HttpOptions(
    val indexEnabled: Boolean = true,
    val securityRules: () -> List<FileSecurityRule> = { emptyList() },
    val approval: WriteApprovalServer? = null,
    val audit: AuditLog? = null,
    val clientResolver: ((String) -> LinkClient?)? = null,
    val sessionExpiresAtMs: Long? = null,
    /** 界面快照能力：无障碍服务连接时返回 true（动态读取，供 /v1/info capabilities.screen） */
    val screenAvailable: (() -> Boolean)? = null,
    /** 界面快照提供者：无障碍服务已连接时返回快照 JSON；不可用时抛 ProtocolError(403, screen_disabled) */
    val screenProvider: ScreenProvider? = null,
    /** 电脑操控总开关：App 设置开启且无障碍服务已连接时为 true。 */
    val controlAvailable: (() -> Boolean)? = null,
    /** Android 无障碍手势/输入执行器；HarmonyOS 等不支持的平台保持 null。 */
    val controlProvider: ControlProvider? = null,
    /** 连续投屏授权与编码器是否可用。 */
    val castAvailable: (() -> Boolean)? = null,
    /** 平台连续 H.264 采集实现；不会退化为截图轮询。 */
    val castProvider: CastProvider? = null,
)

/** 当前界面快照（无障碍 UI 树 + 可选截图），由 service 模块的无障碍服务实现。 */
fun interface ScreenProvider {
    fun snapshot(includeImage: Boolean, maxEdge: Int, maxNodes: Int): JsonObject
}

/** 已校验的电脑操控命令由平台层执行；不在传输层引用 Android 无障碍 API。 */
fun interface ControlProvider {
    fun perform(command: ControlCommand): JsonObject
}

/** One active hardware-capture session. close() must release VirtualDisplay/encoder resources. */
interface CastSession {
    val physicalWidth: Int
    val physicalHeight: Int
    fun stream(output: OutputStream)
    fun close()
}

fun interface CastProvider {
    fun open(config: CastVideoConfig): CastSession
}

/**
 * Same-LAN transport (docs/protocol.md v0.3): plain HTTP/1.1 file server plus the optional
 * UDP discovery responder. Authentication, virtual paths, Range, JSON DTOs, text decoding,
 * the search index, writes approval and audit log come from `:core:protocol`; files come from
 * the [RootFs] SPI, so this class never touches SAF.
 *
 * One request per connection, handled on a pooled thread. Request bodies up to
 * [Protocol.MAX_WRITE_BYTES] are buffered in memory for writes; response streams use a 64 KiB
 * buffer and rely on blocking writes for backpressure.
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
    @Volatile
    private var pairing: PairingServer? = null
    @Volatile
    private var deviceTokenValidator: ((String) -> Boolean)? = null
    @Volatile
    private var unavailableRoots: List<Pair<String, String>> = emptyList()
    @Volatile
    private var options: HttpOptions = HttpOptions()

    @Volatile
    private var activeCast: CastSession? = null

    @Volatile
    private var builtIndex: BuiltIndex? = null
    @Volatile
    private var indexDirty: Boolean = true

    /** Approved read rules get a short lease so the PC can retry the original request. */
    private val readGrants = java.util.concurrent.ConcurrentHashMap<String, Long>()

    override fun start(
        port: Int,
        roots: List<ServedRoot>,
        token: String,
        device: DeviceIdentity,
        emit: (LinkEvent) -> Unit,
    ): Int = start(port, roots, token, device, emit, null, null, emptyList(), HttpOptions())

    /**
     * Expanded start used by the orchestrator: adds pairing endpoints (unauthenticated but
     * rate-limited inside [PairingServer]), per-device token validation, skipped roots
     * reported by `/v1/info` with status=missing, and the M2/M3 [HttpOptions] (index, writes
     * with approval, audit log, temporary-share expiry).
     */
    fun start(
        port: Int,
        roots: List<ServedRoot>,
        token: String,
        device: DeviceIdentity,
        emit: (LinkEvent) -> Unit,
        pairing: PairingServer?,
        deviceTokenValidator: ((String) -> Boolean)?,
        unavailableRoots: List<Pair<String, String>>,
        options: HttpOptions = HttpOptions(),
    ): Int {
        require(roots.isNotEmpty()) { "at least one shared root is required" }
        this.roots = roots
        this.token = token
        this.deviceId = device.deviceId
        this.deviceName = device.deviceName
        this.pairing = pairing
        this.deviceTokenValidator = deviceTokenValidator
        this.unavailableRoots = unavailableRoots
        this.options = options
        this.builtIndex = null
        this.indexDirty = true
        this.readGrants.clear()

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
        runCatching { activeCast?.close() }
        activeCast = null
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
        val body: ByteArray,
    )

    private class Resp(val out: OutputStream) {
        var started: Boolean = false
    }

    private fun handle(socket: Socket) {
        socket.soTimeout = 30_000
        val input = BufferedInputStream(socket.getInputStream())
        val resp = Resp(BufferedOutputStream(socket.getOutputStream()))
        val remoteIp = runCatching { socket.inetAddress?.hostAddress }.getOrNull() ?: "?"
        try {
            val req = readRequest(input) ?: return
            route(req, resp, remoteIp)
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

        val contentLengthRaw = headers["content-length"]
        val body = if (contentLengthRaw != null) {
            val len = contentLengthRaw.toLongOrNull()
                ?: throw ProtocolError(400, "bad_request", "invalid Content-Length")
            if (len < 0) throw ProtocolError(400, "bad_request", "invalid Content-Length")
            if (len > MAX_REQUEST_BODY_BYTES) {
                throw ProtocolError(413, "too_large", "request body exceeds $MAX_REQUEST_BODY_BYTES bytes")
            }
            val buf = ByteArray(len.toInt())
            var read = 0
            while (read < buf.size) {
                val n = input.read(buf, read, buf.size - read)
                if (n < 0) break
                read += n
            }
            if (read != buf.size) throw ProtocolError(400, "bad_request", "truncated request body")
            buf
        } else {
            ByteArray(0)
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
        return Request(method, rawPath, query, headers, body)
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

    private fun sha256Hex(bytes: ByteArray): String {
        val d = MessageDigest.getInstance("SHA-256").digest(bytes)
        val sb = StringBuilder(d.size * 2)
        for (b in d) sb.append(String.format("%02x", b))
        return sb.toString()
    }

    private fun reason(status: Int): String = when (status) {
        200 -> "OK"
        202 -> "Accepted"
        206 -> "Partial Content"
        400 -> "Bad Request"
        401 -> "Unauthorized"
        403 -> "Forbidden"
        404 -> "Not Found"
        405 -> "Method Not Allowed"
        409 -> "Conflict"
        413 -> "Payload Too Large"
        415 -> "Unsupported Media Type"
        416 -> "Range Not Satisfiable"
        429 -> "Too Many Requests"
        500 -> "Internal Server Error"
        else -> "Error"
    }

    private fun sendRawJson(
        resp: Resp,
        status: Int,
        json: String,
        extraHeaders: Map<String, String> = emptyMap(),
    ) {
        val body = json.toByteArray(Charsets.UTF_8)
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

    private fun sendJson(resp: Resp, status: Int, payload: JsonObject, extraHeaders: Map<String, String> = emptyMap()) {
        sendRawJson(resp, status, payload.toString(), extraHeaders)
    }

    private fun sendError(resp: Resp, status: Int, code: String, message: String, extraHeaders: Map<String, String> = emptyMap()) {
        sendJson(resp, status, errorJson(code, message), extraHeaders)
    }

    private fun authorized(header: String?): Boolean {
        if (header == null) return false
        if (constantTimeEquals(header, "Bearer $token")) return true
        if (!header.startsWith("Bearer ", ignoreCase = true)) return false
        val presented = header.substring(7).trim()
        if (presented.isEmpty()) return false
        return deviceTokenValidator?.invoke(presented) == true
    }

    private fun clientFor(authHeader: String?): LinkClient {
        if (authHeader == null) return LinkClient("unknown", "未知设备")
        if (constantTimeEquals(authHeader, "Bearer $token")) return LinkClient("legacy", "手动令牌设备")
        if (authHeader.startsWith("Bearer ", ignoreCase = true)) {
            val presented = authHeader.substring(7).trim()
            options.clientResolver?.invoke(presented)?.let { return it }
        }
        return LinkClient("unknown", "未知设备")
    }

    private fun route(req: Request, resp: Resp, remoteIp: String) {
        val path = req.path
        val publicPair = path == "/v1/pair/request" || path == "/v1/pair/status"
        if ((path == "/v1" || path.startsWith("/v1/")) && !publicPair) {
            if (!authorized(req.headers["authorization"])) {
                throw ProtocolError(401, "unauthorized", "missing or invalid bearer token")
            }
        }
        if (path == "/v1/pair/request") {
            if (req.method != "POST") {
                throw ProtocolError(405, "method_not_allowed", "method not allowed: ${req.method}")
            }
            val server = pairing ?: throw ProtocolError(404, "not_found", "pairing is not available")
            val json = server.handleRequest(String(req.body, Charsets.UTF_8), remoteIp)
            sendRawJson(resp, 200, json)
            return
        }
        if (path == "/v1/pair/status") {
            if (req.method != "GET") {
                throw ProtocolError(405, "method_not_allowed", "method not allowed: ${req.method}")
            }
            val server = pairing ?: throw ProtocolError(404, "not_found", "pairing is not available")
            val pairId = req.query["pairId"] ?: throw ProtocolError(400, "bad_request", "missing query parameter: pairId")
            val wait = intParam(req.query, "wait", 0L, 0L, PairingCrypto.POLL_MAX_MS)
            val json = server.handleStatus(pairId, wait)
            sendRawJson(resp, 200, json)
            return
        }

        // --- M2/M3 routes with request bodies or special methods -----------------
        if (path == "/v1/control") {
            if (req.method != "POST") throw ProtocolError(405, "method_not_allowed", "method not allowed: ${req.method}")
            val provider = options.controlProvider
                ?: throw ProtocolError(403, "control_unsupported", "remote control is not supported on this phone")
            if (options.controlAvailable?.invoke() != true) {
                throw ProtocolError(403, "control_disabled", "enable 允许电脑操控 and the PhoneBridge accessibility service on the phone")
            }
            val command = ControlCommand.parse(parseJsonBody(req))
            val client = clientFor(req.headers["authorization"])
            try {
                val result = provider.perform(command)
                options.audit?.log("control.${command.action}", client.clientId, client.clientName, ok = true)
                sendJson(resp, 200, result)
            } catch (e: ProtocolError) {
                options.audit?.log("control.${command.action}", client.clientId, client.clientName, ok = false, detail = e.code)
                throw e
            }
            return
        }
        when {
            path == "/v1/cast/stream" -> {
                if (req.method == "DELETE") {
                    activeCast?.close()
                    activeCast = null
                    sendJson(resp, 200, jsonObjectOf("ok" to true))
                    return
                }
                if (req.method != "GET") throw ProtocolError(405, "method_not_allowed", "method not allowed: ${req.method}")
                val provider = options.castProvider
                    ?: throw ProtocolError(403, "cast_unsupported", "continuous casting is not supported on this phone")
                if (options.castAvailable?.invoke() != true) {
                    throw ProtocolError(403, "cast_disabled", "enable the 实时投屏 feature switch in the PhoneBridge app first")
                }
                if (activeCast != null) throw ProtocolError(409, "cast_busy", "another cast is already active")
                val session = provider.open(CastVideoConfig.fromQuery(req.query))
                activeCast = session
                try {
                    val head = StringBuilder()
                        .append("HTTP/1.1 200 OK\r\n")
                        .append("Content-Type: ").append(CastProtocol.CONTENT_TYPE).append("\r\n")
                        .append("Cache-Control: no-store\r\n")
                        .append("X-PhoneBridge-Screen-Width: ").append(session.physicalWidth).append("\r\n")
                        .append("X-PhoneBridge-Screen-Height: ").append(session.physicalHeight).append("\r\n")
                        .append("Connection: close\r\n\r\n")
                        .toString()
                    resp.started = true
                    resp.out.write(head.toByteArray(Charsets.ISO_8859_1))
                    resp.out.flush()
                    try {
                        session.stream(resp.out)
                    } catch (e: Exception) {
                        log("投屏编码/传输中断：${e.javaClass.simpleName}: ${e.message}")
                        throw e
                    }
                } finally {
                    runCatching { session.close() }
                    if (activeCast === session) activeCast = null
                }
                return
            }
            path == "/v1/screen" -> {
                if (req.method != "GET") throw ProtocolError(405, "method_not_allowed", "method not allowed: ${req.method}")
                val provider = options.screenProvider
                    ?: throw ProtocolError(404, "not_found", "screen snapshot is not supported on this phone")
                if (options.screenAvailable?.invoke() == false) {
                    throw ProtocolError(403, "screen_disabled", "accessibility service is not enabled; enable it in PhoneBridge settings")
                }
                val includeImage = req.query["includeImage"]?.lowercase() !in setOf("0", "false")
                val maxEdge = intParam(req.query, "maxEdge", 1080L, 320L, 2048L).toInt()
                val maxNodes = intParam(req.query, "maxNodes", 300L, 1L, 1000L).toInt()
                sendJson(resp, 200, provider.snapshot(includeImage, maxEdge, maxNodes))
                return
            }
            path == "/v1/fs/content" && req.method == "PUT" -> {
                sendWrite(resp, handlePutContent(req))
                return
            }
            path == "/v1/fs/mkdir" -> {
                if (req.method != "POST") throw ProtocolError(405, "method_not_allowed", "method not allowed: ${req.method}")
                sendWrite(resp, handleMkdir(req))
                return
            }
            path == "/v1/fs/move" -> {
                if (req.method != "POST") throw ProtocolError(405, "method_not_allowed", "method not allowed: ${req.method}")
                sendWrite(resp, handleMove(req))
                return
            }
            path == "/v1/fs/delete" -> {
                if (req.method != "POST") throw ProtocolError(405, "method_not_allowed", "method not allowed: ${req.method}")
                sendWrite(resp, handleDelete(req))
                return
            }
            path == "/v1/inbox/clear" -> {
                if (req.method != "POST") throw ProtocolError(405, "method_not_allowed", "method not allowed: ${req.method}")
                sendWrite(resp, handleInboxClear(req))
                return
            }
            path == "/v1/fs/zip" -> {
                if (req.method != "POST") throw ProtocolError(405, "method_not_allowed", "method not allowed: ${req.method}")
                handleZip(req, resp)
                return
            }
            path == "/v1/index/rebuild" -> {
                if (req.method != "POST") throw ProtocolError(405, "method_not_allowed", "method not allowed: ${req.method}")
                val ok = options.indexEnabled
                if (ok) rebuildIndex()
                sendJson(resp, 200, indexStatusJson(ok))
                return
            }
            path == "/v1/fs/approval" -> {
                if (req.method != "GET") throw ProtocolError(405, "method_not_allowed", "method not allowed: ${req.method}")
                val server = options.approval ?: throw ProtocolError(404, "not_found", "write approvals are not available")
                val approvalId = req.query["approvalId"] ?: throw ProtocolError(400, "bad_request", "missing query parameter: approvalId")
                val wait = intParam(req.query, "wait", 0L, 0L, Protocol.APPROVAL_POLL_MAX_MS)
                sendRawJson(resp, 200, server.handleStatus(approvalId, wait))
                return
            }
            path == "/v1/audit" -> {
                if (req.method != "GET") throw ProtocolError(405, "method_not_allowed", "method not allowed: ${req.method}")
                val audit = options.audit ?: throw ProtocolError(404, "not_found", "audit log is not available")
                val limit = intParam(req.query, "limit", 50L, 1L, Protocol.AUDIT_MAX.toLong()).toInt()
                val since = optionalLong(req.query, "since", 0L)
                sendRawJson(resp, 200, audit.query(limit, since, req.query["action"]).toString())
                return
            }
        }

        if (req.method != "GET") {
            throw ProtocolError(405, "method_not_allowed", "method not allowed: ${req.method}")
        }
        when (path) {
            "/v1/info" -> sendJson(resp, 200, jsonInfo(req.query))
            "/v1/index/status" -> sendJson(resp, 200, indexStatusJson(null))
            "/v1/fs/list" -> {
                val pending = gateRead(req, "read.list")
                if (pending != null) sendJson(resp, 202, pending)
                else sendJson(resp, 200, jsonList(req.query, clientFor(req.headers["authorization"])))
            }
            "/v1/fs/stat" -> {
                val pending = gateRead(req, "read.stat")
                if (pending != null) sendJson(resp, 202, pending) else sendJson(resp, 200, jsonStat(req.query))
            }
            "/v1/fs/search" -> {
                val pending = gateRead(req, "read.search", "root")
                if (pending != null) sendJson(resp, 202, pending)
                else sendJson(resp, 200, jsonSearch(req.query, clientFor(req.headers["authorization"])))
            }
            "/v1/fs/recent" -> {
                val pending = gateRead(req, "read.recent", "root")
                if (pending != null) sendJson(resp, 202, pending)
                else sendJson(resp, 200, jsonRecent(req.query, clientFor(req.headers["authorization"])))
            }
            "/v1/fs/thumbnail" -> {
                val pending = gateRead(req, "read.content")
                if (pending != null) sendJson(resp, 202, pending) else streamThumbnail(req.query, resp)
            }
            "/v1/fs/read_text" -> {
                val pending = gateRead(req, "read.read_text")
                if (pending != null) sendJson(resp, 202, pending) else sendJson(resp, 200, jsonReadText(req.query))
            }
            "/v1/fs/content" -> {
                val pending = gateRead(req, "read.content")
                if (pending != null) sendJson(resp, 202, pending) else streamContent(req, resp)
            }
            else -> throw ProtocolError(404, "not_found", "unknown route: $path")
        }
    }

    // ---------------------------------------------------------------------
    // Parameters and path helpers
    // ---------------------------------------------------------------------

    private fun parsePathParam(query: Map<String, String>, key: String = "path"): List<String> {
        val segs = VirtualPath.parse(query[key], key)
        if (segs.any { it == Protocol.TRASH_DIR }) {
            throw ProtocolError(404, "not_found", "path not found: /${segs.joinToString("/")}")
        }
        return segs
    }

    /** Write targets reject the reserved trash folder with 400 invalid_path. */
    private fun parseWritePath(raw: String?): List<String> {
        val segs = VirtualPath.parse(raw, "path")
        if (segs.any { it == Protocol.TRASH_DIR }) {
            throw ProtocolError(400, "invalid_path", "reserved path segment: ${Protocol.TRASH_DIR}")
        }
        return segs
    }

    private fun intParam(query: Map<String, String>, name: String, default: Long, min: Long, max: Long): Long {
        val raw = query[name]
        if (raw.isNullOrEmpty()) return default
        val n = raw.toLongOrNull() ?: throw ProtocolError(400, "bad_request", "$name must be an integer")
        if (n < min || n > max) throw ProtocolError(400, "bad_request", "$name must be between $min and $max")
        return n
    }

    private fun optionalLong(query: Map<String, String>, name: String, min: Long): Long? {
        val raw = query[name]
        if (raw.isNullOrEmpty()) return null
        val n = raw.toLongOrNull() ?: throw ProtocolError(400, "bad_request", "$name must be an integer")
        if (n < min) throw ProtocolError(400, "bad_request", "$name must be >= $min")
        return n
    }

    private fun rootFor(alias: String): ServedRoot =
        roots.firstOrNull { it.alias == alias } ?: throw ProtocolError(404, "not_found", "unknown root: /$alias")

    private fun securityRules(): List<FileSecurityRule> = runCatching { options.securityRules() }.getOrDefault(emptyList())

    private fun readGrantValid(client: LinkClient, scope: String): Boolean =
        (readGrants["${client.clientId}|$scope"] ?: 0L) > System.currentTimeMillis()

    /** Path rules refine reads inside shared roots. Approval grants a 120 s lease for PC retry. */
    private fun gateRead(req: Request, action: String, key: String = "path"): JsonObject? {
        val raw = req.query[key]
        if (raw.isNullOrEmpty() || raw == "/") return null
        val segs = parsePathParam(req.query, key)
        if (segs.isEmpty()) return null
        val vpath = VirtualPath.join(segs)
        val client = clientFor(req.headers["authorization"])
        val rule = FileSecurityRules.firstMatch(securityRules(), vpath) ?: return null
        val mode = FileSecurityRules.mode(rule, FileSecurityAction.READ)
        if (mode == "allow") return null
        if (mode == "deny") {
            throw ProtocolError(403, "read_denied", "读取 $vpath 已被安全中心的文件规则禁止")
        }
        if (readGrantValid(client, rule.id)) return null
        val server = options.approval
            ?: throw ProtocolError(403, "read_needs_approval", "读取 $vpath 需要手机确认，但审批通道不可用")
        return server.submit(action, vpath, null, null, client) {
            val expiresAtMs = System.currentTimeMillis() + 120_000L
            readGrants["${client.clientId}|${rule.id}"] = expiresAtMs
            jsonObjectOf("root" to segs[0], "ruleId" to rule.id, "expiresAtMs" to expiresAtMs)
        }
    }

    /** Directory listings/search hide denied or not-yet-approved paths instead of leaking metadata. */
    private fun readVisible(vpath: String, client: LinkClient): Boolean {
        val rule = FileSecurityRules.firstMatch(securityRules(), vpath) ?: return true
        return when (FileSecurityRules.mode(rule, FileSecurityAction.READ)) {
            "allow" -> true
            "ask" -> readGrantValid(client, rule.id)
            else -> false
        }
    }

    private fun writeMode(vpath: String, action: FileSecurityAction, fallback: String = "allow"): String =
        FileSecurityRules.modeFor(securityRules(), vpath, action, fallback)

    /** Validate root alias and resolve segments to an existing node. */
    private fun resolveNode(segs: List<String>, vpath: String): FsNode {
        val root = rootFor(segs[0])
        return root.fs.resolve(segs.drop(1)) ?: throw ProtocolError(404, "not_found", "path not found: $vpath")
    }

    // ---------------------------------------------------------------------
    // Index (M2)
    // ---------------------------------------------------------------------

    @Synchronized
    private fun ensureIndex(): BuiltIndex? {
        if (!options.indexEnabled) return null
        val now = System.currentTimeMillis()
        val cur = builtIndex
        if (cur == null || indexDirty || now - cur.updatedAtMs > Protocol.INDEX_MAX_AGE_MS) {
            val fresh = BuiltIndex.build(roots)
            builtIndex = fresh
            indexDirty = false
            return fresh
        }
        return cur
    }

    @Synchronized
    private fun rebuildIndex(): BuiltIndex? {
        if (!options.indexEnabled) return null
        val fresh = BuiltIndex.build(roots)
        builtIndex = fresh
        indexDirty = false
        return fresh
    }

    private fun markIndexDirty() {
        indexDirty = true
    }

    private fun indexStatusJson(ok: Boolean?): JsonObject {
        val idx = if (options.indexEnabled) ensureIndex() else null
        val o = jsonObjectOf(
            "enabled" to options.indexEnabled,
            "ready" to (idx != null),
            "building" to false,
            "entries" to (idx?.entries?.size ?: 0),
            "truncated" to (idx?.truncated ?: false),
            "updatedAtMs" to (idx?.updatedAtMs ?: 0L),
            "source" to if (idx != null) "index" else "none",
        )
        if (ok != null) o.put("ok", ok)
        val arr = jsonArray()
        for (r in roots) {
            val stat = idx?.perRoot?.get(r.alias)
            arr.add(
                jsonObjectOf(
                    "alias" to r.alias,
                    "entries" to (stat?.entries ?: 0),
                    "truncated" to (stat?.truncated ?: false),
                    "updatedAtMs" to (stat?.updatedAtMs ?: 0L),
                ),
            )
        }
        o.put("roots", arr)
        return o
    }

    // ---------------------------------------------------------------------
    // Endpoints: info / list / stat
    // ---------------------------------------------------------------------

    private class RootCounts(val entryCount: Int, val totalBytes: Long, val truncated: Boolean)

    private fun countRoot(root: ServedRoot): RootCounts {
        val deadline = System.currentTimeMillis() + Protocol.SEARCH_TIMEOUT_MS
        val stack = ArrayDeque<FsNode>()
        stack.addLast(root.fs.rootNode())
        var count = 0
        var bytes = 0L
        var truncated = false
        loop@ while (stack.isNotEmpty()) {
            if (System.currentTimeMillis() > deadline || count >= Protocol.SEARCH_MAX_VISITED) {
                truncated = true
                break
            }
            val cur = stack.removeLast()
            val children = try {
                root.fs.children(cur.docId)
            } catch (e: Exception) {
                continue
            }
            for (child in children) {
                if (child.name == Protocol.TRASH_DIR) continue
                if (System.currentTimeMillis() > deadline || count >= Protocol.SEARCH_MAX_VISITED) {
                    truncated = true
                    break@loop
                }
                count++
                if (child.isDir) stack.addLast(child) else if (child.size > 0) bytes += child.size
            }
        }
        return RootCounts(count, bytes, truncated)
    }

    private fun jsonInfo(query: Map<String, String>): JsonObject {
        val details = query["details"] == "1" || query["details"] == "true"
        val rootDtos = ArrayList<JsonObject>()
        for (root in roots) {
            val item = rootInfoJson(root.alias, root.name, "ok", root.writable)
            if (details) {
                val counts = countRoot(root)
                item.put("entryCount", counts.entryCount.toLong())
                item.put("totalBytes", counts.totalBytes)
                item.put("truncated", counts.truncated)
            }
            rootDtos.add(item)
        }
        for ((alias, name) in unavailableRoots) {
            rootDtos.add(rootInfoJson(alias, name, "missing", false))
        }
        return infoJson(
            deviceId,
            deviceName,
            "android",
            rootDtos,
            System.currentTimeMillis(),
            capabilitiesJson(
                options.indexEnabled,
                options.screenAvailable?.invoke() == true,
                options.controlAvailable?.invoke() == true,
                options.castAvailable?.invoke() == true,
            ),
            options.sessionExpiresAtMs,
        )
    }

    private class Listed(val vpath: String, val name: String, val node: FsNode)

    private fun jsonList(query: Map<String, String>, client: LinkClient): JsonObject {
        val segs = parsePathParam(query)
        val offset = intParam(query, "offset", 0L, 0L, Int.MAX_VALUE.toLong()).toInt()
        val limit = intParam(query, "limit", Protocol.DEFAULT_LIST_LIMIT.toLong(), 1L, Protocol.MAX_LIST_LIMIT.toLong()).toInt()
        val vpath = VirtualPath.join(segs)

        val all = ArrayList<Listed>()
        if (segs.isEmpty()) {
            for (root in roots) {
                if (readVisible("/${root.alias}", client)) all.add(Listed("/${root.alias}", root.alias, root.fs.rootNode()))
            }
        } else {
            val node = resolveNode(segs, vpath)
            if (!node.isDir) throw ProtocolError(400, "not_a_directory", "not a directory: $vpath")
            val root = rootFor(segs[0])
            for (child in root.fs.children(node.docId)) {
                if (child.name == Protocol.TRASH_DIR) continue
                val childPath = "$vpath/${child.name}"
                if (readVisible(childPath, client)) all.add(Listed(childPath, child.name, child))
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

    // ---------------------------------------------------------------------
    // Search / recent
    // ---------------------------------------------------------------------

    private class DirRef(val vpath: String, val node: FsNode, val fs: RootFs)

    private class Hit(val vpath: String, val name: String, val node: FsNode)

    private class WalkOut(val hits: List<Hit>, val truncated: Boolean, val visited: Int)

    private class EntryFilter(
        val kind: String,
        val exts: Set<String>?,
        val since: Long?,
        val until: Long?,
        val minSize: Long?,
        val maxSize: Long?,
    )

    private fun parseExtSet(raw: String?): Set<String>? {
        if (raw.isNullOrBlank()) return null
        val out = HashSet<String>()
        for (tokenRaw in raw.split(',')) {
            val token = tokenRaw.trim().lowercase()
            if (token.isEmpty()) continue
            if (token.contains('/')) throw ProtocolError(400, "bad_request", "ext tokens must not contain '/'")
            val group = EXT_GROUPS[token]
            if (group != null) out.addAll(group) else out.add(token.removePrefix("."))
        }
        return out.ifEmpty { null }
    }

    private fun parseFilter(query: Map<String, String>, defaultKind: String): EntryFilter {
        val kind = query["kind"] ?: defaultKind
        if (kind != "any" && kind != "file" && kind != "dir") {
            throw ProtocolError(400, "bad_request", "kind must be any, file or dir")
        }
        return EntryFilter(
            kind = kind,
            exts = parseExtSet(query["ext"]),
            since = optionalLong(query, "since", 0),
            until = optionalLong(query, "until", 0),
            minSize = optionalLong(query, "minSize", 0),
            maxSize = optionalLong(query, "maxSize", 0),
        )
    }

    private fun nodeMatches(name: String, node: FsNode, f: EntryFilter): Boolean {
        val isDir = node.isDir
        if (f.kind == "file" && isDir) return false
        if (f.kind == "dir" && !isDir) return false
        if (f.exts != null) {
            if (isDir) return false
            val ext = name.substringAfterLast('.', "").lowercase()
            if (ext !in f.exts) return false
        }
        if (f.since != null || f.until != null) {
            val m = node.lastModifiedMs ?: return false
            if (f.since != null && m < f.since) return false
            if (f.until != null && m > f.until) return false
        }
        if (f.minSize != null || f.maxSize != null) {
            if (isDir) return false
            val s = node.size
            if (f.minSize != null && s < f.minSize) return false
            if (f.maxSize != null && s > f.maxSize) return false
        }
        return true
    }

    /** Validate the `root` query param and return "" (all roots) or the resolved virtual prefix. */
    private fun rootPrefix(query: Map<String, String>, what: String): String {
        val rootRaw = query["root"]
        if (rootRaw.isNullOrEmpty() || rootRaw == "/") return ""
        val segs = parsePathParam(query, "root")
        val vpath = VirtualPath.join(segs)
        val node = resolveNode(segs, vpath)
        if (!node.isDir) throw ProtocolError(400, "not_a_directory", "$what root is not a directory: $vpath")
        return vpath
    }

    /**
     * Shared bounded traversal for search and recent. `requireName=true` requires `q` and
     * matches it as a case-insensitive substring; recent matches on filters alone.
     */
    private fun walk(query: Map<String, String>, defaultKind: String, requireName: Boolean, client: LinkClient): WalkOut {
        val q = if (requireName) {
            (query["q"] ?: "").lowercase().ifEmpty { throw ProtocolError(400, "bad_request", "missing query parameter: q") }
        } else {
            ""
        }
        val rootRaw = query["root"]
        val rootSegs = if (rootRaw.isNullOrEmpty() || rootRaw == "/") emptyList() else parsePathParam(query, "root")
        val filter = parseFilter(query, defaultKind)

        val starts = ArrayList<DirRef>()
        if (rootSegs.isEmpty()) {
            for (root in roots) {
                if (readVisible("/${root.alias}", client)) starts.add(DirRef("/${root.alias}", root.fs.rootNode(), root.fs))
            }
        } else {
            val vpath = VirtualPath.join(rootSegs)
            val node = resolveNode(rootSegs, vpath)
            if (!node.isDir) throw ProtocolError(400, "not_a_directory", "root is not a directory: $vpath")
            starts.add(DirRef(vpath, node, rootFor(rootSegs[0]).fs))
        }

        val deadline = System.currentTimeMillis() + Protocol.SEARCH_TIMEOUT_MS
        val hits = ArrayList<Hit>()
        var visited = 0
        var truncated = false
        val stack = ArrayDeque<DirRef>()
        for (i in starts.indices.reversed()) stack.addLast(starts[i])

        loop@ while (stack.isNotEmpty()) {
            if (System.currentTimeMillis() > deadline || visited >= Protocol.SEARCH_MAX_VISITED ||
                hits.size >= Protocol.SEARCH_MATCH_CAP
            ) {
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
                if (child.name == Protocol.TRASH_DIR) continue
                if (System.currentTimeMillis() > deadline || visited >= Protocol.SEARCH_MAX_VISITED) {
                    truncated = true
                    break@loop
                }
                visited++
                val childV = "${cur.vpath}/${child.name}"
                if (!readVisible(childV, client)) continue
                val nameOk = !requireName || child.name.lowercase().contains(q)
                if (nameOk && nodeMatches(child.name, child, filter)) {
                    hits.add(Hit(childV, child.name, child))
                    if (hits.size >= Protocol.SEARCH_MATCH_CAP) {
                        truncated = true
                        break@loop
                    }
                }
                if (child.isDir) subdirs.add(child)
            }
            for (i in subdirs.indices.reversed()) {
                val d = subdirs[i]
                stack.addLast(DirRef("${cur.vpath}/${d.name}", d, cur.fs))
            }
        }
        return WalkOut(hits, truncated, visited)
    }

    private fun jsonSearch(query: Map<String, String>, client: LinkClient): JsonObject {
        val sort = query["sort"]
        if (!sort.isNullOrEmpty() && sort != "name" && sort != "mtime" && sort != "size") {
            throw ProtocolError(400, "bad_request", "sort must be name, mtime or size")
        }
        val qLower = (query["q"] ?: "").lowercase().ifEmpty { throw ProtocolError(400, "bad_request", "missing query parameter: q") }
        val limit = intParam(query, "limit", Protocol.DEFAULT_SEARCH_LIMIT.toLong(), 1L, Protocol.MAX_SEARCH_LIMIT.toLong()).toInt()
        val filter = parseFilter(query, "any")
        val prefix = rootPrefix(query, "search")

        val idx = ensureIndex()
        if (idx != null) {
            val res = idx.query(prefix, qLower, { name, node -> nodeMatches(name, node, filter) }, sort, limit)
            val items = res.hits.filter { readVisible(it.vpath, client) }.map { entryJson(it.vpath, it.name, it.node) }
            return searchJson(items, res.truncated, res.visited, res.total, "index")
        }

        val out = walk(query, "any", requireName = true, client)
        val ordered = out.hits.toMutableList()
        when (sort) {
            null, "" -> Unit
            "name" -> ordered.sortWith(compareBy { it.name.lowercase() })
            "mtime" -> ordered.sortWith(compareByDescending<Hit> { it.node.lastModifiedMs ?: 0L }.thenBy { it.vpath })
            "size" -> ordered.sortWith(compareByDescending<Hit> { if (it.node.isDir) 0L else it.node.size }.thenBy { it.vpath })
        }
        val total = ordered.size
        val page = ordered.take(limit)
        val items = page.map { entryJson(it.vpath, it.name, it.node) }
        return searchJson(items, out.truncated || total > page.size, out.visited, total, "walk")
    }

    private fun jsonRecent(query: Map<String, String>, client: LinkClient): JsonObject {
        val limit = intParam(query, "limit", Protocol.DEFAULT_RECENT_LIMIT.toLong(), 1L, Protocol.MAX_RECENT_LIMIT.toLong()).toInt()
        val filter = parseFilter(query, "file")
        val prefix = rootPrefix(query, "recent")

        val idx = ensureIndex()
        if (idx != null) {
            val res = idx.query(prefix, null, { name, node -> nodeMatches(name, node, filter) }, "mtime", limit)
            val items = res.hits.filter { readVisible(it.vpath, client) }.map { entryJson(it.vpath, it.name, it.node) }
            return searchJson(items, res.truncated, res.visited, res.total, "index")
        }

        val out = walk(query, "file", requireName = false, client)
        val ordered = out.hits.sortedWith(
            compareByDescending<Hit> { it.node.lastModifiedMs ?: 0L }.thenBy { it.vpath },
        )
        val total = ordered.size
        val page = ordered.take(limit)
        val items = page.map { entryJson(it.vpath, it.name, it.node) }
        return searchJson(items, out.truncated || total > page.size, out.visited, total, "walk")
    }

    // ---------------------------------------------------------------------
    // Thumbnail
    // ---------------------------------------------------------------------

    private fun scaleToMaxEdge(bitmap: Bitmap, maxEdge: Int): Bitmap {
        val longest = maxOf(bitmap.width, bitmap.height)
        if (longest <= maxEdge) return bitmap
        val ratio = maxEdge.toFloat() / longest.toFloat()
        val w = (bitmap.width * ratio).toInt().coerceAtLeast(1)
        val h = (bitmap.height * ratio).toInt().coerceAtLeast(1)
        return Bitmap.createScaledBitmap(bitmap, w, h, true)
    }

    private fun encodeJpegUnder(bitmap: Bitmap, maxBytes: Int): ByteArray {
        for (quality in intArrayOf(85, 78, 70, 62, 55, 48, 40, 32)) {
            val bos = ByteArrayOutputStream()
            bitmap.compress(Bitmap.CompressFormat.JPEG, quality, bos)
            if (bos.size() <= maxBytes) return bos.toByteArray()
        }
        val bos = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.JPEG, 28, bos)
        return bos.toByteArray()
    }

    /**
     * `/v1/fs/thumbnail`: downscale an image via BitmapFactory (with inSampleSize) and
     * re-encode as JPEG ≤ ~300 KB. Non-images / undecodable files return 415 not_image.
     */
    private fun streamThumbnail(query: Map<String, String>, resp: Resp) {
        val segs = parsePathParam(query)
        val maxEdge = intParam(query, "maxEdge", 1024L, 64L, 2048L).toInt()
        if (segs.isEmpty()) throw ProtocolError(400, "not_a_file", "not a file: /")
        val vpath = VirtualPath.join(segs)
        val node = resolveNode(segs, vpath)
        if (node.isDir) throw ProtocolError(400, "not_a_file", "not a file: $vpath")
        val fs = rootFor(segs[0]).fs

        val decoded = try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            fs.openStream(node, 0).use { BitmapFactory.decodeStream(it, null, bounds) }
            val w = bounds.outWidth
            val h = bounds.outHeight
            if (w <= 0 || h <= 0) {
                null
            } else {
                var sample = 1
                val longest = maxOf(w, h)
                while (longest / (sample * 2) >= maxEdge) sample *= 2
                val opts = BitmapFactory.Options().apply { inSampleSize = sample }
                fs.openStream(node, 0).use { BitmapFactory.decodeStream(it, null, opts) }
            }
        } catch (e: Throwable) {
            null
        }
        if (decoded == null) throw ProtocolError(415, "not_image", "not an image: $vpath")

        var current: Bitmap = decoded
        try {
            val scaled = scaleToMaxEdge(current, maxEdge)
            if (scaled !== current) {
                current.recycle()
                current = scaled
            }
            var bytes = encodeJpegUnder(current, MAX_THUMBNAIL_BYTES)
            // Extremely noisy photos can still exceed the cap at quality 28: shrink further.
            while (bytes.size > MAX_THUMBNAIL_BYTES && maxOf(current.width, current.height) > 64) {
                val smallerW = (current.width * 0.75f).toInt().coerceAtLeast(1)
                val smallerH = (current.height * 0.75f).toInt().coerceAtLeast(1)
                val smaller = Bitmap.createScaledBitmap(current, smallerW, smallerH, true)
                current.recycle()
                current = smaller
                bytes = encodeJpegUnder(current, MAX_THUMBNAIL_BYTES)
            }
            val header = "HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nContent-Length: ${bytes.size}\r\n" +
                "Cache-Control: no-store\r\nConnection: close\r\n\r\n"
            resp.started = true
            resp.out.write(header.toByteArray(Charsets.ISO_8859_1))
            resp.out.write(bytes)
            resp.out.flush()
        } finally {
            if (!current.isRecycled) current.recycle()
        }
    }

    // ---------------------------------------------------------------------
    // read_text (M2: encodings + line ranges)
    // ---------------------------------------------------------------------

    private fun jsonReadText(query: Map<String, String>): JsonObject {
        val segs = parsePathParam(query)
        val offset = intParam(query, "offset", 0L, 0L, Long.MAX_VALUE)
        val limit = intParam(query, "limit", 65_536, 1L, Protocol.MAX_TEXT_READ.toLong()).toInt()
        val encodingRaw = TextCodec.normalizeEncoding(query["encoding"])
        val linesSpec = TextCodec.parseLinesSpec(query["lines"])
        if (segs.isEmpty()) throw ProtocolError(400, "not_a_file", "not a file: /")
        val vpath = VirtualPath.join(segs)
        val node = resolveNode(segs, vpath)
        if (node.isDir) throw ProtocolError(400, "not_a_file", "not a file: $vpath")
        val fs = rootFor(segs[0]).fs

        val size = node.size
        if (size > Protocol.MAX_TEXT_FILE) {
            throw ProtocolError(413, "too_large", "file is $size bytes; text reads are limited to ${Protocol.MAX_TEXT_FILE} bytes")
        }

        if (linesSpec != null) {
            val readLen = if (size >= 0) size.toInt().coerceAtMost(Protocol.MAX_TEXT_FILE + 1) else Protocol.MAX_TEXT_FILE + 1
            val bytes = fs.readRange(node, 0, readLen)
            if (bytes.size > Protocol.MAX_TEXT_FILE) {
                throw ProtocolError(413, "too_large", "file is larger than ${Protocol.MAX_TEXT_FILE} bytes")
            }
            val decoded = TextCodec.decode(bytes, encodingRaw)
            val sel = TextCodec.selectLines(decoded.text, linesSpec)
            return readTextJson(
                path = vpath,
                offset = 0,
                bytesRead = sel.text.toByteArray(Charsets.UTF_8).size,
                totalSize = if (size >= 0) size else bytes.size.toLong(),
                truncated = sel.truncated,
                text = sel.text,
                encoding = decoded.encoding,
                lineStart = sel.lineStart,
                lineEnd = sel.lineEnd,
                totalLines = sel.totalLines,
            )
        }

        if (size >= 0 && offset >= size) {
            val enc = when (encodingRaw) {
                "auto" -> "utf-8"
                "utf-16" -> "utf-16le"
                else -> encodingRaw
            }
            return readTextJson(vpath, offset, 0, size, false, "", enc)
        }
        val readLen = if (size >= 0) minOf(limit.toLong(), size - offset).toInt() else limit + 1
        val bytes = fs.readRange(node, offset, readLen)
        if (size < 0 && offset == 0L && bytes.size > Protocol.MAX_TEXT_FILE) {
            throw ProtocolError(413, "too_large", "file is larger than ${Protocol.MAX_TEXT_FILE} bytes")
        }
        val slice = if (bytes.size > limit) bytes.copyOfRange(0, limit) else bytes
        val wantsUtf16 = encodingRaw == "utf-16" || encodingRaw == "utf-16le" || encodingRaw == "utf-16be"
        if (!wantsUtf16 && slice.contains(0.toByte())) {
            throw ProtocolError(415, "not_text", "content contains NUL bytes; use /v1/fs/content instead")
        }
        val decoded = TextCodec.decode(slice, encodingRaw)
        val total = if (size >= 0) size else offset + slice.size
        val bytesRead = slice.size
        return readTextJson(vpath, offset, bytesRead, total, offset + bytesRead < total, decoded.text, decoded.encoding)
    }

    // ---------------------------------------------------------------------
    // Content streaming (GET) + zip (M2)
    // ---------------------------------------------------------------------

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

    private class ZipItem(val node: FsNode, val fs: RootFs, val name: String)

    private fun handleZip(req: Request, resp: Resp) {
        val body = try {
            JsonParser.parseObject(String(req.body, Charsets.UTF_8))
        } catch (e: ProtocolError) {
            throw e
        } catch (e: Exception) {
            throw ProtocolError(400, "bad_request", "request body must be a JSON object")
        }
        val rawPaths = body["paths"] as? List<*>
            ?: throw ProtocolError(400, "bad_request", "paths must be a non-empty array")
        if (rawPaths.isEmpty()) throw ProtocolError(400, "bad_request", "paths must be a non-empty array")
        if (rawPaths.size > Protocol.MAX_ZIP_FILES) {
            throw ProtocolError(400, "bad_request", "at most ${Protocol.MAX_ZIP_FILES} paths per zip")
        }
        // Validate everything before writing response headers.
        val items = ArrayList<ZipItem>()
        val usedNames = HashSet<String>()
        var totalSize = 0L
        for (raw in rawPaths) {
            if (raw !is String) throw ProtocolError(400, "bad_request", "paths must be strings")
            val gateReq = Request(req.method, req.path, mapOf("path" to raw), req.headers, req.body)
            val pending = gateRead(gateReq, "read.zip")
            if (pending != null) {
                sendJson(resp, 202, pending)
                return
            }
            val segs = parsePathParam(mapOf("path" to raw))
            if (segs.isEmpty()) throw ProtocolError(400, "not_a_file", "not a file: /")
            val vpath = VirtualPath.join(segs)
            val node = resolveNode(segs, vpath)
            if (node.isDir) throw ProtocolError(400, "not_a_file", "not a file: $vpath")
            if (node.size > 0) totalSize += node.size
            if (totalSize > Protocol.MAX_ZIP_BYTES) {
                throw ProtocolError(413, "too_large", "zip exceeds ${Protocol.MAX_ZIP_BYTES} bytes")
            }
            var name = segs.joinToString("/")
            if (name in usedNames) {
                val dot = name.lastIndexOf('.')
                val base = if (dot > name.lastIndexOf('/')) name.substring(0, dot) else name
                val ext = if (dot > name.lastIndexOf('/')) name.substring(dot) else ""
                var i = 2
                while ("$base~$i$ext" in usedNames) i++
                name = "$base~$i$ext"
            }
            usedNames.add(name)
            items.add(ZipItem(node, rootFor(segs[0]).fs, name))
        }

        resp.started = true
        val head = "HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
        resp.out.write(head.toByteArray(Charsets.ISO_8859_1))
        val zip = ZipOutputStream(resp.out)
        try {
            val buf = ByteArray(64 * 1024)
            for (item in items) {
                val entry = ZipEntry(item.name)
                entry.time = item.node.lastModifiedMs ?: System.currentTimeMillis()
                zip.putNextEntry(entry)
                item.fs.openStream(item.node, 0).use { input ->
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        if (n > 0) zip.write(buf, 0, n)
                    }
                }
                zip.closeEntry()
            }
            zip.finish()
        } finally {
            resp.out.flush()
        }
    }

    // ---------------------------------------------------------------------
    // M3 writes: validation here, execution after phone approval
    // ---------------------------------------------------------------------

    private class WriteHttpResult(val status: Int, val body: JsonObject)

    private fun sendWrite(resp: Resp, result: WriteHttpResult) {
        sendJson(resp, result.status, result.body)
    }

    private fun writableRoot(alias: String): ServedRoot {
        val root = rootFor(alias)
        if (!root.writable) {
            throw ProtocolError(403, "not_writable", "root /$alias is read-only; enable write access for it in the app")
        }
        return root
    }

    private fun parseJsonBody(req: Request): Map<String, Any?> = try {
        JsonParser.parseObject(String(req.body, Charsets.UTF_8))
    } catch (e: ProtocolError) {
        throw e
    } catch (e: Exception) {
        throw ProtocolError(400, "bad_request", "request body must be a JSON object")
    }

    private fun stringField(map: Map<String, Any?>, name: String, maxLen: Int = 4096): String {
        val v = (map[name] as? String)?.trim()
        if (v.isNullOrEmpty() || v.length > maxLen) {
            throw ProtocolError(400, "bad_request", "invalid or missing field: $name")
        }
        return v
    }

    private fun boolField(map: Map<String, Any?>, name: String, default: Boolean): Boolean {
        val v = map[name] ?: return default
        return when (v) {
            is Boolean -> v
            is Number -> v.toInt() != 0
            is String -> v == "1" || v.equals("true", ignoreCase = true)
            else -> default
        }
    }

    private fun submitWrite(
        action: String,
        path: String?,
        targetPath: String?,
        bytes: Long?,
        client: LinkClient,
        mode: String,
        run: () -> JsonObject,
    ): WriteHttpResult {
        if (mode == "deny") {
            throw ProtocolError(403, "write_denied", "操作 ${path ?: targetPath ?: ""} 已被安全中心的文件规则禁止")
        }
        if (mode == "allow") {
            try {
                val result = run()
                options.audit?.log(action, client.clientId, client.clientName, path, targetPath, ok = true)
                return WriteHttpResult(200, result)
            } catch (e: Exception) {
                options.audit?.log(action, client.clientId, client.clientName, path, targetPath,
                    ok = false, detail = e.message ?: e.javaClass.simpleName)
                throw e
            }
        }
        val server = options.approval ?: throw ProtocolError(403, "write_disabled", "modifications require the phone approval channel")
        return WriteHttpResult(202, server.submit(action, path, targetPath, bytes, client, run))
    }

    private fun handlePutContent(req: Request): WriteHttpResult {
        val segs = parseWritePath(req.query["path"])
        if (segs.size < 2) throw ProtocolError(400, "bad_request", "cannot write to a shared root")
        val root = writableRoot(segs[0])
        val rel = segs.drop(1)
        val vpath = "/" + segs.joinToString("/")
        val parentSegs = segs.dropLast(1)
        val parentVpath = "/" + parentSegs.joinToString("/")
        val parent = if (parentSegs.size == 1) root.fs.rootNode() else resolveNode(parentSegs, parentVpath)
        if (!parent.isDir) throw ProtocolError(400, "not_a_directory", "parent is not a directory: $parentVpath")
        val name = rel.last()
        val existing = root.fs.children(parent.docId).firstOrNull { it.name == name }
        val overwrite = req.query["overwrite"] == "1" || req.query["overwrite"] == "true"
        if (existing != null) {
            if (existing.isDir) throw ProtocolError(400, "not_a_file", "target is a directory: $vpath")
            if (!overwrite) throw ProtocolError(409, "already_exists", "file already exists: $vpath (pass overwrite=1)")
        }
        val bytes = req.body
        if (bytes.size > Protocol.MAX_WRITE_BYTES) {
            throw ProtocolError(413, "too_large", "request body exceeds ${Protocol.MAX_WRITE_BYTES} bytes")
        }
        val sha = sha256Hex(bytes)
        val client = clientFor(req.headers["authorization"])
        return submitWrite("write.put", vpath, null, bytes.size.toLong(), client,
            writeMode(vpath, FileSecurityAction.WRITE)) {
            val node = root.fs.writeFile(rel, ByteArrayInputStream(bytes), bytes.size.toLong(), overwrite)
            val entry = entryJson(vpath, node.name.ifEmpty { name }, node)
            entry.put("sha256", sha)
            entry.put("overwritten", existing != null)
            markIndexDirty()
            entry
        }
    }

    private fun handleMkdir(req: Request): WriteHttpResult {
        val body = parseJsonBody(req)
        val segs = parseWritePath(stringField(body, "path"))
        val parents = boolField(body, "parents", true)
        if (segs.size < 2) throw ProtocolError(400, "bad_request", "cannot create a shared root")
        val root = writableRoot(segs[0])
        val rel = segs.drop(1)
        val vpath = "/" + segs.joinToString("/")
        if (root.fs.resolve(rel) != null) {
            throw ProtocolError(409, "already_exists", "already exists: $vpath")
        }
        if (!parents && root.fs.resolve(rel.dropLast(1)) == null) {
            throw ProtocolError(404, "not_found", "parent directory not found: $vpath")
        }
        val client = clientFor(req.headers["authorization"])
        return submitWrite("write.mkdir", vpath, null, null, client,
            writeMode(vpath, FileSecurityAction.WRITE)) {
            val node = root.fs.mkdir(rel, parents)
            markIndexDirty()
            entryJson(vpath, node.name.ifEmpty { rel.last() }, node)
        }
    }

    private fun handleMove(req: Request): WriteHttpResult {
        val body = parseJsonBody(req)
        val fromSegs = parseWritePath(stringField(body, "from"))
        val toSegs = parseWritePath(stringField(body, "to"))
        val overwrite = boolField(body, "overwrite", false)
        if (fromSegs.size < 2 || toSegs.size < 2) throw ProtocolError(400, "bad_request", "cannot move a shared root")
        if (fromSegs[0] != toSegs[0]) {
            throw ProtocolError(400, "cross_root", "move only supports paths inside the same root")
        }
        val root = writableRoot(fromSegs[0])
        val fromRel = fromSegs.drop(1)
        val toRel = toSegs.drop(1)
        val fromVpath = "/" + fromSegs.joinToString("/")
        val toVpath = "/" + toSegs.joinToString("/")
        val src = resolveNode(fromSegs, fromVpath)
        if (src.isDir && toVpath.startsWith("$fromVpath/")) {
            throw ProtocolError(400, "bad_request", "cannot move a directory into itself")
        }
        if (fromRel == toRel) throw ProtocolError(400, "bad_request", "source and destination are the same")
        val destParent = root.fs.resolve(toRel.dropLast(1))
            ?: throw ProtocolError(404, "not_found", "destination parent not found: $toVpath")
        if (!destParent.isDir) throw ProtocolError(400, "not_a_directory", "destination parent is not a directory")
        val existing = root.fs.children(destParent.docId).firstOrNull { it.name == toRel.last() }
        if (existing != null && !overwrite) {
            throw ProtocolError(409, "already_exists", "destination already exists: $toVpath")
        }
        val client = clientFor(req.headers["authorization"])
        val mode = FileSecurityRules.strictest(
            writeMode(fromVpath, FileSecurityAction.WRITE),
            writeMode(toVpath, FileSecurityAction.WRITE),
        )
        return submitWrite("write.move", fromVpath, toVpath, null, client, mode) {
            val node = root.fs.move(fromRel, toRel, overwrite)
            markIndexDirty()
            entryJson(toVpath, node.name.ifEmpty { toRel.last() }, node)
        }
    }

    private fun ensureDir(fs: RootFs, segs: List<String>) {
        try {
            fs.mkdir(segs, true)
        } catch (e: ProtocolError) {
            if (e.code != "already_exists") throw e
        }
    }

    private fun handleDelete(req: Request): WriteHttpResult {
        val body = parseJsonBody(req)
        val segs = parseWritePath(stringField(body, "path"))
        val recursive = boolField(body, "recursive", false)
        if (segs.size < 2) throw ProtocolError(400, "cannot_delete_root", "cannot delete a shared root")
        val root = writableRoot(segs[0])
        val rel = segs.drop(1)
        val vpath = "/" + segs.joinToString("/")
        val src = resolveNode(segs, vpath)
        if (src.isDir && !recursive) {
            val kids = root.fs.children(src.docId).filter { it.name != Protocol.TRASH_DIR }
            if (kids.isNotEmpty()) {
                throw ProtocolError(409, "not_empty", "directory is not empty: $vpath (pass recursive=1)")
            }
        }
        val client = clientFor(req.headers["authorization"])
        return submitWrite("write.delete", vpath, null, null, client,
            writeMode(vpath, FileSecurityAction.DELETE)) {
            val ts = System.currentTimeMillis().toString()
            val trashParent = listOf(Protocol.TRASH_DIR, ts) + rel.dropLast(1)
            ensureDir(root.fs, trashParent)
            val destRel = trashParent + rel.last()
            root.fs.move(rel, destRel, false)
            markIndexDirty()
            jsonObjectOf(
                "path" to vpath,
                "trashedTo" to "/${root.alias}/${destRel.joinToString("/")}",
            )
        }
    }

    private fun handleInboxClear(req: Request): WriteHttpResult {
        val root = roots.firstOrNull { it.alias == "inbox" }
            ?: throw ProtocolError(404, "not_found", "inbox is not available on this phone")
        val client = clientFor(req.headers["authorization"])
        return submitWrite("inbox.clear", "/inbox", null, null, client,
            writeMode("/inbox", FileSecurityAction.DELETE, fallback = "ask")) {
            val kids = root.fs.children(root.fs.rootNode().docId).filter { it.name != Protocol.TRASH_DIR }
            if (kids.isEmpty()) {
                jsonObjectOf("removed" to 0, "trashedTo" to null)
            } else {
                val ts = System.currentTimeMillis().toString()
                val trashDir = listOf(Protocol.TRASH_DIR, ts)
                ensureDir(root.fs, trashDir)
                var removed = 0
                for (child in kids) {
                    root.fs.move(listOf(child.name), trashDir + child.name, false)
                    removed++
                }
                markIndexDirty()
                jsonObjectOf("removed" to removed, "trashedTo" to "/inbox/${Protocol.TRASH_DIR}/$ts")
            }
        }
    }

    private companion object {
        const val MAX_REQUEST_BODY_BYTES = 67_108_864L + 65_536L // MAX_WRITE_BYTES + small JSON slack
        const val MAX_THUMBNAIL_BYTES = 300_000
        val EXT_GROUPS: Map<String, List<String>> = mapOf(
            "image" to listOf("jpg", "jpeg", "png", "gif", "webp", "heic", "bmp"),
            "video" to listOf("mp4", "mov", "mkv", "webm", "3gp", "avi"),
            "audio" to listOf("mp3", "m4a", "wav", "ogg", "flac", "aac"),
            "doc" to listOf("pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "md", "rtf", "csv"),
        )
    }
}
