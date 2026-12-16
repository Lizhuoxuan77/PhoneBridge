package dev.phonebridge.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Handles the 「允许 / 拒绝」 action buttons on the pairing notification. */
class PairingActionReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent?) {
        val host = context.applicationContext as? LinkHost ?: return
        val pairId = intent?.getStringExtra(EXTRA_PAIR_ID) ?: return
        when (intent.action) {
            ACTION_APPROVE -> host.pairing.approve(pairId)
            ACTION_DENY -> host.pairing.deny(pairId)
        }
    }

    companion object {
        const val ACTION_APPROVE = "dev.phonebridge.app.action.PAIR_APPROVE"
        const val ACTION_DENY = "dev.phonebridge.app.action.PAIR_DENY"
        const val EXTRA_PAIR_ID = "pair_id"
    }
}
