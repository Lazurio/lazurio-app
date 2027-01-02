import SwiftUI
import WebKit

/// The one web view of the app, with the rules of what it may show. Pages get no way to the app.
@MainActor
@Observable
final class PageView: NSObject {
    @MainActor
    protocol Shell: AnyObject {
        func openInBrowser(_ address: String)
        func pageFailed(_ code: Int)
        func pageProcessGone()
        /// Since when the node carries connections, or nil while it does not.
        var nodeRunsSince: ContinuousClock.Instant? { get }
        /// Asks for the person's session at Lazurio Auth, which comes as `handedOver`.
        func handOver()
        /// The person is on another page of Lazurio, where the app comes back to.
        func placeChanged(_ address: String)
        /// A page hands a sign-in to an Integration over, with its own session.
        func signInHandedOver(_ asked: IntegrationSignIn.Asked, cookies: String)
        /// That page is gone. By the system: nobody left it, so the person has to hear of it.
        func signInsPageLeft(bySystem: Bool)
        /// Whether only the Organization's network reaches the address.
        func inNetwork(_ address: String) -> Bool
        func say(_ notice: Notice)
        /// A whole file waits for the person to choose its place.
        func offer(_ file: URL)
    }

    @ObservationIgnored let web: WKWebView
    @ObservationIgnored private weak var shell: Shell?
    @ObservationIgnored private var navigation = NavigationGuard()
    @ObservationIgnored private var signIn: PageSignIn
    @ObservationIgnored private var integration = IntegrationSignIn()
    @ObservationIgnored private var addressFollower: NSKeyValueObservation?
    /// The window a page asked for, until its first address is known.
    @ObservationIgnored private var asked: AskedWindow?
    /// The first page after the last sign-in. The way back never leads before it.
    @ObservationIgnored private var historyStart: WKBackForwardListItem?
    @ObservationIgnored private let downloads: Downloads
    /// The main frame's load that has no answer yet, and when it began.
    @ObservationIgnored private var underWay: (load: WKNavigation?, began: ContinuousClock.Instant)?
    @ObservationIgnored private var limit: Task<Void, Never>?
    @ObservationIgnored private var textScale = 1.0

    /// The proxy gives an Environment 15 s. WebKit then asks it three more times before it says a
    /// word, and a person would look at nothing for a minute.
    private static let longEnough = Duration.seconds(20)

    /// The address in the main frame, for its name; the page's own title is never used.
    private(set) var address: String
    /// The last page of Lazurio outside a sign-in, where the app comes back to.
    private(set) var place: String
    private(set) var state = PageState.loading
    /// Whether the way back leads to a page or to the Overview.
    private(set) var canGoBack = false

    /// The store has its proxy already: a web view made before it could load without it.
    init(store: WKWebsiteDataStore, version: String, start: String, shell: Shell) {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = store
        // Pages tell the app from a browser by its name, for example the Overview, which then leaves out
        // its advice about Tailscale (apps/desktop/src/main/UserAgent.ts). The last word says that the
        // app carries a sign-in to an Integration to the system's window and back.
        configuration.applicationNameForUserAgent =
            "Mobile/15E148 LazurioApp/\(version) LazurioIntegrationReturn/1"
        configuration.allowsInlineMediaPlayback = true
        // Two fingers enlarge every page, also one that forbids it.
        configuration.ignoresViewportScaleLimits = true
        let web = TouchedWebView(frame: .zero, configuration: configuration)
        self.web = web
        self.shell = shell
        downloads = Downloads(shell: shell)
        address = start
        place = start
        signIn = PageSignIn(began: start)
        super.init()
        #if DEBUG
            web.isInspectable = true
        #endif
        web.isOpaque = false
        web.backgroundColor = UIColor(resource: .surface)
        web.underPageBackgroundColor = UIColor(resource: .surface)
        web.navigationDelegate = self
        web.uiDelegate = self
        followTheLeftEdge()
        web.touched = { [weak self] in self?.integration.touched() }
        // Also a page that changes its address by itself, without a load.
        addressFollower = web.observe(\.url) { [weak self] _, _ in
            MainActor.assumeIsolated { self?.addressChanged() }
        }
    }

