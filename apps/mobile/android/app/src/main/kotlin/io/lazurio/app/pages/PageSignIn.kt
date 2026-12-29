package io.lazurio.app.pages

/**
 * How a page signs in (docs/adr/0010, point 5). The app answers Lazurio Auth's question with the
 * session of its own sign-in, and a form, whoever's it is, belongs into the system's window: Google,
 * Apple and passkeys do not work in the web view. Only when Lazurio Auth offers no hand-over do the
 * pages show their own forms.
 */
class PageSignIn(began: String) {
    /** Where the way to the sign-in began. After the person signed in, it starts there again. */
    var began: String = began
        private set

    enum class Step {
        Load,
        /** The library is to say how the page goes on. */
        Ask,
        /** The person signs in, in the system's window. */
        SignIn,
    }

    /** For this one sign-in: the next page of Lazurio asks again. */
    private var usesForms = false

    /** Lazurio Auth's address that waits for the library's answer. */
    private var pending: String? = null

    /**
     * The session is handed over and no page came yet. Whoever else asks on the way has it, too, and
     * one that asks without end stays one chain of redirects, which the web view ends.
     */
    private var handedOver = false

    /** The main frame is about to load the address, by a GET. */
    fun asked(address: String): Step {
        pending = null
        return when (authPageOf(address)) {
            null -> {
                // Never one of Lazurio Auth: its sign-out would end the next session as well.
                val outside = WebAddress.parse(address)?.host != LAZURIO_AUTH_HOST
                if (outside && destinationOf(address) == Destination.Lazurio) {
                    began = address
                    usesForms = false
                }
                Step.Load
            }
            AuthPage.Form -> if (usesForms) Step.Load else Step.SignIn
            AuthPage.Authorization ->
                if (usesForms || handedOver) {
                    Step.Load
                } else {
                    pending = address
                    Step.Ask
                }
        }
    }

    /**
     * Whether the page the main frame got is a form that belongs into the system's window. Lazurio
     * Auth shows its first form at the very address it was asked at.
     */
    fun isForm(address: String): Boolean = !usesForms && authPageOf(address) != null

    /** The session is in the web view, or the pages use their own forms. Gives the address that waited. */
    fun goesOn(withForms: Boolean): String? {
        usesForms = withForms
        handedOver = !withForms
        return pending.also { pending = null }
    }

    /** Nobody waits for the library's answer any more. Tells whether anybody did. */
    fun stopped(): Boolean = (pending != null).also { pending = null }

    /** The main frame shows a page, or failed to. */
    fun ended() {
        handedOver = false
    }
}

private enum class AuthPage {
    /** Where a site asks Lazurio Auth who the person is. */
    Authorization,
    /** A form of the sign-in, or the way to GitHub and other providers. */
    Form,
}

private const val REALM = "/realms/workspace/"

private fun authPageOf(address: String): AuthPage? {
    val parsed =
        WebAddress.plainHttps(address)?.takeIf { it.host == LAZURIO_AUTH_HOST } ?: return null
    return when {
        parsed.path == "${REALM}protocol/openid-connect/auth" -> AuthPage.Authorization
        parsed.path.startsWith("${REALM}login-actions/") -> AuthPage.Form
        parsed.path.startsWith("${REALM}broker/") -> AuthPage.Form
        else -> null
    }
}
