package dev.phonebridge.storage

import android.content.SharedPreferences
import dev.phonebridge.protocol.FileSecurityAction
import dev.phonebridge.protocol.FileSecurityRule
import dev.phonebridge.protocol.FileSecurityRules
import dev.phonebridge.protocol.PairingCrypto
import org.json.JSONArray
import org.json.JSONObject

/** Persistent ordered rules for 安全中心 → 文件安全. Runtime reads are live, no service restart. */
class FileSecurityStore(private val prefs: SharedPreferences) {
    @Synchronized
    fun load(): List<FileSecurityRule> {
        val out = ArrayList<FileSecurityRule>()
        val raw = prefs.getString(KEY_RULES, "[]") ?: "[]"
        try {
            val arr = JSONArray(raw)
            val ids = HashSet<String>()
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val id = o.optString("id")
                val path = o.optString("path")
                val read = o.optString("read")
                val write = o.optString("write")
                val delete = o.optString("delete")
                if (id.isEmpty() || id in ids || path.isEmpty() ||
                    read !in FileSecurityRules.MODES || write !in FileSecurityRules.MODES || delete !in FileSecurityRules.MODES
                ) continue
                val normalized = runCatching { FileSecurityRules.normalizePath(path) }.getOrNull() ?: continue
                out.add(FileSecurityRule(id, normalized, read, write, delete))
                ids.add(id)
            }
        } catch (_: Exception) {
            return emptyList()
        }
        return out
    }

    @Synchronized
    fun add(path: String): List<FileSecurityRule> {
        val normalized = FileSecurityRules.normalizePath(path)
        val rules = load().toMutableList()
        rules.add(0, FileSecurityRule(PairingCrypto.randomHex(8), normalized))
        save(rules)
        return rules
    }

    @Synchronized
    fun setMode(id: String, action: FileSecurityAction, mode: String): List<FileSecurityRule> {
        require(mode in FileSecurityRules.MODES)
        val rules = load().map {
            if (it.id != id) it else when (action) {
                FileSecurityAction.READ -> it.copy(read = mode)
                FileSecurityAction.WRITE -> it.copy(write = mode)
                FileSecurityAction.DELETE -> it.copy(delete = mode)
            }
        }
        save(rules)
        return rules
    }

    @Synchronized
    fun remove(id: String): List<FileSecurityRule> = load().filterNot { it.id == id }.also { save(it) }

    @Synchronized
    fun move(id: String, delta: Int): List<FileSecurityRule> {
        val rules = load().toMutableList()
        val from = rules.indexOfFirst { it.id == id }
        if (from < 0) return rules
        val to = (from + delta).coerceIn(0, rules.lastIndex)
        if (from != to) rules.add(to, rules.removeAt(from))
        save(rules)
        return rules
    }

    private fun save(rules: List<FileSecurityRule>) {
        val arr = JSONArray()
        for (r in rules.take(MAX_RULES)) {
            arr.put(JSONObject().put("id", r.id).put("path", r.path)
                .put("read", r.read).put("write", r.write).put("delete", r.delete))
        }
        prefs.edit().putString(KEY_RULES, arr.toString()).apply()
    }

    companion object {
        const val MAX_RULES = 100
        private const val KEY_RULES = "file_security_rules_v1"
    }
}
