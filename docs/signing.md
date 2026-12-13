# Signing Lazurio App

Lazurio App is signed by Lazurio's own identities: on macOS with a Developer ID Application certificate, with notarization, and on Windows with Microsoft's Artifact Signing. Until an identity is in place, `release.yml` builds exactly as before: Windows unsigned and the Mac ad hoc ([ADR 0005](adr/0005-installers-updates-and-channels.md), point 7). Nothing secret goes into this repository, a log or a chat.

## Where the identities live

The Mac's identity lives in the GitHub Environment **`lazurio-app-signing`** of `Lazurio/lazurio-app`. Only the `build` job of `release.yml` uses it. The Windows identity lives apart, in `lazurio-app-windows-signing` (Windows: Artifact Signing below).

**Deployment refs:** set the Environment to `main` and the tags `v*`, so that no pull request and no other branch can read it.

**Windows signs only a stable build, never from `lazurio-app-signing`**; see Windows: Artifact Signing below. The rest of this part is about the Mac.

**Which channels sign** is set by the repository variable `LAZURIO_APP_SIGNED_CHANNELS`. A build of a channel not in it takes the Environment `lazurio-app-unsigned`, which holds no identity, and builds as before.

- **`nightly stable`** (the default, also when the variable is unset): every nightly is signed. Whatever review lets into `main` comes out signed. `lazurio-app-signing` has no required reviewer, and Publication stays at the gate `lazurio-app-stable`.
- **`stable`:** only a stable build signs. Stable builds run from a nightly's tag. Give `lazurio-app-signing` a required reviewer, so that no build reaches the identities before someone approves it.

**Create the Environment with these rules before adding a secret.** A workflow run creates it by itself, but without any rules. The six `AZURE_*` names in the table go into `lazurio-app-windows-signing`, never into `lazurio-app-signing`.

| Name                      | Kind     | What it is                                                                            |
| ------------------------- | -------- | ------------------------------------------------------------------------------------- |
| `CSC_LINK`                | secret   | the Developer ID Application certificate with its private key, a `.p12` in base64     |
| `CSC_KEY_PASSWORD`        | secret   | the `.p12`'s password                                                                 |
| `APPLE_API_KEY_P8`        | secret   | the App Store Connect API key for notarization, the `.p8` file's text                 |
| `APPLE_API_KEY_ID`        | secret   | that key's ID                                                                         |
| `APPLE_API_ISSUER`        | secret   | the issuer ID of the App Store Connect team                                           |
| `APPLE_TEAM_ID`           | variable | the Apple team, 10 characters; not secret                                             |
| `AZURE_TENANT_ID`         | variable | the Entra tenant of Artifact Signing                                                  |
| `AZURE_CLIENT_ID`         | variable | the app registration that GitHub's OIDC token signs in as; it has no secret           |
| `AZURE_SIGNING_ENDPOINT`  | variable | the account's endpoint, for example `https://weu.codesigning.azure.net`               |
| `AZURE_SIGNING_ACCOUNT`   | variable | the Artifact Signing account's name                                                   |
| `AZURE_SIGNING_PROFILE`   | variable | the certificate profile (Public Trust)                                                |
| `AZURE_SIGNING_PUBLISHER` | variable | the publisher exactly as in the certificate's subject; updates are checked against it |

- **A Mac signs only with its complete set**: all five Apple secrets and `APPLE_TEAM_ID`. With a partial set, as while someone enters them one by one, the build stays as before. The step Signing identities names what is missing in a warning, and no run fails on it. A stable Windows build is stricter: without its complete set it stops the run.
- **Before a Mac build signs, the step Developer ID certificate opens the certificate with OpenSSL 3.** It stops the run with the reason:
  - when `CSC_KEY_PASSWORD` does not open the certificate in `CSC_LINK`;
  - when the password opens it only without spaces or line ends;
  - when the certificate is not a Developer ID Application of `APPLE_TEAM_ID`.

  The step seals the certificate again the way `security import` reads it, under a password of the run, in `RUNNER_TEMP` only. A `.p12` exported by OpenSSL 3 works that way too, and macOS would otherwise refuse it with the same words as a wrong password.

