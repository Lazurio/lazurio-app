/// What the page's place in the window holds.
enum PageState: Equatable {
    case loading
    case shown
    case failed(host: String, PageFailure)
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
    /// The network waits for this device and the person can do something about it. Without a tailnet the
    /// app does not know the networks of the account yet.
    case connect(Device.Problem?, tailnet: String?)
    /// The network runs and the Environment does not answer: the app cannot tell why.
    case waitingForEnvironment(Device, tailnet: String)
    /// Without a tailnet it is the library itself that failed.
    case networkFailed(NodeFailure, tailnet: String?)
    case pageFailed(host: String, PageFailure)
    case inBrowser(host: String)
    case signInAtProvider(host: String)
    case signInElsewhere(host: String)
}

/// What covers the page. `tailnet` is the network the page's address belongs to, if any: no other network
/// has a say. Both phone apps run the cases of packages/shared/networks/phone-cases.json.
func screenOf(
    _ page: PageState, _ tailnets: Tailnets?, _ tailnet: Tailnet?, library: NodeFailure?, online: Bool
) -> Screen {
    switch page {
    case .inBrowser(let host): return .inBrowser(host: host)
    case .signInAtProvider(let host): return .signInAtProvider(host: host)
    case .signInElsewhere(let host): return .signInElsewhere(host: host)
    default: break
    }
    // Without the sign-in and the list of networks no Environment opens.
    if let tailnets, tailnets.signedOut { return online ? .signIn : .offline }
    if let tailnets, !tailnets.listed {
        if !online { return .offline }
        return tailnets.problem == nil ? .connecting : .connect(tailnets.problem, tailnet: nil)
    }
    // Nor one in whose network this device is not.
    if let tailnet, tailnet.node == .needsSignIn { return online ? deviceScreen(tailnet) : .offline }
    if page == .shown { return .none }
    if !online { return .offline }
    if case .failed(let host, let reason) = page {
        guard let tailnet else { return .pageFailed(host: host, reason) }
        return inNetworkScreen(host, reason, tailnet, library)
    }
    // Without the library there is no proxy, and without the proxy no page starts to load.
    if let library { return .networkFailed(library, tailnet: nil) }
    return page == .signIn ? .signIn : .loading
}

private func deviceScreen(_ tailnet: Tailnet) -> Screen {
    switch tailnet.device.step {
    case nil, .connecting: .connecting
    case .signIn: .signIn
    case .tap, .failed, .browser: .connect(tailnet.device.problem, tailnet: tailnet.name)
    }
}

private func inNetworkScreen(
    _ host: String, _ reason: PageFailure, _ tailnet: Tailnet, _ library: NodeFailure?
) -> Screen {
    if let library { return .networkFailed(library, tailnet: nil) }
    if case .failed(let failure) = tailnet.node { return .networkFailed(failure, tailnet: tailnet.name) }
    if tailnet.node != .running { return .connecting }
    switch reason {
    // The way to it leads only through the proxy, and WebKit has all these names for a proxy that did
    // not get there.
    case .unreachable, .timeout, .connection:
        return .waitingForEnvironment(tailnet.device, tailnet: tailnet.name)
    default: return .pageFailed(host: host, reason)
    }
}
