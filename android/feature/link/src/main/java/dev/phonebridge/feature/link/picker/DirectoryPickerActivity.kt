package dev.phonebridge.feature.link.picker

import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import dev.phonebridge.feature.link.kit.PhoneBridgeTheme
import dev.phonebridge.feature.link.kit.applyPhoneBridgeEdgeToEdge
import dev.phonebridge.service.LinkHost
import dev.phonebridge.storage.DirectoryBrowser
import dev.phonebridge.storage.ShareStore

/**
 * In-app multi-select directory picker over folders the owner granted via ACTION_OPEN_DOCUMENT_TREE.
 *
 * The Activity is a thin shell: it owns the [DirectoryBrowser] lifetime, builds the
 * [DirectoryPickerState] model and hosts the Compose tree ([DirectoryPickerRoute] /
 * [DirectoryPickerScreen]). Browsing/IO lives in [DirectoryBrowser], persistence in [ShareStore],
 * alias allocation in [ShareStore.allocateAlias]. Pressing 完成 replaces the shared-root list.
 */
class DirectoryPickerActivity : ComponentActivity() {

    private val host: LinkHost get() = application as LinkHost
    private lateinit var browser: DirectoryBrowser
    private var pickerState: DirectoryPickerState? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        applyPhoneBridgeEdgeToEdge()
        browser = DirectoryBrowser(contentResolver)

        val state = DirectoryPickerState(
            browser = browser,
            resolver = contentResolver,
            store = host.shareStore,
            onToast = { message ->
                Toast.makeText(this@DirectoryPickerActivity, message, Toast.LENGTH_SHORT).show()
            },
        )
        pickerState = state

        setContent {
            PhoneBridgeTheme {
                DirectoryPickerRoute(
                    state = state,
                    onCancel = { finish() },
                    onSaved = { dropped ->
                        if (dropped > 0) {
                            Toast.makeText(
                                this@DirectoryPickerActivity,
                                "最多共享 ${ShareStore.MAX_ROOTS} 个目录，已忽略多出的 $dropped 个",
                                Toast.LENGTH_SHORT,
                            ).show()
                        }
                        setResult(RESULT_OK)
                        finish()
                    },
                )
            }
        }
    }

    override fun onDestroy() {
        pickerState?.close()
        browser.close()
        super.onDestroy()
    }
}
