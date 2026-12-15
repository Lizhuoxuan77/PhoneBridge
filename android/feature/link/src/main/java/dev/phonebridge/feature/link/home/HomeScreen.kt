package dev.phonebridge.feature.link.home

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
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
import dev.phonebridge.feature.link.kit.FolderIcon
import dev.phonebridge.feature.link.picker.DirectoryPickerActivity
import dev.phonebridge.runtime.LinkCommand
import dev.phonebridge.runtime.LinkStatus
import dev.phonebridge.runtime.Net
import dev.phonebridge.runtime.PermissionGate
import dev.phonebridge.service.LinkHost
import dev.phonebridge.service.LinkService
import dev.phonebridge.storage.SharedRootSpec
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

    DisposableEffect(lifecycleOwner) {
        val listener: (LinkStatus) -> Unit = { status = it }
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START -> {
                    started = true
                    host.statusStore.addListener(listener)
                    status = host.statusStore.snapshot()
                    roots = host.shareStore.loadRoots(resolver)
                    p2pEnabled = host.appSettings.p2pEnabled
                    logText = host.linkLog.text()
                }
                Lifecycle.Event.ON_STOP -> {
                    started = false
                    host.statusStore.removeListener(listener)
                }
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            host.statusStore.removeListener(listener)
        }
    }

    // Only the log box needs a light periodic refresh (transports log without publishing status).
    LaunchedEffect(started) {
        while (started) {
            logText = host.linkLog.text()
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

    HomeScreen(
        model = model,
        roots = roots,
        token = token,
        p2pEnabled = p2pEnabled,
        logText = logText,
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
    )
}

/** Stateless home screen: every dynamic value comes from [model] / parameters. */
@Composable
fun HomeScreen(
    model: HomeModel,
    roots: List<SharedRootSpec>,
    token: String,
    p2pEnabled: Boolean,
    logText: String,
    onMainClick: () -> Unit,
    onManageRoots: () -> Unit,
    onCopyToken: () -> Unit,
    onRemoveRoot: (SharedRootSpec) -> Unit,
    onP2pChange: (Boolean) -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Pb.Bg)
            .windowInsetsPadding(WindowInsets.safeDrawing)
            .verticalScroll(rememberScrollState())
            .padding(start = 20.dp, top = 14.dp, end = 20.dp, bottom = 28.dp),
    ) {
        Header(model)
        StatusCard(model, onMainClick)
        ConnectionCard(model, token, onCopyToken)
        SharedRootsSection(roots, onManageRoots, onRemoveRoot)
        TransportSection(model, p2pEnabled, onP2pChange)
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
private fun ConnectionCard(model: HomeModel, token: String, onCopyToken: () -> Unit) {
    PbSectionTitle(
        text = "连接信息",
        modifier = Modifier.padding(start = 2.dp, top = 20.dp, bottom = 8.dp),
    )
    PbCard(modifier = Modifier.fillMaxWidth()) {
        Text(
            text = "电脑端地址（phonebridge-mcp 的 PHONEBRIDGE_URL，自动发现不到时手动填写）",
            color = Pb.Muted,
            fontSize = 12.sp,
        )
        PbCodeSurface(modifier = Modifier.fillMaxWidth().padding(top = 8.dp)) {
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
        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 16.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = "访问令牌（phonebridge-mcp 的 PHONEBRIDGE_TOKEN）",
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
    }
}

@Composable
private fun SharedRootsSection(
    roots: List<SharedRootSpec>,
    onManageRoots: () -> Unit,
    onRemoveRoot: (SharedRootSpec) -> Unit,
) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(start = 2.dp, top = 20.dp, end = 2.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        PbSectionTitle(text = "共享目录", modifier = Modifier.weight(1f))
        PbPill(
            text = "＋ 添加目录",
            background = Pb.TealSoft,
            textColor = Pb.Teal,
            onClickLabel = "管理共享目录",
            onClick = onManageRoots,
        )
    }
    PbCard(modifier = Modifier.fillMaxWidth(), contentPadding = PaddingValues(12.dp)) {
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
                SharedRootRow(spec = spec, onRemove = { onRemoveRoot(spec) })
            }
        }
    }
}

@Composable
private fun SharedRootRow(spec: SharedRootSpec, onRemove: () -> Unit) {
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
    PbSectionTitle(
        text = "运行日志",
        modifier = Modifier.padding(start = 2.dp, top = 20.dp, bottom = 8.dp),
    )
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
