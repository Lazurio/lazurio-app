import SwiftUI

/// The app with the trial's measurement around it. Everything of the trial is in this folder and in
/// helpers/tailnet/mobile_trial*.go; the real app will have an entry of its own.
@main
struct TrialApp: App {
    @State private var trial: TrialMeasurement
    @State private var model: AppModel

    init() {
        // A library that writes to a pipe nobody reads any more gets an error, not a signal.
        signal(SIGPIPE, SIG_IGN)
        #if DEBUG
            LostSocket.follow()
        #endif
        let data = Self.privateFolder()
        let trial = TrialMeasurement(TrialRecord(data.appending(path: "trial", directoryHint: .isDirectory)))
        let version = Bundle.main.object(forInfoDictionaryKey: "LazurioVersion") as? String ?? "0"
        _trial = State(initialValue: trial)
        _model = State(
            initialValue: AppModel(
                events: trial, data: data, keyService: "io.lazurio.app.trial.tailnet", version: version))
    }

    var body: some Scene {
        WindowGroup {
            if Self.testing { Color.clear } else { TrialWindow(model: model, trial: trial) }
        }
    }

    /// Unit tests run inside the app, which must not join any network meanwhile.
    private static var testing: Bool {
        #if DEBUG
            ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
        #else
            false
        #endif
    }

    /// The node's sealed state, the last page and the record, which no backup takes along (docs/adr/0010, point 3).
    private static func privateFolder() -> URL {
        var folder = URL.applicationSupportDirectory.appending(path: "private", directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? folder.setResourceValues(values)
        return folder
    }
}

private struct TrialWindow: View {
    let model: AppModel
    let trial: TrialMeasurement
    @Environment(\.scenePhase) private var phase
    @State private var result: String?

    /// The system's own name of the app's one window.
    private static var window: String {
        UIApplication.shared.connectedScenes.first?.session.persistentIdentifier ?? ""
    }

    var body: some View {
        MainView(model: model) {
            StripButton(label: "Výsledek zkoušky", symbol: "chart.bar.xaxis") {
                trial.read { result = $0 }
            }
        }
        .sheet(isPresented: Binding { result != nil } set: { if !$0 { result = nil } }) {
            TrialView(text: result ?? "")
        }
        .onChange(of: phase, initial: true) {
            if phase == .active { model.join(in: Self.window) }
        }
    }
}
