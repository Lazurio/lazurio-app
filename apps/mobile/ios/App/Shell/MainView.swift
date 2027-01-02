import SwiftUI

/// The app's one window: the page, and during a sign-in a strip above it that names the site.
struct MainView: View {
    let model: AppModel

    private var screen: Screen { model.screen }

    var body: some View {
        VStack(spacing: 0) {
            if screen != .signIn, case .signIn(let host) = pageNameOf(model.page?.address ?? overviewAddress) {
                strip(host)
                Color(.line).frame(height: 1)
            }
            ZStack {
                if let page = model.page {
                    PagePlace(page: page)
                        // The page below a screen is neither read aloud nor reached.
                        .accessibilityHidden(screen != .none)
                        .allowsHitTesting(screen == .none)
                }
                if let text = ScreenText(screen) { ScreenView(text: text, act: act) }
            }
            .overlay(alignment: .top) { offline }
            .overlay(alignment: .bottom) { notice }
        }
        // A keyboard's way back, for an iPad and a Mac. A finger comes from the left edge (PagePlace).
        .background {
            Button("back") { back() }
                .keyboardShortcut("[", modifiers: .command)
                .opacity(0)
                .accessibilityHidden(true)
        }
        // The page makes room for the keyboard itself, as in a browser.
        .ignoresSafeArea(.keyboard)
        .background(Color(.surface))
        .fileMover(isPresented: isOffering, file: model.offered) { model.placed($0) } onCancellation: {
            model.placed(nil)
        }
        .alert("integration_interrupted_title", isPresented: isInterrupted) {
            Button("ok") {}
        } message: {
            Text("integration_interrupted_lead")
        }
    }

    private var isInterrupted: Binding<Bool> {
        Binding { model.interrupted } set: { model.interrupted = $0 }
    }

    private var isOffering: Binding<Bool> {
        Binding { model.offered != nil } set: { _ in }
    }

    private func back() {
        if screen == .none, model.page?.canGoBack == true { model.page?.goBack() }
    }

    private func strip(_ host: String) -> some View {
        HStack(spacing: 0) {
            if model.page?.canGoBack == true, screen == .none {
                StripButton(label: "back", symbol: "chevron.backward") { back() }
            }
            Text("page_sign_in \(host)")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Color(.ink))
                .lineLimit(1)
                // The end of a sign-in's host is what tells it from another.
                .truncationMode(.middle)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.leading, model.page?.canGoBack == true && screen == .none ? 0 : 16)
        }
        .frame(minHeight: 48)
        // A larger text must not push the page away; its host is read aloud in full.
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
        .padding(.trailing, 16)
    }

    @ViewBuilder private var offline: some View {
        if screen == .none, !model.network.online {
            Text("offline_short")
                .font(.subheadline)
                .foregroundStyle(Color(.attention))
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(Color(.surface), in: .capsule)
                .overlay { Capsule().strokeBorder(Color(.line)) }
                .padding(8)
                .allowsHitTesting(false)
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
        case .connect, .connectAgain: model.connect()
        case .openNode(let tailnet): model.openNode(tailnet)
        case .startOver(let tailnet): model.startOver(tailnet)
        case .tryNetwork(let tailnet): model.tryAgain(tailnet)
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

extension Notice {
    var text: LocalizedStringResource {
        switch self {
        case .downloadStarted: "download_started"
        case .downloadDone: "download_done"
        case .downloadFailed: "download_failed"
        case .browserMissing: "browser_missing"
        case .joined(let tailnet): "network_joined \(tailnet)"
        }
    }
}
