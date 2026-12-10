// How `pnpm build:helpers` builds the two helpers. A release build carries the app's version, so
// that a packaged app's window and its helpers' Hello name the version that runs
// (Lazurio/lazurio-app#22): Go through -ldflags -X main.version, Rust through LAZURIO_APP_VERSION.

// Every build of the tailnet helper leaves out the control server's requests for debug data, network
// flow logs and the node's API for its peers; the helper refuses to run without these tags
// (helpers/tailnet/harden.go).
const TAILNET_TAGS = "ts_omit_c2n,ts_omit_netlog,ts_omit_peerapiserver";

// The versions of ADR 0005, point 3, and nothing that could carry a flag into -ldflags.
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/u;

export interface HelperBuild {
  readonly go: ReadonlyArray<string>;
  readonly cargo: ReadonlyArray<string>;
  // An undefined value keeps a variable of the parent environment out of the build.
  readonly cargoEnv: Readonly<Record<string, string | undefined>>;
}

export const helperBuild = (options: {
  readonly release: boolean;
  readonly appVersion: string;
  readonly tailnetOutput: string;
}): HelperBuild | { readonly invalidVersion: string } => {
  if (options.release && !VERSION.test(options.appVersion)) {
    return { invalidVersion: options.appVersion };
  }
  return {
    go: [
      "-C",
      "helpers/tailnet",
      "build",
      "-trimpath",
      "-tags",
      TAILNET_TAGS,
      ...(options.release ? ["-ldflags", `-X main.version=${options.appVersion}`] : []),
      "-o",
      options.tailnetOutput,
      ".",
    ],
    cargo: ["build", "--locked", ...(options.release ? ["--release"] : [])],
    cargoEnv: { LAZURIO_APP_VERSION: options.release ? options.appVersion : undefined },
  };
};

// `--app-version <version>` when given, for the release workflow's planned version.
export const appVersionArgument = (argv: ReadonlyArray<string>): string | undefined => {
  const index = argv.indexOf("--app-version");
  return index === -1 ? undefined : argv[index + 1];
};

// On Windows each helper's executable carries the app's icon and a file description, so Windows
// names it in words a person understands, as in the firewall's question about the tailnet helper.
// The Device helper embeds its own in build.rs from LAZURIO_APP_ICON and the version.
const TAILNET_DESCRIPTION = "Lazurio App – síťový pomocník";

const versionNumbers = (version: string) => {
  const [major = 0, minor = 0, patch = 0] = version
    .split(/[.-]/u)
    .slice(0, 3)
    .map((part) => Number.parseInt(part, 10) || 0);
  return { Major: major, Minor: minor, Patch: patch, Build: 0 };
};

// goversioninfo's input for the tailnet helper (helpers/tailnet, `go tool goversioninfo`).
export const tailnetVersionInfo = (version: string) => ({
  FixedFileInfo: {
    FileVersion: versionNumbers(version),
    ProductVersion: versionNumbers(version),
    FileFlagsMask: "3f",
    FileFlags: "00",
    FileOS: "040004",
    FileType: "01",
    FileSubType: "00",
  },
  StringFileInfo: {
    CompanyName: "Lazurio",
    FileDescription: TAILNET_DESCRIPTION,
    FileVersion: version,
    InternalName: "lazurio-tailnet",
    LegalCopyright: "Copyright © 2026 Lazurio",
    OriginalFilename: "lazurio-tailnet.exe",
    ProductName: "Lazurio App",
    ProductVersion: version,
  },
  VarFileInfo: { Translation: { LangID: "0409", CharsetID: "04B0" } },
});

// The resource the Go linker takes for windows/amd64 by its name, next to the helper's source.
export const tailnetResource = (options: {
  readonly icon: string;
  readonly versionInfo: string;
}): ReadonlyArray<string> => [
  "-C",
  "helpers/tailnet",
  "tool",
  "goversioninfo",
  "-64",
  "-icon",
  options.icon,
  "-o",
  "resource_windows_amd64.syso",
  options.versionInfo,
];
