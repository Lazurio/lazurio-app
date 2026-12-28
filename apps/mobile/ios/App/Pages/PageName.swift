import Foundation

/// The Environment's own services, by the first label of their host.
enum Service: String {
    case apps = "launchpad"
    case chat = "t3code"
    case automations = "mausbot"
}

/// What the strip above the page says, from the page's address alone and never from the page.
enum PageName: Equatable {
    case overview
    /// A page where the person signs in; the strip names the site that asks for the sign-in.
    case signIn(host: String)
    /// A service of an Environment.
    case service(environment: String, Service)
    /// A module's application, in an Environment or in production.
    case module(place: String, name: String)
    case lazurio
}

private func capitalised(_ label: some StringProtocol) -> String {
    let words = label.replacingOccurrences(of: "-", with: " ").trimmingCharacters(in: .whitespaces)
    guard let first = words.first else { return String(label) }
    return first.uppercased() + words.dropFirst()
}

/// An Environment's name without the leading part its Organization's name starts with:
/// `lazurio-bob` of `lazurioexampleorganization` is Bob (apps/desktop/src/shared/environmentName.ts).
func environmentName(_ environment: String, of organization: String) -> String {
    let parts = environment.split(separator: "-", omittingEmptySubsequences: false)
    let cut = stride(from: parts.count - 1, to: 0, by: -1).first {
        organization.hasPrefix(parts.prefix($0).joined())
    }
    return capitalised(parts.dropFirst(cut ?? 0).joined(separator: "-"))
}

func pageNameOf(_ address: String) -> PageName {
    guard let parsed = WebAddress(address), parsed.https else { return .lazurio }
    let name = parsed.host
    if name == lazurioAuthHost || name == gitHubHost { return .signIn(host: parsed.shownHost) }
    if name == overviewHost { return .overview }
    let labels = name.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
    if name.hasSuffix(".lazurio.app"), labels.count == 4 {
        return .module(place: capitalised(labels[1]), name: capitalised(labels[0]))
    }
    guard name.hasSuffix(".lazurio.io") else { return .lazurio }
    // <environment>.<organization>.lazurio.io is the Environment's own sign-in.
    if labels.count == 4 { return .signIn(host: parsed.shownHost) }
    guard labels.count == 5 else { return .lazurio }
    let environment = environmentName(labels[1], of: labels[2])
    if let service = Service(rawValue: labels[0]) {
        return .service(environment: environment, service)
    }
    return .module(place: environment, name: capitalised(labels[0]))
}
