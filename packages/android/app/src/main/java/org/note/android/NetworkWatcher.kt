package org.note.android

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities

/**
 * What the phone's connection is (ADR 0211): whether it is metered, and which DNS servers it names.
 *
 * Metered is Android's own answer — mobile data, a hotspot, or a Wi-Fi somebody marked metered — and
 * it goes to the Node as it changes, where it holds back the copy's background work unless the person
 * allowed it. The DNS servers are for the VPN helper, a static binary that cannot ask Android's
 * resolver itself (`tunnel/resolvers.go`).
 */
class NetworkWatcher(private val context: Context) {
    @Volatile
    var metered: Boolean? = null
        private set

    @Volatile
    var dns: List<String> = emptyList()
        private set

    private var onChange: ((Boolean?) -> Unit)? = null

    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
            val now = !capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            if (now != metered) {
                metered = now
                onChange?.invoke(now)
            }
        }

        override fun onLinkPropertiesChanged(network: Network, properties: LinkProperties) {
            dns = properties.dnsServers.mapNotNull { it.hostAddress }
        }

        override fun onLost(network: Network) {
            metered = null
            onChange?.invoke(null)
        }
    }

    fun start(listener: (Boolean?) -> Unit) {
        onChange = listener
        val manager = context.getSystemService(ConnectivityManager::class.java)
        manager.activeNetwork?.let { network ->
            manager.getNetworkCapabilities(network)?.let {
                metered = !it.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            }
            manager.getLinkProperties(network)?.let { properties ->
                dns = properties.dnsServers.mapNotNull { it.hostAddress }
            }
        }
        manager.registerDefaultNetworkCallback(callback)
    }
}
