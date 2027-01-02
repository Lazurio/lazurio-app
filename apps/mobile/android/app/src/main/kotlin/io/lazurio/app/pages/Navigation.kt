package io.lazurio.app.pages

// Where an address opens: the phone's copy of apps/desktop/src/main/Navigation.ts (docs/adr/0002).
// Both apps run the cases of packages/shared/navigation/cases.json, so neither changes alone.

enum class Destination {
    /** A page of the web Lazurio, which the app shows. */
    Lazurio,
    /** Anything else on the web, which the system's browser opens. */
    SystemBrowser,
    /** An address the app opens nowhere: credentials, other schemes, anything unreadable. */
    Blocked,
}

enum class Frame {
    Main,
    Sub,
}

/** What a page may open in a window of its own. The phone has one window, so a tab is that one. */
enum class WindowOpen {
    Tab,
    SystemBrowser,
    SignInProvider,
    Refused,
}

/** Why the page was refused while leaving a sign-in. */
enum class SignInRefusal {
    /** To Google or Apple, which do not sign a person in inside another app. */
    Provider,
    /** GitHub sent the sign-in to another host, such as an Organization's own provider. */
    External,
}

const val LAZURIO_AUTH_HOST = "auth.lazurio.ai"
const val OVERVIEW_HOST = "dashboard.lazurio.ai"
const val OVERVIEW_ADDRESS = "https://$OVERVIEW_HOST/"
const val GITHUB_HOST = "github.com"

/** Lazurio's domains with everything under them, and its single hosts. */
val LAZURIO_DOMAINS = listOf("lazurio.io", "lazurio.app")
val LAZURIO_HOSTS = listOf(LAZURIO_AUTH_HOST, OVERVIEW_HOST)
private const val GOOGLE_SIGN_IN_HOST = "accounts.google.com"
private const val APPLE_SIGN_IN_HOST = "appleid.apple.com"

private fun isLazurioHost(name: String): Boolean =
    LAZURIO_DOMAINS.any { isUnder(name, it) } || name in LAZURIO_HOSTS

fun destinationOf(address: String): Destination {
    val parsed = WebAddress.parse(address)
    return when {
        parsed == null || parsed.hasCredentials -> Destination.Blocked
        parsed.https && isLazurioHost(parsed.host) -> Destination.Lazurio
        else -> Destination.SystemBrowser
    }
}

private fun isLazurioAuth(address: String): Boolean =
    WebAddress.plainHttps(address)?.host == LAZURIO_AUTH_HOST

/** GitHub's sign-in form, its POST, two-factor, passkeys, device checks and the authorization. */
fun isGitHubSignIn(address: String): Boolean {
    val parsed = WebAddress.plainHttps(address) ?: return false
    val path = parsed.path
    return parsed.host == GITHUB_HOST &&
        (path == "/login" ||
            path.startsWith("/login/") ||
            path == "/session" ||
            path.startsWith("/sessions/"))
}

/** Google's or Apple's hand-over of a sign-in; their other pages are ordinary foreign pages. */
fun isExternalSignInProvider(address: String): Boolean {
    val parsed = WebAddress.plainHttps(address) ?: return false
    val path = parsed.path.lowercase()
    return when (parsed.host) {
        GOOGLE_SIGN_IN_HOST ->
            path.startsWith("/o/oauth2/") ||
                path == "/signin" ||
                path.startsWith("/signin/") ||
                path == "/v3/signin" ||
                path.startsWith("/v3/signin/") ||
                path == "/servicelogin" ||
                path == "/accountchooser"
        APPLE_SIGN_IN_HOST -> path == "/auth" || path.startsWith("/auth/")
        else -> false
    }
}

private fun isExternalSignInRedirect(from: String, target: String): Boolean {
    if (!isGitHubSignIn(from) || isExternalSignInProvider(target)) return false
    if (destinationOf(target) != Destination.SystemBrowser) return false
    val host = WebAddress.parse(target)?.host ?: return false
    return !isUnder(host, GITHUB_HOST)
}

/** Whether a frame may load the address, in or outside a sign-in that Lazurio Auth started. */
fun mayLoad(signingIn: Boolean, address: String, frame: Frame): Boolean =
    when {
        // An empty frame a page makes for itself loads nothing.
        frame == Frame.Sub && (address == "about:blank" || address == "about:srcdoc") -> true
        destinationOf(address) == Destination.Lazurio -> true
        else -> frame == Frame.Main && signingIn && isGitHubSignIn(address)
    }

