package dev.phonebridge.storage

import android.content.ContentResolver
import android.net.Uri
import dev.phonebridge.protocol.fs.ServedRoot

data class SkippedRoot(val spec: SharedRootSpec, val reason: String)

data class ServedRootsResult(val roots: List<ServedRoot>, val skipped: List<SkippedRoot>)

/** Turns persisted [SharedRootSpec] entries into runtime [ServedRoot]s, skipping unusable ones. */
object ServedRoots {
    fun open(resolver: ContentResolver, specs: List<SharedRootSpec>): ServedRootsResult {
        val roots = ArrayList<ServedRoot>()
        val skipped = ArrayList<SkippedRoot>()
        for (spec in specs) {
            try {
                val fs = SafFs(resolver, Uri.parse(spec.treeUri), spec.docId)
                val node = fs.queryNode(spec.docId) ?: error("目录不存在或授权已失效")
                if (!node.isDir) error("不是目录")
                roots.add(ServedRoot(spec.alias, node.name.ifEmpty { spec.name }, fs, spec.writable))
            } catch (e: Exception) {
                skipped.add(SkippedRoot(spec, e.message ?: e.javaClass.simpleName))
            }
        }
        return ServedRootsResult(roots, skipped)
    }
}
