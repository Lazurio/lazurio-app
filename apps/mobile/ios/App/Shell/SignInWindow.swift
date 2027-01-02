import AuthenticationServices

/// The node's sign-in in the system's own window over the app (RFC 8252). The window belongs to
/// Safari: the app sees neither its pages nor what the person writes there, and a person already
/// signed in in Safari need not do it again.
@MainActor
final class SignInWindow: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?

    func open(_ address: URL) {
        close()
        // The control server ends the sign-in on its own page and calls no app back. The node then
        // says that it runs, and the app closes the window.
        let next = ASWebAuthenticationSession(url: address, callbackURLScheme: "io.lazurio.app.sign-in") { _, _ in }
        next.presentationContextProvider = self
        session = next
        next.start()
    }

    func close() {
        session?.cancel()
        session = nil
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        return scenes.compactMap(\.keyWindow).first ?? scenes.first.map(UIWindow.init(windowScene:)) ?? UIWindow()
    }
}
