package dev.phonebridge.feature.link.kit

import android.app.Activity
import android.graphics.Color
import android.os.Build
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController

private const val BAR_BG = "#F4F7F9"

/**
 * Gives every screen the same light look: light background under the status/navigation bars
 * with dark icons. On Android 15+ (where edge-to-edge is enforced for targetSdk 35+) the root
 * view receives the system-bar insets as extra padding; older versions keep classic bar colors.
 */
fun Activity.applyEdgeToEdge(root: View) {
    val baseLeft = root.paddingLeft
    val baseTop = root.paddingTop
    val baseRight = root.paddingRight
    val baseBottom = root.paddingBottom

    root.setOnApplyWindowInsetsListener { v, insets ->
        val top: Int
        val bottom: Int
        if (Build.VERSION.SDK_INT >= 30) {
            val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
            top = bars.top
            bottom = bars.bottom
        } else {
            @Suppress("DEPRECATION")
            top = insets.systemWindowInsetTop
            @Suppress("DEPRECATION")
            bottom = insets.systemWindowInsetBottom
        }
        v.setPadding(baseLeft, baseTop + top, baseRight, baseBottom + bottom)
        insets
    }

    if (Build.VERSION.SDK_INT >= 35) {
        window.setDecorFitsSystemWindows(false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT
        val mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or
            WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
        window.insetsController?.setSystemBarsAppearance(mask, mask)
    } else {
        window.statusBarColor = Color.parseColor(BAR_BG)
        window.navigationBarColor = Color.parseColor(BAR_BG)
        @Suppress("DEPRECATION")
        var flags = window.decorView.systemUiVisibility
        @Suppress("DEPRECATION")
        flags = flags or View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
        @Suppress("DEPRECATION")
        window.decorView.systemUiVisibility = flags
    }
}
