package dev.phonebridge.feature.link.home

import android.content.ContentResolver
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.phonebridge.feature.link.kit.Pb
import dev.phonebridge.protocol.fs.FsNode
import dev.phonebridge.protocol.fs.ServedRoot
import dev.phonebridge.storage.ServedRoots
import dev.phonebridge.storage.SharedRootSpec
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Browse only roots already granted by the owner; never asks for new storage access. */
@Composable
internal fun SecurityPathPickerDialog(
    resolver: ContentResolver,
    roots: List<SharedRootSpec>,
    onDismiss: () -> Unit,
    onSelect: (String) -> Unit,
) {
    var served by remember { mutableStateOf<List<ServedRoot>>(emptyList()) }
    var rootError by remember { mutableStateOf<String?>(null) }
    var loadingRoots by remember { mutableStateOf(true) }
    var current by remember { mutableStateOf<ServedRoot?>(null) }
    var segments by remember { mutableStateOf<List<String>>(emptyList()) }
    var children by remember { mutableStateOf<List<FsNode>>(emptyList()) }
    var browsing by remember { mutableStateOf(false) }
    var browseError by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(roots) {
        loadingRoots = true
        val result = withContext(Dispatchers.IO) { runCatching { ServedRoots.open(resolver, roots) } }
        served = result.getOrNull()?.roots.orEmpty()
        rootError = result.exceptionOrNull()?.message
            ?: result.getOrNull()?.skipped?.firstOrNull()?.let { "「${it.spec.name}」无法访问：${it.reason}" }
        loadingRoots = false
    }
    LaunchedEffect(current, segments) {
        val root = current ?: return@LaunchedEffect
        browsing = true
        browseError = null
        val result = withContext(Dispatchers.IO) {
            runCatching {
                val dir = if (segments.isEmpty()) root.fs.rootNode() else root.fs.resolve(segments)
                    ?: error("目录不存在")
                root.fs.children(dir.docId)
                    .filter { it.name != ".phonebridge-trash" }
                    .sortedWith(compareByDescending<FsNode> { it.isDir }.thenBy { it.name.lowercase() })
            }
        }
        children = result.getOrDefault(emptyList())
        browseError = result.exceptionOrNull()?.message ?: "无法读取目录"
        browsing = false
    }

    val virtualPath = current?.let { root -> "/" + listOf(root.alias).plus(segments).joinToString("/") }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(
                if (current == null) "选择共享目录" else "选择目录或文件",
                color = Pb.Ink, fontSize = 19.sp, fontWeight = FontWeight.Bold,
            )
        },
        text = {
            Column(modifier = Modifier.fillMaxWidth().height(500.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (current != null) {
                        TextButton(onClick = {
                            if (segments.isNotEmpty()) segments = segments.dropLast(1)
                            else current = null
                        }) { Text("返回") }
                    }
                    Text(
                        virtualPath ?: "仅显示已授权共享目录",
                        modifier = Modifier.weight(1f),
                        color = Pb.Muted, fontSize = 12.sp, fontFamily = FontFamily.Monospace,
                        maxLines = 2, overflow = TextOverflow.Ellipsis,
                    )
                }
                HorizontalDivider(color = Pb.CardBorder)
                when {
                    loadingRoots -> PickerLoading("正在打开共享目录…")
                    current == null && rootError != null && served.isEmpty() ->
                        PickerMessage(rootError ?: "共享目录不可用")
                    current == null && served.isEmpty() -> PickerMessage("请先在「共享」页添加目录")
                    current == null -> LazyColumn(modifier = Modifier.fillMaxWidth().weight(1f)) {
                        items(served, key = { it.alias }) { root ->
                            PickerRow(root.name, "/${root.alias}", "目录") {
                                current = root
                                segments = emptyList()
                            }
                        }
                    }
                    else -> LazyColumn(modifier = Modifier.fillMaxWidth().weight(1f)) {
                        if (browsing) item { PickerLoading("正在读取…") }
                        if (browseError != null) item { PickerMessage(browseError!!) }
                        if (!browsing && browseError == null && children.isEmpty()) {
                            item { PickerMessage("空目录，可直接选择当前目录") }
                        }
                        items(children, key = { it.docId }) { node ->
                            PickerRow(node.name, if (node.isDir) "文件夹" else "文件", if (node.isDir) "进入" else "选择") {
                                if (node.isDir) segments = segments + node.name
                                else {
                                    onSelect("/${listOf(current!!.alias).plus(segments + node.name).joinToString("/")}")
                                    onDismiss()
                                }
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(
                enabled = current != null,
                onClick = {
                    if (virtualPath != null) {
                        onSelect(virtualPath)
                        onDismiss()
                    }
                },
            ) { Text("选择当前目录") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )
}

@Composable
private fun PickerRow(title: String, subtitle: String, action: String, onClick: () -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth().clickable(onClick = onClick).padding(vertical = 13.dp, horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(modifier = Modifier.weight(1f)) {
            Text(title, color = Pb.Ink, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(subtitle, color = Pb.Faint, fontSize = 11.sp, modifier = Modifier.padding(top = 2.dp))
        }
        Text(action, color = Pb.Teal, fontSize = 12.sp, fontWeight = FontWeight.Medium)
    }
}

@Composable
private fun PickerLoading(text: String) {
    Row(modifier = Modifier.fillMaxWidth().padding(28.dp), horizontalArrangement = Arrangement.Center) {
        CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp)
        Text(text, color = Pb.Muted, fontSize = 13.sp, modifier = Modifier.padding(start = 10.dp))
    }
}

@Composable
private fun PickerMessage(text: String) {
    Text(text, color = Pb.Muted, fontSize = 13.sp, lineHeight = 19.sp,
        modifier = Modifier.fillMaxWidth().padding(24.dp))
}
