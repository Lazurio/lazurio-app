import Foundation

/// The page the app was left on, for the next process after the system ended this one. What the system
/// would restore by itself did not come back after a killed process. It is forgotten when the person
/// ends an app that runs. One that slept is told nothing, so it starts at its last page all the same.
struct LastPlace {
    let file: URL

    func read() -> String? { try? String(contentsOf: file, encoding: .utf8) }

    /// Without it the app only starts at the Overview, so a full disk is no failure.
    func keep(_ address: String) {
        try? Data(address.utf8).write(to: file, options: .atomic)
    }

    func forget() { try? FileManager.default.removeItem(at: file) }
}
