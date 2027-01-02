import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Electron from "electron";
import type { AuthClientShape } from "./AuthClient.ts";
import {
  receiveIntegrationReturn,
  withinIntegrationLifetime,
  type IntegrationAnswer,
} from "./IntegrationReturn.ts";
import { targetFromLaunchpadOrigin } from "./NativeChatCatalog.ts";

type Frame = Pick<Electron.WebFrameMain, "origin" | "url" | "detached" | "isDestroyed">;
type Lifecycle = {
  (
    event: "did-start-navigation",
    listener: (event: { readonly isMainFrame: boolean }) => void,
  ): void;
  (event: "destroyed", listener: () => void): void;
  (event: "render-process-gone", listener: () => void): void;
};
type Contents = Pick<
  Electron.WebContents,
  "getURL" | "isDestroyed" | "isFocused" | "isLoadingMainFrame"
> & {
  readonly mainFrame: Frame;
  readonly on: Lifecycle;
  readonly off: Lifecycle;
};

// Capture these in the main process at the initiating action. The generation
// belongs to the tab, since a reload can reuse the same WebFrameMain and URL.
interface Source {
  readonly contents: Contents;
  readonly frame: Frame;
  readonly address: string;
  readonly documentId: number;
  readonly currentDocumentId: () => number;
  readonly origin: string;
  readonly sessionId: string;
  readonly auth: Pick<AuthClientShape, "sessionId" | "changes">;
}

class IntegrationDocumentLost extends Schema.TaggedError<IntegrationDocumentLost>()(
  "IntegrationDocumentLost",
  {},
) {}

// The trusted transport prepares the flow on this exact Environment and owns
// its cancellation. Its delivery closure stays here, never in the browser.
export const signInFromDocument = Effect.fn("IntegrationDocument.signIn")(
  function* <A = void, E = never, R = never>(
    { contents, frame, origin, address, documentId, currentDocumentId, auth, sessionId }: Source,
    prepare: (
      origin: string,
      redirectUri: string,
    ) => Effect.Effect<
      {
        readonly state: Redacted.Redacted<string>;
        readonly open: Effect.Effect<unknown, E, R>;
        readonly deliver: (answer: IntegrationAnswer) => Effect.Effect<A, E, R>;
      },
      E,
      R
    >,
    port = 0,
    page?: string,
  ) {
    const lost = new IntegrationDocumentLost({});
    const stopped = yield* Deferred.make<never, IntegrationDocumentLost>();
    let invalidated = false;
    const stop = () => {
      invalidated = true;
      Deferred.doneUnsafe(stopped, Effect.fail(lost));
    };
    const navigating = (event: { readonly isMainFrame: boolean }) => {
      if (event.isMainFrame) stop();
    };
    const current = Effect.fn("IntegrationDocument.current")(function* (focused: boolean) {
      const session = yield* auth.sessionId;
      if (!sessionId || !Option.contains(session, sessionId) || invalidated) return yield* lost;
      const valid = yield* Effect.try({
        try: () => {
          if (
            contents.isDestroyed() ||
            frame.isDestroyed() ||
            frame.detached ||
            contents.mainFrame !== frame ||
            frame.url !== address ||
            contents.isLoadingMainFrame() ||
            documentId !== currentDocumentId() ||
            (focused && !contents.isFocused())
          )
            return false;
          const url = URL.parse(frame.url);
          return (
            url !== null &&
            url.origin === origin &&
            frame.origin === origin &&
            url.username === "" &&
            url.password === "" &&
            contents.getURL() === frame.url &&
            // The Launchpad's Integrations, or Chat's step page of one connection.
            /^\/(?:integrations(?:\/|$)|step\/connections$)/u.test(url.pathname)
          );
        },
        catch: () => lost,
      });
      if (!valid) return yield* lost;
    });
    if (targetFromLaunchpadOrigin(origin)?.launchpadOrigin !== origin) return yield* lost;
    yield* current(true);
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        contents.on("did-start-navigation", navigating);
        contents.on("destroyed", stop);
        contents.on("render-process-gone", stop);
      }),
      () =>
        Effect.sync(() => {
          contents.off("did-start-navigation", navigating);
          contents.off("destroyed", stop);
          contents.off("render-process-gone", stop);
        }),
    );
    const changed = auth.changes.pipe(
      Stream.runForEach((state) => (state === "signedIn" ? current(false) : Effect.fail(lost))),
      Effect.andThen(Effect.fail(lost)),
    );
    const run = Effect.gen(function* () {
      let deliver: (
        answer: IntegrationAnswer,
      ) => Effect.Effect<A, E | IntegrationDocumentLost, R> = () => Effect.fail(lost);
      const answer = yield* receiveIntegrationReturn(
        (uri) =>
          Effect.gen(function* () {
            yield* current(true);
            const attempt = yield* prepare(origin, uri);
            deliver = attempt.deliver;
            return { state: attempt.state, open: current(true).pipe(Effect.andThen(attempt.open)) };
          }),
        port,
        page,
      );
      // The computer's browser normally has focus when the callback arrives.
      yield* current(false);
      return yield* deliver(answer);
    });
    return yield* run.pipe(Effect.raceFirst(changed), Effect.raceFirst(Deferred.await(stopped)));
  },
  Effect.scoped,
  withinIntegrationLifetime,
);
