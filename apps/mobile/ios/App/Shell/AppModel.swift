import SwiftUI
import WebKit

/// A short word about something the person asked for.
enum Notice: Equatable {
    case downloadStarted
    case downloadDone
    case downloadFailed
    case browserMissing
    /// This device joined networks that the account got later.
    case joined(String)
}

/// What lives as long as the process: the node in the network, the page, and whether the app is in
/// front.
@MainActor
@Observable
final class AppModel {
    private static let askAgainEvery = Duration.seconds(15)

    @ObservationIgnored let events: any AppEvents
    @ObservationIgnored private let version: String
    @ObservationIgnored private let store = WKWebsiteDataStore.default()
    @ObservationIgnored private let networks = PhoneNetworks()
    @ObservationIgnored private let signIn = SignInWindow()
    @ObservationIgnored private var session: TailnetSession!
    @ObservationIgnored private let lastPlace: LastPlace
    @ObservationIgnored private var start = overviewAddress
    @ObservationIgnored private var joined = false
    @ObservationIgnored private var empties = false
    @ObservationIgnored private var leftAt: ContinuousClock.Instant?
    /// Since when each network's node runs.
    @ObservationIgnored private var runsSince: [String: ContinuousClock.Instant] = [:]
    @ObservationIgnored private var askAgain: Task<Void, Never>?
    @ObservationIgnored private var noticeEnd: Task<Void, Never>?

    /// Nil until the proxy is set: a web view must not exist before it.
    private(set) var page: PageView?
    private(set) var network = PhoneNetwork.none
    /// The networks of the account, or nil while the library has not said.
    private(set) var tailnets: Tailnets?
    /// Why the library itself does not run.
    private(set) var failure: NodeFailure?
    private(set) var notice: Notice?
    /// A whole file that waits for the person to choose its place.
    var offered: URL?
    /// A sign-in to an Integration was interrupted, and no page says so.
    var interrupted = false

    init(events: any AppEvents, data: URL, keyService: String, version: String) {
        self.events = events
        self.version = version
        lastPlace = LastPlace(file: data.appending(path: "last-place", directoryHint: .notDirectory))
        session = TailnetSession(
            directory: data.appending(path: "tailnet", directoryHint: .isDirectory),
            hostname: nodeName(model: UIDevice.current.model),
            key: StateKey(service: keyService), listener: self)
        let center = NotificationCenter.default
        center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) {
            [weak self] _ in MainActor.assumeIsolated { self?.left() }
        }
        center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) {
            [weak self] _ in MainActor.assumeIsolated { self?.returned() }
        }
    }

    private var inFront: Bool { leftAt == nil }

    /// The network the page's address belongs to, if any.
    private var tailnet: Tailnet? { tailnets?.of(page?.address ?? start) }

    var screen: Screen {
        screenOf(page?.state ?? .loading, tailnets, tailnet, library: failure, online: network.online)
    }

    /// Joins the network once the person opens the app, at the page they left it on, if any.
    func join() {
        guard !joined else { return }
        joined = true
        if let place = lastPlace.read(), destinationOf(place) == .lazurio { start = place }
        events.launching()
        var first = true
        networks.follow { [weak self] network in
            guard let self else { return }
            self.network = network
            if first {
                first = false
                events.launched(network.kind)
                session.start(network)
            } else {
                events.networkChanged(network.kind, inFront: inFront)
                session.networkChanged(network)
                if network.online { page?.retryFailed() }
            }
        }
    }

    private func left() {
        guard joined, leftAt == nil else { return }
        leftAt = .now
        askAgain?.cancel()
        page?.left()
        events.leftFront(network.kind)
        session.left()
    }

    private func returned() {
        guard let leftAt else { return }
        self.leftAt = nil
        let away = (ContinuousClock.now - leftAt).components
        let millis = away.seconds * 1000 + away.attoseconds / 1_000_000_000_000_000
        events.returnedToFront(awayMillis: millis, network.kind)
        session.returned(awayMillis: millis, to: hostOnScreen)
        page?.returned()
        askAgainLater()
    }

    /// The Environment the person was in, whose way back the library looks after.
    private var hostOnScreen: String? {
        guard let page, tailnet != nil else { return nil }
        return WebAddress(page.address)?.host
    }

    func retry() {
        if case .networkFailed = screen { session.restart() } else { page?.retryFailed() }
    }

    func openSignIn() { session.signIn() }

    func connect() { session.connect() }

    func openNode(_ tailnet: String) { session.openNode(tailnet) }

    func startOver(_ tailnet: String) { session.startOver(tailnet) }

    func tryAgain(_ tailnet: String) { session.tryAgain(tailnet) }

    /// Makes the page, once there is nothing left in the web view of an account before this one.
    private func showPage() {
        guard page == nil, !empties else { return }
        if FileManager.default.fileExists(atPath: session.emptyPages.path) { return emptyPages() }
        let page = PageView(store: store, version: version, start: start, shell: self)
        self.page = page
        page.open(start)
        askAgainLater()
    }

    private func emptyPages() {
        empties = true
        start = overviewAddress
        lastPlace.forget()
        placed(nil)
        Task {
            await store.removeData(
                ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
            // While it stays, no page opens: the one before could still be there.
            try? FileManager.default.removeItem(at: session.emptyPages)
            empties = false
            if !FileManager.default.fileExists(atPath: session.emptyPages.path) { showPage() }
        }
    }

    // The Admin approves the phone, or somebody starts the Environment, without the app hearing of
    // it, so an Environment that does not answer is asked again while the person looks.
    private func askAgainLater() {
        askAgain?.cancel()
        askAgain = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: Self.askAgainEvery)
                guard let self, !Task.isCancelled else { return }
                if case .waitingForEnvironment = screen { page?.askAgain() }
            }
        }
    }

    /// The offered file has its place, or the person did not want it.
    func placed(_ result: Result<URL, any Error>?) {
        guard let file = offered else { return }
        offered = nil
        Downloads.remove(file)
        switch result {
        case .success: say(.downloadDone)
        case .failure: say(.downloadFailed)
        case nil: break
        }
    }
}

