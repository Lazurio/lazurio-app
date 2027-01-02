import XCTest

/// The hands and eyes of the tests in apps/mobile/testnet, which run on the Mac and know what
/// should happen. It does what they say over one connection, a JSON object on a line each way, and
/// ends when they close it.
final class Driver: XCTestCase {
    private struct Order: Decodable {
        let act: String
        var app: String?
        var text: String?
        var seconds: Double?
    }

    private struct Answer: Encodable {
        var value: String?
        var error: String?
    }

    private struct Failure: Error {
        let text: String
    }

    @MainActor
    func testDrive() throws {
        continueAfterFailure = true
        let port = UInt16(ProcessInfo.processInfo.environment["DRIVER_PORT"] ?? "") ?? 18090
        let link = try connected(to: port)
        var rest = Data()
        while case let data = link.availableData, !data.isEmpty {
            rest.append(data)
            while let end = rest.firstIndex(of: UInt8(ascii: "\n")) {
                let line = Data(rest[rest.startIndex..<end])
                rest = Data(rest[rest.index(after: end)...])
                var answer = Answer()
                do {
                    answer.value = try follow(JSONDecoder().decode(Order.self, from: line))
                } catch let failure as Failure {
                    answer.error = failure.text
                }
                try link.write(contentsOf: JSONEncoder().encode(answer) + Data("\n".utf8))
            }
        }
    }

    private func connected(to port: UInt16) throws -> FileHandle {
        let descriptor = socket(AF_INET, SOCK_STREAM, 0)
        var address = sockaddr_in()
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = port.bigEndian
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        let result = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard result == 0 else { throw Failure(text: "nobody listens on \(port)") }
        return FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    }

    @MainActor
    private func follow(_ order: Order) throws -> String {
        let app = XCUIApplication(bundleIdentifier: order.app ?? "io.lazurio.app.trial")
        let text = order.text ?? ""
        notice(0.1)
        switch order.act {
        case "find":
            return try find(text, in: app, order.seconds ?? 0).label
        case "tap":
            var found = try find(text, in: app, order.seconds ?? 0)
            // With the largest text a screen is longer than the phone, and a person scrolls to its buttons.
            for _ in 0..<6 where found.frame.midY > app.frame.maxY - 40 {
                app.swipeUp()
                found = try find(text, in: app, 5)
            }
            // One tap, once what it is for rests in its place: a screen that still moves loses it.
            for _ in 0..<20 {
                let before = found.frame
                notice(0.2)
                found = try find(text, in: app, 5)
                if found.frame == before { break }
            }
            // A tap on the middle also reaches what the system does not count as a button.
            point(found.frame.midX, found.frame.midY, in: app).tap()
            return ""
        case "hold at the top":
            // Below the system's bar, which may take the touch itself.
            let page = try pageFrame(in: app)
            point(page.midX, page.minY + 20, in: app).press(forDuration: 3.5)
            return ""
        case "back":
            let page = try pageFrame(in: app)
            point(page.minX + 1, page.midY, in: app)
                .press(forDuration: 0.05, thenDragTo: point(page.midX + 40, page.midY, in: app))
            return ""
        case "texts":
            return app.debugDescription
        case "type":
            app.typeText(text)
            return ""
        case "home":
            XCUIDevice.shared.press(.home)
            return ""
        case "quit":
            // Up from the bottom edge and a rest in the middle opens the switcher; the app's card is
            // the first one in it.
            let screen = XCUIApplication(bundleIdentifier: "com.apple.springboard")
            func at(_ y: Double) -> XCUICoordinate { screen.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: y)) }
            at(0.999).press(forDuration: 0.1, thenDragTo: at(0.5), withVelocity: .default, thenHoldForDuration: 1)
            // A card that is moved slowly falls back into its place.
            let throwing = XCUIGestureVelocity(3000)
            for _ in 0..<3 where app.state != .notRunning {
                notice(1)
                at(0.6).press(forDuration: 0.02, thenDragTo: at(0.05), withVelocity: throwing, thenHoldForDuration: 0)
                _ = app.wait(for: .notRunning, timeout: 5)
            }
            guard app.state == .notRunning else { throw Failure(text: "the app still runs") }
            XCUIDevice.shared.press(.home)
            return ""
        case "turn":
            XCUIDevice.shared.orientation =
                switch text {
                case "left": .landscapeLeft
                case "right": .landscapeRight
                default: .portrait
                }
            return ""
        case "state":
            return String(app.state.rawValue)
        default:
            throw Failure(text: "unknown order \(order.act)")
        }
    }

    @MainActor
    private func point(_ x: Double, _ y: Double, in app: XCUIApplication) -> XCUICoordinate {
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: y))
    }

    @MainActor
    private func pageFrame(in app: XCUIApplication) throws -> CGRect {
        guard let page = everything(in: try app.snapshot()).first(where: { $0.elementType == .webView })
        else { throw Failure(text: "no page on the screen") }
        return page.frame
    }

    /// The system tells this test that the app started or ended only while its run loop turns: after a
    /// mere sleep an app started from outside stays unknown here.
    private func notice(_ seconds: Double) {
        RunLoop.current.run(until: .now + seconds)
    }

    /// What says exactly the text comes first, and of those what is on top. One picture of the whole
    /// screen is asked for each time: a query for each element takes minutes on a busy Mac, and one
    /// that fails would end this test.
    @MainActor
    private func find(_ text: String, in app: XCUIApplication, _ seconds: Double) throws -> any XCUIElementSnapshot {
        let end = Date.now + seconds
        var trouble = ""
        repeat {
            do {
                guard app.state == .runningForeground || app.state == .runningBackground else {
                    throw Failure(text: "the app does not run")
                }
                let screen = try app.snapshot()
                trouble = ""
                let all = everything(in: screen).filter { !$0.frame.isEmpty }
                // Several texts, a line each, are names the same thing has in different systems.
                for text in text.split(separator: "\n") {
                    let found =
                        all.last { says($0).contains(String(text)) }
                        ?? all.last { says($0).contains { $0.contains(text) } }
                    if let found { return found }
                }
                // A window another process draws, such as the one of Files, may be missing in the picture.
                for text in text.split(separator: "\n") {
                    let found = app.descendants(matching: .any)[String(text)].firstMatch
                    if found.exists { return try found.snapshot() }
                }
            } catch {
                trouble = " (\((error as? Failure)?.text ?? error.localizedDescription))"
            }
            notice(0.3)
        } while Date.now < end
        throw Failure(text: "no \"\(text)\"\(trouble)")
    }

    @MainActor
    private func everything(in element: any XCUIElementSnapshot) -> [any XCUIElementSnapshot] {
        [element] + element.children.flatMap { everything(in: $0) }
    }

    @MainActor
    private func says(_ element: any XCUIElementSnapshot) -> [String] {
        // A place to break a line is nothing a person reads.
        [element.label, element.title, element.value as? String ?? ""].map { $0.replacing("\u{200B}", with: "") }
    }
}
