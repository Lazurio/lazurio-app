import Foundation

/// The trial's record in the app's own storage. It outlives the process and never leaves by itself.
/// Only the measurement's queue uses it.
final class TrialRecord: @unchecked Sendable {
    private static let mostLines = 4000

    private let file: URL
    private let lastByteFile: URL

    init(_ directory: URL) {
        file = directory.appending(path: "record.jsonl")
        lastByteFile = directory.appending(path: "last-byte")
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    func add(_ entry: TrialEntry) {
        let line = Data((entry.line + "\n").utf8)
        if let handle = try? FileHandle(forWritingTo: file) {
            defer { try? handle.close() }
            _ = try? handle.seekToEnd()
            try? handle.write(contentsOf: line)
        } else {
            try? line.write(to: file)
        }
    }

    func entries() -> [TrialEntry] {
        guard let text = try? String(contentsOf: file, encoding: .utf8) else { return [] }
        var lines = text.split(separator: "\n")
        // A night of trials writes a few hundred lines; an old record gives way to the new one.
        if lines.count > Self.mostLines {
            lines = lines.suffix(Self.mostLines / 2)
            try? Data((lines.joined(separator: "\n") + "\n").utf8).write(to: file, options: .atomic)
        }
        return lines.compactMap { TrialEntry(line: $0) }
    }

    /// When the last byte came from an Environment, for the trial of a removed access.
    var lastByte: Int64? {
        get { (try? String(contentsOf: lastByteFile, encoding: .utf8)).flatMap { Int64($0) } }
        set { try? Data((newValue.map(String.init) ?? "").utf8).write(to: lastByteFile, options: .atomic) }
    }
}
