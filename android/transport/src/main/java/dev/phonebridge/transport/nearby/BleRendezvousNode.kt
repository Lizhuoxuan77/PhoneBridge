package dev.phonebridge.transport.nearby

import android.content.Context
import dev.phonebridge.runtime.BleNode
import dev.phonebridge.runtime.DeviceIdentity
import dev.phonebridge.runtime.LinkEvent
import dev.phonebridge.runtime.P2pInfo

/**
 * Near-field rendezvous transport: connectable BLE advert + GATT characteristic that hands the
 * phone's current Wi-Fi Direct group info to the PC. Advertising failure degrades the whole
 * node; only the GATT part may fail on its own (reported via [LinkEvent.GattState]).
 */
class BleRendezvousNode(private val context: Context, private val log: (String) -> Unit) : BleNode {
    private var advertiser: BleAdvertiser? = null
    private var gatt: BleGattServer? = null

    override fun start(
        port: Int,
        device: DeviceIdentity,
        lanIp: String?,
        emit: (LinkEvent) -> Unit,
    ): String? {
        gatt?.stop()
        gatt = null
        advertiser?.stop()
        advertiser = null

        val adv = BleAdvertiser(context, port, device.deviceId, lanIp, log)
        val advError = adv.start()
        if (advError != null) {
            adv.stop()
            emit(LinkEvent.BleState(false, advError))
            return advError
        }
        advertiser = adv
        emit(LinkEvent.BleState(true))

        val server = BleGattServer(context, port, device.deviceName, log)
        val gattError = server.start()
        if (gattError == null) {
            gatt = server
            emit(LinkEvent.GattState(true))
        } else {
            gatt = null
            emit(LinkEvent.GattState(false, gattError))
        }
        return null
    }

    override fun updateP2pInfo(info: P2pInfo?) {
        if (info == null) gatt?.clearP2pInfo() else gatt?.updateP2pInfo(info.goIp, info.network, info.ownerName)
    }

    override fun setP2pReady(ready: Boolean) {
        advertiser?.setP2pReady(ready)
        if (!ready) gatt?.clearP2pInfo()
    }

    override fun stop() {
        gatt?.stop()
        gatt = null
        advertiser?.stop()
        advertiser = null
    }
}
