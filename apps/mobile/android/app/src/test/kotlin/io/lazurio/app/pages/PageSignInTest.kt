package io.lazurio.app.pages

import io.lazurio.app.pages.PageSignIn.Step
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PageSignInTest {
    private val realm = "https://auth.lazurio.ai/realms/workspace/"
    private val authorization = "${realm}protocol/openid-connect/auth?client_id=page"
    private val form = "${realm}login-actions/authenticate?execution=1"
    private val broker = "${realm}broker/github/login?session_code=1"
    private val page = "https://t3code.bob.exampleorganization.lazurio.io/thread/1"
    private val signIn = PageSignIn(OVERVIEW_ADDRESS)

    @Test
    fun `a page asks once and goes on where it was going`() {
        assertEquals(Step.Load, signIn.asked(page))
        assertEquals(Step.Ask, signIn.asked(authorization))
        assertEquals(authorization, signIn.goesOn(withForms = false))
        // Another site on the same way asks, too, and the session is there already.
        assertEquals(Step.Load, signIn.asked("$authorization&second"))
        signIn.ended()
        assertEquals(Step.Ask, signIn.asked(authorization))
    }

    @Test
    fun `without a session the way starts again where it began`() {
        signIn.asked(page)
        assertEquals(Step.Ask, signIn.asked(authorization))
        assertTrue(signIn.stopped())
        assertFalse(signIn.stopped())
        assertEquals(page, signIn.began)
        // A sign-out at Lazurio Auth would end the next session as well.
        signIn.asked("${realm}protocol/openid-connect/logout")
        assertEquals(page, signIn.began)
        signIn.asked("https://notes.example/")
        assertEquals(page, signIn.began)
    }

    @Test
    fun `no form of a sign-in is for the web view`() {
        for (address in listOf(form, broker)) {
            assertEquals(address, Step.SignIn, signIn.asked(address))
            assertTrue(address, signIn.isForm(address))
        }
        // Lazurio Auth shows its first form where it was asked, also after a hand-over.
        signIn.asked(authorization)
        signIn.goesOn(withForms = false)
        assertTrue(signIn.isForm(authorization))
        assertEquals(Step.SignIn, signIn.asked(broker))
        assertFalse(signIn.isForm(page))
        assertFalse(signIn.isForm("${realm}protocol/openid-connect/logout"))
        assertFalse(signIn.isForm("https://auth.lazurio.ai.attacker.example/realms/workspace/broker/"))
    }

    @Test
    fun `without a hand-over the pages show their own forms`() {
        assertEquals(Step.Ask, signIn.asked(authorization))
        assertEquals(authorization, signIn.goesOn(withForms = true))
        for (address in listOf(authorization, form, broker)) {
            assertEquals(address, Step.Load, signIn.asked(address))
            assertFalse(address, signIn.isForm(address))
        }
        // The next sign-in may get one.
        signIn.asked("https://github.com/session")
        assertEquals(Step.Load, signIn.asked(broker))
        signIn.asked(page)
        assertEquals(Step.Ask, signIn.asked(authorization))
    }

    @Test
    fun `an answer that comes too late moves nothing`() {
        assertEquals(Step.Ask, signIn.asked(authorization))
        signIn.asked(page)
        assertFalse(signIn.stopped())
        assertEquals(null, signIn.goesOn(withForms = false))
    }
}
