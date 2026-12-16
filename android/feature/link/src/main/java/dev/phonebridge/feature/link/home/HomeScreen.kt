package dev.phonebridge.feature.link.home

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import dev.phonebridge.feature.link.kit.Pb
import dev.phonebridge.feature.link.kit.PbCard
import dev.phonebridge.feature.link.kit.PbCodeSurface
import dev.phonebridge.feature.link.kit.PbPill
import dev.phonebridge.feature.link.kit.PbSectionTitle
import dev.phonebridge.feature.link.kit.PillShape
import dev.phonebridge.feature.link.kit.FolderIcon
import dev.phonebridge.feature.link.picker.DirectoryPickerActivity
import dev.phonebridge.protocol.PairRequestInfo
import dev.phonebridge.runtime.LinkCommand
import dev.phonebridge.runtime.LinkStatus
import dev.phonebridge.runtime.Net
import dev.phonebridge.runtime.PermissionGate
import dev.phonebridge.service.LinkHost
import dev.phonebridge.service.LinkService
import dev.phonebridge.protocol.WriteApprovalInfo
import dev.phonebridge.service.PairingUiState
import dev.phonebridge.service.WriteUiState
import dev.phonebridge.storage.PairedDevice
import dev.phonebridge.storage.SharedRootSpec
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlinx.coroutines.delay

/**
 * Stateful entry of the home screen: subscribes to [LinkHost.statusStore] between ON_START and
 * ON_STOP, polls the in-memory log at 1 Hz, sends [LinkCommand]s to [LinkService] and launches
 * the directory picker. All rendering lives in the stateless [HomeScreen].
 */
