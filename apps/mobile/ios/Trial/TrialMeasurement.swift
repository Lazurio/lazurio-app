import UIKit

/// Writes down what the app and the library tell, each with its time.
@MainActor
final class TrialMeasurement: AppEvents {
    private let record: TrialRecord
    // One queue, so that the entries keep their order and the app never waits for the record.
    private let writer = DispatchQueue(label: "trial")
    private let rest = Rest()
    private var launch: Int64 = 0
    /// The return the app's own attempt belongs to.
    private var lastReturn: Int64?

    init(_ record: TrialRecord) {
        self.record = record
    }

    func launching() {
        launch = now()
        observeLibrary()
        LazurioTrialMark(launch)
        UIDevice.current.isBatteryMonitoringEnabled = true
    }

    func launched(_ kind: NetworkKind) {
        let (at, numbers, words) = (launch, state(), words(kind))
        writer.async { [record] in
            let before = record.entries()
            let last = before.last { [.launched, .left, .returned].contains($0.kind) }
            if let last {
                record.add(TrialEntry(at: at, .ended, [:], [last.kind == .left ? .inBackground : .inFront]))
            }
            var numbers = numbers
            numbers[.mark] = at
            if let last, last.kind == .left { numbers[.awayMillis] = at - last.at }
            record.add(TrialEntry(at: at, .launched, numbers, words))
        }
    }

    func leftFront(_ kind: NetworkKind) {
        note(.left, state(), words(kind))
        rest.begin()
    }

    func returnedToFront(awayMillis: Int64, _ kind: NetworkKind) {
        // First of all: the measurement starts at the return, not after the app's own work.
        let at = now()
        LazurioTrialMark(at)
        lastReturn = at
        let (stood, slept) = rest.end()
        var numbers = state()
        numbers[.mark] = at
        numbers[.awayMillis] = awayMillis
        numbers[.stoodMillis] = stood
        numbers[.sleptMillis] = slept
        note(.returned, numbers, words(kind), at: at)
    }

    func networkChanged(_ kind: NetworkKind, inFront: Bool) {
        let at = now()
        if inFront, kind != .none {
            LazurioTrialMark(at)
            note(.networkChanged, [.mark: at], words(kind), at: at)
        } else {
            note(.networkChanged, [:], words(kind), at: at)
        }
    }

    func nodeChanged(_ status: NodeStatus) {
        let word: TrialEntry.Word =
            switch status {
            case .starting: .starting
            case .needsSignIn: .needsSignIn
            case .running: .running
            case .failed: .failed
            }
        note(.node, [:], [word])
    }

    func reachedAfterReturn() { noteSinceReturn(.reached) }

    func nodeRenewed() { noteSinceReturn(.renewed) }

    func pageFailed(_ code: Int) { note(.pageFailed, [.code: Int64(code)]) }

    func pageProcessGone() { note(.pageProcessGone) }

    /// Gives the result as a text a person reads and shares.
    func read(_ done: @escaping @MainActor @Sendable (String) -> Void) {
        let device = TrialDevice.current()
        writer.async { [record] in
            let text = TrialReport(device: device, entries: record.entries(), lastByte: record.lastByte).text()
            DispatchQueue.main.async { done(text) }
        }
    }

    private func now() -> Int64 { Int64(Date.now.timeIntervalSince1970 * 1000) }

    private func note(
        _ kind: TrialEntry.Kind, _ numbers: [TrialEntry.Number: Int64] = [:],
        _ words: Set<TrialEntry.Word> = [], at: Int64? = nil
    ) {
        let entry = TrialEntry(at: at ?? now(), kind, numbers, words)
        writer.async { [record] in record.add(entry) }
    }

    private func noteSinceReturn(_ kind: TrialEntry.Kind) {
        guard let lastReturn else { return }
        let at = now()
        note(kind, [.mark: lastReturn, .afterMillis: at - lastReturn], at: at)
    }

    private func observeLibrary() {
        var ends: [Int32] = [-1, -1]
        guard pipe(&ends) == 0 else { return }
        LazurioTrialObserve(ends[1])
        let lines = FileHandle(fileDescriptor: ends[0], closeOnDealloc: true)
        let (record, writer) = (record, writer)
        Thread.detachNewThread {
            Thread.current.name = "trial-reader"
            var rest = Data()
            while case let data = lines.availableData, !data.isEmpty {
                let at = Int64(Date.now.timeIntervalSince1970 * 1000)
                rest.append(data)
                while let end = rest.firstIndex(of: UInt8(ascii: "\n")) {
                    let line = try? JSONDecoder().decode(LibraryLine.self, from: rest[rest.startIndex..<end])
                    rest = Data(rest[rest.index(after: end)...])
                    guard let line else { continue }
                    writer.async {
                        if line.kind == "last_byte" {
                            record.lastByte = line.at
                        } else if let entry = TrialEntry(library: line, at: at) {
                            record.add(entry)
                        }
                    }
                }
            }
        }
    }

    /// The app's memory without the page's own process, and the battery where the device has one.
    private func state() -> [TrialEntry.Number: Int64] {
        var numbers: [TrialEntry.Number: Int64] = [:]
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let read = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        if read == KERN_SUCCESS { numbers[.memoryKb] = Int64(info.phys_footprint / 1024) }
        let level = UIDevice.current.batteryLevel
        if level >= 0 { numbers[.batteryPercent] = Int64((level * 100).rounded()) }
        return numbers
    }

    private func words(_ kind: NetworkKind) -> Set<TrialEntry.Word> {
        var words: Set<TrialEntry.Word> =
            switch kind {
            case .none: [.noNetwork]
            case .wifi: [.wifi]
            case .mobile: [.mobile]
            case .other: [.otherNetwork]
            }
        if [.charging, .full].contains(UIDevice.current.batteryState) { words.insert(.charging) }
        return words
    }
}

/// How long the app stood still and the phone slept between a departure and the return. A clock ticks
/// every second while the app is away; the seconds in which it did not tick are those in which the
/// system let nothing of the app run.
private final class Rest: @unchecked Sendable {
    private static let tick = 1000
    /// A busy phone may delay a tick by this much without having stopped the app.
    private static let delay = 3000

    private let queue = DispatchQueue(label: "trial-rest")
    private var clock: (any DispatchSourceTimer)?
    private var last: Int64 = 0
    private var stood: Int64 = 0
    private var began: (all: Int64, awake: Int64) = (0, 0)

    private static func millis(_ clock: clockid_t) -> Int64 { Int64(clock_gettime_nsec_np(clock) / 1_000_000) }
    /// Runs on while the phone sleeps; the other one does not.
    private static func all() -> Int64 { millis(CLOCK_MONOTONIC_RAW) }
    private static func awake() -> Int64 { millis(CLOCK_UPTIME_RAW) }

    private func look() {
        let now = Self.all()
        if now - last > Self.delay { stood += now - last - Int64(Self.tick) }
        last = now
    }

    func begin() {
        queue.sync {
            began = (Self.all(), Self.awake())
            (last, stood) = (began.all, 0)
            let clock = DispatchSource.makeTimerSource(queue: queue)
            clock.schedule(deadline: .now(), repeating: .milliseconds(Self.tick))
            clock.setEventHandler { [weak self] in self?.look() }
            clock.resume()
            self.clock = clock
        }
    }

    func end() -> (stood: Int64, slept: Int64) {
        queue.sync {
            clock?.cancel()
            clock = nil
            look()
            let slept = (Self.all() - began.all) - (Self.awake() - began.awake)
            return (stood, max(0, slept))
        }
    }
}
