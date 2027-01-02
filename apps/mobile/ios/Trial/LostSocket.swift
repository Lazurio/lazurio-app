#if DEBUG
    import UIKit

    /// Only in the build for a simulator: takes the proxy's listener away once the app leaves the front,
    /// as iOS does to an app that sleeps and a simulator does not. The app keeps the number of its socket
    /// and nobody hears a knock on it any more. The scenarios ask for it with a notification from outside.
    @MainActor
    enum LostSocket {
        private static var wanted = false

        static func follow() {
            CFNotificationCenterAddObserver(
                CFNotificationCenterGetDarwinNotifyCenter(), nil,
                { _, _, _, _, _ in MainActor.assumeIsolated { LostSocket.wanted = true } },
                "io.lazurio.app.trial.lose-socket" as CFString, nil, .deliverImmediately)
            NotificationCenter.default.addObserver(
                forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
            ) { _ in MainActor.assumeIsolated { lose() } }
        }

        private static func lose() {
            guard wanted else { return }
            wanted = false
            for descriptor in Int32(3)..<1024 where listensOnThePhone(descriptor) {
                let other = socket(AF_INET, SOCK_STREAM, 0)
                dup2(other, descriptor)
                close(other)
            }
        }

        private static func listensOnThePhone(_ descriptor: Int32) -> Bool {
            // iOS does not say whether a socket listens; one that has nobody at its other end does.
            var other = sockaddr_storage()
            var otherSize = socklen_t(MemoryLayout<sockaddr_storage>.size)
            let connected = withUnsafeMutablePointer(to: &other) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getpeername(descriptor, $0, &otherSize) }
            }
            guard connected != 0, errno == ENOTCONN else { return false }
            var address = sockaddr_in()
            var size = socklen_t(MemoryLayout<sockaddr_in>.size)
            let known = withUnsafeMutablePointer(to: &address) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(descriptor, $0, &size) }
            }
            return known == 0 && Int32(address.sin_family) == AF_INET
                && address.sin_addr.s_addr == inet_addr("127.0.0.1")
        }
    }
#endif
