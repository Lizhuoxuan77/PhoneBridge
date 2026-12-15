package dev.phonebridge.feature.link.picker

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.DocumentsContract
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.BaseAdapter
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.ListView
import android.widget.TextView
import android.widget.Toast
import android.window.OnBackInvokedDispatcher
import dev.phonebridge.feature.link.R
import dev.phonebridge.feature.link.kit.applyEdgeToEdge
import dev.phonebridge.protocol.fs.FsNode
import dev.phonebridge.service.LinkHost
import dev.phonebridge.storage.DirectoryBrowser
import dev.phonebridge.storage.SafFs
import dev.phonebridge.storage.ShareStore
import dev.phonebridge.storage.SharedRootSpec

/**
 * In-app multi-select directory picker over folders the owner granted via ACTION_OPEN_DOCUMENT_TREE.
 *
 * The Activity only renders and forwards events: browsing/IO lives in [DirectoryBrowser],
 * persistence in [ShareStore], alias allocation in [ShareStore.allocateAlias].
 * Existing shares start pre-checked; pressing 完成 replaces the shared-root list.
 */
class DirectoryPickerActivity : Activity() {

    private data class Selected(val tree: String, val docId: String, val name: String)
    private data class PathStep(val docId: String, val name: String)

    private val host: LinkHost get() = application as LinkHost
    private val store: ShareStore get() = host.shareStore
    private lateinit var browser: DirectoryBrowser

    /** Every checked directory across all storage locations, keyed by "tree|docId". */
    private val selected = LinkedHashMap<String, Selected>()
    private val locations = ArrayList<String>()
    private val locationNames = HashMap<String, String>()

    private var curTree: String? = null
    private val stack = ArrayList<PathStep>()
    private var rows: List<FsNode> = emptyList()
    private var loadGeneration = 0

