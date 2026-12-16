package dev.phonebridge.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Handles the 「允许 / 拒绝」 action buttons on the write-approval notification. */
class WriteActionReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent?) {
        val host = context.applicationContext as? LinkHost ?: return
        val approvalId = intent?.getStringExtra(EXTRA_APPROVAL_ID) ?: return
        when (intent.action) {
            ACTION_APPROVE -> host.writeApprovals.approve(approvalId)
            ACTION_DENY -> host.writeApprovals.deny(approvalId)
        }
    }

    companion object {
        const val ACTION_APPROVE = "dev.phonebridge.app.action.WRITE_APPROVE"
        const val ACTION_DENY = "dev.phonebridge.app.action.WRITE_DENY"
        const val EXTRA_APPROVAL_ID = "approval_id"
    }
}
