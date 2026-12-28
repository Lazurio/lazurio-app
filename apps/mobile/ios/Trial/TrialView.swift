import SwiftUI

/// „Výsledek zkoušky“: the record as a text, and a button that shares the same text. The trial is for
/// a few people of one team, so this screen is only in Czech.
struct TrialView: View {
    let text: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                Text(verbatim: text)
                    .font(.footnote)
                    .lineSpacing(3)
                    .foregroundStyle(Color(.ink))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(16)
            }
            .background(Color(.surface))
            .safeAreaInset(edge: .bottom) {
                ShareLink(item: text) { Text(verbatim: "Sdílet") }
                    .buttonStyle(LazurioButton(main: true))
                    .padding(16)
                    .frame(maxWidth: .infinity)
                    .background(Color(.surface))
            }
            .navigationTitle(Text(verbatim: "Výsledek zkoušky"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { dismiss() } label: { Text(verbatim: "Zavřít") }
                }
            }
        }
        .environment(\.locale, Locale(identifier: "cs"))
    }
}
