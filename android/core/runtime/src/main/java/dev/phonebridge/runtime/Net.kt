package dev.phonebridge.runtime

import java.net.Inet4Address
import java.net.NetworkInterface

object Net {
    /** (interfaceName, IPv4) for every non-loopback IPv4 address of this device. */
    fun localIPv4Entries(): List<Pair<String, String>> {
        val out = ArrayList<Pair<String, String>>()
        for ((name, list) in candidates()) for (ip in list) out.add(name to ip)
        return out
    }

    /** Non-loopback IPv4 addresses of this device. */
    fun localIPv4s(): List<String> = localIPv4Entries().map { it.second }

    /** IPv4 of the Wi-Fi Direct (P2P) interface — normally 192.168.49.1 when this phone is group owner. */
    fun p2pIPv4(): String? {
        for ((name, list) in candidates()) {
            if (name.lowercase().startsWith("p2p")) return list.firstOrNull()
        }
        return null
    }

    /**
     * Best guess for the address a peer on the local LAN / hotspot should use:
     * skips cellular, VPN and P2P interfaces and prefers private LAN ranges.
     */
    fun preferredLanIPv4(): String? {
        val scored = ArrayList<Pair<Int, String>>()
        for ((name, candidates) in candidates()) {
            if (name.startsWith("rmnet") || name.startsWith("ccmni") || name.startsWith("pdp") ||
                name.startsWith("tun") || name.startsWith("ppp") || name.startsWith("dummy") || name.startsWith("sit") ||
                name.startsWith("p2p")
            ) {
                continue
            }
            for (ip in candidates) scored.add(score(ip) to ip)
        }
        return scored.minByOrNull { it.first }?.second
    }

    private fun score(ip: String): Int {
        val o = ip.split('.').mapNotNull { it.toIntOrNull() }
        if (o.size != 4) return 9
        return when {
            o[0] == 192 && o[1] == 168 -> 0
            o[0] == 172 && o[1] in 16..31 -> 1
            o[0] == 10 -> 2
            o[0] == 100 && o[1] in 64..127 -> 3
            else -> 5
        }
    }

    private fun candidates(): List<Pair<String, List<String>>> {
        val out = ArrayList<Pair<String, List<String>>>()
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces() ?: return out
            for (nif in interfaces) {
                if (!nif.isUp || nif.isLoopback) continue
                val list = ArrayList<String>()
                for (addr in nif.inetAddresses) {
                    if (addr is Inet4Address && !addr.isLoopbackAddress && !addr.isLinkLocalAddress) {
                        val host = addr.hostAddress ?: continue
                        if (host !in list) list.add(host)
                    }
                }
                if (list.isNotEmpty()) out.add(nif.name to list)
            }
        } catch (_: Exception) {
            // return whatever we found
        }
        return out
    }
}