    /// Opens a page of Lazurio. Anything else does not come from here, so it opens the Overview.
    func open(_ address: String) {
        let target = destinationOf(address) == .lazurio ? address : overviewAddress
        if state != .shown { self.address = target }
        guard let url = URL(string: target) else { return }
        web.load(URLRequest(url: url))
    }

    func openPlace() { open(place) }

    /// Loads the failed page again. Its screen stays on until the page is there, unless what it says
    /// is over.
    func retryFailed(afresh: Bool = false) {
        if case .failed = state {
            if afresh { become(.loading) }
        } else if state != .signIn {
            return
        }
        open(address)
    }

    /// The person signed in, so the page that waited for it sets out again.
    func signedIn() {
        if state == .signIn { become(.loading) } else if case .failed = state {} else { return }
        open(address)
    }

    /// The library's answer to a page that asked for the session.
    func handedOver(_ answer: HandOver) {
        switch answer {
        case .cookies(let lines):
            Task { [weak self] in
                await self?.keep(lines)
                self?.goOn(withForms: false)
            }
        case .forms: goOn(withForms: true)
        case .signIn: if signIn.stopped() { waitForSignIn() }
        }
    }

    private func keep(_ lines: [String]) async {
        guard let auth = URL(string: "https://\(lazurioAuthHost)/") else { return }
        await web.configuration.websiteDataStore.keep(lines, from: auth)
    }

    /// Whether the library decides about the main frame's next address (Pages/IntegrationSignIn.swift).
    private func signInHandedOver(_ action: WKNavigationAction, _ address: String) -> Bool {
        guard action.request.httpMethod == "GET", !navigation.redirects, let url = URL(string: address),
            let asked = integration.asked(
                address, page: state == .shown ? self.address : "",
                top: action.sourceFrame.isMainFrame && action.sourceFrame.webView === web,
                signingIn: navigation.signingIn)
        else { return false }
        let store = web.configuration.websiteDataStore.httpCookieStore
        Task { [weak self] in
            let cookies = cookieHeader(await store.allCookies(), for: url)
            // The page may be gone by now, and nothing would end its sign-in any more.
            guard let self, integration.waiting == address else { return }
            shell?.signInHandedOver(asked, cookies: cookies)
        }
        return true
    }

    /// The app does not take the sign-in over: the address loads as in any browser.
    func signInGoesOn() {
        if let address = integration.goesOn(), let url = URL(string: address) { web.load(URLRequest(url: url)) }
    }

    private func signInsPage(shows address: String, loaded: Bool, bySystem: Bool = false) {
        if integration.shows(address, loaded: loaded) { shell?.signInsPageLeft(bySystem: bySystem) }
    }

    private func goOn(withForms: Bool) {
        if let waited = signIn.goesOn(withForms: withForms), let url = URL(string: waited) {
            web.load(URLRequest(url: url))
        } else {
            retryFailed()
        }
    }

    private func waitForSignIn() {
        address = signIn.began
        become(.signIn)
    }

    /// Nothing of this page goes on: the web view is about to be emptied.
    func close() {
        signInsPage(shows: "", loaded: true)
        limit?.cancel()
        addressFollower = nil
        shell = nil
        web.navigationDelegate = nil
        web.uiDelegate = nil
        web.stopLoading()
    }

    /// Loads the failed page again, unless its answer is still on the way: a page that needs longer
    /// than the time between two attempts would never open.
    func askAgain() {
        if underWay == nil { retryFailed() }
    }

    /// The app leaves the front, where the time that passes is not the Environment's.
    func left() { limit?.cancel() }

