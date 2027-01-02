package io.lazurio.app.tailnet

import io.lazurio.app.pages.LAZURIO_AUTH_HOST
import io.lazurio.app.pages.WebAddress
import io.lazurio.app.pages.isUnder
import org.json.JSONArray
import org.json.JSONObject

/** One network of the person's account, as the library says it (helpers/tailnet/mobile_networks.go). */
data class Tailnet(
    val name: String,
    val domains: List<String>,
    val node: NodeStatus,
    val device: Device,
) {
    /** Whether only this network reaches the address. */
    fun serves(address: String): Boolean {
        val host = WebAddress.parse(address)?.host ?: return false
        return domains.any { isUnder(host, it) }
    }
}

/** The networks of the person's account (networksEvent there). */
data class Tailnets(
    /** Nobody is signed in, so no network runs. */
    val signedOut: Boolean,
    /** Lazurio Auth gave a complete list, now or earlier. */
    val listed: Boolean,
    /** Without a list: why, or null while it is being read. */
    val problem: Device.Problem?,
    val all: List<Tailnet>,
) {
    /** The network that alone reaches the address, if any. */
    fun of(address: String): Tailnet? = all.find { it.serves(address) }

    val domains: List<String>
        get() = all.flatMap { it.domains }.sorted()

    companion object {
        fun parse(event: JSONObject): Tailnets {
            val networks = event.getJSONArray("networks")
            return Tailnets(
                signedOut = event.optBoolean("signedOut"),
                listed = event.optBoolean("listed"),
                problem = Device.Problem.entries.find { it.word == event.optString("problem") },
                all = List(networks.length()) { tailnetOf(networks.getJSONObject(it)) },
            )
        }

        private fun tailnetOf(entry: JSONObject): Tailnet {
            val domains: JSONArray = entry.getJSONArray("domains")
            return Tailnet(
                name = entry.getString("name"),
                domains = List(domains.length(), domains::getString),
                node =
                    when (entry.getString("node")) {
                        "running" -> NodeStatus.Running
                        "waits" -> NodeStatus.NeedsSignIn
                        "failed" ->
                            NodeStatus.Failed(
                                if (entry.optString("failure") == "key") NodeFailure.Key
                                else NodeFailure.Stopped
                            )
                        else -> NodeStatus.Starting
                    },
                device = Device.parse(entry.optJSONObject("device") ?: JSONObject()),
            )
        }
    }
}

/** The sign-in's window opens only at Lazurio Auth or at a control server of Lazurio. */
fun mayOpenSignIn(address: String): Boolean {
    val host = WebAddress.plainHttps(address)?.host ?: return false
    return host == LAZURIO_AUTH_HOST ||
        (host.startsWith("headscale.") && (isUnder(host, "lazurio.io") || isUnder(host, "lazurio.ai")))
}
