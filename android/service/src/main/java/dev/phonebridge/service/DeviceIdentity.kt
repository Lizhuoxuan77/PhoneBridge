package dev.phonebridge.service

import android.content.ContentResolver
import android.os.Build
import android.provider.Settings
import dev.phonebridge.runtime.DeviceIdentity

/** Reads the stable device id (derived from ANDROID_ID) and display name shown to the PC. */
object DeviceIdentityProvider {
    fun read(resolver: ContentResolver): DeviceIdentity {
        val androidId = runCatching {
            Settings.Secure.getString(resolver, Settings.Secure.ANDROID_ID)
        }.getOrNull()
        val deviceId = "android-" + (androidId?.takeLast(12)?.ifEmpty { null } ?: "dev")
        val deviceName = runCatching {
            Settings.Global.getString(resolver, Settings.Global.DEVICE_NAME)
        }.getOrNull()?.takeIf { it.isNotBlank() } ?: Build.MODEL
        return DeviceIdentity(deviceId, deviceName)
    }
}
