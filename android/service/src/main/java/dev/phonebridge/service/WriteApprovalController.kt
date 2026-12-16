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
import dev.phonebridge.protocol.WriteApprovalInfo
import dev.phonebridge.protocol.WriteApprovalServer
import java.util.concurrent.CopyOnWriteArraySet

/** Observable state for the home screen: pending write approvals from the PC. */
data class WriteUiState(
    val pending: List<WriteApprovalInfo> = emptyList(),
)

/**
 * Android-side owner of the M3 write-approval flow: wraps the pure-JVM [WriteApprovalServer],
 * notifies the UI (in-app dialog while visible) and posts a high-priority notification with
 * 允许/拒绝 actions when the app is in the background.
 */
class WriteApprovalController(
    private val context: Context,
    private val audit: AuditLog,
    private val log: (String) -> Unit,
) : WriteApprovalServer.Listener {

    val server = WriteApprovalServer(audit).also { it.listener = this }

    private val main = Handler(Looper.getMainLooper())
    private val listeners = CopyOnWriteArraySet<(WriteUiState) -> Unit>()

    @Volatile
    private var pending: List<WriteApprovalInfo> = emptyList()

    /** True while the home Activity is visible (an AlertDialog is shown instead of a notification). */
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

    fun state(): WriteUiState = WriteUiState(pending = pending)

    fun addListener(listener: (WriteUiState) -> Unit) {
        listeners.add(listener)
    }

    fun removeListener(listener: (WriteUiState) -> Unit) {
        listeners.remove(listener)
    }

    fun approve(approvalId: String): Boolean {
        val req = pending.firstOrNull { it.approvalId == approvalId }
        val ok = server.approve(approvalId)
        if (ok && req != null) log("已允许：${req.title.removePrefix("允许").removeSuffix("？")} ${req.summary()}")
        return ok
    }

    fun deny(approvalId: String): Boolean {
        val req = pending.firstOrNull { it.approvalId == approvalId }
        val ok = server.deny(approvalId)
        if (ok && req != null) log("已拒绝：${req.summary()}")
        return ok
    }

    fun onServiceStopped() {
        server.onServiceStopped()
        pending = emptyList()
        main.post { cancelNotification() }
        publishState()
    }

    override fun onPendingChanged(pending: List<WriteApprovalInfo>) {
        this.pending = pending
        if (pending.isEmpty()) {
            main.post { cancelNotification() }
        } else {
            val first = pending.first()
            log("电脑请求写入：${first.clientName} · ${first.summary()}")
            if (!uiVisible) main.post { this.pending.firstOrNull()?.let { postNotification(it) } }
            val delay = (first.expiresAtMs - System.currentTimeMillis()).coerceAtLeast(0L) + 80
            main.postDelayed({
                server.pruneAndList()
                publishState()
            }, delay)
        }
        publishState()
    }

    override fun onFinished(info: WriteApprovalInfo, decision: String) {
        log("写入操作${info.action}：$decision · ${info.summary()}")
        publishState()
    }

    private fun publishState() {
        val snapshot = state()
        main.post {
            for (listener in listeners) {
                if (listener in listeners) listener(snapshot)
            }
        }
    }

    private fun ensureChannel() {
        val nm = context.getSystemService(NotificationManager::class.java) ?: return
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "写入确认", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "电脑请求写入/删除手机文件时的确认通知（含允许/拒绝按钮）"
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                setShowBadge(true)
            },
        )
    }

    private fun postNotification(req: WriteApprovalInfo) {
        val nm = context.getSystemService(NotificationManager::class.java) ?: return
        val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
            ?.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
            ?: Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER).setPackage(context.packageName)
        val open = PendingIntent.getActivity(
            context, 20, launch, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val approve = PendingIntent.getBroadcast(
            context, 21,
            Intent(context, WriteActionReceiver::class.java)
                .setAction(WriteActionReceiver.ACTION_APPROVE)
                .putExtra(WriteActionReceiver.EXTRA_APPROVAL_ID, req.approvalId),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val deny = PendingIntent.getBroadcast(
            context, 22,
            Intent(context, WriteActionReceiver::class.java)
                .setAction(WriteActionReceiver.ACTION_DENY)
                .putExtra(WriteActionReceiver.EXTRA_APPROVAL_ID, req.approvalId),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_link)
            .setContentTitle(req.title)
            .setContentText("${req.clientName} · ${req.summary()}")
            .setStyle(Notification.BigTextStyle().bigText("电脑 ${req.clientName} 请求：${req.summary()}\n点「允许」后才会执行；拒绝或 60 秒未处理不会改动任何文件。"))
            .setContentIntent(open)
            .setAutoCancel(true)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setCategory(Notification.CATEGORY_CALL)
            .setOnlyAlertOnce(false)
            .addAction(Notification.Action.Builder(Icon.createWithResource(context, R.drawable.ic_stat_disconnect), "拒绝", deny).build())
            .addAction(Notification.Action.Builder(Icon.createWithResource(context, R.drawable.ic_stat_link), "允许", approve).build())
            .build()
        nm.notify(NOTIF_ID, notification)
    }

    private fun cancelNotification() {
        context.getSystemService(NotificationManager::class.java)?.cancel(NOTIF_ID)
    }

    companion object {
        const val CHANNEL_ID = "write_approval"
        const val NOTIF_ID = 3
    }
}
