package dev.phonebridge.feature.link.home

import dev.phonebridge.runtime.ComponentState
import dev.phonebridge.runtime.LinkStatus
import dev.phonebridge.runtime.P2pStatus

enum class DeveloperTone { Normal, Busy, Problem, Off }

data class DeveloperComponent(
    val name: String,
    val role: String,
    val state: String,
    val tone: DeveloperTone,
)

data class DeveloperModel(
    val serviceText: String,
    val serviceDetail: String,
    val keepAliveText: String,
    val components: List<DeveloperComponent>,
    val endpointsText: String,
)

private fun component(name: String, role: String, state: ComponentState): DeveloperComponent {
    val (label, tone) = when (state) {
        ComponentState.On -> "正常" to DeveloperTone.Normal
        ComponentState.Starting -> "启动中" to DeveloperTone.Busy
        ComponentState.Degraded -> "降级" to DeveloperTone.Problem
        ComponentState.Off -> "未运行" to DeveloperTone.Off
    }
    return DeveloperComponent(name, role, label, tone)
}

fun buildDeveloperModel(
    status: LinkStatus,
    rootCount: Int,
    endpoints: List<Pair<String, String>>,
): DeveloperModel {
    val serviceText = when {
        status.running -> "运行中"
        status.error != null -> "启动失败"
        else -> "未运行"
    }
    val serviceDetail = status.error?.let { "错误：$it" }
        ?: "端口 ${status.port} · $rootCount 个共享目录"
    val p2p = when (val value = status.p2p) {
        is P2pStatus.On -> DeveloperComponent(
            "Wi-Fi P2P",
            "跨网络文件直连",
            listOfNotNull("已就绪", value.ip.takeIf { it.isNotEmpty() }).joinToString(" · "),
            DeveloperTone.Normal,
        )
        is P2pStatus.Failed -> DeveloperComponent(
            "Wi-Fi P2P", "跨网络文件直连", "失败 · ${value.reason}", DeveloperTone.Problem,
        )
        P2pStatus.Starting -> DeveloperComponent("Wi-Fi P2P", "跨网络文件直连", "启动中", DeveloperTone.Busy)
        P2pStatus.Off -> DeveloperComponent("Wi-Fi P2P", "跨网络文件直连", "未运行", DeveloperTone.Off)
    }
    val endpointsText = when {
        !status.running -> "启动后在此显示"
        endpoints.isEmpty() -> "未发现可用地址，请检查 Wi-Fi、热点或直连状态"
        else -> endpoints.joinToString("\n") { (iface, ip) ->
            val kind = if (iface.lowercase().startsWith("p2p")) "Wi-Fi 直连" else "局域网"
            "$kind · $iface\nhttp://$ip:${status.port}"
        }
    }
    return DeveloperModel(
        serviceText = serviceText,
        serviceDetail = serviceDetail,
        keepAliveText = if (status.wakeLockHeld) "后台保活已生效" else "后台保活未生效",
        components = listOf(
            component("局域网传输", "文件访问", status.lan),
            component("局域网发现", "自动发现与配对", status.discovery),
            component("蓝牙 BLE", "发现与配对", status.ble),
            p2p,
        ),
        endpointsText = endpointsText,
    )
}

/** Diagnostics intentionally exclude manual credentials and redact credentials accidentally logged. */
fun buildDiagnostics(
    model: DeveloperModel,
    deviceName: String,
    deviceId: String,
    protoVersion: String,
    logText: String,
    auditText: String,
    token: String,
): String {
    fun redact(value: String): String {
        val withoutToken = if (token.isBlank()) value else value.replace(token, "[已隐藏]")
        return withoutToken.replace(Regex("(?i)Bearer\\s+\\S+"), "Bearer [已隐藏]")
    }
    val components = model.components.joinToString("\n") { "${it.name}：${it.state}（${it.role}）" }
    return listOf(
        "PhoneBridge 诊断信息",
        "设备：$deviceName",
        "设备 ID：$deviceId",
        "协议版本：$protoVersion",
        "服务：${model.serviceText}",
        "状态：${model.serviceDetail}",
        model.keepAliveText,
        "",
        "链路状态",
        components,
        "",
        "可用连接地址",
        model.endpointsText,
        "",
        "最近审计事件",
        redact(auditText).ifBlank { "（暂无事件）" },
        "",
        "运行日志",
        redact(logText).ifBlank { "（暂无日志）" },
    ).joinToString("\n")
}
