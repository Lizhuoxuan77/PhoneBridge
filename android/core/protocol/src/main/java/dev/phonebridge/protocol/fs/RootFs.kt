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
 * Storage SPI consumed by the HTTP transport. The Android implementation is
 * `dev.phonebridge.storage.SafFs`; tests can plug an in-memory or temp-dir implementation.
 * [resolve] takes segments relative to the root of this view and never leaves it.
 */
interface RootFs {
    fun rootNode(): FsNode
    fun queryNode(docId: String): FsNode?
    fun children(dirDocId: String): List<FsNode>
    fun resolve(relative: List<String>): FsNode?
    fun openStream(node: FsNode, offset: Long = 0L): InputStream
    fun readRange(node: FsNode, offset: Long, maxBytes: Int): ByteArray
}

/** One shared directory exposed as a virtual root `/<alias>`. */
data class ServedRoot(val alias: String, val name: String, val fs: RootFs)
