package dev.phonebridge.feature.link.kit

import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import android.graphics.Color

/**
 * Same light look for both screens: transparent system bars with dark icons and the page
 * background (#F4F7F9) flowing underneath. Compose content pads itself with
 * `WindowInsets.safeDrawing` so it never sits under the status / navigation bars or the cutout.
 */
fun ComponentActivity.applyPhoneBridgeEdgeToEdge() {
    enableEdgeToEdge(
        statusBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
        navigationBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
    )
}
