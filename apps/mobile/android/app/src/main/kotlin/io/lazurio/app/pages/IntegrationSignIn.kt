package io.lazurio.app.pages

/**
 * What the app sees of a page that hands a sign-in to an Integration over. Whether the app takes it is
 * the library's decision, one for both phones (helpers/tailnet/mobile_integration.go); this only tells
 * it what it cannot see: the page, the person's touch, and when the page is gone.
 */
class IntegrationSignIn {
    /** The navigation the library decides about. */
    data class Asked(
        val address: String,
        val page: String,
        /** The page's own main frame asks, not a frame inside it. */
        val top: Boolean,
        /** How long ago the person last touched the page or pressed a key in it. */
        val inputMillis: Long?,
        val signingIn: Boolean,
    )

    private var touchedAt: Long? = null

    /** The address that waits for the library's answer. */
    private var waiting: String? = null

    /** The page whose sign-in the library may carry. */
    private var page: String? = null

    /** The person touched the page or pressed a key in it, by a clock that also runs in a sleep. */
    fun touched(now: Long) {
        touchedAt = now
    }

    /** A page navigates its window to the address. Null when that is no matter of the library. */
    fun asked(address: String, page: String, top: Boolean, signingIn: Boolean, now: Long): Asked? {
        if (!asksApp(address)) return null
        waiting = address
        this.page = page
        return Asked(address, page, top, touchedAt?.let { now - it }, signingIn)
    }

    /** The app does not take the sign-in. Gives the address that waited, unless its page is gone. */
    fun goesOn(): String? =
        waiting.also {
            waiting = null
            page = null
        }

    /**
     * The window shows a page that was loaded anew, or the same page under this address. Tells whether
     * the page that handed a sign-in over is gone with it.
     */
    fun shows(address: String, loaded: Boolean): Boolean {
        // A new page starts without the last page's touch.
        if (loaded) touchedAt = null
        if (page == null || (!loaded && address == page)) return false
        waiting = null
        page = null
        return true
    }
}

private const val HAND_OVER = "/api/integrations/app-return"

/** Whether the library is to decide about the address. It looks at it more closely. */
fun asksApp(address: String): Boolean =
    destinationOf(address) == Destination.Lazurio &&
        WebAddress.parse(address)?.path == HAND_OVER

/** Whether both are pages of one site: the same scheme, host and port. */
fun isSameSite(one: String, other: String): Boolean {
    val (a, b) = (WebAddress.parse(one) ?: return false) to (WebAddress.parse(other) ?: return false)
    return a.https == b.https && a.host == b.host && a.port == b.port
}
