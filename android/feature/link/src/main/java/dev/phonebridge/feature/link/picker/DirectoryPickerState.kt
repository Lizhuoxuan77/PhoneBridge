package dev.phonebridge.feature.link.picker

import android.content.ContentResolver
import android.net.Uri
import android.provider.DocumentsContract
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.phonebridge.protocol.fs.FsNode
import dev.phonebridge.storage.DirectoryBrowser
import dev.phonebridge.storage.SafFs
import dev.phonebridge.storage.ShareStore
import dev.phonebridge.storage.SharedRootSpec

/**
 * Selection + navigation model of the directory picker, exposed as Compose snapshot state.
 * SAF reads go through [DirectoryBrowser], persistence through [ShareStore], alias allocation
 * through [ShareStore.allocateAlias]. Composables only read the state and call the methods here.
 *
 * Existing shares start pre-checked; saving replaces the shared-root list.
 */
@Stable
class DirectoryPickerState(
    private val browser: DirectoryBrowser,
    private val resolver: ContentResolver,
    private val store: ShareStore,
    private val onToast: (String) -> Unit,
) {
    data class Selection(val tree: String, val docId: String, val name: String)
    data class PathStep(val docId: String, val name: String)

    /** Every checked directory across all storage locations, keyed by "tree|docId". */
    var selected: Map<String, Selection> by mutableStateOf(emptyMap())
        private set
    val locations = mutableStateListOf<String>()
    val locationNames = mutableStateMapOf<String, String>()

    var curTree: String? by mutableStateOf(null)
        private set
    var stack: List<PathStep> by mutableStateOf(emptyList())
        private set
    var rows: List<FsNode> by mutableStateOf(emptyList())
        private set

    private var loadGeneration = 0
    private var closed = false

    init {
        // Pre-check everything that is already shared.
        val checked = LinkedHashMap<String, Selection>()
        for (spec in store.loadRoots(resolver)) {
            checked[key(spec.treeUri, spec.docId)] = Selection(spec.treeUri, spec.docId, spec.name)
        }
        selected = checked
        locations.addAll(store.loadTrees())
        for (tree in locations) resolveLocationName(tree)
    }

    // ---------------------------------------------------------------------
    // Navigation
    // ---------------------------------------------------------------------

    fun openTree(tree: String) {
        if (tree == curTree && stack.isNotEmpty()) return
        curTree = tree
        stack = emptyList()
        rows = emptyList()

        val gen = ++loadGeneration
        browser.loadTreeRoot(tree) { result ->
            if (closed || gen != loadGeneration || curTree != tree) return@loadTreeRoot
            val node = result.getOrNull()
            if (node == null) {
                toast("无法打开该存储位置")
                return@loadTreeRoot
            }
            stack = listOf(PathStep(node.docId, node.name.ifEmpty { "存储位置" }))
            locationNames[tree] = stack.last().name
            loadChildren()
        }
    }

    fun enterDir(node: FsNode) {
        stack = stack + PathStep(node.docId, node.name)
        loadChildren()
    }

    /** Goes up one directory. Returns false when already at the storage-location root. */
    fun goUp(): Boolean {
        if (stack.size <= 1) return false
        stack = stack.dropLast(1)
        loadChildren()
        return true
    }

    /** Back gesture: up one directory first, then let the caller close the screen. */
    fun handleBack(): Boolean = goUp()

    private fun loadChildren() {
        val tree = curTree
        val step = stack.lastOrNull()
        rows = emptyList()
        if (tree == null || step == null) return

        val gen = ++loadGeneration
        browser.loadChildren(tree, step.docId) { result ->
            if (closed || gen != loadGeneration) return@loadChildren
            rows = result.getOrElse {
                toast("无法读取目录：${it.message ?: it.javaClass.simpleName}")
                emptyList()
            }
        }
    }

    /**
     * Registers a storage location granted by the system folder picker (ACTION_OPEN_DOCUMENT_TREE)
     * and opens it. The caller already persisted the URI permission.
     */
    fun addTree(tree: String) {
        if (tree !in locations) {
            locations.add(tree)
            store.addTree(tree)
        }
        locationNames.remove(tree)
        resolveLocationName(tree)
        openTree(tree)
    }

    // ---------------------------------------------------------------------
    // Selection
    // ---------------------------------------------------------------------

    fun isSelected(tree: String, docId: String): Boolean = selected.containsKey(key(tree, docId))

    val currentStep: PathStep? get() = stack.lastOrNull()

    val currentSelected: Boolean
        get() {
            val tree = curTree ?: return false
            val step = stack.lastOrNull() ?: return false
            return isSelected(tree, step.docId)
        }

    fun setRowSelected(tree: String, node: FsNode, checked: Boolean) {
        val k = key(tree, node.docId)
        if (checked) putSelected(k, Selection(tree, node.docId, node.name)) else removeSelected(k)
    }

    fun setCurrentSelected(checked: Boolean) {
        val tree = curTree ?: return
        val step = stack.lastOrNull() ?: return
        val k = key(tree, step.docId)
        if (checked) putSelected(k, Selection(tree, step.docId, step.name)) else removeSelected(k)
    }

    private fun putSelected(k: String, sel: Selection) {
        selected = LinkedHashMap(selected).apply { put(k, sel) }
    }

    private fun removeSelected(k: String) {
        if (k !in selected) return
        selected = LinkedHashMap(selected).apply { remove(k) }
    }

    // ---------------------------------------------------------------------
    // Persistence / misc
    // ---------------------------------------------------------------------

    /**
     * Persists the selection: existing entries keep their aliases and order, new ones get
     * aliases from [ShareStore.allocateAlias], extra entries beyond [ShareStore.MAX_ROOTS] are
     * dropped. Returns how many selected directories were dropped.
     */
    fun save(): Int {
        val existing = store.loadRoots(resolver)
        val used = HashSet<String>()
        val out = ArrayList<SharedRootSpec>()

        // Keep existing entries (and their aliases) that are still selected, in their original order.
        for (spec in existing) {
            if (selected.containsKey(key(spec.treeUri, spec.docId)) && used.add(spec.alias)) out.add(spec)
        }
        var dropped = 0
        for (sel in selected.values) {
            if (out.any { it.treeUri == sel.tree && it.docId == sel.docId }) continue
            if (out.size >= ShareStore.MAX_ROOTS) {
                dropped++
                continue
            }
            val alias = ShareStore.allocateAlias(sel.name, used)
            used.add(alias)
            out.add(SharedRootSpec(sel.tree, sel.docId, sel.name, alias))
        }
        store.saveRoots(out)
        for (t in locations) store.addTree(t)
        return dropped
    }

    /** Called from Activity.onDestroy: drops in-flight browser callbacks. */
    fun close() {
        closed = true
        loadGeneration++
    }

    fun toast(message: String) = onToast(message)

    private fun resolveLocationName(tree: String): String {
        locationNames[tree]?.let { return it }
        val name = runCatching {
            val uri = Uri.parse(tree)
            SafFs(resolver, uri).queryNode(DocumentsContract.getTreeDocumentId(uri))?.name
        }.getOrNull()?.takeIf { it.isNotBlank() } ?: "存储位置"
        locationNames[tree] = name
        return name
    }

    private fun key(tree: String, docId: String): String = "$tree|$docId"
}
