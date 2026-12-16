package dev.phonebridge.storage

import android.content.SharedPreferences
import dev.phonebridge.protocol.PairingCrypto
import org.json.JSONArray
import org.json.JSONObject

/** One computer allowed to access this phone (device-level credential, token stored as SHA-256 hex). */
data class PairedDevice(
    val clientId: String,
    val name: String,
    val platform: String,
    val tokenHash: String,
    val pairedAtMs: Long,
)

/**
 * Persistent list of paired computers ("已配对电脑") in the shared preferences file.
 * Only the SHA-256 of each device token is stored; revoking one device invalidates just it.
 */
class PairedDevicesStore(private val prefs: SharedPreferences) {

    private var cache: MutableList<PairedDevice> = load()

    @Synchronized
    fun list(): List<PairedDevice> = cache.toList()

    @Synchronized
    fun add(device: PairedDevice) {
        cache.removeAll { it.clientId == device.clientId }
        cache.add(device)
        save()
    }

    @Synchronized
    fun remove(clientId: String): Boolean {
        val removed = cache.removeAll { it.clientId == clientId }
        if (removed) save()
        return removed
    }

    @Synchronized
    fun removeAll() {
        if (cache.isNotEmpty()) {
            cache.clear()
            save()
        }
    }

    @Synchronized
    fun count(): Int = cache.size

    /** True when [presentedToken] matches the hash of any paired device credential. */
    @Synchronized
    fun isValidToken(presentedToken: String): Boolean {
        if (presentedToken.isEmpty() || cache.isEmpty()) return false
        val hash = PairingCrypto.sha256Hex(presentedToken)
        return cache.any { PairingCrypto.constantTimeEqualsHex(it.tokenHash, hash) }
    }

    /** Identify which paired computer presented [presentedToken] (for approvals/audit). */
    @Synchronized
    fun identify(presentedToken: String): PairedDevice? {
        if (presentedToken.isEmpty() || cache.isEmpty()) return null
        val hash = PairingCrypto.sha256Hex(presentedToken)
        return cache.firstOrNull { PairingCrypto.constantTimeEqualsHex(it.tokenHash, hash) }
    }

    private fun load(): MutableList<PairedDevice> {
        val out = ArrayList<PairedDevice>()
        val raw = prefs.getString(KEY_PAIRED_DEVICES, null) ?: return out
        try {
            val arr = JSONArray(raw)
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val clientId = o.optString("clientId")
                val tokenHash = o.optString("tokenHash")
                if (clientId.isEmpty() || tokenHash.isEmpty()) continue
                out.add(
                    PairedDevice(
                        clientId = clientId,
                        name = o.optString("name").ifEmpty { "电脑" },
                        platform = o.optString("platform").ifEmpty { "unknown" },
                        tokenHash = tokenHash,
                        pairedAtMs = o.optLong("pairedAtMs", 0L),
                    ),
                )
            }
        } catch (_: Exception) {
            // Corrupt list: treat as empty so the owner can pair again.
        }
        return out
    }

    private fun save() {
        val arr = JSONArray()
        for (d in cache) {
            arr.put(
                JSONObject()
                    .put("clientId", d.clientId)
                    .put("name", d.name)
                    .put("platform", d.platform)
                    .put("tokenHash", d.tokenHash)
                    .put("pairedAtMs", d.pairedAtMs),
            )
        }
        prefs.edit().putString(KEY_PAIRED_DEVICES, arr.toString()).apply()
    }

    companion object {
        const val KEY_PAIRED_DEVICES = "paired_devices"

        fun open(prefs: SharedPreferences): PairedDevicesStore = PairedDevicesStore(prefs)
    }
}