fun windowOpenOf(signingIn: Boolean, address: String): WindowOpen {
    if (signingIn && isExternalSignInProvider(address)) return WindowOpen.SignInProvider
    val destination = destinationOf(address)
    return when {
        destination == Destination.SystemBrowser -> WindowOpen.SystemBrowser
        signingIn -> WindowOpen.Refused
        destination == Destination.Lazurio || address == "about:blank" -> WindowOpen.Tab
        else -> WindowOpen.Refused
    }
}

private fun afterNavigation(signingIn: Boolean, address: String): Boolean =
    isLazurioAuth(address) || (signingIn && isGitHubSignIn(address))

/** A navigation of the main frame between its start and its page. */
data class UnderWay(val address: String, val signingIn: Boolean)

/** The page the main frame shows, and the navigation that may replace it. */
data class Tracked(val signingIn: Boolean = false, val underWay: UnderWay? = null)

sealed interface NavigationStep {
    val address: String

    /** A frame's navigation starts, whoever started it. */
    data class Start(override val address: String, val frame: Frame) : NavigationStep

    /** A page asks to navigate a frame. */
    data class Navigate(override val address: String, val frame: Frame) : NavigationStep

    /** A server redirects a frame's navigation. */
    data class Redirect(override val address: String, val frame: Frame) : NavigationStep

    /** The main frame shows the page at the address. */
    data class Show(override val address: String) : NavigationStep

    /** The main frame could not show the page at the address. */
    data class ShowError(override val address: String) : NavigationStep
}

data class StepOutcome(
    val allowed: Boolean,
    val tracked: Tracked,
    /** The main frame left a sign-in for another page; the web view forgets the sign-in's pages. */
    val signInEnded: Boolean = false,
    val signInRefusal: SignInRefusal? = null,
)

fun step(tracked: Tracked, event: NavigationStep): StepOutcome =
    when (event) {
        is NavigationStep.Start ->
            if (event.frame == Frame.Sub) {
                StepOutcome(true, tracked)
            } else {
                val signingIn = afterNavigation(tracked.signingIn, event.address)
                StepOutcome(true, tracked.copy(underWay = UnderWay(event.address, signingIn)))
            }
        is NavigationStep.Navigate -> navigate(tracked, event)
        is NavigationStep.Redirect -> redirect(tracked, event)
        is NavigationStep.Show -> {
            // The page is the navigation's only if the navigation under way ended at its address.
            val signingIn =
                tracked.underWay?.takeIf { it.address == event.address }?.signingIn
                    ?: afterNavigation(false, event.address)
            StepOutcome(true, Tracked(signingIn), signInEnded = tracked.signingIn && !signingIn)
        }
        is NavigationStep.ShowError ->
            StepOutcome(
                true,
                Tracked(false, tracked.underWay?.takeIf { it.address != event.address }),
                signInEnded = tracked.signingIn,
            )
    }

private fun navigate(tracked: Tracked, event: NavigationStep.Navigate): StepOutcome {
    // A page navigates from the page that is shown, never from a navigation under way.
    if (mayLoad(tracked.signingIn, event.address, event.frame)) return StepOutcome(true, tracked)
    val main = event.frame == Frame.Main
    // Its Start came just before; a refused navigation never runs.
    val refusedStart = main && tracked.underWay?.address == event.address
    return StepOutcome(
        false,
        if (refusedStart) tracked.copy(underWay = null) else tracked,
        signInRefusal =
            SignInRefusal.Provider.takeIf {
                main && tracked.signingIn && isExternalSignInProvider(event.address)
            },
    )
}

private fun redirect(tracked: Tracked, event: NavigationStep.Redirect): StepOutcome {
    if (event.frame == Frame.Sub) {
        return StepOutcome(mayLoad(tracked.signingIn, event.address, Frame.Sub), tracked)
    }
    // A redirect continues the navigation under way. Without one, no sign-in carries over.
    val signingIn = tracked.underWay?.signingIn ?: false
    if (mayLoad(signingIn, event.address, Frame.Main)) {
        val next = UnderWay(event.address, afterNavigation(signingIn, event.address))
        return StepOutcome(true, tracked.copy(underWay = next))
    }
    val refusal =
        when {
            !signingIn -> null
            isExternalSignInProvider(event.address) -> SignInRefusal.Provider
            isExternalSignInRedirect(tracked.underWay.address, event.address) ->
                SignInRefusal.External
            else -> null
        }
    return StepOutcome(false, tracked.copy(underWay = null), signInRefusal = refusal)
}
