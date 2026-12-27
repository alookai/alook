package ai.alook.android

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities

data class NetworkFingerprint(
    val networkKey: String,
    val transports: Int,
    val interfaceName: String?,
)

class NetworkChangeTracker(
    private val onNetworkChanged: () -> Unit,
) {
    private var hasBaseline = false
    private var activeFingerprint: NetworkFingerprint? = null

    @Synchronized
    fun onSnapshot(snapshot: NetworkFingerprint): Boolean {
        val previous = activeFingerprint
        if (!hasBaseline) {
            hasBaseline = true
            activeFingerprint = snapshot
            return false
        }
        if (previous == snapshot) {
            return false
        }
        if (
            previous != null &&
            previous.networkKey == snapshot.networkKey &&
            previous.transports == snapshot.transports &&
            previous.interfaceName == null &&
            snapshot.interfaceName != null
        ) {
            activeFingerprint = snapshot
            return false
        }
        activeFingerprint = snapshot
        onNetworkChanged()
        return true
    }

    @Synchronized
    fun onLost(networkKey: String) {
        hasBaseline = true
        if (activeFingerprint?.networkKey == networkKey) {
            activeFingerprint = null
        }
    }

    companion object {
        const val TRANSPORT_WIFI_BIT = 1 shl 0
        const val TRANSPORT_CELLULAR_BIT = 1 shl 1
        const val TRANSPORT_ETHERNET_BIT = 1 shl 2
        const val TRANSPORT_VPN_BIT = 1 shl 3
        const val TRANSPORT_OTHER_BIT = 1 shl 4

        fun encodeTransports(capabilities: NetworkCapabilities?): Int {
            if (capabilities == null) return 0
            var bits = 0
            if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                bits = bits or TRANSPORT_WIFI_BIT
            }
            if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) {
                bits = bits or TRANSPORT_CELLULAR_BIT
            }
            if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) {
                bits = bits or TRANSPORT_ETHERNET_BIT
            }
            if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
                bits = bits or TRANSPORT_VPN_BIT
            }
            if (bits == 0) {
                bits = TRANSPORT_OTHER_BIT
            }
            return bits
        }
    }
}

class AndroidNetworkMonitor(
    context: Context,
    private val onNetworkChanged: () -> Unit,
) {
    private val connectivityManager =
        context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
    private val tracker = NetworkChangeTracker(onNetworkChanged)
    private var registered = false

    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            recordNetwork(network, null, null)
        }

        override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
            recordNetwork(network, networkCapabilities, null)
        }

        override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
            recordNetwork(network, null, linkProperties)
        }

        override fun onLost(network: Network) {
            tracker.onLost(network.toString())
        }
    }

    private fun recordNetwork(
        network: Network,
        capabilities: NetworkCapabilities?,
        linkProperties: LinkProperties?,
    ) {
        val cm = connectivityManager ?: return
        val resolvedCapabilities = capabilities ?: try {
            cm.getNetworkCapabilities(network)
        } catch (_: SecurityException) {
            null
        } catch (_: RuntimeException) {
            null
        }
        val resolvedLinkProperties = linkProperties ?: try {
            cm.getLinkProperties(network)
        } catch (_: SecurityException) {
            null
        } catch (_: RuntimeException) {
            null
        }
        tracker.onSnapshot(
            NetworkFingerprint(
                networkKey = network.toString(),
                transports = NetworkChangeTracker.encodeTransports(resolvedCapabilities),
                interfaceName = resolvedLinkProperties?.interfaceName,
            ),
        )
    }

    fun start() {
        if (registered) return
        val cm = connectivityManager ?: return
        try {
            cm.registerDefaultNetworkCallback(callback)
            registered = true
        } catch (_: SecurityException) {
        } catch (_: RuntimeException) {
        }
    }

    fun stop() {
        if (!registered) return
        registered = false
        val cm = connectivityManager ?: return
        try {
            cm.unregisterNetworkCallback(callback)
        } catch (_: SecurityException) {
        } catch (_: RuntimeException) {
        }
    }
}
