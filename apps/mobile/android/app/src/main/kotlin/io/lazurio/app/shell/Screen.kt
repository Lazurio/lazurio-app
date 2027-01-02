package io.lazurio.app.shell

import io.lazurio.app.tailnet.Device
import io.lazurio.app.tailnet.NodeFailure
import io.lazurio.app.tailnet.NodeStatus
import io.lazurio.app.tailnet.Tailnet
import io.lazurio.app.tailnet.Tailnets

/** What the page's place in the window holds. */
sealed interface PageState {
    data object Loading : PageState

    data object Shown : PageState

    data class Failed(val host: String, val reason: PageFailure) : PageState

    /** The page went on in the system's browser and nothing was here before it. */
    data class InBrowser(val host: String) : PageState

    /** The page goes on after the person signed in, in the system's window. */
    data object SignIn : PageState

    /**
     * Only where Lazurio Auth offers no hand-over and a page shows its own form (pages/PageSignIn.kt),
     * as the state after this one: the sign-in wanted to go on at Google or Apple.
     */
    data class SignInAtProvider(val host: String) : PageState

    /** GitHub sent the sign-in to another host. */
    data class SignInElsewhere(val host: String) : PageState
}

enum class PageFailure {
    /** The proxy did not reach the host. */
    Unreachable,
    Certificate,
    Connection,
    Redirects,
    NotFound,
    Timeout,
    Other,
}

/** What covers the page, or None when the page itself is to be seen. */
sealed interface Screen {
    data object None : Screen

    data object Loading : Screen

    data object Connecting : Screen

    data object SignIn : Screen

    data object Offline : Screen

    /**
     * The network waits for this device and the person can do something about it. Without a [tailnet]
     * the app does not know the networks of the account yet.
     */
    data class Connect(val problem: Device.Problem?, val tailnet: String?) : Screen

    /** The network runs and the Environment does not answer: the app cannot tell why. */
    data class WaitingForEnvironment(val device: Device, val tailnet: String) : Screen

    /** Without a [tailnet] it is the library itself that failed. */
    data class NetworkFailed(val reason: NodeFailure, val tailnet: String?) : Screen

    data class PageFailed(val host: String, val reason: PageFailure) : Screen

    data class InBrowser(val host: String) : Screen

    data class SignInAtProvider(val host: String) : Screen

    data class SignInElsewhere(val host: String) : Screen

    data object UpdateWebView : Screen
}

/**
 * What covers the page. [tailnet] is the network the page's address belongs to, if any: no other
 * network has a say. Both phone apps run the cases of packages/shared/networks/phone-cases.json.
 */
fun screenOf(
    page: PageState,
    tailnets: Tailnets?,
    tailnet: Tailnet?,
    library: NodeFailure?,
    online: Boolean,
): Screen =
    when {
        page is PageState.InBrowser -> Screen.InBrowser(page.host)
        page is PageState.SignInAtProvider -> Screen.SignInAtProvider(page.host)
        page is PageState.SignInElsewhere -> Screen.SignInElsewhere(page.host)
        // Without the sign-in and the list of networks no Environment opens.
        tailnets?.signedOut == true -> if (online) Screen.SignIn else Screen.Offline
        tailnets?.listed == false && !online -> Screen.Offline
        tailnets?.listed == false ->
            if (tailnets.problem == null) Screen.Connecting
            else Screen.Connect(tailnets.problem, null)
        // Nor one in whose network this device is not.
        tailnet?.node == NodeStatus.NeedsSignIn ->
            if (online) ofDevice(tailnet) else Screen.Offline
        page == PageState.Shown -> Screen.None
        !online -> Screen.Offline
        // Without the library there is no proxy, and without the proxy no page starts to load.
        library != null && page !is PageState.Failed -> Screen.NetworkFailed(library, null)
        page == PageState.SignIn -> Screen.SignIn
        page is PageState.Failed && tailnet != null -> inNetwork(page, tailnet, library)
        page is PageState.Failed -> Screen.PageFailed(page.host, page.reason)
        else -> Screen.Loading
    }

private fun ofDevice(tailnet: Tailnet): Screen =
    when (tailnet.device.step) {
        null,
        Device.Step.Connecting -> Screen.Connecting
        Device.Step.SignIn -> Screen.SignIn
        Device.Step.Tap,
        Device.Step.Failed,
        Device.Step.Browser -> Screen.Connect(tailnet.device.problem, tailnet.name)
    }

private fun inNetwork(page: PageState.Failed, tailnet: Tailnet, library: NodeFailure?): Screen {
    val node = tailnet.node
    return when {
        library != null -> Screen.NetworkFailed(library, null)
        node is NodeStatus.Failed -> Screen.NetworkFailed(node.reason, tailnet.name)
        node != NodeStatus.Running -> Screen.Connecting
        // The web view names it one way or the other, by whether the proxy's answer came first.
        page.reason == PageFailure.Unreachable || page.reason == PageFailure.Timeout ->
            Screen.WaitingForEnvironment(tailnet.device, tailnet.name)
        else -> Screen.PageFailed(page.host, page.reason)
    }
}