- **A Mac build that signs:**
  - The build then has hardened runtime and is notarized, and the ticket is stapled.
  - It carries `macSelfUpdate=true`, so that it updates itself through Squirrel.Mac.
  - The notary key exists as a file only on the runner, during the Package step.
- **The stable Windows build** signs in to Azure with GitHub's OIDC token (`azure/login`) and holds no client secret.
- **The Signature step proves a signed build:**
  - on a Mac, that the authority is a Developer ID Application of the team `APPLE_TEAM_ID`, then `codesign --verify --deep --strict`, the Apple Events entitlement, `spctl --assess` and `xcrun stapler validate`. A build that kept its ad hoc signature fails the run;
  - on a Mac also the app inside the disk image a person downloads. The disk image itself is not signed. The step mounts it read-only, gives its app the same checks, and fails the run unless its `CDHash` equals the unpacked app's (#182);
  - on Windows, the steps of Windows: Artifact Signing below check every `.exe` and the installed copy.

## What the Apple account holder does

The account holder supplies these, in order:

1. **Accept the license and pay.** Only the account holder can. The membership then becomes active.
2. **Read the Team ID** in Membership details and put it in `APPLE_TEAM_ID`.
3. **Create the certificate on their own Mac.**
   - In Keychain Access, use Certificate Assistant → Request a Certificate…, saved to disk. The private key is made there and stays in their Keychain.
   - Upload the request at developer.apple.com → Certificates → Developer ID Application (G2).
   - Download the certificate and open it, so that it joins the key in the Keychain.
   - Export both as a `.p12` with a strong password.
   - Put the `.p12` in base64 in `CSC_LINK` and the password in `CSC_KEY_PASSWORD`.
4. **Create a team API key for notarization** in App Store Connect → Users and Access → Integrations → Team Keys, with the role Developer. Its `.p8` can be downloaded only once. Put its text in `APPLE_API_KEY_P8`, and the Key ID and the Issuer ID in the two secrets for them.
5. **Back up** the `.p12` with its password and the `.p8` in the Organization's vault, and keep a second copy offline.
   - A lost key means a new certificate.
   - Revoke the certificate only after a leak: a revoked Developer ID can stop releases already out from opening.

## Windows: Artifact Signing

Windows signs **only a stable build, in the job `build-windows-stable`**. A nightly for Windows always builds unsigned in `lazurio-app-unsigned`, so no automatic run reaches the identity, and the Mac keeps its own path above. The six `AZURE_*` variables never go into `lazurio-app-signing` (LZD-0017, task-2026-12-13-171).

**Two Environments, which a workflow run must not create by itself:**

| Environment                   | Rules                                                                                                                                                         | Holds                                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `lazurio-app-windows-signing` | exactly one deployment rule, the tag of the nightly being released, and no branch; the stable approver as its only required reviewer; no administrator bypass | the six `AZURE_*` variables and `LAZURIO_APP_WINDOWS_SEAL_RECIPIENT`, the certificate the signed files are sealed for |
| `lazurio-app-windows-verify`  | a deployment policy                                                                                                                                           | `LAZURIO_APP_WINDOWS_SEAL_KEY`, the key that opens them                                                               |

`lazurio-app-stable` holds the same `LAZURIO_APP_WINDOWS_SEAL_KEY`, so that the release job opens the files only once the approver let it run. Before each stable release for Windows, the Environment's administrator sets its tag rule to the new nightly's tag, with the coordinator's go-ahead.

**What a stable run does:**

