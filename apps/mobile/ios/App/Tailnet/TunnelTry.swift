import Foundation
import Network

/// One attempt to reach a host of the Organization's network the way a page does: through the
/// node's proxy. It opens the tunnel and closes it again, and sends the host nothing.
enum TunnelTry {
    static func reaches(_ host: String, through proxy: ProxyAccess, within limit: Duration) async -> Bool {
        guard let port = NWEndpoint.Port(rawValue: proxy.port) else { return false }
        let connection = NWConnection(host: .ipv4(.loopback), port: port, using: .tcp)
        let attempt = Attempt(connection)
        return await withTaskCancellationHandler {
            await withCheckedContinuation { done in
                attempt.begin(request(for: host, with: proxy), within: limit) { done.resume(returning: $0) }
            }
        } onCancel: {
            attempt.cancel()
        }
    }

    static func request(for host: String, with proxy: ProxyAccess) -> Data {
        let password = Data("\(proxy.username):\(proxy.password)".utf8).base64EncodedString()
        return Data(
            """
            CONNECT \(host):443 HTTP/1.1\r
            Host: \(host):443\r
            Proxy-Authorization: Basic \(password)\r
            \r

            """.utf8)
    }

    /// Everything of it happens on its queue, and it answers once.
    private final class Attempt: @unchecked Sendable {
        private let connection: NWConnection
        private let queue = DispatchQueue(label: "tunnel-try")
        private var done: (@Sendable (Bool) -> Void)?
        private var cancelled = false

        init(_ connection: NWConnection) {
            self.connection = connection
        }

        func begin(_ request: Data, within limit: Duration, _ done: @escaping @Sendable (Bool) -> Void) {
            queue.async { [self] in
                self.done = done
                if cancelled { return finish(false) }
                connection.stateUpdateHandler = { [self] in
                    switch $0 {
                    // A refused connection waits for a better network, which loopback never gets.
                    case .waiting, .failed: finish(false)
                    default: break
                    }
                }
                connection.start(queue: queue)
                connection.send(content: request, completion: .idempotent)
                connection.receive(minimumIncompleteLength: 12, maximumLength: 1024) { [self] data, _, _, _ in
                    finish(data.map { String(decoding: $0, as: UTF8.self).hasPrefix("HTTP/1.1 200") } ?? false)
                }
                let nanoseconds = limit.components.seconds * 1_000_000_000 + limit.components.attoseconds / 1_000_000_000
                queue.asyncAfter(deadline: .now() + .nanoseconds(Int(max(0, nanoseconds)))) { [self] in finish(false) }
            }
        }

        func cancel() {
            queue.async { [self] in
                cancelled = true
                finish(false)
            }
        }

        private func finish(_ reached: Bool) {
            guard let done else { return }
            self.done = nil
            connection.stateUpdateHandler = nil
            connection.cancel()
            done(reached)
        }
    }
}
