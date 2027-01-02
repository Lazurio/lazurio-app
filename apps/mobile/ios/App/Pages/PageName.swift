import Foundation

/// What a page is to the app, from its address alone and never from the page.
enum PageName: Equatable {
    case overview
    /// A page where the person signs in; the strip above it names the site that asks for it.
    case signIn(host: String)
    case lazurio
}

func pageNameOf(_ address: String) -> PageName {
    guard let parsed = WebAddress(address), parsed.https else { return .lazurio }
    let name = parsed.host
    if name == lazurioAuthHost || name == gitHubHost { return .signIn(host: parsed.shownHost) }
    if name == overviewHost { return .overview }
    // <environment>.<organization>.lazurio.io is the Environment's own sign-in.
    if name.hasSuffix(".lazurio.io"), name.count(where: { $0 == "." }) == 3 {
        return .signIn(host: parsed.shownHost)
    }
    return .lazurio
}
