import Foundation
import Testing

@testable import LazurioApp

/// The cases all three apps decide alike (packages/shared/navigation/cases.json).
struct NavigationCasesTests {
    struct Cases: Decodable {
        struct Destination: Decodable { let address, opens: String }
        struct Framed: Decodable {
            let address, frame: String
            let signingIn, allowed: Bool
        }
        struct Window: Decodable {
            let address, opens: String
            let signingIn: Bool
        }
        struct Navigation: Decodable {
            struct Step: Decodable {
                let step, address: String
                let frame, signInRefusal: String?
                let allowed, signingIn, signInEnded: Bool
            }
            let name: String
            let steps: [Step]
        }
        let destinations: [Destination]
        let frames: [Framed]
        let windows: [Window]
        let navigations: [Navigation]
    }

    private let cases: Cases

    init() throws {
        let repository = URL(filePath: #filePath).appending(path: "../../../../..").standardized
        let file = repository.appending(path: "packages/shared/navigation/cases.json")
        cases = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: file))
    }

    @Test func destinations() {
        #expect(!cases.destinations.isEmpty)
        for one in cases.destinations {
            #expect(destinationOf(one.address).rawValue == one.opens, "\(one)")
        }
    }

    @Test func frames() throws {
        #expect(!cases.frames.isEmpty)
        for one in cases.frames {
            let frame = try #require(Frame(rawValue: one.frame))
            #expect(mayLoad(signingIn: one.signingIn, one.address, frame) == one.allowed, "\(one)")
        }
    }

    @Test func windows() {
        #expect(!cases.windows.isEmpty)
        for one in cases.windows {
            #expect(windowOpenOf(signingIn: one.signingIn, one.address).rawValue == one.opens, "\(one)")
        }
    }

    @Test func navigations() throws {
        #expect(!cases.navigations.isEmpty)
        for navigation in cases.navigations {
            var tracked = Tracked()
            for entry in navigation.steps {
                let frame = try entry.frame.map { try #require(Frame(rawValue: $0)) } ?? .main
                let event: NavigationStep
                switch entry.step {
                case "Start": event = .start(entry.address, frame)
                case "Navigate": event = .navigate(entry.address, frame)
                case "Redirect": event = .redirect(entry.address, frame)
                case "Show": event = .show(entry.address)
                case "ShowError": event = .showError(entry.address)
                default:
                    Issue.record("unknown step \(entry.step)")
                    return
                }
                let outcome = step(tracked, event)
                tracked = outcome.tracked
                let place = "\(navigation.name): \(entry)"
                #expect(outcome.allowed == entry.allowed, "\(place)")
                #expect(tracked.signingIn == entry.signingIn, "\(place)")
                #expect(outcome.signInEnded == entry.signInEnded, "\(place)")
                #expect(outcome.signInRefusal?.rawValue == entry.signInRefusal, "\(place)")
            }
        }
    }
}
