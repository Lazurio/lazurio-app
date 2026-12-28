import Foundation
import Network

enum NetworkKind {
    case none
    case wifi
    case mobile
    case other
}

/// The network the system routes the app through now, as the library needs to hear of it.
struct PhoneNetwork: Equatable {
    struct Interface: Equatable, Encodable {
        let name: String
        let index: Int
        let mtu: Int
        /// With the length of the prefix, `192.168.1.5/24`.
        let addresses: [String]
    }

    static let none = PhoneNetwork(kind: .none, interfaces: [])

    let kind: NetworkKind
    let interfaces: [Interface]

    var online: Bool { kind != .none }
}

/// Follows the system's network path. iOS tells an app about its changes here and nowhere the
/// library itself could hear of them.
@MainActor
final class PhoneNetworks {
    private let monitor = NWPathMonitor()
    private(set) var current: PhoneNetwork?

    /// Calls back with the network of this moment first and with every change after it.
    func follow(_ changed: @escaping @MainActor (PhoneNetwork) -> Void) {
        monitor.pathUpdateHandler = { path in
            MainActor.assumeIsolated {
                let next = Self.describe(path)
                guard next != self.current else { return }
                self.current = next
                changed(next)
            }
        }
        monitor.start(queue: .main)
    }

    private static func describe(_ path: NWPath) -> PhoneNetwork {
        // The first interface is the one the system prefers, and the node's connections go there.
        guard path.status == .satisfied, let main = path.availableInterfaces.first else {
            return .none
        }
        let kind: NetworkKind =
            switch main.type {
            case .wifi: .wifi
            case .cellular: .mobile
            default: .other
            }
        let found = systemInterface(main.name)
        return PhoneNetwork(
            kind: kind,
            interfaces: [
                .init(
                    name: main.name, index: main.index, mtu: found.mtu ?? 1500,
                    addresses: found.addresses)
            ])
    }

    private static func systemInterface(_ name: String) -> (mtu: Int?, addresses: [String]) {
        var first: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&first) == 0 else { return (nil, []) }
        defer { freeifaddrs(first) }
        var mtu: Int?
        var addresses: [String] = []
        for entry in sequence(first: first, next: { $0?.pointee.ifa_next }) {
            guard let entry = entry?.pointee, let address = entry.ifa_addr,
                String(cString: entry.ifa_name) == name
            else { continue }
            switch Int32(address.pointee.sa_family) {
            case AF_LINK:
                mtu = entry.ifa_data.map {
                    Int($0.assumingMemoryBound(to: if_data.self).pointee.ifi_mtu)
                }
            case AF_INET, AF_INET6:
                if let mask = entry.ifa_netmask, let text = numeric(address) {
                    addresses.append("\(text)/\(prefixLength(mask, of: address))")
                }
            default:
                break
            }
        }
        return (mtu, addresses)
    }

    /// The address without the zone of a link-local one, which the library does not read.
    private static func numeric(_ address: UnsafeMutablePointer<sockaddr>) -> String? {
        var text = [CChar](repeating: 0, count: Int(NI_MAXHOST))
        guard
            getnameinfo(
                address, socklen_t(address.pointee.sa_len), &text, socklen_t(text.count), nil, 0,
                NI_NUMERICHOST) == 0
        else { return nil }
        let whole = String(decoding: text.prefix { $0 != 0 }.map(UInt8.init(bitPattern:)), as: UTF8.self)
        return String(whole.prefix { $0 != "%" })
    }

    private static func prefixLength(
        _ mask: UnsafeMutablePointer<sockaddr>, of address: UnsafeMutablePointer<sockaddr>
    ) -> Int {
        let six = Int32(address.pointee.sa_family) == AF_INET6
        let offset = six
            ? MemoryLayout<sockaddr_in6>.offset(of: \.sin6_addr)! : MemoryLayout<sockaddr_in>.offset(of: \.sin_addr)!
        // The system may cut the mask's trailing zeros off; what is not there is zero.
        let length = min(Int(mask.pointee.sa_len), offset + (six ? 16 : 4))
        let bytes = UnsafeRawPointer(mask)
        return (offset..<max(offset, length)).reduce(0) {
            $0 + bytes.load(fromByteOffset: $1, as: UInt8.self).nonzeroBitCount
        }
    }
}
