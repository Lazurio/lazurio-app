// Exercise the same config, workspace detection, hook resolver and Windows signing queue as
// packaging, without building the app. Only the disposable trial signs the inert probe script.
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import { AppInfo, Packager, WinPackager } from "electron-builder";

const probe = Effect.gen(function* () {
  const sample = yield* Config.String("LAZURIO_TRIAL_SAMPLE");
  const mode = yield* Config.String("TRIAL_MODE");
  if (mode !== "hook") return false;
  const info = new Packager({ config: "trial/electron-builder.trial-signed.yml" });
  yield* Effect.promise(() => info.validateConfig());
  const win = info.config.win;
  if (
    win?.signtoolOptions?.sign !== "./scripts/sign-windows-trial.ts" ||
    win.azureSignOptions != null
  ) {
    return false;
  }
  // These are the initialization steps in Packager.build before it packages any targets.
  info._appInfo = new AppInfo(info, null);
  return yield* Effect.promise(() => new WinPackager(info).signIf(sample));
});

if (!(await Effect.runPromise(probe))) process.exitCode = 1;
