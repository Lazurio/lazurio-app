import Foundation
import SwiftProtobuf

/// What the app knows of its node in one network.
enum NodeStatus: Equatable {
    case starting
    /// The network waits for this device. What the person can do about it is in `Device`.
    case needsSignIn
    case running
    case failed(NodeFailure)
}

/// What the library says of this device in the network (helpers/tailnet/mobile_registration.go,
/// deviceEvent).
struct Device: Decodable, Equatable {
    /// How far the registration is while the network waits for the device.
    enum Step: String, Decodable {
        case connecting, signIn
        /// The person's tap connects it.
        case tap
        case failed
        /// Only the control server's page can finish it.
        case browser
    }

    enum Problem: String, Decodable {
        case unreachable, refused, notFinished, switchedOff
    }

    var step: Step?
    var problem: Problem?
    /// How whoever approves the device knows it.
    var name: String?
    var code: String?
    var address: String?
    /// Lazurio's operator approves the devices of this network, not an Organization's Admin.
    var personal: Bool?
    /// The device was confirmed, but not by this app as far as it knows.
    var accountUnknown: Bool?
}

/// What a page that needs a sign-in gets from the library.
enum HandOver: Equatable {
    /// The Set-Cookie lines of Lazurio Auth, which sign the web view in.
    case cookies([String])
    /// The person has to sign in, in the system's window.
    case signIn
    /// Lazurio Auth offers no hand-over, so the pages show forms of their own.
    case forms
}

/// What the library says of a sign-in to an Integration (helpers/tailnet/mobile_integration.go).
struct IntegrationSaid: Decodable, Equatable {
    /// The app does not take it over, so the page goes on by itself.
    var goesOn: Bool?
    /// The service's address, for the system's window. Never for a log.
    var open: String?
    /// The window has nothing more to do.
    var close: Bool?
    /// What the Environment sets in the web view.
    var cookies: [String]?
    var environment: String?
    /// It ended and no page tells the person. With `environment` the library waits for its cookies.
    var interrupted: Bool?
}

enum NodeFailure: Equatable {
    /// The phone could not open the node's key or its saved state.
    case key
    /// The node or the library stopped.
    case stopped
}

/// The app's side of the conversation with the tailnet library, for as long as the process lives.
/// Everything here runs on the main thread, except the writes, the reads and the library itself.
@MainActor
final class TailnetSession {
    @MainActor
    protocol Listener: AnyObject {
        /// The networks of the account, or their nodes and devices, are others now.
        func tailnetsChanged(_ next: Tailnets)

        /// The library itself failed, or starts over when there is no reason.
        func libraryChanged(_ failure: NodeFailure?)

        /// The way for the web view: a proxy and the domains it is for. A new proxy is on another port and
        /// has another password than one before.
        func wayChanged(_ proxy: ProxyAccess, _ domains: [String])

        /// The way into the network is open again after a return.
        func wayOpen(_ tailnet: String)

        /// This device joined a network that the account got later.
        func joined(_ tailnet: String)

        /// The person's sign-in is to open in the system's window.
        func signInOpens(_ address: String)

        /// Lazurio Auth signed the person in.
        func signedIn()

        /// The system's window has nothing more to do.
        func windowDone()

        func handedOver(_ answer: HandOver)

        func integration(_ said: IntegrationSaid)
    }

    private let directory: URL
    private let hostname: String
    private let key: StateKey
    private weak var listener: Listener?
    private var conversation: Conversation?
    private var restartWanted = false
    private var network = PhoneNetwork.none

    /// The proxy of the running conversation, and the way the web view has.
    private var access: ProxyAccess?
    private var way: (proxy: ProxyAccess, domains: [String])?

    /// There while the pages are to be emptied, because another account signed in
    /// (helpers/tailnet/mobile_sign_in.go). Whoever empties them removes it.
    let emptyPages: URL

    init(directory: URL, hostname: String, key: StateKey, listener: Listener) {
        self.directory = directory
        self.hostname = hostname
        self.key = key
        self.listener = listener
        emptyPages = directory.appending(path: "library/empty-pages")
    }

