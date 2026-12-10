import { assert, describe, it } from "@effect/vitest";

import {
  appVersionArgument,
  helperBuild,
  tailnetResource,
  tailnetVersionInfo,
} from "./helper-build.ts";

describe("helperBuild", () => {
  it("gives a release build the app's version in both helpers", () => {
    const build = helperBuild({
      release: true,
      appVersion: "0.1.0-nightly.20261116.7",
      tailnetOutput: "bin/lazurio-tailnet",
    });
    assert.deepStrictEqual(build, {
      go: [
        "-C",
        "helpers/tailnet",
        "build",
        "-trimpath",
        "-tags",
        "ts_omit_c2n,ts_omit_netlog,ts_omit_peerapiserver",
        "-ldflags",
        "-X main.version=0.1.0-nightly.20261116.7",
        "-o",
        "bin/lazurio-tailnet",
        ".",
      ],
      cargo: ["build", "--locked", "--release"],
      cargoEnv: { LAZURIO_APP_VERSION: "0.1.0-nightly.20261116.7" },
    });
  });

  it("keeps a development build on the helpers' own development versions", () => {
    const build = helperBuild({ release: false, appVersion: "0.1.0", tailnetOutput: "bin/x" });
    assert.deepStrictEqual(build, {
      go: [
        "-C",
        "helpers/tailnet",
        "build",
        "-trimpath",
        "-tags",
        "ts_omit_c2n,ts_omit_netlog,ts_omit_peerapiserver",
        "-o",
        "bin/x",
        ".",
      ],
      cargo: ["build", "--locked"],
      // A development build never inherits the release's version from the shell.
      cargoEnv: { LAZURIO_APP_VERSION: undefined },
    });
  });

  it("refuses a release version that could carry another flag", () => {
    for (const appVersion of ["", "0.1", "0.1.0 -X main.other=1", "v0.1.0"]) {
      const build = helperBuild({ release: true, appVersion, tailnetOutput: "bin/x" });
      assert.deepStrictEqual(build, { invalidVersion: appVersion });
    }
  });
});

describe("appVersionArgument", () => {
  it("reads --app-version and nothing else", () => {
    assert.strictEqual(appVersionArgument(["--release", "--app-version", "0.2.0"]), "0.2.0");
    assert.isUndefined(appVersionArgument(["--release"]));
  });
});

describe("the tailnet helper's Windows resource", () => {
  it("names the helper for a person, with the app's version in numbers and in words", () => {
    const info = tailnetVersionInfo("0.1.15-nightly.20261209.159");
    assert.strictEqual(info.StringFileInfo.FileDescription, "Lazurio App – síťový pomocník");
    assert.strictEqual(info.StringFileInfo.ProductName, "Lazurio App");
    assert.strictEqual(info.StringFileInfo.FileVersion, "0.1.15-nightly.20261209.159");
    assert.deepStrictEqual(info.FixedFileInfo.FileVersion, {
      Major: 0,
      Minor: 1,
      Patch: 15,
      Build: 0,
    });
  });

  it("makes the resource the Go linker takes for windows/amd64, with the given icon", () => {
    assert.deepStrictEqual(
      tailnetResource({ icon: "C:/b/lazurio.ico", versionInfo: "C:/b/v.json" }),
      [
        "-C",
        "helpers/tailnet",
        "tool",
        "goversioninfo",
        "-64",
        "-icon",
        "C:/b/lazurio.ico",
        "-o",
        "resource_windows_amd64.syso",
        "C:/b/v.json",
      ],
    );
  });
});
