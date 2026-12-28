import SwiftUI
import WebKit

/// A short word about something the person asked for.
enum Notice: Equatable {
    case downloadStarted
    case downloadDone
    case downloadFailed
    case browserMissing
}

/// What lives as long as the process: the node in the network, the page, and whether the app is in
/// front.
@MainActor
@Observable
final class AppModel {
    /// A longer attempt means that the node does not come back by itself.
    static let tryLimit = Duration.seconds(10)
    /// How long the app then waits for the node it started again.
    static let renewedLimit = Duration.seconds(30)
    private static let askAgainEvery = Duration.seconds(15)

    @ObservationIgnored let events: any AppEvents
    @ObservationIgnored let tailnet: Tailnet
    @ObservationIgnored private let version: String
    @ObservationIgnored private let store = WKWebsiteDataStore.default()
    @ObservationIgnored private let networks = PhoneNetworks()
    @ObservationIgnored private let signIn = SignInWindow()
    @ObservationIgnored private var session: TailnetSession!
    @ObservationIgnored private var start = overviewAddress
    @ObservationIgnored private var joined = false
    @ObservationIgnored private var leftAt: ContinuousClock.Instant?
    @ObservationIgnored private var attempt: Task<Void, Never>?
    @ObservationIgnored private var askAgain: Task<Void, Never>?
    @ObservationIgnored private var noticeEnd: Task<Void, Never>?

    /// Nil until the proxy is set: a web view must not exist before it.
    private(set) var page: PageView?
    private(set) var network = PhoneNetwork.none
    private(set) var status = NodeStatus.starting
    private(set) var notice: Notice?
    /// A whole file that waits for the person to choose its place.
    var offered: URL?

    init(events: any AppEvents, data: URL, keyService: String, version: String) {
        self.events = events
        self.version = version
        tailnet = Tailnet.ofApp()
        session = TailnetSession(
            tailnet: tailnet, directory: data.appending(path: "tailnet", directoryHint: .isDirectory),
            hostname: nodeName(model: UIDevice.current.model),
            key: StateKey(service: keyService, account: tailnet.name), listener: self)
        let center = NotificationCenter.default
        center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) {
            [weak self] _ in MainActor.assumeIsolated { self?.left() }
        }
        center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) {
            [weak self] _ in MainActor.assumeIsolated { self?.returned() }
        }
    }

    private var inFront: Bool { leftAt == nil }

    var screen: Screen {
        screenOf(page?.state ?? .loading, status, online: network.online, firstRun: session.firstRun)
    }

    /// Joins the network once the person opens the app, at the page they left it on, if any.
    func join(at place: String?) {
        guard !joined else { return }
        joined = true
        if let place, destinationOf(place) == .lazurio { start = place }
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
        attempt?.cancel()
        askAgain?.cancel()
        events.leftFront(network.kind)
    }

    private func returned() {
        guard let leftAt else { return }
        self.leftAt = nil
        let away = (ContinuousClock.now - leftAt).components
        let millis = away.seconds * 1000 + away.attoseconds / 1_000_000_000_000_000
        events.returnedToFront(awayMillis: millis, network.kind)
        session.returned(awayMillis: millis)
        page?.retryFailed()
        askAgainLater()
        tryAfterReturn()
    }

    /// The safety net of a return: one tunnel of the app's own to the Environment the person was
    /// in. When it does not open, the node starts again behind the same proxy, once per return.
    private func tryAfterReturn() {
        attempt?.cancel()
        guard let page, page.state == .shown, tailnet.serves(page.address),
            let host = WebAddress(page.address)?.host, status == .running
        else { return }
        attempt = Task { [weak self] in
            guard let model = self else { return }
            if await model.reaches(host, within: Self.tryLimit) { return model.reachedAgain() }
            // Without a network no node helps; the change of the network comes by itself.
            guard !Task.isCancelled, model.network.online else { return }
            model.events.nodeRenewed()
            model.session.renewNode()
            if await model.reaches(host, within: Self.renewedLimit) { model.reachedAgain() }
        }
    }

    private func reaches(_ host: String, within limit: Duration) async -> Bool {
        let end = ContinuousClock.now + limit
        while !Task.isCancelled, ContinuousClock.now < end {
            if let proxy = session.proxy,
                await TunnelTry.reaches(host, through: proxy, within: end - .now)
            {
                return !Task.isCancelled
            }
            try? await Task.sleep(for: .milliseconds(300))
        }
        return false
    }

    private func reachedAgain() {
        events.reachedAfterReturn()
        page?.wake()
    }

    func retry() {
        if case .networkFailed = screen { session.restart() } else { page?.retryFailed() }
    }

    func openSignIn() {
        guard case .needsSignIn(let address) = status, let url = URL(string: address) else { return }
        signIn.open(url)
    }

    // The Admin approves the phone, or somebody starts the Environment, without the app hearing of
    // it, so an Environment that does not answer is asked again while the person looks.
    private func askAgainLater() {
        askAgain?.cancel()
        askAgain = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: Self.askAgainEvery)
                guard let self, !Task.isCancelled else { return }
                if screen == .waitingForEnvironment { page?.retryFailed() }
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
    func nodeChanged(_ status: NodeStatus) {
        let wasRunning = self.status == .running
        self.status = status
        events.nodeChanged(status)
        // The person is done in the window when the node no longer waits for them.
        if case .needsSignIn = status {} else { signIn.close() }
        // Whatever the failed page waited for may be here now.
        if status == .running, !wasRunning { page?.retryFailed() }
    }

    func proxyChanged(_ proxy: ProxyAccess) {
        WebProxy.use(proxy, for: tailnet.domains, in: store)
        if let page {
            page.retryFailed()
            page.wake()
            return
        }
        let page = PageView(store: store, version: version, start: start, shell: self)
        self.page = page
        page.open(start)
        askAgainLater()
    }
}

extension AppModel: PageView.Shell {
    func openInBrowser(_ address: String) {
        // A page in the background opens nothing.
        guard inFront, let url = URL(string: address) else { return }
        UIApplication.shared.open(url) { [weak self] opened in
            if !opened { self?.say(.browserMissing) }
        }
    }

    func pageFailed(_ code: Int) { events.pageFailed(code) }

    func pageProcessGone() { events.pageProcessGone() }

    func inNetwork(_ address: String) -> Bool { tailnet.serves(address) }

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
