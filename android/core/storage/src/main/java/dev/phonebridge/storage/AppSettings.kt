package dev.phonebridge.storage

import android.content.Context
import android.content.SharedPreferences
import dev.phonebridge.protocol.Protocol
import java.security.SecureRandom

/**
 * Single owner of the app's SharedPreferences ("phonebridge"): access token, port and feature settings.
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

    /** Master switch for M3 writes from the PC (default off). */
    var writesEnabled: Boolean
        get() = prefs.getBoolean(KEY_WRITES, false)
        set(value) {
            prefs.edit().putBoolean(KEY_WRITES, value).apply()
        }

    /** Master switch for accessibility gestures/text from a paired PC (default off). */
    var controlEnabled: Boolean
        get() = prefs.getBoolean(KEY_CONTROL, false)
        set(value) {
            prefs.edit().putBoolean(KEY_CONTROL, value).apply()
        }

    /** Master switch allowing MCP to request a cast; system consent is still required per session. */
    var castEnabled: Boolean
        get() = prefs.getBoolean(KEY_CAST, false)
        set(value) {
            prefs.edit().putBoolean(KEY_CAST, value).apply()
        }

    /** Per-root search index (M2); when off search/recent fall back to a bounded walk. */
    var indexEnabled: Boolean
        get() = prefs.getBoolean(KEY_INDEX, true)
        set(value) {
            prefs.edit().putBoolean(KEY_INDEX, value).apply()
        }

    /** Epoch ms when the current temporary-share session auto-stops (0 = disabled). */
    var tempShareUntilMs: Long
        get() = prefs.getLong(KEY_TEMP_UNTIL, 0L)
        set(value) {
            prefs.edit().putLong(KEY_TEMP_UNTIL, value).apply()
        }

    companion object {
        const val PREFS = "phonebridge"
        const val KEY_TOKEN = "token"
        const val KEY_PORT = "port"
        const val KEY_WRITES = "writes_enabled"
        const val KEY_CONTROL = "control_enabled"
        const val KEY_CAST = "cast_enabled"
        const val KEY_INDEX = "index_enabled"
        const val KEY_TEMP_UNTIL = "temp_share_until"

        fun open(context: Context): AppSettings =
            AppSettings(context.getSharedPreferences(PREFS, Context.MODE_PRIVATE))

        private fun newToken(): String {
            val bytes = ByteArray(16)
            SecureRandom().nextBytes(bytes)
            return bytes.joinToString("") { "%02x".format(it) }
        }
    }
}
