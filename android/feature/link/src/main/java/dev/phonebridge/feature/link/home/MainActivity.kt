package dev.phonebridge.feature.link.home

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import dev.phonebridge.feature.link.kit.PhoneBridgeTheme
import dev.phonebridge.feature.link.kit.applyPhoneBridgeEdgeToEdge
import dev.phonebridge.service.LinkHost

/**
 * Home screen host. The Activity only wires the Compose tree to [LinkHost]: state subscriptions,
 * log ticker, permissions and [dev.phonebridge.runtime.LinkCommand] dispatch live in [HomeRoute],
 * and every visual lives in [HomeScreen].
 */
class MainActivity : ComponentActivity() {

    private val host: LinkHost get() = application as LinkHost

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        applyPhoneBridgeEdgeToEdge()
        setContent {
            PhoneBridgeTheme {
                HomeRoute(host = host, lifecycleOwner = this@MainActivity)
            }
        }
    }
}
