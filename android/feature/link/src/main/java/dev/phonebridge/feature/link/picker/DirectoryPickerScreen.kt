package dev.phonebridge.feature.link.picker

import android.app.Activity
import android.content.Intent
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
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
import dev.phonebridge.feature.link.kit.FolderIcon
import dev.phonebridge.feature.link.kit.Pb
import dev.phonebridge.feature.link.kit.PbCard
import dev.phonebridge.feature.link.kit.PbPill
import dev.phonebridge.protocol.fs.FsNode

/**
 * Stateful entry of the directory picker: owns the SAF folder-picker launcher (ACTION_OPEN_DOCUMENT_TREE),
 * predictive back, and the first-run auto-launch. Rendering lives in the stateless [DirectoryPickerScreen].
 */
@Composable
fun DirectoryPickerRoute(
    state: DirectoryPickerState,
    onCancel: () -> Unit,
    onSaved: (dropped: Int) -> Unit,
) {
    val context = LocalContext.current

    val treeLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        if (result.resultCode != Activity.RESULT_OK) return@rememberLauncherForActivityResult
        val uri = result.data?.data ?: return@rememberLauncherForActivityResult
        val withWrite = runCatching {
            context.contentResolver.takePersistableUriPermission(
                uri,
                Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
            )
        }
        if (withWrite.isFailure) {
            runCatching {
                context.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }.onFailure { state.toast("无法持久化存储位置授权：${it.message}") }
        }
        state.addTree(uri.toString())
    }

    fun pickTree() {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
            addFlags(
                Intent.FLAG_GRANT_READ_URI_PERMISSION or
                    Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
                    Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION,
            )
        }
        try {
            @Suppress("DEPRECATION")
            treeLauncher.launch(intent)
        } catch (e: Exception) {
            state.toast("没有可用的文件选择器：${e.message}")
        }
    }

    // Back gesture / button goes up one directory first, then closes the screen.
    BackHandler { if (!state.handleBack()) onCancel() }

    LaunchedEffect(Unit) {
        when {
            // First run: go straight to the system folder picker to grant a storage location.
            state.locations.isEmpty() && state.curTree == null -> pickTree()
            state.curTree == null && state.locations.isNotEmpty() -> state.openTree(state.locations[0])
        }
    }

    DirectoryPickerScreen(
        state = state,
        onCancel = onCancel,
        onDone = { onSaved(state.save()) },
        onPickTree = { pickTree() },
    )
}

/** Stateless picker screen: everything it shows comes from [state]. */
@Composable
fun DirectoryPickerScreen(
    state: DirectoryPickerState,
    onCancel: () -> Unit,
    onDone: () -> Unit,
    onPickTree: () -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Pb.Bg)
            .windowInsetsPadding(WindowInsets.safeDrawing),
    ) {
        Toolbar(onCancel = onCancel, onDone = onDone)
        Text(
            text = "点目录进入下一级，点右侧圆圈勾选；可同时勾选多个目录",
            modifier = Modifier.padding(horizontal = 20.dp),
            color = Pb.Muted,
            fontSize = 12.sp,
        )
        LocationBar(state, onPickTree)
        PathBar(state)
        DirectoryCard(
            state = state,
            onPickTree = onPickTree,
            modifier = Modifier.weight(1f).padding(start = 20.dp, end = 20.dp, top = 12.dp),
        )
        Summary(state)
    }
}

@Composable
private fun Toolbar(onCancel: () -> Unit, onDone: () -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(start = 10.dp, top = 8.dp, end = 16.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = "取消",
            modifier = Modifier
                .clip(RoundedCornerShape(8.dp))
                .clickable(role = Role.Button, onClickLabel = "取消", onClick = onCancel)
                .padding(10.dp),
            color = Pb.Muted,
            fontSize = 14.sp,
        )
        Text(
            text = "选择共享目录",
            modifier = Modifier.weight(1f),
            color = Pb.Ink,
            fontSize = 17.sp,
            fontWeight = FontWeight.Bold,
            textAlign = TextAlign.Center,
        )
        PbPill(
            text = "完成",
            background = Pb.Teal,
            textColor = Color.White,
            fontSize = 13.sp,
            fontWeight = FontWeight.Bold,
            paddingH = 18.dp,
            paddingV = 8.dp,
            onClickLabel = "保存共享目录",
            onClick = onDone,
        )
    }
}

