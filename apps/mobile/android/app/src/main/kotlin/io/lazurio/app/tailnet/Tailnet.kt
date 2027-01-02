package io.lazurio.app.tailnet

import android.content.Context
import io.lazurio.app.pages.LAZURIO_AUTH_HOST
import io.lazurio.app.pages.WebAddress
import io.lazurio.app.pages.isUnder
import org.json.JSONArray

/** An Organization's network, as apps/desktop/tailnets/directory.json lists it. */
data class Tailnet(val name: String, val controlUrl: String, val domains: List<String>) {
    /** Whether only this network reaches the address. */
    fun serves(address: String): Boolean {
        val host = WebAddress.parse(address)?.host ?: return false
        return domains.any { isUnder(host, it) }
    }

    /** The sign-in's window opens only at Lazurio Auth or at the network's own control server. */
    fun mayOpenSignIn(address: String): Boolean {
        val signIn = WebAddress.parse(address) ?: return false
        val control = WebAddress.parse(controlUrl) ?: return false
        if (WebAddress.plainHttps(address)?.host == LAZURIO_AUTH_HOST) return true
        return signIn.https &&
            !signIn.hasCredentials &&
            signIn.host == control.host &&
            signIn.port == control.port
    }

    companion object {
        /** The trial knows one network, the first of the directory the app was built with. */
        fun ofApp(context: Context): Tailnet =
            parse(context.assets.open("directory.json").bufferedReader().use { it.readText() })

        fun parse(directory: String): Tailnet {
            val entry = JSONArray(directory).getJSONObject(0)
            val domains = entry.getJSONArray("domains")
            return Tailnet(
                name = entry.getString("tailnet"),
                controlUrl = entry.getString("controlUrl"),
                domains = List(domains.length(), domains::getString),
            )
        }
    }
}
