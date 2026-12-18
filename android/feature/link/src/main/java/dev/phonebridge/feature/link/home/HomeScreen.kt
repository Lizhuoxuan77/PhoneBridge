package dev.phonebridge.feature.link.home

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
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
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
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
import dev.phonebridge.feature.link.kit.PbPill
import dev.phonebridge.feature.link.kit.PbSectionTitle
import dev.phonebridge.feature.link.kit.PillShape
import dev.phonebridge.feature.link.kit.FolderIcon
import dev.phonebridge.feature.link.picker.DirectoryPickerActivity
import dev.phonebridge.protocol.FileSecurityAction
import dev.phonebridge.protocol.FileSecurityRule
import dev.phonebridge.protocol.PairRequestInfo
import dev.phonebridge.protocol.Protocol
import dev.phonebridge.runtime.LinkCommand
import dev.phonebridge.runtime.LinkStatus
import dev.phonebridge.runtime.Net
import dev.phonebridge.runtime.PermissionGate
import dev.phonebridge.service.DeviceIdentityProvider
import dev.phonebridge.service.CastAuthorization
import dev.phonebridge.service.LinkHost
import dev.phonebridge.service.LinkService
import dev.phonebridge.service.ScreenAccessibilityService
import dev.phonebridge.protocol.WriteApprovalInfo
import dev.phonebridge.service.PairingUiState
import dev.phonebridge.service.WriteUiState
import dev.phonebridge.storage.PairedDevice
import dev.phonebridge.storage.SharedRootSpec
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlinx.coroutines.delay
import kotlin.time.Duration.Companion.milliseconds
import androidx.core.net.toUri

/**
 * Stateful entry of the home screen: subscribes to [LinkHost.statusStore] between ON_START and
 * ON_STOP, polls the in-memory log at 1 Hz, sends [LinkCommand]s to [LinkService] and launches
 * the directory picker. All rendering lives in the stateless [HomeScreen].
 */
