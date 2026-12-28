import Foundation

/// One line of the trial's record: a time, numbers and words of this file. There is no place for any
/// other text, so an address, a name or content cannot get in, neither from the app nor from the
/// library, whose lines pass through `init(library:at:)`.
struct TrialEntry: Codable, Equatable, Sendable {
    enum Kind: String, Codable {
        /// The process started because the person opened the app.
        case launched
        /// An earlier process ended, seen at the next start. iOS does not say why.
        case ended
        case left
        case returned
        case networkChanged
        /// The first data from an Environment after something new was sent.
        case answered
        /// The node could not reach an Environment.
        case dialFailed
        /// A connection from before the moment closed.
        case oldClosed
        /// The library's own attempt after a return reached the Environment.
        case reached
        /// The safety net: the attempt failed and the library started the node again.
        case renewed
        case node
        case pageFailed
        case pageProcessGone
    }

    enum Number: String, Codable, CodingKeyRepresentable {
        /// The moment an entry belongs to, by its time.
        case mark
        /// How long after the moment.
        case afterMillis
        case awayMillis
        /// How long the system let the app stand still while it was away.
        case stoodMillis
        /// How long the whole phone slept meanwhile.
        case sleptMillis
        /// NSURLError's or CFNetwork's number.
        case code
        case memoryKb
        case batteryPercent
    }

    enum Word: String, Codable {
        case wifi, mobile, otherNetwork, noNetwork
        case charging
        case oldConnection, newConnection
        case direct, relay, peerRelay, unknownPath
        case starting, needsSignIn, running, failed
        case inFront, inBackground
    }

    /// Milliseconds since 1970, UTC.
    var at: Int64
    var kind: Kind
    var numbers: [Number: Int64] = [:]
    var words: Set<Word> = []

    var mark: Int64? { numbers[.mark] }

    init(at: Int64, _ kind: Kind, _ numbers: [Number: Int64] = [:], _ words: Set<Word> = []) {
        self.at = at
        self.kind = kind
        self.numbers = numbers
        self.words = words
    }

    /// A line another version of the app wrote may be unreadable; it is then left out.
    init?(line: some StringProtocol) {
        guard let entry = try? JSONDecoder().decode(Self.self, from: Data(line.utf8)) else { return nil }
        self = entry
    }

    var line: String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return (try? encoder.encode(self)).map { String(decoding: $0, as: UTF8.self) } ?? ""
    }

    /// What a line of the library says at the time, or nil when it adds nothing to the record.
    init?(library line: LibraryLine, at: Int64) {
        let kind: Kind
        var words: Set<Word> = []
        switch line.kind {
        case "answer":
            kind = .answered
            words = [line.old == true ? .oldConnection : .newConnection]
            switch line.path {
            case "direct": words.insert(.direct)
            case "relay": words.insert(.relay)
            case "peer_relay": words.insert(.peerRelay)
            default: words.insert(.unknownPath)
            }
        case "dial_failed": kind = .dialFailed
        case "closed": kind = .oldClosed
        case "reached": kind = .reached
        case "renewed": kind = .renewed
        default: return nil
        }
        var numbers: [Number: Int64] = [:]
        if let mark = line.mark, mark != 0 {
            numbers = [.mark: mark, .afterMillis: line.ms ?? 0]
        }
        self.init(at: at, kind, numbers, words)
    }
}

/// A line of the library's measurement (helpers/tailnet/mobile_trial.go, trialEvent).
struct LibraryLine: Decodable {
    var kind: String
    var mark: Int64?
    var ms: Int64?
    var old: Bool?
    var path: String?
    var at: Int64?
}
