package dev.phonebridge.app

import android.content.Context
import dev.phonebridge.runtime.LinkLog
import dev.phonebridge.runtime.StatusStore
import dev.phonebridge.storage.AppSettings
import dev.phonebridge.storage.ShareStore

/** Single manual-DI assembly point for the app (no DI framework by design). */
class AppGraph(context: Context) {
    val appSettings: AppSettings = AppSettings.open(context)
    val shareStore: ShareStore = ShareStore(context.getSharedPreferences(AppSettings.PREFS, Context.MODE_PRIVATE))
    val linkLog: LinkLog = LinkLog()
    val statusStore: StatusStore = StatusStore()
}
