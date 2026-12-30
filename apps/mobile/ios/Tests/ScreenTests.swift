import Foundation
import Testing

@testable import LazurioApp

struct ScreenTests {
    private let signIn = NodeStatus.needsSignIn
    private let stopped = NodeStatus.failed(.stopped)

    private func unreachable(_ reason: PageFailure = .unreachable) -> PageState {
        .failed(host: "t3code.example", reason, inNetwork: true)
    }

    private func check(
        _ expected: Screen, _ page: PageState, _ node: NodeStatus, _ device: Device = Device(),
        online: Bool = true, firstRun: Bool = false, _ location: SourceLocation = #_sourceLocation
    ) {
        #expect(
            screenOf(page, node, device, online: online, firstRun: firstRun) == expected, "\(page) \(node)",
            sourceLocation: location)
    }

    @Test func theFirstRunLeadsFromConnectingToTheSignInAndToThePage() {
        check(.connecting, .loading, .starting, firstRun: true)
        check(.connecting, .shown, .starting, firstRun: true)
        check(.offline, .loading, .starting, online: false, firstRun: true)
        check(.signIn, .shown, signIn, Device(step: .signIn), firstRun: true)
        check(.none, .shown, .running, firstRun: true)
    }

    @Test func aShownPageStaysWhenTheDeviceGoesOfflineOrTheNodeStartsAgain() {
        check(.none, .shown, .running, online: false)
        check(.none, .shown, .starting)
        check(.none, .shown, stopped)
    }

    @Test func aPageThatNeedsASignInWaitsForThePerson() {
        check(.signIn, .signIn, .running)
        check(.signIn, .signIn, .starting)
        check(.connecting, .signIn, .starting, firstRun: true)
        check(.offline, .signIn, .running, online: false)
        // Nobody could sign in without the library.
        check(.networkFailed(.stopped), .signIn, stopped)
    }

    @Test func anEnvironmentThatFailsSaysWhatItWaitsFor() {
        check(.offline, unreachable(), .running, online: false)
        check(.connecting, unreachable(), .starting)
        check(.waitingForEnvironment(Device()), unreachable(), .running)
        check(.waitingForEnvironment(Device()), unreachable(.timeout), .running)
        check(.waitingForEnvironment(Device()), unreachable(.connection), .running)
        check(.networkFailed(.stopped), unreachable(), stopped)
        check(.pageFailed(host: "t3code.example", .certificate), unreachable(.certificate), .running)
    }

    @Test func aPageOfTheInternetFailsForItsOwnReason() {
        check(
            .pageFailed(host: "dashboard.example", .timeout),
            .failed(host: "dashboard.example", .timeout, inNetwork: false), .starting)
        check(
            .pageFailed(host: "dashboard.example", .connection),
            .failed(host: "dashboard.example", .connection, inNetwork: false), .running)
    }

    @Test func aLibraryThatNeverStartedIsNoEndlessLoading() {
        check(.loading, .loading, .running)
        check(.networkFailed(.key), .loading, .failed(.key))
    }

    @Test func aRefusedSignInKeepsItsOwnScreen() {
        check(
            .signInAtProvider(host: "accounts.example"), .signInAtProvider(host: "accounts.example"),
            signIn)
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

/// The screens both phones show alike (packages/shared/registration/phone-cases.json).
struct RegistrationCasesTests {
    struct Cases: Decodable {
        struct Case: Decodable {
            let name, page, node, screen: String
            let device: Device?
            let problem: Device.Problem?
            let online: Bool?
        }
        let screens: [Case]
    }

    @Test func screens() throws {
        let repository = URL(filePath: #filePath).appending(path: "../../../../..").standardized
        let file = repository.appending(path: "packages/shared/registration/phone-cases.json")
        let cases = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: file)).screens
        #expect(!cases.isEmpty)
        for one in cases {
            let device = one.device ?? Device()
            let failed = { PageState.failed(host: "t3code.example", $0, inNetwork: true) }
            let pages: [String: PageState] = [
                "loading": .loading, "shown": .shown, "signIn": .signIn,
                "unreachable": failed(.unreachable), "timeout": failed(.timeout),
            ]
            let nodes: [String: NodeStatus] = ["needsSignIn": .needsSignIn, "running": .running]
            let screens: [String: Screen] = [
                "none": .none, "connecting": .connecting, "signIn": .signIn, "offline": .offline,
                "connect": .connect(one.problem), "waiting": .waitingForEnvironment(device),
            ]
            let (page, node) = (try #require(pages[one.page]), try #require(nodes[one.node]))
            let shown = screenOf(page, node, device, online: one.online ?? true, firstRun: false)
            #expect(shown == screens[one.screen], "\(one.name)")
        }
    }
}

/// Every screen the app can show, for the tests of its words and its pictures.
let everyScreen: [(name: String, screen: Screen)] =
    [
        ("loading", .loading), ("connecting", .connecting), ("sign-in", .signIn), ("offline", .offline),
        ("waiting", .waitingForEnvironment(approved)), ("connect", .connect(nil)),
        ("connect-failed", .connect(.unreachable)), ("connect-refused", .connect(.refused)),
        ("connect-not-finished", .connect(.notFinished)), ("connect-off", .connect(.switchedOff)),
        ("connect-not-listed", .connect(.notListed)), ("waiting-account", .waitingForEnvironment(confirmed)),
        ("network-key", .networkFailed(.key)),
        ("network-stopped", .networkFailed(.stopped)), ("in-browser", .inBrowser(host: "notes.example")),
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
