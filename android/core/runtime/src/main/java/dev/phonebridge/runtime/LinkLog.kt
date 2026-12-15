package dev.phonebridge.runtime

import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** In-memory ring of the last 80 timestamped log lines, shared by service, transports and UI. */
class LinkLog {
    private val lines = ArrayDeque<String>()
    private val timeFormat = SimpleDateFormat("HH:mm:ss", Locale.US)

    fun log(message: String) {
        synchronized(lines) {
            lines.addLast("${timeFormat.format(Date())} $message")
            while (lines.size > 80) lines.removeFirst()
        }
    }

    fun text(): String = synchronized(lines) { lines.joinToString("\n") }
}
