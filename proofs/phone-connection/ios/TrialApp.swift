// The connection trial's app on iOS: one WKWebView over the helper's loopback proxy. The trial's
// script (../drive.py) drives it with lines in Documents/commands.txt, which the simulator shares
// with the Mac. The app does nothing on its own that a trial did not ask for, so each run shows
// what breaks without it. Every step goes to Documents/log.txt. The pages get no bridge.

import CryptoKit
import Network
import Security
import UIKit
import WebKit

private func text(_ raw: UnsafeMutablePointer<CChar>?) -> String {
    guard let raw else { return "" }
    defer { free(raw) }
    return String(cString: raw)
}

private func call(_ line: String, _ function: (UnsafeMutablePointer<CChar>?) -> UnsafeMutablePointer<CChar>?) -> String {
    line.withCString { text(function(UnsafeMutablePointer(mutating: $0))) }
}

private let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]

/// Writes from any thread, also while the main one is busy.
private let logQueue = DispatchQueue(label: "trial-log")
private func note(_ line: String) {
    let stamped = "\(Int(Date().timeIntervalSince1970 * 1000)) \(line)\n"
    NSLog("LazurioTrial: %@", line)
    logQueue.async {
        let file = documents.appendingPathComponent("log.txt")
        if let handle = try? FileHandle(forWritingTo: file) {
            handle.seekToEndOfFile()
            handle.write(Data(stamped.utf8))
            try? handle.close()
        } else {
            try? Data(stamped.utf8).write(to: file)
        }
    }
}

/// The node's state key in the Keychain, so a restarted app opens the same node again.
private func stateKey() -> [UInt8] {
    let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "io.lazurio.app.trial", kSecAttrAccount as String: "state-key",
    ]
    var found: CFTypeRef?
    let read = SecItemCopyMatching(query.merging([kSecReturnData as String: true]) { $1 } as CFDictionary, &found)
    if read == errSecSuccess, let data = found as? Data { note("state key read from the Keychain"); return [UInt8](data) }
    let kept = documents.appendingPathComponent("state-key")
    if let data = try? Data(contentsOf: kept) { note("state key read from a file"); return [UInt8](data) }
    var key = [UInt8](repeating: 0, count: 32)
    _ = SecRandomCopyBytes(kSecRandomDefault, key.count, &key)
    let added = SecItemAdd(query.merging([
        kSecValueData as String: Data(key),
        kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]) { $1 } as CFDictionary, nil)
    note("new state key, Keychain status \(added)")
    // An app signed ad hoc may have no Keychain; the trial then keeps the key in a file.
    if added != errSecSuccess { try? Data(key).write(to: kept) }
    return key
}

