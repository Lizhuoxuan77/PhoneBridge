package dev.phonebridge.feature.link.home

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.LayoutInflater
import android.view.View
import android.widget.LinearLayout
import android.widget.Switch
import android.widget.TextView
import android.widget.Toast
import dev.phonebridge.feature.link.R
import dev.phonebridge.feature.link.kit.applyEdgeToEdge
import dev.phonebridge.feature.link.picker.DirectoryPickerActivity
import dev.phonebridge.runtime.LinkCommand
import dev.phonebridge.runtime.LinkStatus
import dev.phonebridge.runtime.P2pStatus
import dev.phonebridge.runtime.PermissionGate
import dev.phonebridge.service.LinkHost
import dev.phonebridge.service.LinkService
import dev.phonebridge.storage.SharedRootSpec

/**
 * Home screen: status card, main action button, connection info, shared directory list,
 * P2P toggle and log. Only binds views: state comes from [LinkHost.statusStore] (subscribed
 * while started), actions are [LinkCommand]s sent to [LinkService], data via LinkHost stores.
 */
class MainActivity : Activity() {

    private val host: LinkHost get() = application as LinkHost
    private val handler = Handler(Looper.getMainLooper())
    private var rootsSignature: String = ""

    private lateinit var chipState: TextView
    private lateinit var stateText: TextView
    private lateinit var stateDetail: TextView
    private lateinit var wakeChip: TextView
    private lateinit var btnMain: TextView
    private lateinit var endpointsText: TextView
    private lateinit var tokenText: TextView
    private lateinit var btnCopyToken: TextView
    private lateinit var btnManage: TextView
    private lateinit var rootsEmpty: TextView
    private lateinit var rootsContainer: LinearLayout
    private lateinit var p2pCheck: Switch
    private lateinit var p2pText: TextView
    private lateinit var logText: TextView

    private val statusListener: (LinkStatus) -> Unit = { refreshUi() }

    /** Only the log box needs a light periodic refresh (transports log without publishing status). */
    private val logTicker = object : Runnable {
        override fun run() {
            refreshLog()
            handler.postDelayed(this, 1000)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        applyEdgeToEdge(findViewById(R.id.mainRoot))

        chipState = findViewById(R.id.chipState)
        stateText = findViewById(R.id.stateText)
        stateDetail = findViewById(R.id.stateDetail)
        wakeChip = findViewById(R.id.wakeChip)
        btnMain = findViewById(R.id.btnMain)
        endpointsText = findViewById(R.id.endpointsText)
        tokenText = findViewById(R.id.tokenText)
        btnCopyToken = findViewById(R.id.btnCopyToken)
        btnManage = findViewById(R.id.btnManage)
        rootsEmpty = findViewById(R.id.rootsEmpty)
        rootsContainer = findViewById(R.id.rootsContainer)
        p2pCheck = findViewById(R.id.p2pCheck)
        p2pText = findViewById(R.id.p2pText)
        logText = findViewById(R.id.logText)

        // Ensures a token exists before the UI shows it.
        host.appSettings.token

        btnMain.setOnClickListener {
            if (host.statusStore.snapshot().running) stopLinkService() else startLinkService()
        }
        btnManage.setOnClickListener { openDirectoryPicker() }
        btnCopyToken.setOnClickListener { copyToken() }

        p2pCheck.isChecked = host.appSettings.p2pEnabled
        p2pCheck.setOnCheckedChangeListener { _, checked ->
            host.appSettings.p2pEnabled = checked
            if (host.statusStore.snapshot().running) {
                Toast.makeText(this, "重启服务后生效", Toast.LENGTH_SHORT).show()
            }
            refreshUi()
        }

        requestRuntimePermissionsIfNeeded()
        refreshUi()
        refreshLog()
    }

    override fun onStart() {
        super.onStart()
        host.statusStore.addListener(statusListener)
        handler.post(logTicker)
        refreshUi()
    }

    override fun onStop() {
        super.onStop()
        host.statusStore.removeListener(statusListener)
        handler.removeCallbacks(logTicker)
    }

    private fun openDirectoryPicker() {
        startActivityForResult(Intent(this, DirectoryPickerActivity::class.java), REQ_PICKER)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQ_PICKER || resultCode != RESULT_OK) return
        rootsSignature = "" // force rebuild of the shared-directory list
        val roots = host.shareStore.loadRoots(contentResolver)
        if (host.statusStore.snapshot().running) {
            if (roots.isEmpty()) stopLinkService() else reloadRoots()
        } else {
            host.linkLog.log("共享目录已更新：共 ${roots.size} 个")
        }
        refreshUi()
    }

