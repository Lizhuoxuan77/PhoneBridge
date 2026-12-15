package dev.phonebridge.service

import android.content.Context
import android.os.PowerManager

/**
 * Holds a PARTIAL_WAKE_LOCK for the whole link session so the CPU does not sleep while the
 * PC is connected (screen may be off). Idempotent; the orchestrator releases it in stop()/onDestroy.
 */
class WakeLockHolder(private val context: Context, private val log: (String) -> Unit) {
    private var wakeLock: PowerManager.WakeLock? = null

    val isHeld: Boolean get() = wakeLock?.isHeld == true

    fun acquire(): Boolean {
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

    fun release() {
        val wl = wakeLock ?: return
        wakeLock = null
        runCatching { if (wl.isHeld) wl.release() }
            .onFailure { log("WakeLock 释放异常：${it.message}") }
        log("已释放 WakeLock")
    }

    companion object {
        private const val TAG = "PhoneBridge:link"
    }
}
