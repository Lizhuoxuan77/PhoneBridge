package dev.phonebridge.transport.nearby

import android.content.Context
import android.content.pm.PackageManager
import android.net.wifi.p2p.WifiP2pManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import dev.phonebridge.runtime.LinkEvent
import dev.phonebridge.runtime.Net
import dev.phonebridge.runtime.P2pNode
import dev.phonebridge.runtime.PermissionGate

/**
 * Makes this phone the Group Owner of a Wi-Fi Direct (P2P) group, so a PC can join the group
 * directly with Windows Wi-Fi Direct — no shared Wi-Fi network or hotspot needed. The P2P
 * interface gets the standard group-owner address 192.168.49.1 and the HTTP server (bound to
 * 0.0.0.0) is reachable there.
 */
class P2pGroupOwner(context: Context, private val log: (String) -> Unit) : P2pNode {

    private val appContext = context.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private val manager = appContext.getSystemService(Context.WIFI_P2P_SERVICE) as? WifiP2pManager

    @Volatile
    private var channel: WifiP2pManager.Channel? = null

    @Volatile
    private var stopped = false

    override fun start(emit: (LinkEvent) -> Unit) {
        stopped = false
        val onReady: (String, String?, String?) -> Unit = { ip, network, owner -> emit(LinkEvent.P2pReady(ip, network, owner)) }
        val onError: (String) -> Unit = { msg -> emit(LinkEvent.P2pFailed(msg)) }

        val mgr = manager
        if (mgr == null || !appContext.packageManager.hasSystemFeature(PackageManager.FEATURE_WIFI_DIRECT)) {
            onError("设备不支持 Wi-Fi Direct")
            return
        }
        val missing = missingPermission()
        if (missing != null) {
            onError(missing)
            return
        }
        val ch = try {
            mgr.initialize(appContext, Looper.getMainLooper(), WifiP2pManager.ChannelListener {
                log("Wi-Fi P2P 通道已断开")
            })
        } catch (e: Exception) {
            null
        }
        if (ch == null) {
            onError("无法初始化 Wi-Fi P2P（权限不足或系统限制）")
            return
        }
        channel = ch

        // Best effort: give the P2P device a recognisable name for the PC helper.
        runCatching {
            val m = WifiP2pManager::class.java.getMethod(
                "setDeviceName",
                WifiP2pManager.Channel::class.java,
                String::class.java,
                WifiP2pManager.ActionListener::class.java,
            )
            m.invoke(mgr, ch, P2P_DEVICE_NAME, null)
        }

        val listener = object : WifiP2pManager.ActionListener {
            override fun onSuccess() {
                if (stopped) return
                log("Wi-Fi P2P 组已创建，正在读取组信息…")
                requestGroup(mgr, ch, onReady, onError, 0)
            }

            override fun onFailure(reason: Int) {
                if (stopped) return
                // A group may already exist (e.g. left over from an earlier run): reuse it when present.
                try {
                    mgr.requestGroupInfo(ch) { group ->
                        if (!stopped) {
                            if (group != null) {
                                log("Wi-Fi P2P 复用已有组：${group.networkName ?: "?"}")
                                awaitAddress(group.networkName, ownerNameOf(group), onReady)
                            } else {
                                onError(reasonText(reason))
                            }
                        }
                    }
                } catch (e: SecurityException) {
                    onError("缺少 Wi-Fi P2P 权限：${e.message}")
                }
            }
        }
        try {
            mgr.createGroup(ch, listener)
        } catch (e: SecurityException) {
            onError("缺少 Wi-Fi P2P 权限：${e.message}")
        } catch (e: Exception) {
            onError(e.message ?: e.javaClass.simpleName)
        }
    }

    private fun requestGroup(
        mgr: WifiP2pManager,
        ch: WifiP2pManager.Channel,
        onReady: (ip: String, networkName: String?, ownerName: String?) -> Unit,
        onError: (String) -> Unit,
        attempt: Int,
    ) {
        try {
            mgr.requestGroupInfo(ch) { group ->
                if (stopped) return@requestGroupInfo
                when {
                    group != null -> awaitAddress(group.networkName, ownerNameOf(group), onReady)
                    // Group info can be null for a short moment right after createGroup(); retry.
                    attempt < MAX_GROUP_INFO_ATTEMPTS -> mainHandler.postDelayed(
                        { if (!stopped) requestGroup(mgr, ch, onReady, onError, attempt + 1) },
                        GROUP_INFO_RETRY_MS,
                    )
                    else -> onError("已创建 Wi-Fi P2P 组但读不到组信息")
                }
            }
        } catch (e: SecurityException) {
            onError("缺少 Wi-Fi P2P 权限：${e.message}")
        }
    }

    private fun ownerNameOf(group: android.net.wifi.p2p.WifiP2pGroup): String? =
        runCatching { group.owner?.deviceName }.getOrNull()

    /** The P2P interface takes a moment to get its address (normally 192.168.49.1). */
    private fun awaitAddress(
        networkName: String?,
        ownerName: String?,
        onReady: (ip: String, networkName: String?, ownerName: String?) -> Unit,
    ) {
        Thread {
            var ip: String? = null
            var i = 0
            while (i < 30 && !stopped && ip == null) {
                ip = Net.p2pIPv4()
                if (ip == null) {
                    try {
                        Thread.sleep(200)
                    } catch (_: InterruptedException) {
                        break
                    }
                }
                i++
            }
            val resolved = ip ?: DEFAULT_GO_IP
            if (ip == null && !stopped) {
                log("未找到 p2p 网卡地址，回退到默认组所有者地址 $DEFAULT_GO_IP")
            }
            mainHandler.post {
                if (!stopped) onReady(resolved, networkName, ownerName)
            }
        }.apply {
            isDaemon = true
            name = "phonebridge-p2p"
            start()
        }
    }

    override fun stop() {
        stopped = true
        val mgr = manager
        val ch = channel
        channel = null
        if (mgr != null && ch != null) {
            runCatching { mgr.removeGroup(ch, null) }
        }
    }

    private fun missingPermission(): String? {
        val missing = PermissionGate.missing(appContext, PermissionGate.Capability.P2P)
        if (missing.isEmpty()) return null
        return if (Build.VERSION.SDK_INT >= 33) "缺少「附近设备」权限" else "缺少定位权限"
    }

    private fun reasonText(reason: Int): String = when (reason) {
        WifiP2pManager.P2P_UNSUPPORTED -> "设备或系统不支持 Wi-Fi Direct"
        WifiP2pManager.BUSY -> "Wi-Fi P2P 忙（可能被其他应用占用，或需要开启定位/关闭飞行模式）"
        WifiP2pManager.ERROR -> "系统创建 P2P 组失败（常见原因：定位服务未开启、权限被拒或系统限制）"
        else -> "系统拒绝创建 P2P 组（原因码 $reason）"
    }

    companion object {
        const val P2P_DEVICE_NAME = "PhoneBridge"
        private const val DEFAULT_GO_IP = "192.168.49.1"
        private const val MAX_GROUP_INFO_ATTEMPTS = 5
        private const val GROUP_INFO_RETRY_MS = 300L
    }
}
