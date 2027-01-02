import Foundation

/// One network of the person's account, as the library says it (helpers/tailnet/mobile_networks.go,
/// networkEvent).
struct Tailnet: Decodable, Equatable {
    let name: String
    let domains: [String]
    let node: NodeStatus
    let device: Device

    private enum CodingKeys: String, CodingKey {
        case name, domains, node, failure, device
    }

    init(name: String, domains: [String], node: NodeStatus, device: Device = Device()) {
        (self.name, self.domains, self.node, self.device) = (name, domains, node, device)
    }

    init(from decoder: any Decoder) throws {
        let entry = try decoder.container(keyedBy: CodingKeys.self)
        name = try entry.decode(String.self, forKey: .name)
        domains = try entry.decode([String].self, forKey: .domains)
        device = try entry.decodeIfPresent(Device.self, forKey: .device) ?? Device()
        node =
            switch try entry.decode(String.self, forKey: .node) {
            case "running": .running
            case "waits": .needsSignIn
            case "failed":
                .failed(try entry.decodeIfPresent(String.self, forKey: .failure) == "key" ? .key : .stopped)
            default: .starting
            }
    }

    /// Whether only this network reaches the address.
    func serves(_ address: String) -> Bool {
        guard let host = WebAddress(address)?.host else { return false }
        return domains.contains { isUnder(host, $0) }
    }
}

/// The networks of the person's account (networksEvent there).
struct Tailnets: Decodable, Equatable {
    /// Nobody is signed in, so no network runs.
    var signedOut = false
    /// Lazurio Auth gave a complete list, now or earlier.
    var listed = true
    /// Without a list: why, or nil while it is being read.
    var problem: Device.Problem?
    var networks: [Tailnet] = []

    /// The network that alone reaches the address, if any.
    func of(_ address: String) -> Tailnet? { networks.first { $0.serves(address) } }

    var domains: [String] { networks.flatMap(\.domains).sorted() }
}

/// The sign-in's window opens only at Lazurio Auth or at a control server of Lazurio.
func mayOpenSignIn(_ address: String) -> Bool {
    guard let host = WebAddress.plainHttps(address)?.host else { return false }
    return host == lazurioAuthHost
        || (host.hasPrefix("headscale.") && (isUnder(host, "lazurio.io") || isUnder(host, "lazurio.ai")))
}

/// The way through the node for the web view: a proxy on this phone, with a password.
struct ProxyAccess: Equatable {
    let port: UInt16
    let username: String
    let password: String
}

/// The name the Organization's Admin sees among the devices: the app and the kind of the device.
/// iOS keeps the name a person gave the phone from apps, and the model is the more useful one.
func nodeName(model: String) -> String {
    let plain = model.lowercased().split { !($0.isASCII && ($0.isLetter || $0.isNumber)) }
        .joined(separator: "-").prefix(40)
    return plain.isEmpty ? "lazurio-app-ios" : "lazurio-app-\(plain)"
}
