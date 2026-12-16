package dev.phonebridge.storage

import dev.phonebridge.protocol.ProtocolError
import dev.phonebridge.protocol.fs.FsNode
import dev.phonebridge.protocol.fs.RootFs
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.io.InputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/**
 * [RootFs] over an app-private directory (used for the always-present `/inbox` root that
 * receives files shared to PhoneBridge from other apps). Supports reads and writes.
 */
class LocalFs(private val rootDir: File) : RootFs {

    private val realRoot: File = rootDir.also { it.mkdirs() }.canonicalFile

    private class Node(val file: File, val rel: String) : FsNode {
        override val docId: String get() = rel
        override val name: String get() = if (rel.isEmpty()) file.name else file.name
        override val isDir: Boolean get() = file.isDirectory
        override val size: Long get() = if (isDir) 0L else file.length()
        override val lastModifiedMs: Long? get() = file.lastModified().takeIf { it > 0L }
        override val mime: String
            get() = if (isDir) "inode/directory" else MIME_BY_EXT[file.extension.lowercase()] ?: "application/octet-stream"
    }

    private fun nodeFor(file: File): Node {
        val rel = file.canonicalPath.removePrefix(realRoot.canonicalPath).trimStart(File.separatorChar)
            .replace(File.separatorChar, '/')
        return Node(file, rel)
    }

    private fun child(dir: Node, name: String): File? {
        if (name.isEmpty() || name == "." || name == ".." || name.contains('/') || name.contains('\\')) return null
        val f = File(dir.file, name)
        val canonical = try {
            f.canonicalPath
        } catch (_: IOException) {
            return null
        }
        if (canonical != realRoot.canonicalPath && !canonical.startsWith(realRoot.canonicalPath + File.separator)) return null
        return f
    }

    override fun rootNode(): FsNode = nodeFor(realRoot)

    override fun queryNode(docId: String): FsNode? {
        if (!docId.startsWith("/") && docId.contains("..")) return null
        val relSegs = docId.split('/').filter { it.isNotEmpty() }
        val file = if (relSegs.isEmpty()) realRoot else File(realRoot, relSegs.joinToString(File.separator))
        return if (file.exists()) nodeFor(file) else null
    }

    override fun children(dirDocId: String): List<FsNode> {
        val dir = queryNode(dirDocId) ?: return emptyList()
        if (!dir.isDir) return emptyList()
        val files = File(realRoot, dir.docId.replace('/', File.separatorChar)).listFiles() ?: return emptyList()
        val out = ArrayList<FsNode>()
        for (f in files) {
            if (Files.isSymbolicLink(f.toPath())) continue
            out.add(nodeFor(f))
        }
        return out
    }

    override fun resolve(relative: List<String>): FsNode? {
        var cur: Node = nodeFor(realRoot)
        for (seg in relative) {
            if (!cur.isDir) return null
            val next = child(cur, seg) ?: return null
            if (!next.exists()) return null
            cur = nodeFor(next)
        }
        return cur
    }

    override fun openStream(node: FsNode, offset: Long): InputStream {
        val file = File(realRoot, node.docId.replace('/', File.separatorChar))
        val input = FileInputStream(file)
        if (offset > 0L) input.channel.position(offset)
        return input
    }

    override fun readRange(node: FsNode, offset: Long, maxBytes: Int): ByteArray {
        if (maxBytes <= 0) return ByteArray(0)
        openStream(node, offset).use { input ->
            val out = java.io.ByteArrayOutputStream()
            val buf = ByteArray(16 * 1024)
            var remaining = maxBytes
            while (remaining > 0) {
                val n = input.read(buf, 0, minOf(buf.size, remaining))
                if (n < 0) break
                out.write(buf, 0, n)
                remaining -= n
            }
            return out.toByteArray()
        }
    }

