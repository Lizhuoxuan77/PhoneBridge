package dev.phonebridge.transport.nearby

import android.bluetooth.BluetoothManager
import android.bluetooth.le.AdvertiseCallback
import android.bluetooth.le.AdvertiseData
import android.bluetooth.le.AdvertiseSettings
import android.bluetooth.le.BluetoothLeAdvertiser
import android.content.Context
import android.os.Handler
import android.os.Looper
import dev.phonebridge.protocol.ble.BleRendezvous

/**
 * Connectable BLE advertising so a PC can find this phone without sharing a Wi-Fi network.
 * The manufacturer payload is encoded by [BleRendezvous]; advertising is connectable so the
 * PC can read the GATT rendezvous characteristic ([BleGattServer]).
 */
class BleAdvertiser(
    context: Context,
    private val httpPort: Int,
    private val deviceId: String,
    private val ipv4: String?,
    private val log: (String) -> Unit,
) {
    private val appContext = context.applicationContext
    private var advertiser: BluetoothLeAdvertiser? = null
    private var callback: AdvertiseCallback? = null
    private var started = false

    @Volatile
    private var p2pReady = false
    private val handler = Handler(Looper.getMainLooper())

    /** @return null on success, or a human-readable reason why BLE advertising is off. */
    fun start(): String? {
        val manager = appContext.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
        val adapter = manager?.adapter ?: return "设备没有蓝牙"
        try {
            if (!adapter.isEnabled) return "蓝牙未开启"
        } catch (e: SecurityException) {
            return "缺少「附近设备」权限"
        }
        if (!adapter.isMultipleAdvertisementSupported) return "此手机不支持 BLE 广播"

        val ble = try {
            adapter.bluetoothLeAdvertiser
        } catch (e: SecurityException) {
            return "缺少「附近设备」权限"
        } ?: return "无法获取 BLE 广播器"

        advertiser = ble
        started = true
        return startAdvertising()
    }

    private fun startAdvertising(): String? {
        val ble = advertiser ?: return "BLE 广播器不可用"
        if (!started) return null
        val settings = AdvertiseSettings.Builder()
            .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_BALANCED)
            .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_MEDIUM)
            .setConnectable(true)
            .setTimeout(0)
            .build()
        val payload = BleRendezvous.encodeAdvert(deviceId, httpPort, ipv4, p2pReady)
        val data = AdvertiseData.Builder()
            .setIncludeDeviceName(false)
            .setIncludeTxPowerLevel(false)
            .addManufacturerData(BleRendezvous.MANUFACTURER_ID, payload)
            .build()
        val cb = object : AdvertiseCallback() {
            override fun onStartSuccess(settingsInEffect: AdvertiseSettings?) {
                log("BLE 广播已生效（可连接，port=$httpPort，P2P就绪=$p2pReady）")
            }

            override fun onStartFailure(errorCode: Int) {
                log("BLE 广播启动失败（错误码 $errorCode）")
            }
        }
        return try {
            ble.startAdvertising(settings, data, cb)
            callback = cb
            null
        } catch (e: SecurityException) {
            "缺少「附近设备」权限"
        } catch (e: Exception) {
            e.message ?: e.javaClass.simpleName
        }
    }

    /** Flip the "P2P ready" flag bit (restarts advertising ~300 ms later). */
    fun setP2pReady(ready: Boolean) {
        if (p2pReady == ready) return
        p2pReady = ready
        if (!started) return
        val ble = advertiser ?: return
        val old = callback
        callback = null
        if (old != null) runCatching { ble.stopAdvertising(old) }
        handler.postDelayed({ if (started) startAdvertising() }, 300)
    }

    fun stop() {
        started = false
        handler.removeCallbacksAndMessages(null)
        val a = advertiser
        val c = callback
        advertiser = null
        callback = null
        if (a != null && c != null) runCatching { a.stopAdvertising(c) }
    }
}
