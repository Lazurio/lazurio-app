import Foundation

/// The page the app was left on, for its next start, whoever ended the app. What the system would
/// restore by itself did not come back after a killed process.
struct LastPlace {
    let file: URL

    func read() -> String? { try? String(contentsOf: file, encoding: .utf8) }

    /// Without it the app only starts at the Overview, so a full disk is no failure.
    func keep(_ address: String) {
        try? Data(address.utf8).write(to: file, options: .atomic)
    }

    func forget() { try? FileManager.default.removeItem(at: file) }
}
