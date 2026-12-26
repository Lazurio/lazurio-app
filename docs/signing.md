# Signing Lazurio App

Lazurio App is signed by Lazurio's own identities: on macOS with a Developer ID Application certificate, with notarization, and on Windows with Microsoft's Artifact Signing. Stable Mac builds require the Apple identity. A nightly without it can still build ad hoc ([ADR 0005](adr/0005-installers-updates-and-channels.md), point 7). Nothing secret goes into this repository, a log or a chat.

## Where the identities live

The Mac's identity lives in the GitHub Environment **`lazurio-app-signing`** of `Lazurio/lazurio-app`. Only the `build` job of `release.yml` uses it. The Windows identity lives apart, in `lazurio-app-windows-signing` (Windows: Artifact Signing below).

**Deployment refs:** set the Environment to `main` and the tags `v*`, so that no pull request and no other branch can read it.

**Windows signs only a stable build, never from `lazurio-app-signing`**; see Windows: Artifact Signing below. The rest of this part is about the Mac.

**Which channels sign** is set by the repository variable `LAZURIO_APP_SIGNED_CHANNELS`. A build of a channel not in it takes the Environment `lazurio-app-unsigned`, which holds no identity. Omitting stable blocks the stable Mac build.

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

- **A Mac signs only with its complete set**: all five Apple secrets and `APPLE_TEAM_ID`. A partial set produces a warning. A missing or incomplete Apple identity blocks stable before packaging. A stable Windows build is stricter: without its complete set it stops the run.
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
  - on a Mac also the app inside the disk image a person downloads. Stable also requires a signed, timestamped and separately notarized disk image for each architecture. The build verifies its Developer ID team, stapled ticket and Gatekeeper assessment before mounting it, then checks the executable architecture. The updater continues to use the signed app in the ZIP and its blockmap. Stable omits DMG update metadata because stapling changes the image. Nightly retains its existing behavior. The step mounts it read-only, gives its app the same checks, and fails the run unless its `CDHash` equals the unpacked app's (#182);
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

Windows signs **only a stable build, in the job `build-windows-stable`**. A nightly for Windows always builds unsigned in `lazurio-app-unsigned`, so no automatic run reaches the identity, and the Mac keeps its own path above. The six `AZURE_*` variables never go into `lazurio-app-signing`.

For a non-draft pull request matching the desktop update trial, a separate Windows runner prepares these same four packages and checks their contents again before importing the original module. The probe checks the export of `Invoke-TrustedSigning` without calling it. It has no signing identity, shared package cache or artifact upload. The trial runner separately exercises a synthetic module, a newer decoy and rejection cases before its temporary certificate test.

**Protect both Windows Environments before adding any key or signing configuration.** For each one, select custom deployment rules, allow only the exact tag of the latest verified nightly, and disable administrator bypass. Allow no branches, wildcards or other tags. Before each stable release for Windows, the administrator updates both rules to the same verified tag with the coordinator's go-ahead. These rules restrict the ref across workflows. Protect the tag against replacement and review the workflows at that commit.

| Environment                   | Approval                      | Holds                                                                                                               |
| ----------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `lazurio-app-windows-signing` | the signing approver alone    | the six `AZURE_*` variables and `LAZURIO_APP_WINDOWS_SEAL_RECIPIENT`, the certificate used to seal the signed files |
| `lazurio-app-windows-verify`  | no additional manual approval | only `LAZURIO_APP_WINDOWS_SEAL_KEY`, the key that opens the files                                                   |

Before storing the decryption key in either `lazurio-app-windows-verify` or `lazurio-app-stable`, protect both copies. Restrict both Environments to the same single tag. Prevent self-review and disable administrator bypass for publication. Neither Environment receives the Windows signing identity. The release job opens the files only after the stable approver authorizes publication.

