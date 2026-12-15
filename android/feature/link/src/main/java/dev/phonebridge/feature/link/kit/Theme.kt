package dev.phonebridge.feature.link.kit

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.phonebridge.feature.link.R

/** Palette + shapes of the PhoneBridge screens (single light theme, teal accent). */
object Pb {
    val Bg = Color(0xFFF4F7F9)
    val Card = Color(0xFFFFFFFF)
    val CardBorder = Color(0xFFE6EDF2)
    val Divider = Color(0xFFEEF2F6)

    val Ink = Color(0xFF0F172A)
    val InkSoft = Color(0xFF334155)
    val Body = Color(0xFF475569)
    val Muted = Color(0xFF64748B)
    val Faint = Color(0xFF94A3B8)

    val Teal = Color(0xFF0F766E)
    val TealSoft = Color(0xFFCCFBF1)

    val CodeBg = Color(0xFF0F172A)
    val CodeText = Color(0xFFE2E8F0)
    val CodeFaint = Color(0xFF94A3B8)

    val RunBg = Color(0xFFDCFCE7)
    val RunText = Color(0xFF15803D)
    val StopBg = Color(0xFFE2E8F0)
    val StopText = Color(0xFF475569)

    val DangerText = Color(0xFFB91C1C)
    val DangerBg = Color(0xFFFEE2E2)
    val DangerBorder = Color(0xFFFECACA)
}

val CardShape = RoundedCornerShape(18.dp)
val PillShape = RoundedCornerShape(100.dp)
val CodeShape = RoundedCornerShape(12.dp)

private val PbColorScheme = lightColorScheme(
    primary = Pb.Teal,
    onPrimary = Color.White,
    primaryContainer = Pb.TealSoft,
    onPrimaryContainer = Pb.Teal,
    background = Pb.Bg,
    onBackground = Pb.Ink,
    surface = Pb.Card,
    onSurface = Pb.Ink,
    surfaceVariant = Pb.StopBg,
    onSurfaceVariant = Pb.Body,
    outline = Pb.CardBorder,
    error = Pb.DangerText,
    errorContainer = Pb.DangerBg,
)

@Composable
fun PhoneBridgeTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = PbColorScheme, content = content)
}

/** White rounded card with a hairline border and 1dp elevation (replaces card_bg.xml). */
@Composable
fun PbCard(
    modifier: Modifier = Modifier,
    contentPadding: PaddingValues = PaddingValues(18.dp),
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(
        modifier = modifier
            .shadow(elevation = 1.dp, shape = CardShape, clip = false)
            .background(Pb.Card, CardShape)
            .border(1.dp, Pb.CardBorder, CardShape)
            .padding(contentPadding),
        content = content,
    )
}

/** Fully rounded label / button (replaces bg_pill_*.xml). Clickable when [onClick] is set. */
@Composable
fun PbPill(
    text: String,
    background: Color,
    textColor: Color,
    modifier: Modifier = Modifier,
    fontSize: TextUnit = 12.sp,
    fontWeight: FontWeight = FontWeight.Medium,
    paddingH: Dp = 14.dp,
    paddingV: Dp = 6.dp,
    onClickLabel: String? = null,
    onClick: (() -> Unit)? = null,
) {
    var box = modifier
    if (onClick != null) {
        box = box
            .clip(PillShape)
            .clickable(onClickLabel = onClickLabel, onClick = onClick)
    }
    Box(
        modifier = box
            .background(background, PillShape)
            .padding(horizontal = paddingH, vertical = paddingV),
        contentAlignment = Alignment.Center,
    ) {
        Text(text = text, color = textColor, fontSize = fontSize, fontWeight = fontWeight)
    }
}

/** Small section heading above a card. */
@Composable
fun PbSectionTitle(text: String, modifier: Modifier = Modifier) {
    Text(
        text = text,
        modifier = modifier,
        color = Pb.Muted,
        fontSize = 12.sp,
        fontWeight = FontWeight.Medium,
    )
}

/** Dark monospace block for endpoints, token and logs. Text is selectable by the caller. */
@Composable
fun PbCodeSurface(
    modifier: Modifier = Modifier,
    background: Color = Pb.CodeBg,
    content: @Composable () -> Unit,
) {
    Box(
        modifier = modifier
            .clip(CodeShape)
            .background(background, CodeShape),
    ) {
        content()
    }
}

@Composable
fun FolderIcon(modifier: Modifier = Modifier) {
    Image(
        painter = painterResource(R.drawable.ic_folder),
        contentDescription = null,
        modifier = modifier.size(22.dp),
    )
}
