/// A refused load, with what the app may do with the address instead.
struct Refusal: Equatable {
    let address: String
    let signIn: SignInRefusal?
    let toBrowser: Bool
}

/// Applies the rules of Pages/Navigation.swift to what the web view reports. WebKit asks about
/// every load of a page and of its frames before anything is sent, also about a form's POST and
/// about each redirect, so one place decides. It does not say which question is a redirect: that is
/// a question about the main frame between the start of its navigation and its page.
///
/// A page that is still shown can ask for another address in that same moment, and it is then taken
/// for a redirect. All it can gain is GitHub's own sign-in form, and only after it sent the person
/// to Lazurio Auth itself.
struct NavigationGuard {
    private var tracked = Tracked()
    private var begun = false

    var signingIn: Bool { tracked.signingIn }

    /// Whether the next question about the main frame is about a server's redirect.
    var redirects: Bool { begun && tracked.underWay != nil }

    private mutating func take(_ event: NavigationStep) -> StepOutcome {
        let outcome = step(tracked, event)
        tracked = outcome.tracked
        return outcome
    }

    /// The web view asks whether a frame may load the address.
    mutating func asked(_ address: String, _ frame: Frame) -> Refusal? {
        let plain = withoutFragment(address)
        let outcome: StepOutcome
        if frame == .main, redirects {
            outcome = take(.redirect(plain, frame))
        } else {
            _ = take(.start(plain, frame))
            outcome = take(.navigate(plain, frame))
        }
        guard !outcome.allowed else { return nil }
        if frame == .main { begun = false }
        return Refusal(
            address: plain, signIn: outcome.signInRefusal,
            toBrowser: outcome.signInRefusal == nil && destinationOf(plain) == .systemBrowser)
    }

    /// The main frame's navigation started: what is asked next about the main frame is a redirect.
    mutating func started() {
        begun = true
    }

    /// The main frame's navigation ended without a page and without an error: a file or a refusal.
    mutating func stopped() {
        begun = false
        tracked.underWay = nil
    }

    /// What became of a page the main frame shows.
    enum Shown {
        case page
        /// The page of another site that ended a sign-in, so the way back into it is forgotten.
        case pageAfterSignIn
        /// A page that must not be here.
        case foreign
    }

    mutating func shown(_ address: String) -> Shown {
        let plain = withoutFragment(address)
        begun = false
        if plain == "about:blank" { return .page }
        guard tracked.underWay?.address == plain || mayLoad(signingIn: tracked.signingIn, plain, .main)
        else {
            _ = take(.showError(plain))
            return .foreign
        }
        return take(.show(plain)).signInEnded ? .pageAfterSignIn : .page
    }

    /// The main frame could not show the address.
    mutating func failed(_ address: String) {
        begun = false
        _ = take(.showError(withoutFragment(address)))
    }

    /// Whether the main frame's load that is under way is for this address.
    func awaits(_ address: String) -> Bool {
        begun || tracked.underWay?.address == withoutFragment(address)
    }

    func window(_ address: String) -> WindowOpen {
        windowOpenOf(signingIn: signingIn, address)
    }
}
