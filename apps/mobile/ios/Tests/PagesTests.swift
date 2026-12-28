import Foundation
import Testing

@testable import LazurioApp

struct PagesTests {
    @Test(arguments: [
        "https:/lazurio.io/",
        "https:lazurio.io/",
        "https:///lazurio.io/",
        "https://lazurio.io\\@attacker.example/",
        "https://attacker.example\\.lazurio.io/",
        "https://lazurio.io%2eattacker.example/",
        "https://lazurio.io /",
        " https://lazurio.io/",
        "https://lazurio.io/\n",
        "https://lazurio.io:/",
        "https://lazurio.io:99999/",
        "https://lazurio.io:4x/",
        "https://.lazurio.io/",
        "https://a..lazurio.io/",
        "https://github.com/login/../settings",
        "https://github.com/login/%2e%2E/settings",
        "https://[lazurio.io]/",
        "https://lázurio.io/",
    ])
    func anAddressOutsideTheWebViewsOwnFormOpensNowhere(_ address: String) {
        #expect(WebAddress(address) == nil)
        #expect(destinationOf(address) == .blocked)
    }

    @Test func thePortAndTheHostAreReadAsTheWebViewReadsThem() throws {
        let address = try #require(WebAddress("HTTPS://Notes.Lazurio.IO.:8443?x#y"))
        #expect(address.shownHost == "notes.lazurio.io:8443")
        #expect(address.path == "/")
        #expect(WebAddress("https://lazurio.io:443/")?.shownHost == "lazurio.io")
        #expect(WebAddress("http://[::1]:1/")?.shownHost == "[::1]:1")
    }

    @Test(arguments: [
        ("https://dashboard.lazurio.ai/orgs/example", PageName.overview),
        ("https://auth.lazurio.ai/realms/workspace", .signIn(host: "auth.lazurio.ai")),
        ("https://github.com/login", .signIn(host: "github.com")),
        (
            "https://t3code.lazurio-bob.lazurioexampleorganization.lazurio.io/thread/1",
            .service(environment: "Bob", .chat)
        ),
        (
            "https://launchpad.team-one.exampleorganization.lazurio.io/",
            .service(environment: "Team one", .apps)
        ),
        ("https://notes.bob.exampleorganization.lazurio.io/", .module(place: "Bob", name: "Notes")),
        ("https://deals.example-org.lazurio.app/", .module(place: "Example org", name: "Deals")),
        (
            "https://bob.exampleorganization.lazurio.io/oauth2/start",
            .signIn(host: "bob.exampleorganization.lazurio.io")
        ),
        ("https://lazurio.io/", .lazurio),
        ("about:blank", .lazurio),
    ])
    func aPageIsNamedByItsAddress(_ address: String, _ name: PageName) {
        #expect(pageNameOf(address) == name)
    }

    @MainActor @Test func onlyLazurioGivesFiles() {
        let page = "https://notes.bob.exampleorganization.lazurio.io/"
        let foreign = "https://attacker.example/"
        for address in [page, "blob:\(page)1", "data:text/plain,a"] {
            #expect(Downloads.may(address, askedBy: page), "\(address)")
            #expect(!Downloads.may(address, askedBy: foreign), "\(address)")
        }
        for address in [foreign, "blob:\(foreign)1", "blob:null/1", "file:///etc/hosts"] {
            #expect(!Downloads.may(address, askedBy: page), "\(address)")
        }
    }

    @Test func aFailureHasItsReason() {
        func reason(_ code: Int, _ domain: String = NSURLErrorDomain) -> PageFailure {
            pageFailureOf(NSError(domain: domain, code: code))
        }
        #expect(reason(310, kCFErrorDomainCFNetwork as String) == .unreachable)
        #expect(reason(NSURLErrorTimedOut) == .timeout)
        #expect(reason(NSURLErrorServerCertificateUntrusted) == .certificate)
        #expect(reason(NSURLErrorSecureConnectionFailed) == .certificate)
        #expect(reason(NSURLErrorClientCertificateRequired) == .certificate)
        #expect(reason(NSURLErrorCannotFindHost) == .notFound)
        #expect(reason(NSURLErrorHTTPTooManyRedirects) == .redirects)
        #expect(reason(NSURLErrorNetworkConnectionLost) == .connection)
        #expect(reason(NSURLErrorBadURL) == .other)
    }
}
