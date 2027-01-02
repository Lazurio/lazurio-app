package io.lazurio.app.shell

import io.lazurio.app.pages.Frame
import io.lazurio.app.pages.SignInRefusal
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The guard over the calls Android's web view makes, in the order it makes them. */
class NavigationGuardTest {
    private val guard = NavigationGuard()
    private val environment = "https://t3code.bob.exampleorganization.lazurio.io/"
    private val foreign = "https://attacker.example/"
    private val auth = "https://auth.lazurio.ai/realms/workspace/auth"
    private val gitHub = "https://github.com/login"

    private fun open(address: String) {
        assertNull(guard.requested(address, Frame.Main))
        assertEquals(NavigationGuard.Shown.Page, guard.shown(address))
    }

    private fun signInStarts() {
        assertNull(guard.requested(environment, Frame.Main))
        assertNull(guard.asked(auth, Frame.Main, redirect = true))
        assertNull(guard.asked(gitHub, Frame.Main, redirect = true))
        assertEquals(NavigationGuard.Shown.Page, guard.shown(gitHub))
        assertTrue(guard.signingIn)
    }

    @Test
    fun `a link to another site goes to the browser`() {
        open(environment)
        val refusal = guard.asked("$foreign#part", Frame.Main, redirect = false)
        assertEquals(Refusal(foreign, signIn = null, toBrowser = true), refusal)
    }

    @Test
    fun `a form posted to another site is refused where only its request is seen`() {
        open(environment)
        assertEquals(true, guard.requested(foreign, Frame.Main)?.toBrowser)
        assertEquals(false, guard.requested("https://user@attacker.example/", Frame.Main)?.toBrowser)
    }

    @Test
    fun `a page of another site that got past both is found when it is shown`() {
        open(environment)
        assertNull(guard.requested("${environment}form", Frame.Main))
        assertEquals(NavigationGuard.Shown.Foreign, guard.shown(foreign))
        assertEquals(NavigationGuard.Shown.Foreign, guard.shown(foreign))
    }

    @Test
    fun `a whole sign-in passes and its end is told once`() {
        signInStarts()
        assertNull(guard.requested("https://github.com/session", Frame.Main))
        assertNull(guard.asked("https://auth.lazurio.ai/broker", Frame.Main, redirect = true))
        assertNull(guard.asked(environment, Frame.Main, redirect = true))
        assertEquals(NavigationGuard.Shown.PageAfterSignIn, guard.shown(environment))
        assertFalse(guard.signingIn)
        assertEquals(NavigationGuard.Shown.Page, guard.shown(environment))
    }

    @Test
    fun `GitHub needs a sign-in, also after an abandoned one`() {
        signInStarts()
        assertNull(guard.requested(environment, Frame.Main))
        assertEquals(NavigationGuard.Shown.PageAfterSignIn, guard.shown("$environment#later"))
        assertEquals(true, guard.requested(gitHub, Frame.Main)?.toBrowser)
    }

    @Test
    fun `the sign-in is not handed to a provider that refuses apps`() {
        signInStarts()
        val refusal =
            guard.asked("https://accounts.google.com/o/oauth2/auth", Frame.Main, redirect = false)
        assertEquals(SignInRefusal.Provider, refusal?.signIn)
        assertEquals(false, refusal?.toBrowser)
    }

    @Test
    fun `an error page is no page until its address loads again`() {
        assertNull(guard.requested(environment, Frame.Main))
        guard.failed(environment)
        assertEquals(NavigationGuard.Shown.ErrorPage, guard.shown(environment))
        open(environment)
    }

    @Test
    fun `the end of a refused load is no failure of the page`() {
        open(environment)
        assertEquals(foreign, guard.requested(foreign, Frame.Main)?.address)
        assertFalse(guard.failed(foreign))
        assertEquals(NavigationGuard.Shown.Page, guard.shown(environment))
        // An allowed load of the page may still fail.
        assertNull(guard.requested(environment, Frame.Main))
        assertTrue(guard.failed(environment))
    }

    @Test
    fun `a frame stays on Lazurio`() {
        open(environment)
        assertNull(guard.requested("${environment}frame", Frame.Sub))
        assertEquals(foreign, guard.requested(foreign, Frame.Sub)?.address)
        assertEquals(foreign, guard.asked(foreign, Frame.Sub, redirect = true)?.address)
    }

    @Test
    fun `a page that loaded a frame is known until the next page`() {
        val (page, next) = "https://launchpad.bob.example.lazurio.io/" to "https://t3code.bob.example.lazurio.io/"
        val guard = NavigationGuard()
        guard.requested(page, Frame.Main)
        guard.shown(page)
        assertFalse(guard.framed)
        guard.requested(next, Frame.Sub)
        assertTrue(guard.framed)
        // A page that never comes leaves the one with the frame.
        guard.asked(next, Frame.Main, redirect = false)
        assertTrue(guard.framed)
        guard.requested(next, Frame.Main)
        guard.shown(next)
        assertFalse(guard.framed)
        // The web view tells of a page a moment late, when its frame may be on the way already.
        guard.requested(page, Frame.Main)
        guard.requested(next, Frame.Sub)
        guard.shown(page)
        assertTrue(guard.framed)
        // Also a frame the app refuses is one.
        guard.requested(next, Frame.Main)
        guard.shown(next)
        guard.requested("https://attacker.example/", Frame.Sub)
        assertTrue(guard.framed)
    }
}
