package dev.phonebridge.service

import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import dev.phonebridge.protocol.LinkClient
import dev.phonebridge.protocol.Protocol
import dev.phonebridge.runtime.ComponentState
import dev.phonebridge.runtime.LinkEvent
import dev.phonebridge.runtime.LinkStatus
import dev.phonebridge.runtime.Net
import dev.phonebridge.runtime.P2pInfo
import dev.phonebridge.runtime.P2pStatus
import dev.phonebridge.protocol.fs.ServedRoot
import dev.phonebridge.storage.LocalFs
import dev.phonebridge.storage.ServedRoots
import dev.phonebridge.transport.lan.HttpOptions
import dev.phonebridge.transport.lan.PhoneHttpServer
import dev.phonebridge.transport.nearby.BleRendezvousNode
import dev.phonebridge.transport.nearby.P2pGroupOwner
import java.io.File

/**
 * State machine that owns every transport's lifecycle and is the single writer of
 * [dev.phonebridge.runtime.StatusStore]. Runs on the main thread.
 *
 * Failure policy: HTTP server failure is fatal (teardown + release WakeLock + publish error);
 * UDP discovery, BLE/GATT and Wi-Fi P2P failures only degrade their own component.
 * BLE <-> P2P wiring happens here, transports never reference each other.
 *
 * M2/M3: always adds the app-private `/inbox` root (files shared into PhoneBridge), wires the
 * search index / write-approval server / audit log into the HTTP server, and enforces the
 * optional temporary-share expiry ("临时共享 1 小时").
 */