extension AppModel: TailnetSession.Listener {
    func tailnetsChanged(_ next: Tailnets) {
        let before = tailnets
        tailnets = next
        runsSince = runsSince.filter { name, _ in next.networks.contains { $0.name == name } }
        for tailnet in next.networks {
            guard tailnet.node != before?.networks.first(where: { $0.name == tailnet.name })?.node else { continue }
            events.nodeChanged(tailnet.node)
            guard tailnet.node == .running else {
                runsSince[tailnet.name] = nil
                continue
            }
            runsSince[tailnet.name] = .now
            // Whatever the failed page waited for may be here now.
            guard tailnet.name == self.tailnet?.name else { continue }
            page?.retryFailed(afresh: true)
            page?.wake()
        }
    }

    func libraryChanged(_ failure: NodeFailure?) {
        self.failure = failure
        events.nodeChanged(failure.map(NodeStatus.failed) ?? .starting)
    }

    func wayChanged(_ proxy: ProxyAccess, _ domains: [String]) {
        WebProxy.use(proxy, for: domains, in: store)
        if let page {
            page.retryFailed()
            page.wake()
            return
        }
        showPage()
    }

    func wayOpen(_ tailnet: String) {
        if tailnet == self.tailnet?.name { page?.wake() }
    }

    func joined(_ tailnet: String) {
        if case .joined(let others) = notice { return say(.joined("\(others), \(tailnet)")) }
        say(.joined(tailnet))
    }

    func signInOpens(_ address: String) {
        guard inFront, mayOpenSignIn(address), let url = URL(string: address) else { return }
        signIn.open(url)
    }

    func signedIn() {
        guard FileManager.default.fileExists(atPath: session.emptyPages.path) else { return page?.signedIn() ?? () }
        page?.close()
        page = nil
        showPage()
    }

    func windowDone() { signIn.close() }

    func handedOver(_ answer: HandOver) { page?.handedOver(answer) }

    func integration(_ said: IntegrationSaid) {
        let environment = said.environment.flatMap { URL(string: $0) }
        if let environment, let lines = said.cookies { Task { [store] in await store.keep(lines, from: environment) } }
        if said.goesOn == true { page?.signInGoesOn() }
        if let address = said.open { openService(address) }
        if said.close == true || said.interrupted == true { signIn.close() }
        guard said.interrupted == true else { return }
        interrupted = true
        guard let environment else { return }
        Task { [weak self, store] in
            let address = environment.appending(path: "api/integrations/cancel")
            var header = cookieHeader(await store.httpCookieStore.allCookies(), for: address)
            // Right after the app starts the store may not have read its cookies from the disk yet, and
            // the Environment refuses who comes without them.
            for _ in 0..<20 where header.isEmpty {
                try? await Task.sleep(for: .milliseconds(500))
                header = cookieHeader(await store.httpCookieStore.allCookies(), for: address)
            }
            self?.session.endInterrupted(said.environment ?? "", cookies: header)
        }
    }

    /// The library checked the address. A window nobody sees would leave the page waiting.
    private func openService(_ address: String) {
        guard inFront, let url = URL(string: address) else { return session.windowClosed() }
        signIn.open(url) { [weak self] in self?.session.windowClosed() }
    }
}

extension AppModel: PageView.Shell {
    func handOver() { session.handOver() }

    func openInBrowser(_ address: String) {
        // A page in the background opens nothing.
        guard inFront, let url = URL(string: address) else { return }
        UIApplication.shared.open(url) { [weak self] opened in
            if !opened { self?.say(.browserMissing) }
        }
    }

    func pageFailed(_ code: Int) {
        events.pageFailed(code)
        // Or the page belongs to a network the app has not heard of.
        if tailnet == nil { session.readNetworks() }
    }

    func nodeRunsSince(_ address: String) -> ContinuousClock.Instant? {
        tailnets?.of(address).flatMap { runsSince[$0.name] }
    }

    func pageProcessGone() { events.pageProcessGone() }

    func placeChanged(_ address: String) {
        // Not of the account before, whose page may still be there.
        if !empties { lastPlace.keep(address) }
        // The account may have got another network meanwhile, and the Overview leads into it.
        if pageNameOf(address) == .overview { session.readNetworks() }
    }

    func inNetwork(_ address: String) -> Bool { tailnets?.of(address) != nil }

    func signInHandedOver(_ asked: IntegrationSignIn.Asked, cookies: String) {
        session.signInHandedOver(asked, cookies: cookies)
    }

    func signInsPageLeft(bySystem: Bool) { session.signInsPageLeft(bySystem: bySystem) }

    func offer(_ file: URL) {
        // One window at a time; the file before this one was not wanted.
        if let offered { Downloads.remove(offered) }
        notice = nil
        offered = file
    }

    func say(_ notice: Notice) {
        self.notice = notice
        noticeEnd?.cancel()
        noticeEnd = Task { [weak self] in
            try? await Task.sleep(for: .seconds(4))
            if !Task.isCancelled { self?.notice = nil }
        }
    }
}
