import Foundation
import Security

/// The key that seals what the library keeps (docs/adr/0003), kept in the Keychain for this device only.
/// It leaves the device neither with a backup nor with a transfer to a new phone, so a copy of the
/// app's data somewhere else is no way into the network.
struct StateKey {
    struct Refused: Error {
        let status: OSStatus
    }

    static let bytes = 32

    let service: String

    /// The app has one. An earlier app named it after the one network it knew, so it is looked for
    /// without a name.
    private var item: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrSynchronizable as String: false,
            kSecUseDataProtectionKeychain as String: true,
        ]
    }

    /// The key, made on the first use. A key that cannot be read is an error and never replaced.
    func open() throws(Refused) -> Data {
        var found: CFTypeRef?
        let asked = item.merging([kSecReturnData as String: true]) { $1 }
        let status = SecItemCopyMatching(asked as CFDictionary, &found)
        if status == errSecSuccess, let key = found as? Data, key.count == Self.bytes { return key }
        guard status == errSecItemNotFound else { throw Refused(status: status) }

        var key = Data(count: Self.bytes)
        let made = key.withUnsafeMutableBytes {
            SecRandomCopyBytes(kSecRandomDefault, Self.bytes, $0.baseAddress!)
        }
        guard made == errSecSuccess else { throw Refused(status: made) }
        let fresh = item.merging([
            kSecValueData as String: key,
            kSecAttrAccount as String: "app",
            // A node may have to start again while the phone is locked in a pocket, after its first
            // unlock. ThisDeviceOnly keeps the key out of backups.
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]) { $1 }
        let added = SecItemAdd(fresh as CFDictionary, nil)
        guard added == errSecSuccess else { throw Refused(status: added) }
        return key
    }

    func forget() {
        SecItemDelete(item as CFDictionary)
    }
}
