package io.lazurio.app.tailnet

import io.lazurio.app.shell.WebProxy
import io.lazurio.app.shell.nodeName
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TailnetTest {
    private val tailnets =
        Tailnets.parse(
            JSONObject(
                """{"signedOut": false, "listed": true, "networks": [
                    {"name": "example", "domains": ["example.lazurio.io"], "node": "running",
                     "device": {"name": "phone", "code": "59BH-A1AX", "address": "100.64.0.7"}},
                    {"name": "other", "domains": ["other.lazurio.io"], "node": "failed", "failure": "key"}]}"""
            )
        )

    @Test
    fun `an address belongs to the network whose names it has`() {
        assertEquals("example", tailnets.of("https://t3code.bob.example.lazurio.io/thread")?.name)
        assertEquals("other", tailnets.of("https://other.lazurio.io/")?.name)
        assertNull(tailnets.of("https://t3code.bob.evil-example.lazurio.io/"))
        assertNull(tailnets.of("https://dashboard.lazurio.ai/"))
    }

    @Test
    fun `the library says how each network is`() {
        val (example, other) = tailnets.all
        assertEquals(NodeStatus.Running, example.node)
        assertEquals(Device(name = "phone", code = "59BH-A1AX", address = "100.64.0.7"), example.device)
        assertEquals(NodeStatus.Failed(NodeFailure.Key), other.node)
    }

    @Test
    fun `the sign-in opens only at Lazurio's servers`() {
        assertTrue(mayOpenSignIn("https://headscale.example.lazurio.io/register/abc"))
        assertTrue(mayOpenSignIn("https://auth.lazurio.ai/realms/workspace/protocol?a=b"))
        for (address in
            listOf(
                "http://auth.lazurio.ai/",
                "http://headscale.example.lazurio.io/register/abc",
                "https://headscale.example.lazurio.io:8443/register/abc",
                "https://user@headscale.example.lazurio.io/register/abc",
                "https://headscale.example.lazurio.io.attacker.example/",
                "https://t3code.example.lazurio.io/register/abc",
                "https://dashboard.lazurio.ai/",
                "intent://headscale.example.lazurio.io/#Intent;end",
                "",
            )) {
            assertFalse(address, mayOpenSignIn(address))
        }
    }

    @Test
    fun `every address by number goes to the proxy that refuses it`() {
        val proxied = WebProxy.proxied(tailnets.domains)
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
