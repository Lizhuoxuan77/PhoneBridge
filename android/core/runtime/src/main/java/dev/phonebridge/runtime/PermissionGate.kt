package dev.phonebridge.runtime

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build

/** Declares which runtime permissions each optional capability needs (missing = degrade, never crash). */
object PermissionGate {
    enum class Capability { BLE, P2P, NOTIFICATIONS }

    fun required(capability: Capability, sdkInt: Int = Build.VERSION.SDK_INT): List<String> = when (capability) {
        Capability.BLE -> if (sdkInt >= 31) {
            listOf(Manifest.permission.BLUETOOTH_ADVERTISE, Manifest.permission.BLUETOOTH_CONNECT)
        } else {
            emptyList() // install-time BLUETOOTH / BLUETOOTH_ADMIN below API 31
        }
        Capability.P2P -> if (sdkInt >= 33) {
            listOf(Manifest.permission.NEARBY_WIFI_DEVICES)
        } else {
            listOf(Manifest.permission.ACCESS_FINE_LOCATION)
        }
        Capability.NOTIFICATIONS -> if (sdkInt >= 33) listOf(Manifest.permission.POST_NOTIFICATIONS) else emptyList()
    }

    fun missing(context: Context, capability: Capability): List<String> =
        required(capability).filter {
            context.checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED
        }
}
