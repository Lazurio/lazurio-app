package io.lazurio.app.shell

import io.lazurio.app.tailnet.Device
import io.lazurio.app.tailnet.NodeFailure
import io.lazurio.app.tailnet.NodeStatus

/** What the page's place in the window holds. */
sealed interface PageState {
    data object Loading : PageState

    data object Shown : PageState

    /** [inNetwork] when only the Organization's network reaches the address. */
    data class Failed(val host: String, val reason: PageFailure, val inNetwork: Boolean) :
        PageState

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

    /** The network waits for this device and the person can do something about it. */
    data class Connect(val problem: Device.Problem?) : Screen

    /** The network runs and the Environment does not answer: the app cannot tell why. */
    data class WaitingForEnvironment(val device: Device) : Screen

    data class NetworkFailed(val reason: NodeFailure) : Screen

    data class PageFailed(val host: String, val reason: PageFailure) : Screen

    data class InBrowser(val host: String) : Screen

    data class SignInAtProvider(val host: String) : Screen

    data class SignInElsewhere(val host: String) : Screen

    data object UpdateWebView : Screen
}

// Both phone apps run the cases of packages/shared/registration/phone-cases.json.
fun screenOf(
    page: PageState,
    node: NodeStatus,
    device: Device,
    online: Boolean,
    firstRun: Boolean,
): Screen =
    when {
        page is PageState.InBrowser -> Screen.InBrowser(page.host)
        page is PageState.SignInAtProvider -> Screen.SignInAtProvider(page.host)
        page is PageState.SignInElsewhere -> Screen.SignInElsewhere(page.host)
        // Without the network no Environment opens, so a device it waits for comes before any page.
        node == NodeStatus.NeedsSignIn -> if (online) ofDevice(device) else Screen.Offline
        // The phone was never signed in: the sign-in is about to come, and a page would only flash.
        firstRun && node == NodeStatus.Starting ->
            if (online) Screen.Connecting else Screen.Offline
        page == PageState.Shown -> Screen.None
        !online -> Screen.Offline
        // It is the library that signs the person in.
        page == PageState.SignIn && node !is NodeStatus.Failed -> Screen.SignIn
        page is PageState.Failed && page.inNetwork -> inNetwork(page, node, device)
        page is PageState.Failed -> Screen.PageFailed(page.host, page.reason)
        // Without the library there is no proxy, and without the proxy no page starts to load.
        node is NodeStatus.Failed -> Screen.NetworkFailed(node.reason)
        else -> Screen.Loading
    }

private fun ofDevice(device: Device): Screen =
    when (device.step) {
        null,
        Device.Step.Connecting -> Screen.Connecting
        Device.Step.SignIn -> Screen.SignIn
        Device.Step.Tap,
        Device.Step.Failed,
        Device.Step.Browser -> Screen.Connect(device.problem)
    }

private fun inNetwork(page: PageState.Failed, node: NodeStatus, device: Device): Screen =
    when {
        node is NodeStatus.Failed -> Screen.NetworkFailed(node.reason)
        node != NodeStatus.Running -> Screen.Connecting
        // The web view names it one way or the other, by whether the proxy's answer came first.
        page.reason == PageFailure.Unreachable || page.reason == PageFailure.Timeout ->
            Screen.WaitingForEnvironment(device)
        else -> Screen.PageFailed(page.host, page.reason)
    }
