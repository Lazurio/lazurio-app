package io.lazurio.app.shell

import io.lazurio.app.tailnet.ProxyAccess
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.util.concurrent.TimeUnit
import okhttp3.Authenticator
import okhttp3.Credentials
import okhttp3.OkHttpClient

/**
 * The client a file is fetched with: through the node's proxy, when only the Organization's network
 * reaches the file, and else straight. It follows no redirect by itself, because each address is
 * checked first.
 *
 * Android's own HttpURLConnection cannot do this. It sends the password only after a refusal, on
 * the same connection, which the proxy has closed by then.
 */
fun fileClient(proxy: ProxyAccess?): OkHttpClient {
    val client =
        OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(30, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
    if (proxy == null) return client.build()
    val loopback = InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1))
    return client
        .proxy(Proxy(Proxy.Type.HTTP, InetSocketAddress(loopback, proxy.port)))
        .proxyAuthenticator(FirstRequest(Credentials.basic(proxy.username, proxy.password)))
        .build()
}

/** Gives the password with the first request, and not again once the proxy refused it. */
private class FirstRequest(private val password: String) : Authenticator {
    override fun authenticate(route: okhttp3.Route?, response: okhttp3.Response) =
        if (response.request.header(HEADER) != null) null
        else response.request.newBuilder().header(HEADER, password).build()

    private companion object {
        const val HEADER = "Proxy-Authorization"
    }
}
