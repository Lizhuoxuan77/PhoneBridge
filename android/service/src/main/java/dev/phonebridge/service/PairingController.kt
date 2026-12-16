package dev.phonebridge.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import android.os.Handler
import android.os.Looper
import dev.phonebridge.protocol.AuditLog
import dev.phonebridge.protocol.PairRequestInfo
import dev.phonebridge.protocol.PairingCrypto
import dev.phonebridge.protocol.PairingServer
import dev.phonebridge.storage.PairedDevice
import dev.phonebridge.storage.PairedDevicesStore
import java.util.concurrent.CopyOnWriteArraySet

/** Observable state for the home screen: pending pairing requests and paired computers. */
data class PairingUiState(
    val pending: List<PairRequestInfo> = emptyList(),
    val devices: List<PairedDevice> = emptyList(),
)

/**
 * Android-side owner of the pairing flow: wraps the pure-JVM [PairingServer], persists
 * approved devices, notifies the UI, and posts a high-priority approval notification when
 * the app is in the background. Owned by the Application (AppGraph) so it survives service
 * and activity restarts.
 */
class PairingController(
    private val context: Context,
    private val store: PairedDevicesStore,
    private val audit: AuditLog? = null,
    private val log: (String) -> Unit,
) : PairingServer.Listener {

    private val identity = DeviceIdentityProvider.read(context.contentResolver)
    val server = PairingServer(identity.deviceId, identity.deviceName, "android").also { it.listener = this }

    private val main = Handler(Looper.getMainLooper())
    private val listeners = CopyOnWriteArraySet<(PairingUiState) -> Unit>()

    @Volatile
    private var pending: List<PairRequestInfo> = emptyList()

    /** True while the home Activity is visible (the alert dialog is shown instead of a notification). */
    @Volatile
    var uiVisible: Boolean = false
        set(value) {
            field = value
            if (value) {
                main.post { cancelNotification() }
            } else {
                val first = pending.firstOrNull()
                if (first != null) main.post { postNotification(first) }
            }
        }

    init {
        ensureChannel()
    }

    fun state(): PairingUiState = PairingUiState(pending = pending, devices = store.list())

    fun addListener(listener: (PairingUiState) -> Unit) {
        listeners.add(listener)
    }

    fun removeListener(listener: (PairingUiState) -> Unit) {
        listeners.remove(listener)
    }

    /** Validate a device credential presented over HTTP (the legacy token is checked by the server). */
    fun isValidDeviceToken(token: String): Boolean = store.isValidToken(token)

    /** Identify the paired computer behind a device token (for write approvals and audit). */
    fun identifyToken(token: String): PairedDevice? = store.identify(token)

    fun approve(pairId: String): Boolean {
        val req = pending.firstOrNull { it.pairId == pairId }
        val ok = server.approve(pairId)
        if (ok && req != null) log("已允许电脑配对：${req.clientName}")
        return ok
    }

    fun deny(pairId: String): Boolean {
        val req = pending.firstOrNull { it.pairId == pairId }
        val ok = server.deny(pairId)
        if (ok && req != null) {
            log("已拒绝电脑配对：${req.clientName}")
            audit?.log("pair.deny", req.clientId, req.clientName, ok = false, detail = "denied on phone")
        }
        return ok
    }

    fun revoke(clientId: String) {
        val removed = store.list().firstOrNull { it.clientId == clientId }
        if (store.remove(clientId)) {
            log("已解除配对：${removed?.name ?: clientId}")
            audit?.log("pair.revoke", removed?.clientId ?: clientId, removed?.name ?: clientId)
            publishState()
        }
    }

    fun revokeAll() {
        if (store.count() > 0) {
            store.removeAll()
            log("已解除全部配对电脑")
            audit?.log("pair.revoke_all", "all", "全部电脑")
            publishState()
        }
    }

    /** Drop pending requests when the link service stops. */
    fun onServiceStopped() {
        // PairingServer retains terminal records briefly; deny pending ones so PCs fail fast.
        for (req in pending) server.deny(req.pairId)
        pending = emptyList()
        main.post { cancelNotification() }
        publishState()
    }

    override fun onPendingChanged(pending: List<PairRequestInfo>) {
        this.pending = pending
        if (pending.isEmpty()) {
            main.post { cancelNotification() }
        } else {
            val first = pending.first()
            log("收到电脑配对请求：${first.clientName}（${first.clientPlatform}）· 核对码 ${first.displayCode}")
            if (!uiVisible) main.post { this.pending.firstOrNull()?.let { postNotification(it) } }
            val delay = (first.expiresAtMs - System.currentTimeMillis()).coerceAtLeast(0L) + 80
            main.postDelayed({
                server.pruneAndList()
                publishState()
            }, delay)
        }
        publishState()
    }

    override fun onApproved(request: PairRequestInfo, deviceToken: String) {
        store.add(
            PairedDevice(
                clientId = request.clientId,
                name = request.clientName,
                platform = request.clientPlatform,
                tokenHash = PairingCrypto.sha256Hex(deviceToken),
                pairedAtMs = System.currentTimeMillis(),
            ),
        )
        audit?.log("pair.approve", request.clientId, request.clientName, path = identity.deviceId, ok = true)
    }

    private fun publishState() {
        val snapshot = state()
        main.post {
            for (listener in listeners) {
                if (listener in listeners) listener(snapshot)
            }
        }
    }

    // ---------------------------------------------------------------------
    // Pairing notification (background path)
    // ---------------------------------------------------------------------

    private fun ensureChannel() {
        val nm = context.getSystemService(NotificationManager::class.java) ?: return
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "配对请求", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "电脑请求配对时的弹窗通知（含核对码与允许/拒绝按钮）"
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                setShowBadge(true)
            },
        )
    }

    private fun postNotification(req: PairRequestInfo) {
        val nm = context.getSystemService(NotificationManager::class.java) ?: return
        val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
            ?.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
            ?: Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER).setPackage(context.packageName)
        val open = PendingIntent.getActivity(
            context,
            10,
            launch,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val approve = PendingIntent.getBroadcast(
            context,
            11,
            Intent(context, PairingActionReceiver::class.java)
                .setAction(PairingActionReceiver.ACTION_APPROVE)
                .putExtra(PairingActionReceiver.EXTRA_PAIR_ID, req.pairId),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val deny = PendingIntent.getBroadcast(
            context,
            12,
            Intent(context, PairingActionReceiver::class.java)
                .setAction(PairingActionReceiver.ACTION_DENY)
                .putExtra(PairingActionReceiver.EXTRA_PAIR_ID, req.pairId),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_link)
            .setContentTitle("允许 ${req.clientName} 访问？")
            .setContentText("核对码 ${req.displayCode} · ${req.clientPlatform} · 点击查看")
            .setStyle(Notification.BigTextStyle().bigText("电脑 ${req.clientName} 请求配对访问。\n请核对电脑上显示的 6 位核对码：${req.displayCode}"))
            .setContentIntent(open)
            .setAutoCancel(true)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setCategory(Notification.CATEGORY_CALL)
            .setOnlyAlertOnce(false)
            .addAction(
                Notification.Action.Builder(
                    Icon.createWithResource(context, R.drawable.ic_stat_disconnect),
                    "拒绝",
                    deny,
                ).build(),
            )
            .addAction(
                Notification.Action.Builder(
                    Icon.createWithResource(context, R.drawable.ic_stat_link),
                    "允许",
                    approve,
                ).build(),
            )
            .build()
        nm.notify(PAIR_NOTIF_ID, notification)
    }

    private fun cancelNotification() {
        context.getSystemService(NotificationManager::class.java)?.cancel(PAIR_NOTIF_ID)
    }

    companion object {
        const val CHANNEL_ID = "pairing_request"
        const val PAIR_NOTIF_ID = 2
    }
}