    private fun startLinkService() {
        startForegroundService(LinkService.command(this, LinkCommand.START))
    }

    /** Stops the foreground service (also releases the WakeLock and clears the ongoing notification). */
    private fun stopLinkService() {
        startService(LinkService.command(this, LinkCommand.STOP))
    }

    /** Service is running but roots changed: restart transports with the new root set. */
    private fun reloadRoots() {
        startService(LinkService.command(this, LinkCommand.RELOAD_ROOTS))
    }

    private fun copyToken() {
        val token = host.appSettings.token
        if (token.isEmpty()) return
        val cm = getSystemService(ClipboardManager::class.java)
        cm?.setPrimaryClip(ClipData.newPlainText("PhoneBridge token", token))
        if (Build.VERSION.SDK_INT < 33) {
            Toast.makeText(this, "令牌已复制", Toast.LENGTH_SHORT).show()
        }
    }

    private fun removeRoot(spec: SharedRootSpec) {
        val roots = host.shareStore.loadRoots(contentResolver)
        val removed = roots.removeAll { it.treeUri == spec.treeUri && it.docId == spec.docId }
        if (!removed) return
        host.shareStore.saveRoots(roots)
        host.linkLog.log("已移除共享目录：${spec.name}")
        rootsSignature = ""
        if (host.statusStore.snapshot().running) {
            if (roots.isEmpty()) stopLinkService() else reloadRoots()
        }
        refreshUi()
    }

