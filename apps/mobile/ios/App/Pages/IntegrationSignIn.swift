import Foundation

/// What the app sees of a page that hands a sign-in to an Integration over. Whether the app takes it is
/// the library's decision, one for both phones (helpers/tailnet/mobile_integration.go); this only tells
/// it what it cannot see: the page, the person's touch, and when the page is gone.
struct IntegrationSignIn {
    /// The navigation the library decides about.
    struct Asked: Equatable {
        let address: String
        let page: String
        /// The page's own main frame asks, not a frame inside it.
        let top: Bool
        /// How long ago the person last touched the page or pressed a key in it.
        let inputMillis: Int64?
        let signingIn: Bool
    }

    private var touchedAt: ContinuousClock.Instant?
    /// The address that waits for the library's answer.
    private(set) var waiting: String?
    /// The address the app does not take and now loads itself.
    private var passes: String?
    /// The page whose sign-in the library may carry.
    private var page: String?

    /// The person touched the page or pressed a key in it, by a clock that also runs in a sleep.
    mutating func touched(_ now: ContinuousClock.Instant = .now) { touchedAt = now }

    /// A page navigates its window to the address. Nil when that is no matter of the library.
    mutating func asked(
        _ address: String, page: String, top: Bool, signingIn: Bool, now: ContinuousClock.Instant = .now
    ) -> Asked? {
        guard asksApp(address) else { return nil }
        if address == passes {
            passes = nil
            return nil
        }
        waiting = address
        self.page = page
        let since = touchedAt.map { (now - $0).components }
        return Asked(
            address: address, page: page, top: top,
            inputMillis: since.map { $0.seconds * 1000 + $0.attoseconds / 1_000_000_000_000_000 },
            signingIn: signingIn)
    }

    /// The app does not take the sign-in. Gives the address that waited, unless its page is gone.
    mutating func goesOn() -> String? {
        passes = waiting
        waiting = nil
        page = nil
        return passes
    }

    /// The window shows a page that was loaded anew, or the same page under this address. Tells whether
    /// the page that handed a sign-in over is gone with it.
    mutating func shows(_ address: String, loaded: Bool) -> Bool {
        // A new page starts without the last page's touch.
        if loaded {
            touchedAt = nil
            passes = nil
        }
        guard let page, loaded || address != page else { return false }
        waiting = nil
        self.page = nil
        return true
    }
}

/// Whether the library is to decide about the address. It looks at it more closely.
func asksApp(_ address: String) -> Bool {
    destinationOf(address) == .lazurio && WebAddress(address)?.path == "/api/integrations/app-return"
}

/// The header with which a browser sends these cookies to the address, as RFC 6265, 5.4, says.
func cookieHeader(_ cookies: [HTTPCookie], for address: URL, now: Date = .now) -> String {
    let (host, path) = (address.host()?.lowercased() ?? "", address.path().isEmpty ? "/" : address.path())
    let sent = cookies.filter { cookie in
        let domain = cookie.domain.lowercased()
        let here = domain.hasPrefix(".") ? isUnder(host, String(domain.dropFirst())) : host == domain
        let below = path == cookie.path || path.hasPrefix(cookie.path.hasSuffix("/") ? cookie.path : cookie.path + "/")
        let alive = cookie.expiresDate.map { $0 > now } ?? true
        return here && below && alive && (!cookie.isSecure || address.scheme == "https")
    }
    return sent.sorted { $0.path.count > $1.path.count }.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
}
