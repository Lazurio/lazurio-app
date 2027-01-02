import AuthenticationServices

/// The person's sign-in in the system's own window over the app (RFC 8252). The window belongs to
/// Safari: the app sees neither its pages nor what the person writes there, Google, Apple and passkeys
/// work there, and a person already signed in in Safari need not do it again. That needs Safari's own
/// cookies, so the window is never an ephemeral one.
@MainActor
final class SignInWindow: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?
    /// Which window it is: one that was closed before says nothing about the next.
    private var number = 0

    /// Tells once when the person closes the window, or when it does not open.
    func open(_ address: URL, closed: (@MainActor @Sendable () -> Void)? = nil) {
        close()
        number += 1
        let mine = number
        // The sign-in ends at the library's own address or on a page of the control server, and neither
        // calls the app back. The library says that it is done, and the app closes the window.
        let next = ASWebAuthenticationSession(url: address, callbackURLScheme: "io.lazurio.app.sign-in") {
            @Sendable [weak self] _, _ in
            Task { @MainActor in self?.ended(mine, closed) }
        }
        next.presentationContextProvider = self
        session = next
        if !next.start() { ended(mine, closed) }
    }

    private func ended(_ which: Int, _ closed: (@MainActor @Sendable () -> Void)?) {
        guard which == number, session != nil else { return }
        session = nil
        closed?()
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
