package io.lazurio.app.shell

import io.lazurio.app.tailnet.ProxyAccess
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import okhttp3.Credentials
import okhttp3.Request
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class FileClientTest {
    /** Reads what a client sends first on each connection, and refuses it as the proxy does. */
    private fun refusing(status: String, ask: (Int) -> Unit): List<String> {
        val seen = CompletableFuture<List<String>>()
        ServerSocket(0, 0, InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1))).use { server ->
            thread {
                val first = mutableListOf<String>()
                server.accept().use { connection ->
                    val lines = connection.getInputStream().bufferedReader()
                    generateSequence(lines::readLine).takeWhile(String::isNotEmpty).forEach(first::add)
                    connection.getOutputStream()
                        .write("HTTP/1.1 $status\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
                }
                seen.complete(first)
            }
            ask(server.localPort)
            return seen.get(10, TimeUnit.SECONDS)
        }
    }

    @Test
    fun theProxyGetsThePasswordWithTheFirstRequestAndTheNameUnresolved() {
        val sent =
            refusing("502 Bad Gateway") { port ->
                val client = fileClient(ProxyAccess(port, "app", "secret"))
                val request = Request.Builder().url("https://chat.example.invalid/file").build()
                assertThrows(IOException::class.java) { client.newCall(request).execute() }
            }
        assertEquals("CONNECT chat.example.invalid:443 HTTP/1.1", sent.first())
        assertEquals(
            listOf("Proxy-Authorization: " + Credentials.basic("app", "secret")),
            sent.filter { it.startsWith("Proxy-Authorization", ignoreCase = true) },
        )
    }
}
