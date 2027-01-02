import Foundation
import Testing

@testable import LazurioApp

struct IntegrationSignInTests {
    private let page = "https://launchpad.bob.example.lazurio.io/integrations"
    private let address =
        "https://launchpad.bob.example.lazurio.io/api/integrations/app-return?session="
        + String(repeating: "1", count: 32)
    private let start = ContinuousClock.now

    /// The rules themselves run in the library (packages/shared/integrations/sign-in-cases.json).
    @Test func eachHandOverTheLibraryTakesReachesIt() throws {
        struct Cases: Decodable {
            struct HandOver: Decodable { let address: String }
            struct One: Decodable {
                let name: String
                let address: String?
                let taken: Bool
            }
            let handOver: HandOver
            let handOvers: [One]
        }
        let repository = URL(filePath: #filePath).appending(path: "../../../../..").standardized
        let file = repository.appending(path: "packages/shared/integrations/sign-in-cases.json")
        let cases = try JSONDecoder().decode(Cases.self, from: Data(contentsOf: file))
        let taken = cases.handOvers.filter(\.taken)
        #expect(taken.count > 3)
        for one in taken { #expect(asksApp(one.address ?? cases.handOver.address), "\(one.name)") }
        for other in [page, "https://attacker.example/api/integrations/app-return", ""] {
            #expect(!asksApp(other), "\(other)")
        }
    }

    @Test func theLibraryHearsOfThePersonsLastTouchInThisVeryPage() {
        var signIn = IntegrationSignIn()
        func millis(after seconds: Int) -> Int64? {
            signIn.asked(address, page: page, top: true, signingIn: false, now: start + .seconds(seconds))?.inputMillis
        }
        #expect(millis(after: 5) == nil)
        signIn.touched(start)
        #expect(millis(after: 3) == 3000)
        _ = signIn.shows(page + "/app/clickup", loaded: false)
        #expect(millis(after: 5) == 5000)
        _ = signIn.shows(page, loaded: true)
        #expect(millis(after: 6) == nil)
    }

    @Test func aPageThatIsGoneEndsItsSignInOnce() {
        var signIn = IntegrationSignIn()
        // The macro takes no call that changes the value.
        func ends(_ address: String, loaded: Bool) -> Bool { signIn.shows(address, loaded: loaded) }
        #expect(!ends(page, loaded: true))
        _ = signIn.asked(address, page: page, top: true, signingIn: false)
        #expect(!ends(page, loaded: false))
        #expect(ends(page + "/app/clickup", loaded: false))
        #expect(!ends(page + "/app/notion", loaded: false))
        _ = signIn.asked(address, page: page, top: true, signingIn: false)
        #expect(ends(page, loaded: true))
        let waited = signIn.goesOn()
        #expect(waited == nil)
    }

    @Test func aSignInTheAppDoesNotTakeGoesOnOnce() {
        var signIn = IntegrationSignIn()
        func asked() -> Bool { signIn.asked(address, page: page, top: true, signingIn: false) != nil }
        #expect(asked())
        let waited = signIn.goesOn()
        #expect(waited == address)
        // The app's own load of it is not asked about, and the next one is.
        #expect(!asked())
        #expect(asked())
    }

    @Test func theLibraryGetsTheCookiesABrowserWouldSend() throws {
        func cookie(
            _ name: String, _ domain: String, _ path: String = "/", expires: Date? = nil
        ) throws -> HTTPCookie {
            var properties: [HTTPCookiePropertyKey: Any] = [
                .name: name, .value: "1", .domain: domain, .path: path, .secure: "TRUE",
            ]
            properties[.expires] = expires
            return try #require(HTTPCookie(properties: properties))
        }
        let cookies = [
            try cookie("own", "launchpad.bob.example.lazurio.io"),
            try cookie("above", ".bob.example.lazurio.io"),
            try cookie("longer", "launchpad.bob.example.lazurio.io", "/api"),
            try cookie("neighbour", "t3code.bob.example.lazurio.io"),
            try cookie("hostOnlyAbove", "bob.example.lazurio.io"),
            try cookie("lookAlike", ".ob.example.lazurio.io"),
            try cookie("elsewhere", "launchpad.bob.example.lazurio.io", "/apis"),
            try cookie("old", "launchpad.bob.example.lazurio.io", expires: Date(timeIntervalSince1970: 1)),
        ]
        let url = try #require(URL(string: address))
        #expect(cookieHeader(cookies, for: url) == "longer=1; own=1; above=1")
        #expect(cookieHeader(cookies, for: try #require(URL(string: "http://launchpad.bob.example.lazurio.io/api/"))) == "")
    }
}
