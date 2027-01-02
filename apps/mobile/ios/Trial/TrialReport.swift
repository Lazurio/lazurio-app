import UIKit

/// The phone and the versions the trial ran on.
struct TrialDevice: Equatable, Sendable {
    var model: String
    var system: String
    var app: String
    /// How many packets the tailnet library may hold (library/mem_ios.go).
    var buffers: Int

    @MainActor
    static func current() -> TrialDevice {
        var info = utsname()
        uname(&info)
        let machine = withUnsafeBytes(of: &info.machine) {
            String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self)
        }
        let simulated = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"]
        return TrialDevice(
            model: simulated.map { "\($0) (simulátor)" } ?? machine,
            system: "\(UIDevice.current.systemName) \(UIDevice.current.systemVersion)",
            app: Bundle.main.object(forInfoDictionaryKey: "LazurioVersion") as? String ?? "",
            buffers: Int(LazurioTailnetPacketBuffers()))
    }
}

/// The trial's result as a text a person reads and shares. All times are UTC. The Android app writes
/// the same lines (android/app/src/trial), so the results of both can be compared.
struct TrialReport: Sendable {
    private static let mostLines = 40

    let device: TrialDevice
    let entries: [TrialEntry]
    let lastByte: Int64?

    func text() -> String {
        [
            head,
            summary,
            section("Návraty do App", moments(.returned).map(returned)),
            section("Spuštění App", moments(.launched).map(launched)),
            section("Změny sítě", all(.networkChanged).map(network)),
            section("Konce předchozích běhů App", all(.ended).map(ended)),
            section("Paměť a baterie při odchodu a návratu", rests),
            section("Uzel v síti", all(.node).map(node)),
            failures,
        ].compactMap(\.self).joined(separator: "\n\n")
    }

    private var head: String {
        """
        Výsledek zkoušky Lazurio App
        Zařízení: \(plain(device.model))
        Systém: \(plain(device.system))
        App: \(plain(device.app))
        Zásobníky paketů: \(device.buffers)
        Všechny časy jsou v UTC.
        """
    }

    private var summary: String {
        let returns = moments(.returned)
        let times = returns.compactMap { first($0)?.numbers[.afterMillis] }.sorted()
        let measured =
            times.isEmpty
            ? "První data po návratu: zatím nic nenaměřeno"
            : "První data po návratu: \(times.count)×, medián \(seconds(times[times.count / 2])), nejdéle \(seconds(times.last!))"
        let byte = lastByte.map { stamp($0, "yyyy-MM-dd HH:mm:ss.SSS") } ?? "zatím žádný"
        return """
            \(measured)
            Pojistka zasáhla: \(all(.renewed).count)×
            Poslední přijatý bajt z Prostředí: \(byte)
            """
    }

    private func section(_ title: String, _ lines: [String]) -> String? {
        guard !lines.isEmpty else { return nil }
        let left = lines.count - Self.mostLines
        let note = left > 0 ? ["(starších záznamů: \(left))"] : []
        return ([title] + note + lines.suffix(Self.mostLines).map { "• \($0)" }).joined(separator: "\n")
    }

    private func all(_ kind: TrialEntry.Kind) -> [TrialEntry] { entries.filter { $0.kind == kind } }

    private func moments(_ kind: TrialEntry.Kind) -> [TrialEntry] {
        entries.filter { $0.kind == kind && $0.mark != nil }
    }

    private func of(_ moment: TrialEntry, _ kind: TrialEntry.Kind) -> [TrialEntry] {
        entries.filter { $0.kind == kind && $0.mark == moment.mark }
    }

    private func answers(of moment: TrialEntry) -> [TrialEntry] {
        of(moment, .answered).sorted { ($0.numbers[.afterMillis] ?? 0) < ($1.numbers[.afterMillis] ?? 0) }
    }

    private func first(_ moment: TrialEntry) -> TrialEntry? { answers(of: moment).first }

    /// When the first data came after the moment, on which connection and which way.
    private func answersText(_ moment: TrialEntry) -> String {
        let parts = answers(of: moment).map {
            let connection = $0.words.contains(.oldConnection) ? "staré spojení" : "nové spojení"
            return "\(after($0)) (\(connection), \(path($0)))"
        }
        var texts = [parts.isEmpty ? "bez nových dat" : "první data za " + parts.joined(separator: ", ")]
        let failed = of(moment, .dialFailed).count
        let closed = of(moment, .oldClosed).count
        if failed > 0 { texts.append("nepodařená spojení: \(failed)") }
        if closed > 0 { texts.append("zavřená stará spojení: \(closed)") }
        return texts.joined(separator: "; ")
    }

    private func path(_ entry: TrialEntry) -> String {
        if entry.words.contains(.direct) { return "přímo" }
        if entry.words.contains(.relay) || entry.words.contains(.peerRelay) { return "přes přeposílání" }
        return "cesta neznámá"
    }

    private func after(_ entry: TrialEntry) -> String { seconds(entry.numbers[.afterMillis] ?? 0) }

