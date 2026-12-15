package dev.phonebridge.service

import android.content.Context
import android.net.wifi.WifiManager
import android.os.Build
import android.os.PowerManager

/**
 * Holds a PARTIAL_WAKE_LOCK for the whole link session so the CPU does not sleep while the
 * PC is connected (screen may be off), plus a WifiLock so the Wi-Fi radio stays awake and
 * keeps answering UDP discovery / HTTP requests instead of dropping into power-save.
 * Idempotent; the orchestrator releases it in stop()/onDestroy.
 */
class WakeLockHolder(private val context: Context, private val log: (String) -> Unit) {
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    val isHeld: Boolean get() = wakeLock?.isHeld == true

    fun acquire(): Boolean {
        acquireWifiLock()
        if (wakeLock?.isHeld == true) return true
        val pm = context.getSystemService(PowerManager::class.java)
        if (pm == null) {
            log("WakeLock 不可用：系统未提供 PowerManager")
            return false
        }
        return try {
            val wl = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, TAG)
            wl.setReferenceCounted(false)
            wl.acquire()
            wakeLock = wl
            log("已获取 WakeLock：连接期间阻止 CPU 休眠")
            true
        } catch (e: Exception) {
            log("WakeLock 获取失败：${e.message}")
            false
        }
    }

    private fun acquireWifiLock() {
        if (wifiLock?.isHeld == true) return
        try {
            val wm = context.applicationContext.getSystemService(WifiManager::class.java) ?: return
            val mode = if (Build.VERSION.SDK_INT >= 29) {
                WifiManager.WIFI_MODE_FULL_LOW_LATENCY
            } else {
                @Suppress("DEPRECATION")
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
            }
            val wl = wm.createWifiLock(mode, WIFI_TAG)
            wl.setReferenceCounted(false)
            wl.acquire()
            wifiLock = wl
            log("已获取 WifiLock：Wi-Fi 保持唤醒")
        } catch (e: Exception) {
            log("WifiLock 获取失败：${e.message}")
        }
    }

    fun release() {
        val wl = wakeLock
        wakeLock = null
        if (wl != null) {
            runCatching { if (wl.isHeld) wl.release() }
                .onFailure { log("WakeLock 释放异常：${it.message}") }
            log("已释放 WakeLock")
        }
        val wf = wifiLock
        wifiLock = null
        if (wf != null) {
            runCatching { if (wf.isHeld) wf.release() }
                .onFailure { log("WifiLock 释放异常：${it.message}") }
            log("已释放 WifiLock")
        }
    }

    companion object {
        private const val TAG = "PhoneBridge:link"
        private const val WIFI_TAG = "PhoneBridge:wifi"
    }
}
