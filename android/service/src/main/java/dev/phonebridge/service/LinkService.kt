package dev.phonebridge.service

import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import dev.phonebridge.runtime.LinkActions
import dev.phonebridge.runtime.LinkCommand
import dev.phonebridge.runtime.LinkStatus
import dev.phonebridge.runtime.P2pStatus

/**
 * Thin foreground-service shell: dispatches [LinkCommand]s to [LinkOrchestrator], shows the
 * ongoing notification (with 「断开连接」) and keeps working in the background — also after the
 * UI task is swiped away. All heavy lifting lives in the orchestrator and transports.
 */
class LinkService : Service() {

    private lateinit var host: LinkHost
    private lateinit var notification: LinkNotification
    private lateinit var orchestrator: LinkOrchestrator

    private val statusListener: (LinkStatus) -> Unit = { status ->
        when {
            status.running -> {
                val nm = getSystemService(NotificationManager::class.java)
                nm?.notify(LinkNotification.NOTIF_ID, notification.build(statusText(status)))
            }
            status.error != null -> {
                // Start failed: don't stay in the foreground without a server.
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
        }
    }

    override fun onCreate() {
        super.onCreate()
        host = application as LinkHost
        notification = LinkNotification(this).also { it.ensureChannel() }
        orchestrator = LinkOrchestrator(
            applicationContext,
            host,
            WakeLockHolder(applicationContext) { host.linkLog.log(it) },
        )
        host.statusStore.addListener(statusListener)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        return when (intent?.action) {
            LinkActions.ACTION_START -> {
                startForegroundCompat(notification.build("正在启动…"))
                orchestrator.start()
                START_STICKY
            }
            LinkActions.ACTION_RELOAD_ROOTS -> {
                val roots = host.shareStore.loadRoots(contentResolver)
                if (roots.isEmpty()) {
                    stopLink()
                    START_NOT_STICKY
                } else {
                    host.linkLog.log("共享目录已更新（${roots.size} 个），重启服务")
                    startForegroundCompat(notification.build("正在重启…"))
                    orchestrator.start()
                    START_STICKY
                }
            }
            LinkActions.ACTION_STOP -> {
                stopLink()
                START_NOT_STICKY
            }
            null -> {
                // System restarted the sticky service after killing the process: resume if configured.
                if (!host.statusStore.snapshot().running) {
                    if (host.shareStore.loadRoots(contentResolver).isEmpty()) {
                        stopSelf()
                        return START_NOT_STICKY
                    }
                    startForegroundCompat(notification.build("正在启动…"))
                    orchestrator.start()
                }
                START_STICKY
            }
            else -> START_STICKY
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    /** Swiping the app from recents must not stop sharing; the notification keeps the service alive. */
    override fun onTaskRemoved(rootIntent: Intent?) {
        host.linkLog.log("界面任务已移除，服务继续在后台运行")
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        host.statusStore.removeListener(statusListener)
        orchestrator.stop()
        runCatching { stopForeground(STOP_FOREGROUND_REMOVE) }
        super.onDestroy()
    }

    private fun stopLink() {
        orchestrator.stop()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun statusText(status: LinkStatus): String {
        val base = "端口 ${status.port} · ${status.roots.size} 个目录"
        val p2p = status.p2p
        return if (p2p is P2pStatus.On) "$base · P2P ${p2p.ip}" else "$base · 等待电脑连接"
    }

    private fun startForegroundCompat(notification: android.app.Notification) {
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(LinkNotification.NOTIF_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE)
        } else {
            startForeground(LinkNotification.NOTIF_ID, notification)
        }
    }

    companion object {
        /** Builds the explicit intent that sends [command] to this service. */
        fun command(context: Context, command: LinkCommand): Intent =
            Intent(context, LinkService::class.java).setAction(LinkActions.actionOf(command))
    }
}
