# Lazurio App (Alpha)

## Repository scope

This repository owns the installed desktop app and the phone app. Both are in active development (product owner, 2026-12-27). The desktop app is the client for both web chat distributions, as the [2026-12-20 direction](README.md#one-installed-app-for-both-web-chats) says. Beta is a target. `GEN5` is reserved for system architecture.

- **The maintenance mode has ended.** The limit to critical `0.1.x` fixes and the freeze of the tab UI came from the plan to replace this app with `Lazurio/lazurio-app-v2`. That plan ended on 2026-12-20. Older records that call this repository frozen or in maintenance are history. Do not refuse, postpone or redirect work because of them.
- Features, design and fixes of Lazurio App belong here. Do not send work to `Lazurio/lazurio-app-v2`, port its helpers automatically, or plan a change of installer. Reuse from it needs the separate inventory.
- Agree on what people will see before you build it, in the design prototype or with the product owner. Keep unrelated changes in separate pull requests. Merging and every release still need their own approval.
- **The phone app** is built only in `apps/mobile`, together with the files of `helpers/tailnet` that only its library builds, as [ADR 0010](docs/adr/0010-phone-app.md) says. Until its trial on real phones passes, build only the trial. It never changes the desktop app's behavior or release.
- Before changing tools, versions or boundaries, read [ADR 0001](docs/adr/0001-technological-foundation.md). Its technical decisions remain in force, including the requirements of point 4 for the web features of [#340](https://github.com/Lazurio/lazurio-app/issues/340) in Lazurio pages and module applications. A feature is enabled only with its rule and tests. Keep other requests denied. Never apply the former v2 Chromium permission model here.
- Follow [0248](https://github.com/Lazurio/LazurioPlatform/blob/main/docs/decision-register.md#0248--lazurio-app-alpha-and-unified-lazurio-app-originally-framed-as-gen4-and-gen5-amended-2026-12-05-2026-12-06-2026-12-10-and-2026-12-20) for the web Environment frame and keep the app's native tab strip, owner badge and version frame. Keep sign-in and sensitive confirmations on the person's own trusted page. Follow [ADR 0002](docs/adr/0002-sign-in-pages.md) for sign-in navigation. External sites open in the system browser. Do not build a general browser or proxy. A bridge for another browser or panel needs a separate decision.
- Keep Agent Desktop on [contract v3](docs/adr/0006-agent-desktop.md#contract-v3-in-the-app-2026-11-17). The pilot exception has ended. Preserve the requirements for wake recovery, visible offline, asleep and revoked states, local Stop even offline, fresh consent before replay after wake and safe local file handling.
- Keep the app's connections separate from one-way server PeerLinks. They give agents no cross-Environment access. The Home list is to show only the person's own Personal and Team Environments and assigned Work Environments. Servicing a colleague's Environment does not put it on that list.
- Read [ADR 0003](docs/adr/0003-node-state-sealed.md) and [ADR 0005](docs/adr/0005-installers-updates-and-channels.md) before touching node state or updates. Never infer a common feed or transferable keys from an app ID.

## Layout

- `apps/desktop`: the Electron app.
  - `src/main` is the main process, in Effect.
  - `src/preload` is the bridge for the app's local windows only.
  - `src/ui` is the local windows, in React.
  - `src/shared` is the bridge contract.
  - `e2e` holds the end-to-end tests.
- `apps/mobile`: the phone app, Swift in `ios` and Kotlin in `android`, once their first pull requests land (docs/adr/0010).
- `proofs`: the phone app's trials and their results (docs/adr/0010). Nothing there ships, and their workflows run only by hand or when the trials change.
- `helpers/tailnet`: the tailnet helper in Go: one tsnet node per tailnet and a loopback proxy with a password per start, which sends only a tailnet's own names to its node (`proto/lazurio/app/tailnet/v1`). tsnet is pinned to a commit of tailscale's `main` with the tailnet DNS fix (`96467f7d1642`), because no release has it yet.
- `helpers/device`: the Device helper in Rust. Its engine `Lazurio/agent-desktop` comes only from the fork release that `helpers/device/engine.lock` pins; `pnpm build:helpers` downloads and verifies it, and `node scripts/pin-engine.ts` pins a new release (docs/adr/0006, point 1).
  - The helper always starts the engine as `agent-desktop mcp --headed`: a switch that is on means full control of the computer, with the real mouse and keyboard. After the tree of the engine that began the last tool call, ended in the middle of a call, is gone, the helper releases the left mouse button inside the device lock, and a replaced channel's new engine begins no call before the old one has ended (docs/adr/0006, Full control of the computer).
- `proto`: the protocol between the main process and the helpers. Its generated code lives in `packages/contracts/src/gen` and `helpers/tailnet/gen`.
- `packages/contracts`: the generated protocol code and its framing.
- `packages/shared`: shared Effect references (`HostProcess`).
- `scripts`: repository tasks in TypeScript with Effect.
- `tools/oxlint-plugin-t3code`: the fork's lint rules, vendored unchanged.

## Commands

Node 26.12.1, pnpm 12.14.0, Go 1.27.5 and Rust 1.99.1 (`helpers/device/rust-toolchain.toml`).

- `pnpm install --frozen-lockfile`
- `pnpm check` runs:
  - the JavaScript check;
  - format;
  - lint;
  - types;
  - knip;
  - `buf lint`;
  - unit tests.
- `pnpm proto:generate` after any change in `proto/`; commit the generated code.
- `pnpm build:helpers` (add `--release` for packaging).
- `pnpm --filter @lazurio/app-desktop ensure:electron`, then `build`, then `test:e2e`. On Linux, run `test:e2e` under `xvfb-run -a`.
  - Each launch of the app in a test keeps its data in a directory of its own (`e2e/user-data.ts`, `LAZURIO_APP_E2E_USER_DATA`). Launches that share a profile race for its files.
- `pnpm --filter @lazurio/app-desktop start` runs the app unpackaged. Only an unpackaged app reads these settings, and a packaged one never does:
  - `LAZURIO_APP_DEV_TAILNETS`: a JSON array of tailnets to join;
  - `LAZURIO_APP_DEV_REMOTE_URL`: an `https://` address of Lazurio for the main window, for example `https://dashboard.lazurio.ai/sign-in` to try a sign-in by hand.
- Go, in `helpers/tailnet`: `go vet ./...`, `go test -race ./...` and `golangci-lint run`.
- Rust, in `helpers/device`: `cargo fmt --check`, `cargo clippy --locked --all-targets -- -D warnings` and `cargo test --locked`.

## Rules

- **TypeScript only, strict.** Below `apps/mobile`, Swift and Kotlin (docs/adr/0010).
  - No `any`, no `!` and no JavaScript files.
  - Effect for effects, errors and services, in the style of the fork's `apps/desktop`: `Effect.fn`, `Schema.TaggedError`, `Context.Reference`, and Node services instead of `node:*` imports.
  - A `node:*` import needs `// @effect-diagnostics-next-line nodeBuiltinImport:off - <reason>`.
- **Every value from outside goes through Schema.** That covers messages from a window, network responses and files on disk.
- **Pages hold no power.**
  - Only the app's local windows get the preload.
  - A remote page, and above all a module's application, never gets IPC, a key or a tailnet node.
  - Switching a Device capability on happens only in a native window.
  - A change that weakens a boundary needs a decision first, and the end-to-end tests must keep refusing it.
- **The helper protocol never breaks.**
  - Add fields and messages and never renumber.
  - `buf breaking` against `main` must pass.
  - A helper listens on nothing.
- **Versions follow the fork.** Bump a catalog version only after Lazurio/t3code bumps it, never to a release younger than seven days. The same age rule applies to Go modules and crates. A security advisory that fails a required check takes only the narrow paths of ADR 0001 point 5.
- **Tests first.** Before a change of behavior, a test fails for the right reason.
  - Flaky tests are fixed, not retried.
  - Tests wait for events, never for time.
- **Texts for people** live in the catalog of `src/ui/messages.ts`, in Czech and English. Use Lazurio's vocabulary: Prostředí/Environment, Organizace/Organization, Lazurio účet/Lazurio account.

## Ways to hurt yourself

1. **Killing by pattern.** Never `pkill`, `killall` or `kill` a process found by its name. Other apps and agents run on the same machine, so stop a process by the PID you started.
2. **Secrets in the repository.** Signing identities, the update key, keys of Devices and tailnet nodes never enter Git, logs, tests or pull requests.
3. **Weakening the app to make a test pass.** Never disable `sandbox`, `contextIsolation` or a fuse, and never widen the navigation allowlist or add a preload to a remote view, to get a test green. Fix the test or bring the change to a decision.

## Pull requests

- Work in a worktree on a branch and open a Draft pull request early.
- Make it Ready once CI is green.
- Every review is on the exact head. Merging waits for the user's go-ahead.
- Sign every text on GitHub with the line the Lazurio Folder gives your Environment (`Agent: environment <UUID> · T3 thread <UUID>`).
- Never name a customer Organization in this public repository.
