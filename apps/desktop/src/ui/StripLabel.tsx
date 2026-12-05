import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { stripLabelOf, updateBarAction, updateBarShown, workingAgent } from "../shared/agentBar.ts";
import type { DeviceStatus } from "../shared/bridge.ts";
import { networkBarShown, offersSignIn, type NetworkBarStep } from "../shared/networkBar.ts";
import type { Text } from "./messages.ts";
import { networkHelpOf } from "./networkSentences.ts";
import { signInLabel, useNetworkSignIn } from "./networkSignIn.ts";

// The label at the end of the tab strip (variant B of the window's messages, prototypes-lazurio#179):
// one state, its one action and "?" for the bubble "Status" with every message, one thing at a
// time (stripLabelOf). In a narrow strip the action stands for the state.

// The strip's own height (MainWindow.STRIP_HEIGHT); the bubble lies under it, over the page.
const STRIP_HEIGHT = 40;
// Room for the bubble's shadow below it, and its gap under the strip (styles.css, top: 46px).
const SHADOW = 24;
const GAP = 6;
// The bubble's height at most, however tall the window.
const BUBBLE_MAX = 480;

const help = (text: Text, open: boolean, onClick: () => void) => (
  <button
    type="button"
    className="tabs__icon"
    aria-label={text.tabs.label.help}
    aria-expanded={open}
    data-action="status-bubble"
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

// The bubble "Status" under the strip, over the page (prototypes-lazurio#179, B): every message with
// its sentence and action. The strip's view grows by its height while it is open (TabCommand
// "Bubble"); a press elsewhere, Escape or leaving the strip closes it.
function StatusBubble({
  text,
  room,
  onClose,
  children,
}: {
  readonly text: Text;
  // The height under the strip (TabsView.bubbleRoom): the bubble scrolls within what is left of it.
  readonly room: number | undefined;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const maxHeight =
    room === undefined ? BUBBLE_MAX : Math.max(0, Math.min(BUBBLE_MAX, room - GAP - SHADOW));
  const bubble = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const element = bubble.current;
    if (element === null) return;
    const report = () => {
      const height = Math.ceil(element.getBoundingClientRect().bottom) - STRIP_HEIGHT + SHADOW;
      void window.lazurio.tabs.command({ _tag: "Bubble", height });
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(element);
    element.focus();
    return () => {
      observer.disconnect();
      void window.lazurio.tabs.command({ _tag: "Bubble", height: 0 });
    };
  }, []);
  useEffect(() => {
    const away = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return onClose();
      if (bubble.current?.contains(target) === true) return;
      if (target.closest('[data-action="status-bubble"]') !== null) return;
      onClose();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("pointerdown", away);
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("pointerdown", away);
      window.removeEventListener("keydown", escape);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);
  const words = text.tabs.bubble;
  return (
    <section
      className="tabs__bubble"
      ref={bubble}
      role="dialog"
      aria-label={words.title}
      tabIndex={-1}
      data-status-bubble=""
      style={{ maxHeight }}
    >
      <header>
        <strong>{words.title}</strong>
        <button
          type="button"
          className="tabs__icon"
          aria-label={words.close}
          data-action="status-bubble-close"
          onClick={onClose}
        >
          <svg width={13} height={13} viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path
              d="M4.5 4.5l7 7M11.5 4.5l-7 7"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </header>
      {children}
    </section>
  );
}

export function StripLabel({
  text,
  room,
}: {
  readonly text: Text;
  readonly room?: number | undefined;
}) {
  const [device, setDevice] = useState<DeviceStatus | null>(null);
  const network = useNetworkSignIn();
  const [stopping, setStopping] = useState(false);
  const [stopFailed, setStopFailed] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const stop = window.lazurio.device.subscribe(setDevice);
    void window.lazurio.device.getState().then(setDevice);
    return stop;
  }, []);
  const words = text.tabs.label;
  const kind = stripLabelOf(device, network.status);
  // With nothing left to say the label goes, and its bubble with it (adjusted while rendering).
  const [seenKind, setSeenKind] = useState(kind);
  if (seenKind !== kind) {
    setSeenKind(kind);
    if (kind === "none") setOpen(false);
  }
  const close = useCallback(() => setOpen(false), []);
  const toggle = () => setOpen((shown) => !shown);
  const agent = workingAgent(device);
  const stopAgent = () => {
    setStopping(true);
    setStopFailed(false);
    window.lazurio.device
      .stop()
      .catch(() => setStopFailed(true))
      .finally(() => setStopping(false));
  };
  const step = network.step;
  // While the sign-in waits in the browser, only its address can be copied, once it has one.
  const networkAction =
    step === undefined ? null : network.signingIn ? (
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
  const status = network.status;
  const installs = status !== undefined && updateBarAction(status) === "install";
  const installButton = (
    <button
      type="button"
      className="tabs__action"
      data-action="update-install"
      onClick={() => void window.lazurio.installUpdate()}
    >
      {words.install}
    </button>
  );
  const label = labelOf();
  if (label === null) return null;
  return (
    <>
      {label}
      {open ? (
        <StatusBubble text={text} room={room} onClose={close}>
          {bubbleItems()}
        </StatusBubble>
      ) : null}
    </>
  );

  function bubbleItems(): ReactNode {
    const bubble = text.tabs.bubble;
    const items: Array<ReactNode> = [];
    if (agent !== null) {
      items.push(
        <li key="agent" data-tone="agent" data-bubble-item="agent">
          <strong>{bubble.agentTitle}</strong>
          <p>{bubble.agentText.replace("{label}", agent.label)}</p>
          <button
            type="button"
            className="tabs__action tabs__action--danger"
            disabled={stopping}
            onClick={stopAgent}
          >
            {words.stop}
          </button>
        </li>,
      );
    }
    if (status !== undefined && step !== undefined && networkBarShown(status)) {
      const signIn = step === "sign-in" || step === "sign-in-again";
      items.push(
        <li key="network" data-bubble-item="network">
          <strong>{bubble.networkTitle}</strong>
          <p>
            {network.signingIn
              ? text.networkBarSteps.signingIn
              : signIn && !network.failed
                ? bubble.networkSignIn
                : step === "empty"
                  ? `${text.networkBarSteps.empty} ${text.networkEmptyHelp}`
                  : networkHelpOf(status, text).message}
          </p>
          {networkAction}
          <button
            type="button"
            className="tabs__link"
            data-action="network-help"
            onClick={() => void window.lazurio.showNetworkHelp()}
          >
            {bubble.whatToDo}
          </button>
        </li>,
      );
    }
    if (status?.updateWaits != null && updateBarShown(status)) {
      const waits = status.updateWaits;
      items.push(
        <li key="update" data-bubble-item="update">
          <strong>{bubble.updateTitle}</strong>
          <p>
            {(waits.reason === "administrator"
              ? bubble.updateAdministrator
              : bubble.updateFailed
            ).replace("{version}", waits.version)}
          </p>
          {installs ? installButton : null}
        </li>,
      );
    }
    return (
      <>
        {items.length === 0 ? (
          <p className="tabs__bubble-ok">{bubble.ok}</p>
        ) : (
          <ul className="tabs__bubble-items">{items}</ul>
        )}
        {/* The app's status says the rest; once it is open, an update's label has said its part. */}
        <button
          type="button"
          className="tabs__link"
          data-action="status-show"
          onClick={() => {
            setOpen(false);
            void window.lazurio
              .setStatusPanel(true)
              .then(() =>
                status?.updateWaits == null ? undefined : window.lazurio.dismissUpdateWaits(),
              );
          }}
        >
          {bubble.appStatus}
        </button>
      </>
    );
  }

  function labelOf(): ReactNode {
    if (kind === "agent") {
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
          {help(text, open, toggle)}
        </div>
      );
    }
    if (kind === "network" && step !== undefined) {
      const action = networkAction;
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
          {help(text, open, toggle)}
        </div>
      );
    }
    if (kind === "update" && status?.updateWaits != null) {
      const waits = status.updateWaits;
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
          {installs ? installButton : null}
          {help(text, open, toggle)}
        </div>
      );
    }
    return null;
  }
}