@Composable
fun HomeRoute(host: LinkHost, lifecycleOwner: LifecycleOwner) {
    val context = LocalContext.current
    val resolver = context.contentResolver

    // Ensures a token exists before the UI shows it.
    val token = remember { host.appSettings.token }
    var status by remember { mutableStateOf(host.statusStore.snapshot()) }
    var roots by remember { mutableStateOf<List<SharedRootSpec>>(host.shareStore.loadRoots(resolver)) }
    var p2pEnabled by remember { mutableStateOf(host.appSettings.p2pEnabled) }
    var logText by remember { mutableStateOf(host.linkLog.text()) }
    var started by remember { mutableStateOf(false) }
    var pairingState by remember { mutableStateOf(host.pairing.state()) }
    var writeState by remember { mutableStateOf(host.writeApprovals.state()) }
    var auditText by remember { mutableStateOf(auditLines(host)) }
    var writesEnabled by remember { mutableStateOf(host.appSettings.writesEnabled) }
    var indexEnabled by remember { mutableStateOf(host.appSettings.indexEnabled) }
    var tempShareActive by remember { mutableStateOf(host.appSettings.tempShareUntilMs > System.currentTimeMillis()) }

    DisposableEffect(lifecycleOwner) {
        val listener: (LinkStatus) -> Unit = { status = it }
        val pairingListener: (PairingUiState) -> Unit = { pairingState = it }
        val writeListener: (WriteUiState) -> Unit = { writeState = it }
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START -> {
                    started = true
                    host.statusStore.addListener(listener)
                    host.pairing.addListener(pairingListener)
                    host.writeApprovals.addListener(writeListener)
                    status = host.statusStore.snapshot()
                    roots = host.shareStore.loadRoots(resolver)
                    p2pEnabled = host.appSettings.p2pEnabled
                    logText = host.linkLog.text()
                    auditText = auditLines(host)
                    writesEnabled = host.appSettings.writesEnabled
                    indexEnabled = host.appSettings.indexEnabled
                    tempShareActive = host.appSettings.tempShareUntilMs > System.currentTimeMillis()
                    pairingState = host.pairing.state()
                    writeState = host.writeApprovals.state()
                    host.pairing.uiVisible = true
                    host.writeApprovals.uiVisible = true
                }
                Lifecycle.Event.ON_STOP -> {
                    started = false
                    host.statusStore.removeListener(listener)
                    host.pairing.removeListener(pairingListener)
                    host.writeApprovals.removeListener(writeListener)
                    host.pairing.uiVisible = false
                    host.writeApprovals.uiVisible = false
                }
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            host.statusStore.removeListener(listener)
            host.pairing.removeListener(pairingListener)
            host.writeApprovals.removeListener(writeListener)
            host.pairing.uiVisible = false
            host.writeApprovals.uiVisible = false
        }
    }

    // Only the log/audit boxes need a light periodic refresh (transports log without publishing status).
    LaunchedEffect(started) {
        while (started) {
            logText = host.linkLog.text()
            auditText = auditLines(host)
            tempShareActive = host.appSettings.tempShareUntilMs > System.currentTimeMillis()
            delay(1000)
        }
    }

    val pickerLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        if (result.resultCode != Activity.RESULT_OK) return@rememberLauncherForActivityResult
        roots = host.shareStore.loadRoots(resolver)
        if (host.statusStore.snapshot().running) {
            if (roots.isEmpty()) stopLinkService(context) else reloadRoots(context)
        } else {
            host.linkLog.log("共享目录已更新：共 ${roots.size} 个")
            logText = host.linkLog.text()
        }
    }

    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) { /* Missing capabilities simply degrade; the service reports state on its own. */ }

    LaunchedEffect(Unit) {
        val needed = LinkedHashSet<String>()
        needed += PermissionGate.missing(context, PermissionGate.Capability.NOTIFICATIONS)
        needed += PermissionGate.missing(context, PermissionGate.Capability.BLE)
        needed += PermissionGate.missing(context, PermissionGate.Capability.P2P)
        if (needed.isNotEmpty()) permissionLauncher.launch(needed.toTypedArray())
    }

    val endpoints = remember(status, roots) {
        if (status.running) Net.localIPv4Entries() else emptyList()
    }
    val model = remember(status, roots, p2pEnabled, endpoints) {
        buildHomeModel(status, roots, p2pEnabled, endpoints)
    }

    val activePair = pairingState.pending.firstOrNull()
    if (activePair != null) {
        PairingDialog(
            request = activePair,
            rootCount = roots.size,
            onApprove = { host.pairing.approve(activePair.pairId) },
            onDeny = { host.pairing.deny(activePair.pairId) },
        )
    }
    val activeWrite = writeState.pending.firstOrNull()
    if (activePair == null && activeWrite != null) {
        WriteApprovalDialog(
            request = activeWrite,
            onApprove = { host.writeApprovals.approve(activeWrite.approvalId) },
            onDeny = { host.writeApprovals.deny(activeWrite.approvalId) },
        )
    }

    HomeScreen(
        model = model,
        roots = roots,
        token = token,
        p2pEnabled = p2pEnabled,
        logText = logText,
        auditText = auditText,
        pairing = pairingState,
        writesEnabled = writesEnabled,
        indexEnabled = indexEnabled,
        tempShareActive = tempShareActive,
        onMainClick = {
            if (host.statusStore.snapshot().running) stopLinkService(context) else startLinkService(context)
        },
        onManageRoots = {
            pickerLauncher.launch(Intent(context, DirectoryPickerActivity::class.java))
        },
        onCopyToken = { copyToken(context, token) },
        onRemoveRoot = { spec ->
            removeRoot(
                host = host,
                resolver = resolver,
                spec = spec,
                onRootsChanged = { updated ->
                    roots = updated
                    logText = host.linkLog.text()
                },
                onStopped = { stopLinkService(context) },
                onReload = { reloadRoots(context) },
            )
        },
        onP2pChange = { checked ->
            host.appSettings.p2pEnabled = checked
            p2pEnabled = checked
            if (host.statusStore.snapshot().running) {
                Toast.makeText(context, "重启服务后生效", Toast.LENGTH_SHORT).show()
            }
        },
        onRevokeDevice = { clientId ->
            host.pairing.revoke(clientId)
            logText = host.linkLog.text()
            auditText = auditLines(host)
        },
        onWritesChange = { checked ->
            host.appSettings.writesEnabled = checked
            writesEnabled = checked
            host.linkLog.log(if (checked) "已开启「允许电脑写入」：每次写入仍需手机确认" else "已关闭「允许电脑写入」")
            if (host.statusStore.snapshot().running) reloadRoots(context)
            logText = host.linkLog.text()
        },
        onIndexChange = { checked ->
            host.appSettings.indexEnabled = checked
            indexEnabled = checked
            host.linkLog.log(if (checked) "已开启搜索索引" else "已关闭搜索索引（搜索/最近文件改为限时遍历）")
            if (host.statusStore.snapshot().running) reloadRoots(context)
            logText = host.linkLog.text()
        },
        onToggleWritable = { spec ->
            updateRootWritable(
                context = context,
                host = host,
                resolver = resolver,
                spec = spec,
                writable = !spec.writable,
                onRootsChanged = { updated -> roots = updated },
                onReload = { reloadRoots(context) },
            )
            auditText = auditLines(host)
        },
        onTempShare = {
            val now = System.currentTimeMillis()
            if (host.appSettings.tempShareUntilMs > now) {
                host.appSettings.tempShareUntilMs = 0L
                tempShareActive = false
                host.linkLog.log("已关闭临时共享")
                if (host.statusStore.snapshot().running) reloadRoots(context)
            } else if (roots.isEmpty()) {
                Toast.makeText(context, "请先添加共享目录", Toast.LENGTH_SHORT).show()
            } else {
                host.appSettings.tempShareUntilMs = now + 60 * 60 * 1000L
                tempShareActive = true
                host.linkLog.log("已开启临时共享：1 小时后自动停止服务")
                if (host.statusStore.snapshot().running) reloadRoots(context) else startLinkService(context)
            }
            logText = host.linkLog.text()
        },
    )
}

/** Bottom-navigation destinations. Each tab owns one job instead of one endless scroll page. */
private enum class HomeTab(val label: String) {
    Overview("概览"),
    Share("共享"),
    Devices("电脑"),
    Settings("设置"),
}

/**
 * Stateless home shell: every dynamic value comes from [model] / parameters. Tab selection is
 * the only local UI state; all four tabs share the same [model] so switching never re-subscribes.
 */