    func returned() {
        if underWay != nil { expectAnswer() }
        retryFailed()
    }

    private func expectAnswer() {
        limit?.cancel()
        guard shell?.inNetwork(web.url?.absoluteString ?? "") == true else { return }
        limit = Task { [weak self] in
            try? await Task.sleep(for: Self.longEnough)
            guard let self, !Task.isCancelled, let url = web.url else { return }
            web.stopLoading()
            failed(
                NSError(
                    domain: NSURLErrorDomain, code: NSURLErrorTimedOut,
                    userInfo: [NSURLErrorFailingURLErrorKey: url]))
        }
    }

    private func answered(_ load: WKNavigation?) {
        guard let underWay, underWay.load === load else { return }
        limit?.cancel()
        self.underWay = nil
    }

    /// Only where a page shows its own form. Leaves the screen of a refused sign-in for GitHub's page,
    /// which is still there.
    func backToSignIn() { become(.shown) }

    func goBack() {
        if let item = wayBack {
            web.go(to: item)
        } else {
            open(overviewAddress)
        }
    }

    /// The last page before this one that is no part of a sign-in.
    private var wayBack: WKBackForwardListItem? {
        let list = web.backForwardList
        if list.currentItem === historyStart { return nil }
        for item in list.backList.reversed() {
            let address = item.url.absoluteString
            let isSignIn = if case .signIn = pageNameOf(address) { true } else { false }
            if destinationOf(address) == .lazurio, !isSignIn { return item }
            if item === historyStart { return nil }
        }
        return nil
    }

    /// Tells the page that its connection is worth another try now, by the events a browser itself
    /// raises: the Chat then does not wait for its next attempt.
    func wake() {
        guard state == .shown, destinationOf(address) == .lazurio else { return }
        web.evaluateJavaScript(
            "window.dispatchEvent(new Event('online'));document.dispatchEvent(new Event('visibilitychange'));0")
    }

    /// Makes the text of pages larger and nothing else, as Android's web view does: a zoom of the whole
    /// page would make it wider than the screen. A web view does not follow the system's text by itself,
    /// and on an iPad it has no such size at all: two fingers remain.
    func enlargeText(_ scale: Double) {
        guard scale != textScale else { return }
        textScale = scale
        let text =
            "document.documentElement.style.setProperty('-webkit-text-size-adjust', '\(Int(scale * 100))%', 'important');0"
        let scripts = web.configuration.userContentController
        scripts.removeAllUserScripts()
        if scale > 1 {
            // In a world of its own: a page sees neither the script nor any way to the app.
            scripts.addUserScript(
                WKUserScript(source: text, injectionTime: .atDocumentStart, forMainFrameOnly: false, in: .defaultClient))
        }
        web.evaluateJavaScript(text, in: nil, in: .defaultClient)
    }

    private func become(_ next: PageState) {
        state = next
        canGoBack = next == .shown && (wayBack != nil || pageNameOf(address) != .overview)
    }

    private func addressChanged() {
        // A load's own address counts once its page is there.
        guard state == .shown, let address = web.url?.absoluteString,
            destinationOf(address) == .lazurio, !navigation.awaits(address)
        else { return }
        signInsPage(shows: address, loaded: false)
        at(address)
        become(.shown)
    }

    private func at(_ address: String) {
        self.address = address
        if case .signIn = pageNameOf(address) { return }
        guard !navigation.signingIn, place != address else { return }
        place = address
        shell?.placeChanged(address)
    }

    private func refused(_ refusal: Refusal) {
        let host = WebAddress(refusal.address)?.shownHost ?? ""
        switch refusal.signIn {
        case .provider: become(.signInAtProvider(host: host))
        case .external: become(.signInElsewhere(host: host))
        case nil:
            if refusal.toBrowser {
                shell?.openInBrowser(refusal.address)
                if state != .shown { become(.inBrowser(host: host)) }
            } else if state != .shown {
                become(.failed(host: host, .other, inNetwork: false))
            }
        }
    }

