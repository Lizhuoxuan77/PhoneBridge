package dev.phonebridge.runtime

/** Commands the UI / notification can send to [dev.phonebridge.service.LinkService]. */
enum class LinkCommand { START, STOP, RELOAD_ROOTS }

object LinkActions {
    const val ACTION_START = "dev.phonebridge.app.action.START"
    const val ACTION_STOP = "dev.phonebridge.app.action.STOP"
    const val ACTION_RELOAD_ROOTS = "dev.phonebridge.app.action.RELOAD_ROOTS"

    fun actionOf(command: LinkCommand): String = when (command) {
        LinkCommand.START -> ACTION_START
        LinkCommand.STOP -> ACTION_STOP
        LinkCommand.RELOAD_ROOTS -> ACTION_RELOAD_ROOTS
    }
}