@Composable
fun HomeScreen(
    model: HomeModel,
    roots: List<SharedRootSpec>,
    token: String,
    p2pEnabled: Boolean,
    logText: String,
    auditText: String,
    pairing: PairingUiState,
    writesEnabled: Boolean,
    indexEnabled: Boolean,
    tempShareActive: Boolean,
    onMainClick: () -> Unit,
    onManageRoots: () -> Unit,
    onCopyToken: () -> Unit,
    onRemoveRoot: (SharedRootSpec) -> Unit,
    onP2pChange: (Boolean) -> Unit,
    onRevokeDevice: (String) -> Unit,
    onWritesChange: (Boolean) -> Unit,
    onIndexChange: (Boolean) -> Unit,
    onToggleWritable: (SharedRootSpec) -> Unit,
    onTempShare: () -> Unit,
) {
    var tab by remember { mutableStateOf(HomeTab.Overview) }
    Column(modifier = Modifier.fillMaxSize().background(Pb.Bg)) {
        Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
            when (tab) {
                HomeTab.Overview -> OverviewTab(
                    model = model,
                    rootCount = roots.size,
                    deviceCount = pairing.devices.size,
                    onMainClick = onMainClick,
                    onOpenShare = { tab = HomeTab.Share },
                    onOpenDevices = { tab = HomeTab.Devices },
                )
                HomeTab.Share -> ShareTab(
                    roots = roots,
                    onManageRoots = onManageRoots,
                    onRemoveRoot = onRemoveRoot,
                    onToggleWritable = onToggleWritable,
                )
                HomeTab.Devices -> DevicesTab(pairing.devices, onRevokeDevice)
                HomeTab.Settings -> SettingsTab(
                    model = model,
                    token = token,
                    logText = logText,
                    auditText = auditText,
                    p2pEnabled = p2pEnabled,
                    writesEnabled = writesEnabled,
                    indexEnabled = indexEnabled,
                    tempShareActive = tempShareActive,
                    onCopyToken = onCopyToken,
                    onP2pChange = onP2pChange,
                    onWritesChange = onWritesChange,
                    onIndexChange = onIndexChange,
                    onTempShare = onTempShare,
                )
            }
        }
        PbBottomBar(current = tab, onSelect = { tab = it })
    }
}

/** Scrollable body of one tab; keeps the top/horizontal insets and uniform page padding. */
@Composable
private fun TabColumn(content: @Composable ColumnScope.() -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))
            .padding(start = 20.dp, top = 14.dp, end = 20.dp, bottom = 24.dp),
        content = content,
    )
}

/** Large title used at the top of secondary tabs. */
@Composable
private fun TabTitle(title: String, subtitle: String, modifier: Modifier = Modifier) {
    Column(modifier = modifier) {
        Text(text = title, color = Pb.Ink, fontSize = 24.sp, fontWeight = FontWeight.Bold)
        Text(
            text = subtitle,
            modifier = Modifier.padding(top = 4.dp),
            color = Pb.Muted,
            fontSize = 13.sp,
            lineHeight = 19.sp,
        )
    }
}

@Composable
private fun PbBottomBar(current: HomeTab, onSelect: (HomeTab) -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(Pb.Card)
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom + WindowInsetsSides.Horizontal)),
    ) {
        Box(modifier = Modifier.fillMaxWidth().height(1.dp).background(Pb.CardBorder))
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            HomeTab.values().forEach { item ->
                val selected = item == current
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .height(44.dp)
                        .clip(PillShape)
                        .background(if (selected) Pb.TealSoft else Color.Transparent)
                        .clickable(role = Role.Tab, onClickLabel = "切换到${item.label}") { onSelect(item) },
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = item.label,
                        color = if (selected) Pb.Teal else Pb.Muted,
                        fontSize = 14.sp,
                        fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
                    )
                }
            }
        }
    }
}

@Composable
private fun OverviewTab(
    model: HomeModel,
    rootCount: Int,
    deviceCount: Int,
    onMainClick: () -> Unit,
    onOpenShare: () -> Unit,
    onOpenDevices: () -> Unit,
) {
    TabColumn {
        Header(model)
        StatusCard(model, onMainClick)
        if (model.endpointsActive) {
            ConnectionCard(model)
        }
        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 14.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            QuickTile(
                title = "共享目录",
                value = "$rootCount",
                hint = "管理 ›",
                onClickLabel = "打开共享目录",
                onClick = onOpenShare,
                modifier = Modifier.weight(1f),
            )
            QuickTile(
                title = "已配对电脑",
                value = "$deviceCount",
                hint = "查看 ›",
                onClickLabel = "打开已配对电脑",
                onClick = onOpenDevices,
                modifier = Modifier.weight(1f),
            )
        }
    }
}

@Composable
private fun QuickTile(
    title: String,
    value: String,
    hint: String,
    onClickLabel: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Box(modifier = modifier.clickable(role = Role.Button, onClickLabel = onClickLabel, onClick = onClick)) {
        PbCard(modifier = Modifier.fillMaxWidth(), contentPadding = PaddingValues(14.dp)) {
            Text(text = title, color = Pb.Muted, fontSize = 12.sp)
            Text(
                text = value,
                modifier = Modifier.padding(top = 4.dp),
                color = Pb.Ink,
                fontSize = 24.sp,
                fontWeight = FontWeight.Bold,
            )
            Text(
                text = hint,
                modifier = Modifier.padding(top = 4.dp),
                color = Pb.Teal,
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
            )
        }
    }
}

