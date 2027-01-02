import Foundation
import Testing

@testable import LazurioApp

struct ScreenTests {
    private func check(
        _ expected: Screen, _ page: PageState, library: NodeFailure? = nil, online: Bool = true,
        _ location: SourceLocation = #_sourceLocation
    ) {
        #expect(
            screenOf(page, Tailnets(), nil, library: library, online: online) == expected, "\(page)",
            sourceLocation: location)
    }

    @Test func aShownPageStaysWhenTheDeviceGoesOfflineOrTheLibraryEnds() {
        check(.none, .shown, online: false)
        check(.none, .shown, library: .stopped)
    }

    @Test func aPageThatNeedsASignInWaitsForThePerson() {
        check(.signIn, .signIn)
        check(.offline, .signIn, online: false)
        // Nobody could sign in without the library.
        check(.networkFailed(.stopped, tailnet: nil), .signIn, library: .stopped)
    }

    @Test func aPageOfTheInternetFailsForItsOwnReason() {
        for reason in [PageFailure.timeout, .connection] {
            check(
                .pageFailed(host: "dashboard.example", reason), .failed(host: "dashboard.example", reason))
        }
    }

    @Test func aLibraryThatNeverStartedIsNoEndlessLoading() {
        check(.loading, .loading)
        check(.networkFailed(.key, tailnet: nil), .loading, library: .key)
        #expect(
            screenOf(.loading, nil, nil, library: .key, online: true) == .networkFailed(.key, tailnet: nil))
    }

    @Test func aRefusedSignInKeepsItsOwnScreen() {
        check(.signInAtProvider(host: "accounts.example"), .signInAtProvider(host: "accounts.example"))
    }
}

/// The screens both phones show alike (packages/shared/networks/phone-cases.json).
struct NetworksCasesTests {
    struct Cases: Decodable {
        struct Case: Decodable {
            let name, page, screen: String
            let networks: Tailnets?
            let problem: Device.Problem?
            let online: Bool?
        }
        let screens: [Case]
    }

    @Test func screens() throws {
        let repository = URL(filePath: #filePath).appending(path: "../../../../..").standardized
        let file = repository.appending(path: "packages/shared/networks/phone-cases.json")
        let cases = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: file)).screens
        #expect(!cases.isEmpty)
        for one in cases {
            let words = one.page.split(separator: " ").map(String.init)
            let tailnet = words.count > 1 ? one.networks?.of("https://t3code.bob.\(words[1]).lazurio.io/") : nil
            let pages: [String: PageState] = [
                "loading": .loading, "shown": .shown, "signIn": .signIn,
                "unreachable": .failed(host: "t3code.example", .unreachable),
                "timeout": .failed(host: "t3code.example", .timeout),
            ]
            let (name, device) = (tailnet?.name, tailnet?.device ?? Device())
            let screens: [String: Screen] = [
                "none": .none, "loading": .loading, "connecting": .connecting, "signIn": .signIn,
                "offline": .offline, "connect": .connect(one.problem, tailnet: name),
                "waiting": .waitingForEnvironment(device, tailnet: name ?? ""),
                "networkFailed": .networkFailed(.key, tailnet: name),
                "pageFailed": .pageFailed(host: "t3code.example", .unreachable),
            ]
            let page = try #require(pages[words[0]])
            let shown = screenOf(page, one.networks, tailnet, library: nil, online: one.online ?? true)
            #expect(shown == screens[one.screen], "\(one.name)")
        }
    }
}

struct LastPlaceTests {
    @Test func thePlaceStaysUntilItIsForgotten() {
        let file = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: file) }
        let last = LastPlace(file: file)
        #expect(last.read() == nil)
        last.keep("https://t3code.example/a")
        last.keep("https://t3code.example/b")
        #expect(last.read() == "https://t3code.example/b")
        last.forget()
        #expect(last.read() == nil)
    }
}

private let approved = Device(name: "lazurio-app-iphone", code: "59BH-A1AX", address: "100.64.0.7")
private let confirmed = Device(
    name: "lazurio-app-iphone", code: "59BH-A1AX", address: "100.64.0.7", personal: true, accountUnknown: true)

/// Every screen the app can show, for the tests of its words and its pictures.
let everyScreen: [(name: String, screen: Screen)] =
    [
        ("loading", .loading), ("connecting", .connecting), ("sign-in", .signIn), ("offline", .offline),
        ("waiting", .waitingForEnvironment(approved, tailnet: "example")), ("connect", .connect(nil, tailnet: "example")),
        ("connect-failed", .connect(.unreachable, tailnet: "example")), ("connect-refused", .connect(.refused, tailnet: "example")),
        ("connect-not-finished", .connect(.notFinished, tailnet: "example")), ("connect-off", .connect(.switchedOff, tailnet: "example")),
        ("connect-no-list", .connect(.refused, tailnet: nil)), ("waiting-account", .waitingForEnvironment(confirmed, tailnet: "example")),
        ("network-key", .networkFailed(.key, tailnet: nil)),
        ("network-stopped", .networkFailed(.stopped, tailnet: "example")), ("in-browser", .inBrowser(host: "notes.example")),
        ("provider", .signInAtProvider(host: "accounts.google.com")),
        ("elsewhere", .signInElsewhere(host: "sign-in.long-name-of-a-company.example")),
    ]
    + ([
        ("certificate", .certificate), ("connection", .connection), ("unreachable", .unreachable),
        ("redirects", .redirects), ("not-found", .notFound), ("timeout", .timeout), ("other", .other),
    ] as [(String, PageFailure)]).map {
        (
            "page-\($0)",
            .pageFailed(host: "t3code.lazurio-bartholomew.exampleorganization.lazurio.io", $1)
        )
    }