    private fun refreshUi() {
        val status = host.statusStore.snapshot()
        val running = status.running
        val error = status.error
        val port = status.port
        val p2pEnabled = host.appSettings.p2pEnabled
        val roots = host.shareStore.loadRoots(contentResolver)

        // ---- status ----
        when {
            running -> {
                stateText.text = "运行中"
                stateText.setTextColor(0xFF0F766E.toInt())
                chipState.text = "● 运行中"
                chipState.setBackgroundResource(R.drawable.bg_pill_run)
                chipState.setTextColor(0xFF15803D.toInt())
            }
            error != null -> {
                stateText.text = "启动失败"
                stateText.setTextColor(0xFFB91C1C.toInt())
                chipState.text = "● 启动失败"
                chipState.setBackgroundResource(R.drawable.bg_pill_err)
                chipState.setTextColor(0xFFB91C1C.toInt())
            }
            else -> {
                stateText.text = "未运行"
                stateText.setTextColor(0xFF0F172A.toInt())
                chipState.text = "● 未运行"
                chipState.setBackgroundResource(R.drawable.bg_pill_stop)
                chipState.setTextColor(0xFF475569.toInt())
            }
        }

        stateDetail.text = when {
            running -> buildString {
                append("端口 ").append(port).append(" · ").append(roots.size).append(" 个共享目录")
                if (status.wakeLockHeld) append(" · CPU 保持唤醒，锁屏不掉线")
                val p2p = status.p2p
                if (p2p is P2pStatus.On) append(" · P2P ").append(p2p.ip)
            }
            error != null -> "启动失败：$error"
            roots.isEmpty() -> "先添加共享目录，再启动服务"
            else -> "已配置 ${roots.size} 个共享目录，点击下方按钮启动服务"
        }

        wakeChip.visibility = if (running && status.wakeLockHeld) View.VISIBLE else View.GONE

        // ---- main action ----
        if (running) {
            btnMain.text = "断开连接"
            btnMain.setTextColor(0xFFB91C1C.toInt())
            btnMain.setBackgroundResource(R.drawable.bg_btn_danger)
            btnMain.isEnabled = true
            btnMain.alpha = 1f
        } else {
            btnMain.text = "启动服务"
            btnMain.setTextColor(Color.WHITE)
            btnMain.setBackgroundResource(R.drawable.bg_btn_primary)
            btnMain.isEnabled = roots.isNotEmpty()
            btnMain.alpha = if (roots.isNotEmpty()) 1f else 0.4f
        }

        // ---- endpoints / token ----
        val entries = if (running) dev.phonebridge.runtime.Net.localIPv4Entries() else emptyList()
        endpointsText.text = when {
            !running -> "启动后在此显示"
            entries.isEmpty() -> "未发现可用的 IPv4 地址，请连接 Wi-Fi / 开启热点或开启 Wi-Fi P2P"
            else -> entries.joinToString("\n") { (iface, ip) ->
                val tag = if (iface.lowercase().startsWith("p2p")) "   ← P2P 直连" else ""
                "http://$ip:$port$tag"
            }
        }
        endpointsText.setTextColor(if (running) 0xFFE2E8F0.toInt() else 0xFF94A3B8.toInt())
        tokenText.text = host.appSettings.token

        // ---- p2p ----
        val p2p = status.p2p
        p2pText.text = when {
            !running && !p2pEnabled -> "Wi-Fi P2P：已关闭（仅同一 Wi-Fi / 热点可用）"
            !running -> "Wi-Fi P2P：启动服务时创建直连组"
            p2p is P2pStatus.On -> "Wi-Fi P2P：已开启 · ${p2p.network ?: "组网络"} · ${p2p.ip}"
            p2p is P2pStatus.Failed -> "Wi-Fi P2P：未开启（${p2p.reason}）"
            else -> "Wi-Fi P2P：正在创建直连组…"
        }

        refreshRootsList(roots)
    }

    private fun refreshRootsList(roots: List<SharedRootSpec>) {
        val sig = roots.joinToString("|") { "${it.treeUri}#${it.docId}#${it.alias}#${it.name}" }
        if (sig == rootsSignature) return
        rootsSignature = sig

        rootsContainer.removeAllViews()
        rootsEmpty.visibility = if (roots.isEmpty()) View.VISIBLE else View.GONE
        val inflater = LayoutInflater.from(this)
        for (spec in roots) {
            val row = inflater.inflate(R.layout.item_shared_root, rootsContainer, false)
            row.findViewById<TextView>(R.id.rootName).text = spec.name
            row.findViewById<TextView>(R.id.rootPath).text = "/${spec.alias}"
            row.findViewById<View>(R.id.btnRemoveRoot).setOnClickListener { removeRoot(spec) }
            rootsContainer.addView(row)
        }
    }

    private fun refreshLog() {
        val logs = host.linkLog.text()
        logText.text = logs.ifEmpty { "（暂无日志）" }
    }

    private fun requestRuntimePermissionsIfNeeded() {
        val needed = LinkedHashSet<String>()
        needed.addAll(PermissionGate.missing(this, PermissionGate.Capability.NOTIFICATIONS))
        needed.addAll(PermissionGate.missing(this, PermissionGate.Capability.BLE))
        needed.addAll(PermissionGate.missing(this, PermissionGate.Capability.P2P))
        if (needed.isNotEmpty()) requestPermissions(needed.toTypedArray(), REQ_PERMISSIONS)
    }

    companion object {
        private const val REQ_PICKER = 1001
        private const val REQ_PERMISSIONS = 7
    }
}