@Composable
private fun ConnectionCard(model: HomeModel) {
    PbSectionTitle(
        text = "电脑连接地址",
        modifier = Modifier.padding(start = 2.dp, top = 20.dp, bottom = 8.dp),
    )
    PbCard(modifier = Modifier.fillMaxWidth(), contentPadding = PaddingValues(16.dp)) {
        PbCodeSurface(modifier = Modifier.fillMaxWidth()) {
            SelectionContainer {
                Text(
                    text = model.endpointsText,
                    modifier = Modifier.padding(14.dp),
                    color = if (model.endpointsActive) Pb.CodeText else Pb.CodeFaint,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 14.sp,
                    lineHeight = 20.sp,
                )
            }
        }
        Text(
            text = "电脑端自动发现失败时，把上面的地址填入 PHONEBRIDGE_URL 或电脑配置的 url",
            modifier = Modifier.padding(top = 10.dp),
            color = Pb.Faint,
            fontSize = 12.sp,
            lineHeight = 18.sp,
        )
    }
}

@Composable
private fun ShareTab(
    roots: List<SharedRootSpec>,
    onManageRoots: () -> Unit,
    onRemoveRoot: (SharedRootSpec) -> Unit,
    onToggleWritable: (SharedRootSpec) -> Unit,
) {
    TabColumn {
        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            TabTitle(
                title = "共享目录",
                subtitle = "电脑只能访问这里列出的文件夹",
                modifier = Modifier.weight(1f),
            )
            PbPill(
                text = "＋ 添加目录",
                background = Pb.TealSoft,
                textColor = Pb.Teal,
                onClickLabel = "管理共享目录",
                onClick = onManageRoots,
            )
        }
        PbCard(
            modifier = Modifier.fillMaxWidth().padding(top = 16.dp),
            contentPadding = PaddingValues(12.dp),
        ) {
            if (roots.isEmpty()) {
                Text(
                    text = "还没有共享目录\n点右上角「＋ 添加目录」选择一个或多个文件夹",
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 18.dp),
                    color = Pb.Muted,
                    fontSize = 13.sp,
                    lineHeight = 20.sp,
                    textAlign = TextAlign.Center,
                )
            } else {
                roots.forEach { spec ->
                    SharedRootRow(
                        spec = spec,
                        onRemove = { onRemoveRoot(spec) },
                        onToggleWritable = { onToggleWritable(spec) },
                    )
                }
            }
        }
        Text(
            text = "「可写」只对该目录生效；电脑每次写入、移动或删除仍需你在手机上点允许",
            modifier = Modifier.padding(start = 2.dp, top = 10.dp),
            color = Pb.Faint,
            fontSize = 12.sp,
            lineHeight = 18.sp,
        )
    }
}

@Composable
private fun DevicesTab(devices: List<PairedDevice>, onRevokeDevice: (String) -> Unit) {
    TabColumn {
        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            TabTitle(
                title = "已配对电脑",
                subtitle = "已验证身份、可访问共享目录的电脑",
                modifier = Modifier.weight(1f),
            )
            PbPill(
                text = "${devices.size} 台",
                background = if (devices.isEmpty()) Pb.StopBg else Pb.TealSoft,
                textColor = if (devices.isEmpty()) Pb.StopText else Pb.Teal,
                fontSize = 11.sp,
                paddingH = 10.dp,
                paddingV = 4.dp,
            )
        }
        PairedDevicesCard(devices, onRevokeDevice)
    }
}

@Composable
private fun SettingsTab(
    model: HomeModel,
    token: String,
    logText: String,
    auditText: String,
    p2pEnabled: Boolean,
    writesEnabled: Boolean,
    indexEnabled: Boolean,
    tempShareActive: Boolean,
    onCopyToken: () -> Unit,
    onP2pChange: (Boolean) -> Unit,
    onWritesChange: (Boolean) -> Unit,
    onIndexChange: (Boolean) -> Unit,
    onTempShare: () -> Unit,
) {
    TabColumn {
        TabTitle(
            title = "设置",
            subtitle = "访问权限、传输方式与排障",
            modifier = Modifier.padding(bottom = 2.dp),
        )
        AccessSection(writesEnabled, indexEnabled, tempShareActive, onWritesChange, onIndexChange, onTempShare)
        TransportSection(model, p2pEnabled, onP2pChange)
        AdvancedSection(token, auditText, onCopyToken)
        LogSection(logText)
    }
}

@Composable
private fun Header(model: HomeModel) {
    val (chipBg, chipFg) = when (model.phase) {
        ServicePhase.Running -> Pb.RunBg to Pb.RunText
        ServicePhase.Failed -> Pb.DangerBg to Pb.DangerText
        ServicePhase.Stopped -> Pb.StopBg to Pb.StopText
    }
    Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = "PhoneBridge",
                color = Pb.Ink,
                fontSize = 26.sp,
                fontWeight = FontWeight.Bold,
            )
            Text(
                text = "把手机文件夹安全地交给电脑上的 Agent",
                modifier = Modifier.padding(top = 2.dp),
                color = Pb.Muted,
                fontSize = 13.sp,
            )
        }
        PbPill(
            text = model.chipText,
            background = chipBg,
            textColor = chipFg,
            paddingH = 12.dp,
            paddingV = 6.dp,
        )
    }
}

