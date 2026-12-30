import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Electron from "electron";

// Whether a host of a network answers this device (docs/adr/0011, point 8). An answer says that the
// host is reachable, not that this device is approved: until Lazurio/lazurio-app#367 the helper may
// reach it over another VPN of the computer. The helper's own proxy asking for its credentials (407)
// counts as no answer. The question has its own answer to that challenge, as `session.fetch` left
// the whole app waiting there.
export const networkAnswers = (session: Electron.Session, origin: string): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    const answer = (answered: boolean) => resume(Effect.succeed(answered));
    const request = Electron.net.request({
      method: "HEAD",
      url: `${origin}/`,
      session,
      redirect: "manual",
      cache: "no-store",
      useSessionCookies: false,
    });
    request.on("login", (_info, callback) => callback());
    request.on("redirect", () => {
      answer(true);
      request.abort();
    });
    request.on("response", (response) => {
      response.on("data", () => {});
      response.on("error", () => {});
      answer(response.statusCode !== 407);
    });
    request.on("error", () => answer(false));
    request.end();
    return Effect.sync(() => request.abort());
  }).pipe(Effect.timeoutOption("30 seconds"), Effect.map(Option.getOrElse(() => false)));
