package dev.phonebridge.storage

import android.content.Context
import android.content.SharedPreferences
import dev.phonebridge.protocol.Protocol
import java.security.SecureRandom

/**
 * Single owner of the app's SharedPreferences ("phonebridge"): access token, port, P2P toggle.
 * Screens, the service and [ShareStore] all go through this / the same preferences file.
 */
class AppSettings(private val prefs: SharedPreferences) {

    /** Current access token; generated on first access. */
    val token: String
        get() {
            val existing = prefs.getString(KEY_TOKEN, null)
            if (!existing.isNullOrEmpty()) return existing
            val fresh = newToken()
            prefs.edit().putString(KEY_TOKEN, fresh).apply()
            return fresh
        }

    var port: Int
        get() = prefs.getInt(KEY_PORT, Protocol.DEFAULT_PORT)
        set(value) {
            prefs.edit().putInt(KEY_PORT, value).apply()
        }

    var p2pEnabled: Boolean
        get() = prefs.getBoolean(KEY_P2P, true)
        set(value) {
            prefs.edit().putBoolean(KEY_P2P, value).apply()
        }

    companion object {
        const val PREFS = "phonebridge"
        const val KEY_TOKEN = "token"
        const val KEY_PORT = "port"
        const val KEY_P2P = "p2p_enabled"

        fun open(context: Context): AppSettings =
            AppSettings(context.getSharedPreferences(PREFS, Context.MODE_PRIVATE))

        private fun newToken(): String {
            val bytes = ByteArray(16)
            SecureRandom().nextBytes(bytes)
            return bytes.joinToString("") { "%02x".format(it) }
        }
    }
}
