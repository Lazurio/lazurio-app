import SwiftUI
import Testing

@testable import LazurioApp

@MainActor
struct WordsAndPicturesTests {
    private func table(_ language: String) throws -> [String: Any] {
        func read(_ kind: String) throws -> [String: Any] {
            let file = try #require(
                Bundle.main.url(forResource: "Localizable", withExtension: kind, subdirectory: nil, localization: language))
            return try #require(NSDictionary(contentsOf: file) as? [String: Any])
        }
        // Words that differ between an iPhone and an iPad are in a file of their own.
        return try read("strings").merging(try read("stringsdict")) { one, _ in one }
    }

    @Test func everyTextIsInBothLanguages() throws {
        let (english, czech) = (try table("en"), try table("cs"))
        #expect(Set(english.keys) == Set(czech.keys))
        #expect(english.count > 30)
        // A key that is missing would be shown as itself.
        for (name, screen) in everyScreen {
            let text = try #require(ScreenText(screen))
            let actions = [text.first, text.second].compactMap { $0?.label }
            for resource in [text.title, text.lead].compactMap(\.self) + text.more + text.help + actions {
                #expect(english[resource.key] != nil, "\(name): \(resource.key)")
            }
        }
        let others: [LocalizedStringResource] =
            [Notice.downloadStarted, .downloadDone, .downloadFailed, .browserMissing, .joined("")].map(\.text)
            + ["back", "ok", "cancel", "integration_interrupted_title", "integration_interrupted_lead", "offline_short", "page_sign_in \("")"]
        for resource in others { #expect(english[resource.key] != nil, "\(resource.key)") }
    }

    /// Pictures of every screen for a person's eyes, in the language of the run, when the run says
    /// where to put them (TEST_RUNNER_PICTURES).
    @Test func picturesOfTheScreens() async throws {
        guard let folder = ProcessInfo.processInfo.environment["PICTURES"] else { return }
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        defer { window.isHidden = true }
        for (look, style, size) in [
            ("light", UIUserInterfaceStyle.light, UIContentSizeCategory.large),
            ("dark", .dark, .large),
            ("largest", .light, .accessibilityExtraExtraExtraLarge),
        ] {
            for (name, screen) in everyScreen {
                let text = try #require(ScreenText(screen))
                window.overrideUserInterfaceStyle = style
                window.traitOverrides.preferredContentSizeCategory = size
                window.rootViewController = UIHostingController(rootView: ScreenView(text: text) { _ in })
                window.makeKeyAndVisible()
                try await Task.sleep(for: .milliseconds(150))
                let picture = UIGraphicsImageRenderer(bounds: window.bounds, format: .init(for: UITraitCollection(displayScale: 1)))
                    .image { _ in window.drawHierarchy(in: window.bounds, afterScreenUpdates: true) }
                try picture.pngData()?.write(to: URL(filePath: folder).appending(path: "\(name)-\(look).png"))
            }
        }
    }
}
