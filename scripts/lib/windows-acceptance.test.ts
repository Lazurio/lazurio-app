import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  candidateIdentityProblems,
  extractBalancedJsonObject,
  keystoreCheckProblems,
  markerContentProblems,
  readAsarPackageVersion,
  readSinglePublisher,
  readSourceVersion,
  refusalLogProblems,
  updateSettingsChannelProblems,
} from "./windows-acceptance.ts";

const CANDIDATE_EXE = "a".repeat(64);
const CANDIDATE_ASAR = "b".repeat(64);
const NIGHTLY_EXE = "c".repeat(64);
const NIGHTLY_ASAR = "d".repeat(64);
const PUBLISHER = "CN=Lazurio CI Trial Ephemeral Signer";

const align4 = (size: number): number => (size + 3) & ~3;

// Builds a minimal valid ASAR archive containing only `package.json`.
const buildAsar = (packageJson: string): Uint8Array => {
  const payload = new TextEncoder().encode(packageJson);
  const headerJson = JSON.stringify({
    files: {
      "package.json": {
        size: payload.byteLength,
        offset: "0",
      },
    },
  });
  const headerBytes = new TextEncoder().encode(headerJson);
  const headerPicklePayload = align4(4 + headerBytes.byteLength);
  const headerPickleSize = 4 + headerPicklePayload;
  const total = new Uint8Array(8 + headerPickleSize + payload.byteLength);
  const view = new DataView(total.buffer);
  view.setUint32(0, 4, true);
  view.setUint32(4, headerPickleSize, true);
  view.setUint32(8, headerPicklePayload, true);
  view.setUint32(12, headerBytes.byteLength, true);
  total.set(headerBytes, 16);
  total.set(payload, 8 + headerPickleSize);
  return total;
};