    private func returned(_ entry: TrialEntry) -> String {
        let away = duration(entry.numbers[.awayMillis] ?? 0)
        let stood = duration(entry.numbers[.stoodMillis] ?? 0)
        let slept = duration(entry.numbers[.sleptMillis] ?? 0)
        return "\(stamp(entry)), pryč \(away), z toho App stála \(stood), spánek telefonu \(slept), "
            + "\(networkOf(entry)): \(answersText(entry))\(safetyNet(entry))"
    }

    /// What the app's own attempt after the return found.
    private func safetyNet(_ entry: TrialEntry) -> String {
        let reached = of(entry, .reached).first.map(after)
        guard let renewed = of(entry, .renewed).first.map(after) else {
            return reached.map { "; vlastní pokus App: spojení za \($0)" } ?? ""
        }
        return "; POJISTKA: uzel spuštěn znovu za \(renewed), "
            + (reached.map { "spojení za \($0)" } ?? "spojení ani potom")
    }

    private func launched(_ entry: TrialEntry) -> String {
        let away = entry.numbers[.awayMillis].map { ", od odchodu \(duration($0))" } ?? ""
        return "\(stamp(entry))\(away), \(networkOf(entry)): \(answersText(entry))"
    }

    private func network(_ entry: TrialEntry) -> String {
        "\(stamp(entry)), \(networkOf(entry))" + (entry.mark == nil ? "" : ": \(answersText(entry))")
    }

    private func networkOf(_ entry: TrialEntry) -> String {
        if entry.words.contains(.wifi) { return "Wi-Fi" }
        if entry.words.contains(.mobile) { return "mobilní data" }
        return entry.words.contains(.otherNetwork) ? "jiná síť" : "bez sítě"
    }

    private func ended(_ entry: TrialEntry) -> String {
        let place =
            entry.words.contains(.inBackground)
            ? "skončila na pozadí (ukončil ji systém, nebo člověk)"
            : "skončila v popředí (pád, nebo ji ukončil člověk)"
        return "zjištěno \(stamp(entry)): \(place)"
    }

    /// Each departure with the return or the launch that followed.
    private var rests: [String] {
        var lines: [String] = []
        var left: TrialEntry?
        for entry in entries {
            switch entry.kind {
            case .left: left = entry
            case .returned, .launched:
                if let left { lines.append("\(stamp(left)): \(rest(left, entry))") }
                left = nil
            default: break
            }
        }
        return lines
    }

    private func rest(_ left: TrialEntry, _ back: TrialEntry) -> String {
        let percent =
            if let before = left.numbers[.batteryPercent], let after = back.numbers[.batteryPercent] {
                "baterie \(before) % → \(after) %"
            } else {
                "baterie neznámá"
            }
        let charging = left.words.contains(.charging) || back.words.contains(.charging) ? ", nabíjení" : ""
        return "paměť \(megabytes(left)) → \(megabytes(back)), \(percent)\(charging)"
    }

    private func megabytes(_ entry: TrialEntry) -> String { "\((entry.numbers[.memoryKb] ?? 0) / 1024) MB" }

    private func node(_ entry: TrialEntry) -> String {
        let state =
            if entry.words.contains(.running) {
                "připojený"
            } else if entry.words.contains(.needsSignIn) {
                "čeká na přihlášení"
            } else if entry.words.contains(.failed) {
                "selhal"
            } else {
                "startuje"
            }
        return "\(stamp(entry)), \(state)"
    }

    private var failures: String {
        let pages = all(.pageFailed)
        let codes = Dictionary(grouping: pages) { $0.numbers[.code] ?? 0 }.sorted { $0.key < $1.key }
            .map { "kód \($0.key): \($0.value.count)×" }.joined(separator: ", ")
        return """
            Selhání
            • nepodařená spojení s Prostředím: \(all(.dialFailed).count)
            • nenačtené stránky: \(pages.count)\(pages.isEmpty ? "" : " (\(codes))")
            • konce procesu stránky: \(all(.pageProcessGone).count)
            """
    }

    private func stamp(_ entry: TrialEntry) -> String { stamp(entry.at, "d. M. HH:mm:ss") }

    private func stamp(_ at: Int64, _ format: String) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = .gmt
        formatter.dateFormat = format
        return formatter.string(from: Date(timeIntervalSince1970: Double(at) / 1000))
    }

    /// Only what the name of a model or a version is made of passes.
    private func plain(_ text: String) -> String {
        String(String.UnicodeScalarView(text.unicodeScalars.filter {
            CharacterSet.letters.contains($0) || CharacterSet.decimalDigits.contains($0) || " ._()+,-".unicodeScalars.contains($0)
        }).prefix(60))
    }
}

func seconds(_ millis: Int64) -> String {
    String(format: "%.1f s", locale: Locale(identifier: "cs"), Double(millis) / 1000)
}

func duration(_ millis: Int64) -> String {
    let all = millis / 1000
    let (hours, minutes, seconds) = (all / 3600, all / 60 % 60, all % 60)
    if hours > 0 { return "\(hours) h \(minutes) min" }
    return minutes > 0 ? "\(minutes) min \(seconds) s" : "\(seconds) s"
}
