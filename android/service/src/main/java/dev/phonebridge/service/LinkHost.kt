package dev.phonebridge.service

import dev.phonebridge.protocol.AuditLog
import dev.phonebridge.runtime.LinkLog
import dev.phonebridge.runtime.StatusStore
import dev.phonebridge.storage.AppSettings
import dev.phonebridge.storage.FileSecurityStore
import dev.phonebridge.storage.ShareStore

/**
 * What the Application object exposes to screens and to the link service (created once in
 * `AppGraph`). Implemented by `dev.phonebridge.app.PhoneBridgeApp`.
 */
interface LinkHost {
    val statusStore: StatusStore
    val linkLog: LinkLog
    val appSettings: AppSettings
    val shareStore: ShareStore
    val fileSecurity: FileSecurityStore
    val pairing: PairingController
    val writeApprovals: WriteApprovalController
    val audit: AuditLog
}
