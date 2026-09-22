package org.note.android

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull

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

    /**
     * Whether Android is keeping this app off the network (`onBlockedStatusChanged`): a cached app is
     * blocked within seconds of leaving the screen, and unblocked while a JobScheduler job of its own
     * is running. WorkManager also runs due work straight in a live process, before that job starts
     * (host test 12), so a pass waits for this rather than dialling into the block.
     */
    private val blocked = MutableStateFlow(false)

    val isBlocked: Boolean get() = blocked.value

    /** True once the network is usable, false if it was still blocked when [timeoutMs] ran out. */
    suspend fun awaitUnblocked(timeoutMs: Long): Boolean =
        withTimeoutOrNull(timeoutMs) { blocked.first { !it } } != null

    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
            val now = !capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            if (now != metered) {
                metered = now
                onChange?.invoke(now)
            }
        }

        override fun onBlockedStatusChanged(network: Network, isBlocked: Boolean) {
            blocked.value = isBlocked
        }

        override fun onLinkPropertiesChanged(network: Network, properties: LinkProperties) {
            dns = properties.dnsServers.mapNotNull { it.hostAddress }
        }

        // Not `onLost`: a hand-over from one network to the next is a loss and then a gain, and saying
        // "cannot say" in between made the core flip its background work off and on for nothing.
        // With no network at all nothing is copied anyway; the next network's capabilities decide.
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
