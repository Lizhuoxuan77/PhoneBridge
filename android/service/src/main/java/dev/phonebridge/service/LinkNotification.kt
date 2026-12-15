package dev.phonebridge.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import android.os.Build
import dev.phonebridge.runtime.LinkActions

/**
 * Builds the ongoing "PhoneBridge 运行中" notification with the 「断开连接」 action.
 * Rendering only; [LinkService] owns posting/updating it.
 * The content intent is resolved through the package's launcher intent so this module does not
 * need to know the home screen's Activity class.
 */
class LinkNotification(private val context: Context) {

    fun ensureChannel() {
        val nm = context.getSystemService(NotificationManager::class.java) ?: return
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "PhoneBridge 连接", NotificationManager.IMPORTANCE_LOW).apply {
                description = "PhoneBridge 运行时的常驻通知（含断开连接按钮）"
                setShowBadge(false)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            },
        )
    }

    fun build(text: String): Notification {
        val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
            ?.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
            ?: Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER).setPackage(context.packageName)
        val open = PendingIntent.getActivity(
            context,
            0,
            launch,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val disconnect = PendingIntent.getService(
            context,
            1,
            Intent(context, LinkService::class.java).setAction(LinkActions.ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val builder = Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_link)
            .setContentTitle(TITLE)
            .setContentText(text)
            .setSubText(SUBTEXT)
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_SERVICE)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .addAction(
                Notification.Action.Builder(
                    Icon.createWithResource(context, R.drawable.ic_stat_disconnect),
                    "断开连接",
                    disconnect,
                ).build(),
            )
        if (Build.VERSION.SDK_INT >= 31) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        }
        return builder.build()
    }

    companion object {
        const val NOTIF_ID = 1
        const val TITLE = "PhoneBridge 运行中"
        const val SUBTEXT = "通知栏常驻 · CPU 保持唤醒"
        private const val CHANNEL_ID = "link"
    }
}