    func start(_ network: PhoneNetwork) {
        precondition(conversation == nil, "the session runs")
        self.network = network
        let library = directory.appending(path: "library").path
        guard let next = Conversation(received: { [weak self] in self?.received($1, from: $0) },
            heard: { [weak self] in self?.heard($1, from: $0) }, ended: { [weak self] in self?.ended($0) })
        else { return failed(.stopped) }
        conversation = next
        next.tell(PhoneEvent(network, directory: library))
        next.begin()
    }

    func networkChanged(_ network: PhoneNetwork) {
        self.network = network
        conversation?.tell(PhoneEvent(network))
    }

    func left() {
        conversation?.tell(PhoneEvent(left: true))
    }

    /// The app is in front again: the library checks its proxy, renews its connections and makes sure
    /// that the way to the host opens, with a new node behind the same proxy when nothing else helps.
    func returned(awayMillis: Int64, to host: String?) {
        conversation?.tell(PhoneEvent(awayMillis: awayMillis, host: host))
    }

    /// Asks for the address of the person's sign-in, which comes as `signInOpens`.
    func signIn() {
        conversation?.tell(PhoneEvent(signIn: true))
    }

    /// The person's tap: this device may connect, to every network that waits for it.
    func connect() {
        conversation?.tell(PhoneEvent(connect: true))
    }

    /// Asks for the control server's own page of this device, which comes as `signInOpens`.
    func openNode(_ tailnet: String) {
        conversation?.tell(PhoneEvent(openNode: tailnet))
    }

    /// The device is to connect to the network as a new one.
    func startOver(_ tailnet: String) {
        conversation?.tell(PhoneEvent(startOver: tailnet))
    }

    /// Starts the network's node, which failed, again.
    func tryAgain(_ tailnet: String) {
        conversation?.tell(PhoneEvent(tryAgain: tailnet))
    }

    /// The person came to where the networks of their account may have changed.
    func readNetworks() {
        conversation?.tell(PhoneEvent(readNetworks: true))
    }

    /// Asks for the session a page needs. The answer comes in any case.
    func handOver() {
        guard let conversation else { return handedOver(.signIn) }
        conversation.tell(PhoneEvent(handOver: true))
    }

    /// A page hands a sign-in to an Integration over. The library takes it or lets it go on.
    func signInHandedOver(_ asked: IntegrationSignIn.Asked, cookies: String) {
        guard let conversation else { return listener?.integration(IntegrationSaid(goesOn: true)) ?? () }
        conversation.tell(
            PhoneEvent(
                .init(
                    address: asked.address, page: asked.page, top: asked.top, inputMillis: asked.inputMillis,
                    signingIn: asked.signingIn, cookies: cookies)))
    }

    /// The page of that sign-in is gone.
    func signInsPageLeft(bySystem: Bool) {
        conversation?.tell(PhoneEvent(bySystem ? .init(lost: true) : .init(left: true)))
    }

    /// The person closed the system's window, or it did not open.
    func windowClosed() { conversation?.tell(PhoneEvent(.init(closed: true))) }

    /// The cookies for a sign-in an earlier run of the app left behind, which the library ends.
    func endInterrupted(_ environment: String, cookies: String) {
        conversation?.tell(PhoneEvent(.init(cookies: cookies, interrupted: environment)))
    }

    /// Starts over with a new conversation, once the old one has let go of the node's state.
    func restart() {
        listener?.libraryChanged(nil)
        if let conversation {
            restartWanted = true
            conversation.end()
        } else {
            start(network)
        }
    }

    private func failed(_ reason: NodeFailure) { listener?.libraryChanged(reason) }

    private func openLibrary() {
        guard let conversation else { return }
        // Where the app before this one kept its only node.
        let earlierNode = directory.appending(path: "node").path
        conversation.open(key, hostname: hostname, earlierNode: earlierNode) { [weak self, weak conversation] in
            guard let self, conversation === self.conversation else { return }
            self.failed(.key)
        }
    }

    private func received(_ message: Lazurio_App_Helper_V1_HelperMessage, from sender: Conversation) {
        guard sender === conversation, !restartWanted else { return }
        switch message.kind {
        case .proxyEndpoint(let endpoint):
            access = ProxyAccess(
                port: UInt16(clamping: endpoint.port), username: endpoint.username,
                password: endpoint.password)
            openLibrary()
        case .failure(let failure):
            switch failure.code {
            case "proxy_lost": restart()
            default: failed(.stopped)
            }
        default:
            break
        }
    }

