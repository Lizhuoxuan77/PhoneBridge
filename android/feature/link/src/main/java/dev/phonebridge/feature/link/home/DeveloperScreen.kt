package dev.phonebridge.feature.link.home

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.phonebridge.feature.link.kit.Pb
import dev.phonebridge.feature.link.kit.PbCard
import dev.phonebridge.feature.link.kit.PbCodeSurface
import dev.phonebridge.feature.link.kit.PbPill
import dev.phonebridge.feature.link.kit.PbSectionTitle
import dev.phonebridge.feature.link.kit.PillShape

@Composable
fun DeveloperEntry(onClick: () -> Unit) {
    PbSectionTitle(text = "更多", modifier = Modifier.padding(start = 2.dp, top = 20.dp, bottom = 8.dp))
    PbCard(
        modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(18.dp)).clickable(onClickLabel = "打开开发者选项", onClick = onClick),
        contentPadding = PaddingValues(16.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(modifier = Modifier.weight(1f)) {
                Text(text = "开发者选项", color = Pb.Ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                Text(
                    text = "连接状态、手动配置与诊断日志",
                    modifier = Modifier.padding(top = 2.dp),
                    color = Pb.Faint,
                    fontSize = 12.sp,
                )
            }
            Text(text = "›", color = Pb.Muted, fontSize = 24.sp)
        }
    }
}

