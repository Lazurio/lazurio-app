import WebKit

/// Files a page gives the person. WebKit fetches them the way the page would, with its session and
/// through the node's proxy, also those a page made itself (`blob:` and `data:`). A whole file is
/// then offered to the person, who chooses its place in the system's own window.
@MainActor
final class Downloads: NSObject, WKDownloadDelegate {
    private weak var shell: PageView.Shell?
    private var running: [ObjectIdentifier: (download: WKDownload, file: URL?)] = [:]

    init(shell: PageView.Shell) {
        self.shell = shell
        // What an earlier run of the app did not finish.
        try? FileManager.default.removeItem(at: Self.folder)
    }

    private static var folder: URL {
        FileManager.default.temporaryDirectory.appending(path: "downloads", directoryHint: .isDirectory)
    }

    /// Only a page of Lazurio gives a file, its own or another one of Lazurio's.
    static func may(_ address: String, askedBy page: String) -> Bool {
        guard destinationOf(page) == .lazurio else { return false }
        if address.hasPrefix("blob:") {
            return destinationOf(String(address.dropFirst("blob:".count))) == .lazurio
        }
        return address.hasPrefix("data:") || destinationOf(address) == .lazurio
    }

    func follow(_ download: WKDownload) {
        running[ObjectIdentifier(download)] = (download, nil)
        download.delegate = self
        shell?.say(.downloadStarted)
    }

    func download(
        _ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
        completionHandler: @escaping @MainActor (URL?) -> Void
    ) {
        // An error's page is not the file.
        if let status = (response as? HTTPURLResponse)?.statusCode, !(200..<300).contains(status) {
            completionHandler(nil)
            return lost(download)
        }
        let folder = Self.folder.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        } catch {
            completionHandler(nil)
            return lost(download)
        }
        let file = folder.appending(path: (suggestedFilename as NSString).lastPathComponent)
        running[ObjectIdentifier(download)]?.file = file
        completionHandler(file)
    }

    func download(
        _ download: WKDownload, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        decisionHandler: @escaping @MainActor (WKDownload.RedirectPolicy) -> Void
    ) {
        let next = request.url?.absoluteString ?? ""
        decisionHandler(destinationOf(next) == .lazurio ? .allow : .cancel)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = running.removeValue(forKey: ObjectIdentifier(download))?.file else { return }
        shell?.offer(file)
    }

    func download(_ download: WKDownload, didFailWithError error: any Error, resumeData: Data?) {
        lost(download)
    }

    /// A part of a file would look like the whole one, so nothing of it stays.
    private func lost(_ download: WKDownload) {
        guard let entry = running.removeValue(forKey: ObjectIdentifier(download)) else { return }
        if let file = entry.file { Self.remove(file) }
        shell?.say(.downloadFailed)
    }

    /// Removes a file that was offered, with its folder.
    static func remove(_ file: URL) {
        try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
    }
}