@Composable
private fun LocationBar(state: DirectoryPickerState, onPickTree: () -> Unit) {
    LazyRow(
        modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
        contentPadding = PaddingValues(horizontal = 20.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        items(state.locations, key = { it }) { tree ->
            val active = tree == state.curTree
            PbPill(
                text = state.locationNames[tree] ?: "存储位置",
                background = if (active) Pb.TealSoft else Pb.StopBg,
                textColor = if (active) Pb.Teal else Pb.Body,
                fontSize = 13.sp,
                fontWeight = if (active) FontWeight.Medium else FontWeight.Normal,
                paddingH = 14.dp,
                paddingV = 7.dp,
                onClickLabel = "切换到存储位置",
                onClick = { if (tree != state.curTree) state.openTree(tree) },
            )
        }
        item(key = "__add_location__") {
            PbPill(
                text = "＋ 添加位置",
                background = Pb.TealSoft,
                textColor = Pb.Teal,
                fontSize = 13.sp,
                paddingH = 14.dp,
                paddingV = 7.dp,
                onClickLabel = "添加存储位置",
                onClick = onPickTree,
            )
        }
    }
}

@Composable
private fun PathBar(state: DirectoryPickerState) {
    val canGoUp = state.stack.size > 1
    val goUp: (() -> Unit)? = if (canGoUp) ({ state.goUp() }) else null
    Row(
        modifier = Modifier.fillMaxWidth().padding(start = 20.dp, top = 14.dp, end = 20.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        PbPill(
            text = "↑ 上一级",
            background = Pb.TealSoft,
            textColor = Pb.Teal,
            modifier = Modifier.alpha(if (canGoUp) 1f else 0f),
            onClickLabel = "上一级",
            onClick = goUp,
        )
        Text(
            text = if (state.curTree == null || state.stack.isEmpty()) {
                "尚未选择存储位置"
            } else {
                state.stack.joinToString(" › ") { it.name }
            },
            modifier = Modifier.weight(1f).padding(start = 12.dp),
            color = Pb.Body,
            fontFamily = FontFamily.Monospace,
            fontSize = 12.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun DirectoryCard(
    state: DirectoryPickerState,
    onPickTree: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val tree = state.curTree
    val step = state.currentStep
    PbCard(modifier = modifier.fillMaxWidth(), contentPadding = PaddingValues(8.dp)) {
        if (tree != null && step != null) {
            CurrentDirRow(
                name = step.name,
                checked = state.currentSelected,
                onToggle = { state.setCurrentSelected(!state.currentSelected) },
            )
        }
        Box(
            modifier = Modifier
                .padding(horizontal = 10.dp)
                .fillMaxWidth()
                .height(1.dp)
                .background(Pb.Divider),
        )
        when {
            tree == null -> EmptyLocationsBox(
                onPickTree = onPickTree,
                modifier = Modifier.fillMaxWidth().weight(1f),
            )
            state.rows.isEmpty() -> {
                if (state.stack.isNotEmpty()) {
                    Box(
                        modifier = Modifier.fillMaxWidth().weight(1f).padding(24.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = "这个目录下没有子目录\n可以勾选上方的「当前目录」",
                            color = Pb.Muted,
                            fontSize = 13.sp,
                            lineHeight = 20.sp,
                            textAlign = TextAlign.Center,
                        )
                    }
                } else {
                    Spacer(Modifier.weight(1f))
                }
            }
            else -> LazyColumn(
                modifier = Modifier.fillMaxWidth().weight(1f),
                contentPadding = PaddingValues(bottom = 6.dp),
            ) {
                items(state.rows, key = { it.docId }) { node ->
                    DirRow(
                        node = node,
                        checked = state.isSelected(tree, node.docId),
                        onEnter = { state.enterDir(node) },
                        onCheckedChange = { checked -> state.setRowSelected(tree, node, checked) },
                    )
                }
            }
        }
    }
}

@Composable
private fun CurrentDirRow(name: String, checked: Boolean, onToggle: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .clickable(role = Role.Checkbox, onClickLabel = "勾选当前目录", onClick = onToggle)
            .padding(start = 10.dp, top = 8.dp, end = 2.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        FolderIcon()
        Column(modifier = Modifier.weight(1f).padding(start = 12.dp)) {
            Text(text = "当前目录", color = Pb.Faint, fontSize = 11.sp)
            Text(
                text = name,
                color = Pb.Ink,
                fontSize = 15.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Checkbox(checked = checked, onCheckedChange = { onToggle() })
    }
}

@Composable
private fun DirRow(
    node: FsNode,
    checked: Boolean,
    onEnter: () -> Unit,
    onCheckedChange: (Boolean) -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .clickable(role = Role.Button, onClickLabel = "进入 ${node.name}", onClick = onEnter)
            .padding(start = 12.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        FolderIcon()
        Text(
            text = node.name,
            modifier = Modifier.weight(1f).padding(start = 12.dp),
            color = Pb.Ink,
            fontSize = 15.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Checkbox(checked = checked, onCheckedChange = onCheckedChange)
    }
}

@Composable
private fun EmptyLocationsBox(onPickTree: () -> Unit, modifier: Modifier = Modifier) {
    Column(
        modifier = modifier.padding(24.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(
            text = "还没有可浏览的存储位置",
            color = Pb.InkSoft,
            fontSize = 15.sp,
            fontWeight = FontWeight.Medium,
        )
        Text(
            text = "先授权一个存储位置（内部存储或 SD 卡），之后就能浏览并多选里面的目录",
            modifier = Modifier.padding(top = 6.dp),
            color = Pb.Muted,
            fontSize = 12.sp,
            lineHeight = 18.sp,
            textAlign = TextAlign.Center,
        )
        PbPill(
            text = "选择存储位置",
            background = Pb.Teal,
            textColor = Color.White,
            modifier = Modifier.padding(top = 16.dp),
            fontSize = 13.sp,
            fontWeight = FontWeight.Bold,
            paddingH = 20.dp,
            paddingV = 10.dp,
            onClickLabel = "选择存储位置",
            onClick = onPickTree,
        )
    }
}

@Composable
private fun Summary(state: DirectoryPickerState) {
    Text(
        text = if (state.selected.isEmpty()) {
            "已选 0 个目录 · 点右侧圆圈勾选，可多选"
        } else {
            "已选 ${state.selected.size} 个目录 · 点右上角「完成」保存"
        },
        modifier = Modifier.fillMaxWidth().padding(start = 20.dp, top = 10.dp, end = 20.dp, bottom = 14.dp),
        color = Pb.Body,
        fontSize = 13.sp,
    )
}
