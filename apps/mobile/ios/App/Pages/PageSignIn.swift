/// How a page signs in (docs/adr/0010, point 5). The app answers Lazurio Auth's question with the
/// session of its own sign-in, and a form, whoever's it is, belongs into the system's window: Google,
/// Apple and passkeys do not work in the web view. Only when Lazurio Auth offers no hand-over do the
/// pages show their own forms.
struct PageSignIn {
    enum Step {
        case load
        /// The library is to say how the page goes on.
        case ask
        /// The person signs in, in the system's window.
        case signIn
    }

    /// Where the way to the sign-in began. After the person signed in, it starts there again.
    private(set) var began: String
    /// For this one sign-in: the next page of Lazurio asks again.
    private var usesForms = false
    /// Lazurio Auth's address that waits for the library's answer.
    private var pending: String?
    /// The session is handed over and no page came yet. Whoever else asks on the way has it, too, and
    /// one that asks without end stays one chain of redirects, which the web view ends.
    private var handedOver = false

    init(began: String) {
        self.began = began
    }

    /// The main frame is about to load the address.
    mutating func asked(_ address: String, byGet: Bool) -> Step {
        pending = nil
        guard let page = authPageOf(address) else {
            // Never one of Lazurio Auth: its sign-out would end the next session as well.
            if byGet, destinationOf(address) == .lazurio, WebAddress(address)?.host != lazurioAuthHost {
                (began, usesForms) = (address, false)
            }
            return .load
        }
        if usesForms { return .load }
        guard page == .authorization else { return .signIn }
        if handedOver || !byGet { return .load }
        pending = address
        return .ask
    }

    /// Whether the page the main frame got is a form that belongs into the system's window. Lazurio
    /// Auth shows its first form at the very address it was asked at.
    func isForm(_ address: String) -> Bool { !usesForms && authPageOf(address) != nil }

    /// The session is in the web view, or the pages use their own forms. Gives the address that waited.
    mutating func goesOn(withForms: Bool) -> String? {
        (usesForms, handedOver) = (withForms, !withForms)
        defer { pending = nil }
        return pending
    }

    /// Nobody waits for the library's answer any more. Tells whether anybody did.
    mutating func stopped() -> Bool {
        defer { pending = nil }
        return pending != nil
    }

    /// The main frame shows a page, or failed to.
    mutating func ended() { handedOver = false }
}

private enum AuthPage {
    /// Where a site asks Lazurio Auth who the person is.
    case authorization
    /// A form of the sign-in, or the way to GitHub and other providers.
    case form
}

private func authPageOf(_ address: String) -> AuthPage? {
    guard let parsed = WebAddress.plainHttps(address), parsed.host == lazurioAuthHost else { return nil }
    let realm = "/realms/workspace/"
    if parsed.path == realm + "protocol/openid-connect/auth" { return .authorization }
    return parsed.path.hasPrefix(realm + "login-actions/") || parsed.path.hasPrefix(realm + "broker/")
        ? .form : nil
}
