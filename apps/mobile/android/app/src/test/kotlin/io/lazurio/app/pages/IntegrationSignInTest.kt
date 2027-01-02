package io.lazurio.app.pages

import io.lazurio.app.pages.IntegrationSignIn.Asked
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class IntegrationSignInTest {
    private val page = "https://launchpad.bob.example.lazurio.io/integrations"
    private val address =
        "https://launchpad.bob.example.lazurio.io/api/integrations/app-return?session=" + "1".repeat(32)
    private val signIn = IntegrationSignIn()

    private fun asked(now: Long) = signIn.asked(address, page, top = true, signingIn = false, now)

    /** The rules themselves run in the library (packages/shared/integrations/sign-in-cases.json). */
    @Test
    fun `each hand-over the library takes reaches it`() {
        val cases =
            JSONObject(checkNotNull(javaClass.getResource("/sign-in-cases.json")).readText())
        val usual = cases.getJSONObject("handOver").getString("address")
        val handOvers = cases.getJSONArray("handOvers")
        var taken = 0
        for (index in 0 until handOvers.length()) {
            val one = handOvers.getJSONObject(index)
            if (!one.getBoolean("taken")) continue
            taken += 1
            assertTrue(one.getString("name"), asksApp(one.optString("address", usual)))
        }
        assertTrue("the table has cases", taken > 3)
        for (other in listOf(page, "https://attacker.example/api/integrations/app-return", "")) {
            assertFalse(other, asksApp(other))
            assertNull(signIn.asked(other, page, top = true, signingIn = false, 1))
        }
    }

    @Test
    fun `the library hears of the person's last touch in this very page`() {
        assertEquals(Asked(address, page, true, null, false), asked(now = 5))
        signIn.touched(1_000)
        assertEquals(3_000L, asked(now = 4_000)?.inputMillis)
        signIn.shows("$page/app/clickup", loaded = false)
        assertEquals("the same page", 5_000L, asked(now = 6_000)?.inputMillis)
        signIn.shows(page, loaded = true)
        assertNull("a new page", asked(now = 7_000)?.inputMillis)
    }

    @Test
    fun `a page that is gone ends its sign-in once`() {
        assertFalse(signIn.shows(page, loaded = true))
        asked(now = 1)
        assertFalse("the same address", signIn.shows(page, loaded = false))
        assertTrue("another one", signIn.shows("$page/app/clickup", loaded = false))
        assertFalse(signIn.shows("$page/app/notion", loaded = false))
        asked(now = 1)
        assertTrue("loaded again", signIn.shows(page, loaded = true))
        assertNull("nothing waits any more", signIn.goesOn())
    }

    @Test
    fun `a sign-in the app does not take goes on once`() {
        asked(now = 1)
        assertEquals(address, signIn.goesOn())
        assertNull(signIn.goesOn())
        assertFalse("the page's end says nothing then", signIn.shows(page, loaded = true))
    }

    @Test
    fun `a frame of another site is known by its name`() {
        assertTrue(isSameSite("https://launchpad.bob.example.lazurio.io/", page))
        for (other in listOf("https://t3code.bob.example.lazurio.io/", "https://attacker.example/", "", "http://launchpad.bob.example.lazurio.io/")) {
            assertFalse(other, isSameSite(other, page))
        }
    }
}
