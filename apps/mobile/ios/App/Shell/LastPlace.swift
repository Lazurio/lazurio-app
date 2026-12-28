import UIKit

/// The page the app was left on, for the next process after the system ended this one. It is forgotten
/// once the person ends the app. What the system would restore by itself did not come back after a
/// killed process.
struct LastPlace {
    let file: URL

    func read() -> String? { try? String(contentsOf: file, encoding: .utf8) }

    /// Without it the app only starts at the Overview, so a full disk is no failure.
    func keep(_ address: String) {
        try? Data(address.utf8).write(to: file, options: .atomic)
    }

    func forget() { try? FileManager.default.removeItem(at: file) }
}

/// Hears from the system that the person threw the app out of the switcher. An app that slept
/// meanwhile hears it at its next start.
final class AppDelegate: NSObject, UIApplicationDelegate {
    var windowThrownAway: () -> Void = {}

    func application(_ application: UIApplication, didDiscardSceneSessions sessions: Set<UISceneSession>) {
        windowThrownAway()
    }
}