    private lateinit var locationBar: LinearLayout
    private lateinit var btnUp: TextView
    private lateinit var breadcrumb: TextView
    private lateinit var currentDirRow: LinearLayout
    private lateinit var currentDirName: TextView
    private lateinit var checkCurrent: CheckBox
    private lateinit var emptyBox: View
    private lateinit var listEmpty: TextView
    private lateinit var dirList: ListView
    private lateinit var summaryText: TextView
    private lateinit var adapter: DirAdapter

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_directory_picker)
        applyEdgeToEdge(findViewById(R.id.pickerRoot))
        browser = DirectoryBrowser(contentResolver)

        locationBar = findViewById(R.id.locationBar)
        btnUp = findViewById(R.id.btnUp)
        breadcrumb = findViewById(R.id.breadcrumb)
        currentDirRow = findViewById(R.id.currentDirRow)
        currentDirName = findViewById(R.id.currentDirName)
        checkCurrent = findViewById(R.id.checkCurrent)
        emptyBox = findViewById(R.id.emptyBox)
        listEmpty = findViewById(R.id.listEmpty)
        dirList = findViewById(R.id.dirList)
        summaryText = findViewById(R.id.summaryText)

        findViewById<View>(R.id.btnPickerClose).setOnClickListener { finish() }
        findViewById<View>(R.id.btnPickerDone).setOnClickListener { saveAndFinish() }
        findViewById<View>(R.id.btnAddLocation).setOnClickListener { pickTree() }

        adapter = DirAdapter()
        dirList.adapter = adapter
        dirList.setOnItemClickListener { _, _, position, _ ->
            rows.getOrNull(position)?.let { enterDir(it) }
        }

        btnUp.setOnClickListener { goUp() }
        currentDirRow.setOnClickListener { checkCurrent.toggle() }
        checkCurrent.setOnCheckedChangeListener { _, checked -> setCurrentSelected(checked) }

        // Back gesture / button goes up one directory first (predictive back on Android 13+).
        if (Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(
                OnBackInvokedDispatcher.PRIORITY_DEFAULT,
            ) { handleBack() }
        }

        // Pre-check everything that is already shared.
        for (spec in store.loadRoots(contentResolver)) {
            selected[key(spec.treeUri, spec.docId)] = Selected(spec.treeUri, spec.docId, spec.name)
        }
        locations.addAll(store.loadTrees())

        renderLocations()
        updateEmptyState()
        updateSummary()

        if (locations.isEmpty()) {
            updatePathUi()
            // First run: go straight to the system folder picker to grant a storage location.
            locationBar.post { if (!isFinishing && curTree == null) pickTree() }
        } else {
            openTree(locations[0])
        }
    }

    override fun onDestroy() {
        loadGeneration++
        browser.close()
        super.onDestroy()
    }

    // Android 13+ goes through the OnBackInvokedCallback registered in onCreate; this override
    // keeps the same "back = go up one directory" behavior on Android 12 and below.
    @SuppressLint("GestureBackNavigation")
    @Deprecated("Kept for Android 12 and below")
    override fun onBackPressed() {
        handleBack()
    }

    private fun handleBack() {
        if (stack.size > 1) goUp() else finish()
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQ_TREE || resultCode != RESULT_OK) return
        val uri = data?.data ?: return
        runCatching {
            contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }.onFailure { toast("无法持久化存储位置授权：${it.message}") }
        val tree = uri.toString()
        if (tree !in locations) {
            locations.add(tree)
            store.addTree(tree)
        }
        locationNames.remove(tree)
        openTree(tree)
    }

    // ---------------------------------------------------------------------
    // Navigation
    // ---------------------------------------------------------------------

    private fun openTree(tree: String) {
        if (tree == curTree && stack.isNotEmpty()) return
        curTree = tree
        stack.clear()
        rows = emptyList()
        adapter.notifyDataSetChanged()
        updatePathUi()
        updateEmptyState()
        syncCurrentCheck()
        renderLocations()

        val gen = ++loadGeneration
        browser.loadTreeRoot(tree) { result ->
            if (isFinishing || gen != loadGeneration || curTree != tree) return@loadTreeRoot
            val node = result.getOrNull()
            if (node == null) {
                toast("无法打开该存储位置")
                return@loadTreeRoot
            }
            stack.clear()
            stack.add(PathStep(node.docId, node.name.ifEmpty { "存储位置" }))
            locationNames[tree] = stack.last().name
            renderLocations()
            loadChildren()
        }
    }

    private fun enterDir(node: FsNode) {
        stack.add(PathStep(node.docId, node.name))
        loadChildren()
    }

    private fun goUp() {
        if (stack.size <= 1) return
        stack.removeAt(stack.size - 1)
        loadChildren()
    }

    private fun loadChildren() {
        val tree = curTree
        val step = stack.lastOrNull()
        rows = emptyList()
        adapter.notifyDataSetChanged()
        updatePathUi()
        updateEmptyState()
        syncCurrentCheck()
        if (tree == null || step == null) return

        val gen = ++loadGeneration
        browser.loadChildren(tree, step.docId) { result ->
            if (isFinishing || gen != loadGeneration) return@loadChildren
            rows = result.getOrElse {
                toast("无法读取目录：${it.message ?: it.javaClass.simpleName}")
                emptyList()
            }
            adapter.notifyDataSetChanged()
            updateEmptyState()
            updateSummary()
        }
    }

    // ---------------------------------------------------------------------
    // Selection
    // ---------------------------------------------------------------------

    private fun key(tree: String, docId: String): String = "$tree|$docId"

    private fun setRowSelected(node: FsNode, checked: Boolean) {
        val tree = curTree ?: return
        val k = key(tree, node.docId)
        if (checked) selected[k] = Selected(tree, node.docId, node.name) else selected.remove(k)
        updateSummary()
    }

    private fun setCurrentSelected(checked: Boolean) {
        val tree = curTree
        val step = stack.lastOrNull()
        if (tree == null || step == null) {
            syncCurrentCheck()
            return
        }
        val k = key(tree, step.docId)
        if (checked) selected[k] = Selected(tree, step.docId, step.name) else selected.remove(k)
        // Entering a folder marks its row selected/deselected as well, so refresh visible rows.
        adapter.notifyDataSetChanged()
        updateSummary()
    }

    private fun syncCurrentCheck() {
        checkCurrent.setOnCheckedChangeListener(null)
        val tree = curTree
        val step = stack.lastOrNull()
        val hasDir = tree != null && step != null
        checkCurrent.isEnabled = hasDir
        checkCurrent.isChecked = hasDir && selected.containsKey(key(tree!!, step!!.docId))
        checkCurrent.setOnCheckedChangeListener { _, checked -> setCurrentSelected(checked) }
    }

    private fun saveAndFinish() {
        val existing = store.loadRoots(contentResolver)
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
        if (dropped > 0) toast("最多共享 ${ShareStore.MAX_ROOTS} 个目录，已忽略多出的 $dropped 个")
        setResult(RESULT_OK)
        finish()
    }

    // ---------------------------------------------------------------------
    // Rendering
    // ---------------------------------------------------------------------

    private fun renderLocations() {
        locationBar.removeAllViews()
        for (tree in locations) {
            val name = locationNames[tree] ?: runCatching {
                val uri = Uri.parse(tree)
                SafFs(contentResolver, uri).queryNode(DocumentsContract.getTreeDocumentId(uri))?.name
            }.getOrNull()?.takeIf { it.isNotBlank() } ?: "存储位置"
            locationNames[tree] = name
            val active = tree == curTree
            val chip = TextView(this)
            chip.text = name
            chip.textSize = 13f
            chip.gravity = Gravity.CENTER
            chip.setPadding(dp(14), dp(7), dp(14), dp(7))
            chip.setTextColor(if (active) 0xFF0F766E.toInt() else 0xFF475569.toInt())
            chip.setBackgroundResource(if (active) R.drawable.bg_pill_soft else R.drawable.bg_pill_stop)
            val lp = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT)
            lp.marginEnd = dp(8)
            chip.layoutParams = lp
            chip.setOnClickListener { if (tree != curTree) openTree(tree) }
            locationBar.addView(chip)
        }
        val add = TextView(this)
        add.text = "＋ 添加位置"
        add.textSize = 13f
        add.gravity = Gravity.CENTER
        add.setPadding(dp(14), dp(7), dp(14), dp(7))
        add.setTextColor(0xFF0F766E.toInt())
        add.setBackgroundResource(R.drawable.bg_pill_soft)
        add.setOnClickListener { pickTree() }
        locationBar.addView(add)
    }

    private fun updatePathUi() {
        val step = stack.lastOrNull()
        breadcrumb.text = if (curTree == null || stack.isEmpty()) {
            "尚未选择存储位置"
        } else {
            stack.joinToString(" › ") { it.name }
        }
        currentDirName.text = step?.name ?: "—"
        btnUp.visibility = if (stack.size > 1) View.VISIBLE else View.INVISIBLE
        currentDirRow.visibility = if (curTree != null && step != null) View.VISIBLE else View.GONE
    }

    private fun updateEmptyState() {
        val hasTree = curTree != null
        emptyBox.visibility = if (hasTree) View.GONE else View.VISIBLE
        dirList.visibility = if (hasTree) View.VISIBLE else View.GONE
        listEmpty.visibility = if (hasTree && stack.isNotEmpty() && rows.isEmpty()) View.VISIBLE else View.GONE
    }

    private fun updateSummary() {
        summaryText.text = if (selected.isEmpty()) {
            "已选 0 个目录 · 点右侧圆圈勾选，可多选"
        } else {
            "已选 ${selected.size} 个目录 · 点右上角「完成」保存"
        }
    }

    private fun pickTree() {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        }
        try {
            @Suppress("DEPRECATION")
            startActivityForResult(intent, REQ_TREE)
        } catch (e: Exception) {
            toast("没有可用的文件选择器：${e.message}")
        }
    }

    private fun toast(message: String) {
        Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density + 0.5f).toInt()

    private inner class DirAdapter : BaseAdapter() {
        override fun getCount(): Int = rows.size
        override fun getItem(position: Int): Any = rows[position]
        override fun getItemId(position: Int): Long = position.toLong()

        override fun getView(position: Int, convertView: View?, parent: ViewGroup?): View {
            val view = convertView ?: LayoutInflater.from(this@DirectoryPickerActivity)
                .inflate(R.layout.item_picker_dir, parent, false)
            val node = rows[position]
            view.findViewById<TextView>(R.id.dirName).text = node.name
            val cb = view.findViewById<CheckBox>(R.id.checkDir)
            cb.setOnCheckedChangeListener(null)
            val tree = curTree
            cb.isChecked = tree != null && selected.containsKey(key(tree, node.docId))
            cb.setOnCheckedChangeListener { _, checked -> setRowSelected(node, checked) }
            return view
        }
    }

    companion object {
        private const val REQ_TREE = 2001
    }
}