@Composable
private fun StatusCard(model: HomeModel, onMainClick: () -> Unit) {
    val stateColor = when (model.phase) {
        ServicePhase.Running -> Pb.Teal
        ServicePhase.Failed -> Pb.DangerText
        ServicePhase.Stopped -> Pb.Ink
    }
    val running = model.phase == ServicePhase.Running
    PbCard(modifier = Modifier.fillMaxWidth().padding(top = 18.dp)) {
        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = "服务状态",
                modifier = Modifier.weight(1f),
                color = Pb.Faint,
                fontSize = 12.sp,
                letterSpacing = 0.96.sp,
            )
            if (model.showWakeChip) {
                PbPill(
                    text = "CPU 保持唤醒",
                    background = Pb.TealSoft,
                    textColor = Pb.Teal,
                    fontSize = 11.sp,
                    paddingH = 10.dp,
                    paddingV = 4.dp,
                )
            }
        }
        Text(
            text = model.stateText,
            modifier = Modifier.padding(top = 6.dp),
            color = stateColor,
            fontSize = 24.sp,
            fontWeight = FontWeight.Bold,
        )
        Text(
            text = model.detail,
            modifier = Modifier.padding(top = 4.dp),
            color = Pb.Muted,
            fontSize = 13.sp,
            lineHeight = 19.sp,
        )
        MainActionButton(
            running = running,
            text = model.mainText,
            enabled = model.mainEnabled,
            onClick = onMainClick,
        )
        Text(
            text = "服务在后台常驻并显示通知；连接期间持有 WakeLock，锁屏也不会休眠断连",
            modifier = Modifier.fillMaxWidth().padding(top = 10.dp),
            color = Pb.Faint,
            fontSize = 11.sp,
            textAlign = TextAlign.Center,
        )
    }
}

@Composable
private fun MainActionButton(running: Boolean, text: String, enabled: Boolean, onClick: () -> Unit) {
    val shape = RoundedCornerShape(14.dp)
    var modifier = Modifier
        .fillMaxWidth()
        .padding(top = 16.dp)
        .height(52.dp)
        .alpha(if (enabled) 1f else 0.4f)
        .clip(shape)
        .background(if (running) Pb.DangerBg else Pb.Teal, shape)
    if (running) modifier = modifier.border(1.dp, Pb.DangerBorder, shape)
    Box(
        modifier = modifier.clickable(enabled = enabled, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = text,
            color = if (running) Pb.DangerText else Color.White,
            fontSize = 16.sp,
            fontWeight = FontWeight.Bold,
        )
    }
}

@Composable
private fun PairingDialog(
    request: PairRequestInfo,
    rootCount: Int,
    onApprove: () -> Unit,
    onDeny: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = { /* decide explicitly: 允许 / 拒绝 */ },
        containerColor = Pb.Card,
        title = {
            Text(
                text = "允许这台电脑访问？",
                color = Pb.Ink,
                fontSize = 18.sp,
                fontWeight = FontWeight.Bold,
            )
        },
        text = {
            Column(modifier = Modifier.fillMaxWidth()) {
                Text(
                    text = request.clientName,
                    color = Pb.Ink,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = "${platformLabel(request.clientPlatform)} · ${request.ip}",
                    modifier = Modifier.padding(top = 2.dp),
                    color = Pb.Muted,
                    fontSize = 12.sp,
                )
                Text(
                    text = "核对码",
                    modifier = Modifier.padding(top = 18.dp).fillMaxWidth(),
                    color = Pb.Muted,
                    fontSize = 12.sp,
                    textAlign = TextAlign.Center,
                )
                Text(
                    text = request.displayCode,
                    modifier = Modifier.padding(top = 4.dp).fillMaxWidth(),
                    color = Pb.Teal,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 36.sp,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = 4.sp,
                    textAlign = TextAlign.Center,
                )
                Text(
                    text = "请与电脑上显示的数字核对一致",
                    modifier = Modifier.padding(top = 4.dp).fillMaxWidth(),
                    color = Pb.Muted,
                    fontSize = 12.sp,
                    textAlign = TextAlign.Center,
                )
                Text(
                    text = "允许后，对方可访问你共享的 $rootCount 个目录（只读）；可随时在首页「已配对电脑」中解除。",
                    modifier = Modifier.padding(top = 16.dp),
                    color = Pb.Body,
                    fontSize = 12.sp,
                    lineHeight = 18.sp,
                )
            }
        },
        confirmButton = {
            Button(
                onClick = onApprove,
                colors = ButtonDefaults.buttonColors(containerColor = Pb.Teal, contentColor = Color.White),
            ) {
                Text(text = "允许并记住", fontWeight = FontWeight.Bold)
            }
        },
        dismissButton = {
            TextButton(onClick = onDeny) {
                Text(text = "拒绝", color = Pb.Muted)
            }
        },
    )
}

