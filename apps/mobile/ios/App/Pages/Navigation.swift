// Where an address opens: the iPhone's copy of apps/desktop/src/main/Navigation.ts (docs/adr/0002).
// The desktop app and both phone apps run the cases of packages/shared/navigation/cases.json, so
// none of them changes alone.

enum Destination: String {
    /// A page of the web Lazurio, which the app shows.
    case lazurio = "Lazurio"
    /// Anything else on the web, which the system's browser opens.
    case systemBrowser = "SystemBrowser"
    /// An address the app opens nowhere: credentials, other schemes, anything unreadable.
    case blocked = "Blocked"
}

enum Frame: String {
    case main
    case sub
}

/// What a page may open in a window of its own. The phone has one window, so a tab is that one.
enum WindowOpen: String {
    case tab = "Tab"
    case systemBrowser = "SystemBrowser"
    case signInProvider = "SignInProvider"
    case refused = "Refused"
}

/// Why the page was refused while leaving a sign-in.
enum SignInRefusal: String {
    /// To Google or Apple, which do not sign a person in inside another app.
    case provider
    /// GitHub sent the sign-in to another host, such as an Organization's own provider.
    case external
}

private let lazurioDomain = "lazurio.io"
private let lazurioAppsDomain = "lazurio.app"
let lazurioAuthHost = "auth.lazurio.ai"
let overviewHost = "dashboard.lazurio.ai"
let overviewAddress = "https://\(overviewHost)/"
let gitHubHost = "github.com"
private let googleSignInHost = "accounts.google.com"
private let appleSignInHost = "appleid.apple.com"

private func isLazurioHost(_ name: String) -> Bool {
    isUnder(name, lazurioDomain) || isUnder(name, lazurioAppsDomain) || name == lazurioAuthHost
        || name == overviewHost
}

func destinationOf(_ address: String) -> Destination {
    guard let parsed = WebAddress(address), !parsed.hasCredentials else { return .blocked }
    return parsed.https && isLazurioHost(parsed.host) ? .lazurio : .systemBrowser
}

private func isLazurioAuth(_ address: String) -> Bool {
    WebAddress.plainHttps(address)?.host == lazurioAuthHost
}

/// GitHub's sign-in form, its POST, two-factor, passkeys, device checks and the authorization.
func isGitHubSignIn(_ address: String) -> Bool {
    guard let parsed = WebAddress.plainHttps(address), parsed.host == gitHubHost else { return false }
    let path = parsed.path
    return path == "/login" || path.hasPrefix("/login/") || path == "/session"
        || path.hasPrefix("/sessions/")
}

/// Google's or Apple's hand-over of a sign-in; their other pages are ordinary foreign pages.
func isExternalSignInProvider(_ address: String) -> Bool {
    guard let parsed = WebAddress.plainHttps(address) else { return false }
    let path = parsed.path.lowercased()
    switch parsed.host {
    case googleSignInHost:
        return path.hasPrefix("/o/oauth2/") || path == "/signin" || path.hasPrefix("/signin/")
            || path == "/v3/signin" || path.hasPrefix("/v3/signin/") || path == "/servicelogin"
            || path == "/accountchooser"
    case appleSignInHost:
        return path == "/auth" || path.hasPrefix("/auth/")
    default:
        return false
    }
}

private func isExternalSignInRedirect(from: String, to target: String) -> Bool {
    guard isGitHubSignIn(from), !isExternalSignInProvider(target),
        destinationOf(target) == .systemBrowser, let host = WebAddress(target)?.host
    else { return false }
    return !isUnder(host, gitHubHost)
}

/// Whether a frame may load the address, in or outside a sign-in that Lazurio Auth started.
func mayLoad(signingIn: Bool, _ address: String, _ frame: Frame) -> Bool {
    // An empty frame a page makes for itself loads nothing.
    if frame == .sub, address == "about:blank" || address == "about:srcdoc" { return true }
    if destinationOf(address) == .lazurio { return true }
    return frame == .main && signingIn && isGitHubSignIn(address)
}

