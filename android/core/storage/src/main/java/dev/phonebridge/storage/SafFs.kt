package dev.phonebridge.storage

import android.content.ContentResolver
import android.database.Cursor
import android.net.Uri
import android.provider.DocumentsContract
import dev.phonebridge.protocol.ProtocolError
import dev.phonebridge.protocol.fs.FsNode
import dev.phonebridge.protocol.fs.RootFs
import java.io.ByteArrayOutputStream
import java.io.FilterInputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream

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

    // ---------------------------------------------------------------------
    // Writes (M3): SAF document provider create / write / move / rename
    // ---------------------------------------------------------------------

    private fun docUri(docId: String): Uri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId)

    private fun mimeFor(name: String): String {
        val ext = name.substringAfterLast('.', "").lowercase()
        return MIME_BY_EXT[ext] ?: "application/octet-stream"
    }

    private fun copyStream(input: InputStream, out: OutputStream) {
        val buf = ByteArray(64 * 1024)
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            out.write(buf, 0, n)
        }
    }

    override fun writeFile(relative: List<String>, data: InputStream, size: Long, overwrite: Boolean): FsNode {
        if (relative.isEmpty()) throw ProtocolError(400, "bad_request", "cannot write to a shared root")
        val parent = resolve(relative.dropLast(1))
            ?: throw ProtocolError(404, "not_found", "parent directory not found: /${relative.joinToString("/")}")
        if (!parent.isDir) {
            throw ProtocolError(400, "not_a_directory", "parent is not a directory: /${relative.joinToString("/")}")
        }
        val name = relative.last()
        val existing = children(parent.docId).firstOrNull { it.name == name }
        if (existing != null) {
            if (existing.isDir) throw ProtocolError(400, "not_a_file", "target is a directory: /${relative.joinToString("/")}")
            if (!overwrite) throw ProtocolError(409, "already_exists", "file already exists: /${relative.joinToString("/")}")
            val out = resolver.openOutputStream(docUri(existing.docId), "wt")
                ?: throw IOException("cannot open $name for writing")
            out.use { copyStream(data, it) }
            return queryNode(existing.docId) ?: existing
        }
        val created = DocumentsContract.createDocument(resolver, docUri(parent.docId), mimeFor(name), name)
            ?: throw IOException("cannot create $name")
        val docId = DocumentsContract.getDocumentId(created)
        val out = resolver.openOutputStream(created, "w") ?: throw IOException("cannot open $name for writing")
        out.use { copyStream(data, it) }
        return queryNode(docId) ?: throw IOException("cannot stat $name after writing")
    }

    override fun mkdir(relative: List<String>, parents: Boolean): FsNode {
        if (relative.isEmpty()) throw ProtocolError(400, "bad_request", "cannot create a shared root")
        var current = rootNode()
        for ((i, seg) in relative.withIndex()) {
            if (!current.isDir) {
                throw ProtocolError(400, "not_a_directory", "not a directory: ${relative.take(i).joinToString("/")}")
            }
            val existing = children(current.docId).firstOrNull { it.name == seg }
            if (existing != null) {
                if (!existing.isDir) throw ProtocolError(409, "already_exists", "already exists: ${relative.take(i + 1).joinToString("/")}")
                if (i == relative.lastIndex) {
                    throw ProtocolError(409, "already_exists", "already exists: ${relative.joinToString("/")}")
                }
                current = existing
                continue
            }
            if (i < relative.lastIndex && !parents) {
                throw ProtocolError(404, "not_found", "parent directory not found: /${relative.joinToString("/")}")
            }
            val created = DocumentsContract.createDocument(
                resolver, docUri(current.docId), DocumentsContract.Document.MIME_TYPE_DIR, seg,
            ) ?: throw IOException("cannot create directory $seg")
            val node = queryNode(DocumentsContract.getDocumentId(created)) ?: throw IOException("cannot stat $seg")
            current = node
        }
        return current
    }

    override fun move(from: List<String>, to: List<String>, overwrite: Boolean): FsNode {
        if (from.isEmpty() || to.isEmpty()) throw ProtocolError(400, "bad_request", "relative paths required")
        val srcParent = resolve(from.dropLast(1))
            ?: throw ProtocolError(404, "not_found", "path not found: /${from.joinToString("/")}")
        if (!srcParent.isDir) throw ProtocolError(400, "not_a_directory", "not a directory: /${from.dropLast(1).joinToString("/")}")
        val src = children(srcParent.docId).firstOrNull { it.name == from.last() }
            ?: throw ProtocolError(404, "not_found", "path not found: /${from.joinToString("/")}")
        val destParent = resolve(to.dropLast(1))
            ?: throw ProtocolError(404, "not_found", "destination parent not found: /${to.joinToString("/")}")
        if (!destParent.isDir) throw ProtocolError(400, "not_a_directory", "destination parent is not a directory")
        val destName = to.last()
        val dest = children(destParent.docId).firstOrNull { it.name == destName }
        val sameParent = srcParent.docId == destParent.docId
        if (dest != null) {
            if (dest.docId == src.docId) {
                if (destName == src.name) throw ProtocolError(400, "bad_request", "source and destination are the same")
            } else {
                if (!overwrite) throw ProtocolError(409, "already_exists", "destination already exists: /${to.joinToString("/")}")
                val deleted = DocumentsContract.deleteDocument(resolver, docUri(dest.docId))
                if (!deleted) throw IOException("cannot replace destination")
            }
        }
        if (sameParent) {
            val renamed = DocumentsContract.renameDocument(resolver, docUri(src.docId), destName)
                ?: throw IOException("provider cannot rename ${src.name}")
            val renamedId = DocumentsContract.getDocumentId(renamed)
            return queryNode(renamedId) ?: throw IOException("cannot stat $destName")
        }
        val moved = DocumentsContract.moveDocument(
            resolver, docUri(src.docId), docUri(srcParent.docId), docUri(destParent.docId),
        ) ?: throw IOException("provider cannot move ${src.name}")
        var finalUri = moved
        if (src.name != destName) {
            finalUri = DocumentsContract.renameDocument(resolver, moved, destName) ?: moved
        }
        val movedId = DocumentsContract.getDocumentId(finalUri)
        return queryNode(movedId) ?: throw IOException("cannot stat $destName")
    }

    private companion object {
        val MIME_BY_EXT = mapOf(
            "jpg" to "image/jpeg", "jpeg" to "image/jpeg", "png" to "image/png", "gif" to "image/gif",
            "webp" to "image/webp", "heic" to "image/heic", "bmp" to "image/bmp",
            "mp4" to "video/mp4", "mov" to "video/quicktime", "mkv" to "video/x-matroska",
            "mp3" to "audio/mpeg", "m4a" to "audio/mp4", "wav" to "audio/wav", "ogg" to "audio/ogg",
            "pdf" to "application/pdf", "txt" to "text/plain", "md" to "text/markdown",
            "log" to "text/plain", "json" to "application/json", "csv" to "text/csv",
            "html" to "text/html", "xml" to "application/xml", "zip" to "application/zip",
            "apk" to "application/vnd.android.package-archive",
        )
    }
}