private fun platformLabel(raw: String): String = when (raw.lowercase()) {
    "windows" -> "Windows"
    "macos", "darwin" -> "macOS"
    "linux" -> "Linux"
    "android" -> "Android"
    "harmony", "harmonyos" -> "HarmonyOS"
    else -> raw.ifEmpty { "电脑" }
}

@Composable
private fun WriteApprovalDialog(
    request: WriteApprovalInfo,
    onApprove: () -> Unit,
    onDeny: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = { /* must decide explicitly (deny/approve or 60 s timeout) */ },
        title = { Text(request.title) },
        text = {
            Column {
                Text(text = "来自电脑：${request.clientName}", color = Pb.Muted, fontSize = 13.sp)
                Text(
                    text = request.summary(),
                    modifier = Modifier.padding(top = 10.dp),
                    color = Pb.Ink,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 14.sp,
                    lineHeight = 20.sp,
                )
                Text(
                    text = "点「允许」后才会执行；拒绝或 60 秒不处理不会改动任何文件。",
                    modifier = Modifier.padding(top = 12.dp),
                    color = Pb.Muted,
                    fontSize = 12.sp,
                    lineHeight = 18.sp,
                )
            }
        },
        confirmButton = {
            TextButton(onClick = onApprove) { Text("允许") }
        },
        dismissButton = {
            TextButton(onClick = onDeny) { Text("拒绝") }
        },
    )
}

@Composable
private fun AccessSection(
    writesEnabled: Boolean,
    indexEnabled: Boolean,
    tempShareActive: Boolean,
    onWritesChange: (Boolean) -> Unit,
    onIndexChange: (Boolean) -> Unit,
    onTempShare: () -> Unit,
) {
    PbSectionTitle(
        text = "电脑访问权限",
        modifier = Modifier.padding(start = 2.dp, top = 20.dp, bottom = 8.dp),
    )
    PbCard(modifier = Modifier.fillMaxWidth(), contentPadding = PaddingValues(16.dp)) {
        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Column(modifier = Modifier.weight(1f)) {
                Text(text = "允许电脑写入", color = Pb.Ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                Text(
                    text = "默认关闭；写入/移动/删除每次都要在手机上点允许，删除进回收站",
                    modifier = Modifier.padding(top = 2.dp),
                    color = Pb.Faint,
                    fontSize = 12.sp,
                )
            }
            Switch(checked = writesEnabled, onCheckedChange = onWritesChange)
        }
        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(text = "搜索索引", color = Pb.Ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                Text(
                    text = "加速搜索/最近文件；关闭后改为每次限时遍历并如实标记截断",
                    modifier = Modifier.padding(top = 2.dp),
                    color = Pb.Faint,
                    fontSize = 12.sp,
                )
            }
            Switch(checked = indexEnabled, onCheckedChange = onIndexChange)
        }
        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(text = "临时共享", color = Pb.Ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                Text(
                    text = if (tempShareActive) "已开启：1 小时后自动停止服务" else "开启后 1 小时自动停止服务，适合临时传文件",
                    modifier = Modifier.padding(top = 2.dp),
                    color = if (tempShareActive) Pb.Teal else Pb.Faint,
                    fontSize = 12.sp,
                )
            }
            PbPill(
                text = if (tempShareActive) "关闭" else "开启 1 小时",
                background = if (tempShareActive) Pb.StopBg else Pb.TealSoft,
                textColor = if (tempShareActive) Pb.StopText else Pb.Teal,
                onClickLabel = if (tempShareActive) "关闭临时共享" else "开启 1 小时临时共享",
                onClick = onTempShare,
            )
        }
    }
}

@Composable
private fun PairedDevicesCard(devices: List<PairedDevice>, onRevoke: (String) -> Unit) {
    var revokeTarget by remember { mutableStateOf<PairedDevice?>(null) }
    revokeTarget?.let { target ->
        AlertDialog(
            onDismissRequest = { revokeTarget = null },
            containerColor = Pb.Card,
            title = { Text(text = "解除配对？", color = Pb.Ink, fontWeight = FontWeight.Bold) },
            text = {
                Text(
                    text = "「${target.name}」之后将无法访问这台手机，需要重新配对确认。",
                    color = Pb.Body,
                    fontSize = 14.sp,
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    onRevoke(target.clientId)
                    revokeTarget = null
                }) {
                    Text(text = "解除配对", color = Pb.DangerText, fontWeight = FontWeight.Bold)
                }
            },
            dismissButton = {
                TextButton(onClick = { revokeTarget = null }) {
                    Text(text = "取消", color = Pb.Muted)
                }
            },
        )
    }

    PbCard(
        modifier = Modifier.fillMaxWidth().padding(top = 16.dp),
        contentPadding = PaddingValues(12.dp),
    ) {
        if (devices.isEmpty()) {
            Text(
                text = "还没有配对电脑\n电脑上的 Agent 调用 phonebridge_pair 时，这里会弹出确认框，点「允许」即可，无需复制令牌",
                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 16.dp),
                color = Pb.Muted,
                fontSize = 13.sp,
                lineHeight = 20.sp,
                textAlign = TextAlign.Center,
            )
        } else {
            devices.forEach { device ->
                Row(
                    modifier = Modifier.fillMaxWidth().padding(start = 6.dp, top = 6.dp, bottom = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = device.name,
                            color = Pb.Ink,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = "${platformLabel(device.platform)} · 配对于 ${formatPairedDate(device.pairedAtMs)}",
                            modifier = Modifier.padding(top = 1.dp),
                            color = Pb.Muted,
                            fontSize = 12.sp,
                        )
                    }
                    Text(
                        text = "解除",
                        modifier = Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .clickable(role = Role.Button, onClickLabel = "解除配对 ${device.name}") {
                                revokeTarget = device
                            }
                            .padding(10.dp),
                        color = Pb.DangerText,
                        fontSize = 12.sp,
                    )
                }
            }
        }
    }
}

