package dev.phonebridge.protocol

/** UDP discovery wire format (docs/protocol.md §7). */
object DiscoveryProtocol {
    const val PROBE = "PHONEBRIDGE_DISCOVER 1"

    fun replyJson(deviceId: String, deviceName: String, port: Int): String = jsonObjectOf(
        "phonebridge" to 1,
        "deviceId" to deviceId,
        "deviceName" to deviceName,
        "platform" to "android",
        "port" to port,
    ).toString()
}
