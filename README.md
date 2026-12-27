# Lazurio App (Alpha)

Lazurio App is the desktop client for macOS and Windows. It opens the web pages served by a person's Environments. Its built-in tailnet connection carries only the app's traffic, so it needs no system installation of Tailscale. The person controls Device capabilities in native windows.

## One installed app for both web chats

The [2026-12-20 amendments to decisions 0200, 0241 and 0248](https://github.com/Lazurio/LazurioPlatform/blob/e0145ef8e836011c7a9253d922a75a4867b949ed/docs/decision-register.md) set the following target. They grant no access and authorize no implementation or release.

- **Today.** Environments use Lazurio Chat (Alpha) from [Lazurio/t3code](https://github.com/Lazurio/t3code). That repository keeps its name. In agent documentation, Lazurio App (Alpha) means the installed client in this repository.
- **Target.** Lazurio Chat (Beta) is planned as a separate web distribution. Creating its proposed repository `Lazurio/lazurio-chat` requires separate approval. An Environment would serve either distribution to the same installed app. Trying Beta and returning to Alpha with work and data intact must require no reinstall. Each distribution must have its own packages, release channels and signer identity. A version number cannot switch distributions.
- **History.** The plan to build the app on T3 Code Desktop in `Lazurio/lazurio-app-v2` has ended. There is no v2 release or migration to pursue. Reuse of parts or tests requires a separate inventory. Any archival decision comes after trials and needs separate approval.
- **Development.** This repository is in active development (product owner, 2026-12-27). The earlier limit to critical `0.1.x` maintenance and the freeze of the tab UI belonged to the v2 plan and ended with it. New work follows [AGENTS.md](AGENTS.md).

## Other clients

The phone app for iPhone, iPad and Android is in preparation. It will show the same web chat over its own app-only connection, without mobile browser extensions. It is two small native apps, in Swift and Kotlin, in `apps/mobile` of this repository ([ADR 0010](docs/adr/0010-phone-app.md)). Building starts only after a trial on physical iOS and Android devices shows that the chat returns after wake and network changes. Notifications come later, through Lazurio's own service and never through T3 Connect. They say only that an agent is waiting, without names or content.

An optional system Tailscale installation needs its own approved node. Web access requires no T3 pairing. Pairing an unmodified upstream T3 Code desktop or mobile client is a separate possibility that requires real tests for each client before it can be offered. Neither network reachability nor a pairing code grants access. Lazurio Auth must authorize access. Revocation must take effect within 300 seconds, including for open connections and running work (0252).

## Working here

Read [AGENTS.md](AGENTS.md) for the scope of work and commands, [ADR 0001](docs/adr/0001-technological-foundation.md) for the Electron, Go and Rust foundation and page restrictions, and [ADR 0005](docs/adr/0005-installers-updates-and-channels.md) for this app's updates.

Licensed under the [Elastic License 2.0](LICENSE). Parts taken from T3 Code keep their MIT license ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).