private fun formatPairedDate(ms: Long): String {
    if (ms <= 0L) return "未知"
    return SimpleDateFormat("MM-dd HH:mm", Locale.getDefault()).format(Date(ms))
}

@Composable
private fun AdvancedSection(token: String, auditText: String, onCopyToken: () -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    Row(
        modifier = Modifier.fillMaxWidth().padding(start = 2.dp, top = 20.dp, end = 2.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        PbSectionTitle(text = "高级（手动连接）", modifier = Modifier.weight(1f))
        PbPill(
            text = if (expanded) "收起" else "展开",
            background = Pb.StopBg,
            textColor = Pb.StopText,
            onClickLabel = if (expanded) "收起高级设置" else "展开高级设置",
            onClick = { expanded = !expanded },
        )
    }
    PbCard(modifier = Modifier.fillMaxWidth(), contentPadding = PaddingValues(16.dp)) {
        Text(
            text = "一般不需要手动配置：电脑端调用 phonebridge_pair，手机弹出确认框点「允许」即可。以下仅用于旧版、mock 或排障。",
            color = Pb.Muted,
            fontSize = 12.sp,
            lineHeight = 18.sp,
        )
        if (expanded) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(top = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "访问令牌（旧版 PHONEBRIDGE_TOKEN）",
                    modifier = Modifier.weight(1f),
                    color = Pb.Muted,
                    fontSize = 12.sp,
                )
                PbPill(
                    text = "复制",
                    background = Pb.TealSoft,
                    textColor = Pb.Teal,
                    onClickLabel = "复制访问令牌",
                    onClick = onCopyToken,
                )
            }
            PbCodeSurface(modifier = Modifier.fillMaxWidth().padding(top = 8.dp)) {
                SelectionContainer {
                    Text(
                        text = token,
                        modifier = Modifier.padding(14.dp),
                        color = Pb.CodeText,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 14.sp,
                        letterSpacing = 0.56.sp,
                    )
                }
            }
            Text(
                text = "最近审计事件（配对 / 写入）",
                modifier = Modifier.padding(top = 16.dp),
                color = Pb.Muted,
                fontSize = 12.sp,
            )
            PbCodeSurface(modifier = Modifier.fillMaxWidth().padding(top = 8.dp)) {
                SelectionContainer {
                    Text(
                        text = auditText.ifEmpty { "（暂无事件）" },
                        modifier = Modifier.padding(14.dp),
                        color = Pb.Body,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 11.sp,
                        lineHeight = 17.sp,
                    )
                }
            }
        }
    }
}

@Composable
private fun SharedRootRow(spec: SharedRootSpec, onRemove: () -> Unit, onToggleWritable: () -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(start = 6.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        FolderIcon()
        Column(
            modifier = Modifier.weight(1f).padding(start = 12.dp),
        ) {
            Text(
                text = spec.name,
                color = Pb.Ink,
                fontSize = 14.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = "/${spec.alias}",
                modifier = Modifier.padding(top = 1.dp),
                color = Pb.Muted,
                fontFamily = FontFamily.Monospace,
                fontSize = 12.sp,
            )
        }
        PbPill(
            text = if (spec.writable) "可写" else "只读",
            background = if (spec.writable) Pb.TealSoft else Pb.StopBg,
            textColor = if (spec.writable) Pb.Teal else Pb.Muted,
            fontSize = 11.sp,
            paddingH = 10.dp,
            paddingV = 4.dp,
            onClickLabel = if (spec.writable) "关闭 ${spec.name} 的写入" else "允许写入 ${spec.name}",
            onClick = onToggleWritable,
        )
        Text(
            text = "移除",
            modifier = Modifier
                .clip(RoundedCornerShape(8.dp))
                .clickable(role = Role.Button, onClickLabel = "移除 ${spec.name}", onClick = onRemove)
                .padding(10.dp),
            color = Pb.Faint,
            fontSize = 12.sp,
        )
    }
}