func windowOpenOf(signingIn: Bool, _ address: String) -> WindowOpen {
    if signingIn, isExternalSignInProvider(address) { return .signInProvider }
    let destination = destinationOf(address)
    if destination == .systemBrowser { return .systemBrowser }
    if signingIn { return .refused }
    return destination == .lazurio || address == "about:blank" ? .tab : .refused
}

private func afterNavigation(_ signingIn: Bool, _ address: String) -> Bool {
    isLazurioAuth(address) || (signingIn && isGitHubSignIn(address))
}

/// A navigation of the main frame between its start and its page.
struct UnderWay: Equatable {
    var address: String
    var signingIn: Bool
}

/// The page the main frame shows, and the navigation that may replace it.
struct Tracked: Equatable {
    var signingIn = false
    var underWay: UnderWay?
}

enum NavigationStep {
    /// A frame's navigation starts, whoever started it.
    case start(String, Frame)
    /// A page asks to navigate a frame.
    case navigate(String, Frame)
    /// A server redirects a frame's navigation.
    case redirect(String, Frame)
    /// The main frame shows the page at the address.
    case show(String)
    /// The main frame could not show the page at the address.
    case showError(String)
}

struct StepOutcome {
    var allowed: Bool
    var tracked: Tracked
    /// The main frame left a sign-in for another page; the app forgets the way back into it.
    var signInEnded = false
    var signInRefusal: SignInRefusal?
}

func step(_ tracked: Tracked, _ event: NavigationStep) -> StepOutcome {
    switch event {
    case .start(let address, let frame):
        guard frame == .main else { return StepOutcome(allowed: true, tracked: tracked) }
        var next = tracked
        next.underWay = UnderWay(
            address: address, signingIn: afterNavigation(tracked.signingIn, address))
        return StepOutcome(allowed: true, tracked: next)
    case .navigate(let address, let frame):
        return navigate(tracked, address, frame)
    case .redirect(let address, let frame):
        return redirect(tracked, address, frame)
    case .show(let address):
        // The page is the navigation's only if the navigation under way ended at its address.
        let underWay = tracked.underWay.flatMap { $0.address == address ? $0 : nil }
        let signingIn = underWay?.signingIn ?? afterNavigation(false, address)
        return StepOutcome(
            allowed: true, tracked: Tracked(signingIn: signingIn),
            signInEnded: tracked.signingIn && !signingIn)
    case .showError(let address):
        let underWay = tracked.underWay.flatMap { $0.address == address ? nil : $0 }
        return StepOutcome(
            allowed: true, tracked: Tracked(signingIn: false, underWay: underWay),
            signInEnded: tracked.signingIn)
    }
}

private func navigate(_ tracked: Tracked, _ address: String, _ frame: Frame) -> StepOutcome {
    // A page navigates from the page that is shown, never from a navigation under way.
    if mayLoad(signingIn: tracked.signingIn, address, frame) {
        return StepOutcome(allowed: true, tracked: tracked)
    }
    let main = frame == .main
    var next = tracked
    // Its start came just before; a refused navigation never runs.
    if main, tracked.underWay?.address == address { next.underWay = nil }
    return StepOutcome(
        allowed: false, tracked: next,
        signInRefusal: main && tracked.signingIn && isExternalSignInProvider(address)
            ? .provider : nil)
}

private func redirect(_ tracked: Tracked, _ address: String, _ frame: Frame) -> StepOutcome {
    if frame == .sub {
        return StepOutcome(
            allowed: mayLoad(signingIn: tracked.signingIn, address, .sub), tracked: tracked)
    }
    // A redirect continues the navigation under way. Without one, no sign-in carries over.
    let signingIn = tracked.underWay?.signingIn ?? false
    var next = tracked
    if mayLoad(signingIn: signingIn, address, .main) {
        next.underWay = UnderWay(address: address, signingIn: afterNavigation(signingIn, address))
        return StepOutcome(allowed: true, tracked: next)
    }
    var refusal: SignInRefusal?
    if signingIn, let from = tracked.underWay?.address {
        if isExternalSignInProvider(address) {
            refusal = .provider
        } else if isExternalSignInRedirect(from: from, to: address) {
            refusal = .external
        }
    }
    next.underWay = nil
    return StepOutcome(allowed: false, tracked: next, signInRefusal: refusal)
}
