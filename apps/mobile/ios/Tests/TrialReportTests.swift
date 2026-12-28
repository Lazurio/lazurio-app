import Foundation
import Testing

@testable import LazurioApp

struct TrialReportTests {
    private let device = TrialDevice(model: "iPhone17,1", system: "iOS 26.5", app: "0.1.0-trial.7", buffers: 4096)

    // 2026-12-27 10:00:00 UTC
    private let ten: Int64 = 1_798_365_600_000

    private func answered(_ mark: Int64, _ after: Int64, _ words: Set<TrialEntry.Word>) -> TrialEntry {
        TrialEntry(at: mark + after, .answered, [.mark: mark, .afterMillis: after], words)
    }

    private func text(_ entries: [TrialEntry], lastByte: Int64? = nil) -> String {
        TrialReport(device: device, entries: entries, lastByte: lastByte).text()
    }

    private func left() -> TrialEntry {
        TrialEntry(at: ten, .left, [.memoryKb: 204_800, .batteryPercent: 80], [.wifi])
    }

    private func returned(_ mark: Int64) -> TrialEntry {
        TrialEntry(
            at: mark, .returned,
            [
                .mark: mark, .awayMillis: 900_000, .stoodMillis: 870_000, .sleptMillis: 840_000,
                .memoryKb: 102_400, .batteryPercent: 79,
            ], [.mobile])
    }

    @Test func aReturnSaysHowLongTheAppWasAwayAndWhenTheFirstDataCame() {
        let mark = ten + 900_000
        let text = text(
            [
                left(), returned(mark),
                answered(mark, 2_400, [.oldConnection, .relay]),
                answered(mark, 840, [.newConnection, .direct]),
                TrialEntry(at: mark + 9, .dialFailed, [.mark: mark]),
                TrialEntry(at: mark + 10, .oldClosed, [.mark: mark]),
                TrialEntry(at: mark + 900, .reached, [.mark: mark, .afterMillis: 900]),
            ], lastByte: mark + 2_400)
        #expect(
            text.contains(
                "27. 12. 10:15:00, pryč 15 min 0 s, z toho App stála 14 min 30 s, spánek telefonu 14 min 0 s, "
                    + "mobilní data: první data za 0,8 s (nové spojení, přímo), 2,4 s (staré spojení, přes "
                    + "přeposílání); nepodařená spojení: 1; zavřená stará spojení: 1; "
                    + "vlastní pokus App: spojení za 0,9 s"), "\(text)")
        #expect(text.contains("1×, medián 0,8 s, nejdéle 0,8 s"), "\(text)")
        #expect(text.contains("Pojistka zasáhla: 0×"), "\(text)")
        #expect(text.contains("Poslední přijatý bajt z Prostředí: 2026-12-27 10:15:02.400"), "\(text)")
        #expect(text.contains("paměť 200 MB → 100 MB, baterie 80 % → 79 %"), "\(text)")
        #expect(text.contains("Zásobníky paketů: 4096"), "\(text)")
    }

    @Test func theSafetyNetIsSeen() {
        let renewed = TrialEntry(at: ten + 10_100, .renewed, [.mark: ten, .afterMillis: 10_100])
        let reached = TrialEntry(at: ten + 13_000, .reached, [.mark: ten, .afterMillis: 13_000])
        let healed = text([returned(ten), renewed, reached])
        #expect(healed.contains("POJISTKA: uzel spuštěn znovu za 10,1 s, spojení za 13,0 s"), "\(healed)")
        #expect(healed.contains("Pojistka zasáhla: 1×"), "\(healed)")
        #expect(text([returned(ten), renewed]).contains("za 10,1 s, spojení ani potom"))
    }

    @Test func aReturnWithoutNewDataSaysSo() {
        let text = text([TrialEntry(at: ten, .returned, [.mark: ten])])
        #expect(text.contains("bez sítě: bez nových dat"), "\(text)")
        #expect(text.contains("zatím nic nenaměřeno"), "\(text)")
        #expect(text.contains("Prostředí: zatím žádný"), "\(text)")
    }

    @Test func anEntrySurvivesItsLine() {
        let entry = TrialEntry(at: ten, .left, [.batteryPercent: 5], [.wifi, .charging])
        #expect(TrialEntry(line: entry.line) == entry)
        #expect(TrialEntry(line: entry.line.dropLast(5)) == nil)
        #expect(TrialEntry(line: entry.line.replacing("wifi", with: "attacker.example")) == nil)
    }

    @Test func theRecordOutlivesTheProcess() {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let record = TrialRecord(folder)
        #expect(record.entries().isEmpty)
        #expect(record.lastByte == nil)
        record.add(left())
        record.add(returned(ten + 900_000))
        record.lastByte = ten
        #expect(TrialRecord(folder).entries() == [left(), returned(ten + 900_000)])
        #expect(TrialRecord(folder).lastByte == ten)
    }

    /// The library's lines and the record's file cannot carry any text into the shared report.
    @Test func noAddressNameOrLinkGetsIntoTheReport() throws {
        let secrets = [
            "t3code.bob.exampleorganization.lazurio.io",
            "https://headscale.exampleorganization.lazurio.io/register/abc123",
            "100.64.0.7",
            "fd7a:115c:a1e0::1",
            "someone@attacker.example",
        ]
        var entries = [returned(ten)]
        for secret in secrets {
            for object: [String: Any] in [
                ["kind": "answer", "mark": ten, "ms": 12, "path": secret, "address": secret],
                ["kind": secret],
                ["kind": "dial_failed", "error": secret],
                ["kind": "renewed", "mark": ten, "ms": 12, "host": secret],
            ] {
                let data = try JSONSerialization.data(withJSONObject: object)
                let line = try JSONDecoder().decode(LibraryLine.self, from: data)
                if let entry = TrialEntry(library: line, at: ten) { entries.append(entry) }
            }
        }
        #expect(entries.count == 16)
        entries = entries.compactMap { TrialEntry(line: $0.line) }
        let text = text(entries, lastByte: ten)
        for secret in secrets { #expect(!text.contains(secret)) }
        #expect(!text.contains("lazurio.io"))
        #expect(text.firstMatch(of: /\d+\.\d+\.\d+\.\d+/) == nil)
        // Even a model that is a link loses what makes it one.
        for secret in secrets {
            let named = TrialDevice(model: secret, system: secret, app: secret, buffers: 1)
            let text = TrialReport(device: named, entries: entries, lastByte: ten).text()
            for part in ["://", "@", "::"] { #expect(!text.contains(part)) }
        }
    }
}
