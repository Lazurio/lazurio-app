/// What the page's place in the window holds.
enum PageState: Equatable {
    case loading
    case shown
    /// `inNetwork` when only the Organization's network reaches the address.
    case failed(host: String, PageFailure, inNetwork: Bool)
    /// The page went on in the system's browser and nothing was here before it.
    case inBrowser(host: String)
    /// The page goes on after the person signed in, in the system's window.
    case signIn
    /// Only where Lazurio Auth offers no hand-over and a page shows its own form (Pages/PageSignIn.swift):
    /// the sign-in wanted to go on at Google or Apple.
    case signInAtProvider(host: String)
    /// GitHub sent the sign-in to another host.
    case signInElsewhere(host: String)
}

enum PageFailure: Equatable {
    /// The proxy did not reach the host.
    case unreachable
    case certificate
    case connection
    case redirects
    case notFound
    case timeout
    case other
}

/// What covers the page, or none when the page itself is to be seen.
enum Screen: Equatable {
    case none
    case loading
    case connecting
    case signIn
    case offline
    /// The network waits for this device and the person can do something about it.
    case connect(Device.Problem?)
    /// The network runs and the Environment does not answer: the app cannot tell why.
    case waitingForEnvironment(Device)
    case networkFailed(NodeFailure)
    case pageFailed(host: String, PageFailure)
    case inBrowser(host: String)
    case signInAtProvider(host: String)
    case signInElsewhere(host: String)
}

// Both phone apps run the cases of packages/shared/registration/phone-cases.json.
func screenOf(
    _ page: PageState, _ node: NodeStatus, _ device: Device, online: Bool, firstRun: Bool
) -> Screen {
    switch page {
    case .inBrowser(let host): return .inBrowser(host: host)
    case .signInAtProvider(let host): return .signInAtProvider(host: host)
    case .signInElsewhere(let host): return .signInElsewhere(host: host)
    default: break
    }
    // Without the network no Environment opens, so a device it waits for comes before any page.
    if node == .needsSignIn { return online ? deviceScreen(device) : .offline }
    // The phone was never signed in: the sign-in is about to come, and a page would only flash.
    if firstRun, node == .starting { return online ? .connecting : .offline }
    if page == .shown { return .none }
    if !online { return .offline }
    if page == .signIn {
        // It is the library that signs the person in.
        if case .failed(let reason) = node { return .networkFailed(reason) }
        return .signIn
    }
    if case .failed(let host, let reason, let inNetwork) = page {
        return inNetwork ? inNetworkScreen(host, reason, node, device) : .pageFailed(host: host, reason)
    }
    // Without the library there is no proxy, and without the proxy no page starts to load.
    if case .failed(let reason) = node { return .networkFailed(reason) }
    return .loading
}

private func deviceScreen(_ device: Device) -> Screen {
    switch device.step {
    case nil, .connecting: .connecting
    case .signIn: .signIn
    case .tap, .failed, .browser: .connect(device.problem)
    }
}

private func inNetworkScreen(
    _ host: String, _ reason: PageFailure, _ node: NodeStatus, _ device: Device
) -> Screen {
    if case .failed(let failure) = node { return .networkFailed(failure) }
    if node != .running { return .connecting }
    switch reason {
    // The way to it leads only through the proxy, and WebKit has all these names for a proxy that did
    // not get there.
    case .unreachable, .timeout, .connection: return .waitingForEnvironment(device)
    default: return .pageFailed(host: host, reason)
    }
}