@Composable
fun HomeRoute(host: LinkHost, lifecycleOwner: LifecycleOwner, castRequest: Int = 0) {
    val context = LocalContext.current
    val resolver = context.contentResolver
    val identity = remember { DeviceIdentityProvider.read(resolver) }
    var diagnosticsActive by remember { mutableStateOf(false) }

    // Ensures a token exists before the UI shows it.
    val token = remember { host.appSettings.token }
    var status by remember { mutableStateOf(host.statusStore.snapshot()) }
    var roots by remember { mutableStateOf<List<SharedRootSpec>>(host.shareStore.loadRoots(resolver)) }
    var logText by remember { mutableStateOf(host.linkLog.text()) }
    var started by remember { mutableStateOf(false) }
    var pairingState by remember { mutableStateOf(host.pairing.state()) }
    var writeState by remember { mutableStateOf(host.writeApprovals.state()) }
    var auditText by remember { mutableStateOf(auditLines(host)) }
    var securityRules by remember { mutableStateOf(host.fileSecurity.load()) }
    var controlEnabled by remember { mutableStateOf(host.appSettings.controlEnabled) }
    var indexEnabled by remember { mutableStateOf(host.appSettings.indexEnabled) }
    var tempShareActive by remember { mutableStateOf(host.appSettings.tempShareUntilMs > System.currentTimeMillis()) }
    var screenAccessibilityEnabled by remember {
        mutableStateOf(
            ScreenAccessibilityService.isEnabled(
                context
            )
        )
    }
    var castEnabled by remember { mutableStateOf(host.appSettings.castEnabled) }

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
                    logText = host.linkLog.text()
                    auditText = auditLines(host)
                    securityRules = host.fileSecurity.load()
                    indexEnabled = host.appSettings.indexEnabled
                    tempShareActive = host.appSettings.tempShareUntilMs > System.currentTimeMillis()
                    screenAccessibilityEnabled = ScreenAccessibilityService.isEnabled(context)
                    castEnabled = host.appSettings.castEnabled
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

    // Logs refresh only while the developer page is visible; normal settings stay lightweight.
    LaunchedEffect(started, diagnosticsActive) {
        while (started) {
            if (diagnosticsActive) {
                logText = host.linkLog.text()
                auditText = auditLines(host)
            }
            tempShareActive = host.appSettings.tempShareUntilMs > System.currentTimeMillis()
            screenAccessibilityEnabled = ScreenAccessibilityService.isEnabled(context)
            delay(1000.milliseconds)
        }
    }

    val pickerLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        if (result.resultCode != Activity.RESULT_OK) return@rememberLauncherForActivityResult
        roots = host.shareStore.loadRoots(resolver)
        if (host.statusStore.snapshot().running) {
            reloadRoots(context)
        } else {
            host.linkLog.log("共享目录已更新：共 ${roots.size} 个")
            logText = host.linkLog.text()
        }
    }

    val castLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val data = result.data
        if (result.resultCode == Activity.RESULT_OK && data != null) {
            CastAuthorization.startAuthorized(context, result.resultCode, data)
            Toast.makeText(context, "实时投屏已授权", Toast.LENGTH_SHORT).show()
        } else {
            CastAuthorization.cancelAuthorizationRequest()
            Toast.makeText(context, "未授予实时投屏权限", Toast.LENGTH_SHORT).show()
        }
        castEnabled = host.appSettings.castEnabled
    }

    LaunchedEffect(castRequest) {
        if (castRequest > 0) castLauncher.launch(CastAuthorization.authorizationIntent(context))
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
    val model = remember(status, roots, endpoints) {
        buildHomeModel(status, roots, endpoints)
    }
    val developerModel = remember(status, roots, endpoints) {
        buildDeveloperModel(status, roots.size, endpoints)
    }

    val activePair = pairingState.pending.firstOrNull()
    if (activePair != null) {
        PairingDialog(
            request = activePair,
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
        developerModel = developerModel,
        roots = roots,
        deviceName = identity.deviceName,
        deviceId = identity.deviceId,
        token = token,
        logText = logText,
        auditText = auditText,
        pairing = pairingState,
        securityRules = securityRules,
        controlEnabled = controlEnabled,
        indexEnabled = indexEnabled,
        tempShareActive = tempShareActive,
        screenAccessibilityEnabled = screenAccessibilityEnabled,
        castEnabled = castEnabled,
        onMainClick = {
            if (host.statusStore.snapshot().running) stopLinkService(context) else startLinkService(
                context
            )
        },
        onManageRoots = {
            pickerLauncher.launch(Intent(context, DirectoryPickerActivity::class.java))
        },
        onCopyToken = { copyToken(context, token) },
        onCopyEndpoints = { copyText(context, developerModel.endpointsText, "连接地址已复制") },
        onCopyLog = { text -> copyText(context, text, "日志已复制") },
        onCopyDiagnostics = {
            val text = buildDiagnostics(
                developerModel, identity.deviceName, identity.deviceId,
                Protocol.PROTO_VERSION, host.linkLog.text(), auditLines(host), token
            )
            copyText(context, text, "诊断信息已复制，令牌已隐藏")
        },
        onDiagnosticsActiveChange = { active ->
            diagnosticsActive = active
            if (active) {
                logText = host.linkLog.text()
                auditText = auditLines(host)
            }
        },
        onRemoveRoot = { spec ->
            removeRoot(
                host = host,
                resolver = resolver,
                spec = spec,
                onRootsChanged = { updated ->
                    roots = updated
                    logText = host.linkLog.text()
                },
                onReload = { reloadRoots(context) },
            )
        },
        onRevokeDevice = { clientId ->
            host.pairing.revoke(clientId)
            logText = host.linkLog.text()
            auditText = auditLines(host)
        },
        onCastChange = { checked ->
            host.appSettings.castEnabled = checked
            castEnabled = checked
            if (!checked) CastAuthorization.stopAuthorization(context)
        },
        onControlChange = { checked ->
            if (checked && !ScreenAccessibilityService.isEnabled(context)) {
                // Do not disable the Switch: a disabled Compose Switch silently ignores clicks,
                // which looks broken. Guide the owner through the required system grant instead.
                Toast.makeText(
                    context,
                    "请先在系统设置中启用「PhoneBridge 界面与操控」",
                    Toast.LENGTH_LONG
                ).show()
                context.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
            } else {
                host.appSettings.controlEnabled = checked
                controlEnabled = checked
                host.linkLog.log(if (checked) "已开启「允许电脑操控」：已配对电脑可模拟触摸和输入" else "已关闭「允许电脑操控」")
                logText = host.linkLog.text()
            }
        },
        onAddSecurityRule = { path ->
            securityRules = host.fileSecurity.add(path)
            host.linkLog.log("已添加文件安全规则：$path")
        },
        onSecurityMode = { id, action, mode ->
            securityRules = host.fileSecurity.setMode(id, action, mode)
        },
        onRemoveSecurityRule = { id ->
            securityRules = host.fileSecurity.remove(id)
        },
        onMoveSecurityRule = { id, delta ->
            securityRules = host.fileSecurity.move(id, delta)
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
            } else {
                host.appSettings.tempShareUntilMs = now + 60 * 60 * 1000L
                tempShareActive = true
                host.linkLog.log("已开启临时共享：1 小时后自动停止服务")
                if (host.statusStore.snapshot().running) reloadRoots(context) else startLinkService(
                    context
                )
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
    Security("安全"),
    Settings("设置"),
}

/**
 * Stateless home shell: every dynamic value comes from [model] / parameters. Tab selection is
 * the only local UI state; all four tabs share the same [model] so switching never re-subscribes.
 */
@Composable
fun HomeScreen(
    model: HomeModel,
    developerModel: DeveloperModel,
    roots: List<SharedRootSpec>,
    deviceName: String,
    deviceId: String,
    token: String,
    logText: String,
    auditText: String,
    pairing: PairingUiState,
    securityRules: List<FileSecurityRule>,
    controlEnabled: Boolean,
    indexEnabled: Boolean,
    tempShareActive: Boolean,
    screenAccessibilityEnabled: Boolean,
    castEnabled: Boolean,
    onMainClick: () -> Unit,
    onManageRoots: () -> Unit,
    onCopyToken: () -> Unit,
    onCopyEndpoints: () -> Unit,
    onCopyLog: (String) -> Unit,
    onCopyDiagnostics: () -> Unit,
    onDiagnosticsActiveChange: (Boolean) -> Unit,
    onRemoveRoot: (SharedRootSpec) -> Unit,
    onRevokeDevice: (String) -> Unit,
    onCastChange: (Boolean) -> Unit,
    onControlChange: (Boolean) -> Unit,
    onAddSecurityRule: (String) -> Unit,
    onSecurityMode: (String, FileSecurityAction, String) -> Unit,
    onRemoveSecurityRule: (String) -> Unit,
    onMoveSecurityRule: (String, Int) -> Unit,
    onIndexChange: (Boolean) -> Unit,
    onToggleWritable: (SharedRootSpec) -> Unit,
    onTempShare: () -> Unit,
) {
    var tab by remember { mutableStateOf(HomeTab.Overview) }
    var developerVisible by remember { mutableStateOf(false) }
    fun closeDeveloper() {
        developerVisible = false
        onDiagnosticsActiveChange(false)
    }
    Column(modifier = Modifier
        .fillMaxSize()
        .background(Pb.Bg)) {
        if (developerVisible) {
            DeveloperScreen(
                model = developerModel,
                token = token,
                deviceName = deviceName,
                deviceId = deviceId,
                protoVersion = Protocol.PROTO_VERSION,
                logText = logText,
                auditText = auditText,
                onBack = ::closeDeveloper,
                onCopyToken = onCopyToken,
                onCopyEndpoints = onCopyEndpoints,
                onCopyLog = onCopyLog,
                onCopyDiagnostics = onCopyDiagnostics,
            )
        } else {
            Box(modifier = Modifier
                .weight(1f)
                .fillMaxWidth()) {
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
                HomeTab.Security -> SecurityTab(
                    roots = roots,
                    rules = securityRules,
                        onAdd = onAddSecurityRule,
                        onSetMode = onSecurityMode,
                        onRemove = onRemoveSecurityRule,
                        onMove = onMoveSecurityRule,
                    )

                    HomeTab.Settings -> SettingsTab(
                        controlEnabled = controlEnabled,
                        indexEnabled = indexEnabled,
                        tempShareActive = tempShareActive,
                        screenAccessibilityEnabled = screenAccessibilityEnabled,
                        castEnabled = castEnabled,
                        onCastChange = onCastChange,
                        onControlChange = onControlChange,
                        onIndexChange = onIndexChange,
                        onTempShare = onTempShare,
                        onOpenDeveloper = {
                            developerVisible = true; onDiagnosticsActiveChange(true)
                        },
                    )
                }
            }
            PbBottomBar(current = tab, onSelect = { tab = it })
        }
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
private fun TabTitle(title: String, modifier: Modifier = Modifier) {
    Text(
        text = title,
        modifier = modifier,
        color = Pb.Ink,
        fontSize = 24.sp,
        fontWeight = FontWeight.Bold,
    )
}

@Composable
private fun PbBottomBar(current: HomeTab, onSelect: (HomeTab) -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(Pb.Card)
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom + WindowInsetsSides.Horizontal)),
    ) {
        Box(modifier = Modifier
            .fillMaxWidth()
            .height(1.dp)
            .background(Pb.CardBorder))
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            HomeTab.entries.forEach { item ->
                val selected = item == current
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .height(44.dp)
                        .clip(PillShape)
                        .background(if (selected) Pb.TealSoft else Color.Transparent)
                        .clickable(
                            role = Role.Tab,
                            onClickLabel = "切换到${item.label}"
                        ) { onSelect(item) },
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
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 14.dp),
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
    Box(
        modifier = modifier.clickable(
            role = Role.Button,
            onClickLabel = onClickLabel,
            onClick = onClick
        )
    ) {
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
private fun ShareTab(
    roots: List<SharedRootSpec>,
    onManageRoots: () -> Unit,
    onRemoveRoot: (SharedRootSpec) -> Unit,
    onToggleWritable: (SharedRootSpec) -> Unit,
) {
    TabColumn {
        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            TabTitle(title = "共享目录", modifier = Modifier.weight(1f))
            PbPill(
                text = "＋ 添加目录",
                background = Pb.TealSoft,
                textColor = Pb.Teal,
                onClickLabel = "管理共享目录",
                onClick = onManageRoots,
            )
        }
        PbCard(
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 16.dp),
            contentPadding = PaddingValues(12.dp),
        ) {
            if (roots.isEmpty()) {
                Text(
                    text = "还没有共享目录\n点「＋ 添加目录」开始",
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp, vertical = 18.dp),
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
            text = "可写目录默认免审批；可在安全中心按路径设置读取、写入和删除规则",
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
            TabTitle(title = "已配对电脑", modifier = Modifier.weight(1f))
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
    controlEnabled: Boolean,
    indexEnabled: Boolean,
    tempShareActive: Boolean,
    screenAccessibilityEnabled: Boolean,
    castEnabled: Boolean,
    onCastChange: (Boolean) -> Unit,
    onControlChange: (Boolean) -> Unit,
    onIndexChange: (Boolean) -> Unit,
    onTempShare: () -> Unit,
    onOpenDeveloper: () -> Unit,
) {
    TabColumn {
        TabTitle(title = "设置", modifier = Modifier.padding(bottom = 2.dp))
        AccessSection(
            controlEnabled = controlEnabled,
            indexEnabled = indexEnabled,
            tempShareActive = tempShareActive,
            screenAccessibilityEnabled = screenAccessibilityEnabled,
            castEnabled = castEnabled,
            onCastChange = onCastChange,
            onControlChange = onControlChange,
            onIndexChange = onIndexChange,
            onTempShare = onTempShare,
        )
        DeveloperEntry(onOpenDeveloper)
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
    PbCard(modifier = Modifier
        .fillMaxWidth()
        .padding(top = 18.dp)) {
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
                    text = "后台运行中",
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
    }
}

@Composable
private fun MainActionButton(
    running: Boolean,
    text: String,
    enabled: Boolean,
    onClick: () -> Unit
) {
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
                    modifier = Modifier
                        .padding(top = 18.dp)
                        .fillMaxWidth(),
                    color = Pb.Muted,
                    fontSize = 12.sp,
                    textAlign = TextAlign.Center,
                )
                Text(
                    text = request.displayCode,
                    modifier = Modifier
                        .padding(top = 4.dp)
                        .fillMaxWidth(),
                    color = Pb.Teal,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 36.sp,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = 4.sp,
                    textAlign = TextAlign.Center,
                )
                Text(
                    text = "请与电脑上显示的数字核对一致",
                    modifier = Modifier
                        .padding(top = 4.dp)
                        .fillMaxWidth(),
                    color = Pb.Muted,
                    fontSize = 12.sp,
                    textAlign = TextAlign.Center,
                )
                Text(
                    text = "允许后，对方可按权限访问共享目录；可随时解除配对。",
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
                colors = ButtonDefaults.buttonColors(
                    containerColor = Pb.Teal,
                    contentColor = Color.White
                ),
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
                    text = if (request.isRead) "允许后 2 分钟内可读取匹配路径；拒绝或超时将无法访问。" else "拒绝或超时将不会执行。",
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
    controlEnabled: Boolean,
    indexEnabled: Boolean,
    tempShareActive: Boolean,
    screenAccessibilityEnabled: Boolean,
    castEnabled: Boolean,
    onCastChange: (Boolean) -> Unit,
    onControlChange: (Boolean) -> Unit,
    onIndexChange: (Boolean) -> Unit,
    onTempShare: () -> Unit,
) {
    val context = LocalContext.current
    PbSectionTitle(
        text = "电脑访问权限",
        modifier = Modifier.padding(start = 2.dp, top = 20.dp, bottom = 8.dp),
    )
    PbCard(modifier = Modifier.fillMaxWidth(), contentPadding = PaddingValues(16.dp)) {
        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = "实时投屏",
                    color = Pb.Ink,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium
                )
                Text(
                    text = if (castEnabled) "允许 MCP 请求投屏；每次开始仍需系统授权" else "关闭后 MCP 无法请求投屏",
                    modifier = Modifier.padding(top = 2.dp),
                    color = Pb.Faint,
                    fontSize = 12.sp,
                )
            }
            Switch(checked = castEnabled, onCheckedChange = onCastChange)
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 12.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = "允许电脑操控",
                    color = Pb.Ink,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium
                )
                Text(
                    text = if (screenAccessibilityEnabled) {
                        "电脑可点击、滑动和输入"
                    } else {
                        "开启无障碍服务后，电脑可点击、滑动和输入"
                    },
                    modifier = Modifier.padding(top = 2.dp),
                    color = Pb.Faint,
                    fontSize = 12.sp,
                )
            }
            Switch(checked = controlEnabled, onCheckedChange = onControlChange)
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = "文件搜索加速",
                    color = Pb.Ink,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium
                )
                Text(
                    text = "加快文件搜索和最近文件查询",
                    modifier = Modifier.padding(top = 2.dp),
                    color = Pb.Faint,
                    fontSize = 12.sp,
                )
            }
            Switch(checked = indexEnabled, onCheckedChange = onIndexChange)
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = "临时共享",
                    color = Pb.Ink,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium
                )
                Text(
                    text = "共享 1 小时，到期自动停止",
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
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = "界面快照",
                    color = Pb.Ink,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium
                )
                Text(
                    text = if (screenAccessibilityEnabled) {
                        "电脑可查看屏幕截图和界面内容"
                    } else {
                        "开启无障碍服务后，电脑可查看屏幕截图和界面内容"
                    },
                    modifier = Modifier.padding(top = 2.dp),
                    color = Pb.Faint,
                    fontSize = 12.sp,
                )
            }
            PbPill(
                text = if (screenAccessibilityEnabled) "已开启" else "去开启",
                background = if (screenAccessibilityEnabled) Pb.TealSoft else Pb.StopBg,
                textColor = if (screenAccessibilityEnabled) Pb.Teal else Pb.Ink,
                onClickLabel = "打开系统无障碍设置",
                onClick = {
                    context.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
                },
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
                    text = "解除后，「${target.name}」将无法访问这台手机。",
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
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 16.dp),
        contentPadding = PaddingValues(12.dp),
    ) {
        if (devices.isEmpty()) {
            Text(
                text = "还没有配对电脑\n电脑发起配对后，在这里确认即可",
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 16.dp),
                color = Pb.Muted,
                fontSize = 13.sp,
                lineHeight = 20.sp,
                textAlign = TextAlign.Center,
            )
        } else {
            devices.forEach { device ->
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 6.dp, top = 6.dp, bottom = 6.dp),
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
                            text = "${platformLabel(device.platform)} · 配对于 ${
                                formatPairedDate(
                                    device.pairedAtMs
                                )
                            }",
                            modifier = Modifier.padding(top = 1.dp),
                            color = Pb.Muted,
                            fontSize = 12.sp,
                        )
                    }
                    Text(
                        text = "解除",
                        modifier = Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .clickable(
                                role = Role.Button,
                                onClickLabel = "解除配对 ${device.name}"
                            ) {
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
private fun SharedRootRow(
    spec: SharedRootSpec,
    onRemove: () -> Unit,
    onToggleWritable: () -> Unit
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 6.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        FolderIcon()
        Column(
            modifier = Modifier
                .weight(1f)
                .padding(start = 12.dp),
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
                .clickable(
                    role = Role.Button,
                    onClickLabel = "移除 ${spec.name}",
                    onClick = onRemove
                )
                .padding(10.dp),
            color = Pb.Faint,
            fontSize = 12.sp,
        )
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
    copyText(context, token, "令牌已复制", showToast = Build.VERSION.SDK_INT < 33)
}

private fun copyText(context: Context, text: String, message: String, showToast: Boolean = true) {
    val cm = context.getSystemService(ClipboardManager::class.java)
    cm?.setPrimaryClip(ClipData.newPlainText("PhoneBridge", text))
    if (showToast) Toast.makeText(context, message, Toast.LENGTH_SHORT).show()
}

private fun removeRoot(
    host: LinkHost,
    resolver: ContentResolver,
    spec: SharedRootSpec,
    onRootsChanged: (List<SharedRootSpec>) -> Unit,
    onReload: () -> Unit,
) {
    val roots = host.shareStore.loadRoots(resolver)
    val removed = roots.removeAll { it.treeUri == spec.treeUri && it.docId == spec.docId }
    if (!removed) return
    host.shareStore.saveRoots(roots)
    host.linkLog.log("已移除共享目录：${spec.name}")
    onRootsChanged(host.shareStore.loadRoots(resolver))
    if (host.statusStore.snapshot().running) onReload()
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
                spec.treeUri.toUri(),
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
