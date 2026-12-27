import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { tabTitleOf } from "./TabTitle.ts";
import { destinationOf } from "./Navigation.ts";

// How long after a person's click or key in a page it may write to the clipboard: the transient
// activation a browser gives a click.
export const CLIPBOARD_AFTER_INPUT_MS = 5_000;

// A page of Lazurio, in a tab's main frame, may write text to the
// clipboard within CLIPBOARD_AFTER_INPUT_MS of a person's click or key in it, so its copy buttons
// work. Reading the clipboard, a page without such input, a subframe, a page outside Lazurio
// (ADR 0002 point 1) remain outside this clipboard rule.
export const mayWriteClipboard = (
  permission: string,
  page: {
    readonly address: string | undefined;
    readonly isMainFrame: boolean;
    // Milliseconds since the page's last click or key, none without one.
    readonly sinceInput: number | undefined;
  },
): boolean =>
  permission === "clipboard-sanitized-write" &&
  page.isMainFrame &&
  page.sinceInput !== undefined &&
  page.sinceInput >= 0 &&
  page.sinceInput <= CLIPBOARD_AFTER_INPUT_MS &&
  page.address !== undefined &&
  destinationOf(page.address)._tag === "Lazurio";

// Whether a refused request asked for the microphone: Electron's "media" with audio, alone or with
// video. A request for the camera alone, or for anything else, is not about the microphone. The
// details are Electron's, read without trusting their shape.
export const asksForMicrophone = (permission: string, details: object): boolean =>
  permission === "media" &&
  "mediaTypes" in details &&
  Array.isArray(details.mediaTypes) &&
  details.mediaTypes.includes("audio");

// An Environment's service or module and a production application each have a distinct
// origin. An Environment sign-in, the identity provider and an unrecognized host never qualify.
export const microphoneSite = (address: string): string | undefined => {
  const url = URL.parse(address);
  if (
    url === null ||
    url.port !== "" ||
    destinationOf(address)._tag !== "Lazurio" ||
    /^\/oauth2(?:\/|$)/iu.test(url.pathname)
  )
    return undefined;
  const { app } = tabTitleOf(address);
  return app === "chat" ||
    app === "module" ||
    app === "apps" ||
    app === "settings" ||
    app === "automations"
    ? url.origin
    : undefined;
};

const audioRequest = Schema.decodeUnknownOption(
  Schema.Struct({
    isMainFrame: Schema.Literal(true),
    requestingUrl: Schema.String,
    securityOrigin: Schema.String,
    mediaTypes: Schema.Tuple([Schema.Literal("audio")]),
  }),
);

export const microphoneOrigin = (address: string, details: unknown): string | undefined => {
  const request = audioRequest(details);
  if (Option.isNone(request)) return undefined;
  const origin = microphoneSite(address);
  return origin !== undefined &&
    microphoneSite(request.value.requestingUrl) === origin &&
    URL.parse(request.value.securityOrigin)?.origin === origin
    ? origin
    : undefined;
};
