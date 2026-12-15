package dev.phonebridge.runtime

import android.os.Handler
import android.os.Looper
import java.util.concurrent.CopyOnWriteArraySet

/**
 * Single source of truth for link status. The service side publishes; readers use
 * [snapshot] or subscribe with [addListener] (listeners are always called on the main thread).
 */
class StatusStore {
    private val main = Handler(Looper.getMainLooper())
    private val listeners = CopyOnWriteArraySet<(LinkStatus) -> Unit>()

    @Volatile
    private var current = LinkStatus()

    fun snapshot(): LinkStatus = current

    fun publish(status: LinkStatus) {
        val next = status.copy(revision = current.revision + 1)
        current = next
        for (listener in listeners) {
            main.post { if (listener in listeners) listener(next) }
        }
    }

    fun addListener(listener: (LinkStatus) -> Unit) {
        listeners.add(listener)
    }

    fun removeListener(listener: (LinkStatus) -> Unit) {
        listeners.remove(listener)
    }
}
