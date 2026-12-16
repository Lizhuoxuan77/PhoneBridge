package dev.phonebridge.protocol.fs

import java.io.InputStream

/** Storage-agnostic metadata for one file system node; SAF nodes implement this on Android. */
interface FsNode {
    val docId: String
    val name: String
    val mime: String
    val size: Long
    val lastModifiedMs: Long?
    val isDir: Boolean
}

/**
 * Storage SPI consumed by the HTTP transport. Implementations:
 * `dev.phonebridge.storage.SafFs` (SAF tree), `dev.phonebridge.storage.LocalFs` (app private dir)
 * and the HarmonyOS `HarmonyRootFs`. Tests plug in-memory implementations.
 *
 * Read methods are mandatory. Write methods default to failing with
 * [UnsupportedOperationException]; writable implementations override them.
 */
interface RootFs {
    fun rootNode(): FsNode
    fun queryNode(docId: String): FsNode?
    fun children(dirDocId: String): List<FsNode>
    fun resolve(relative: List<String>): FsNode?
    fun openStream(node: FsNode, offset: Long = 0L): InputStream
    fun readRange(node: FsNode, offset: Long, maxBytes: Int): ByteArray

    /**
     * Create or overwrite a file at [relative] (relative to the root; non-empty). Parent must
     * exist. Throws `ProtocolError(409 already_exists)` when the target exists and !overwrite.
     */
    fun writeFile(relative: List<String>, data: InputStream, size: Long, overwrite: Boolean): FsNode =
        throw UnsupportedOperationException("read-only root fs")

    /** Create a directory; with [parents] all missing ancestors are created too. */
    fun mkdir(relative: List<String>, parents: Boolean): FsNode =
        throw UnsupportedOperationException("read-only root fs")

    /** Move/rename inside the same root; destination parent must exist. */
    fun move(from: List<String>, to: List<String>, overwrite: Boolean): FsNode =
        throw UnsupportedOperationException("read-only root fs")
}

/** One shared directory exposed as a virtual root `/<alias>`. */
data class ServedRoot(val alias: String, val name: String, val fs: RootFs, val writable: Boolean = false)
