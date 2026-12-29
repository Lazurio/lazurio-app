import type { AppStatus, DeviceStatus, TailnetStatus } from "./bridge.ts";

// The app's status as plain text to paste into a message for support or an agent ("Copy status"
// in the status column). It carries no secret and no address: names, states, versions and codes
// only. No problem text (a helper's, the updater's or a node's may name a path, a host or a feed),
// no Environment's host and nothing a person typed or Lazurio Auth issued.

// Why a network is not in use yet, as codes: never an address, a name or the comparison code.
const tailnetDetail = (tailnet: TailnetStatus): string => {
  switch (tailnet.state) {
    case "stopped":
      return tailnet.reason ?? "problem";
    case "needs-login":
      return tailnet.problem === undefined ? tailnet.step : `${tailnet.step}, ${tailnet.problem}`;
    case "running":
      return `approval ${tailnet.approval}${tailnet.joined?.by === "unknown" ? ", account unknown" : ""}`;
    case "starting":
      return "";
  }
};

export const statusText = (options: {
  readonly appName: string;
  readonly platform: string;
  // Where the main process's log lies, without the user's name (LogFile.displayPath).
  readonly logFile: string;
  readonly status: AppStatus;
  readonly device: DeviceStatus;
  // When the status was copied, as an ISO 8601 time.
  readonly at: string;
}): string => {
  const { status, device } = options;
  const lines = [
    `${options.appName} ${status.appVersion} (${status.generation}, ${options.platform})`,
    `Copied: ${options.at}`,
    `Update channel: ${status.updates.channel}; update: ${updateLine(status.updates.state)}`,
    "Networks:",
    ...(status.tailnets.length === 0
      ? ["  none"]
      : status.tailnets.map((tailnet) => {
          const detail = tailnetDetail(tailnet);
          return `  ${tailnet.tailnet}: ${tailnet.state}${detail === "" ? "" : ` (${detail})`}`;
        })),
    `Network list: ${networkListLine(status)}`,
    ...(status.networksByControlServer.length === 0
      ? []
      : [`  routed by the control server: ${status.networksByControlServer.join(", ")}`]),
    ...(status.networksSkipped.length === 0
      ? []
      : [`  left out, no addresses: ${status.networksSkipped.join(", ")}`]),
    "Helper programs:",
    ...status.helpers.map((helper) =>
      helper.state === "ready"
        ? `  ${helper.name}: ready ${helper.version}`
        : `  ${helper.name}: failed`,
    ),
    `Page: ${pageLine(status.page)}`,
    `Log file: ${options.logFile}`,
    `Agent Desktop: ${device.state}; account ${device.account}; agent ${agentLine(device.agent)}`,
    // Each Environment by its place in the list, never by its host.
    ...device.switches.map(
      (entry, index) =>
        `  Environment ${index + 1}: ${entry.switch.phase}${
          entry.switch.phase === "off" && entry.switch.problem !== null
            ? ` (${entry.switch.problem.from}: ${entry.switch.problem.reason})`
            : ""
        }; channel ${entry.channel.state}`,
    ),
  ];
  return `${lines.join("\n")}\n`;
};

// The latest read of the person's networks: its problem as a code, the HTTP status and the networks
// it names, never an address.
const networkListLine = (status: AppStatus): string => {
  const problem = status.networksProblem;
  if (problem === null) return status.tailnetSource;
  const http = problem.status === undefined ? "" : `, HTTP ${problem.status}`;
  const names = problem.tailnets.length === 0 ? "" : `: ${problem.tailnets.join(", ")}`;
  return `${status.tailnetSource}; not read (${problem.code}${http}${names})`;
};

const updateLine = (state: AppStatus["updates"]["state"]): string => {
  switch (state.phase) {
    case "off":
      return `off (${state.reason})`;
    case "failed":
      return "failed";
    case "downloading":
    case "ready":
    case "installing":
    case "restarting":
      return `${state.phase} ${state.version}`;
    default:
      return state.phase;
  }
};

const pageLine = (page: AppStatus["page"]): string => {
  switch (page.outcome) {
    case "shown":
      return `shown (HTTP ${page.responseCode})`;
    case "waiting":
    case "failed":
      return `${page.outcome} (${page.code})`;
    case "refused":
      return page.inBrowser ? "refused, opened in the browser" : "refused";
    case "crashed":
      return `crashed (${page.reason})`;
    default:
      return page.outcome;
  }
};

// The working agent's Environment stays unnamed: its label is the Environment's host.
const agentLine = (agent: DeviceStatus["agent"]): string =>
  agent === null ? "none" : agent === "unknown" ? "unknown" : "working";
