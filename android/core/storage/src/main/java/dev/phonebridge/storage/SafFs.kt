package dev.phonebridge.storage

import android.content.ContentResolver
import android.database.Cursor
import android.net.Uri
import android.provider.DocumentsContract
import dev.phonebridge.protocol.fs.FsNode
import dev.phonebridge.protocol.fs.RootFs
import java.io.ByteArrayOutputStream
import java.io.FilterInputStream
import java.io.IOException
import java.io.InputStream

/**
 * Read-only [RootFs] over a folder tree granted through the Storage Access Framework.
 *
 * [rootDocIdOverride] lets a shared root point at a subdirectory of the granted tree
 * (multi-folder sharing); resolution and reads never leave that subtree.
 */
class SafFs(
    private val resolver: ContentResolver,
    private val treeUri: Uri,
    rootDocIdOverride: String? = null,
) : RootFs {

    data class Node(
        override val docId: String,
        override val name: String,
        override val mime: String,
        /** Size in bytes, or -1 when the provider does not report it. */
        override val size: Long,
        override val lastModifiedMs: Long?,
    ) : FsNode {
        override val isDir: Boolean get() = mime == DocumentsContract.Document.MIME_TYPE_DIR
    }

    private val rootDocId: String = rootDocIdOverride ?: DocumentsContract.getTreeDocumentId(treeUri)

    private val projection = arrayOf(
        DocumentsContract.Document.COLUMN_DOCUMENT_ID,
        DocumentsContract.Document.COLUMN_DISPLAY_NAME,
        DocumentsContract.Document.COLUMN_MIME_TYPE,
        DocumentsContract.Document.COLUMN_SIZE,
        DocumentsContract.Document.COLUMN_LAST_MODIFIED,
    )

    override fun rootNode(): FsNode =
        queryNode(rootDocId) ?: Node(rootDocId, "shared", DocumentsContract.Document.MIME_TYPE_DIR, -1L, null)

    override fun children(dirDocId: String): List<FsNode> {
        val uri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, dirDocId)
        val result = ArrayList<FsNode>()
        resolver.query(uri, projection, null, null, null)?.use { c ->
            while (c.moveToNext()) result.add(readNode(c))
        }
        return result
    }

    override fun queryNode(docId: String): FsNode? {
        val uri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId)
        resolver.query(uri, projection, null, null, null)?.use { c ->
            if (c.moveToFirst()) return readNode(c)
        }
        return null
    }

    private fun readNode(c: Cursor): Node {
        val id: String = c.getString(0) ?: ""
        val name: String = if (c.isNull(1)) id else (c.getString(1) ?: id)
        val mime: String = if (c.isNull(2)) "application/octet-stream" else (c.getString(2) ?: "application/octet-stream")
        val size: Long = if (c.isNull(3)) -1L else c.getLong(3)
        val modified: Long? = if (c.isNull(4)) null else c.getLong(4)
        return Node(id, name, mime, size, modified)
    }

    /** Resolve path segments (relative to this root) by display name. */
    override fun resolve(relative: List<String>): FsNode? {
        var current = rootNode()
        for (seg in relative) {
            if (!current.isDir) return null
            current = children(current.docId).firstOrNull { it.name == seg } ?: return null
        }
        return current
    }

    override fun openStream(node: FsNode, offset: Long): InputStream {
        val uri = DocumentsContract.buildDocumentUriUsingTree(treeUri, node.docId)
        if (offset <= 0L) {
            return resolver.openInputStream(uri) ?: throw IOException("cannot open ${node.name}")
        }
        val afd = resolver.openAssetFileDescriptor(uri, "r") ?: throw IOException("cannot open ${node.name}")
        val base = afd.createInputStream()
        var remaining = offset
        while (remaining > 0L) {
            val skipped = base.skip(remaining)
            if (skipped > 0L) {
                remaining -= skipped
            } else {
                if (base.read() < 0) break
                remaining -= 1
            }
        }
        return object : FilterInputStream(base) {
            override fun close() {
                try {
                    super.close()
                } finally {
                    afd.close()
                }
            }
        }
    }

    override fun readRange(node: FsNode, offset: Long, maxBytes: Int): ByteArray {
        openStream(node, offset).use { input ->
            val out = ByteArrayOutputStream()
            val buf = ByteArray(16 * 1024)
            var remaining = maxBytes
            while (remaining > 0) {
                val n = input.read(buf, 0, minOf(buf.size, remaining))
                if (n < 0) break
                if (n == 0) continue
                out.write(buf, 0, n)
                remaining -= n
            }
            return out.toByteArray()
        }
    }
}
