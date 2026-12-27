package io.lazurio.app.shell

import android.annotation.SuppressLint
import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.WebViewFeature
import io.lazurio.app.tailnet.ProxyAccess
import java.util.concurrent.Executor

/** Leads the web view through the node's proxy, for the Organization's names and nothing else. */
object WebProxy {
    /** An old Android System WebView cannot choose the proxy by the page's address. */
    val supported: Boolean
        get() =
            WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE) &&
                WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE_REVERSE_BYPASS)

    /**
     * What goes through the proxy; the rest goes straight to the internet.
     *
     * The proxy asks for its password as any web server may ask for one, and the web view does not
     * say on which port the question came. So nothing on this phone may be able to ask: every
     * address given by number, the phone's own among them, and every name of the phone itself goes
     * to the proxy too, which refuses it. removeImplicitRules() would undo that: the rule it adds
     * sends the phone's own addresses past the proxy when the list is reversed.
     */
    fun proxied(domains: List<String>): List<String> =
        domains.flatMap { listOf(it, "*.$it") } +
            listOf("localhost", "*.localhost", "0.0.0.0/0", "::/0")

    @SuppressLint("RequiresFeature") // The window opens no page unless [supported].
    fun use(proxy: ProxyAccess, domains: List<String>, executor: Executor, done: Runnable) {
        val config = ProxyConfig.Builder().setReverseBypassEnabled(true)
        config.addProxyRule("$PROXY_HOST:${proxy.port}")
        proxied(domains).forEach(config::addBypassRule)
        ProxyController.getInstance().setProxyOverride(config.build(), executor, done)
    }

    const val PROXY_HOST = "127.0.0.1"
    const val PROXY_REALM = "Lazurio App"
}
