import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

import {
  COPY_SIGN_IN_CHANNEL,
  DISMISS_OTHER_ACCOUNT_CHANNEL,
  FINISH_SIGN_IN_ELSEWHERE_CHANNEL,
  SIGN_IN_CHANNEL,
  SIGN_IN_ELSEWHERE_CHANNEL,
  SIGN_OUT_CHANNEL,
} from "../shared/bridge.ts";
import type { AuthUnreachableError, SignInError } from "./AuthClient.ts";
import { destinationOf } from "./Navigation.ts";

type SignInFailure = SignInError | AuthUnreachableError;

class SignInIpcRefused extends Schema.TaggedError<SignInIpcRefused>()("SignInIpcRefused", {}) {
  override get message(): string {
    return "refused: not a local window of the app";
  }
}

// Copying the sign-in's address while no sign-in waits.
export class NoSignInUnderWay extends Schema.TaggedError<NoSignInUnderWay>()(
  "NoSignInUnderWay",
  {},
) {
  override get message(): string {
    return "no sign-in under way";
  }
}

// The return address the person pasted from another browser.
const decodeReturnAddress = Schema.decodeUnknownEffect(
  Schema.String.check(Schema.isMaxLength(4096)),
);

const isLocalSender = (event: Electron.IpcMainInvokeEvent): boolean => {
  const url = event.senderFrame?.url;
  return url !== undefined && destinationOf(url)._tag === "Local";
};

// The local windows' sign-in to Lazurio for the person's networks: the app's own sign-in in the
// system's browser (AuthClient), after which `follow` reads the directory.
export const serve = Effect.fn("SignInIpc.serve")(function* <E, C>(
  signIn: Effect.Effect<void, SignInFailure>,
  signOut: Effect.Effect<void, E>,
  copySignIn: Effect.Effect<void, C>,
  signInElsewhere: Effect.Effect<void, SignInFailure>,
  finishElsewhere: (address: string) => Effect.Effect<void, SignInError>,
  dismissOtherAccount: Effect.Effect<void>,
) {
  const services = yield* Effect.context<never>();
  const handle = <F>(channel: string, answer: Effect.Effect<void, F>) =>
    Effect.acquireRelease(
      Effect.sync(() =>
        Electron.ipcMain.handle(channel, (event) =>
          Effect.runPromiseWith(services)<void, F | SignInIpcRefused>(
            isLocalSender(event) ? answer : Effect.fail(new SignInIpcRefused()),
          ),
        ),
      ),
      () => Effect.sync(() => Electron.ipcMain.removeHandler(channel)),
    );
  yield* handle<SignInFailure>(SIGN_IN_CHANNEL, signIn);
  yield* handle(SIGN_OUT_CHANNEL, signOut);
  yield* handle(COPY_SIGN_IN_CHANNEL, copySignIn);
  yield* handle<SignInFailure>(SIGN_IN_ELSEWHERE_CHANNEL, signInElsewhere);
  yield* handle(DISMISS_OTHER_ACCOUNT_CHANNEL, dismissOtherAccount);
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      Electron.ipcMain.handle(FINISH_SIGN_IN_ELSEWHERE_CHANNEL, (event, argument: unknown) =>
        Effect.runPromiseWith(services)<void, SignInError | SignInIpcRefused>(
          !isLocalSender(event)
            ? Effect.fail(new SignInIpcRefused())
            : decodeReturnAddress(argument).pipe(
                Effect.mapError(() => new SignInIpcRefused()),
                Effect.flatMap(finishElsewhere),
              ),
        ),
      ),
    ),
    () => Effect.sync(() => Electron.ipcMain.removeHandler(FINISH_SIGN_IN_ELSEWHERE_CHANNEL)),
  );
});
