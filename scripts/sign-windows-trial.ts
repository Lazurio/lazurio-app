// Ephemeral test-certificate signer used ONLY by the synthetic signed-acceptance dry run in
// .github/workflows/desktop-update-trial.yml. Refuses to sign with any certificate whose Subject
// is not the dedicated CI trial name (`CN=Lazurio CI Trial Ephemeral Signer`), uses no secret or
// external network, and proves electron-builder's `.ts` `signtoolOptions.sign` hook on Windows.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const TRIAL_EPHEMERAL_SUBJECT = "CN=Lazurio CI Trial Ephemeral Signer";

class TrialSigningFailed extends Schema.TaggedError<TrialSigningFailed>()("TrialSigningFailed", {
  file: Schema.String,
  exitCode: Schema.Number,
}) {
  override get message(): string {
    return `ephemeral trial signing exited with code ${this.exitCode} for ${this.file}`;
  }
}

const EPHEMERAL_SIGN_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$thumbprint = $env:LAZURIO_TRIAL_CERT_THUMBPRINT",
  "$expectedSubject = $env:LAZURIO_TRIAL_CERT_SUBJECT",
  "$file = $env:LAZURIO_TRIAL_SIGN_FILE",
  "if ([string]::IsNullOrWhiteSpace($thumbprint) -or [string]::IsNullOrWhiteSpace($file)) { throw 'Missing trial signing parameters.' }",
  '$cert = Get-Item -LiteralPath "Cert:\\CurrentUser\\My\\$thumbprint"',
  'if ($cert.Subject -cne $expectedSubject) { throw "Refusing to sign with unexpected certificate subject: $($cert.Subject)" }',
  "$result = Set-AuthenticodeSignature -LiteralPath $file -Certificate $cert -HashAlgorithm SHA256",
  "if ($result.Status -ne 'Valid') { throw \"Trial signature was not Valid ($($result.Status)): $file\" }",
].join("\n");

const signTrialFile = Effect.fn("signTrialFile")(function* (file: string) {
  const thumbprint = yield* Config.String("LAZURIO_TRIAL_CERT_THUMBPRINT");
  const pwsh = yield* Config.String("LAZURIO_APP_PWSH").pipe(Config.withDefault("pwsh"));
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(pwsh, ["-NoProfile", "-NonInteractive", "-Command", EPHEMERAL_SIGN_SCRIPT], {
      stdout: "inherit",
      stderr: "inherit",
      extendEnv: true,
      env: {
        LAZURIO_TRIAL_CERT_THUMBPRINT: thumbprint,
        LAZURIO_TRIAL_CERT_SUBJECT: TRIAL_EPHEMERAL_SUBJECT,
        LAZURIO_TRIAL_SIGN_FILE: file,
      },
    }),
  );
  const exitCode = Number(yield* child.exitCode);
  if (exitCode !== 0) return yield* new TrialSigningFailed({ file, exitCode });
}, Effect.scoped);

export default function sign(configuration: { readonly path: string }): Promise<void> {
  return signTrialFile(configuration.path).pipe(
    Effect.provide(NodeServices.layer),
    Effect.runPromise,
  );
}
