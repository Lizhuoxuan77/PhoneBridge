package dev.phonebridge.transport.lan

import dev.phonebridge.protocol.DiscoveryProtocol
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetSocketAddress

/**
 * Answers UDP discovery probes ("PHONEBRIDGE_DISCOVER 1") from a PC on the same L2 segment
 * with the HTTP port and identity (wire format in [DiscoveryProtocol]).
 *
 * The OS can abort the UDP socket when the phone's network changes (Wi-Fi connect/switch,
 * doze). After such an error the socket is dead and keeps failing with ECONNABORTED, so on
 * any receive/send error the loop closes it and rebinds the discovery port instead of
 * spinning on the broken socket.
 */
class DiscoveryResponder(
    private val discoveryPort: Int,
    private val httpPort: Int,
    private val deviceId: String,
    private val deviceName: String,
    private val log: (String) -> Unit = {},
) {
    @Volatile
    private var socket: DatagramSocket? = openSocket()

    @Volatile
    private var running = false
    private var thread: Thread? = null

    private fun openSocket(): DatagramSocket {
        val s = DatagramSocket(null)
        try {
            s.reuseAddress = true
            s.broadcast = true
            s.bind(InetSocketAddress(discoveryPort))
            return s
        } catch (e: Exception) {
            runCatching { s.close() }
            throw e
        }
    }

    fun start() {
        running = true
        val t = Thread {
            val buf = ByteArray(256)
            while (running) {
                val sock = socket
                if (sock == null) {
                    if (!rebind()) sleepQuietly(500)
                    continue
                }
                try {
                    val packet = DatagramPacket(buf, buf.size)
                    sock.receive(packet)
                    val message = String(packet.data, packet.offset, packet.length, Charsets.UTF_8).trim()
                    if (message == DiscoveryProtocol.PROBE) {
                        val payload = DiscoveryProtocol.replyJson(deviceId, deviceName, httpPort)
                            .toByteArray(Charsets.UTF_8)
                        sock.send(DatagramPacket(payload, payload.size, packet.address, packet.port))
                    }
                } catch (e: Exception) {
                    if (!running) break
                    log("发现应答异常，重建 UDP 套接字：${e.message}")
                    runCatching { sock.close() }
                    if (socket === sock) socket = null
                    sleepQuietly(100)
                }
            }
        }
        t.isDaemon = true
        t.name = "phonebridge-discovery"
        thread = t
        t.start()
    }

    /** Re-creates the UDP socket after an OS abort. */
    private fun rebind(): Boolean {
        if (!running) return false
        return try {
            socket = openSocket()
            if (running) log("UDP 发现套接字已重建：端口 $discoveryPort")
            true
        } catch (e: Exception) {
            if (running) log("UDP 发现套接字重建失败：${e.message ?: e.javaClass.simpleName}")
            false
        }
    }

    private fun sleepQuietly(ms: Long) {
        try {
            Thread.sleep(ms)
        } catch (_: InterruptedException) {
            // exit loop on next check
        }
    }

    fun stop() {
        running = false
        val sock = socket
        socket = null
        runCatching { sock?.close() }
        thread = null
    }
}