    override fun writeFile(relative: List<String>, data: InputStream, size: Long, overwrite: Boolean): FsNode {
        require(relative.isNotEmpty()) { "relative path required" }
        val parent = resolve(relative.dropLast(1))
            ?: throw ProtocolError(404, "not_found", "parent directory not found: /${relative.joinToString("/")}")
        if (!parent.isDir) throw ProtocolError(400, "not_a_directory", "parent is not a directory: /${relative.joinToString("/")}")
        val name = relative.last()
        val parentFile = File(realRoot, if (parent.docId.isEmpty()) "" else parent.docId.replace('/', File.separatorChar))
        val target = File(parentFile, name)
        if (target.exists()) {
            if (target.isDirectory) throw ProtocolError(400, "not_a_file", "target is a directory: /${relative.joinToString("/")}")
            if (!overwrite) throw ProtocolError(409, "already_exists", "file already exists: /${relative.joinToString("/")}")
        }
        val tmp = File(parentFile, ".pb-tmp-${System.nanoTime()}")
        try {
            tmp.outputStream().use { out -> copy(data, out) }
            Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
        } catch (e: IOException) {
            tmp.delete()
            throw e
        }
        return nodeFor(target)
    }

    override fun mkdir(relative: List<String>, parents: Boolean): FsNode {
        require(relative.isNotEmpty()) { "relative path required" }
        val target = File(realRoot, relative.joinToString(File.separator))
        if (target.exists()) {
            throw ProtocolError(409, "already_exists", "already exists: /${relative.joinToString("/")}")
        }
        if (!parents) {
            val parent = target.parentFile
            if (parent == null || !parent.isDirectory) {
                throw ProtocolError(404, "not_found", "parent directory not found: /${relative.joinToString("/")}")
            }
        }
        if (!target.mkdirs() && !target.isDirectory) {
            throw IOException("cannot create directory: /${relative.joinToString("/")}")
        }
        return nodeFor(target)
    }

    override fun move(from: List<String>, to: List<String>, overwrite: Boolean): FsNode {
        require(from.isNotEmpty() && to.isNotEmpty()) { "relative paths required" }
        val src = resolve(from) ?: throw ProtocolError(404, "not_found", "path not found: /${from.joinToString("/")}")
        val dest = File(realRoot, to.joinToString(File.separator))
        val srcFile = File(realRoot, from.joinToString(File.separator))
        if (dest.exists()) {
            if (!overwrite) throw ProtocolError(409, "already_exists", "destination already exists: /${to.joinToString("/")}")
            if (srcFile.canonicalPath == dest.canonicalPath) throw ProtocolError(400, "bad_request", "source and destination are the same")
            if (src.isDir && dest.canonicalPath.startsWith(srcFile.canonicalPath + File.separator)) {
                throw ProtocolError(400, "bad_request", "cannot move a directory into itself")
            }
            if (!dest.deleteRecursively()) throw IOException("cannot replace destination")
        }
        val parent = dest.parentFile
        if (parent == null || !parent.isDirectory) {
            throw ProtocolError(404, "not_found", "destination parent not found: /${to.joinToString("/")}")
        }
        try {
            Files.move(srcFile.toPath(), dest.toPath())
        } catch (e: IOException) {
            throw IOException("cannot move: ${e.message}")
        }
        return nodeFor(dest)
    }

    companion object {
        private val MIME_BY_EXT = mapOf(
            "jpg" to "image/jpeg", "jpeg" to "image/jpeg", "png" to "image/png", "gif" to "image/gif",
            "webp" to "image/webp", "heic" to "image/heic", "bmp" to "image/bmp",
            "mp4" to "video/mp4", "mov" to "video/quicktime", "mkv" to "video/x-matroska",
            "mp3" to "audio/mpeg", "m4a" to "audio/mp4", "wav" to "audio/wav", "ogg" to "audio/ogg",
            "pdf" to "application/pdf", "txt" to "text/plain", "md" to "text/markdown",
            "log" to "text/plain", "json" to "application/json", "csv" to "text/csv",
            "html" to "text/html", "xml" to "application/xml", "zip" to "application/zip",
            "apk" to "application/vnd.android.package-archive",
        )

        private fun copy(input: InputStream, out: java.io.OutputStream) {
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                out.write(buf, 0, n)
            }
        }
    }

    private fun copy(input: InputStream, out: java.io.OutputStream) = Companion.copy(input, out)
}