- **Current workflow.** Both signing and stable publication require the single user identified by `RELEASE_STABLE_APPROVER_ID`. Approve each step separately.
- **Proposed workflow ([#356](https://github.com/Lazurio/lazurio-app/pull/356)).** Only after verifying the new workflow and preflight on the selected nightly tag and checking the live Environment settings, use `RELEASE_WINDOWS_SIGNING_APPROVER_ID` for the single signing reviewer. Publication uses the stable Environment reviewers described in [ADR 0005](adr/0005-installers-updates-and-channels.md).

**What a stable run does:**

1. **The plan and guard** require the exact `refs/tags/<latest-nightly-tag>` and the matching full commit SHA. A different tag at the same commit fails. The guard reads each Windows Environment's deployment rules independently. Both the reported total and the returned list must show exactly one rule of type `tag` matching the run. Missing or unreadable protection data stops the run before the signing job. The signing and publication approvals remain separate.
2. **Pinned signing tooling** (`scripts/prepare-trusted-signing.ts`, `apps/desktop/scripts/sign-windows-trusted.ts`, `apps/desktop/electron-builder.windows-signing.yml`): `electron-builder`'s built-in `azureSignOptions` runs `Install-Module -Name TrustedSigning -MinimumVersion 0.5.0 -Force` on every build and relies on module auto-loading. Instead, `build-windows-stable` verifies exact SHA-256 digests before extraction and before signing, routes signing through `win.signtoolOptions.sign`, and runs `Invoke-TrustedSigning` with `$PSModuleAutoloadingPreference = 'None'` and `Import-Module -Name <absolute path to TrustedSigning.psd1> -RequiredVersion 0.5.8`. The loader checks the loaded module’s GUID, version, root path and exported function. All four packages satisfy ADR 0001 point 5 (more than seven days old) and declare zero transitive NuGet dependencies:

   | Package                            | Version              | Published (UTC) | Source                                                                                                                                           | SHA-256                                                            |
   | ---------------------------------- | -------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
   | `TrustedSigning`                   | `0.5.8`              | `2025-07-11`    | `https://www.powershellgallery.com/api/v2/package/TrustedSigning/0.5.8`                                                                          | `a6efb194854ccf028249db9549c3fddc1160a2d6f6e83c4b608bc89050c43bbd` |
   | `Microsoft.Windows.SDK.BuildTools` | `10.0.26100.4188`    | `2025-05-19`    | `https://api.nuget.org/v3-flatcontainer/microsoft.windows.sdk.buildtools/10.0.26100.4188/microsoft.windows.sdk.buildtools.10.0.26100.4188.nupkg` | `180deb372659029864c10a0c04787833234d64aacd1d2c0661d2c00295d8e022` |
   | `Microsoft.Trusted.Signing.Client` | `1.0.95`             | `2025-06-23`    | `https://api.nuget.org/v3-flatcontainer/microsoft.trusted.signing.client/1.0.95/microsoft.trusted.signing.client.1.0.95.nupkg`                   | `3bfcf1e0a3cb42af1692f0a8ed45c15de070c2de86f28a59b2795d904d8a920f` |
   | `sign`                             | `0.9.1-beta.24469.1` | `2024-09-30`    | `https://api.nuget.org/v3-flatcontainer/sign/0.9.1-beta.24469.1/sign.0.9.1-beta.24469.1.nupkg`                                                   | `08547275544d32ecc1fadac466b93da6b71075a98e9a72c21124f8b8c2340019` |

3. **`build-windows-stable`** stops at once without the complete set of names. It prepares the pinned tooling before `azure/login`, builds, signs the app, the helpers, the engine, `elevate.exe`, the uninstaller and the installer through the pinned hook, and writes `publisherName` into `resources/app-update.yml`.
4. **Before anything leaves**, `scripts/check-windows-signatures.ts` checks every `.exe` of the installer and of `win-unpacked`: a valid signature, the publisher, a timestamp. It also checks that `app-update.yml` names exactly that publisher for this repository's feed over HTTPS. Only after these checks does the signing step emit a job output with two SHA-256 digests. The first covers the configured publisher. The second binds that digest to the installer’s SHA-256 and actual signer subject. The verify job trusts this output from its dependency in the same workflow run.
5. **The job then seals the release's Windows files** with CMS for the recipient certificate. It uploads only the sealed file, for one day. It neither attests nor uploads a readable file.
6. **`verify-windows-stable`** runs on a clean runner without the identity. It opens the sealed file and checks each file's SHA-256 against the signed build's list. Before installation it checks the installer’s signature, timestamp and binding to the signing job. Missing or inconsistent evidence stops the job. It then installs the app for the user and checks that the single publisher in the installed update configuration matches the signing job’s digest. It verifies all installed signatures against that publisher (uninstaller included) and runs `apps/desktop/trial/signed-acceptance.ps1` (verifying exact candidate version from `app.asar`, installed EXE/ASAR SHA-256, preserved user data and DPAPI key, and signature-specific refusal of unsigned and foreign-signed updates). Only then does it attest exactly those files. It uploads nothing.
7. **The release job** opens the Windows files only after the approver let it run. It checks their SHA-256 and the verify job's provenance, then publishes them with the Mac's.

If any step fails, nothing is published or attested, and the sealed file expires. A new attempt is a new run with new approvals.

**Setting up the identity** follows Microsoft's validation of the Organization's identity:

1. **Create a certificate profile** (Public Trust) in the Artifact Signing account.
2. **Register an app in Entra.**
   - Give it one federated credential for GitHub, for the Environment only: subject `repo:Lazurio@309688040/lazurio-app@1458087659:environment:lazurio-app-windows-signing`.
   - Give it the role Certificate Profile Signer on that profile alone.
3. **Fill in the six `AZURE_*` variables** in `lazurio-app-windows-signing`.

The first signed Windows build installs over an unsigned one. From then on the app refuses an update that is not signed by `AZURE_SIGNING_PUBLISHER`, so every later stable release for Windows must be signed, and the identity must stay available. A signed install that switched to the Nightly channel would refuse the unsigned nightlies. People stay on Stable until a supported way back is proven.
