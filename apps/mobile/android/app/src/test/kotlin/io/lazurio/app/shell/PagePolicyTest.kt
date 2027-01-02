package io.lazurio.app.shell

import io.lazurio.app.pages.Destination
import io.lazurio.app.pages.LAZURIO_AUTH_HOST
import io.lazurio.app.pages.OVERVIEW_HOST
import io.lazurio.app.pages.destinationOf
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PagePolicyTest {
    private fun sources(host: String, directive: String): List<String> =
        PagePolicy.of(host)
            .split("; ")
            .single { it.startsWith("$directive ") }
            .split(" ")
            .drop(1)

    @Test
    fun aFrameAndAFormStayInLazurio() {
        for (directive in listOf("frame-src", "form-action")) {
            val sites = sources("t3code.example.lazurio.io", directive).filter { "//" in it }
            assertTrue(sites.isNotEmpty())
            for (site in sites) {
                val address = site.replace("*.", "a.").replace(":*", "") + "/"
                assertEquals(site, Destination.Lazurio, destinationOf(address))
            }
        }
    }

    @Test
    fun onlyASignInsFormMayLeadToGitHub() {
        assertTrue("https://github.com" in sources(LAZURIO_AUTH_HOST, "form-action"))
        assertTrue("https://github.com" !in sources(OVERVIEW_HOST, "form-action"))
        assertTrue("https://github.com" !in sources(LAZURIO_AUTH_HOST, "frame-src"))
    }
}