    private func heard(_ event: LibraryEvent, from sender: Conversation) {
        guard sender === conversation, !restartWanted else { return }
        if let address = event.open { listener?.signInOpens(address) }
        if event.signedIn == true { listener?.signedIn() }
        if event.close == true { listener?.windowDone() }
        if let next = event.networks { tailnetsChanged(next) }
        if let tailnet = event.joined { listener?.joined(tailnet) }
        if let tailnet = event.wayOpen { listener?.wayOpen(tailnet) }
        if let said = event.integration { listener?.integration(said) }
        switch event.handOver {
        case "cookies": handedOver(.cookies(event.cookies ?? []))
        case "page": handedOver(.forms)
        case nil: break
        default: handedOver(.signIn)
        }
    }

    private func handedOver(_ answer: HandOver) { listener?.handedOver(answer) }

    private func tailnetsChanged(_ next: Tailnets) {
        // The web view gets the way before it may open a page that needs it.
        if let access, way?.proxy != access || way?.domains != next.domains {
            way = (access, next.domains)
            listener?.wayChanged(access, next.domains)
        }
        listener?.tailnetsChanged(next)
    }

    private func ended(_ sender: Conversation) {
        guard sender === conversation else { return }
        conversation = nil
        access = nil
        // Nobody answers a page that still waits.
        handedOver(.signIn)
        listener?.integration(IntegrationSaid(goesOn: true))
        if restartWanted {
            restartWanted = false
            start(network)
        } else {
            failed(.stopped)
        }
    }
}

/// One event of the library's third pipe (helpers/tailnet/mobile.go, phoneEvent).
struct PhoneEvent: Encodable, Equatable {
    var networks: [PhoneNetwork.Interface]?
    var defaultInterface: String?
    var directory: String?
    var awayMillis: Int64?
    var host: String?
    var left: Bool?
    var signIn: Bool?
    var handOver: Bool?
    var open: Open?
    var connect: Bool?
    var openNode: String?
    var startOver: String?
    var tryAgain: String?
    var readNetworks: Bool?

    struct Open: Encodable, Equatable {
        let key: Data
        let hostname: String
        let earlierNode: String
    }
    var integration: Integration?

    /// What becomes of a sign-in to an Integration (helpers/tailnet/mobile_integration.go, integrationAsked).
    struct Integration: Encodable, Equatable {
        var address: String?
        var page: String?
        var top: Bool?
        var inputMillis: Int64?
        var signingIn: Bool?
        var cookies: String?
        var left: Bool?
        var lost: Bool?
        var closed: Bool?
        var interrupted: String?
    }

    init(_ network: PhoneNetwork, directory: String? = nil) {
        networks = network.interfaces
        defaultInterface = network.interfaces.first?.name ?? ""
        self.directory = directory
    }

    init(awayMillis: Int64, host: String?) {
        self.awayMillis = awayMillis
        self.host = host
    }

    init(left: Bool) {
        self.left = left
    }

    init(signIn: Bool) {
        self.signIn = signIn
    }

    init(handOver: Bool) {
        self.handOver = handOver
    }

    init(connect: Bool) {
        self.connect = connect
    }

    init(open: Open) {
        self.open = open
    }

    init(openNode: String) {
        self.openNode = openNode
    }

    init(startOver: String) {
        self.startOver = startOver
    }

    init(tryAgain: String) {
        self.tryAgain = tryAgain
    }

    init(readNetworks: Bool) {
        self.readNetworks = readNetworks
    }

    init(_ integration: Integration) {
        self.integration = integration
    }
}

/// One event of the library's fourth pipe (helpers/tailnet/mobile_sign_in.go, libraryEvent).
struct LibraryEvent: Decodable, Equatable {
    var open: String?
    var signedIn: Bool?
    var close: Bool?
    var networks: Tailnets?
    var joined: String?
    var wayOpen: String?
    var handOver: String?
    var cookies: [String]?
    var integration: IntegrationSaid?
}
