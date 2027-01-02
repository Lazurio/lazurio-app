import Foundation

/// An http or https address in the form the web view reports it. The web view gives every address
/// already in one canonical form, so whatever is not in that form did not come from a page's load,
/// and nothing here guesses what it could mean: the initializer gives nil and the address opens
/// nowhere.
struct WebAddress: Equatable {
    let https: Bool
    /// In lower case, without the root's dot.
    let host: String
    /// Nil for the scheme's own port.
    let port: Int?
    let path: String
    let hasCredentials: Bool

    /// The address's host as people read it, with the port when it is not the usual one.
    var shownHost: String { port.map { "\(host):\($0)" } ?? host }

    init?(_ address: String) {
        guard address.unicodeScalars.allSatisfy({ $0.value > 0x20 && $0.value < 0x7f && $0 != "\\" }),
            let whole = address.wholeMatch(
                of: /(?i)(https?):\/\/([^\/?#]+)(\/[^?#]*)?(\?[^#]*)?(#.*)?/)
        else { return nil }
        let https = whole.1.lowercased() == "https"
        let authority = whole.2
        let at = authority.lastIndex(of: "@")
        let place = authority[(at.map(authority.index(after:)) ?? authority.startIndex)...].lowercased()
        let colon = place.hasSuffix("]") ? nil : place.lastIndex(of: ":")
        let host = String(place[..<(colon ?? place.endIndex)])
        guard host.wholeMatch(of: /[a-z0-9_\-]+(\.[a-z0-9_\-]+)*\.?/) != nil
            || host.wholeMatch(of: /\[[0-9a-f:.]+\]/) != nil
        else { return nil }
        var port: Int?
        if let colon {
            let digits = place[place.index(after: colon)...]
            guard !digits.isEmpty, digits.allSatisfy({ ("0"..."9").contains($0) }),
                let number = Int(digits), (1...65535).contains(number)
            else { return nil }
            port = number
        }
        let path = whole.3.map(String.init) ?? "/"
        guard !path.split(separator: "/", omittingEmptySubsequences: false)
            .contains(where: { $0.wholeMatch(of: /(?i)(\.|%2e){1,2}/) != nil })
        else { return nil }
        self.https = https
        self.host = host.hasSuffix(".") ? String(host.dropLast()) : host
        self.port = port == (https ? 443 : 80) ? nil : port
        self.path = path
        hasCredentials = at != nil
    }

    /// An https address on the scheme's port and without credentials, or nil.
    static func plainHttps(_ address: String) -> WebAddress? {
        guard let parsed = WebAddress(address), parsed.https, parsed.port == nil, !parsed.hasCredentials
        else { return nil }
        return parsed
    }
}

/// The domain itself or a name below it, never a look-alike such as `evil-lazurio.io`.
func isUnder(_ name: String, _ domain: String) -> Bool {
    name == domain || name.hasSuffix("." + domain)
}

func withoutFragment(_ address: String) -> String {
    String(address.prefix { $0 != "#" })
}
