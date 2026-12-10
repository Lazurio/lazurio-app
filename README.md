# Lazurio App (Alpha)

> **Maintenance-only legacy repository:** This repository holds **Lazurio App (Alpha)**, the earlier Electron web-wrapper generation kept strictly for critical pilot fixes (decisions `0241` and `0248` in the [Lazurio decision register](https://github.com/Lazurio/LazurioPlatform/blob/main/docs/decision-register.md)). Active development of unified **Lazurio App** (built on the `Lazurio/t3code` → `Lazurio/lazurio-chat` thin fork) lives in **[`Lazurio/lazurio-app-v2`](https://github.com/Lazurio/lazurio-app-v2)**.

The legacy native web-wrapper for Lazurio on macOS and Windows. It shows the web Lazurio of a person's Environments, reaches them through its own built-in tailnet node without Tailscale installed, and carries the Device's capabilities, so that the agents of an Environment may use the computer's apps while its owner allows it.

- **Foundation:** TypeScript with Effect on Electron, a tailnet helper in Go and a Device helper in Rust, speaking Protocol Buffers ([docs/adr/0001](docs/adr/0001-technological-foundation.md)).
- **Working on it:** [AGENTS.md](AGENTS.md) has the layout, the commands and the rules.

Licensed under the [Elastic License 2.0](LICENSE). Parts taken from T3 Code keep their MIT license ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).
