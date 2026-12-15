package dev.phonebridge.runtime

/** Per-component state so the UI can tell "HTTP on, BLE degraded, P2P failed" apart. */
enum class ComponentState { Off, Starting, On, Degraded }

sealed interface P2pStatus {
    data object Off : P2pStatus
    data object Starting : P2pStatus
    data class On(val ip: String, val network: String?, val ownerName: String?) : P2pStatus
    data class Failed(val reason: String) : P2pStatus
}

/**
 * Immutable snapshot of the link session. Only [LinkOrchestrator] publishes it (through
 * [StatusStore]); screens and the notification read/subscribe to it.
 */
data class LinkStatus(
    val running: Boolean = false,
    val port: Int = 8787,
    /** Human-readable roots currently served, e.g. "/download → Download". */
    val roots: List<String> = emptyList(),
    val error: String? = null,
    val wakeLockHeld: Boolean = false,
    val lan: ComponentState = ComponentState.Off,
    val discovery: ComponentState = ComponentState.Off,
    val ble: ComponentState = ComponentState.Off,
    val p2p: P2pStatus = P2pStatus.Off,
    val revision: Long = 0,
)