final class TrialViewController: UIViewController, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    private var web: WKWebView?
    private var store = WKWebsiteDataStore.default()
    private var port: UInt16 = 0
    private var username = ""
    private var password = ""
    private var domains: [String] = []
    private var page: URL?
    private var lastState = ""
    private var commandsDone = 0
    private var pageAnswered = false
    private var signInAsked = ""
    private let started = Date()
    private var downloads: [ObjectIdentifier: (file: URL, at: Date)] = [:]
    private var arguments: [String: String] = [:]
    private var fileHandlers: Bool { arguments["fileHandlers"] == "1" }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .white
        note("started")
        for argument in CommandLine.arguments.dropFirst() {
            let parts = argument.split(separator: "=", maxSplits: 1).map(String.init)
            if parts.count == 2 { arguments[parts[0]] = parts[1] }
        }
        page = arguments["page"].flatMap(URL.init(string:))
        if arguments["store"] == "new" { store = WKWebsiteDataStore(forIdentifier: UUID()) }
        start()
        for (name, line) in [
            (UIApplication.didEnterBackgroundNotification, "background"),
            (UIApplication.willEnterForegroundNotification, "will enter foreground"),
            (UIApplication.didBecomeActiveNotification, "active"),
            (UIApplication.willResignActiveNotification, "resigned"),
        ] {
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                note(line)
                self?.lifecycle(line)
            }
        }
        Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in self?.tick() }
        watchStandstill()
    }

    private func start() {
        guard let file = Bundle.main.url(forResource: "tailnet", withExtension: "json"),
              let data = try? Data(contentsOf: file),
              let entry = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let tailnet = entry["tailnet"] as? String, let control = entry["controlUrl"] as? String,
              let domains = entry["domains"] as? [String]
        else { return note("no tailnet.json") }
        self.domains = domains
        let directory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("tailnets/\(tailnet)")
        note("node state \(FileManager.default.fileExists(atPath: directory.path) ? "kept from an earlier start" : "new")")
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let config: [String: Any] = [
            "tailnet": tailnet, "controlUrl": control, "hostname": "lazurio-app-trial",
            "stateDirectory": directory.path, "domains": domains,
            "stateKeyHex": stateKey().map { String(format: "%02x", $0) }.joined(),
        ]
        guard let json = (try? JSONSerialization.data(withJSONObject: config)).flatMap({ String(data: $0, encoding: .utf8) }),
              let answer = try? JSONSerialization.jsonObject(with: Data(call(json, LazurioTailnetStart).utf8)) as? [String: Any],
              let port = answer["port"] as? Int, let username = answer["username"] as? String,
              let password = answer["password"] as? String
        else { return note("the helper did not start") }
        self.port = UInt16(port)
        self.username = username
        self.password = password
        let taken = call(documents.path, LazurioProofTake)
        note(taken.isEmpty ? "proxy on 127.0.0.1:\(port)" : "taking the proxy over failed: \(taken)")
    }

    private func tick() {
        let state = text(LazurioTailnetState())
        if state != lastState {
            lastState = state
            note("node \(state) after \(Int(Date().timeIntervalSince(started) * 1000)) ms")
            if state.hasPrefix("running"), web == nil { show() }
        }
        if state == "needs-login", signInAsked.isEmpty { signIn() }
        guard let lines = try? String(contentsOf: documents.appendingPathComponent("commands.txt"), encoding: .utf8)
            .split(separator: "\n"), lines.count > commandsDone
        else { return }
        for line in lines[commandsDone...] { command(String(line)) }
        commandsDone = lines.count
    }

    /// The test control server confirms the sign-in when its page opens.
    private func signIn() {
        signInAsked = text(LazurioProofLoginURL())
        guard let url = URL(string: signInAsked), url.scheme == "https" else { signInAsked = ""; return }
        note("opening the test sign-in")
        URLSession.shared.dataTask(with: url) { _, response, error in
            note("test sign-in: \((response as? HTTPURLResponse)?.statusCode ?? 0) \(error?.localizedDescription ?? "")")
        }.resume()
    }

    private func command(_ line: String) {
        note("command \(line)")
        let words = line.split(separator: " ", maxSplits: 1).map(String.init)
        let with = words.count > 1 ? words[1] : ""
        switch words[0] {
        case "helper":
            DispatchQueue.global().async { note("helper answered: \(call(with, LazurioProofControl))") }
        case "set-proxy":
            port = UInt16(with) ?? port
            applyProxy()
            note("proxy setting now 127.0.0.1:\(port)")
        case "clear-proxy":
            store.proxyConfigurations = []
        case "prime":
            web?.evaluateJavaScript("fetch('/health',{cache:'no-store'}).catch(()=>{});0")
        case "wake":
            // One request for the password, then the event on which the Chat connects at once.
            web?.evaluateJavaScript("fetch('/health',{cache:'no-store'}).catch(()=>{})"
                + ".then(()=>document.dispatchEvent(new Event('visibilitychange')));0")
        case "look":
            pageAnswered = false
            web?.evaluateJavaScript("window.trialState ? trialState() : 'no state'") { [weak self] result, error in
                self?.pageAnswered = true
                note("page says: \(result ?? "-") \(error?.localizedDescription ?? "")")
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
                if self?.pageAnswered == false { note("page says: nothing in 5 s") }
            }
        case "reload":
            web?.reload()
        case "recreate":
            show()
        case "recreate-in-new-store":
            // The cookies move to the new store; whatever else the page stored does not.
            let old = store
            old.httpCookieStore.getAllCookies { [self] cookies in
                store = WKWebsiteDataStore(forIdentifier: UUID())
                let group = DispatchGroup()
                for cookie in cookies {
                    group.enter()
                    store.httpCookieStore.setCookie(cookie) { group.leave() }
                }
                group.notify(queue: .main) { [self] in
                    note("new store with \(cookies.count) cookies")
                    show()
                }
            }
        case "tap":
            // A script the app runs counts as the person's own tap in WebKit.
            web?.evaluateJavaScript("document.getElementById('go').click();0")
        default:
            note("unknown command \(line)")
        }
    }

    /// What a real app would do around sleep: give the proxy up when it leaves the foreground, so no
    /// dead socket is left, and open it again on the same port before the page is seen (`reopen`).
    /// With `tell` it tells the node about the return, because the node does not look for a long
    /// sleep by itself on a phone.
    private func lifecycle(_ line: String) {
        if arguments["tell"] == "1", line == "will enter foreground" {
            note("helper answered: \(call("rebind", LazurioProofControl))")
        }
        guard arguments["reopen"] == "1" else { return }
        if line == "background" { note("helper answered: \(call("proxy-stop", LazurioProofControl))") }
        if line == "will enter foreground" { note("helper answered: \(call("proxy-start same", LazurioProofControl))") }
    }

    private func applyProxy() {
        guard let endpoint = NWEndpoint.Port(rawValue: port) else { return }
        var configuration = ProxyConfiguration(httpCONNECTProxy: .hostPort(host: "127.0.0.1", port: endpoint))
        configuration.matchDomains = domains
        configuration.applyCredential(username: username, password: password)
        store.proxyConfigurations = [configuration]
    }

    private func show() {
        web?.removeFromSuperview()
        applyProxy()
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = store
        let web = WKWebView(frame: view.bounds.inset(by: view.safeAreaInsets), configuration: configuration)
        web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        web.navigationDelegate = self
        web.uiDelegate = self
        view.addSubview(web)
        self.web = web
        guard let page else { return note("no page") }
        note("loading \(page.path)")
        web.load(URLRequest(url: page))
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        note("page finished: \(webView.url?.path ?? "-")")
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        note("navigation failed: \(error.localizedDescription) \((error as NSError).code)")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        note("navigation failed: \(error.localizedDescription) \((error as NSError).code)")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        note("the page's process ended")
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        if action.shouldPerformDownload {
            note("download asked: \(action.request.url?.scheme ?? "-"), handlers \(fileHandlers)")
            return decisionHandler(fileHandlers ? .download : .allow)
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(response.canShowMIMEType || !fileHandlers ? .allow : .download)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping @MainActor (URL?) -> Void) {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        downloads[ObjectIdentifier(download)] = (file, Date())
        note("download \(suggestedFilename) begins")
        completionHandler(file)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let kept = downloads[ObjectIdentifier(download)] else { return }
        let ms = Int(Date().timeIntervalSince(kept.at) * 1000)
        let data = (try? Data(contentsOf: kept.file)) ?? Data()
        let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        note("download done: bytes \(data.count) sha256 \(digest) ms \(ms)")
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        note("download failed: \(error.localizedDescription) \((error as NSError).code)")
    }

    /// iOS 18.4 lets the app answer a file input itself; before that WebKit shows its own picker.
    /// The trial answers here with a 50 MB file so no person has to pick one.
    @available(iOS 18.4, *)
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping @MainActor ([URL]?) -> Void) {
        note("file picker asked")
        var data = Data(count: 50 << 20)
        data.withUnsafeMutableBytes { _ = SecRandomCopyBytes(kSecRandomDefault, $0.count, $0.baseAddress!) }
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("trial-upload.bin")
        do {
            try data.write(to: file)
            note("upload file sha256 \(SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined())")
            completionHandler([file])
        } catch {
            note("upload file failed: \(error)")
            completionHandler(nil)
        }
    }

    /// Writes a line whenever this process stood still for over 3 seconds.
    private func watchStandstill() {
        Thread.detachNewThread {
            var last = Date()
            while true {
                Thread.sleep(forTimeInterval: 0.5)
                let now = Date()
                if now.timeIntervalSince(last) > 3 {
                    note("stood still for \(Int(now.timeIntervalSince(last) * 1000)) ms")
                }
                last = now
            }
        }
    }
}

@main
final class TrialAppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        window = UIWindow(frame: UIScreen.main.bounds)
        window?.rootViewController = TrialViewController()
        window?.makeKeyAndVisible()
        return true
    }
}
