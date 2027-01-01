import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as Electron from "electron";

import type { RegistrationStore, StoreAnswer } from "./RegistrationFlow.ts";

// The cookies of one network's registration (docs/adr/0011, point 4): a session of Electron's own
// for each network, without `persist:`, so it lives in memory only and no network's server can set
// a cookie for another's. No page ever loads in it.

const PARTITION = "registration-";

export const open = (tailnet: string): RegistrationStore => {
  const session = Electron.session.fromPartition(`${PARTITION}${tailnet}`, { cache: false });
  return {
    send: (sent) =>
      Effect.callback<StoreAnswer, "unreachable">((resume) => {
        const request = Electron.net.request({
          method: sent.method,
          url: sent.url,
          session,
          redirect: "manual",
          useSessionCookies: true,
          cache: "no-store",
        });
        const fail = () => resume(Effect.fail("unreachable" as const));
        if (sent.bearer !== undefined) {
          request.setHeader("authorization", `Bearer ${Redacted.value(sent.bearer)}`);
        }
        if (sent.form !== undefined) {
          request.setHeader("content-type", "application/x-www-form-urlencoded");
        }
        // Left unanswered, the request ends here: no redirect is followed by itself.
        request.on("redirect", (status, _method, location) => {
          resume(Effect.succeed({ status, location: Option.some(location) }));
          request.abort();
        });
        request.on("response", (response) => {
          const { statusCode: status } = response;
          // The body says nothing the app needs; it is read so the answer counts as whole.
          response.on("data", () => {});
          response.on("end", () => resume(Effect.succeed({ status, location: Option.none() })));
          response.on("error", fail);
        });
        // A page's or a proxy's question for a name and password gets none.
        request.on("login", (_info, callback) => callback());
        request.on("error", fail);
        request.end(sent.form === undefined ? undefined : Redacted.value(sent.form));
        return Effect.sync(() => request.abort());
      }),
    cookies: Effect.tryPromise({
      try: () => session.cookies.get({}),
      catch: () => "unreadable" as const,
    }).pipe(
      Effect.map((cookies) =>
        cookies.map((cookie) => ({
          name: cookie.name,
          value: cookie.value,
          domain: cookie.domain,
          hostOnly: cookie.hostOnly === true,
          path: cookie.path,
          secure: cookie.secure === true,
        })),
      ),
    ),
    clear: Effect.tryPromise({
      try: async () => {
        await session.clearStorageData();
        await session.clearAuthCache();
        await session.closeAllConnections();
        return (await session.cookies.get({})).length;
      },
      catch: () => "not-cleared" as const,
    }),
  };
};
