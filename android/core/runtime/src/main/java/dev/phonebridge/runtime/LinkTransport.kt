package dev.phonebridge.runtime

/** Immutable device identity handed to transports (advert BLE idHash, /v1/info, UDP reply). */
data class DeviceIdentity(val deviceId: String, val deviceName: String)

/** Wi-Fi Direct group-owner info the BLE GATT characteristic hands to the PC. */
data class P2pInfo(val goIp: String, val network: String?, val ownerName: String?)

/** Events transports report to the orchestrator; transports never write [StatusStore] themselves. */
sealed interface LinkEvent {
    data class UdpState(val ok: Boolean, val reason: String? = null) : LinkEvent
    data class BleState(val ok: Boolean, val reason: String? = null) : LinkEvent
    data class GattState(val ok: Boolean, val reason: String? = null) : LinkEvent
    data class P2pReady(val ip: String, val network: String?, val ownerName: String?) : LinkEvent
    data class P2pFailed(val reason: String) : LinkEvent
}

/** Same-LAN transport: HTTP file server plus (optional) UDP discovery responder. */
interface LanNode {
    /**
     * Binds and starts serving. Emits [LinkEvent.UdpState] for the discovery responder.
     * @throws LinkFailure.Fatal when the HTTP server cannot bind; returns the bound port.
     */
    fun start(port: Int, roots: List<dev.phonebridge.protocol.fs.ServedRoot>, token: String, device: DeviceIdentity, emit: (LinkEvent) -> Unit): Int

    fun stop()
}

/** Near-field BLE rendezvous transport: connectable advert + GATT characteristic. */
interface BleNode {
    /**
     * @return null on success, or a human-readable reason why BLE advertising is off.
     * GATT failure alone is reported through [LinkEvent.GattState].
     */
    fun start(port: Int, device: DeviceIdentity, lanIp: String?, emit: (LinkEvent) -> Unit): String?

    fun updateP2pInfo(info: P2pInfo?)

    fun setP2pReady(ready: Boolean)

    fun stop()
}

/** Wi-Fi Direct group owner. Ready/failure arrive asynchronously as [LinkEvent.P2pReady]/[P2pFailed]. */
interface P2pNode {
    fun start(emit: (LinkEvent) -> Unit)

    fun stop()
}
