import Foundation
import Network
import Testing

@testable import LazurioApp

struct TailnetTests {
    private let tailnet = Tailnet.parse(
        Data(
            """
            [{"tailnet": "example", "controlUrl": "https://headscale.example.lazurio.io",
              "domains": ["example.lazurio.io"]}]
            """.utf8))!

    @Test func theNetworkServesItsOwnNamesOnly() {
        #expect(tailnet.serves("https://t3code.bob.example.lazurio.io/thread"))
        #expect(!tailnet.serves("https://t3code.bob.evil-example.lazurio.io/"))
        #expect(!tailnet.serves("https://dashboard.lazurio.ai/"))
    }

    @Test func theSignInOpensOnlyOnTheNetworksControlServer() {
        #expect(tailnet.mayOpenSignIn("https://headscale.example.lazurio.io/register/abc"))
        for address in [
            "http://headscale.example.lazurio.io/register/abc",
            "https://headscale.example.lazurio.io:8443/register/abc",
            "https://user@headscale.example.lazurio.io/register/abc",
            "https://headscale.example.lazurio.io.attacker.example/",
            "tel:112",
            "",
        ] {
            #expect(!tailnet.mayOpenSignIn(address), "\(address)")
        }
    }

    @Test func theNodeIsNamedAfterTheDevice() {
        #expect(nodeName(model: "iPhone") == "lazurio-app-iphone")
        #expect(nodeName(model: "iPod touch") == "lazurio-app-ipod-touch")
        #expect(nodeName(model: "华为") == "lazurio-app-ios")
        #expect(nodeName(model: String(repeating: "x", count: 200)).count <= 63)
    }

    /// The limit the app was built for (library/mem_ios.go), read from the library in this very app.
    @MainActor @Test func theLibraryHoldsAsManyPacketsAsOnAndroid() {
        #expect(TrialDevice.current().buffers == 4096)
    }

    /// The fields of helpers/tailnet/mobile.go, phoneEvent.
    @Test func theLibraryHearsWhatThePhoneHasToSay() throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        func line(_ event: PhoneEvent) throws -> String {
            String(decoding: try encoder.encode(event), as: UTF8.self)
        }
        let network = PhoneNetwork(
            kind: .wifi,
            interfaces: [.init(name: "en0", index: 4, mtu: 1500, addresses: ["192.168.1.5/24"])])
        #expect(
            try line(PhoneEvent(network, directory: "/a"))
                == #"{"defaultInterface":"en0","directory":"/a","networks":[{"addresses":["192.168.1.5/24"],"index":4,"mtu":1500,"name":"en0"}]}"#)
        #expect(try line(PhoneEvent(.none)) == #"{"defaultInterface":"","networks":[]}"#)
        #expect(try line(PhoneEvent(awayMillis: 60_000)) == #"{"awayMillis":60000}"#)
        #expect(try line(PhoneEvent(dropNodes: true)) == #"{"dropNodes":true}"#)
    }

    @Test(arguments: [0, 1, 127, 128, 300, 70_000])
    func aMessageSurvivesThePipe(_ size: Int) throws {
        let message = Data((0..<size).map { UInt8(truncatingIfNeeded: $0) })
        var ends: [Int32] = [-1, -1]
        try #require(pipe(&ends) == 0)
        let (read, write) = (ends[0], ends[1])
        let stream = delimited(message) + delimited(Data([7])) + Data([5, 1])
        // More than a pipe holds at once.
        Thread.detachNewThread {
            try? FileHandle(fileDescriptor: write, closeOnDealloc: true).write(contentsOf: stream)
        }
        var reader = DelimitedReader(read)
        #expect(reader.next() == message)
        #expect(reader.next() == Data([7]))
        // The last one is cut off in the middle.
        #expect(reader.next() == nil)
        close(read)
    }
}

struct StateKeyTests {
    private let key = StateKey(service: "io.lazurio.app.tests.\(UUID().uuidString)", account: "example")