1. **The guard** (`scripts/check-release-environment.ts`) stops the run unless the run's ref is a nightly's tag, `lazurio-app-windows-signing` opens to that tag alone with the rules above, and `lazurio-app-windows-verify` exists with a policy. Only then may the approver let `build-windows-stable` reach the identity.
2. **Pinned signing tooling** (`scripts/prepare-trusted-signing.ts`, `scripts/sign-windows-trusted.ts`, `apps/desktop/electron-builder.windows-signing.yml`): `electron-builder`'s built-in `azureSignOptions` runs `Install-Module -Name TrustedSigning -MinimumVersion 0.5.0 -Force` on every build and relies on module auto-loading. Instead, `build-windows-stable` verifies exact SHA-256 digests before extraction and before signing, routes signing through `win.signtoolOptions.sign`, and runs `Invoke-TrustedSigning` with `$PSModuleAutoloadingPreference = 'None'` and `Import-Module -LiteralPath ... -RequiredVersion 0.5.8`. All four packages satisfy ADR 0001 point 5 (more than seven days old) and declare zero transitive NuGet dependencies:

   | Package                            | Version              | Published (UTC) | Source                                                                                                                                           | SHA-256                                                            |
   | ---------------------------------- | -------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
   | `TrustedSigning`                   | `0.5.8`              | `2025-07-11`    | `https://www.powershellgallery.com/api/v2/package/TrustedSigning/0.5.8`                                                                          | `a6efb194854ccf028249db9549c3fddc1160a2d6f6e83c4b608bc89050c43bbd` |
   | `Microsoft.Windows.SDK.BuildTools` | `10.0.26100.4188`    | `2025-05-19`    | `https://api.nuget.org/v3-flatcontainer/microsoft.windows.sdk.buildtools/10.0.26100.4188/microsoft.windows.sdk.buildtools.10.0.26100.4188.nupkg` | `180deb372659029864c10a0c04787833234d64aacd1d2c0661d2c00295d8e022` |
   | `Microsoft.Trusted.Signing.Client` | `1.0.95`             | `2025-06-23`    | `https://api.nuget.org/v3-flatcontainer/microsoft.trusted.signing.client/1.0.95/microsoft.trusted.signing.client.1.0.95.nupkg`                   | `3bfcf1e0a3cb42af1692f0a8ed45c15de070c2de86f28a59b2795d904d8a920f` |
   | `sign`                             | `0.9.1-beta.24469.1` | `2024-09-30`    | `https://api.nuget.org/v3-flatcontainer/sign/0.9.1-beta.24469.1/sign.0.9.1-beta.24469.1.nupkg`                                                   | `08547275544d32ecc1fadac466b93da6b71075a98e9a72c21124f8b8c2340019` |

3. **`build-windows-stable`** stops at once without the complete set of names. It prepares the pinned tooling before `azure/login`, builds, signs the app, the helpers, the engine, `elevate.exe`, the uninstaller and the installer through the pinned hook, and writes `publisherName` into `resources/app-update.yml`.
4. **Before anything leaves**, `scripts/check-windows-signatures.ts` checks every `.exe` of the installer and of `win-unpacked`: a valid signature, the publisher, a timestamp. It also checks that `app-update.yml` names exactly that publisher for this repository's feed over HTTPS.
5. **The job then seals the release's Windows files** with CMS for the recipient certificate. It uploads only the sealed file, for one day. It neither attests nor uploads a readable file.
6. **`verify-windows-stable`** runs on a clean runner without the identity. It opens the sealed file and checks each file's SHA-256 against the signed build's list. It installs the app for the user, checks the installed copy (uninstaller included), and runs `apps/desktop/trial/signed-acceptance.ps1` (verifying exact candidate version from `app.asar`, installed EXE/ASAR SHA-256, preserved user data and DPAPI key, and signature-specific refusal of unsigned and foreign-signed updates). Only then does it attest exactly those files. It uploads nothing.
7. **The release job** opens the Windows files only after the approver let it run. It checks their SHA-256 and the verify job's provenance, then publishes them with the Mac's.

If any step fails, nothing is published or attested, and the sealed file expires. A new attempt is a new run with new approvals.

**Setting up the identity** follows Microsoft's validation of the Organization's identity:

1. **Create a certificate profile** (Public Trust) in the Artifact Signing account.
2. **Register an app in Entra.**
   - Give it one federated credential for GitHub, for the Environment only: subject `repo:Lazurio@309688040/lazurio-app@1458087659:environment:lazurio-app-windows-signing`.
   - Give it the role Certificate Profile Signer on that profile alone.
3. **Fill in the six `AZURE_*` variables** in `lazurio-app-windows-signing`.

The first signed Windows build installs over an unsigned one. From then on the app refuses an update that is not signed by `AZURE_SIGNING_PUBLISHER`, so every later stable release for Windows must be signed, and the identity must stay available. A signed install that switched to the Nightly channel would refuse the unsigned nightlies. People stay on Stable until a supported way back is proven.
