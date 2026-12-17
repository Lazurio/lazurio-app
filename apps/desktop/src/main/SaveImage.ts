import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";
import { targetFromLaunchpadOrigin } from "./NativeChatCatalog.ts";
import { destinationOf } from "./Navigation.ts";
import { tabTitleOf } from "./TabTitle.ts";

// The source comes exclusively from Chromium's hit test. A page never sends a URL to this code.
export const externalImage = (page: string, address: string): boolean => {
  const target = URL.parse(address);
  const owner = URL.parse(page);
  return (
    owner?.port === "" &&
    destinationOf(page)._tag === "Lazurio" &&
    tabTitleOf(page).app === "chat" &&
    !/^\/oauth2(?:\/|$)/iu.test(owner.pathname) &&
    target?.protocol === "https:" &&
    target.port === "" &&
    destinationOf(address)._tag === "SystemBrowser"
  );
};

const denied = { download: false, copyAddress: false };
const decodeActions = Schema.decodeUnknownSync(
  Schema.Struct({
    schema: Schema.Literal("lazurio.chat-image-actions.v1"),
    chatOrigin: Schema.String,
    download: Schema.Boolean,
    copyAddress: Schema.Boolean,
  }),
);

// Read the Environment's decision directly through its authenticated entry. The shell's
// display kind does not distinguish a Sensitive Environment. Never ask the image host or Chat.
export const imageActions = (session: Electron.Session, page: string) =>
  Effect.tryPromise({
    try: async (signal) => {
      const owner = URL.parse(page);
      if (!owner || tabTitleOf(page).app !== "chat") return denied;
      const target = targetFromLaunchpadOrigin(
        "https://" + owner.hostname.replace(/^t3code\./u, "launchpad."),
      );
      if (target?.chatOrigin !== owner.origin) return denied;
      const response = await session.fetch(
        target.launchpadOrigin + "/api/desktop/chat-image-actions",
        {
          cache: "no-store",
          credentials: "include",
          redirect: "error",
          signal,
        },
      );
      if (
        response.status !== 200 ||
        response.redirected ||
        response.headers.get("content-type")?.split(";")[0] !== "application/json"
      )
        return denied;
      const actions = decodeActions(await response.json());
      return actions.chatOrigin === owner.origin ? actions : denied;
    },
    catch: () => "unavailable" as const,
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() => denied),
  );

// Bound the encoded download and reject web pages, active documents and mislabeled responses.
// Never use the server's Content-Disposition or extension for the file name.
const LIMIT = 16 * 1024 * 1024;
const matches = (bytes: Uint8Array, prefix: readonly number[]) =>
  prefix.every((byte, index) => bytes[index] === byte);

export const rasterType = (bytes: Uint8Array, mime: string): boolean => {
  switch (mime) {
    case "image/png":
      return matches(bytes, [137, 80, 78, 71, 13, 10, 26, 10]);
    case "image/jpeg":
      return matches(bytes, [255, 216, 255]);
    case "image/gif":
      return matches(bytes, [71, 73, 70, 56, 55, 97]) || matches(bytes, [71, 73, 70, 56, 57, 97]);
    case "image/webp":
      return matches(bytes, [82, 73, 70, 70]) && matches(bytes.subarray(8), [87, 69, 66, 80]);
    default:
      return false;
  }
};

const readImage = async (session: Electron.Session, address: string, signal: AbortSignal) => {
  const response = await session.fetch(address, {
    credentials: "omit",
    redirect: "error",
    signal,
  });
  const reader = response.body?.getReader();
  if (!reader) return;
  try {
    if (
      response.status !== 200 ||
      response.redirected ||
      Number(response.headers.get("content-length")) > LIMIT
    )
      return;
    const mime = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.length;
      if (length > LIMIT) return;
      chunks.push(part.value);
    }
    const bytes = Buffer.concat(chunks, length);
    if (!rasterType(bytes, mime)) return;
    return `data:${mime};base64,${bytes.toString("base64")}`;
  } finally {
    await reader.cancel();
  }
};

export const saveImage = (
  contents: Electron.WebContents,
  address: string,
  current: () => boolean,
  failure: string,
) => {
  if (!current() || !externalImage(contents.getURL(), address)) return;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  contents.once("destroyed", cancel);
  contents.once("did-start-navigation", cancel);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
  Effect.runFork(
    Effect.tryPromise({
      try: () => readImage(contents.session, address, signal),
      catch: () => "unavailable" as const,
    }).pipe(
      Effect.orElseSucceed(() => undefined),
      Effect.tap((data) =>
        Effect.sync(() => {
          if (controller.signal.aborted || !current()) return;
          if (data === undefined) {
            void Electron.dialog.showMessageBox({ type: "warning", message: failure });
            return;
          }
          // Chromium's ordinary Save dialog and existing will-download lifecycle. No remote bridge.
          contents.downloadURL(data);
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          contents.off("destroyed", cancel);
          contents.off("did-start-navigation", cancel);
        }),
      ),
    ),
  );
};
