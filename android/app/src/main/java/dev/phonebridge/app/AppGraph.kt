package dev.phonebridge.app

import android.content.Context
import dev.phonebridge.protocol.AuditLog
import dev.phonebridge.runtime.LinkLog
import dev.phonebridge.runtime.StatusStore
import dev.phonebridge.service.PairingController
import dev.phonebridge.service.WriteApprovalController
import dev.phonebridge.storage.AppSettings
import dev.phonebridge.storage.FileSecurityStore
import dev.phonebridge.storage.PairedDevicesStore
import dev.phonebridge.storage.ShareStore

/** Single manual-DI assembly point for the app (no DI framework by design). */
class AppGraph(context: Context) {
    val appSettings: AppSettings = AppSettings.open(context)
    val shareStore: ShareStore = ShareStore(context.getSharedPreferences(AppSettings.PREFS, Context.MODE_PRIVATE))
    val fileSecurity: FileSecurityStore = FileSecurityStore(context.getSharedPreferences(AppSettings.PREFS, Context.MODE_PRIVATE))
    val pairedDevices: PairedDevicesStore =
        PairedDevicesStore.open(context.getSharedPreferences(AppSettings.PREFS, Context.MODE_PRIVATE))
    val linkLog: LinkLog = LinkLog()
    val statusStore: StatusStore = StatusStore()
    val audit: AuditLog = AuditLog()
    val pairing: PairingController = PairingController(context.applicationContext, pairedDevices, audit) { linkLog.log(it) }
    val writeApprovals: WriteApprovalController =
        WriteApprovalController(context.applicationContext, audit) { linkLog.log(it) }
}
