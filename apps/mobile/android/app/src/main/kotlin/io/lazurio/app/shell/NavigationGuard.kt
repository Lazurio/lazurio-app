package io.lazurio.app.shell

import io.lazurio.app.pages.Destination
import io.lazurio.app.pages.Frame
import io.lazurio.app.pages.NavigationStep
import io.lazurio.app.pages.SignInRefusal
import io.lazurio.app.pages.StepOutcome
import io.lazurio.app.pages.Tracked
import io.lazurio.app.pages.WindowOpen
import io.lazurio.app.pages.destinationOf
import io.lazurio.app.pages.mayLoad
import io.lazurio.app.pages.step
import io.lazurio.app.pages.windowOpenOf

/** A refused load, with what the app may do with the address instead. */
data class Refusal(val address: String, val signIn: SignInRefusal?, val toBrowser: Boolean)

/**
 * Applies the rules of pages/Navigation.kt to what Android's web view reports, which is less than
 * the desktop's. No single place sees every load:
 * - [asked] (shouldOverrideUrlLoading) sees a page's GET and every redirect that ends as a GET, but
 *   no POST, nothing the app loads, no step through the history and no web address of a subframe;
 * - [requested] (shouldInterceptRequest) sees the first address of every load, POST and subframes
 *   included, but no redirect;
 * - [shown] sees every page of the main frame, after it was loaded.
 *
 * What passes the first two is a redirect that repeats a POST (307 and 308) and a redirect inside a
 * subframe. PagePolicy.kt stops both before they leave, and the third takes off the screen whatever
 * should come through all the same.
 *
 * The web view asks from its own threads, hence the lock.
 */
class NavigationGuard {
    private var tracked = Tracked()
    private var failed: String? = null
    private var refused: String? = null

    // Between the request for a page and the page itself a frame may belong to either.
    private var nextAsked = false
    private var nextFramed = false

    /** Whether the page that is shown loaded any frame. Android never says which one navigates the window. */
    @get:Synchronized
    var framed = false
        private set

    val signingIn: Boolean
        @Synchronized get() = tracked.signingIn

    @Synchronized
    private fun take(event: NavigationStep): StepOutcome =
        step(tracked, event).also { tracked = it.tracked }

    @Synchronized
    fun asked(address: String, frame: Frame, redirect: Boolean): Refusal? {
        val plain = withoutFragment(address)
        return if (redirect) {
            refusalOf(plain, take(NavigationStep.Redirect(plain, frame)))
        } else {
            navigates(plain, frame)
        }
    }

    @Synchronized
    fun requested(address: String, frame: Frame): Refusal? = navigates(withoutFragment(address), frame)

    private fun navigates(address: String, frame: Frame): Refusal? {
        if (frame == Frame.Main) {
            failed = null
            nextAsked = true
            nextFramed = false
        } else {
            framed = true
            nextFramed = true
        }
        take(NavigationStep.Start(address, frame))
        val refusal = refusalOf(address, take(NavigationStep.Navigate(address, frame)))
        if (frame == Frame.Main) refused = refusal?.address
        return refusal
    }

    private fun refusalOf(address: String, outcome: StepOutcome): Refusal? =
        if (outcome.allowed) {
            null
        } else {
            Refusal(
                address,
                outcome.signInRefusal,
                outcome.signInRefusal == null && destinationOf(address) == Destination.SystemBrowser,
            )
        }

    /** What became of a page the main frame shows. */
    enum class Shown {
        Page,
        /** The page of another site that ended a sign-in, so the sign-in's pages are forgotten. */
        PageAfterSignIn,
        /** The web view's own error page, which [failed] reported. */
        ErrorPage,
        /** A page that must not be here. */
        Foreign,
    }

    @Synchronized
    fun shown(address: String): Shown {
        val plain = withoutFragment(address)
        if (plain == failed) return Shown.ErrorPage
        framed = nextAsked && nextFramed
        nextAsked = false
        if (plain == "about:blank") return Shown.Page
        val expected =
            tracked.underWay?.address == plain || mayLoad(tracked.signingIn, plain, Frame.Main)
        if (!expected) {
            take(NavigationStep.ShowError(plain))
            return Shown.Foreign
        }
        val ended = take(NavigationStep.Show(plain)).signInEnded
        return if (ended) Shown.PageAfterSignIn else Shown.Page
    }

    /**
     * The main frame could not show the address. False for one that was refused: the web view may
     * report its end as an error, but the page before it is still there and must not load again.
     */
    @Synchronized
    fun failed(address: String): Boolean {
        val plain = withoutFragment(address)
        if (plain == refused) return false
        failed = plain
        take(NavigationStep.ShowError(plain))
        return true
    }

    /** Whether the main frame's load that is under way is for this address. */
    @Synchronized
    fun awaits(address: String): Boolean = tracked.underWay?.address == withoutFragment(address)

    fun window(address: String): WindowOpen = windowOpenOf(signingIn, address)

    private fun withoutFragment(address: String): String = address.substringBefore('#')
}