@Composable
private fun TransportSection(model: HomeModel, p2pEnabled: Boolean, onP2pChange: (Boolean) -> Unit) {
    PbSectionTitle(
        text = "传输设置",
        modifier = Modifier.padding(start = 2.dp, top = 20.dp, bottom = 8.dp),
    )
    PbCard(
        modifier = Modifier.fillMaxWidth(),
        contentPadding = PaddingValues(start = 18.dp, top = 12.dp, end = 12.dp, bottom = 14.dp),
    ) {
        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = "Wi-Fi P2P 直连",
                    color = Pb.Ink,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                )
                Text(
                    text = "电脑无需连同一 Wi-Fi（重启服务后生效）",
                    modifier = Modifier.padding(top = 2.dp),
                    color = Pb.Faint,
                    fontSize = 12.sp,
                )
            }
            Switch(checked = p2pEnabled, onCheckedChange = onP2pChange)
        }
        Text(
            text = model.p2pText,
            modifier = Modifier.padding(top = 6.dp),
            color = Pb.Muted,
            fontSize = 12.sp,
        )
    }
}

@Composable
private fun LogSection(logText: String) {
    var expanded by remember { mutableStateOf(false) }
    Row(
        modifier = Modifier.fillMaxWidth().padding(start = 2.dp, top = 20.dp, end = 2.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        PbSectionTitle(text = "运行日志", modifier = Modifier.weight(1f))
        PbPill(
            text = if (expanded) "收起" else "展开",
            background = Pb.StopBg,
            textColor = Pb.StopText,
            onClickLabel = if (expanded) "收起运行日志" else "展开运行日志",
            onClick = { expanded = !expanded },
        )
    }
    if (expanded) {
        PbCard(
            modifier = Modifier
                .fillMaxWidth()
                .defaultMinSize(minHeight = 120.dp),
            contentPadding = PaddingValues(14.dp),
        ) {
            SelectionContainer {
                Text(
                    text = logText.ifEmpty { "（暂无日志）" },
                    color = Pb.Body,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 11.sp,
                    lineHeight = 17.sp,
                )
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Side-effect helpers (kept out of composables so they stay plain calls)
// ---------------------------------------------------------------------------

private fun startLinkService(context: Context) {
    context.startForegroundService(LinkService.command(context, LinkCommand.START))
}

/** Stops the foreground service (also releases the WakeLock and clears the ongoing notification). */
private fun stopLinkService(context: Context) {
    context.startService(LinkService.command(context, LinkCommand.STOP))
}

/** Service is running but roots changed: restart transports with the new root set. */
private fun reloadRoots(context: Context) {
    context.startService(LinkService.command(context, LinkCommand.RELOAD_ROOTS))
}

private fun copyToken(context: Context, token: String) {
    if (token.isEmpty()) return
    val cm = context.getSystemService(ClipboardManager::class.java)
    cm?.setPrimaryClip(ClipData.newPlainText("PhoneBridge token", token))
    if (Build.VERSION.SDK_INT < 33) {
        Toast.makeText(context, "令牌已复制", Toast.LENGTH_SHORT).show()
    }
}

private fun removeRoot(
    host: LinkHost,
    resolver: ContentResolver,
    spec: SharedRootSpec,
    onRootsChanged: (List<SharedRootSpec>) -> Unit,
    onStopped: () -> Unit,
    onReload: () -> Unit,
) {
    val roots = host.shareStore.loadRoots(resolver)
    val removed = roots.removeAll { it.treeUri == spec.treeUri && it.docId == spec.docId }
    if (!removed) return
    host.shareStore.saveRoots(roots)
    host.linkLog.log("已移除共享目录：${spec.name}")
    onRootsChanged(host.shareStore.loadRoots(resolver))
    if (host.statusStore.snapshot().running) {
        if (roots.isEmpty()) onStopped() else onReload()
    }
}


private fun auditLines(host: LinkHost): String {
    val fmt = SimpleDateFormat("HH:mm:ss", Locale.getDefault())
    return host.audit.snapshot().takeLast(6).asReversed().joinToString("\n") { e ->
        val mark = if (e.ok) "OK" else "拒绝"
        val target = e.path ?: e.targetPath ?: ""
        val detail = e.detail?.let { " · $it" } ?: ""
        "${fmt.format(Date(e.atMs))} $mark ${e.clientName} ${e.action} $target$detail".trim()
    }
}

private fun updateRootWritable(
    context: Context,
    host: LinkHost,
    resolver: ContentResolver,
    spec: SharedRootSpec,
    writable: Boolean,
    onRootsChanged: (List<SharedRootSpec>) -> Unit,
    onReload: () -> Unit,
) {
    if (writable) {
        val granted = runCatching {
            context.contentResolver.takePersistableUriPermission(
                Uri.parse(spec.treeUri),
                Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
            )
            true
        }.getOrDefault(false)
        if (!granted) {
            Toast.makeText(
                context,
                "该目录未授予写权限：请移除后重新添加（添加时会申请读写权限）",
                Toast.LENGTH_LONG,
            ).show()
            return
        }
    }
    val updated = host.shareStore.loadRoots(resolver).map {
        if (it.treeUri == spec.treeUri && it.docId == spec.docId) it.copy(writable = writable) else it
    }
    host.shareStore.saveRoots(updated)
    host.linkLog.log((if (writable) "已允许写入目录：" else "已改为只读目录：") + spec.name)
    onRootsChanged(updated)
    if (host.statusStore.snapshot().running) onReload()
}
