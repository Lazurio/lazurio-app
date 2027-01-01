# 0003 — A tailnet node's state is sealed with a key the system's keystore keeps

- **Status:** proposed
- **Proposed:** 2026-11-14, for [#2](https://github.com/Lazurio/lazurio-app/issues/2)
- **Related:** decision 0248 of the [Lazurio decision register](https://github.com/Lazurio/LazurioPlatform/blob/main/docs/decision-register.md) ("which keep their keys in the system's keystore, never in the storage of web views"), [ADR 0001](0001-technological-foundation.md)

> **Scope clarification (2026-12-20).** Point 4 covers only sealing an existing node's local state in this app. The [web chat distribution](../../README.md#one-installed-app-for-both-web-chats) an Environment serves does not select a new node or installer. Matching app IDs do not authorize or guarantee reuse of a profile, keystore entry, sealed key or node identity across apps. See [ADR 0005](0005-installers-updates-and-channels.md).

## Context

tsnet keeps a node's state in `tailscaled.state` in its directory, in the clear. That state holds the node's machine key and node key. Anyone who can read the person's files can copy them and join the tailnet as that Device. Decision 0248 wants the helpers' keys in the system's keystore.

The whole state does not fit everywhere a keystore takes secrets. A Windows credential holds at most 2,560 bytes, and a node's state is already about 2,400 bytes with one profile. tsnet writes it many times while it runs.

## Decision

1. **Each node's state is one sealed file.**
   - The tailnet helper gives every `tsnet.Server` its own `ipn.StateStore`, `sealedStore` in `helpers/tailnet/statestore.go`.
   - It keeps the whole state in `state.sealed`, sealed with AES-256-GCM under the node's 32-byte state key, with a fresh nonce on every write and the format name as additional data.
   - The file is replaced in one step, with mode 0600.
2. **The state key is kept only sealed by the system's keystore, by the app.**
   - The main process makes the key once per tailnet and seals it with Electron's `safeStorage`: the Keychain on macOS, DPAPI on Windows, and the Secret Service or KWallet on Linux.
   - It keeps the sealed key in `<userData>/tailnets/<tailnet>.key`, with mode 0600, and gives the key to the helper in `StartNode.state_key`.
   - The helper never writes the key anywhere.
3. **No keystore, no node.**
   - Without a keystore, no node starts, and the local window shows the tailnet as stopped with the reason.
   - On Linux, the backends `basic_text` and `unknown` count as no keystore, because they seal with a password built into Chromium.
   - A development build (unpackaged) still runs there, with a warning, so that headless development machines and CI keep working.
   - GEN4 ships for macOS and Windows only.
4. **The state in the clear is taken over once.**
   - A node that still has a `tailscaled.state` has it sealed at its next start, and the clear file is removed.
   - A node keeps its identity and needs no new sign-in.
   - A take-over can stop after sealing and before the removal. The next start then finds both files: it removes the clear one, and a node whose clear file cannot go does not start.
   - The sealed state wins. A build that kept the state in the clear may have written that file in between, and its state is discarded.
5. **A node's identity belongs to an account, not to one session** (2026-12-27, for [#360](https://github.com/Lazurio/lazurio-app/issues/360)).
   - **Kept.** A session that ended by itself (Lazurio Auth refused its refresh, it expired, or its sealed file does not open) keeps the networks' list, keys and states. The app starts again so that the nodes stop, and starts none until a sign-in. After the same account's sign-in the same nodes start, and their approvals still apply.
   - **Removed.** The person's own sign-out removes all of it ([#258](https://github.com/Lazurio/lazurio-app/issues/258)), and so does the sign-in of another account. Before that account's session counts, the account before loses its note and its sealed session, and the networks are removed or at least marked. The app compares the accounts by the fingerprint in `auth/last-account`. An account it cannot compare counts as another.
   - **Finished.** `networks-to-remove` in `userData` marks a removal before it begins. A start that finds the mark removes the networks before any can start. While the networks or the mark stay, or the mark cannot be read, it starts none. A mark of the person's own sign-out, or one whose write was cut off, also ends a session that a quit left, even one that does not open at that start, and stays until its sealed file is gone. Another account's sign-in fails when the networks can be neither removed nor marked. A sign-out then removes the account's note, so the next sign-in has to remove them first.

## Why the app's keystore and not the helper's own

#2 first proposed that the helper itself talk to the keystore. The app's `safeStorage` gives the same protection with less to build and to trust:

- **Less code to build:**
  - no cgo for the macOS Keychain;
  - no own client for the Secret Service;
  - no size limit of Windows credentials.
- **Less to trust:** one keystore item for the whole app, whose access the signed app holds. It is not one per helper binary.
- **Historical assumption (superseded).** **The same in GEN5:** it is also Electron on the same identity `io.lazurio.app` (decision 0248), so it opens the same sealed keys, and it starts the helpers unchanged.

What the helper keeps on disk is useless without the app's keystore.

## Consequences

- **What the state directory still holds in the clear:**
  - tsnet's network map cache (`profile-data/<id>/netmap-cache`), which names the tailnet's peers and their addresses but no private key. A node starts from it before its control server has answered, so the helper reports such a node as waiting for a sign-in once the server refuses it ([ADR 0011](0011-app-registers-its-device.md));
  - `tailscaled.log.conf`, which nothing uses since log uploads are off (#9).
- **The window's advice depends on the reason, and it advises deleting the node's identity only as the last step.**
  - **`key-inaccessible`.** The key's file cannot be checked or read: missing permission, a failing disk. The window names the file and asks the person to repair it and start the app again. Nothing is deleted.
  - **`key-not-saved`.** A new key cannot be sealed or written. The window names the file and asks for a writable folder and free space. Nothing is deleted.
  - **`key-unreadable`.** The file was read and the keystore does not open it. The window first asks to allow the keystore's unlocking, if the system asked for it, and to start again. A locked keystore is the usual cause, and that loses nothing.
  - **`state-unreadable`.** The key opens but `state.sealed` does not.

  For these last two, if the key still does not open, the way out is:
  1. quit Lazurio App;
  2. delete both `<userData>/tailnets/<tailnet>.key` and the folder `<userData>/tailnets/<tailnet>/`, since the key alone or the folder alone fails again;
  3. start the app again.

  The node then signs in again as a new Device and needs approval again: a reviewed revision of the Organization's approved Devices. The old Device should be removed from the tailnet. The node never changes its identity unnoticed.

- **A stolen computer, or a person whose access ended, is cut off by the network's server, never by this app.**
  - An ended session leaves the node's sealed state on the disk. Whoever can unlock the person's system account can open the app's keystore, and with it start the node again outside the app. The node reaches what its network's policy still allows that Device, until the server refuses it. Disk encryption and the system's lock protect the state while the computer is locked or off.
  - The removal at the end of a session (0.1.15) never closed this. It ran only when the app itself asked Lazurio Auth and was refused, or started without a session. A computer kept offline and a copy of the files taken earlier kept a working key.
  - So for a lost computer or an ended access, the network's operator withdraws the Device's approval and deletes its node on the control server. Lazurio Auth alone does not do that. Ending the person's session there stops the app's own networks at its next refresh, not the key, and ending a membership may leave the session as it is. A node has no expiry of its own unless its control server sets one.
- **Without a keystore** (`no-keystore`), the window asks the person to unlock it, the Keychain on a Mac, and to start the app again. No file is deleted.
- **The removal of `tailscaled.state` is no secure erase.** On an SSD the old bytes may stay on the medium until it overwrites them. A node whose old state may have been copied should be removed from the tailnet and signed in again.
