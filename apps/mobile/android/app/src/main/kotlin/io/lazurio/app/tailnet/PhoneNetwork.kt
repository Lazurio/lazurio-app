package io.lazurio.app.tailnet

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Handler
import android.os.Looper
import java.net.NetworkInterface
import java.net.SocketException
import org.json.JSONArray
import org.json.JSONObject

enum class NetworkKind {
    None,
    Wifi,
    Mobile,
    Other,
}

/** The network the system routes the app through now, as the library needs to hear of it. */
data class PhoneNetwork(val kind: NetworkKind, val interfaces: List<Interface>) {
    data class Interface(
        val name: String,
        val index: Int,
        val mtu: Int,
        /** With the length of the prefix, `192.168.1.5/24`. */
        val addresses: List<String>,
    )

    val online: Boolean
        get() = kind != NetworkKind.None

    /** The event of the library's third pipe (helpers/tailnet/mobile.go, phoneEvent). */
    fun toEvent(): JSONObject =
        JSONObject()
            .put(
                "networks",
                JSONArray(
                    interfaces.map {
                        JSONObject()
                            .put("name", it.name)
                            .put("index", it.index)
                            .put("mtu", it.mtu)
                            .put("addresses", JSONArray(it.addresses))
                    }
                ),
            )
            .put("defaultInterface", interfaces.firstOrNull()?.name ?: "")

    companion object {
        val None = PhoneNetwork(NetworkKind.None, emptyList())
    }
}

/**
 * Follows the system's default network. Android hides the interfaces and their changes from the
 * library itself, and every connection of the node goes through the default network, so this one is
 * all it needs to know.
 */
class PhoneNetworks(context: Context, private val changed: (PhoneNetwork) -> Unit) {
    private val manager = context.getSystemService(ConnectivityManager::class.java)
    private var network: Network? = null
    private var links: LinkProperties? = null
    private var kind = NetworkKind.None

    var current = PhoneNetwork.None
        private set

    /** Reads the network of this moment and follows it from then on, always on the main thread. */
    fun follow() {
        network = manager.activeNetwork
        links = network?.let(manager::getLinkProperties)
        kind = kindOf(network?.let(manager::getNetworkCapabilities))
        current = describe()
        manager.registerDefaultNetworkCallback(callback, Handler(Looper.getMainLooper()))
    }

    private val callback =
        object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                if (network != this@PhoneNetworks.network) {
                    this@PhoneNetworks.network = network
                    links = null
                    kind = NetworkKind.None
                }
            }

            // The system says both after onAvailable, so a network is told of once it is whole.
            override fun onCapabilitiesChanged(network: Network, what: NetworkCapabilities) {
                if (network != this@PhoneNetworks.network) return
                kind = kindOf(what)
                tell()
            }

            override fun onLinkPropertiesChanged(network: Network, what: LinkProperties) {
                if (network != this@PhoneNetworks.network) return
                links = what
                tell()
            }

            override fun onLost(network: Network) {
                if (network != this@PhoneNetworks.network) return
                this@PhoneNetworks.network = null
                links = null
                kind = NetworkKind.None
                tell()
            }
        }

    private fun tell() {
        if (network != null && (links == null || kind == NetworkKind.None)) return
        val next = describe()
        if (next == current) return
        current = next
        changed(next)
    }

    private fun describe(): PhoneNetwork {
        val links = links ?: return PhoneNetwork.None
        val name = links.interfaceName ?: return PhoneNetwork.None
        if (kind == NetworkKind.None) return PhoneNetwork.None
        val main =
            PhoneNetwork.Interface(
                name = name,
                index = systemInterface(name)?.index ?: 0,
                mtu = links.mtu.takeIf { it > 0 } ?: DEFAULT_MTU,
                addresses = links.linkAddresses.map(Any::toString),
            )
        // A mobile network that has only IPv6 carries IPv4 through a second interface, which the
        // system does not list.
        val translated =
            systemInterface("v4-$name")?.let { found ->
                PhoneNetwork.Interface(
                    name = found.name,
                    index = found.index,
                    mtu = main.mtu,
                    addresses =
                        found.interfaceAddresses.mapNotNull { address ->
                            address.address.hostAddress?.let { "$it/${address.networkPrefixLength}" }
                        },
                )
            }
        return PhoneNetwork(kind, listOfNotNull(main, translated))
    }

    private fun systemInterface(name: String): NetworkInterface? =
        try {
            NetworkInterface.getByName(name)
        } catch (_: SocketException) {
            null
        }

    private fun kindOf(what: NetworkCapabilities?): NetworkKind =
        when {
            what == null -> NetworkKind.None
            what.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> NetworkKind.Wifi
            what.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> NetworkKind.Mobile
            else -> NetworkKind.Other
        }

    private companion object {
        const val DEFAULT_MTU = 1500
    }
}