describe("windows-acceptance", () => {
  describe("readAsarPackageVersion", () => {
    it.effect("reads exact stable and nightly SemVer versions from app.asar", () =>
      Effect.gen(function* () {
        const stable = yield* readAsarPackageVersion(
          buildAsar(JSON.stringify({ name: "lazurio-app", version: "0.1.15" })),
        );
        const nightly = yield* readAsarPackageVersion(
          buildAsar(
            JSON.stringify({ name: "lazurio-app", version: "0.1.15-nightly.20261211.207" }),
          ),
        );
        assert.strictEqual(stable, "0.1.15");
        assert.strictEqual(nightly, "0.1.15-nightly.20261211.207");
      }),
    );

    it.effect("fails closed on truncated or corrupt ASAR archives", () =>
      Effect.gen(function* () {
        const truncated = yield* Effect.flip(readAsarPackageVersion(new Uint8Array([1, 2, 3])));
        assert.strictEqual(truncated._tag, "InvalidAsar");

        const missingVersion = yield* Effect.flip(
          readAsarPackageVersion(buildAsar(JSON.stringify({ name: "lazurio-app" }))),
        );
        assert.strictEqual(missingVersion._tag, "InvalidAsar");
      }),
    );
  });

  it.effect("binds every installed source ASAR to its exact versioned installer", () =>
    Effect.gen(function* () {
      const check = (installed: string, expected: string) =>
        readSourceVersion(
          buildAsar(JSON.stringify({ version: installed })),
          `Lazurio-App-Setup-${expected}.exe`,
        );
      const stable = "0.1.14";
      const first = "0.1.15-nightly.20261211.207";
      const latest = "0.1.15-nightly.20261216.211";
      const trial = "0.0.2-nightly.20261213.1";
      assert.strictEqual(yield* check(stable, stable), stable);
      assert.strictEqual(yield* check(first, first), first);
      assert.strictEqual(yield* check(latest, latest), latest);
      assert.strictEqual(yield* check("0.0.1", "0.0.1"), "0.0.1");
      assert.strictEqual(yield* check(trial, trial), trial);
      yield* Effect.flip(check("0.1.13", stable));
      yield* Effect.flip(check(first, latest));
      yield* Effect.flip(check(latest, first));
      yield* Effect.flip(check("0.1.15", first));
      yield* Effect.flip(check("0.0.2", trial));
      yield* Effect.flip(check("0.0.1 ", "0.0.1"));
      yield* Effect.flip(check("0.0.1-nightly.20261213.1", "0.0.1"));
    }),
  );

  describe("candidateIdentityProblems", () => {
    it("accepts exact candidate version and matching EXE and ASAR SHA-256 digests", () => {
      assert.deepStrictEqual(
        candidateIdentityProblems({
          expectedVersion: "0.1.15",
          expectedExeSha256: CANDIDATE_EXE,
          expectedAsarSha256: CANDIDATE_ASAR,
          actualVersion: "0.1.15",
          actualExeSha256: CANDIDATE_EXE.toUpperCase(),
          actualAsarSha256: CANDIDATE_ASAR,
        }),
        [],
      );
    });

    it("refuses an unchanged nightly whose version shares the stable prefix (regression for -like '$CandidateVersion*')", () => {
      // Previously, `(Version-Of $exe) -like "$CandidateVersion*"` matched both PE ProductVersion
      // `0.1.15` and full version `0.1.15-nightly.20261211.207` as if the update had succeeded.
      const unchangedNightly = "0.1.15-nightly.20261211.207";
      assert.isTrue(unchangedNightly.startsWith("0.1.15"));
      const problems = candidateIdentityProblems({
        expectedVersion: "0.1.15",
        expectedExeSha256: CANDIDATE_EXE,
        expectedAsarSha256: CANDIDATE_ASAR,
        actualVersion: unchangedNightly,
        actualExeSha256: NIGHTLY_EXE,
        actualAsarSha256: NIGHTLY_ASAR,
      });
      assert.lengthOf(problems, 3);
      assert.include(problems[0] ?? "", "0.1.15-nightly.20261211.207");
      assert.include(problems[1] ?? "", "Lazurio App.exe SHA-256");
      assert.include(problems[2] ?? "", "resources/app.asar SHA-256");
    });

    it("refuses matching version when either binary digest differs from the clean candidate", () => {
      const badExe = candidateIdentityProblems({
        expectedVersion: "0.1.15",
        expectedExeSha256: CANDIDATE_EXE,
        expectedAsarSha256: CANDIDATE_ASAR,
        actualVersion: "0.1.15",
        actualExeSha256: NIGHTLY_EXE,
        actualAsarSha256: CANDIDATE_ASAR,
      });
      assert.lengthOf(badExe, 1);
      assert.include(badExe[0] ?? "", "Lazurio App.exe SHA-256");

      const badAsar = candidateIdentityProblems({
        expectedVersion: "0.1.15",
        expectedExeSha256: CANDIDATE_EXE,
        expectedAsarSha256: CANDIDATE_ASAR,
        actualVersion: "0.1.15",
        actualExeSha256: CANDIDATE_EXE,
        actualAsarSha256: NIGHTLY_ASAR,
      });
      assert.lengthOf(badAsar, 1);
      assert.include(badAsar[0] ?? "", "resources/app.asar SHA-256");
    });
  });

  describe("keystoreCheckProblems, markerContentProblems and updateSettingsChannelProblems", () => {
    it.effect("requires exact version and expected result in keystore-check.json", () =>
      Effect.gen(function* () {
        assert.deepStrictEqual(
          yield* keystoreCheckProblems({
            text: '{"version":"0.1.15","result":"opened"}\n',
            expectedVersion: "0.1.15",
            expectedResult: "opened",
          }),
          [],
        );
        const nightlyLeftBehind = yield* keystoreCheckProblems({
          text: '{"version":"0.1.15-nightly.20261211.207","result":"opened"}\n',
          expectedVersion: "0.1.15",
          expectedResult: "opened",
        });
        assert.lengthOf(nightlyLeftBehind, 1);
        assert.include(nightlyLeftBehind[0] ?? "", "0.1.15-nightly.20261211.207");

        const wrongResult = yield* keystoreCheckProblems({
          text: '{"version":"0.1.15","result":"key-inaccessible"}\n',
          expectedVersion: "0.1.15",
          expectedResult: "opened",
        });
        assert.lengthOf(wrongResult, 1);
        assert.include(wrongResult[0] ?? "", "key-inaccessible");
      }),
    );

    it("checks preserved marker content, not only file presence", () => {
      assert.deepStrictEqual(
        markerContentProblems({ expected: "kept-nightly-0", actual: "kept-nightly-0\r\n" }),
        [],
      );
      assert.lengthOf(markerContentProblems({ expected: "kept-nightly-0", actual: null }), 1);
      assert.lengthOf(
        markerContentProblems({ expected: "kept-nightly-0", actual: "corrupted" }),
        1,
      );
    });

    it.effect("verifies updates.json channel survives the update", () =>
      Effect.gen(function* () {
        assert.deepStrictEqual(
          yield* updateSettingsChannelProblems({
            text: '{\n  "channel": "latest"\n}\n',
            expectedChannel: "latest",
          }),
          [],
        );
        assert.lengthOf(
          yield* updateSettingsChannelProblems({
            text: '{\n  "channel": "nightly"\n}\n',
            expectedChannel: "latest",
          }),
          1,
        );
      }),
    );
  });

  describe("refusalLogProblems", () => {
    const markerLine = "[1234] downloadUpdate rejected: ERR_UPDATER_INVALID_SIGNATURE";
    const makeLog = (rawInfo: Record<string, unknown>, extra = "") =>
      [
        `Sign verification failed, installer signed with incorrect certificate: publisherNames: ${PUBLISHER}, raw info: ${JSON.stringify(rawInfo, null, 2)}`,
        `Error: Error: New version 0.1.99 is not signed by the application owner: publisherNames: ${PUBLISHER}, raw info: ${JSON.stringify(rawInfo, null, 2)}`,
        "    at NsisUpdater.doDownloadUpdate (NsisUpdater.js:56:41)",
        markerLine,
        extra,
      ].join("\n");

    it.effect("rejects matching refusal text without one exact marker from this process", () =>
      Effect.gen(function* () {
        for (const kind of ["unsigned", "foreign"] as const) {
          const log = makeLog(
            kind === "unsigned"
              ? { Status: 2, SignerCertificate: null }
              : { Status: 0, SignerCertificate: { Subject: "CN=Other" } },
          );
          for (const [label, logText, stdoutText] of [
            ["missing", log.replace(markerLine, "")],
            ["stdout only", log.replace(markerLine, ""), markerLine],
            ["ready on stdout", log, "update ready"],
            ["different warning", log.replace(PUBLISHER, "CN=Another")],
            ["mismatched version", log.replace("0.1.99", "0.1.98")],
            ["wrong code", log.replace("ERR_UPDATER_INVALID_SIGNATURE", "ERR_FAKE_NETWORK")],
            ["bare code", log.replace(markerLine, "ERR_UPDATER_INVALID_SIGNATURE")],
            ["other process", log.replace("[1234]", "[1235]")],
            ["prefix", log.replace(markerLine, markerLine + "_OTHER")],
            ["embedded", log.replace(markerLine, "unrelated " + markerLine)],
            ["before rejection", markerLine + "\n" + log.replace(markerLine, "")],
            ["combined runs", log.replace("[1234]", "[1235]") + "\n" + log],
            ["duplicate", log + "\n" + markerLine],
            ["update ready", log + "\nupdate ready"],
          ] as const) {
            const problems = yield* refusalLogProblems({
              kind,
              expectedPid: "1234",
              expectedVersion: "0.1.99",
              expectedPublisher: PUBLISHER,
              stdoutText: stdoutText ?? "",
              logText,
            });
            assert.isNotEmpty(problems, kind + " " + label);
          }
        }
      }),
    );

    it.effect("reports publisher mismatch without echoing the name, certificate or log", () =>
      Effect.gen(function* () {
        const marker = "SYNTHETIC-PRIVATE-MARKER";
        const problems = yield* refusalLogProblems({
          expectedPid: "1234",
          kind: "unsigned",
          expectedVersion: "0.1.99",
          expectedPublisher: marker,
          logText: makeLog({ Status: 2, SignerCertificate: null }, "Authorization: " + marker),
        });
        assert.isAbove(problems.length, 0);
        assert.include(problems.join(" "), "publisher");
        assert.notInclude(problems.join(" "), marker);
        assert.notInclude(problems.join(" "), PUBLISHER);
      }),
    );

    it.effect(
      "accepts a synthetic unsigned refusal with Status 2 (NotSigned) and null signer",
      () =>
        Effect.gen(function* () {
          const logText = makeLog({
            SignerCertificate: null,
            TimeStamperCertificate: null,
            Status: 2,
            StatusMessage: "The file is not digitally signed.",
            Path: "C:\\temp\\Lazurio-App-Setup-0.1.99.exe",
          });
          assert.deepStrictEqual(
            yield* refusalLogProblems({
              expectedPid: "1234",
              kind: "unsigned",
              expectedVersion: "0.1.99",
              expectedPublisher: PUBLISHER,
              logText,
            }),
            [],
          );
        }),
    );

    it.effect(
      "accepts a synthetic foreign-signed refusal with Status 0 (Valid) and another publisher",
      () =>
        Effect.gen(function* () {
          const logText = makeLog({
            SignerCertificate: {
              Subject:
                "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US",
            },
            TimeStamperCertificate: { Subject: "CN=Microsoft Time-Stamp Service" },
            Status: 0,
            StatusMessage: "Signature verified.",
            Path: "C:\\temp\\Lazurio-App-Setup-0.1.99.exe",
          });
          assert.deepStrictEqual(
            yield* refusalLogProblems({
              expectedPid: "1234",
              kind: "foreign",
              expectedVersion: "0.1.99",
              expectedPublisher: PUBLISHER,
              logText,
            }),
            [],
          );
        }),
    );

    it.effect(
      "rejects a foreign refusal if the offered file was actually unsigned (Status 2)",
      () =>
        Effect.gen(function* () {
          const logText = makeLog({
            SignerCertificate: null,
            Status: 2,
          });
          const problems = yield* refusalLogProblems({
            expectedPid: "1234",
            kind: "foreign",
            expectedVersion: "0.1.99",
            expectedPublisher: PUBLISHER,
            logText,
          });
          assert.isAbove(problems.length, 0);
          assert.include(problems[0] ?? "", "Status 2");
        }),
    );

    it.effect(
      "rejects a refusal log if update ready appeared or the signer matched the candidate",
      () =>
        Effect.gen(function* () {
          const withReady = makeLog({ SignerCertificate: null, Status: 2 }, "INFO update ready");
          const readyProblems = yield* refusalLogProblems({
            expectedPid: "1234",
            kind: "unsigned",
            expectedVersion: "0.1.99",
            expectedPublisher: PUBLISHER,
            logText: withReady,
          });
          assert.isAbove(readyProblems.length, 0);
          assert.include(readyProblems[0] ?? "", "update as ready");

          const samePublisher = makeLog({
            SignerCertificate: { Subject: PUBLISHER },
            Status: 0,
          });
          const sameProblems = yield* refusalLogProblems({
            expectedPid: "1234",
            kind: "foreign",
            expectedVersion: "0.1.99",
            expectedPublisher: PUBLISHER,
            logText: samePublisher,
          });
          assert.isAbove(sameProblems.length, 0);
          assert.include(sameProblems[0] ?? "", "matched the candidate's own expected publisher");
        }),
    );

    it("extracts balanced JSON objects containing braces inside strings", () => {
      const sample = 'prefix {"a":"}not-end","nested":{"b":1}} trailing';
      assert.strictEqual(
        extractBalancedJsonObject(sample, sample.indexOf("{")),
        '{"a":"}not-end","nested":{"b":1}}',
      );
    });
  });

  describe("readSinglePublisher", () => {
    it.effect("reads a single publisherName from app-update.yml and fails when missing", () =>
      Effect.gen(function* () {
        const publisher = yield* readSinglePublisher(
          `provider: github\nowner: Lazurio\nrepo: lazurio-app\npublisherName:\n  - ${PUBLISHER}\n`,
        );
        assert.strictEqual(publisher, PUBLISHER);

        const missing = yield* Effect.flip(
          readSinglePublisher("provider: github\nowner: Lazurio\nrepo: lazurio-app\n"),
        );
        assert.strictEqual(missing._tag, "MissingPublisher");
      }),
    );
  });
});
