package dev.phonebridge.transport.lan

import dev.phonebridge.protocol.DiscoveryProtocol
import java.net.DatagramPacket
import java.net.DatagramSocket

/**
 * Answers UDP discovery probes ("PHONEBRIDGE_DISCOVER 1") from a PC on the same L2 segment
 * with the HTTP port and identity (wire format in [DiscoveryProtocol]).
 */
class DiscoveryResponder(
    discoveryPort: Int,
    private val httpPort: Int,
    private val deviceId: String,
    private val deviceName: String,
    private val log: (String) -> Unit = {},
) {
    private val socket = DatagramSocket(discoveryPort)

    @Volatile
    private var running = false
    private var thread: Thread? = null

    fun start() {
        socket.broadcast = true
        running = true
        val t = Thread {
            val buf = ByteArray(256)
            while (running) {
                try {
                    val packet = DatagramPacket(buf, buf.size)
                    socket.receive(packet)
                    val message = String(packet.data, packet.offset, packet.length, Charsets.UTF_8).trim()
                    if (message == DiscoveryProtocol.PROBE) {
                        val payload = DiscoveryProtocol.replyJson(deviceId, deviceName, httpPort)
                            .toByteArray(Charsets.UTF_8)
                        socket.send(DatagramPacket(payload, payload.size, packet.address, packet.port))
                    }
                } catch (e: Exception) {
                    if (!running) break
                    log("发现应答异常：${e.message}")
                    try {
                        Thread.sleep(50)
                    } catch (_: InterruptedException) {
                        break
                    }
                }
            }
        }
        t.isDaemon = true
        t.name = "phonebridge-discovery"
        thread = t
        t.start()
    }

    fun stop() {
        running = false
        runCatching { socket.close() }
        thread = null
    }
}
