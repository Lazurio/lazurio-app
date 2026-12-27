package io.lazurio.app.pages

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PagesTest {
    @Test
    fun `an address outside the web view's own form opens nowhere`() {
        for (address in
            listOf(
                "https:/lazurio.io/",
                "https:lazurio.io/",
                "https:///lazurio.io/",
                "https://lazurio.io\\@attacker.example/",
                "https://attacker.example\\.lazurio.io/",
                "https://lazurio.io%2eattacker.example/",
                "https://lazurio.io /",
                " https://lazurio.io/",
                "https://lazurio.io/\n",
                "https://lazurio.io:/",
                "https://lazurio.io:99999/",
                "https://lazurio.io:4x/",
                "https://.lazurio.io/",
                "https://a..lazurio.io/",
                "https://github.com/login/../settings",
                "https://github.com/login/%2e%2E/settings",
                "https://[lazurio.io]/",
                "https://lázurio.io/",
            )) {
            assertNull(address, WebAddress.parse(address))
            assertEquals(address, Destination.Blocked, destinationOf(address))
        }
    }

    @Test
    fun `the port and the host are read as the web view reads them`() {
        val address = checkNotNull(WebAddress.parse("HTTPS://Notes.Lazurio.IO.:8443?x#y"))
        assertEquals("notes.lazurio.io:8443", address.shownHost)
        assertEquals("/", address.path)
        assertEquals("lazurio.io", WebAddress.parse("https://lazurio.io:443/")?.shownHost)
        assertEquals("[::1]:1", WebAddress.parse("http://[::1]:1/")?.shownHost)
    }

    @Test
    fun `a page is named by its address`() {
        fun named(expected: PageName, address: String) =
            assertEquals(address, expected, pageNameOf(address))
        named(PageName.Overview, "https://dashboard.lazurio.ai/orgs/example")
        named(PageName.SignIn("auth.lazurio.ai"), "https://auth.lazurio.ai/realms/workspace")
        named(PageName.SignIn("github.com"), "https://github.com/login")
        named(
            PageName.OfService("Bob", Service.Chat),
            "https://t3code.lazurio-bob.lazurioexampleorganization.lazurio.io/thread/1",
        )
        named(
            PageName.OfService("Team one", Service.Apps),
            "https://launchpad.team-one.exampleorganization.lazurio.io/",
        )
        named(
            PageName.OfModule("Bob", "Notes"),
            "https://notes.bob.exampleorganization.lazurio.io/",
        )
        named(PageName.OfModule("Example org", "Deals"), "https://deals.example-org.lazurio.app/")
        named(
            PageName.SignIn("bob.exampleorganization.lazurio.io"),
            "https://bob.exampleorganization.lazurio.io/oauth2/start",
        )
        named(PageName.Lazurio, "https://lazurio.io/")
        named(PageName.Lazurio, "about:blank")
    }
}
