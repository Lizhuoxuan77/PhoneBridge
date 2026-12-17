package dev.phonebridge.feature.link.home

import dev.phonebridge.runtime.LinkStatus
import dev.phonebridge.storage.SharedRootSpec
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class HomeModelTest {

    private val root = SharedRootSpec("content://tree/a", "a", "Download", "download")

    @Test
    fun stoppedWithoutRoots_allowsInboxOnlyService() {
        val m = buildHomeModel(LinkStatus(), emptyList(), endpoints = emptyList())

        assertEquals(ServicePhase.Stopped, m.phase)
        assertEquals("未运行", m.stateText)
        assertEquals("● 未运行", m.chipText)
        assertEquals("未选择共享目录，启动后仅开放收件箱", m.detail)
        assertFalse(m.showWakeChip)
        assertEquals("启动服务", m.mainText)
        assertTrue(m.mainEnabled)
        assertEquals("启动后在此显示", m.endpointsText)
        assertFalse(m.endpointsActive)
    }

    @Test
    fun stoppedWithRoots_enablesStartAndShowsAutomaticP2p() {
        val m = buildHomeModel(LinkStatus(), listOf(root), endpoints = emptyList())

        assertEquals("已配置 1 个共享目录，点击下方按钮启动服务", m.detail)
        assertEquals("启动服务", m.mainText)
        assertTrue(m.mainEnabled)
    }

    @Test
    fun failed_showsErrorDetail() {
        val m = buildHomeModel(
            LinkStatus(error = "端口被占用"),
            emptyList(),
            endpoints = emptyList(),
        )

        assertEquals(ServicePhase.Failed, m.phase)
        assertEquals("启动失败", m.stateText)
        assertEquals("● 启动失败", m.chipText)
        assertEquals("启动失败：端口被占用", m.detail)
        assertEquals("启动服务", m.mainText)
    }

    @Test
    fun running_listsEndpointsPortsAndWakeLock() {
        val status = LinkStatus(
            running = true,
            port = 8787,
            wakeLockHeld = true,
        )
        val endpoints = listOf("wlan0" to "192.168.1.8", "p2p-wlan0-0" to "192.168.49.1")

        val m = buildHomeModel(status, listOf(root), endpoints = endpoints)

        assertEquals(ServicePhase.Running, m.phase)
        assertEquals("运行中", m.stateText)
        assertEquals("● 运行中", m.chipText)
        assertEquals("端口 8787 · 1 个共享目录 · CPU 保持唤醒，锁屏不掉线", m.detail)
        assertTrue(m.showWakeChip)
        assertEquals("断开连接", m.mainText)
        assertTrue(m.mainEnabled)
        assertTrue(m.endpointsActive)
        assertEquals(
            "http://192.168.1.8:8787\nhttp://192.168.49.1:8787   ← P2P 直连",
            m.endpointsText,
        )
    }

    @Test
    fun running_withoutEndpointsAsksForNetwork() {
        val m = buildHomeModel(LinkStatus(running = true), listOf(root), endpoints = emptyList())

        assertEquals("未发现可用的 IPv4 地址，请检查网络连接", m.endpointsText)
        assertTrue(m.showWakeChip.not())
    }

}
