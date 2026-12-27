import * as Option from "effect/Option";

import { namedEnvironment, type EnvironmentNames } from "../shared/environmentName.ts";
import type { NativeChatEnvironmentChoice } from "../shared/nativeChatBridge.ts";

import type { EnvironmentChatTarget } from "./NativeChatTransport.ts";
import { environmentOriginOf } from "./Navigation.ts";

// Authoritative main-process catalog of known Environments for Native Chat: combines Environments
// already known to the app (DeviceEnvironments, visited Overview/Launchpad pages, personal tailnet
// domains), resolves human-friendly names via `namedEnvironment`, and derives verified `t3code.*`
// targets strictly in the main process so the renderer never supplies or sees raw Chat URLs.

const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const ENVIRONMENT_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/u;

interface CatalogEntry {
  readonly environmentId: string;
  readonly launchpadOrigin: string;
  readonly chatOrigin: string;
  readonly name: string;
  readonly organization?: string;
}

export interface NativeChatCatalog {
  readonly listAvailable: () => ReadonlyArray<NativeChatEnvironmentChoice>;
  readonly resolveTarget: (environmentId: string) => Option.Option<EnvironmentChatTarget>;
  readonly labelOf: (
    environmentId: string,
    fallbackChatOrigin?: string,
  ) => { readonly name: string; readonly organization?: string };
  readonly observeUrl: (url: string, names?: EnvironmentNames) => boolean;
  readonly updateNames: (launchpadOrigin: string, names: EnvironmentNames) => void;
}

export interface CatalogSeed {
  readonly origin: string;
  readonly names?: EnvironmentNames;
}

// Converts an authoritative Launchpad origin (`https://launchpad.<rest>.lazurio.io`) into a
// validated Native Chat target (`{ environmentId, chatOrigin }`). Rejects anything else.
export const targetFromLaunchpadOrigin = (
  rawOrigin: string,
):
  | {
      readonly environmentId: string;
      readonly launchpadOrigin: string;
      readonly chatOrigin: string;
    }
  | undefined => {
  const launchpadOrigin = environmentOriginOf(rawOrigin);
  if (launchpadOrigin === undefined) return undefined;
  const host = URL.parse(launchpadOrigin)?.hostname.toLowerCase();
  if (host === undefined || !host.startsWith("launchpad.") || !host.endsWith(".lazurio.io")) {
    return undefined;
  }
  const rest = host.slice("launchpad.".length);
  const chatHost = `t3code.${rest}`;
  const labels = chatHost.split(".");
  if (labels.length < 4 || !labels.every((label) => DNS_LABEL_PATTERN.test(label))) {
    return undefined;
  }
  const environmentId = rest.slice(0, -".lazurio.io".length);
  if (!ENVIRONMENT_ID_PATTERN.test(environmentId)) return undefined;
  return {
    environmentId,
    launchpadOrigin,
    chatOrigin: `https://${chatHost}`,
  };
};

// Derives a Launchpad origin from a personal tailnet domain suffix (`<env>.lazurio.io`).
export const launchpadOriginFromPersonalDomain = (domain: string): string | undefined => {
  const normalized = domain
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/gu, "");
  if (!normalized.endsWith(".lazurio.io")) return undefined;
  const labels = normalized.split(".");
  // Personal Environment base domain: `<env>.lazurio.io` (3 labels).
  if (labels.length !== 3 || !labels.every((label) => DNS_LABEL_PATTERN.test(label))) {
    return undefined;
  }
  return environmentOriginOf(`https://launchpad.${normalized}`);
};

const humanLabelFor = (
  launchpadOrigin: string,
  names: EnvironmentNames = {},
): { readonly name: string; readonly organization?: string } => {
  const resolved = namedEnvironment(launchpadOrigin, names);
  return resolved.organization === null
    ? { name: resolved.name }
    : { name: resolved.name, organization: resolved.organization };
};

const fallbackLabelFromChatOrigin = (
  environmentId: string,
  chatOrigin?: string,
): { readonly name: string; readonly organization?: string } => {
  if (chatOrigin !== undefined) {
    const parsed = URL.parse(chatOrigin);
    if (parsed !== null && parsed.hostname.startsWith("t3code.")) {
      const launchpad = `https://launchpad.${parsed.hostname.slice("t3code.".length)}`;
      return humanLabelFor(launchpad);
    }
  }
  return { name: environmentId };
};

export const makeCatalog = (seeds: ReadonlyArray<CatalogSeed> = []): NativeChatCatalog => {
  const entries = new Map<string, CatalogEntry>();

  const upsert = (rawOrigin: string, names?: EnvironmentNames): boolean => {
    const derived = targetFromLaunchpadOrigin(rawOrigin);
    if (derived === undefined) return false;
    const existing = entries.get(derived.environmentId);
    const mergedNames: EnvironmentNames = {
      ...(existing?.name !== undefined ? { name: existing.name } : {}),
      ...(existing?.organization !== undefined ? { organization: existing.organization } : {}),
      ...names,
    };
    const label = humanLabelFor(derived.launchpadOrigin, mergedNames);
    entries.set(derived.environmentId, {
      ...derived,
      ...label,
    });
    return true;
  };

  for (const seed of seeds) {
    upsert(seed.origin, seed.names);
  }

  return {
    listAvailable: () =>
      [...entries.values()].map((entry): NativeChatEnvironmentChoice =>
        entry.organization === undefined
          ? { environmentId: entry.environmentId, name: entry.name }
          : {
              environmentId: entry.environmentId,
              name: entry.name,
              organization: entry.organization,
            },
      ),
    resolveTarget: (environmentId) => {
      const entry = entries.get(environmentId);
      return entry === undefined
        ? Option.none()
        : Option.some({ environmentId: entry.environmentId, chatOrigin: entry.chatOrigin });
    },
    labelOf: (environmentId, fallbackChatOrigin) => {
      const entry = entries.get(environmentId);
      if (entry !== undefined) {
        return entry.organization === undefined
          ? { name: entry.name }
          : { name: entry.name, organization: entry.organization };
      }
      return fallbackLabelFromChatOrigin(environmentId, fallbackChatOrigin);
    },
    observeUrl: (url, names) => upsert(url, names),
    updateNames: (launchpadOrigin, names) => {
      const derived = targetFromLaunchpadOrigin(launchpadOrigin);
      if (derived === undefined || !entries.has(derived.environmentId)) return;
      upsert(derived.launchpadOrigin, names);
    },
  };
};
