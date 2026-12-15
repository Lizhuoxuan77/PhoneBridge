package dev.phonebridge.protocol.ble

import dev.phonebridge.protocol.jsonObjectOf
import java.security.MessageDigest
import java.util.UUID

/**
 * BLE rendezvous wire formats (docs/protocol.md §7.1 / §7.1.1).
 *
 * Manufacturer Specific Data (company id 0xFFFF, 14 bytes):
 *   [0..1] magic "PL" | [2] version = 1 | [3] flags (bit0 = IPv4 present, bit1 = P2P ready)
 *   [4..5] HTTP port (uint16 LE) | [6..9] IPv4 (network order) | [10..13] sha256(deviceId)[0..3]
 */
object BleRendezvous {
    const val MANUFACTURER_ID = 0xFFFF
    const val ADVERT_LENGTH = 14

    val SERVICE_UUID: UUID = UUID.fromString("6e2f8a10-7b3c-4d5e-9f01-50484f4e454c")
    val INFO_CHAR_UUID: UUID = UUID.fromString("6e2f8a11-7b3c-4d5e-9f01-50484f4e454c")

    fun encodeAdvert(deviceId: String, port: Int, ipv4: String?, p2pReady: Boolean): ByteArray {
        val payload = ByteArray(ADVERT_LENGTH)
        payload[0] = 0x50 // 'P'
        payload[1] = 0x4C // 'L'
        payload[2] = 1
        var flags = 0
        val octets = ipv4?.split('.')?.mapNotNull { it.toIntOrNull() }
        if (octets != null && octets.size == 4 && octets.all { it in 0..255 }) {
            flags = flags or 1
            for (i in 0..3) payload[6 + i] = octets[i].toByte()
        }
        if (p2pReady) flags = flags or 2
        payload[3] = flags.toByte()
        payload[4] = (port and 0xFF).toByte()
        payload[5] = ((port ushr 8) and 0xFF).toByte()
        val digest = MessageDigest.getInstance("SHA-256").digest(deviceId.toByteArray(Charsets.UTF_8))
        System.arraycopy(digest, 0, payload, 10, 4)
        return payload
    }

    /** JSON served through the GATT characteristic; deliberately carries no passphrase or HTTP token. */
    fun gattInfoJson(
        ready: Boolean,
        goIp: String?,
        ssid: String?,
        p2pDeviceName: String?,
        port: Int,
        deviceName: String,
    ): String {
        val o = jsonObjectOf("v" to 1, "ready" to ready, "port" to port, "deviceName" to deviceName)
        if (ready && goIp != null) {
            o.put("goIp", goIp)
            if (!ssid.isNullOrBlank()) o.put("ssid", ssid)
            if (!p2pDeviceName.isNullOrBlank()) o.put("p2pDeviceName", p2pDeviceName)
        }
        return o.toString()
    }
}
