package dev.phonebridge.feature.link.home

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import dev.phonebridge.feature.link.kit.PhoneBridgeTheme
import dev.phonebridge.feature.link.kit.applyPhoneBridgeEdgeToEdge
import dev.phonebridge.service.CastAuthorization
import dev.phonebridge.service.LinkHost

/**
 * Home screen host. The Activity only wires the Compose tree to [LinkHost]: state subscriptions,
 * log ticker, permissions and [dev.phonebridge.runtime.LinkCommand] dispatch live in [HomeRoute],
 * and every visual lives in [HomeScreen].
 */
class MainActivity : ComponentActivity() {

    private val host: LinkHost get() = application as LinkHost
    private val castRequest = mutableIntStateOf(0)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        handleCastRequest(intent)
        applyPhoneBridgeEdgeToEdge()
        setContent {
            PhoneBridgeTheme {
                HomeRoute(host = host, lifecycleOwner = this@MainActivity, castRequest = castRequest.value)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleCastRequest(intent)
    }

    private fun handleCastRequest(intent: Intent?) {
        if (intent?.action == CastAuthorization.ACTION_REQUEST) castRequest.value++
    }
}
