import Foundation
import SwiftProtobuf

/// What the app knows of its node in the Organization's network.
enum NodeStatus: Equatable {
    case starting
    /// The network waits until the person signs in at the address, in the system's own window.
    case needsSignIn(address: String)
    case running
    case failed(NodeFailure)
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
    }

    private let tailnet: Tailnet
    private let directory: URL
    private let hostname: String
    private let key: StateKey
    private weak var listener: Listener?
    private var conversation: Conversation?
    private var restartWanted = false
    /// The node was dropped and is to start again in the same conversation.
    private var renewing = false
    private var network = PhoneNetwork.none

    private(set) var status = NodeStatus.starting
    private(set) var proxy: ProxyAccess?
    /// Whether this phone has never had a node, so a sign-in is about to be asked for.
    let firstRun: Bool

    init(tailnet: Tailnet, directory: URL, hostname: String, key: StateKey, listener: Listener) {
        self.tailnet = tailnet
        self.directory = directory
        self.hostname = hostname
        self.key = key
        self.listener = listener
        firstRun = !FileManager.default.fileExists(atPath: directory.appending(path: "node").path)
    }

    func start(_ network: PhoneNetwork) {
        precondition(conversation == nil, "the session runs")
        self.network = network
        let library = directory.appending(path: "library").path
        guard let next = Conversation(received: { [weak self] in self?.received($1, from: $0) },
            ended: { [weak self] in self?.ended($0) })
        else { return report(.failed(.stopped)) }
        conversation = next
        next.tell(PhoneEvent(network, directory: library))
        next.begin()
    }

    func networkChanged(_ network: PhoneNetwork) {
        self.network = network
        conversation?.tell(PhoneEvent(network))
    }

    /// The app is in front again: the library checks its proxy and renews its connections.
    func returned(awayMillis: Int64) {
        conversation?.tell(PhoneEvent(awayMillis: awayMillis))
    }

    /// Ends the node and starts it again behind the same proxy, so the page keeps its way.
    func renewNode() {
        guard let conversation, !renewing, !restartWanted else { return }
        renewing = true
        report(.starting)
        conversation.tell(PhoneEvent(dropNodes: true))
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
            if renewing {
                // What the dropped node still says on its way out is not the next one's state.
                guard case .stopped = state.state else { return }
                renewing = false
                startNode()
            } else {
                nodeChanged(state)
            }
        case .failure(let failure):
            switch failure.code {
            case "proxy_lost": restart()
            case "state_unreadable": report(.failed(.key))
            default: report(.failed(.stopped))
            }
        default:
            break
        }
    }

    private func nodeChanged(_ state: Lazurio_App_Tailnet_V1_NodeState) {
        switch state.state {
        case .starting: report(.starting)
        case .running: report(.running)
        case .needsLogin(let login):
            report(
                tailnet.mayOpenSignIn(login.loginURL)
                    ? .needsSignIn(address: login.loginURL) : .failed(.stopped))
        case .stopped: report(.failed(.stopped))
        case nil: break
        }
    }

    private func ended(_ sender: Conversation) {
        guard sender === conversation else { return }
        conversation = nil
        proxy = nil
        renewing = false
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
    var dropNodes: Bool?

    init(_ network: PhoneNetwork, directory: String? = nil) {
        networks = network.interfaces
        defaultInterface = network.interfaces.first?.name ?? ""
        self.directory = directory
    }

    init(awayMillis: Int64) {
        self.awayMillis = awayMillis
    }

    init(dropNodes: Bool) {
        self.dropNodes = dropNodes
    }
}
