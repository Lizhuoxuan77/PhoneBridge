package dev.phonebridge.storage

import android.content.ContentResolver
import android.content.SharedPreferences
import android.net.Uri
import android.provider.DocumentsContract
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

/** One shared directory as persisted in preferences. */
data class SharedRootSpec(
    val treeUri: String,
    val docId: String,
    val name: String,
    val alias: String,
    val writable: Boolean = false,
)

/**
 * Persistence for the directories the owner shares with the PC, stored in the "phonebridge"
 * preferences file (see [AppSettings.PREFS]).
 *
 * Two lists are kept:
 *  - shared roots (tree URI + document id + alias + display name) — what the HTTP server exposes;
 *  - granted storage locations (tree URIs) — what the in-app directory picker can browse.
 *
 * Upgrading from the single-folder version migrates the old `tree_uri` preference into a root
 * with the historical alias `files`, so existing MCP configs (paths under `/files/...`) keep working.
 */
class ShareStore(private val prefs: SharedPreferences) {

    fun loadRoots(resolver: ContentResolver? = null): MutableList<SharedRootSpec> {
        migrateLegacy(resolver)
        val out = ArrayList<SharedRootSpec>()
        val raw = prefs.getString(KEY_ROOTS, null) ?: return out
        try {
            val arr = JSONArray(raw)
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val tree = o.optString("tree")
                val doc = o.optString("doc")
                if (tree.isEmpty() || doc.isEmpty()) continue
                if (out.any { it.treeUri == tree && it.docId == doc }) continue
                val alias = o.optString("alias").takeIf { it.isNotEmpty() && !it.contains('/') } ?: "dir"
                val name = o.optString("name").takeIf { it.isNotEmpty() } ?: alias
                out.add(SharedRootSpec(tree, doc, name, alias, o.optBoolean("writable", false)))
            }
        } catch (_: Exception) {
            // Corrupt prefs: treat as empty so the owner can re-pick folders.
        }
        return out
    }

    fun saveRoots(roots: List<SharedRootSpec>) {
        val arr = JSONArray()
        for (r in roots.take(MAX_ROOTS)) {
            arr.put(
                JSONObject()
                    .put("tree", r.treeUri)
                    .put("doc", r.docId)
                    .put("name", r.name)
                    .put("alias", r.alias)
                    .put("writable", r.writable),
            )
        }
        prefs.edit().putString(KEY_ROOTS, arr.toString()).apply()
    }

    /** Storage locations the owner granted through ACTION_OPEN_DOCUMENT_TREE (browsable in the picker). */
    fun loadTrees(): MutableList<String> {
        migrateLegacy(null)
        val out = ArrayList<String>()
        fun add(u: String?) {
            if (!u.isNullOrEmpty() && u !in out) out.add(u)
        }
        try {
            val arr = JSONArray(prefs.getString(KEY_TREES, "[]") ?: "[]")
            for (i in 0 until arr.length()) add(arr.optString(i))
        } catch (_: Exception) {
            // ignore corrupt list
        }
        for (r in loadRoots()) add(r.treeUri)
        return out
    }

    fun saveTrees(trees: List<String>) {
        val arr = JSONArray()
        for (t in trees.distinct()) arr.put(t)
        prefs.edit().putString(KEY_TREES, arr.toString()).apply()
    }

    fun addTree(tree: String) {
        val trees = loadTrees()
        if (tree !in trees) {
            trees.add(tree)
            saveTrees(trees)
        }
    }

    private fun migrateLegacy(resolver: ContentResolver?) {
        if (prefs.contains(KEY_ROOTS)) return
        val legacy = prefs.getString(KEY_LEGACY_TREE, null)
        if (legacy.isNullOrEmpty()) return
        val uri = runCatching { Uri.parse(legacy) }.getOrNull() ?: return
        val docId = runCatching { DocumentsContract.getTreeDocumentId(uri) }.getOrNull() ?: return
        val name = if (resolver != null) {
            runCatching { SafFs(resolver, uri).rootNode().name }.getOrNull()?.takeIf { it.isNotBlank() }
        } else {
            null
        } ?: "共享文件夹"
        saveRoots(listOf(SharedRootSpec(legacy, docId, name, LEGACY_ALIAS)))
        addTree(legacy)
        prefs.edit().remove(KEY_LEGACY_TREE).apply()
    }

    companion object {
        const val MAX_ROOTS = 20

        /** Historical alias of the single shared folder; kept for migrated configs. */
        const val LEGACY_ALIAS = "files"

        private const val KEY_ROOTS = "shared_roots_v1"
        private const val KEY_TREES = "granted_trees_v1"
        private const val KEY_LEGACY_TREE = "tree_uri"

        private val SLUG_RE = Regex("[^a-z0-9]+")

        /**
         * Derive a stable, URL-safe virtual alias from a folder name: lowercase ASCII letters/digits,
         * other characters collapsed into '-', fallback "dir"; collisions get -2, -3, ...
         */
        fun allocateAlias(name: String, used: Set<String>): String {
            var base = name.lowercase(Locale.ROOT).replace(SLUG_RE, "-").trim('-')
            if (base.length > 24) base = base.substring(0, 24).trim('-')
            if (base.isEmpty()) base = "dir"
            var alias = base
            var i = 2
            while (alias in used) {
                alias = "$base-$i"
                i++
            }
            return alias
        }
    }
}
