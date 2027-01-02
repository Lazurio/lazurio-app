import SwiftUI

/// The words and the buttons of one of the app's own screens.
struct ScreenText: Equatable {
    enum Action: Equatable {
        case signIn
        /// The person's tap that connects this device, and the same after a try that failed.
        case connect
        case connectAgain
        case openNode(String)
        case startOver(String)
        case tryNetwork(String)
        case tryAgain
        case overview
        case openPlace
        case backToSignIn
    }

    let title: LocalizedStringResource
    var lead: LocalizedStringResource?
    /// More lines below the lead.
    var more: [LocalizedStringResource] = []
    /// Quieter, below the buttons: what to do when it does not help.
    var help: [LocalizedStringResource] = []
    var waits = false
    var first: Action?
    var second: Action?

    init?(_ screen: Screen) {
        switch screen {
        case .none: return nil
        case .loading:
            title = "loading_title"
            waits = true
        case .connecting:
            title = "connecting_title"
            lead = "connecting_lead"
            waits = true
        case .signIn:
            title = "sign_in_title"
            lead = "sign_in_lead"
            first = .signIn
        case .offline:
            title = "offline_title"
            lead = "offline_lead"
            first = .tryAgain
        case .connect(.some, nil):
            title = "connect_title"
            lead = "connect_unreachable"
            first = .connectAgain
        case .connect(let problem, let tailnet):
            title = "connect_title"
            let openNode = tailnet.map(Action.openNode)
            switch problem {
            case nil:
                lead = "connect_lead"
                first = .connect
            case .unreachable:
                lead = "connect_unreachable"
                (first, second) = (.connectAgain, openNode)
            case .refused:
                lead = "connect_refused"
                (first, second) = (.connectAgain, openNode)
            case .notFinished:
                lead = "connect_not_finished"
                (first, second) = (.connectAgain, openNode)
            case .switchedOff:
                lead = "connect_switched_off"
                first = openNode
            }
        case .waitingForEnvironment(let device, let tailnet):
            title = "waiting_title"
            lead = "waiting_lead"
            let personal = device.personal == true
            help =
                personal
                ? ["waiting_first_time_personal", "waiting_still_not_personal"]
                : ["waiting_first_time", "waiting_still_not"]
            // How whoever approves this device knows it.
            if let name = device.name, let code = device.code {
                help += ["device_compare", "device_name \(name)", "device_code \(code)"]
                if let address = device.address { help.append("device_address \(address)") }
            }
            (first, second) = (.tryAgain, .overview)
            if device.accountUnknown == true {
                more.append("device_account_unknown")
                second = .startOver(tailnet)
            }
        case .networkFailed(let reason, let tailnet):
            title = "network_failed_title"
            lead = reason == .key ? "network_failed_key" : "network_failed_stopped"
            (first, second) = (tailnet.map(Action.tryNetwork) ?? .tryAgain, .overview)
        case .pageFailed(let named, let reason):
            let host = breakable(named)
            title = "page_failed_title"
            lead =
                switch reason {
                case .certificate: "page_failed_certificate"
                case .unreachable, .connection: "page_failed_connection"
                case .redirects: "page_failed_redirects"
                case .notFound: "page_failed_not_found"
                case .timeout: "page_failed_timeout"
                case .other: "page_failed_other"
                }
            // The address is for whoever helps.
            help = ["page_failed_still_not", "device_address \(host)"]
            (first, second) = (.tryAgain, .overview)
        case .inBrowser(let named):
            let host = breakable(named)
            title = "in_browser_title"
            lead = "in_browser_lead \(host)"
            (first, second) = (.openPlace, .overview)
        case .signInAtProvider(let named):
            let host = breakable(named)
            title = "sign_in_provider_title \(host)"
            lead = "sign_in_provider_lead"
            first = .backToSignIn
        case .signInElsewhere(let named):
            let host = breakable(named)
            title = "sign_in_provider_title \(host)"
            lead = "sign_in_provider_lead"
            first = .backToSignIn
        }
    }
}

/// The host with a place to break the line after each dot. Without one the system breaks it with a
/// hyphen, which a reader takes for a part of the address.
private func breakable(_ host: String) -> String {
    host.replacing(".", with: ".\u{200B}")
}

extension ScreenText.Action {
    var label: LocalizedStringResource {
        switch self {
        case .signIn: "sign_in_action"
        case .connect: "connect_action"
        case .openNode: "open_node"
        case .startOver: "start_over"
        case .tryAgain, .tryNetwork, .connectAgain, .openPlace: "try_again"
        case .overview: "to_overview"
        case .backToSignIn: "sign_in_provider_back"
        }
    }
}

/// One of the app's own screens, over the page.
struct ScreenView: View {
    let text: ScreenText
    let act: (ScreenText.Action) -> Void

    var body: some View {
        GeometryReader { place in
            ScrollView {
                VStack(spacing: 0) {
                    if text.waits {
                        ProgressView().controlSize(.large).padding(.bottom, 24)
                    }
                    Text(text.title)
                        .font(.title2.weight(.semibold))
                        .foregroundStyle(Color(.ink))
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.isHeader)
                    if let lead = text.lead {
                        Text(lead)
                            .font(.body)
                            .lineSpacing(3)
                            .foregroundStyle(Color(.muted))
                            // Otherwise a text just over one line ends in an ellipsis.
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.top, 12)
                    }
                    ForEach(text.more.indices, id: \.self) { line in
                        Text(text.more[line])
                            .font(.body)
                            .foregroundStyle(Color(.ink))
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.top, line == 0 ? 20 : 6)
                    }
                    if let first = text.first {
                        Button { act(first) } label: { Text(first.label) }
                            .buttonStyle(LazurioButton(main: true))
                            .padding(.top, 24)
                    }
                    if let second = text.second {
                        Button { act(second) } label: { Text(second.label) }
                            .buttonStyle(LazurioButton(main: false))
                            .padding(.top, 12)
                    }
                    ForEach(text.help.indices, id: \.self) { line in
                        Text(text.help[line])
                            .font(.footnote)
                            .foregroundStyle(Color(.muted))
                            .fixedSize(horizontal: false, vertical: true)
                            // The two pieces of advice and what follows them stand apart.
                            .padding(.top, line == 0 ? 28 : line < 3 ? 14 : 4)
                    }
                }
                .multilineTextAlignment(.center)
                .frame(maxWidth: 400)
                .padding(24)
                .frame(maxWidth: .infinity, minHeight: place.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .background(Color(.surface))
    }
}

struct LazurioButton: ButtonStyle {
    let main: Bool
    @Environment(\.accessibilityReduceMotion) private var still

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.medium))
            .foregroundStyle(main ? Color(.onAction) : Color(.ink))
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
            .frame(minWidth: 240, minHeight: 48)
            .background(main ? Color(.action) : .clear, in: .rect(cornerRadius: 12))
            .overlay {
                if !main { RoundedRectangle(cornerRadius: 12).strokeBorder(Color(.line)) }
            }
            .contentShape(.rect(cornerRadius: 12))
            .opacity(configuration.isPressed ? 0.7 : 1)
            .scaleEffect(configuration.isPressed && !still ? 0.97 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}