class LinkOrchestrator(
    private val context: Context,
    private val host: LinkHost,
    private val wakeLock: WakeLockHolder,
) {
    private val log: (String) -> Unit = { host.linkLog.log(it) }
    private val lan: PhoneHttpServer = PhoneHttpServer(log)
    private var ble: BleRendezvousNode? = null
    private var p2p: P2pGroupOwner? = null

    private val main = Handler(Looper.getMainLooper())
    private var expiryRunnable: Runnable? = null

    private var sessionActive = false
    private var running = false
    private var boundPort = Protocol.DEFAULT_PORT
    private var rootLabels: List<String> = emptyList()
    private var lanState = ComponentState.Off
    private var discoveryState = ComponentState.Off
    private var bleState = ComponentState.Off
    private var p2pState: P2pStatus = P2pStatus.Off
    private var errorText: String? = null

    fun start() {
        sessionActive = true
        teardownComponents()
        running = false
        errorText = null
        lanState = ComponentState.Off
        discoveryState = ComponentState.Off
        bleState = ComponentState.Off
        p2pState = P2pStatus.Off
        rootLabels = emptyList()

        wakeLock.acquire()

        val settings = host.appSettings
        val specs = host.shareStore.loadRoots(context.contentResolver)
        val opened = ServedRoots.open(context.contentResolver, specs)
        for (s in opened.skipped) log("跳过不可用的共享目录「${s.spec.name}」：${s.reason}")
        if (specs.isNotEmpty() && opened.roots.isEmpty()) {
            failStart("共享目录的访问授权已失效，请重新选择")
            return
        }
        // Always expose the app-private inbox root (files shared to PhoneBridge from other apps).
        val inboxDir = File(context.filesDir, "inbox").also { it.mkdirs() }
        val roots: List<ServedRoot> = opened.roots + ServedRoot("inbox", "收件箱", LocalFs(inboxDir), false)
        val unavailableRoots = opened.skipped.map { it.spec.alias to it.spec.name }
        val device = DeviceIdentityProvider.read(context.contentResolver)
        val emit: (LinkEvent) -> Unit = { event -> handleEvent(event) }

        val expiryAt = settings.tempShareUntilMs.takeIf { it > System.currentTimeMillis() }
        AndroidCastProvider.initialize(context)
        val options = HttpOptions(
            indexEnabled = settings.indexEnabled,
            securityRules = { host.fileSecurity.load() },
            approval = host.writeApprovals.server,
            audit = host.audit,
            clientResolver = { presented ->
                host.pairing.identifyToken(presented)?.let { LinkClient(it.clientId, it.name) }
            },
            sessionExpiresAtMs = expiryAt,
            screenAvailable = { ScreenAccessibilityService.isAvailable() },
            screenProvider = AndroidScreenProvider,
            controlAvailable = { settings.controlEnabled && ScreenAccessibilityService.isAvailable() },
            controlProvider = AndroidControlProvider,
            castAvailable = { settings.castEnabled },
            castProvider = AndroidCastProvider,
        )

        // 1) Same-LAN HTTP server (+ UDP discovery). Binding failure is fatal.
        val pairing = host.pairing
        val port = try {
            lan.start(
                settings.port,
                roots,
                settings.token,
                device,
                emit,
                pairing.server,
                { presented -> pairing.isValidDeviceToken(presented) },
                unavailableRoots,
                options,
            )
        } catch (e: Exception) {
            failStart(e.message ?: e.javaClass.simpleName)
            return
        }
        boundPort = port
        running = true
        lanState = ComponentState.On
        rootLabels = roots.map { "/${it.alias} → ${it.name}" }
        val summary = roots.joinToString("，") { "/${it.alias} → ${it.name}" }
        log("服务已启动：端口 $port，共享目录 ${roots.size} 个：$summary")
        if (expiryAt != null) {
            log("临时共享模式：将在 ${java.text.SimpleDateFormat("HH:mm", java.util.Locale.getDefault()).format(java.util.Date(expiryAt))} 自动停止")
        }
        if (host.fileSecurity.load().isNotEmpty()) log("文件安全规则已生效：按路径首条匹配，可写目录默认免确认")

        // 2) BLE rendezvous (advert + GATT). Non-fatal.
        val bleNode = BleRendezvousNode(context, log)
        ble = bleNode
        val bleError = bleNode.start(port, device, Net.preferredLanIPv4(), emit)
        if (bleError != null) {
            ble = null // BleRendezvousNode already stopped itself
            bleState = ComponentState.Degraded
        } else {
            bleState = ComponentState.On
        }

        // 3) Wi-Fi Direct group owner. Always prepare the automatic cross-network fallback;
        // the PC still prefers UDP/LAN and only joins P2P when LAN discovery does not work.
        val owner = P2pGroupOwner(context, log)
        p2p = owner
        p2pState = P2pStatus.Starting
        owner.start(emit)
        scheduleTempExpiry()
        publish()
    }

    /** Idempotent: stops every component, releases the WakeLock and publishes a stopped status. */
    fun stop() {
        cancelTempExpiry()
        if (!sessionActive) {
            wakeLock.release()
            return
        }
        sessionActive = false
        teardownComponents()
        host.pairing.onServiceStopped()
        host.writeApprovals.onServiceStopped()
        host.appSettings.tempShareUntilMs = 0L
        running = false
        rootLabels = emptyList()
        errorText = null
        wakeLock.release()
        log("已断开连接，服务停止")
        publish()
    }

    private fun failStart(reason: String) {
        cancelTempExpiry()
        sessionActive = false
        teardownComponents()
        host.writeApprovals.onServiceStopped()
        running = false
        rootLabels = emptyList()
        errorText = reason
        log("启动失败：$reason")
        wakeLock.release()
        publish()
    }

    // ---------------------------------------------------------------------
    // Temporary share (auto-stop at expiry)
    // ---------------------------------------------------------------------

    private fun scheduleTempExpiry() {
        cancelTempExpiry()
        if (!sessionActive) return
        val until = host.appSettings.tempShareUntilMs
        if (until <= 0L) return
        val delay = until - System.currentTimeMillis()
        if (delay <= 0L) {
            expireTempShare()
            return
        }
        val r = Runnable { expireTempShare() }
        expiryRunnable = r
        main.postDelayed(r, delay)
    }

    private fun cancelTempExpiry() {
        expiryRunnable?.let { main.removeCallbacks(it) }
        expiryRunnable = null
    }

    private fun expireTempShare() {
        if (!sessionActive) return
        host.appSettings.tempShareUntilMs = 0L
        log("临时共享已到期，自动停止服务")
        stop()
        runCatching { context.stopService(Intent(context, LinkService::class.java)) }
    }

    private fun teardownComponents() {
        AndroidCastProvider.closeActive()
        val owner = p2p
        p2p = null
        p2pState = P2pStatus.Off
        owner?.stop()

        val bleNode = ble
        ble = null
        bleNode?.setP2pReady(false)
        bleNode?.stop()
        bleState = ComponentState.Off

        lan.stop()
        lanState = ComponentState.Off
        discoveryState = ComponentState.Off
    }

    private fun handleEvent(event: LinkEvent) {
        if (!sessionActive) return
        when (event) {
            is LinkEvent.UdpState -> {
                if (event.ok) {
                    discoveryState = ComponentState.On
                    log("UDP 自动发现已开启：端口 ${Protocol.DISCOVERY_PORT}")
                } else {
                    discoveryState = ComponentState.Degraded
                    log("UDP 发现未能启动（不影响手动填地址）：${event.reason}")
                }
            }
            is LinkEvent.BleState -> {
                if (event.ok) {
                    bleState = ComponentState.On
                    log("BLE 广播已开启（可连接；支持 BLE 的电脑会先读连接信息再走 P2P）")
                } else {
                    bleState = ComponentState.Degraded
                    log("BLE 广播未开启：${event.reason}（不影响 UDP 发现；需开启蓝牙并授予「附近设备」权限）")
                }
            }
            is LinkEvent.GattState -> {
                if (event.ok) {
                    log("BLE GATT 会合服务已开启")
                } else {
                    log("BLE GATT 未开启：${event.reason}（BLE 只能提供地址线索）")
                }
            }
            is LinkEvent.P2pReady -> {
                if (!running) return
                p2pState = P2pStatus.On(event.ip, event.network, event.ownerName)
                log("Wi-Fi P2P 已开启：网络 ${event.network ?: "?"}，本机 IP ${event.ip}，P2P 设备名 ${event.ownerName ?: "?"}")
                val node = ble
                if (node != null) {
                    node.updateP2pInfo(P2pInfo(event.ip, event.network, event.ownerName))
                    node.setP2pReady(true)
                    log("BLE GATT 已写入 P2P 连接信息，广播标记 P2P 就绪；电脑可 BLE 会合后加入组")
                }
                publish()
            }
            is LinkEvent.P2pFailed -> {
                if (!running) return
                p2pState = P2pStatus.Failed(event.reason)
                log("Wi-Fi P2P 未开启：${event.reason}（不影响同一 Wi-Fi / 热点使用）")
                publish()
            }
        }
    }

    private fun publish() {
        host.statusStore.publish(
            LinkStatus(
                running = running,
                port = boundPort,
                roots = rootLabels,
                error = errorText,
                wakeLockHeld = wakeLock.isHeld,
                lan = lanState,
                discovery = discoveryState,
                ble = bleState,
                p2p = p2pState,
            ),
        )
    }
}