@Composable
fun DeveloperScreen(
    model: DeveloperModel,
    token: String,
    deviceName: String,
    deviceId: String,
    protoVersion: String,
    logText: String,
    auditText: String,
    onBack: () -> Unit,
    onCopyToken: () -> Unit,
    onCopyEndpoints: () -> Unit,
    onCopyLog: (String) -> Unit,
    onCopyDiagnostics: () -> Unit,
) {
    BackHandler(onBack = onBack)
    var showToken by remember { mutableStateOf(false) }
    var logTab by remember { mutableIntStateOf(0) }
    val visibleLog = if (logTab == 0) logText else auditText

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Pb.Bg)
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal)),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(start = 12.dp, top = 10.dp, end = 20.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = "‹",
                modifier = Modifier.clip(PillShape).clickable(onClickLabel = "返回设置", onClick = onBack).padding(horizontal = 14.dp, vertical = 2.dp),
                color = Pb.Teal,
                fontSize = 30.sp,
            )
            Text(text = "开发者选项", color = Pb.Ink, fontSize = 24.sp, fontWeight = FontWeight.Bold)
        }
        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(start = 20.dp, end = 20.dp, bottom = 24.dp),
        ) {
            PbSectionTitle(text = "运行状态", modifier = Modifier.padding(start = 2.dp, top = 8.dp, bottom = 8.dp))
            PbCard(modifier = Modifier.fillMaxWidth(), contentPadding = PaddingValues(16.dp)) {
                Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(text = model.serviceText, color = Pb.Ink, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                        Text(text = model.serviceDetail, modifier = Modifier.padding(top = 3.dp), color = Pb.Muted, fontSize = 12.sp)
                    }
                    Text(text = model.keepAliveText, color = Pb.Faint, fontSize = 11.sp)
                }
            }

            PbSectionTitle(text = "链路状态", modifier = Modifier.padding(start = 2.dp, top = 20.dp, bottom = 8.dp))
            PbCard(modifier = Modifier.fillMaxWidth(), contentPadding = PaddingValues(16.dp)) {
                model.components.forEachIndexed { index, item ->
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(top = if (index == 0) 0.dp else 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(text = item.name, color = Pb.Ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                            Text(text = item.role, modifier = Modifier.padding(top = 2.dp), color = Pb.Faint, fontSize = 12.sp)
                        }
                        PbPill(
                            text = item.state,
                            background = toneBackground(item.tone),
                            textColor = toneColor(item.tone),
                            fontSize = 11.sp,
                            paddingH = 10.dp,
                            paddingV = 4.dp,
                        )
                    }
                }
            }

            PbSectionTitle(text = "可用连接地址", modifier = Modifier.padding(start = 2.dp, top = 20.dp, bottom = 8.dp))
            PbCard(modifier = Modifier.fillMaxWidth(), contentPadding = PaddingValues(16.dp)) {
                Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        text = "电脑会自动选择可用链路",
                        modifier = Modifier.weight(1f),
                        color = Pb.Faint,
                        fontSize = 12.sp,
                    )
                    PbPill(text = "复制地址", background = Pb.TealSoft, textColor = Pb.Teal, onClick = onCopyEndpoints)
                }
                PbCodeSurface(modifier = Modifier.fillMaxWidth().padding(top = 10.dp)) {
                    SelectionContainer {
                        Text(
                            text = model.endpointsText,
                            modifier = Modifier.padding(14.dp),
                            color = Pb.CodeText,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 12.sp,
                            lineHeight = 19.sp,
                        )
                    }
                }
            }

            PbSectionTitle(text = "手动连接与设备", modifier = Modifier.padding(start = 2.dp, top = 20.dp, bottom = 8.dp))
            PbCard(modifier = Modifier.fillMaxWidth(), contentPadding = PaddingValues(16.dp)) {
                Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(text = "访问令牌", modifier = Modifier.weight(1f), color = Pb.Muted, fontSize = 12.sp)
                    PbPill(
                        text = if (showToken) "隐藏" else "显示",
                        background = Pb.StopBg,
                        textColor = Pb.StopText,
                        onClick = { showToken = !showToken },
                    )
                    PbPill(
                        text = "复制",
                        modifier = Modifier.padding(start = 8.dp),
                        background = Pb.TealSoft,
                        textColor = Pb.Teal,
                        onClick = onCopyToken,
                    )
                }
                PbCodeSurface(modifier = Modifier.fillMaxWidth().padding(top = 8.dp)) {
                    Text(
                        text = if (showToken) token else "••••••••••••••••",
                        modifier = Modifier.padding(14.dp),
                        color = Pb.CodeText,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 14.sp,
                    )
                }
                Text(text = "设备：$deviceName", modifier = Modifier.padding(top = 12.dp), color = Pb.Muted, fontSize = 12.sp)
                Text(text = "设备 ID：$deviceId", modifier = Modifier.padding(top = 4.dp), color = Pb.Faint, fontSize = 11.sp)
                Text(text = "协议版本：$protoVersion", modifier = Modifier.padding(top = 4.dp), color = Pb.Faint, fontSize = 11.sp)
            }

            PbSectionTitle(text = "日志与审计", modifier = Modifier.padding(start = 2.dp, top = 20.dp, bottom = 8.dp))
            PbCard(modifier = Modifier.fillMaxWidth().defaultMinSize(minHeight = 160.dp), contentPadding = PaddingValues(14.dp)) {
                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    PbPill(
                        text = "运行日志",
                        background = if (logTab == 0) Pb.TealSoft else Pb.StopBg,
                        textColor = if (logTab == 0) Pb.Teal else Pb.StopText,
                        onClick = { logTab = 0 },
                    )
                    PbPill(
                        text = "审计事件",
                        background = if (logTab == 1) Pb.TealSoft else Pb.StopBg,
                        textColor = if (logTab == 1) Pb.Teal else Pb.StopText,
                        onClick = { logTab = 1 },
                    )
                }
                Row(modifier = Modifier.fillMaxWidth().padding(top = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    PbPill(
                        text = "复制当前日志",
                        background = Pb.StopBg,
                        textColor = Pb.StopText,
                        onClick = { onCopyLog(visibleLog) },
                    )
                    PbPill(
                        text = "复制诊断信息",
                        background = Pb.TealSoft,
                        textColor = Pb.Teal,
                        onClickLabel = "复制已隐藏令牌的诊断信息",
                        onClick = onCopyDiagnostics,
                    )
                }
                PbCodeSurface(modifier = Modifier.fillMaxWidth().padding(top = 10.dp)) {
                    SelectionContainer {
                        Text(
                            text = visibleLog.ifEmpty { if (logTab == 0) "（暂无日志）" else "（暂无事件）" },
                            modifier = Modifier.padding(14.dp),
                            color = Pb.CodeText,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.sp,
                            lineHeight = 17.sp,
                        )
                    }
                }
            }
            Text(
                text = "复制诊断信息时会隐藏访问令牌和 Bearer 凭据",
                modifier = Modifier.padding(start = 2.dp, top = 8.dp),
                color = Pb.Faint,
                fontSize = 11.sp,
            )
        }
    }
}

private fun toneBackground(tone: DeveloperTone): Color = when (tone) {
    DeveloperTone.Normal -> Pb.RunBg
    DeveloperTone.Busy -> Pb.TealSoft
    DeveloperTone.Problem -> Pb.DangerBg
    DeveloperTone.Off -> Pb.StopBg
}

private fun toneColor(tone: DeveloperTone): Color = when (tone) {
    DeveloperTone.Normal -> Pb.RunText
    DeveloperTone.Busy -> Pb.Teal
    DeveloperTone.Problem -> Pb.DangerText
    DeveloperTone.Off -> Pb.StopText
}