    fileprivate func windowAsked(_ address: String) {
        asked = nil
        switch navigation.window(address) {
        case .tab: open(address)
        case .systemBrowser: shell?.openInBrowser(address)
        case .signInProvider:
            become(.signInAtProvider(host: WebAddress(address)?.shownHost ?? ""))
        case .refused: break
        }
    }

    /// The part of the address after `#`, on the page that is shown already.
    private func staysOnPage(_ action: WKNavigationAction, _ address: String) -> Bool {
        action.navigationType == .linkActivated && state == .shown && address.contains("#")
            && withoutFragment(address) == withoutFragment(self.address)
    }
}

extension PageView: WKNavigationDelegate {
    func webView(
        _ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
        decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
    ) {
        let address = action.request.url?.absoluteString ?? ""
        if action.shouldPerformDownload {
            let page = action.sourceFrame.request.url?.absoluteString ?? ""
            return decisionHandler(Downloads.may(address, askedBy: page) ? .download : .cancel)
        }
        // A window of its own: createWebViewWith gets the same question.
        guard let frame = action.targetFrame else { return decisionHandler(.allow) }
        if frame.isMainFrame, staysOnPage(action, address) { return decisionHandler(.allow) }
        if frame.isMainFrame, signInHandedOver(action, address) {
            decisionHandler(.cancel)
            return navigation.stopped()
        }
        if frame.isMainFrame {
            let step = signIn.asked(address, byGet: action.request.httpMethod == "GET")
            if step != .load {
                decisionHandler(.cancel)
                navigation.stopped()
                return step == .ask ? shell?.handOver() ?? () : waitForSignIn()
            }
        }
        guard let refusal = navigation.asked(address, frame.isMainFrame ? .main : .sub) else {
            return decisionHandler(.allow)
        }
        decisionHandler(.cancel)
        if frame.isMainFrame { refused(refusal) }
    }

    func webView(
        _ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
        decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void
    ) {
        let status = (response.response as? HTTPURLResponse)?.statusCode
        if response.isForMainFrame, status == 200, signIn.isForm(response.response.url?.absoluteString ?? "") {
            decisionHandler(.cancel)
            navigation.stopped()
            return waitForSignIn()
        }
        let disposition = (response.response as? HTTPURLResponse)?
            .value(forHTTPHeaderField: "Content-Disposition")?.lowercased() ?? ""
        guard disposition.hasPrefix("attachment") || !response.canShowMIMEType else {
            return decisionHandler(.allow)
        }
        decisionHandler(.download)
        guard response.isForMainFrame else { return }
        navigation.stopped()
        // An address that turned out to be a file leaves no page to wait for.
        if state == .loading { openPlace() }
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation?) {
        self.navigation.started()
        underWay = (navigation, .now)
        expectAnswer()
    }

    func webView(
        _ webView: WKWebView, didReceiveServerRedirectForProvisionalNavigation navigation: WKNavigation?
    ) {
        expectAnswer()
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation?) {
        answered(navigation)
        signIn.ended()
        let address = webView.url?.absoluteString ?? ""
        signInsPage(shows: address, loaded: true)
        switch self.navigation.shown(address) {
        case .foreign:
            webView.stopLoading()
            webView.load(URLRequest(url: URL(string: "about:blank")!))
            become(.failed(host: WebAddress(address)?.shownHost ?? "", .other, inNetwork: false))
            return
        case .pageAfterSignIn:
            historyStart = webView.backForwardList.currentItem
        case .page:
            if address == "about:blank" { return }
        }
        at(address)
        become(.shown)
    }

    func webView(
        _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation?,
        withError error: any Error
    ) {
        let began = underWay?.began
        answered(navigation)
        failed(error as NSError, began: began)
    }

