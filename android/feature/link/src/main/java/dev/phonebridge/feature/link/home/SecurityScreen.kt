package dev.phonebridge.feature.link.home

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.phonebridge.feature.link.kit.Pb
import dev.phonebridge.feature.link.kit.PbCard
import dev.phonebridge.protocol.FileSecurityAction
import dev.phonebridge.protocol.FileSecurityRule
import dev.phonebridge.protocol.FileSecurityRules
import dev.phonebridge.storage.SharedRootSpec

@Composable
internal fun SecurityTab(
    roots: List<SharedRootSpec>,
    rules: List<FileSecurityRule>,
    onAdd: (String) -> Unit,
    onSetMode: (String, FileSecurityAction, String) -> Unit,
    onRemove: (String) -> Unit,
    onMove: (String, Int) -> Unit,
) {
    var path by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var pickerVisible by remember { mutableStateOf(false) }
    val resolver = LocalContext.current.contentResolver

    if (pickerVisible) {
        SecurityPathPickerDialog(
            resolver = resolver,
            roots = roots,
            onDismiss = { pickerVisible = false },
            onSelect = { selected -> path = selected; error = null },
        )
    }

    Column(
        modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState())
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))
            .padding(start = 20.dp, top = 14.dp, end = 20.dp, bottom = 28.dp),
    ) {
        Text("安全中心", color = Pb.Ink, fontSize = 26.sp, fontWeight = FontWeight.Bold)
        Text(
            "按路径管理电脑对手机文件的访问",
            color = Pb.Muted, fontSize = 13.sp, modifier = Modifier.padding(top = 4.dp),
        )

        PbCard(modifier = Modifier.fillMaxWidth().padding(top = 18.dp), contentPadding = PaddingValues(16.dp)) {
            Text("新建文件规则", color = Pb.Ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            Text(
                "选择共享目录中的文件或文件夹，也可以直接输入虚拟路径。",
                color = Pb.Faint, fontSize = 12.sp, lineHeight = 17.sp, modifier = Modifier.padding(top = 4.dp),
            )
            OutlinedTextField(
                value = path,
                onValueChange = { path = it; error = null },
                modifier = Modifier.fillMaxWidth().padding(top = 14.dp),
                placeholder = { Text("例如：/downloads/private", fontSize = 13.sp) },
                singleLine = true,
                isError = error != null,
                shape = RoundedCornerShape(12.dp),
            )
            if (error != null) {
                Text(error!!, color = Pb.DangerText, fontSize = 12.sp, modifier = Modifier.padding(top = 4.dp))
            }
            Row(
                modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                OutlinedButton(
                    onClick = { pickerVisible = true },
                    enabled = roots.isNotEmpty(),
                    modifier = Modifier.weight(1f),
                    contentPadding = PaddingValues(vertical = 12.dp),
                ) { Text("选择目录 / 文件") }
                Button(
                    onClick = {
                        try {
                            onAdd(FileSecurityRules.normalizePath(path))
                            path = ""
                            error = null
                        } catch (e: Exception) {
                            error = "请输入合法的共享虚拟路径"
                        }
                    },
                    enabled = path.isNotBlank() && rules.size < 100,
                    modifier = Modifier.weight(1f),
                    contentPadding = PaddingValues(vertical = 12.dp),
                ) { Text("添加规则") }
            }
            if (roots.isEmpty()) {
                Text(
                    "请先在「共享」页添加目录，之后即可浏览选择。",
                    color = Pb.Faint, fontSize = 11.sp, modifier = Modifier.padding(top = 8.dp),
                )
            }
        }

        Column(
            modifier = Modifier.fillMaxWidth().padding(top = 12.dp)
                .clip(RoundedCornerShape(14.dp)).background(Pb.TealSoft).padding(14.dp),
        ) {
            Text("默认策略", color = Pb.Teal, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
            Text(
                "可写目录免审批，只读目录不可写。新规则三项均为「询问」，未命中时沿用目录权限。",
                color = Pb.Body, fontSize = 12.sp, lineHeight = 18.sp, modifier = Modifier.padding(top = 4.dp),
            )
        }

        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 22.dp, bottom = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text("规则优先级", color = Pb.Ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                Text("从上到下，首条命中后停止", color = Pb.Faint, fontSize = 11.sp)
            }
            Text("${rules.size} / 100", color = Pb.Muted, fontSize = 12.sp)
        }

        if (rules.isEmpty()) {
            Column(
                modifier = Modifier.fillMaxWidth().padding(top = 12.dp)
                    .clip(RoundedCornerShape(18.dp)).background(Pb.Card).padding(24.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Text("还没有文件规则", color = Pb.Ink, fontSize = 15.sp, fontWeight = FontWeight.Medium)
                Text(
                    "从上方选择需要保护的目录或文件，\n为它单独设置读取、写入和删除权限。",
                    color = Pb.Faint, fontSize = 12.sp, lineHeight = 19.sp,
                    textAlign = TextAlign.Center, modifier = Modifier.padding(top = 8.dp),
                )
            }
        }

        rules.forEachIndexed { index, rule ->
            PbCard(modifier = Modifier.fillMaxWidth().padding(top = 12.dp), contentPadding = PaddingValues(16.dp)) {
                Row(verticalAlignment = Alignment.Top) {
                    Text(
                        "%02d".format(index + 1),
                        modifier = Modifier.clip(RoundedCornerShape(8.dp)).background(Pb.Bg)
                            .padding(horizontal = 8.dp, vertical = 5.dp),
                        color = Pb.Muted, fontSize = 11.sp, fontFamily = FontFamily.Monospace,
                    )
                    Text(
                        rule.path,
                        modifier = Modifier.weight(1f).padding(start = 10.dp),
                        color = Pb.Ink, fontSize = 14.sp, lineHeight = 19.sp,
                        fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Medium,
                    )
                }
                Row(
                    modifier = Modifier.fillMaxWidth().padding(top = 14.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    SecurityModePicker("读取", rule.read, Modifier.weight(1f)) {
                        onSetMode(rule.id, FileSecurityAction.READ, it)
                    }
                    SecurityModePicker("写入", rule.write, Modifier.weight(1f)) {
                        onSetMode(rule.id, FileSecurityAction.WRITE, it)
                    }
                    SecurityModePicker("删除", rule.delete, Modifier.weight(1f)) {
                        onSetMode(rule.id, FileSecurityAction.DELETE, it)
                    }
                }
                Row(
                    modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
                    horizontalArrangement = Arrangement.End,
                ) {
                    TextButton(onClick = { onMove(rule.id, -1) }, enabled = index > 0) { Text("上移") }
                    TextButton(onClick = { onMove(rule.id, 1) }, enabled = index < rules.lastIndex) { Text("下移") }
                    TextButton(onClick = { onRemove(rule.id) }) { Text("删除规则", color = Pb.DangerText) }
                }
            }
        }
    }
}

@Composable
private fun SecurityModePicker(
    label: String,
    value: String,
    modifier: Modifier = Modifier,
    onChange: (String) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    val color = when (value) { "allow" -> Pb.Teal; "ask" -> Pb.RunText; else -> Pb.DangerText }
    Box(modifier) {
        Row(
            modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(Pb.Bg)
                .clickable { expanded = true }.padding(horizontal = 10.dp, vertical = 11.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(label, color = Pb.Muted, fontSize = 12.sp, modifier = Modifier.weight(1f))
            Text(
                when (value) { "allow" -> "允许"; "ask" -> "询问"; else -> "禁止" },
                color = color, fontSize = 12.sp, fontWeight = FontWeight.SemiBold,
            )
            Text("⌄", color = Pb.Muted, modifier = Modifier.padding(start = 4.dp))
        }
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            listOf("allow" to "允许", "ask" to "询问", "deny" to "禁止").forEach { (mode, text) ->
                DropdownMenuItem(text = { Text(text) }, onClick = { onChange(mode); expanded = false })
            }
        }
    }
}