    private func stored() -> [String: Any]? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: key.service,
            kSecAttrSynchronizable as String: kSecAttrSynchronizableAny,
            kSecReturnAttributes as String: true,
        ]
        var found: CFTypeRef?
        return SecItemCopyMatching(query as CFDictionary, &found) == errSecSuccess ? found as? [String: Any] : nil
    }

    @Test func theKeyIsMadeOnceAndStaysOnThisDevice() throws {
        defer { key.forget() }
        let first = try key.open()
        #expect(first.count == 32)
        #expect(try key.open() == first)
        let item = try #require(stored())
        #expect(
            item[kSecAttrAccessible as String] as? String
                == kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
        #expect(item[kSecAttrSynchronizable as String] as? Bool != true)
        key.forget()
        #expect(stored() == nil)
        #expect(try key.open() != first)
    }

    @Test func aKeyThatCannotBeUsedIsNeverReplaced() throws {
        defer { key.forget() }
        let broken: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: key.service,
            kSecAttrAccount as String: key.account, kSecValueData as String: Data([1, 2, 3]),
        ]
        try #require(SecItemAdd(broken as CFDictionary, nil) == errSecSuccess)
        #expect(throws: StateKey.Refused.self) { try key.open() }
        #expect(stored() != nil)
    }
}

/// One attempt through a proxy, against a listener that plays it.
struct TunnelTryTests {
    /// Listens on a port of its own, answers everybody the same and keeps what they said.
    private final class Proxy: Sendable {
        let access: ProxyAccess
        private let descriptor: Int32

        init(answer: String?, heard: @escaping @Sendable (String) -> Void = { _ in }) throws {
            let listener = socket(AF_INET, SOCK_STREAM, 0)
            descriptor = listener
            var address = sockaddr_in()
            address.sin_family = sa_family_t(AF_INET)
            address.sin_addr.s_addr = inet_addr("127.0.0.1")
            var length = socklen_t(MemoryLayout<sockaddr_in>.size)
            let listens = withUnsafeMutablePointer(to: &address) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    bind(listener, $0, length) == 0 && listen(listener, 5) == 0
                        && getsockname(listener, $0, &length) == 0
                }
            }
            try #require(listens)
            access = ProxyAccess(port: UInt16(bigEndian: address.sin_port), username: "app", password: "secret")
            Thread.detachNewThread {
                while case let client = accept(listener, nil, nil), client >= 0 {
                    var bytes = [UInt8](repeating: 0, count: 2048)
                    let size = read(client, &bytes, bytes.count)
                    heard(String(decoding: bytes.prefix(max(0, size)), as: UTF8.self))
                    // Without an answer the connection stays open and silent.
                    guard let answer else { continue }
                    _ = answer.withCString { write(client, $0, strlen($0)) }
                    close(client)
                }
            }
        }

        func stop() { close(descriptor) }
    }

    private func timed(_ work: () async -> Bool) async -> (Bool, Duration) {
        let began = ContinuousClock.now
        let result = await work()
        return (result, ContinuousClock.now - began)
    }

    @Test func aTunnelThatOpensReachesTheHost() async throws {
        let proxy = try Proxy(answer: "HTTP/1.1 200 OK\r\n\r\n") {
            #expect($0.hasPrefix("CONNECT notes.example:443 HTTP/1.1\r\n"))
            #expect($0.contains("\r\nProxy-Authorization: Basic YXBwOnNlY3JldA==\r\n"))
            #expect($0.hasSuffix("\r\n\r\n"))
        }
        defer { proxy.stop() }
        #expect(await TunnelTry.reaches("notes.example", through: proxy.access, within: .seconds(10)))
    }

    @Test func aRefusalASilenceAndNobodyAreFailures() async throws {
        let refusing = try Proxy(answer: "HTTP/1.1 502 Bad Gateway\r\n\r\n")
        #expect(!(await TunnelTry.reaches("notes.example", through: refusing.access, within: .seconds(10))))
        refusing.stop()
        let gone = await timed {
            await TunnelTry.reaches("notes.example", through: refusing.access, within: .seconds(20))
        }
        #expect(!gone.0)
        #expect(gone.1 < .seconds(10))

        let silent = try Proxy(answer: nil)
        defer { silent.stop() }
        let waited = await timed {
            await TunnelTry.reaches("notes.example", through: silent.access, within: .seconds(1))
        }
        #expect(!waited.0)
        #expect(waited.1 >= .seconds(1) && waited.1 < .seconds(10))
    }
}
