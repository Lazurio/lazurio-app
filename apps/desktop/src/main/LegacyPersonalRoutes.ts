import * as Schema from "effect/Schema";

import { controlServerSuffix } from "./TailnetDirectory.ts";

// The older Personal Environments (`<slug>.lazurio.io`) that Lazurio Auth names on the networks of
// the person's Organizations once the app asks for them (Auth's docs/legacy-personal-opt-in.md). A
// route only says which network reaches the Environment; its own gateway still admits its owner
// alone.

export const LEGACY_PERSONAL_HEADER = "x-lazurio-legacy-personal";
export const LEGACY_PERSONAL_VERSION = "v1";

const MAX_ROUTES_PER_NETWORK = 2;
const MAX_DOMAINS_PER_NETWORK = 10;
// One label below lazurio.io, never the zone of the newer Personal Environments.
const BASE_HOST = /^(?!personal\.)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.lazurio\.io$/u;

interface LegacyPersonalRoute {
  readonly id: string;
  readonly baseHost: string;
  readonly pairingOrigin: string;
}

interface RoutedNetwork {
  readonly controlUrl: string;
  readonly organizations: ReadonlyArray<unknown>;
  readonly domains?: ReadonlyArray<string> | undefined;
  readonly legacyPersonalRoutes?: ReadonlyArray<LegacyPersonalRoute> | undefined;
}

const overlaps = (a: string, b: string): boolean =>
  a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);

// Whether the routes of an answer add up as Auth's contract says, so that no suffix of an
// Organization, or one nobody accounts for, passes for a Personal Environment. An answer without
// Auth's confirmation carries no route.
export const legacyRoutesAddUp = (
  confirmed: boolean,
  networks: ReadonlyArray<RoutedNetwork>,
  personalDomains: ReadonlyArray<string>,
): boolean => {
  const every = networks.flatMap((network) => network.legacyPersonalRoutes ?? []);
  if (every.length === 0) return networks.every((each) => each.legacyPersonalRoutes === undefined);
  if (!confirmed) return false;
  const ids = new Set(every.map((route) => route.id));
  // Every suffix the app would route, a network without zones by its control server's
  // (NetworkDirectory.routed).
  const allDomains = [
    ...networks.flatMap(({ controlUrl, domains = [] }) => {
      const suffix = domains.length === 0 ? controlServerSuffix(controlUrl) : undefined;
      return suffix === undefined ? domains : [suffix];
    }),
    ...personalDomains,
  ];
  return (
    ids.size === every.length &&
    every.every(
      ({ baseHost, pairingOrigin }) =>
        BASE_HOST.test(baseHost) &&
        pairingOrigin === `https://t3code.${baseHost}` &&
        allDomains.filter((domain) => overlaps(domain, baseHost)).length === 1,
    ) &&
    networks.every(({ organizations, domains = [], legacyPersonalRoutes: routes }) =>
      routes === undefined
        ? true
        : routes.length > 0 &&
          routes.length <= MAX_ROUTES_PER_NETWORK &&
          domains.length <= MAX_DOMAINS_PER_NETWORK &&
          domains.length === organizations.length + routes.length &&
          routes.every((route) => domains.includes(route.baseHost)),
    )
  );
};

const Row = Schema.Struct({
  record: Schema.String,
  environment: Schema.optional(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      baseHost: Schema.optional(Schema.String),
      state: Schema.optional(Schema.String),
      source: Schema.optional(Schema.String),
      network: Schema.optional(Schema.String),
      pairingOrigin: Schema.optional(Schema.String),
    }),
  ),
});

// The person's Environments as the same opt-in gets them (Auth's
// docs/app-environment-directory-read.md); only what confirms a route.
export const EnvironmentDirectoryResponse = Schema.Struct({
  schema: Schema.Literal("lazurio.environment-directory.v1"),
  legacyPersonal: Schema.optional(Schema.Literal(LEGACY_PERSONAL_VERSION)),
  environments: Schema.Array(Row),
  personal: Schema.optional(Schema.Array(Row)),
});
export type EnvironmentDirectoryResponse = typeof EnvironmentDirectoryResponse.Type;

// Whether the person's own list of Environments confirms every route of the networks' answer: one
// active Personal Environment of theirs with the route's id, host and Chat on exactly that network,
// and no other Environment of the same id or host.
export const routesConfirmed = (
  catalog: EnvironmentDirectoryResponse,
  networks: ReadonlyArray<RoutedNetwork & { readonly tailnet: string }>,
): boolean => {
  const personal = catalog.personal ?? [];
  const every = [...catalog.environments, ...personal];
  return networks.every(({ tailnet, legacyPersonalRoutes = [] }) =>
    legacyPersonalRoutes.every(
      (route) =>
        every.filter(
          ({ environment }) =>
            environment?.id === route.id || environment?.baseHost === route.baseHost,
        ).length === 1 &&
        personal.some(
          ({ record, environment }) =>
            record === "valid" &&
            environment?.id === route.id &&
            environment.baseHost === route.baseHost &&
            environment.pairingOrigin === route.pairingOrigin &&
            environment.network === tailnet &&
            environment.source === "personal-owner" &&
            environment.state === "active",
        ),
    ),
  );
};
