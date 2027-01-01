import type { RegistrationProblem, TailnetStatus } from "./bridge.ts";

// What the person can do about the networks this device is not in (docs/adr/0011), for the strip's
// label, its bubble, the waiting page and the app's status alike.

export interface NetworksToConnect {
  // They wait for the one click that serves all of them.
  readonly click: ReadonlyArray<string>;
  // A try failed, each with its reason; `browser` ones only the browser can finish.
  readonly failed: ReadonlyArray<{
    readonly tailnet: string;
    readonly problem: RegistrationProblem;
    readonly browser: boolean;
  }>;
}

export const networksToConnect = (tailnets: ReadonlyArray<TailnetStatus>): NetworksToConnect => ({
  click: tailnets.flatMap((status) =>
    status.state === "needs-login" && status.step === "click" ? [status.tailnet] : [],
  ),
  failed: tailnets.flatMap((status) =>
    status.state === "needs-login" && status.problem !== undefined
      ? [
          {
            tailnet: status.tailnet,
            problem: status.problem,
            browser: status.step === "browser",
          },
        ]
      : [],
  ),
});

export const needsPerson = (tailnets: ReadonlyArray<TailnetStatus>): boolean => {
  const { click, failed } = networksToConnect(tailnets);
  return click.length > 0 || failed.length > 0;
};

// The one action the strip has room for: the sign-in where a try waits for it, the click that
// serves every waiting network, another try, or none where only the browser is left.
export type ConnectAction = "sign-in" | "connect" | "again" | "none";

export const connectAction = ({ click, failed }: NetworksToConnect): ConnectAction => {
  if (failed.some(({ problem }) => problem === "sign-in")) return "sign-in";
  if (click.length > 0) return "connect";
  return failed.some(({ browser }) => !browser) ? "again" : "none";
};

// The address an Admin sees of this device: the IPv4 one.
export const ipv4Of = (addresses: ReadonlyArray<string>): string | undefined =>
  addresses.find((address) => /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(address));
