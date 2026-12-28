import Network
import WebKit

/// Leads the web view through the node's proxy, for the Organization's names and nothing else.
///
/// The password is a part of the setting and WebKit gives it to this proxy alone. Unlike Android,
/// it asks the app for none, so the app has no moment in which it could give it to somebody else:
/// PageView refuses every question for a password.
@MainActor
enum WebProxy {
    static func use(_ proxy: ProxyAccess, for domains: [String], in store: WKWebsiteDataStore) {
        guard let port = NWEndpoint.Port(rawValue: proxy.port) else { return }
        var configuration = ProxyConfiguration(
            httpCONNECTProxy: .hostPort(host: .ipv4(.loopback), port: port))
        configuration.applyCredential(username: proxy.username, password: proxy.password)
        configuration.matchDomains = domains
        // Without the proxy an Environment is out of reach, never asked for on the open internet.
        configuration.allowFailover = false
        store.proxyConfigurations = [configuration]
    }
}
