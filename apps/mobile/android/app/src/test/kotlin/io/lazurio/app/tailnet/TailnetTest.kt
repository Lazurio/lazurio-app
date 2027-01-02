package io.lazurio.app.tailnet

import io.lazurio.app.shell.WebProxy
import io.lazurio.app.shell.nodeName
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TailnetTest {
    private val tailnet =
        Tailnet.parse(
            """[{"tailnet": "example",
                 "controlUrl": "https://headscale.example.lazurio.io",
                 "domains": ["example.lazurio.io"]}]"""
        )

    @Test
    fun `the network serves its own names only`() {
        assertTrue(tailnet.serves("https://t3code.bob.example.lazurio.io/thread"))
        assertFalse(tailnet.serves("https://t3code.bob.evil-example.lazurio.io/"))
        assertFalse(tailnet.serves("https://dashboard.lazurio.ai/"))
    }

    @Test
    fun `the sign-in opens only on the network's control server`() {
        assertTrue(tailnet.mayOpenSignIn("https://headscale.example.lazurio.io/register/abc"))
        assertTrue(tailnet.mayOpenSignIn("https://auth.lazurio.ai/realms/workspace/protocol?a=b"))
        for (address in
            listOf(
                "http://auth.lazurio.ai/",
                "http://headscale.example.lazurio.io/register/abc",
                "https://headscale.example.lazurio.io:8443/register/abc",
                "https://user@headscale.example.lazurio.io/register/abc",
                "https://headscale.example.lazurio.io.attacker.example/",
                "intent://headscale.example.lazurio.io/#Intent;end",
                "",
            )) {
            assertFalse(address, tailnet.mayOpenSignIn(address))
        }
    }

    @Test
    fun `every address by number goes to the proxy that refuses it`() {
        val proxied = WebProxy.proxied(tailnet.domains)
        assertTrue(proxied.containsAll(listOf("0.0.0.0/0", "::/0", "localhost", "*.localhost")))
        assertTrue(proxied.containsAll(listOf("example.lazurio.io", "*.example.lazurio.io")))
    }

    @Test
    fun `the node is named after the phone's model`() {
        assertEquals("lazurio-app-pixel-9-pro-xl", nodeName("Pixel 9 Pro XL"))
        assertEquals("lazurio-app-android", nodeName("华为"))
        assertTrue(nodeName("x".repeat(200)).length <= 63)
    }
}
