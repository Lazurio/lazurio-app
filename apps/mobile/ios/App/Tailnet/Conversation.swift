import Foundation
import SwiftProtobuf

/// One conversation with the tailnet library over four pipes, from its start to its end. It is
/// used from the main thread, where its answers come too; its own threads touch only descriptors.
final class Conversation: Sendable {
    typealias Received = @MainActor @Sendable (Conversation, Lazurio_App_Helper_V1_HelperMessage) -> Void
    typealias Heard = @MainActor @Sendable (Conversation, LibraryEvent) -> Void
    typealias Ended = @MainActor @Sendable (Conversation) -> Void

    private let received: Received
    private let heard: Heard
    private let ended: Ended
    private let toLibrary: Pipe
    private let fromLibrary: Pipe
    private let phone: Pipe
    private let said: Pipe
    private let writer = DispatchQueue(label: "tailnet-writer")
    private let requests: Writer
    private let events: Writer

    /// Nil when the system gives no pipe.
    init?(received: @escaping Received, heard: @escaping Heard, ended: @escaping Ended) {
        var pipes: [Pipe] = []
        while pipes.count < 4 {
            guard let next = Pipe() else {
                pipes.forEach { $0.close() }
                return nil
            }
            pipes.append(next)
        }
        self.received = received
        self.heard = heard
        self.ended = ended
        (toLibrary, fromLibrary, phone, said) = (pipes[0], pipes[1], pipes[2], pipes[3])
        requests = Writer(toLibrary.write)
        events = Writer(phone.write)
    }

    func begin() {
        let (input, output) = (toLibrary.read, fromLibrary.write)
        let (phoneEvents, libraryEvents) = (phone.read, said.write)
        Thread.detachNewThread {
            Thread.current.name = "tailnet"
            _ = LazurioTailnetServe(input, output, phoneEvents, libraryEvents)
            self.writer.async {
                self.requests.close()
                self.events.close()
            }
            DispatchQueue.main.async { self.ended(self) }
        }
        let answers = fromLibrary.read
        Thread.detachNewThread {
            Thread.current.name = "tailnet-reader"
            var reader = DelimitedReader(answers)
            // A message cut off in the middle means that the library ended, which `ended` reports.
            while let bytes = reader.next(),
                let message = try? Lazurio_App_Helper_V1_HelperMessage(serializedBytes: bytes)
            {
                DispatchQueue.main.async { self.received(self, message) }
            }
            Darwin.close(answers)
        }
        let lines = said.read
        Thread.detachNewThread {
            Thread.current.name = "tailnet-events"
            eachLine(of: lines) { line in
                guard let event = try? JSONDecoder().decode(LibraryEvent.self, from: line) else { return }
                DispatchQueue.main.async { self.heard(self, event) }
            }
        }
    }

    func tell(_ event: PhoneEvent) {
        writer.async {
            guard var line = try? JSONEncoder().encode(event) else { return }
            line.append(UInt8(ascii: "\n"))
            self.events.write(line)
        }
    }

    /// Gives the library what it needs to open what it keeps. The Keychain may take its time, so it is
    /// asked here.
    func open(
        _ key: StateKey, hostname: String, earlierNode: String, refused: @escaping @MainActor @Sendable () -> Void
    ) {
        writer.async {
            guard let data = try? key.open(),
                var line = try? JSONEncoder().encode(
                    PhoneEvent(open: .init(key: data, hostname: hostname, earlierNode: earlierNode)))
            else {
                DispatchQueue.main.async(execute: refused)
                return
            }
            line.append(UInt8(ascii: "\n"))
            self.events.write(line)
        }
    }

    /// The end of the requests ends the library's work in order.
    func end() {
        writer.async { self.requests.close() }
    }
}

private struct Pipe {
    let read: Int32
    let write: Int32

    init?() {
        var ends: [Int32] = [-1, -1]
        guard pipe(&ends) == 0 else { return nil }
        (read, write) = (ends[0], ends[1])
        // Writing after the library closed its end is an error to handle, not the end of the app.
        _ = fcntl(write, F_SETNOSIGPIPE, 1)
    }

    func close() {
        Darwin.close(read)
        Darwin.close(write)
    }
}

/// Reads the descriptor to its end, line by line, and closes it.
func eachLine(of descriptor: Int32, _ take: (Data) -> Void) {
    guard let stream = fdopen(descriptor, "r") else {
        Darwin.close(descriptor)
        return
    }
    var line: UnsafeMutablePointer<CChar>?
    var room = 0
    while case let length = getline(&line, &room, stream), length > 0, let start = line {
        take(Data(bytes: start, count: length))
    }
    free(line)
    fclose(stream)
}

/// The app's end of a pipe. Only the conversation's queue uses it.
private final class Writer: @unchecked Sendable {
    private var descriptor: Int32?

    init(_ descriptor: Int32) {
        self.descriptor = descriptor
    }

    func write(_ data: Data) {
        guard let descriptor else { return }
        data.withUnsafeBytes { bytes in
            var rest = bytes[...]
            while !rest.isEmpty {
                let written = Darwin.write(descriptor, UnsafeRawBufferPointer(rebasing: rest).baseAddress, rest.count)
                if written < 0, errno == EINTR { continue }
                // The library closed its end; the conversation's end reports it.
                guard written > 0 else { return }
                rest = rest.dropFirst(written)
            }
        }
    }

    func close() {
        if let descriptor { Darwin.close(descriptor) }
        descriptor = nil
    }
}

/// A message with its length before it, as a varint: protobuf's size-delimited encoding.
func delimited(_ message: Data) -> Data {
    var framed = Data()
    var length = UInt64(message.count)
    while length >= 0x80 {
        framed.append(UInt8(truncatingIfNeeded: length) | 0x80)
        length >>= 7
    }
    framed.append(UInt8(length))
    return framed + message
}

/// Reads such messages from a descriptor.
struct DelimitedReader {
    /// No message of the library comes near this; a longer one would be a broken stream.
    private static let longest = 1 << 20

    private let descriptor: Int32

    init(_ descriptor: Int32) {
        self.descriptor = descriptor
    }

    /// The next whole message, or nil at the end of the stream.
    mutating func next() -> Data? {
        var length = 0
        var shift = 0
        while true {
            guard shift <= 21, let byte = read(1)?.first else { return nil }
            length |= Int(byte & 0x7f) << shift
            if byte & 0x80 == 0 { break }
            shift += 7
        }
        guard length <= Self.longest else { return nil }
        return read(length)
    }

    private func read(_ count: Int) -> Data? {
        var data = Data(count: count)
        var filled = 0
        while filled < count {
            let got = data.withUnsafeMutableBytes {
                Darwin.read(descriptor, $0.baseAddress! + filled, count - filled)
            }
            if got < 0, errno == EINTR { continue }
            guard got > 0 else { return nil }
            filled += got
        }
        return data
    }
}
