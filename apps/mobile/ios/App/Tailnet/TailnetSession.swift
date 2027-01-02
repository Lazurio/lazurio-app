import Foundation
import SwiftProtobuf

/// What the app knows of its node in the Organization's network.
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
        case unreachable, refused, notFinished, switchedOff, notListed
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
        func nodeChanged(_ status: NodeStatus)

        /// A new proxy, on another port and with another password than one before.
        func proxyChanged(_ proxy: ProxyAccess)

        /// The person's sign-in is to open in the system's window.
        func signInOpens(_ address: String)

        /// Lazurio Auth signed the person in.
        func signedIn()

        /// The system's window has nothing more to do.
        func windowDone()

        func deviceChanged(_ device: Device)

        func handedOver(_ answer: HandOver)

        func integration(_ said: IntegrationSaid)
    }

    private let tailnet: Tailnet
    private let directory: URL
    private let hostname: String
    private let key: StateKey
    private weak var listener: Listener?
    private var conversation: Conversation?
    private var restartWanted = false
    private var network = PhoneNetwork.none

    private(set) var status = NodeStatus.starting
    private(set) var proxy: ProxyAccess?
    /// Whether this phone has never had a node, so a sign-in is about to be asked for.
    private(set) var firstRun: Bool

    /// There while the pages are to be emptied, because another account signed in
    /// (helpers/tailnet/mobile_sign_in.go). Whoever empties them removes it.
    let emptyPages: URL

    init(tailnet: Tailnet, directory: URL, hostname: String, key: StateKey, listener: Listener) {
        self.tailnet = tailnet
        self.directory = directory
        self.hostname = hostname
        self.key = key
        self.listener = listener
        emptyPages = directory.appending(path: "library/empty-pages")
        firstRun = !FileManager.default.fileExists(atPath: directory.appending(path: "node").path)
    }

    func start(_ network: PhoneNetwork) {
        precondition(conversation == nil, "the session runs")
        self.network = network
        let library = directory.appending(path: "library").path
        guard let next = Conversation(received: { [weak self] in self?.received($1, from: $0) },
            heard: { [weak self] in self?.heard($1, from: $0) }, ended: { [weak self] in self?.ended($0) })
        else { return report(.failed(.stopped)) }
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

    /// The person's tap: this device may connect.
    func connect() {
        conversation?.tell(PhoneEvent(connect: true))
    }

    /// Asks for the control server's own page of this device, which comes as `signInOpens`.
    func openNode() {
        conversation?.tell(PhoneEvent(openNode: true))
    }

    /// The device is to connect as a new one. The library ends its node and then starts over.
    func startOver() {
        conversation?.tell(PhoneEvent(startOver: true))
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
        report(.starting)
        if let conversation {
            restartWanted = true
            conversation.end()
        } else {
            start(network)
        }
    }

    private func report(_ next: NodeStatus) {
        status = next
        listener?.nodeChanged(next)
    }

    private func startNode() {
        guard let conversation else { return }
        let key = key
        var start = Lazurio_App_Tailnet_V1_StartNode()
        start.tailnet = tailnet.name
        start.controlURL = tailnet.controlUrl
        start.hostname = hostname
        start.stateDirectory = directory.appending(path: "node").path
        start.domains = tailnet.domains
        // The Keychain may take its time, so it is asked on the conversation's own queue.
        conversation.ask { [start] () throws(StateKey.Refused) in
            var message = Lazurio_App_Helper_V1_AppMessage()
            message.requestID = 1
            message.startNode = start
            message.startNode.stateKey = try key.open()
            return message
        } refused: { [weak self, weak conversation] in
            guard let self, conversation === self.conversation else { return }
            self.report(.failed(.key))
        }
    }

    private func received(_ message: Lazurio_App_Helper_V1_HelperMessage, from sender: Conversation) {
        guard sender === conversation, !restartWanted else { return }
        switch message.kind {
        case .proxyEndpoint(let endpoint):
            let access = ProxyAccess(
                port: UInt16(clamping: endpoint.port), username: endpoint.username,
                password: endpoint.password)
            proxy = access
            listener?.proxyChanged(access)
            startNode()
        case .nodeState(let state):
            nodeChanged(state)
        case .failure(let failure):
            switch failure.code {
            case "proxy_lost", "start_over": restart()
            case "state_unreadable": report(.failed(.key))
            default: report(.failed(.stopped))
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
        if let device = event.device { listener?.deviceChanged(device) }
        if let said = event.integration { listener?.integration(said) }
        switch event.handOver {
        case "cookies": handedOver(.cookies(event.cookies ?? []))
        case "page": handedOver(.forms)
        case nil: break
        default: handedOver(.signIn)
        }
    }

    private func handedOver(_ answer: HandOver) { listener?.handedOver(answer) }

    private func nodeChanged(_ state: Lazurio_App_Tailnet_V1_NodeState) {
        switch state.state {
        case .starting: report(.starting)
        case .running:
            // A node that starts anew later on is no first sign-in.
            firstRun = false
            report(.running)
        case .needsLogin: report(.needsSignIn)
        case .stopped: report(.failed(.stopped))
        case nil: break
        }
    }

    private func ended(_ sender: Conversation) {
        guard sender === conversation else { return }
        conversation = nil
        proxy = nil
        // Nobody answers a page that still waits.
        handedOver(.signIn)
        listener?.integration(IntegrationSaid(goesOn: true))
        if restartWanted {
            restartWanted = false
            start(network)
        } else {
            report(.failed(.stopped))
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
    var connect: Bool?
    var openNode: Bool?
    var startOver: Bool?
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

    init(openNode: Bool) {
        self.openNode = openNode
    }

    init(startOver: Bool) {
        self.startOver = startOver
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
    var device: Device?
    var handOver: String?
    var cookies: [String]?
    var integration: IntegrationSaid?
}
