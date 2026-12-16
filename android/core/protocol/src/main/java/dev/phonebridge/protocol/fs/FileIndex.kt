package dev.phonebridge.protocol.fs

import dev.phonebridge.protocol.Protocol

/** Lightweight FsNode snapshot stored in [BuiltIndex] (no platform objects). */
class IndexNode(
    override val docId: String,
    override val name: String,
    override val mime: String,
    override val size: Long,
    override val lastModifiedMs: Long?,
    override val isDir: Boolean,
) : FsNode

data class IndexHit(val vpath: String, val name: String, val node: FsNode)

data class RootIndexStat(val entries: Int, val truncated: Boolean, val updatedAtMs: Long)

/**
 * Bounded per-root file index used by search/recent when enabled. Built by a single bounded
 * traversal of every [ServedRoot] (skipping symlinks/dirs that throw and the hidden trash
 * folder); the transport rebuilds it after writes or when older than 60 s.
 */
class BuiltIndex(
    val entries: List<IndexHit>,
    val truncated: Boolean,
    val updatedAtMs: Long,
    val perRoot: Map<String, RootIndexStat>,
) {
    class QueryResult(
        val hits: List<IndexHit>,
        val total: Int,
        val truncated: Boolean,
        val visited: Int,
    )

    fun query(
        prefix: String,
        nameQueryLower: String?,
        filter: (String, FsNode) -> Boolean,
        sort: String?,
        limit: Int,
    ): QueryResult {
        val matched = ArrayList<IndexHit>()
        val prefixSlash = if (prefix.isEmpty()) null else "$prefix/"
        for (e in entries) {
            if (prefixSlash != null && !e.vpath.startsWith(prefixSlash)) continue
            if (nameQueryLower != null && !e.name.lowercase().contains(nameQueryLower)) continue
            if (!filter(e.name, e.node)) continue
            matched.add(e)
        }
        when (sort) {
            null, "" -> Unit
            "name" -> matched.sortWith(compareBy { it.name.lowercase() })
            "mtime" -> matched.sortWith(
                compareByDescending<IndexHit> { it.node.lastModifiedMs ?: 0L }.thenBy { it.vpath },
            )
            "size" -> matched.sortWith(
                compareByDescending<IndexHit> { if (it.node.isDir) 0L else maxOf(it.node.size, 0L) }.thenBy { it.vpath },
            )
            else -> Unit // callers validate sort before calling
        }
        val total = matched.size
        val hits = if (limit >= total) matched else ArrayList(matched.subList(0, limit))
        return QueryResult(hits, total, truncated || total > hits.size, entries.size)
    }

    companion object {
        fun build(
            roots: List<ServedRoot>,
            maxVisited: Int = Protocol.SEARCH_MAX_VISITED,
            timeoutMs: Long = Protocol.SEARCH_TIMEOUT_MS,
        ): BuiltIndex {
            val deadline = System.currentTimeMillis() + timeoutMs
            val entries = ArrayList<IndexHit>()
            val perRoot = LinkedHashMap<String, RootIndexStat>()
            var visited = 0
            var allTruncated = false

            for (root in roots) {
                var rootCount = 0
                var rootTruncated = false
                val stack = ArrayDeque<Pair<String, FsNode>>()
                stack.addLast("/${root.alias}" to root.fs.rootNode())
                loop@ while (stack.isNotEmpty()) {
                    if (System.currentTimeMillis() > deadline || visited >= maxVisited) {
                        allTruncated = true
                        rootTruncated = true
                        break
                    }
                    val cur = stack.removeLast()
                    val children = try {
                        root.fs.children(cur.second.docId)
                    } catch (_: Exception) {
                        continue
                    }
                    for (child in children) {
                        if (child.name == Protocol.TRASH_DIR) continue
                        if (System.currentTimeMillis() > deadline || visited >= maxVisited) {
                            allTruncated = true
                            rootTruncated = true
                            break@loop
                        }
                        visited++
                        val vpath = "${cur.first}/${child.name}"
                        val snapshot = IndexNode(
                            docId = child.docId,
                            name = child.name,
                            mime = child.mime,
                            size = if (child.isDir) 0L else maxOf(child.size, 0L),
                            lastModifiedMs = child.lastModifiedMs,
                            isDir = child.isDir,
                        )
                        entries.add(IndexHit(vpath, child.name, snapshot))
                        rootCount++
                        if (child.isDir) stack.addLast(vpath to child)
                    }
                }
                perRoot[root.alias] = RootIndexStat(rootCount, rootTruncated, System.currentTimeMillis())
            }
            return BuiltIndex(entries, allTruncated, System.currentTimeMillis(), perRoot)
        }
    }
}
