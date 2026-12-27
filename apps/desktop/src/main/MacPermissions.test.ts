import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { DevicePermissions } from "../shared/bridge.ts";
import { permissionStep } from "../shared/macPermissions.ts";
import * as MacPermissions from "./MacPermissions.ts";

// macOS as MacPermissions sees it: the test sets what is allowed and records what it was asked.
const fakeMac = (allowed: { accessibility: boolean; screen: boolean }) => {
  const calls: Array<string> = [];
  // What the guide's capture answers: whether it went through.
  const capture = { goesThrough: true };
  const system: MacPermissions.PermissionSystem = {
    read: Effect.sync(() => {
      calls.push("read");
      return { ...allowed };
    }),
    enlist: (kind) =>
      Effect.sync(() => {
        calls.push(`enlist ${kind}`);
      }),
    openPane: (address) =>
      Effect.sync(() => {
        calls.push(`open ${address}`);
      }),
    restart: Effect.sync(() => {
      calls.push("restart");
    }),
    captureOnce: Effect.sync(() => {
      calls.push("capture");
      return capture.goesThrough;
    }),
  };
  return { allowed, calls, capture, system };
};

// The guide's file, in memory: what a start finds, and what the app wrote last.
const memoryStore = (found: MacPermissions.GuideRecord = {}) => {
  const saved = { record: found };
  const store: MacPermissions.GuideStore = {
    read: Effect.sync(() => saved.record),
    write: (record) =>
      Effect.sync(() => {
        saved.record = record;
      }),
  };
  return { saved, store };
};

const start = (
  mac: ReturnType<typeof fakeMac>,
  options: { readonly found?: MacPermissions.GuideRecord; readonly offer?: boolean } = {},
) => {
  const memory = memoryStore(options.found);
  return MacPermissions.make({
    platform: "darwin",
    system: mac.system,
    store: memory.store,
    offer: options.offer ?? true,
  }).pipe(Effect.map((permissions) => ({ permissions, saved: memory.saved })));
};

const shown = (permissions: MacPermissions.MacPermissions): DevicePermissions => {
  const now = permissions.current();
  if (now === undefined) return assert.fail("no permissions shown");
  return now;
};

const ACCESSIBILITY_PANE =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
const SCREEN_PANE = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

describe("permissionStep", () => {
  const permissions = (over: Partial<DevicePermissions>): DevicePermissions => ({
    accessibility: false,
    screen: false,
    screenAsked: "never",
    capture: "unchecked",
    guide: "steps",
    ...over,
  });

  it("asks one thing at a time: Accessibility first, then Screen Recording", () => {
    assert.deepStrictEqual(permissionStep(permissions({ guide: "offer" })), { action: "offer" });
    assert.deepStrictEqual(permissionStep(permissions({})), { action: "accessibility" });
    assert.deepStrictEqual(permissionStep(permissions({ screen: true })), {
      action: "accessibility",
    });
    assert.deepStrictEqual(permissionStep(permissions({ accessibility: true })), {
      action: "screen-ask",
    });
    assert.deepStrictEqual(
      permissionStep(permissions({ accessibility: true, screenAsked: "now" })),
      { action: "screen-asked", questionShown: true },
    );
    // Asked in an earlier run: macOS asks no more, so the window's own button leads.
    assert.deepStrictEqual(
      permissionStep(permissions({ accessibility: true, screenAsked: "before" })),
      { action: "screen-asked", questionShown: false },
    );
    // Both allowed in the guide: its own capture first, then done.
    assert.deepStrictEqual(
      permissionStep(permissions({ accessibility: true, screen: true, guide: "done" })),
      { action: "capture-check", phase: "ready" },
    );
    assert.deepStrictEqual(
      permissionStep(
        permissions({ accessibility: true, screen: true, capture: "failed", guide: "done" }),
      ),
      { action: "capture-check", phase: "failed" },
    );
    assert.deepStrictEqual(
      permissionStep(
        permissions({ accessibility: true, screen: true, capture: "allowed", guide: "done" }),
      ),
      { action: "done" },
    );
    assert.deepStrictEqual(permissionStep(permissions({ accessibility: true, screen: true })), {
      action: "none",
    });
  });
});