    private func failed(_ error: NSError, began: ContinuousClock.Instant? = nil) {
        // A load that another one replaced, and one this app refused or took as a file.
        if error.domain == NSURLErrorDomain, error.code == NSURLErrorCancelled { return }
        if error.domain == "WebKitErrorDomain", error.code == 102 { return navigation.stopped() }
        let address = (error.userInfo[NSURLErrorFailingURLErrorKey] as? URL)?.absoluteString ?? self.address
        navigation.failed(address)
        signIn.ended()
        // The way back into a sign-in leads through its start: GitHub's page alone starts none.
        self.address = destinationOf(address) == .lazurio ? address : place
        shell?.pageFailed(error.code)
        let inNetwork = shell?.inNetwork(address) ?? false
        become(
            .failed(host: WebAddress(address)?.shownHost ?? "", pageFailureOf(error), inNetwork: inNetwork))
        // It set out before the node could carry it, so it says nothing about the Environment.
        if inNetwork, let began, let since = shell?.nodeRunsSince, began < since { retryFailed(afresh: true) }
    }

    // The system takes the page's process away from an app that waits in the background.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        shell?.pageProcessGone()
        signInsPage(shows: "", loaded: true, bySystem: true)
        asked = nil
        underWay = nil
        limit?.cancel()
        navigation = NavigationGuard()
        _ = signIn.stopped()
        state = .loading
        openPlace()
    }

    func webView(
        _ webView: WKWebView, respondTo challenge: URLAuthenticationChallenge
    ) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        // A server's certificate is the system's matter, and a bad one is never accepted by hand.
        if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust {
            return (.performDefaultHandling, nil)
        }
        // No page gets a password from the app, whoever asks and under whatever name.
        return (.rejectProtectionSpace, nil)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        downloads.follow(download)
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        downloads.follow(download)
    }
}

/// CFNetwork's numbers for a proxy that did not open the tunnel (CFNetworkErrors.h).
private let proxyFailures = 306...311

func pageFailureOf(_ error: NSError) -> PageFailure {
    if error.domain == kCFErrorDomainCFNetwork as String, proxyFailures.contains(error.code) {
        return .unreachable
    }
    switch error.code {
    case NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed: return .notFound
    case NSURLErrorTimedOut: return .timeout
    case NSURLErrorHTTPTooManyRedirects: return .redirects
    case NSURLErrorCannotConnectToHost, NSURLErrorNetworkConnectionLost, NSURLErrorNotConnectedToInternet:
        return .connection
    case NSURLErrorClientCertificateRequired...NSURLErrorSecureConnectionFailed: return .certificate
    default: return .other
    }
}

extension PageView: WKUIDelegate {
    // The phone shows one page, so a page's new window opens in its place. A page may open an empty
    // window first and send it to its address later: a web view without a place on the screen then
    // waits for that address and is thrown away.
    func webView(
        _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
        for action: WKNavigationAction, windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        let address = action.request.url?.absoluteString ?? ""
        guard address.isEmpty || address == "about:blank" else {
            windowAsked(address)
            return nil
        }
        let waiting = AskedWindow(configuration) { [weak self] in self?.windowAsked($0) }
        asked = waiting
        return waiting.web
    }

    // The trial leaves the microphone and the camera out, as on Android.
    func webView(
        _ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
        decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void
    ) {
        decisionHandler(.deny)
    }

    func webView(
        _ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor () -> Void
    ) {
        ask(message, from: frame) { _ in completionHandler() }
    }

    func webView(
        _ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (Bool) -> Void
    ) {
        ask(message, from: frame, cancels: true) { completionHandler($0 != nil) }
    }

    func webView(
        _ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?, initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor (String?) -> Void
    ) {
        ask(prompt, from: frame, cancels: true, field: defaultText ?? "", completionHandler)
    }

