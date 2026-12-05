import { useEffect, useState } from "react";

import { stripLabelOf, updateBarAction, workingAgent } from "../shared/agentBar.ts";
import type { DeviceStatus } from "../shared/bridge.ts";
import { offersSignIn, type NetworkBarStep } from "../shared/networkBar.ts";
import type { Text } from "./messages.ts";
import { signInLabel, useNetworkSignIn } from "./networkSignIn.ts";

// The label at the end of the tab strip (variant B of the window's messages, prototypes-lazurio#179):
// one state, its one action and "?" for the whole explanation, one thing at a time
// (stripLabelOf). In a narrow strip the action stands for the state.

const help = (text: Text, action: string, onClick: () => void) => (
  <button
    type="button"
    className="tabs__icon"
    aria-label={text.tabs.label.help}
    data-action={action}
    onClick={onClick}
  >
    <svg width={16} height={16} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M6.3 6.2a1.8 1.8 0 1 1 2.5 1.7c-.5.2-.8.6-.8 1.1v.3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <circle cx="8" cy="11.4" r=".9" fill="currentColor" />
    </svg>
  </button>
);

const networkState = (step: NetworkBarStep, failed: boolean, text: Text): string => {
  const words = text.tabs.label;
  if (failed) return words.signInFailed;
  switch (step) {
    case "sign-in":
    case "sign-in-again":
      return words.notSignedIn;
    case "reading":
      return words.reading;
    case "not-read":
      return words.notRead;
    case "skipped":
      return words.skipped;
    case "empty":
      return words.empty;
    case "help":
      return words.notSetUp;
  }
};

export function StripLabel({ text }: { readonly text: Text }) {
  const [device, setDevice] = useState<DeviceStatus | null>(null);
  const network = useNetworkSignIn();
  const [stopping, setStopping] = useState(false);
  const [stopFailed, setStopFailed] = useState(false);
  useEffect(() => {
    const stop = window.lazurio.device.subscribe(setDevice);
    void window.lazurio.device.getState().then(setDevice);
    return stop;
  }, []);
  const words = text.tabs.label;
  const kind = stripLabelOf(device, network.status);
  if (kind === "agent") {
    const agent = workingAgent(device);
    const stopAgent = () => {
      setStopping(true);
      setStopFailed(false);
      window.lazurio.device
        .stop()
        .catch(() => setStopFailed(true))
        .finally(() => setStopping(false));
    };
    return (
      <div
        className="tabs__label"
        data-tone="agent"
        data-strip-label="agent"
        data-stop-failed={stopFailed}
        role="status"
      >
        {/* A stop that failed shows in every width: the agent may still be at work. */}
        <span
          className="tabs__state"
          data-agent-environment={agent?.environmentId}
          {...(stopFailed ? { role: "alert" } : {})}
        >
          <span className="tabs__state-dot" aria-hidden="true" />
          {stopFailed ? words.stopFailed : words.agent}
        </span>
        <button
          type="button"
          className="tabs__action tabs__action--danger"
          data-action="device-stop"
          disabled={stopping}
          onClick={stopAgent}
        >
          <span className="tabs__wide">{words.stop}</span>
          <span className="tabs__narrow">{words.stopAgent}</span>
        </button>
        {help(text, "device-open-window", () => void window.lazurio.device.openWindow())}
      </div>
    );
  }
  if (kind === "network" && network.step !== undefined) {
    const step = network.step;
    // While the sign-in waits in the browser, only its address can be copied, once it has one.
    const action = network.signingIn ? (
      network.status?.signInCopyable === true ? (
        <button
          type="button"
          className="tabs__action"
          data-action="networks-copy-sign-in"
          onClick={network.copySignIn}
        >
          {network.copied === "copied"
            ? text.networkBarSteps.copied
            : network.copied === "failed"
              ? text.networkBarSteps.copyFailed
              : text.networkBarSteps.copy}
        </button>
      ) : null
    ) : offersSignIn(step) ? (
      <button
        type="button"
        className="tabs__action tabs__action--primary"
        data-action="networks-sign-in"
        onClick={network.signIn}
      >
        {signInLabel(step, network.failed, text, "short")}
      </button>
    ) : null;
    return (
      <div
        className="tabs__label"
        data-tone="attention"
        data-strip-label="network"
        data-network-step={step}
        data-has-action={action !== null}
        role="status"
      >
        <span className="tabs__state">
          <span className="tabs__state-dot" aria-hidden="true" />
          {network.signingIn ? words.signingIn : networkState(step, network.failed, text)}
        </span>
        {action}
        {help(text, "network-help", () => void window.lazurio.showNetworkHelp())}
      </div>
    );
  }
  if (kind === "update" && network.status?.updateWaits != null) {
    const waits = network.status.updateWaits;
    const installs = updateBarAction(network.status) === "install";
    return (
      <div
        className="tabs__label"
        data-tone="attention"
        data-strip-label="update"
        data-update-reason={waits.reason}
        data-has-action={installs}
        role="status"
      >
        <span className="tabs__state">
          <span className="tabs__state-dot" aria-hidden="true" />
          {words.version.replace("{version}", waits.version)}
        </span>
        {installs ? (
          <button
            type="button"
            className="tabs__action"
            data-action="update-install"
            onClick={() => void window.lazurio.installUpdate()}
          >
            {words.install}
          </button>
        ) : null}
        {/* The app's status says why, in Updates; once it is open, the label has said its part. */}
        {help(text, "update-show-status", () => {
          void window.lazurio.setStatusPanel(true).then(() => window.lazurio.dismissUpdateWaits());
        })}
      </div>
    );
  }
  return null;
}
