import { useEffect, useState } from "react";

import { updateBarAction, updateBarShown, workingAgent } from "../shared/agentBar.ts";
import type { DeviceStatus } from "../shared/bridge.ts";
import {
  networkBarSentence,
  networkBarShown,
  offersSignIn,
  type NetworkBarSentence,
} from "../shared/networkBar.ts";
import { localeOf, messages, type Text } from "./messages.ts";
import type { AppStatus } from "../shared/bridge.ts";
import { notReadSentence, skippedSentence } from "./networkSentences.ts";
import { signInLabel, useNetworkSignIn } from "./networkSignIn.ts";

// The bar across the top of the main window while an agent holds the computer (?view=agent-bar):
// who works, Stop, and the Agent Desktop window. Without an agent, and without the Organization's
// network, it says that on every page, with the account's sign-in that brings the person's networks
// and a button for what to do. The main process gives it height only then (agentBarHeight).
export function AgentBar() {
  const [status, setStatus] = useState<DeviceStatus | null>(null);
  // Fixed for the app's run; once the network appears, the app starts again (SettingWatch.ts and
  // NetworkDirectory.ts).
  const network = useNetworkSignIn();
  const networkShown = network.status !== undefined && networkBarShown(network.status);
  const [stopping, setStopping] = useState(false);
  const [stopFailed, setStopFailed] = useState(false);
  useEffect(() => {
    const stop = window.lazurio.device.subscribe(setStatus);
    void window.lazurio.device.getState().then(setStatus);
    return stop;
  }, []);
  const words = messages[localeOf(navigator.language)];
  const text = words.device;
  const agent = workingAgent(status);
  if (agent === null && networkShown && network.step !== undefined) {
    const signs = offersSignIn(network.step);
    // While the sign-in waits in the browser, the bar says so and offers only to copy its
    // address, once the attempt has one; otherwise the sentence, the sign-in and the help.
    const sentence = network.signingIn
      ? words.networkBarSteps.signingIn
      : network.failed
        ? words.networksSignInFailed
        : barSentence(
            networkBarSentence(network.step, (network.status?.tailnets.length ?? 0) > 0),
            words,
            network.status,
          );
    return (
      <div
        className="agent-bar"
        data-agent-bar="network"
        data-network-step={network.step}
        role="status"
      >
        <p className="agent-bar__text">{sentence}</p>
        {network.signingIn ? (
          network.status?.signInCopyable === true ? (
            <button
              type="button"
              className="agent-bar__secondary"
              data-action="networks-copy-sign-in"
              onClick={network.copySignIn}
            >
              {network.copied === "copied"
                ? words.networkBarSteps.copied
                : network.copied === "failed"
                  ? words.networkBarSteps.copyFailed
                  : words.networkBarSteps.copy}
            </button>
          ) : null
        ) : (
          <>
            {signs ? (
              <button type="button" data-action="networks-sign-in" onClick={network.signIn}>
                <span className="agent-bar__long">
                  {signInLabel(network.step, network.failed, words)}
                </span>
                <span className="agent-bar__short">
                  {signInLabel(network.step, network.failed, words, "short")}
                </span>
              </button>
            ) : null}
            <button
              type="button"
              className={signs ? "agent-bar__secondary agent-bar__help" : "agent-bar__help"}
              data-action="network-help"
              onClick={() => void window.lazurio.showNetworkHelp()}
            >
              {words.networkHelp}
            </button>
          </>
        )}
      </div>
    );
  }
  // After a quit that could not install the update, once, until the person closes it.
  if (agent === null && network.status !== undefined && updateBarShown(network.status)) {
    const waits = network.status.updateWaits;
    const template =
      waits?.reason === "administrator" ? words.updates.barAdministrator : words.updates.barFailed;
    return (
      <div
        className="agent-bar"
        data-agent-bar="update"
        data-update-reason={waits?.reason}
        role="status"
      >
        <p className="agent-bar__text">{template.replace("{version}", waits?.version ?? "")}</p>
        {updateBarAction(network.status) === "install" ? (
          <button
            type="button"
            data-action="update-install"
            onClick={() => void window.lazurio.installUpdate()}
          >
            {words.updates.install}
          </button>
        ) : (
          <button
            type="button"
            data-action="update-show-status"
            onClick={() => void window.lazurio.setStatusPanel(true)}
          >
            {words.waiting.showStatus}
          </button>
        )}
        <button
          type="button"
          className="agent-bar__secondary"
          data-action="update-bar-close"
          onClick={() => void window.lazurio.dismissUpdateWaits()}
        >
          {words.updates.barClose}
        </button>
      </div>
    );
  }
  if (agent === null) return <div className="agent-bar" data-agent-bar="none" />;
  const stopAgent = () => {
    setStopping(true);
    setStopFailed(false);
    window.lazurio.device
      .stop()
      .catch(() => setStopFailed(true))
      .finally(() => setStopping(false));
  };
  return (
    <div className="agent-bar" data-agent-bar={agent.environmentId} role="status">
      <p className="agent-bar__text">
        {stopFailed ? text.stopFailed : text.agentWorking.replace("{label}", agent.label)}
      </p>
      <button type="button" data-action="device-stop" disabled={stopping} onClick={stopAgent}>
        {text.stop}
      </button>
      <button
        type="button"
        className="agent-bar__secondary"
        data-action="device-open-window"
        onClick={() => void window.lazurio.device.openWindow()}
      >
        {text.barOpen}
      </button>
    </div>
  );
}

const barSentence = (
  sentence: NetworkBarSentence,
  words: Text,
  status: AppStatus | undefined,
): string => {
  switch (sentence) {
    case "own-networks":
      return words.networkBarSteps.ownNetworks;
    case "reading":
      return words.networkBarSteps.reading;
    case "not-read":
      return status?.networksProblem == null
        ? words.networkBarSteps.notRead
        : notReadSentence(status.networksProblem, words);
    case "skipped":
      return skippedSentence(status?.networksSkipped ?? [], words);
    case "empty":
      return words.networkBarSteps.empty;
    default:
      return words.networkBar;
  }
};
