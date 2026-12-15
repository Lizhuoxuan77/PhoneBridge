package dev.phonebridge.feature.link.home

import dev.phonebridge.runtime.LinkStatus
import dev.phonebridge.runtime.P2pStatus
import dev.phonebridge.storage.SharedRootSpec

/** Visual phase of the link service; the screen picks colors from it. */
enum class ServicePhase { Running, Failed, Stopped }

/**
 * Pure presentation model of the home screen: every string the UI shows is derived here from
 * [LinkStatus] + shared roots + settings, so it can be unit-tested without an Android device.
 */
data class HomeModel(
    val phase: ServicePhase,
    val stateText: String,
    val chipText: String,
    val detail: String,
    val showWakeChip: Boolean,
    val mainText: String,
    val mainEnabled: Boolean,
    val endpointsText: String,
    val endpointsActive: Boolean,
    val p2pText: String,
)

fun buildHomeModel(
    status: LinkStatus,
    roots: List<SharedRootSpec>,
    p2pEnabled: Boolean,
    endpoints: List<Pair<String, String>>,
): HomeModel {
    val running = status.running
    val error = status.error
    val phase = when {
        running -> ServicePhase.Running
        error != null -> ServicePhase.Failed
        else -> ServicePhase.Stopped
    }
    val stateText = when (phase) {
        ServicePhase.Running -> "运行中"
        ServicePhase.Failed -> "启动失败"
        ServicePhase.Stopped -> "未运行"
    }
    val chipText = when (phase) {
        ServicePhase.Running -> "● 运行中"
        ServicePhase.Failed -> "● 启动失败"
        ServicePhase.Stopped -> "● 未运行"
    }
    val detail = when {
        running -> buildString {
            append("端口 ").append(status.port).append(" · ").append(roots.size).append(" 个共享目录")
            if (status.wakeLockHeld) append(" · CPU 保持唤醒，锁屏不掉线")
            val p2p = status.p2p
            if (p2p is P2pStatus.On) append(" · P2P ").append(p2p.ip)
        }
        error != null -> "启动失败：$error"
        roots.isEmpty() -> "先添加共享目录，再启动服务"
        else -> "已配置 ${roots.size} 个共享目录，点击下方按钮启动服务"
    }
    val endpointsText = when {
        !running -> "启动后在此显示"
        endpoints.isEmpty() -> "未发现可用的 IPv4 地址，请连接 Wi-Fi / 开启热点或开启 Wi-Fi P2P"
        else -> endpoints.joinToString("\n") { (iface, ip) ->
            val tag = if (iface.lowercase().startsWith("p2p")) "   ← P2P 直连" else ""
            "http://$ip:${status.port}$tag"
        }
    }
    val p2p = status.p2p
    val p2pText = when {
        !running && !p2pEnabled -> "Wi-Fi P2P：已关闭（仅同一 Wi-Fi / 热点可用）"
        !running -> "Wi-Fi P2P：启动服务时创建直连组"
        p2p is P2pStatus.On -> "Wi-Fi P2P：已开启 · ${p2p.network ?: "组网络"} · ${p2p.ip}"
        p2p is P2pStatus.Failed -> "Wi-Fi P2P：未开启（${p2p.reason}）"
        else -> "Wi-Fi P2P：正在创建直连组…"
    }
    return HomeModel(
        phase = phase,
        stateText = stateText,
        chipText = chipText,
        detail = detail,
        showWakeChip = running && status.wakeLockHeld,
        mainText = if (running) "断开连接" else "启动服务",
        mainEnabled = if (running) true else roots.isNotEmpty(),
        endpointsText = endpointsText,
        endpointsActive = running,
        p2pText = p2pText,
    )
}
