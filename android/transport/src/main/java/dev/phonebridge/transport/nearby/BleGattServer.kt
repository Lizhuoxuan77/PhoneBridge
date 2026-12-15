package dev.phonebridge.transport.nearby

import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattServer
import android.bluetooth.BluetoothGattServerCallback
import android.bluetooth.BluetoothGattService
import android.bluetooth.BluetoothManager
import android.content.Context
import dev.phonebridge.protocol.ble.BleRendezvous
import java.util.UUID

/**
 * BLE GATT rendezvous server: the PC connects over GATT and reads one characteristic with the
 * phone's current connection info (JSON built by [BleRendezvous], docs/protocol.md §7.1.1).
 * The P2P passphrase is deliberately NOT exposed over BLE.
 */
class BleGattServer(
    context: Context,
    private val httpPort: Int,
    private val deviceName: String,
    private val log: (String) -> Unit,
) {
    private val appContext = context.applicationContext
    private var server: BluetoothGattServer? = null
    private var characteristic: BluetoothGattCharacteristic? = null

    @Volatile
    private var value: ByteArray = buildInfo(ready = false, goIp = null, ssid = null, p2pDeviceName = null)

    /** @return null on success, or a human-readable reason why GATT is off. */
    fun start(): String? {
        val manager = appContext.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
            ?: return "设备没有蓝牙"
        if (server != null) return null
        return try {
            val cb = object : BluetoothGattServerCallback() {
                override fun onCharacteristicReadRequest(
                    device: BluetoothDevice?,
                    requestId: Int,
                    offset: Int,
                    characteristic: BluetoothGattCharacteristic?,
                ) {
                    val srv = server ?: return
                    val payload = value
                    val slice = if (offset >= payload.size) {
                        ByteArray(0)
                    } else {
                        payload.copyOfRange(offset, payload.size)
                    }
                    runCatching { srv.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, 0, slice) }
                    if (offset == 0) log("电脑通过 BLE GATT 读取了连接信息")
                }
            }
            val srv = manager.openGattServer(appContext, cb) ?: return "无法打开 GATT 服务"
            val service = BluetoothGattService(SERVICE_UUID, BluetoothGattService.SERVICE_TYPE_PRIMARY)
            val ch = BluetoothGattCharacteristic(
                INFO_CHAR_UUID,
                BluetoothGattCharacteristic.PROPERTY_READ,
                BluetoothGattCharacteristic.PERMISSION_READ,
            )
            ch.setValue(value)
            service.addCharacteristic(ch)
            if (!srv.addService(service)) {
                runCatching { srv.close() }
                return "添加 GATT 服务失败"
            }
            server = srv
            characteristic = ch
            null
        } catch (e: SecurityException) {
            "缺少「附近设备」权限"
        } catch (e: Exception) {
            e.message ?: e.javaClass.simpleName
        }
    }

    fun updateP2pInfo(goIp: String, ssid: String?, p2pDeviceName: String?) {
        value = buildInfo(true, goIp, ssid, p2pDeviceName)
        runCatching { characteristic?.setValue(value) }
    }

    fun clearP2pInfo() {
        value = buildInfo(false, null, null, null)
        runCatching { characteristic?.setValue(value) }
    }

    fun stop() {
        val srv = server
        server = null
        characteristic = null
        if (srv != null) {
            runCatching { srv.clearServices() }
            runCatching { srv.close() }
        }
    }

    private fun buildInfo(ready: Boolean, goIp: String?, ssid: String?, p2pDeviceName: String?): ByteArray =
        BleRendezvous.gattInfoJson(ready, goIp, ssid, p2pDeviceName, httpPort, deviceName).toByteArray(Charsets.UTF_8)

    companion object {
        val SERVICE_UUID: UUID = BleRendezvous.SERVICE_UUID
        val INFO_CHAR_UUID: UUID = BleRendezvous.INFO_CHAR_UUID
    }
}
