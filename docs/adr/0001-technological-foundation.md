# 0001 — The technological foundation of Lazurio App (Alpha)

> **Current scope (2026-12-20, amended 2026-12-27).** Under [0200, 0241 and 0248](../../README.md#one-installed-app-for-both-web-chats), this app remains the desktop client for the current and planned web chats. The move to v2 and the GEN5 replacement scenario below are historical. The technical decisions here still apply, including point 4 in full. Its #340 requirements grant no permission by themselves. The maintenance limits ended with the v2 plan: this app is in active development (product owner, 2026-12-27). The app remains closed to general browsing and carries only its own traffic.
>
> **The phone app (2026-12-27).** [ADR 0010](0010-phone-app.md) deviates from points 1 and 2 for `apps/mobile` only. Nothing here changes for the desktop app.
>
> **Historical notice, superseded in scope as described above.**
>
> **2026-12-10 Freeze & Naming Update (decisions `0241` and `0248`), no longer in force:** This repository (`Lazurio/lazurio-app`) holds legacy **Lazurio App (Alpha)**, frozen strictly for critical `0.1.x` pilot maintenance. Active development of unified **Lazurio App** (shell, active `helpers/tailnet`, `helpers/device`, `proto/`, packaging, and release feed) moved to **[`Lazurio/lazurio-app-v2`](https://github.com/Lazurio/lazurio-app-v2)** consuming **[`Lazurio/t3code`](https://github.com/Lazurio/t3code)** (`→ Lazurio/lazurio-chat`). The historical "GEN4 / GEN5" app naming below is superseded: **`GEN5`** is reserved strictly for the future system architecture generation.

- **Status:** accepted (see current scope above)
- **Decided:** 2026-11-14 by Matěj Suchánek
- **Related:** decisions 0240, 0241 and 0248 of the [Lazurio decision register](https://github.com/Lazurio/LazurioPlatform/blob/main/docs/decision-register.md)

## Context

Lazurio App GEN4 is a native app on Electron that shows the web Lazurio and carries a built-in tailnet node and the Device's capabilities (decision 0248). Lazurio App GEN5 will replace it as an update. GEN5 is built in the fork [Lazurio/t3code](https://github.com/Lazurio/t3code), whose Lazurio layer is already written with Effect, Effect Schema, pnpm, Node and Vite+. The aim is that nothing written here ever has to migrate to another language, runtime or toolchain on its way to GEN5.

## Decision

1. **Three languages, each forced by one fact.**
   - **TypeScript** runs the Electron main process, the preload and the local windows.
   - **Go** runs the tailnet helper, because tsnet exists only in Go.
   - **Rust** runs the Device helper, because the engine `Lazurio/agent-desktop` and the core of Lazurio Agent Desktop are Rust.
   - The repository holds no JavaScript (`pnpm check:javascript`).
2. **The TypeScript toolchain is the fork's.** It uses the same versions as the fork's catalog, and one changes here only after the fork changes it:
   - pnpm 12.14.0 and Node 26.12.1;
   - Vite+ 1.4.0, which runs oxlint, oxfmt and vitest;
   - Effect 4.1.2, with Effect Schema at every boundary;
   - React 19.3;
   - Electron 44.10.1, electron-builder 26.16.1 and Playwright 1.64.1.
   - The same `tsconfig.base.json` flags and the same Effect language service diagnostics.
   - The fork's patch of `@effect/vitest`, which runs it on Vite+'s vitest.
   - The rules of the fork's oxlint plugin that are not specific to T3 Code, vendored unchanged ([tools/oxlint-plugin-t3code](../../tools/oxlint-plugin-t3code/README.md)).
3. **The helpers speak Protocol Buffers over standard input and output.** The protocol is versioned in `proto/` and framed as size-delimited messages.
   - `buf lint` runs on every PR, and `buf breaking` against `main` refuses a change that would break an older counterpart.
   - The TypeScript and Go code is generated and committed, and CI checks that it is up to date. Rust generates its code in `build.rs` with protox, so no `protoc` is needed.
   - A helper listens on nothing for this conversation.
4. **Pages hold no power.** The tested baseline at the time of the #340 decision includes the clipboard exception below. All other permission requests are denied at that baseline.
   - Local windows load from `lazurio-app://shell` with a strict content security policy, and they alone get the preload bridge.
   - Remote pages get no preload and their own session.
   - Refuse permissions by default. A page may request a guarded tab, never an unrestricted window.
     - [Clipboard write (#221)](https://github.com/Lazurio/lazurio-app/issues/221), decided on 2026-12-05. A Lazurio page (ADR 0002 point 1) may write to the clipboard in its main frame within five seconds of a person's click or keystroke there. This exception excludes reading, subframes and scripts without such input.
   - Each view's kind (the app's own files, or Lazurio's pages) is fixed when the app creates it. Every frame of the view, the main frame and each subframe alike, loads only addresses of that kind. A subframe may also be an empty frame of its page (`about:blank`, `about:srcdoc`).
   - A remote view's main frame may also show GitHub's sign-in pages, but only during a sign-in that Lazurio Auth answered ([ADR 0002](0002-sign-in-pages.md), amending this point on 2026-11-14).
   - The guard runs on `will-frame-navigate` and `will-redirect`, which cover all frames. It follows `did-start-navigation`, `did-navigate` and `did-fail-provisional-load` to know what the main frame shows (ADR 0002).
   - An address with credentials is never opened, over HTTPS or HTTP.
   - Addresses outside Lazurio go to the system's browser, apart from GitHub's sign-in pages during a sign-in. Lazurio's addresses are `lazurio.io` and `lazurio.app` with their subdomains, plus exactly `auth.lazurio.ai` and `dashboard.lazurio.ai` (ADR 0002).
   - The Electron Fuses are set by electron-builder and read back from the built app (`pnpm --filter @lazurio/app-desktop check:fuses`).
   - **Requirements for future Alpha implementations ([#340](https://github.com/Lazurio/lazurio-app/issues/340), 2026-12-17).** The product owner authorized these web features for Lazurio pages and module applications, at that time as an exception to the freeze, which has since ended. Each implementation must add tests for its requirements. This decision adds no runtime controls or tests for sensitive Environments. The first proposed permission is microphone input for dictation. It never includes the camera. Each additional capability in #340 needs an explicit rule, an end-to-end success case and a refusal case for foreign pages and frames before it can be enabled.
     - Only the active, verified HTTPS application in the main frame of a remote tab may ask, following a person's action. Refuse subframes, sign-in pages, unknown identities and requests without a matching current document. A permission check alone never prompts or grants a new permission.
     - The app identifies the application and Environment in its own UI. The person may allow once, remember an allow or deny decision, or revoke it. Scope remembered decisions to the account, Environment where applicable, application, exact origin and capability. Never transfer them between accounts. Discard pending answers on navigation, close or sign-out. Revocation must also end active access. A system or Environment restriction always wins.
     - Enforce restrictions on downloads, clipboard, printing and devices in sensitive Environments, including native menus and shortcuts. Keep Chromium's web security and CORS. Saving a displayed image must not give a page the bytes of a response it cannot read or a native fetch interface.
     - Integration sign-in uses the computer's browser. For [the return through Alpha](https://github.com/Lazurio/LazurioPlatform/issues/1633), only accept a matching, unexpired attempt once and deliver it to its original Environment. Keep authorization codes out of logs and remote pages. The ordinary browser flow without Alpha stays separate.
     - This decision grants no permission by itself. Keep other requests denied. Browsing external sites inside the app remains outside Alpha.
5. **Supply chain.**
   - Only exact versions are used, the lockfiles are committed and installs run with `--frozen-lockfile`.
   - Only listed packages may run install scripts (`allowBuilds`).
   - A package release younger than seven days is not installed (`minimumReleaseAge`). For Go and Rust, versions change only by deliberate update, with the same age rule checked by hand.
     - One exception, for one fix only: `serde_json` `=1.0.157` in `helpers/device` came in before its seventh day (released 2026-12-07 03:08Z), because RUSTSEC-2026-0649, -0650 and -0659 on 1.0.154 failed Rust's required check. Decided on 2026-12-08 by Matěj: „Lazurio App, knihovna: výjimka jen pro tuto opravu.“ Passed on by Buddy in HumanAndMachine-ai/Machines#1870, issuecomment-7530560678 (20:39:30Z); Lazurio/lazurio-app#252. Its conditions: the same publishing account on crates.io as for 1.0.154 (`dtolnay`), the registry's checksum in the lockfile, the lockfile changed for `serde_json` only, and Pablo's review of the full diff of the package's contents, build script included. It sets no rule for other fixes.
     - **One-time exception for [Alpha #332](https://github.com/Lazurio/lazurio-app/pull/332).** The product owner's decision of 2026-12-11 reads “Lazurio App: bezpečnostní opravu od samotného týmu Go (Go a knihovny golang.org/x) smíme vzít dřív než za sedm dní, po Pablově posudku celého rozdílu a na mé slovo v konkrétním PR. Ano. Lazurio App: Go 1.27.5 a golang.org/x/net 0.64.0 v v2#45 a lazurio-app#332, ano.” This permits early adoption of two Go team security updates in `helpers/tailnet` only after `lazurio-pablo` reviews the complete upstream changes, including build scripts, and approves the exact final Alpha head. Go 1.27.4 → 1.27.5 ([released 2026-12-08](https://go.dev/doc/devel/release#go1.27.5), seven days on 2026-12-15) addresses GO-2026-7037, -7038, -7039, -7049, -7051 and -7052. `golang.org/x/net` v0.62.0 → v0.64.0 ([Go proxy time 2026-12-08 21:49:24 UTC](https://proxy.golang.org/golang.org/x/net/@v/v0.64.0.info), seven days on 2026-12-15 at 21:49:24 UTC) addresses [GO-2026-7051](https://pkg.go.dev/vuln/GO-2026-7051) and [GO-2026-7052](https://pkg.go.dev/vuln/GO-2026-7052). Verify the Go project sources and checksums for both versions of each package. All other upgrades still require seven days. Approval of another PR does not apply here.
   - **A security advisory that fails a required check while its fix is younger than seven days** takes one of two narrow paths. Anything else waits. The required checks that read advisories are Rust's `cargo-deny` (`helpers/device`, the RustSec database) and Go's `govulncheck` (`helpers/tailnet`). The npm packages have none. Decided on 2026-12-08 by Matěj, around 22:05Z in a chat with Buddy, passed on word for word by Buddy to the Lazurio App coordinator (a7a51cd4) at 22:09Z: „Bezpečnostní záplaty v Lazurio App: hlášení, které v aplikaci není dosažitelné, smí být s doloženým rozborem dočasně ignorované, dokud oprava nedosáhne sedmi dnů; dosažitelnou zranitelnost smí dřív opravit jen záplata téhož vydavatele, na mé slovo v konkrétním PR a po Pablově posudku celého rozdílu. Ano.“ (Lazurio/lazurio-app#254). The steps below are how each path is done.
     - **The advisory cannot be reached in the app:** only Rust needs this path, because `govulncheck` fails only when the app's code reaches the vulnerable function. The pull request shows why the advisory cannot be reached. For example, the affected feature is off (`cargo tree -e features`), or the affected type or call is unused in the source of the pinned version. The advisory's ID is then ignored with that reason in `helpers/device/deny.toml` (`[advisories] ignore`), naming the day the fix reaches seven days. The pinned version stays and nothing new is installed. The pull request that moves to the fix after the seven days removes the entry in the same commit.
     - **The advisory can be reached:** only a patch release of the same publisher may fix it earlier, on Matěj's word for that one pull request and after Pablo's review of the full diff. This path is for crates only. For a Go module neither the proxy nor the checksum database names who published a version, so its fix waits the seven days except for Alpha #332 as specified above.
       - Matěj's word: the author sends the Lazurio App coordinator, in its hub issue (now HumanAndMachine-ai/Machines#1870), the analysis of the advisory and a ready sentence for Matěj about that one pull request. The coordinator passes it to Buddy, and the pull request quotes Matěj's answer word for word with its source.
       - The same publisher: crates.io's `published_by` names the same account as for the pinned version, and the checksum in `Cargo.lock` is crates.io's.
       - One package: a patch release of the same line, and `Cargo.lock` changes for that crate only.
       - The full diff: before anything is pushed (CI builds and tests the pull request, so a build script would already run there), the author diffs the full contents of the old and the new package, manifest and build scripts included, and puts the diff in the pull request. Pablo reviews it with the pull request on its exact head.
     - Each such pull request names the advisory, both versions, the release's time and the day it reaches seven days. Nothing of it stays in the configuration after that day.
   - GitHub Actions are pinned to commits.
6. **Licenses.** The repository is under the Elastic License 2.0, like Lazurio Platform and Lazurio Agent Desktop. Code taken from T3 Code keeps its MIT license and notice ([THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)).
7. **CI.**
   - Linux runs on every pull request: format, lint, types, knip, tests, the protocol, Go, Rust and end-to-end with the operating system's sandbox, plus packaging and fuses.
   - macOS and Windows build, run end-to-end and check the fuses when a pull request changes the app, the helpers, the protocol or their tools, and before every release.

## Deviations from the fork, and why

- **Type checks run the stable TypeScript 7.0.2 (`effect-tsgo tsc@7.0.2`), not the fork's `tsrs`,** which is a TypeScript 7.1 beta. Both run the same Effect language service. This repository moves to `tsrs` when it leaves beta.
- **The lint is stricter.** Correctness and suspicious rules are errors, and `any` and non-null assertions are refused. Code that passes here also passes the fork's lint, but not the other way round. Vendored code is exempt from the stricter rules.
- **Import boundaries are enforced:**
  - the local windows import neither Electron nor Node;
  - the main process imports no React;
  - Electron's renderer IPC lives only in the preload.

## Deviations from Lazurio's stack profiles (F69), and why

F69 pins Bun, Biome, TypeScript and Zod for Modules, which Lazurio runs with its pinned Bun. It postponed Vite+ only because Vite+ runs on Node. An Electron app runs on Electron's own Node, so that reason does not apply here. Following F69 would mean rewriting every package into Effect Schema, oxlint and vitest when it moves to GEN5. F69 itself is unchanged.

## Alternatives considered

| Alternative                                   | Why not                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tauri, continuing Lazurio Agent Desktop       | Tauri 2.12.5 gives a web view a proxy only on macOS 14+ and without a password (wry's proxy is host and port), and several web views in one window only behind `unstable`. A proxy without a password would let any local process or user enter the tailnet as the person. GEN5 would also mean a change of runtime. |
| Lazurio's stack profile F69 (Bun, Biome, Zod) | A rewrite of every package on the way to GEN5 (above).                                                                                                                                                                                                                                                               |
| JSON-RPC with JSON Schema between processes   | Readable on the wire, but three code generators and weaker checks of backward compatibility.                                                                                                                                                                                                                         |
| MIT for the repository                        | Moving code into the MIT fork would carry no license seam, but the app's own code, including the Device's capabilities, would be free for anyone to take.                                                                                                                                                            |

## Verification (2026-11-14, Linux x64)

- **`pnpm check`** ran:
  - no JavaScript;
  - format;
  - lint (0 errors, 187 rules);
  - types in 5 packages;
  - knip;
  - `buf lint`;
  - tests: 1 framing, 6 navigation and 196 for the vendored lint rules.
- **Go:** `go vet` and `go test -race` passed. **Rust:** `cargo fmt --check`, `cargo clippy -D warnings` and `cargo test` (3 tests) passed.
- **End-to-end (6 tests):**
  - both helpers pass their handshake;
  - the local window has the bridge and no Node;
  - a remote page has no bridge, no Node and no Electron, opens no window, gets no permission, cannot navigate away, cannot load a foreign page into a frame even directly, and hands the web to the system's browser.
  - On the developer's Linux machine these ran with Electron's isolation but without Chromium's operating system sandbox (Playwright adds `--no-sandbox` on Linux). CI turns that sandbox on.
- **Packaging:** `electron-builder --dir` for Linux put both helpers in `resources/helpers`, and `check:fuses` read all seven fuses in their safe state. The packaged app started both helpers.
- **Review found two gaps,** both closed with tests: subframes were not guarded, because `will-navigate` covers only the main frame (the new end-to-end case fails without the fix), and HTTP addresses with credentials went to the system's browser.
- **The tests found a real defect** before it shipped: the main process compared URL origins, which Node gives as `"null"` for a custom scheme, and so refused the app's own window.
- **Not yet verified:** macOS and Windows, which the first CI run covers; signing; updates.