describe("MacPermissions", () => {
  it.effect("offers the guide at the first start while one is missing, and opens the window", () =>
    Effect.gen(function* () {
      const mac = fakeMac({ accessibility: false, screen: true });
      const { permissions } = yield* start(mac);
      assert.isTrue(permissions.opensAtStart);
      assert.deepStrictEqual(permissions.current(), {
        accessibility: false,
        screen: true,
        screenAsked: "never",
        capture: "unchecked",
        guide: "offer",
      });
      // Reading asked macOS nothing.
      assert.deepStrictEqual(mac.calls, ["read"]);
    }),
  );

  it.effect("offers nothing when both are allowed, when switched off, or once answered", () =>
    Effect.gen(function* () {
      const both = yield* start(fakeMac({ accessibility: true, screen: true }));
      assert.isFalse(both.permissions.opensAtStart);
      assert.isUndefined(both.permissions.current());

      const noOffer = fakeMac({ accessibility: false, screen: false });
      const off = yield* start(noOffer, { offer: false });
      assert.isFalse(off.permissions.opensAtStart);
      assert.isUndefined(off.permissions.current());
      // Without the offer, as before 0.1.9: nothing is read before a switch.
      assert.deepStrictEqual(noOffer.calls, []);

      for (const answer of ["later", "finished"] as const) {
        const mac = fakeMac({ accessibility: false, screen: false });
        const { permissions } = yield* start(mac, { found: { answer } });
        assert.isFalse(permissions.opensAtStart);
        assert.isUndefined(permissions.current());
      }
    }),
  );

  it.effect("keeps Not now across starts, and shows the steps after a switch all the same", () =>
    Effect.gen(function* () {
      const mac = fakeMac({ accessibility: false, screen: false });
      const first = yield* start(mac);
      yield* first.permissions.answer("later");
      assert.deepStrictEqual(first.saved.record, { answer: "later" });
      assert.isUndefined(first.permissions.current());
      const again = yield* start(mac, { found: first.saved.record });
      assert.isUndefined(again.permissions.current());
      assert.isFalse(yield* again.permissions.allowSwitch);
      assert.strictEqual(shown(again.permissions).guide, "steps");
      assert.deepStrictEqual(permissionStep(shown(again.permissions)), {
        action: "accessibility",
      });
    }),
  );

  // A store whose writes wait until the test lets them finish, and what it saved last.
  const heldStore = Effect.gen(function* () {
    const writing = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const saved: { record: MacPermissions.GuideRecord; writes: number } = { record: {}, writes: 0 };
    const store: MacPermissions.GuideStore = {
      read: Effect.succeed({}),
      write: (record) =>
        Deferred.succeed(writing, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.andThen(
            Effect.sync(() => {
              saved.record = record;
              saved.writes += 1;
            }),
          ),
        ),
    };
    return { finish, saved, store, writing };
  });

  it.effect("shows an answer, to a read and to the window, only once it is written", () =>
    Effect.gen(function* () {
      const mac = fakeMac({ accessibility: false, screen: false });
      const held = yield* heldStore;
      const permissions = yield* MacPermissions.make({
        platform: "darwin",
        system: mac.system,
        store: held.store,
        offer: true,
      });
      const told: Array<DevicePermissions | undefined> = [];
      permissions.subscribe(() => told.push(permissions.current()));
      const before = permissions.current();
      const answered = yield* Effect.forkChild(permissions.answer("done"));
      yield* Deferred.await(held.writing);
      // The write is under way: a read, as a new window or another event's broadcast makes,
      // still finds the guide as it was, and the window has heard nothing.
      assert.deepStrictEqual(permissions.current(), before);
      assert.deepStrictEqual(told, []);
      yield* Deferred.succeed(held.finish, undefined);
      yield* Fiber.join(answered);
      assert.deepStrictEqual(held.saved.record, { answer: "finished" });
      assert.isUndefined(permissions.current());
      assert.deepStrictEqual(told, [undefined]);
    }),
  );

  it.effect("loses neither of two changes made at once", () =>
    Effect.gen(function* () {
      const mac = fakeMac({ accessibility: true, screen: false });
      const held = yield* heldStore;
      const permissions = yield* MacPermissions.make({
        platform: "darwin",
        system: mac.system,
        store: held.store,
        offer: true,
      });
      const answered = yield* Effect.forkChild(permissions.answer("start"));
      const asked = yield* Effect.forkChild(permissions.askScreen);
      yield* Deferred.await(held.writing);
      // The other change runs as far as it can while the first write waits: without one write at
      // a time it would start its own, from the record before the first.
      for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
      yield* Deferred.succeed(held.finish, undefined);
      yield* Fiber.join(answered);
      yield* Fiber.join(asked);
      assert.strictEqual(held.saved.writes, 2);
      assert.deepStrictEqual(held.saved.record, { answer: "started", screenAsked: true });
    }),
  );

  it.effect("lists the app for Accessibility with no question and opens its pane", () =>
    Effect.gen(function* () {
      const mac = fakeMac({ accessibility: false, screen: false });
      const { permissions } = yield* start(mac);
      yield* permissions.answer("start");
      mac.calls.length = 0;
      yield* permissions.openSettings("accessibility");
      assert.deepStrictEqual(mac.calls, ["enlist accessibility", `open ${ACCESSIBILITY_PANE}`]);
      assert.strictEqual(shown(permissions).screenAsked, "never");
    }),
  );

  it.effect(
    "asks macOS for Screen Recording without opening the pane, then offers the fallbacks",
    () =>
      Effect.gen(function* () {
        const mac = fakeMac({ accessibility: true, screen: false });
        const { permissions, saved } = yield* start(mac);
        yield* permissions.answer("start");
        assert.deepStrictEqual(permissionStep(shown(permissions)), { action: "screen-ask" });
        // No restart before Screen Recording was asked for.
        assert.isTrue(Exit.isFailure(yield* Effect.exit(permissions.restartApp)));
        mac.calls.length = 0;
        yield* permissions.askScreen;
        assert.deepStrictEqual(mac.calls, ["enlist screen"]);
        assert.deepStrictEqual(permissionStep(shown(permissions)), {
          action: "screen-asked",
          questionShown: true,
        });
        assert.deepStrictEqual(saved.record, { answer: "started", screenAsked: true });
        // The fallback asks again, which macOS answers with no question, and opens the pane.
        mac.calls.length = 0;
        yield* permissions.openSettings("screen");
        assert.deepStrictEqual(mac.calls, ["enlist screen", `open ${SCREEN_PANE}`]);
        yield* permissions.restartApp;
        assert.include(mac.calls, "restart");
      }),
  );

  it.effect(
    "goes on with a guide started before a restart, and closes it once both are allowed",
    () =>
      Effect.gen(function* () {
        const mac = fakeMac({ accessibility: true, screen: false });
        const found: MacPermissions.GuideRecord = { answer: "started", screenAsked: true };
        const missing = yield* start(mac, { found });
        assert.isTrue(missing.permissions.opensAtStart);
        // macOS asked in the run before: the window's own button leads now.
        assert.deepStrictEqual(permissionStep(shown(missing.permissions)), {
          action: "screen-asked",
          questionShown: false,
        });

        mac.allowed.screen = true;
        const reopened = yield* start(mac, { found });
        assert.isTrue(reopened.permissions.opensAtStart);
        // The guide's own capture comes before done; macOS may ask about it.
        assert.deepStrictEqual(permissionStep(shown(reopened.permissions)), {
          action: "capture-check",
          phase: "ready",
        });
        yield* reopened.permissions.checkCapture;
        assert.deepStrictEqual(permissionStep(shown(reopened.permissions)), { action: "done" });
        yield* reopened.permissions.answer("done");
        assert.isUndefined(reopened.permissions.current());
        assert.deepStrictEqual(reopened.saved.record, {
          answer: "finished",
          screenAsked: true,
          captureChecked: true,
        });
        assert.isTrue(yield* reopened.permissions.allowSwitch);
      }),
  );

  it.effect("tries the capture again after it did not go through, and keeps it across starts", () =>
    Effect.gen(function* () {
      const mac = fakeMac({ accessibility: true, screen: true });
      const found: MacPermissions.GuideRecord = { answer: "started", screenAsked: true };
      const { permissions, saved } = yield* start(mac, { found });
      mac.capture.goesThrough = false;
      yield* permissions.checkCapture;
      assert.deepStrictEqual(permissionStep(shown(permissions)), {
        action: "capture-check",
        phase: "failed",
      });
      assert.isUndefined(saved.record.captureChecked);
      mac.capture.goesThrough = true;
      yield* permissions.checkCapture;
      assert.deepStrictEqual(permissionStep(shown(permissions)), { action: "done" });
      assert.isTrue(saved.record.captureChecked);
      assert.strictEqual(mac.calls.filter((call) => call === "capture").length, 2);
      // Checked before a restart: the next start shows done at once.
      const again = yield* start(mac, { found: saved.record });
      assert.deepStrictEqual(permissionStep(shown(again.permissions)), { action: "done" });
    }),
  );

  it.effect("refuses the capture outside its step", () =>
    Effect.gen(function* () {
      const mac = fakeMac({ accessibility: true, screen: false });
      const { permissions } = yield* start(mac, { found: { answer: "started" } });
      const refused = yield* Effect.flip(permissions.checkCapture);
      assert.strictEqual(refused.problem, "not-offered");
      assert.notInclude(mac.calls, "capture");
    }),
  );

  it.effect("tells the window when a read changes something, and stops reading once hidden", () =>
    Effect.gen(function* () {
      const mac = fakeMac({ accessibility: false, screen: true });
      const { permissions } = yield* start(mac, { offer: false });
      let changes = 0;
      permissions.subscribe(() => {
        changes += 1;
      });
      assert.isFalse(yield* permissions.allowSwitch);
      assert.strictEqual(changes, 2);
      // A read that finds the same changes nothing.
      yield* permissions.refresh;
      assert.strictEqual(changes, 2);
      mac.allowed.accessibility = true;
      yield* permissions.refresh;
      assert.strictEqual(changes, 3);
      assert.isUndefined(permissions.current());
      const reads = mac.calls.length;
      yield* permissions.refresh;
      assert.strictEqual(mac.calls.length, reads);
      assert.isTrue(yield* permissions.allowSwitch);
    }),
  );

  it.effect("does nothing off macOS, and reads no file there", () =>
    Effect.gen(function* () {
      for (const platform of ["win32", "linux"]) {
        const mac = fakeMac({ accessibility: false, screen: false });
        let reads = 0;
        const permissions = yield* MacPermissions.make({
          platform,
          system: mac.system,
          store: {
            read: Effect.sync(() => {
              reads += 1;
              return {};
            }),
            write: () => Effect.void,
          },
          offer: true,
        });
        assert.isFalse(permissions.opensAtStart);
        assert.isTrue(yield* permissions.allowSwitch);
        yield* permissions.refresh;
        assert.isUndefined(permissions.current());
        for (const refused of [
          permissions.openSettings("accessibility"),
          permissions.askScreen,
          permissions.checkCapture,
          permissions.answer("start"),
          permissions.restartApp,
        ]) {
          assert.strictEqual((yield* Effect.flip(refused)).problem, "not-mac");
        }
        assert.deepStrictEqual(mac.calls, []);
        assert.strictEqual(reads, 0);
      }
    }),
  );

  it.effect("takes only a known kind and a known answer from the window", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* MacPermissions.decodeKind("accessibility"), "accessibility");
      assert.strictEqual(yield* MacPermissions.decodeKind("screen"), "screen");
      for (const argument of [
        "camera",
        "Privacy_ScreenCapture",
        SCREEN_PANE,
        { kind: "screen" },
        ["screen"],
        undefined,
      ]) {
        const decoded = yield* Effect.exit(MacPermissions.decodeKind(argument));
        assert.isTrue(Exit.isFailure(decoded), String(argument));
      }
      for (const answer of ["start", "later", "done"]) {
        assert.strictEqual(yield* MacPermissions.decodeAnswer(answer), answer);
      }
      for (const argument of ["finished", "started", "", undefined, { answer: "start" }]) {
        const decoded = yield* Effect.exit(MacPermissions.decodeAnswer(argument));
        assert.isTrue(Exit.isFailure(decoded), String(argument));
      }
    }),
  );

  it.effect("keeps the record in its file, and takes a missing or broken one for no answer", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = path.join(yield* fileSystem.makeTempDirectoryScoped(), "permission-guide.json");
      const store = MacPermissions.fileStore(fileSystem, file);
      assert.deepStrictEqual(yield* store.read, {});
      yield* store.write({ answer: "started", screenAsked: true });
      assert.deepStrictEqual(yield* store.read, { answer: "started", screenAsked: true });
      for (const broken of ["{", '{"answer":"maybe"}', "[]"]) {
        yield* fileSystem.writeFileString(file, broken);
        assert.deepStrictEqual(yield* store.read, {}, broken);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
