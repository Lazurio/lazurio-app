import SwiftUI

/// The app's one window: a narrow strip that says where the person is, and the page below it. The
/// strip is the trial's: it leads to the result, which is its `extra` (docs/adr/0010, point 4).
struct MainView<Extra: View>: View {
    let model: AppModel
    @ViewBuilder let extra: Extra

    private var screen: Screen { model.screen }

    var body: some View {
        VStack(spacing: 0) {
            strip
            Color(.line).frame(height: 1)
            ZStack {
                if let page = model.page {
                    PagePlace(page: page)
                        // The page below a screen is neither read aloud nor reached.
                        .accessibilityHidden(screen != .none)
                        .allowsHitTesting(screen == .none)
                }
                if let text = ScreenText(screen) { ScreenView(text: text, act: act) }
            }
            .overlay(alignment: .bottom) { notice }
        }
        // The page makes room for the keyboard itself, as in a browser.
        .ignoresSafeArea(.keyboard)
        .background(Color(.surface))
        .fileMover(isPresented: isOffering, file: model.offered) { model.placed($0) } onCancellation: {
            model.placed(nil)
        }
    }

    private var isOffering: Binding<Bool> {
        Binding { model.offered != nil } set: { _ in }
    }

    private var strip: some View {
        HStack(spacing: 0) {
            if model.page?.canGoBack == true, screen == .none {
                StripButton(label: "back", symbol: "chevron.backward") { model.page?.goBack() }
            }
            Text(name)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Color(.ink))
                .lineLimit(1)
                // The end of a sign-in's host is what tells it from another.
                .truncationMode(.middle)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.leading, model.page?.canGoBack == true && screen == .none ? 0 : 16)
            if screen == .none, !model.network.online {
                Text("offline_short")
                    .font(.subheadline)
                    .foregroundStyle(Color(.attention))
                    .padding(.horizontal, 12)
            }
            extra
        }
        .frame(minHeight: 48)
        // A larger text must not push the page away; its host is read aloud in full.
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
        .padding(.trailing, 4)
    }

    private var name: LocalizedStringResource {
        switch pageNameOf(model.page?.address ?? overviewAddress) {
        case .overview: "page_overview"
        case .lazurio: "page_lazurio"
        case .signIn(let host): "page_sign_in \(host)"
        case .module(let place, let name): "page_of \(place) \(name)"
        case .service(let environment, let service):
            "page_of \(environment) \(String(localized: service.name))"
        }
    }

    @ViewBuilder private var notice: some View {
        if let text = model.notice?.text {
            Text(text)
                .font(.subheadline)
                .foregroundStyle(Color(.surface))
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .background(Color(.ink), in: .rect(cornerRadius: 12))
                .padding(16)
                .allowsHitTesting(false)
                .onAppear { AccessibilityNotification.Announcement(String(localized: text)).post() }
        }
    }

    private func act(_ action: ScreenText.Action) {
        switch action {
        case .signIn: model.openSignIn()
        case .tryAgain: model.retry()
        case .overview: model.page?.open(overviewAddress)
        case .openPlace: model.page?.openPlace()
        case .backToSignIn: model.page?.backToSignIn()
        }
    }
}

struct StripButton: View {
    let label: LocalizedStringResource
    let symbol: String
    let act: () -> Void

    var body: some View {
        Button(action: act) {
            Image(systemName: symbol)
                .font(.body.weight(.medium))
                .foregroundStyle(Color(.muted))
                .frame(width: 48, height: 48)
                .contentShape(.rect)
        }
        .accessibilityLabel(Text(label))
    }
}

extension Service {
    var name: LocalizedStringResource {
        switch self {
        case .apps: "service_apps"
        case .chat: "service_chat"
        case .automations: "service_automations"
        }
    }
}

extension Notice {
    var text: LocalizedStringResource {
        switch self {
        case .downloadStarted: "download_started"
        case .downloadDone: "download_done"
        case .downloadFailed: "download_failed"
        case .browserMissing: "browser_missing"
        }
    }
}
