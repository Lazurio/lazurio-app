import Testing

@testable import LazurioApp

/// The guard over the questions WebKit asks, in the order it asks them.
struct NavigationGuardTests {
    private let environment = "https://t3code.bob.exampleorganization.lazurio.io/"
    private let foreign = "https://attacker.example/"
    private let auth = "https://auth.lazurio.ai/realms/workspace/auth"
    private let gitHub = "https://github.com/login"

    private func shown(_ address: String) -> NavigationGuard {
        var navigation = NavigationGuard()
        #expect(navigation.asked(address, .main) == nil)
        navigation.started()
        #expect(navigation.shown(address) == .page)
        return navigation
    }

    private func signingIn() -> NavigationGuard {
        var navigation = NavigationGuard()
        #expect(navigation.asked(environment, .main) == nil)
        navigation.started()
        #expect(navigation.asked(auth, .main) == nil)
        #expect(navigation.asked(gitHub, .main) == nil)
        #expect(navigation.shown(gitHub) == .page)
        #expect(navigation.signingIn)
        return navigation
    }

    @Test func aLinkToAnotherSiteGoesToTheBrowser() {
        var navigation = shown(environment)
        #expect(
            navigation.asked("\(foreign)#part", .main)
                == Refusal(address: foreign, signIn: nil, toBrowser: true))
        #expect(navigation.asked("https://user@attacker.example/", .main)?.toBrowser == false)
    }

    @Test func aRedirectToAnotherSiteIsRefusedBeforeItIsSent() {
        var navigation = shown(environment)
        #expect(navigation.asked("\(environment)form", .main) == nil)
        navigation.started()
        #expect(navigation.asked(foreign, .main)?.toBrowser == true)
        // The next question starts a navigation of its own.
        #expect(navigation.asked(gitHub, .main)?.toBrowser == true)
    }

    @Test func aPageOfAnotherSiteThatGotPastIsFoundWhenItIsShown() {
        var navigation = shown(environment)
        #expect(navigation.asked("\(environment)form", .main) == nil)
        navigation.started()
        #expect(navigation.shown(foreign) == .foreign)
        #expect(navigation.shown(foreign) == .foreign)
    }

    @Test func aWholeSignInPassesAndItsEndIsToldOnce() {
        var navigation = signingIn()
        #expect(navigation.asked("https://github.com/session", .main) == nil)
        navigation.started()
        #expect(navigation.asked("https://auth.lazurio.ai/broker", .main) == nil)
        #expect(navigation.asked(environment, .main) == nil)
        #expect(navigation.shown(environment) == .pageAfterSignIn)
        #expect(!navigation.signingIn)
        #expect(navigation.shown(environment) == .page)
    }

    @Test func gitHubNeedsASignInAlsoAfterAnAbandonedOne() {
        var navigation = signingIn()
        #expect(navigation.asked(environment, .main) == nil)
        navigation.started()
        #expect(navigation.shown("\(environment)#later") == .pageAfterSignIn)
        #expect(navigation.asked(gitHub, .main)?.toBrowser == true)
    }

    @Test func theSignInIsNotHandedToAProviderThatRefusesApps() {
        var navigation = signingIn()
        let refusal = navigation.asked("https://accounts.google.com/o/oauth2/auth", .main)
        #expect(refusal?.signIn == .provider)
        #expect(refusal?.toBrowser == false)
    }

    @Test func aFailedPageLoadsAgain() {
        var navigation = NavigationGuard()
        #expect(navigation.asked(environment, .main) == nil)
        navigation.started()
        navigation.failed(environment)
        #expect(navigation.asked(environment, .main) == nil)
        navigation.started()
        #expect(navigation.shown(environment) == .page)
    }

    @Test func aFrameStaysOnLazurio() {
        var navigation = shown(environment)
        #expect(navigation.asked("\(environment)frame", .sub) == nil)
        #expect(navigation.asked(foreign, .sub)?.address == foreign)
    }
}
