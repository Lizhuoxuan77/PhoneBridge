package dev.phonebridge.feature.link.home

import dev.phonebridge.runtime.ComponentState
import dev.phonebridge.runtime.LinkStatus
import dev.phonebridge.runtime.P2pStatus
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DeveloperModelTest {
    @Test
    fun running_mapsComponentsAndTypedEndpoints() {
        val status = LinkStatus(
            running = true,
            port = 8787,
            wakeLockHeld = true,
            lan = ComponentState.On,
            discovery = ComponentState.Degraded,
            ble = ComponentState.Off,
            p2p = P2pStatus.On("192.168.49.1", "DIRECT-Pb", "phone"),
        )
        val model = buildDeveloperModel(status, 2, listOf(
            "wlan0" to "192.168.1.8",
            "p2p-wlan0-0" to "192.168.49.1",
        ))

        assertEquals("运行中", model.serviceText)
        assertEquals("端口 8787 · 2 个共享目录", model.serviceDetail)
        assertEquals("后台保活已生效", model.keepAliveText)
        assertEquals(4, model.components.size)
        assertEquals("正常", model.components[0].state)
        assertEquals(DeveloperTone.Problem, model.components[1].tone)
        assertEquals("发现与配对", model.components[2].role)
        assertEquals("已就绪 · 192.168.49.1", model.components[3].state)
        assertEquals(
            "局域网 · wlan0\nhttp://192.168.1.8:8787\n" +
                "Wi-Fi 直连 · p2p-wlan0-0\nhttp://192.168.49.1:8787",
            model.endpointsText,
        )
    }

    @Test
    fun stoppedAndDiagnostics_neverExposeCredentials() {
        val stopped = buildDeveloperModel(LinkStatus(error = "端口被占用"), 0, emptyList())
        assertEquals("启动失败", stopped.serviceText)
        assertEquals("错误：端口被占用", stopped.serviceDetail)
        assertEquals("启动后在此显示", stopped.endpointsText)

        val token = "secret-token"
        val text = buildDiagnostics(
            model = stopped,
            deviceName = "Pixel",
            deviceId = "android-test",
            protoVersion = "0.3",
            logText = "Authorization: Bearer abcdef\nmanual=$token",
            auditText = "",
            token = token,
        )
        assertTrue(text.contains("PhoneBridge 诊断信息"))
        assertTrue(text.contains("Bearer [已隐藏]"))
        assertTrue(text.contains("manual=[已隐藏]"))
        assertTrue(text.contains("（暂无事件）"))
        assertFalse(text.contains(token))
        assertFalse(text.contains("Bearer abcdef"))
    }
}
