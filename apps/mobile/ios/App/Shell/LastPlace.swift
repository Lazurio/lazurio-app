import Foundation

/// The page a window was left on, for the next process after the system ended this one. The system
/// gives a window another name once the person threw it away, and the app then begins at the Overview.
/// What the system would restore by itself did not come back after a killed process.
struct LastPlace {
    private struct Entry: Codable {
        let window: String
        let address: String
    }

    let file: URL

    func read(of window: String) -> String? {
        guard let data = try? Data(contentsOf: file), let entry = try? JSONDecoder().decode(Entry.self, from: data),
            entry.window == window
        else { return nil }
        return entry.address
    }

    /// Without it the app only starts at the Overview, so a full disk is no failure.
    func keep(_ address: String, of window: String) {
        try? JSONEncoder().encode(Entry(window: window, address: address)).write(to: file, options: .atomic)
    }
}