    /// The page's own question under the name of its host. WebKit needs exactly one answer.
    private func ask(
        _ message: String, from frame: WKFrameInfo, cancels: Bool = false, field: String? = nil,
        _ answer: @escaping @MainActor (String?) -> Void
    ) {
        var top = web.window?.rootViewController
        while let next = top?.presentedViewController { top = next }
        guard let top, !top.isBeingDismissed, !(top is UIAlertController) else { return answer(nil) }
        let alert = UIAlertController(
            title: frame.securityOrigin.host, message: message, preferredStyle: .alert)
        if let field { alert.addTextField { $0.text = field } }
        if cancels {
            alert.addAction(UIAlertAction(title: String(localized: "cancel"), style: .cancel) { _ in answer(nil) })
        }
        alert.addAction(
            UIAlertAction(title: String(localized: "ok"), style: .default) { [weak alert] _ in
                answer(alert?.textFields?.first?.text ?? "")
            })
        top.present(alert, animated: true)
    }
}

extension WKWebsiteDataStore {
    /// Takes the Set-Cookie lines of a site that the app asked itself.
    func keep(_ lines: [String], from site: URL) async {
        for line in lines {
            for cookie in HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": line], for: site) {
                await httpCookieStore.setCookie(cookie)
            }
        }
    }
}

/// The web view, which also tells when the person touches it or presses a key in it.
private final class TouchedWebView: WKWebView {
    var touched: () -> Void = {}

    // The system asks where a touch belongs before anybody gets it.
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        let hit = super.hitTest(point, with: event)
        if hit != nil, event?.type == .touches { touched() }
        return hit
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        touched()
        super.pressesBegan(presses, with: event)
    }
}

/// An empty window a page opened, waiting for its first address.
@MainActor
private final class AskedWindow: NSObject, WKNavigationDelegate {
    let web: WKWebView
    private let asked: (String) -> Void

    init(_ configuration: WKWebViewConfiguration, asked: @escaping (String) -> Void) {
        web = WKWebView(frame: .zero, configuration: configuration)
        self.asked = asked
        super.init()
        web.navigationDelegate = self
    }

    func webView(
        _ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
        decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
    ) {
        let address = action.request.url?.absoluteString ?? ""
        let empty = address.isEmpty || address == "about:blank"
        decisionHandler(empty ? .allow : .cancel)
        // The answer comes first: it ends this window.
        if !empty { Task { asked(address) } }
    }
}

/// The page's place in the app's window.
struct PagePlace: UIViewRepresentable {
    let page: PageView
    @Environment(\.dynamicTypeSize) private var textSize

    func makeUIView(context: Context) -> WKWebView { page.web }

    func updateUIView(_ web: WKWebView, context: Context) {
        // Larger steps than this would leave a page too little of a phone's width.
        let ordinary = 17.0
        let scale = UIFontMetrics(forTextStyle: .body).scaledValue(
            for: ordinary,
            compatibleWith: UITraitCollection(preferredContentSizeCategory: .init(textSize))) / ordinary
        page.enlargeText(min(max(scale, 1), 1.5))
    }
}

/// A finger from the left edge leads back, as everywhere on an iPhone. The web view's own gesture would
/// lead into the pages of a sign-in, too.
extension PageView: UIGestureRecognizerDelegate {
    fileprivate func followTheLeftEdge() {
        let swipe = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(swiped))
        swipe.edges = .left
        swipe.delegate = self
        web.addGestureRecognizer(swipe)
        web.scrollView.panGestureRecognizer.require(toFail: swipe)
    }

    @objc private func swiped(_ swipe: UIScreenEdgePanGestureRecognizer) {
        guard swipe.state == .ended else { return }
        let far = swipe.translation(in: web).x > web.bounds.width / 4
        if far || swipe.velocity(in: web).x > 500 { goBack() }
    }

    func gestureRecognizerShouldBegin(_ swipe: UIGestureRecognizer) -> Bool { canGoBack }
}
