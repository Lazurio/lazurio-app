// End-to-end, on Windows only: the helpers' executables that pnpm build:helpers made carry the
// app's icon and a file description, so Windows names them in words a person understands, as in
// the firewall's question about the tailnet helper. Read with Windows PowerShell from each file.
// @effect-diagnostics-next-line nodeBuiltinImport:off - Asks Windows PowerShell about the files.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Resolves the helpers on disk.
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@lazurio/app-shared/HostProcess";
import * as Effect from "effect/Effect";

const REPOSITORY = NodePath.resolve(import.meta.dirname, "..", "..", "..");

// The number of icons in the file (ExtractIconEx with index -1) and its FileDescription.
const SCRIPT = `
Add-Type -Namespace Lazurio -Name Shell -MemberDefinition '[DllImport("shell32.dll", CharSet = CharSet.Unicode)] public static extern uint ExtractIconEx(string file, int index, IntPtr[] large, IntPtr[] small, uint count);'
$path = $env:LAZURIO_HELPER
$icons = [Lazurio.Shell]::ExtractIconEx($path, -1, $null, $null, 0)
$description = (Get-Item $path).VersionInfo.FileDescription
[Console]::OutputEncoding = [Text.Encoding]::UTF8
ConvertTo-Json -Compress @{ icons = $icons; description = $description }
`;

const resources = (path: string): { readonly icons: number; readonly description: string } =>
  JSON.parse(
    NodeChildProcess.execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", SCRIPT],
      { encoding: "utf8", env: { ...process.env, LAZURIO_HELPER: path } },
    ),
  ) as { readonly icons: number; readonly description: string };

describe("the helpers' executables on Windows", () => {
  it.effect.each([
    {
      path: NodePath.join(REPOSITORY, "helpers", "tailnet", "bin", "lazurio-tailnet.exe"),
      description: "Lazurio App – síťový pomocník",
    },
    {
      path: NodePath.join(REPOSITORY, "helpers", "device", "target", "debug", "lazurio-device.exe"),
      description: "Lazurio App – pomocník zařízení",
    },
  ])("carries the app's icon and says what it is: $description", ({ path, description }) =>
    Effect.flatMap(HostProcess.Platform, (platform) =>
      Effect.sync(() => {
        if (platform !== "win32") return;
        const found = resources(path);
        assert.isAbove(found.icons, 0, `an icon in ${path}`);
        assert.strictEqual(found.description, description);
      }),
    ),
  );
});
