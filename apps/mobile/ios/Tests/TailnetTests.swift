import Foundation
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
        #expect(tailnet.mayOpenSignIn("https://auth.lazurio.ai/realms/workspace/protocol?a=b"))
        for address in [
            "http://auth.lazurio.ai/",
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
        #expect(try line(PhoneEvent(awayMillis: 60_000, host: nil)) == #"{"awayMillis":60000}"#)
        #expect(
            try line(PhoneEvent(awayMillis: 60_000, host: "chat.example.lazurio.io"))
                == #"{"awayMillis":60000,"host":"chat.example.lazurio.io"}"#)
        #expect(try line(PhoneEvent(left: true)) == #"{"left":true}"#)
        #expect(try line(PhoneEvent(signIn: true)) == #"{"signIn":true}"#)
        #expect(try line(PhoneEvent(handOver: true)) == #"{"handOver":true}"#)
        #expect(try line(PhoneEvent(connect: true)) == #"{"connect":true}"#)
        #expect(try line(PhoneEvent(openNode: true)) == #"{"openNode":true}"#)
        #expect(try line(PhoneEvent(startOver: true)) == #"{"startOver":true}"#)
        #expect(try line(PhoneEvent(.init(closed: true))) == #"{"integration":{"closed":true}}"#)
        #expect(
            try line(
                PhoneEvent(
                    .init(address: "https://a/b", page: "https://a/", top: true, inputMillis: 5, signingIn: false, cookies: "c=1")))
                == #"{"integration":{"address":"https://a/b","cookies":"c=1","inputMillis":5,"page":"https://a/","signingIn":false,"top":true}}"#)
    }

    /// The fields of helpers/tailnet/mobile_sign_in.go, libraryEvent.
    @Test func theLibrarySaysWhatBecomesOfTheSignIn() throws {
        var ends: [Int32] = [-1, -1]
        try #require(pipe(&ends) == 0)
        let write = FileHandle(fileDescriptor: ends[1], closeOnDealloc: true)
        try write.write(
            contentsOf: Data(
                #"""
                {"open":"https://auth.example/"}
                {"signedIn":true}
                {"close":true}
                {"device":{"step":"failed","problem":"notFinished"}}
                {"device":{"name":"phone","code":"59BH-A1AX","address":"100.64.0.7","accountUnknown":true}}
                {"handOver":"cookies","cookies":["a=b; Path=/","c=d"]}

                """#.utf8))
        try write.close()
        var events: [LibraryEvent] = []
        eachLine(of: ends[0]) { line in
            if let event = try? JSONDecoder().decode(LibraryEvent.self, from: line) { events.append(event) }
        }
        #expect(
            events == [
                LibraryEvent(open: "https://auth.example/"), LibraryEvent(signedIn: true),
                LibraryEvent(close: true), LibraryEvent(device: Device(step: .failed, problem: .notFinished)),
                LibraryEvent(
                    device: Device(name: "phone", code: "59BH-A1AX", address: "100.64.0.7", accountUnknown: true)),
                LibraryEvent(handOver: "cookies", cookies: ["a=b; Path=/", "c=d"]),
            ])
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
