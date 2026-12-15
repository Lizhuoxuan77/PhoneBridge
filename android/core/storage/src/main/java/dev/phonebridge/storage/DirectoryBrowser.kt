package dev.phonebridge.storage

import android.content.ContentResolver
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.DocumentsContract
import dev.phonebridge.protocol.fs.FsNode
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Background SAF reading for the directory picker: one dedicated IO thread, results posted
 * back on the main thread. Keeps thread switching and SAF queries out of the Activity.
 * Call [close] from Activity.onDestroy.
 */
class DirectoryBrowser(private val resolver: ContentResolver) {
    private val io: ExecutorService = Executors.newSingleThreadExecutor { r ->
        Thread(r, "phonebridge-picker-io").apply { isDaemon = true }
    }
    private val main = Handler(Looper.getMainLooper())

    @Volatile
    private var closed = false

    /** Resolves the root node (document id + display name) of a granted storage tree. */
    fun loadTreeRoot(tree: String, onResult: (Result<FsNode>) -> Unit) {
        submit(onResult) {
            val uri = Uri.parse(tree)
            val docId = DocumentsContract.getTreeDocumentId(uri)
            SafFs(resolver, uri).queryNode(docId) ?: error("目录不存在或授权已失效")
        }
    }

    /** Lists the sub-directories of [dirDocId], sorted by name. */
    fun loadChildren(tree: String, dirDocId: String, onResult: (Result<List<FsNode>>) -> Unit) {
        submit(onResult) {
            SafFs(resolver, Uri.parse(tree), dirDocId)
                .children(dirDocId)
                .filter { it.isDir }
                .sortedWith(compareBy({ it.name.lowercase() }, { it.name }))
        }
    }

    private fun <T> submit(onResult: (Result<T>) -> Unit, block: () -> T) {
        if (closed) return
        io.execute {
            val result = runCatching(block)
            if (closed) return@execute
            main.post { if (!closed) onResult(result) }
        }
    }

    fun close() {
        closed = true
        main.removeCallbacksAndMessages(null)
        io.shutdownNow()
    }
}
