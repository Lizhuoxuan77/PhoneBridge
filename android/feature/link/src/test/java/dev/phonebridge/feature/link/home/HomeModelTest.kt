package dev.phonebridge.feature.link.home

import dev.phonebridge.runtime.ComponentState
import dev.phonebridge.runtime.LinkStatus
import dev.phonebridge.runtime.P2pStatus
import dev.phonebridge.storage.SharedRootSpec
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class HomeModelTest {

    private val root = SharedRootSpec("content://tree/a", "a", "Download", "download")

    @Test
    fun stoppedWithoutRoots_asksToAddDirectoryFirst() {
        val m = buildHomeModel(LinkStatus(), emptyList(), p2pEnabled = true, endpoints = emptyList())

        assertEquals(ServicePhase.Stopped, m.phase)
        assertEquals("未运行", m.stateText)
        assertEquals("● 未运行", m.chipText)
        assertEquals("先添加共享目录，再启动服务", m.detail)
        assertFalse(m.showWakeChip)
        assertEquals("启动服务", m.mainText)
        assertFalse(m.mainEnabled)
        assertEquals("启动后在此显示", m.endpointsText)
        assertFalse(m.endpointsActive)
        assertEquals("Wi-Fi P2P：启动服务时创建直连组", m.p2pText)
    }

    @Test
    fun stoppedWithRoots_enablesStartAndHonorsP2pSwitch() {
        val m = buildHomeModel(LinkStatus(), listOf(root), p2pEnabled = false, endpoints = emptyList())

        assertEquals("已配置 1 个共享目录，点击下方按钮启动服务", m.detail)
        assertEquals("启动服务", m.mainText)
        assertTrue(m.mainEnabled)
        assertEquals("Wi-Fi P2P：已关闭（仅同一 Wi-Fi / 热点可用）", m.p2pText)
    }

    @Test
    fun failed_showsErrorDetail() {
        val m = buildHomeModel(
            LinkStatus(error = "端口被占用"),
            emptyList(),
            p2pEnabled = true,
            endpoints = emptyList(),
        )

        assertEquals(ServicePhase.Failed, m.phase)
        assertEquals("启动失败", m.stateText)
        assertEquals("● 启动失败", m.chipText)
        assertEquals("启动失败：端口被占用", m.detail)
        assertEquals("启动服务", m.mainText)
    }

    @Test
    fun running_listsEndpointsPortsWakeLockAndP2p() {
        val status = LinkStatus(
            running = true,
            port = 8787,
            wakeLockHeld = true,
            p2p = P2pStatus.On(ip = "192.168.49.1", network = "DIRECT-Pb", ownerName = "phone"),
        )
        val endpoints = listOf("wlan0" to "192.168.1.8", "p2p-wlan0-0" to "192.168.49.1")

        val m = buildHomeModel(status, listOf(root), p2pEnabled = true, endpoints = endpoints)

        assertEquals(ServicePhase.Running, m.phase)
        assertEquals("运行中", m.stateText)
        assertEquals("● 运行中", m.chipText)
        assertEquals("端口 8787 · 1 个共享目录 · CPU 保持唤醒，锁屏不掉线 · P2P 192.168.49.1", m.detail)
        assertTrue(m.showWakeChip)
        assertEquals("断开连接", m.mainText)
        assertTrue(m.mainEnabled)
        assertTrue(m.endpointsActive)
        assertEquals(
            "http://192.168.1.8:8787\nhttp://192.168.49.1:8787   ← P2P 直连",
            m.endpointsText,
        )
        assertEquals("Wi-Fi P2P：已开启 · DIRECT-Pb · 192.168.49.1", m.p2pText)
    }

    @Test
    fun running_withoutEndpointsAsksForNetwork() {
        val m = buildHomeModel(LinkStatus(running = true), listOf(root), p2pEnabled = true, endpoints = emptyList())

        assertEquals("未发现可用的 IPv4 地址，请连接 Wi-Fi / 开启热点或开启 Wi-Fi P2P", m.endpointsText)
        assertTrue(m.showWakeChip.not())
    }

    @Test
    fun running_reportsP2pFailureAndStartupProgress() {
        val failed = LinkStatus(running = true, p2p = P2pStatus.Failed("busy"))
        val starting = LinkStatus(running = true, p2p = P2pStatus.Starting)

        assertEquals(
            "Wi-Fi P2P：未开启（busy）",
            buildHomeModel(failed, listOf(root), true, emptyList()).p2pText,
        )
        assertEquals(
            "Wi-Fi P2P：正在创建直连组…",
            buildHomeModel(starting, listOf(root), true, emptyList()).p2pText,
        )
        // LAN components do not change the P2P line.
        val lanOn = LinkStatus(running = true, lan = ComponentState.On, p2p = P2pStatus.Off)
        assertEquals(
            "Wi-Fi P2P：正在创建直连组…",
            buildHomeModel(lanOn, listOf(root), true, emptyList()).p2pText,
        )
    }
}
