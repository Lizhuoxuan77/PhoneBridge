package dev.phonebridge.app

import android.app.Application
import dev.phonebridge.protocol.AuditLog
import dev.phonebridge.runtime.LinkLog
import dev.phonebridge.runtime.StatusStore
import dev.phonebridge.service.LinkHost
import dev.phonebridge.service.PairingController
import dev.phonebridge.service.WriteApprovalController
import dev.phonebridge.storage.AppSettings
import dev.phonebridge.storage.FileSecurityStore
import dev.phonebridge.storage.ShareStore

/**
 * Application object = host of the manually assembled [AppGraph]. Screens and [LinkService]
 * reach stores through the [LinkHost] interface, so feature modules never depend on `:app`.
 */
class PhoneBridgeApp : Application(), LinkHost {
    private lateinit var graph: AppGraph

    override fun onCreate() {
        super.onCreate()
        graph = AppGraph(this)
    }

    override val statusStore: StatusStore get() = graph.statusStore
    override val linkLog: LinkLog get() = graph.linkLog
    override val appSettings: AppSettings get() = graph.appSettings
    override val shareStore: ShareStore get() = graph.shareStore
    override val fileSecurity: FileSecurityStore get() = graph.fileSecurity
    override val pairing: PairingController get() = graph.pairing
    override val writeApprovals: WriteApprovalController get() = graph.writeApprovals
    override val audit: AuditLog get() = graph.audit
}
