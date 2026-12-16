package dev.phonebridge.feature.link.inbox

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.OpenableColumns
import android.widget.Toast
import java.io.File
import java.io.FileOutputStream

/**
 * Receives ACTION_SEND / ACTION_SEND_MULTIPLE shares from other apps and copies the shared
 * file(s) (or text) into the app-private `inbox` directory, which is always served as the
 * virtual root `/inbox`. Runs without UI and finishes immediately.
 */
class ShareReceiveActivity : Activity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val count = try {
            handle(intent)
        } catch (e: Exception) {
            0
        }
        if (count > 0) {
            Toast.makeText(this, "已发送 $count 项到 PhoneBridge 收件箱", Toast.LENGTH_SHORT).show()
        } else {
            Toast.makeText(this, "没有可接收的内容", Toast.LENGTH_SHORT).show()
        }
        finish()
    }

    private fun handle(intent: Intent?): Int {
        if (intent == null) return 0
        val inbox = File(filesDir, "inbox").also { it.mkdirs() }
        val uris = ArrayList<Uri>()
        when (intent.action) {
            Intent.ACTION_SEND -> {
                @Suppress("DEPRECATION")
                (intent.getParcelableExtra(Intent.EXTRA_STREAM) as? Uri)?.let { uris.add(it) }
            }
            Intent.ACTION_SEND_MULTIPLE -> {
                @Suppress("DEPRECATION")
                intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)?.let { uris.addAll(it) }
            }
        }
        var count = 0
        for (uri in uris) {
            if (copyUri(uri, inbox)) count++
        }
        if (count == 0) {
            val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
            if (!text.isNullOrBlank()) {
                val name = uniqueName(inbox, "shared-${System.currentTimeMillis()}.txt")
                runCatching {
                    File(inbox, name).writeText(text, Charsets.UTF_8)
                    count++
                }
            }
        }
        return count
    }

    private fun displayName(uri: Uri): String {
        runCatching {
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (idx >= 0) {
                        val v = c.getString(idx)
                        if (!v.isNullOrBlank()) return sanitize(v)
                    }
                }
            }
        }
        val last = uri.lastPathSegment ?: return "shared-${System.currentTimeMillis()}"
        return sanitize(last.substringAfterLast('/'))
    }

    private fun sanitize(raw: String): String {
        val cleaned = raw.replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001f]"), "_").trim('.', ' ')
        return cleaned.ifEmpty { "shared-${System.currentTimeMillis()}" }.take(120)
    }

    private fun uniqueName(dir: File, name: String): String {
        if (!File(dir, name).exists()) return name
        val dot = name.lastIndexOf('.')
        val base = if (dot > 0) name.substring(0, dot) else name
        val ext = if (dot > 0) name.substring(dot) else ""
        var i = 2
        while (File(dir, "$base-$i$ext").exists()) i++
        return "$base-$i$ext"
    }

    private fun copyUri(uri: Uri, inbox: File): Boolean {
        val name = uniqueName(inbox, displayName(uri))
        val target = File(inbox, name)
        val tmp = File(inbox, ".pb-tmp-${System.nanoTime()}")
        return try {
            val input = contentResolver.openInputStream(uri) ?: return false
            input.use { src ->
                FileOutputStream(tmp).use { out ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = src.read(buf)
                        if (n < 0) break
                        out.write(buf, 0, n)
                    }
                }
            }
            if (!tmp.renameTo(target)) {
                tmp.delete()
                return false
            }
            true
        } catch (e: Exception) {
            tmp.delete()
            false
        }
    }
}
