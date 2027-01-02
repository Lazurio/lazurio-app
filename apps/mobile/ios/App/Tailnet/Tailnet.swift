import Foundation

/// An Organization's network, as apps/desktop/tailnets/directory.json lists it.
struct Tailnet: Decodable, Equatable {
    let name: String
    let controlUrl: String
    let domains: [String]

    private enum CodingKeys: String, CodingKey {
        case name = "tailnet"
        case controlUrl, domains
    }

    /// Whether only this network reaches the address.
    func serves(_ address: String) -> Bool {
        guard let host = WebAddress(address)?.host else { return false }
        return domains.contains { isUnder(host, $0) }
    }

    /// The sign-in's window opens only at Lazurio Auth or at the network's own control server.
    func mayOpenSignIn(_ address: String) -> Bool {
        guard let signIn = WebAddress(address), let control = WebAddress(controlUrl) else {
            return false
        }
        if WebAddress.plainHttps(address)?.host == lazurioAuthHost { return true }
        return signIn.https && !signIn.hasCredentials && signIn.host == control.host
            && signIn.port == control.port
    }

    /// The trial knows one network, the first of the directory the app was built with.
    static func ofApp() -> Tailnet {
        guard let file = Bundle.main.url(forResource: "directory", withExtension: "json"),
            let data = try? Data(contentsOf: file), let first = parse(data)
        else { fatalError("the app was built without directory.json") }
        return first
    }

    static func parse(_ directory: Data) -> Tailnet? {
        (try? JSONDecoder().decode([Tailnet].self, from: directory))?.first
    }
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
