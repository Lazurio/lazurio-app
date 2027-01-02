import Testing

@testable import LazurioApp

struct PageSignInTests {
    private static let realm = "https://auth.lazurio.ai/realms/workspace/"
    private let authorization = "\(realm)protocol/openid-connect/auth?client_id=page"
    private let form = "\(realm)login-actions/authenticate?execution=1"
    private let broker = "\(realm)broker/github/login?session_code=1"
    private let signOut = "\(realm)protocol/openid-connect/logout"
    private let page = "https://t3code.bob.exampleorganization.lazurio.io/thread/1"

    @Test func aPageAsksOnceAndGoesOnWhereItWasGoing() {
        var signIn = PageSignIn(began: overviewAddress)
        #expect(signIn.asked(page, byGet: true) == .load)
        #expect(signIn.asked(authorization, byGet: true) == .ask)
        #expect(signIn.goesOn(withForms: false) == authorization)
        // Another site on the same way asks, too, and the session is there already.
        #expect(signIn.asked("\(authorization)&second", byGet: true) == .load)
        signIn.ended()
        #expect(signIn.asked(authorization, byGet: true) == .ask)
    }

    @Test func withoutASessionTheWayStartsAgainWhereItBegan() {
        var signIn = PageSignIn(began: overviewAddress)
        #expect(signIn.asked(page, byGet: true) == .load)
        #expect(signIn.asked("\(page)/form", byGet: false) == .load)
        #expect(signIn.asked(authorization, byGet: true) == .ask)
        #expect(signIn.stopped() == true)
        #expect(signIn.stopped() == false)
        #expect(signIn.began == page)
        // A sign-out at Lazurio Auth would end the next session as well.
        #expect(signIn.asked(signOut, byGet: true) == .load)
        #expect(signIn.asked("https://notes.example/", byGet: true) == .load)
        #expect(signIn.began == page)
    }

    @Test func noFormOfASignInIsForTheWebView() {
        var signIn = PageSignIn(began: overviewAddress)
        for address in [form, broker] {
            #expect(signIn.asked(address, byGet: true) == .signIn)
            #expect(signIn.isForm(address))
        }
        // Lazurio Auth shows its first form where it was asked, also after a hand-over.
        #expect(signIn.asked(authorization, byGet: true) == .ask)
        _ = signIn.goesOn(withForms: false)
        #expect(signIn.isForm(authorization))
        #expect(signIn.asked(broker, byGet: true) == .signIn)
        for address in [page, signOut, "https://auth.lazurio.ai.attacker.example/realms/workspace/broker/"] {
            #expect(!signIn.isForm(address), "\(address)")
        }
    }

    @Test func withoutAHandOverThePagesShowTheirOwnForms() {
        var signIn = PageSignIn(began: overviewAddress)
        #expect(signIn.asked(authorization, byGet: true) == .ask)
        #expect(signIn.goesOn(withForms: true) == authorization)
        for address in [authorization, form, broker, "https://github.com/session"] {
            #expect(signIn.asked(address, byGet: true) == .load)
            #expect(!signIn.isForm(address))
        }
        // The next sign-in may get one.
        #expect(signIn.asked(page, byGet: true) == .load)
        #expect(signIn.asked(authorization, byGet: true) == .ask)
    }

    @Test func anAnswerThatComesTooLateMovesNothing() {
        var signIn = PageSignIn(began: overviewAddress)
        #expect(signIn.asked(authorization, byGet: true) == .ask)
        #expect(signIn.asked(page, byGet: true) == .load)
        #expect(signIn.stopped() == false)
        #expect(signIn.goesOn(withForms: false) == nil)
    }
}
