import { useState } from "react";

import type { AppStatus } from "../shared/bridge.ts";
import { offersSignIn, type NetworkBarStep } from "../shared/networkBar.ts";
import {
  pageKindOf,
  problemOf,
  reasonOf,
  servingTailnetOf,
  signInProviderName,
  type PageProblem,
} from "../shared/pageProblem.ts";
import {
  helpFrom,
  stepAfterFailure,
  waitingStepFor,
  type WaitingStep,
} from "../shared/waitingStep.ts";
import { localeOf, messages, type Text } from "./messages.ts";
import { skippedSentence } from "./networkSentences.ts";
import { signInLabel, useNetworkSignIn } from "./networkSignIn.ts";

// What the window shows in the remote page's place while it cannot show (MainWindow.ts): why its
// load failed, or, waiting for the tailnet that serves the page, the step the person is at with it
// (shared/waitingStep.ts), and a button that opens its sign-in again. Retry loads the page again.
// Without the Organization's network it offers the sign-in with the Lazurio account first.
export function Waiting() {
  const text = messages[localeOf(navigator.language)];
  const problem = problemOf(location.search);
  const served = servingTailnetOf(location.search);
  const [retrying, setRetrying] = useState(false);
  const network = useNetworkSignIn();
  // Unknown until the app answers: a page that waits for a tailnet says nothing until then, so it
  // never shows a general sentence for a moment before the step (it loads again on every attempt).
  const tailnets = network.status?.tailnets;
  const waitsForTailnet = problem === undefined || problem.kind === "waiting";
  if (waitsForTailnet && tailnets === undefined) {
    return <main className="waiting" data-problem={problem?.kind ?? "waiting"} aria-busy="true" />;
  }
  const step =
    waitsForTailnet && tailnets !== undefined
      ? stepAfterFailure(
          waitingStepFor(tailnets, served),
          problem?.kind === "waiting" && problem.ran === true,
        )
      : undefined;
  const helper =
    step === "unreachable" && network.status !== undefined
      ? helpFrom(network.status, served)
      : undefined;
  const signs =
    problem?.kind === "network" && network.step !== undefined && offersSignIn(network.step);
  // That button already says Try again: a second one beside it would only reload the page.
  const readsAgain = signs && (network.step === "not-read" || network.step === "empty");
  const retry = () => {
    setRetrying(true);
    void window.lazurio.retryPage().finally(() => setRetrying(false));
  };
  const back = () => {
    setRetrying(true);
    void window.lazurio.firstPage().finally(() => setRetrying(false));
  };
  const hideMissingNetworkCode =
    network.status === undefined || network.status.account === "signed-out";
  const words =
    step === undefined
      ? wordsOf(problem, text, networkLead(network.status, network.step, text))
      : stepWords(step, text);
  const help = step === undefined ? helpOf(problem, network.step, text) : stepHelp(step, text);
  const detail = step === undefined ? detailOf(problem, text, hideMissingNetworkCode) : undefined;
  const showStatus = (className: string) => (
    <button
      type="button"
      className={className}
      data-action="waiting-show-status"
      onClick={() => void window.lazurio.setStatusPanel(true)}
    >
      {text.waiting.showStatus}
    </button>
  );
  return (
    <main
      className="waiting"
      data-problem={problem?.kind ?? "waiting"}
      {...(step === undefined ? {} : { "data-waiting-step": step })}
    >
      <h1>{words.title}</h1>
      <p>{words.lead}</p>
      {signs && network.failed ? <p role="alert">{text.networksSignInFailed}</p> : null}
      <div className="waiting__actions">
        {/* The app's status is where the person finds what to do with a key or saved state. */}
        {step === "key" ? showStatus("") : null}
        {step === "sign-in" && served !== undefined ? (
          <button
            type="button"
            data-action="tailnet-sign-in-again"
            onClick={() => void window.lazurio.openTailnetSignIn(served)}
          >
            {text.waiting.signInAgain}
          </button>
        ) : null}
        {signs ? (
          <button
            type="button"
            data-action="networks-sign-in"
            disabled={network.signingIn}
            onClick={network.signIn}
          >
            {network.signingIn || network.step === undefined
              ? text.networkBarSteps.signingIn
              : signInLabel(network.step, network.failed, text)}
          </button>
        ) : null}
        {(problem?.kind === "sign-in-external" && !problem.canReturn) || readsAgain ? null : (
          <button
            type="button"
            className={
              step === "sign-in" || step === "key" || signs ? "waiting__secondary" : undefined
            }
            data-action="page-retry"
            disabled={retrying}
            onClick={retry}
          >
            {retrying
              ? text.page.retrying
              : problem?.kind === "sign-in-provider" || problem?.kind === "sign-in-external"
                ? text.page.signInProviderBack
                : problem?.kind === "sign-in-required"
                  ? text.page.signInRequiredContinue
                  : text.page.retry}
          </button>
        )}
        <button
          type="button"
          className={
            problem?.kind === "sign-in-external" && !problem.canReturn
              ? undefined
              : "waiting__secondary"
          }
          data-action="page-first"
          disabled={retrying}
          onClick={back}
        >
          {text.page.back}
        </button>
        {step === "unreachable" || step === "key" ? null : showStatus("waiting__secondary")}
      </div>
      {helper === undefined && help === undefined && detail === undefined ? null : (
        <div className="waiting__help">
          {helper === undefined ||
          (problem?.kind === "waiting" && problem.reached === true) ? null : (
            <p>{text.waiting.firstTime[helper]}</p>
          )}
          {helper === undefined ? null : <p>{text.waiting.stillNot[helper]}</p>}
          {help === undefined ? null : <p>{help}</p>}
          {detail === undefined ? null : <p className="waiting__code">{detail}</p>}
        </div>
      )}
    </main>
  );
}

const stepWords = (
  step: WaitingStep,
  text: Text,
): { readonly title: string; readonly lead: string } => {
  const words = text.waiting;
  switch (step) {
    case "key-unopened":
      return { title: words.keyTitle, lead: words.keyUnopenedLead };
    case "key":
      return { title: words.keyTitle, lead: words.keyLead };
    case "sign-in":
      return { title: words.signInTitle, lead: words.signInLead };
    case "connecting":
      return { title: words.connectingTitle, lead: words.connectingLead };
    case "unreachable":
      return { title: words.unreachableTitle, lead: words.unreachableLead };
  }
};

// The "network" page's explanation: the general one, or for a read that failed what to do (its reason
// is in the app's status), or the networks left out without addresses.
const networkLead = (
  status: AppStatus | undefined,
  step: NetworkBarStep | undefined,
  text: Text,
): string => {
  if (step === "not-read" && status?.networksProblem != null) {
    return text.networkNotReadHelp;
  }
  if (step === "skipped" && status !== undefined) {
    return `${skippedSentence(status.networksSkipped, text)} ${text.networkSkippedHelp}`;
  }
  return text.page.networkLead;
};

// What to do when the first advice did not help, quieter, under the buttons. Nothing where the lead
// already says it all.
const stepHelp = (step: WaitingStep, text: Text): string | undefined =>
  step === "key-unopened" ? text.page.persists : undefined;

const helpOf = (
  problem: PageProblem | undefined,
  step: NetworkBarStep | undefined,
  text: Text,
): string | undefined => {
  switch (problem?.kind) {
    case "browser":
    case "refused":
    case "sign-in-provider":
    case "sign-in-external":
    case "sign-in-required":
      return undefined;
    case "network":
      return step === "not-read" || step === "skipped" ? undefined : text.page.networkHelp;
    default:
      return text.page.persists;
  }
};

// The address and Chromium's code, for whoever helps the person.
const detailOf = (
  problem: PageProblem | undefined,
  text: Text,
  hideMissingNetworkCode: boolean,
): string | undefined => {
  const code = (value: number) => text.page.code.replace("{code}", String(value));
  switch (problem?.kind) {
    case "waiting":
      return code(problem.code);
    case "failed":
      return `${code(problem.code)} · ${problem.host}`;
    case "proxy":
      return `${code(407)} · ${problem.host}`;
    case "slow":
    case "refused":
      return problem.host;
    case "sign-in-callback-refused":
      return code(403);
    case "network":
      return problem.code === -105 && hideMissingNetworkCode ? undefined : code(problem.code);
    default:
      return undefined;
  }
};

const wordsOf = (
  problem: PageProblem | undefined,
  text: Text,
  networkMissing: string,
): { readonly title: string; readonly lead: string } => {
  const page = text.page;
  const withHost = (template: string, host: string) => template.replace("{host}", host);
  switch (problem?.kind) {
    case undefined:
      return { title: text.waiting.title, lead: text.waiting.lead };
    case "waiting":
      return {
        title: text.waiting.title,
        lead: text.waiting.lead,
      };
    case "failed":
      return {
        title: page.failedTitles[pageKindOf(problem.host)],
        lead: withHost(page.reasons[reasonOf(problem.code)], problem.host),
      };
    case "slow":
      return {
        title: page.slowTitles[pageKindOf(problem.host)],
        lead: withHost(page.slowLead, problem.host),
      };
    case "proxy":
      return {
        title: page.failedTitles[pageKindOf(problem.host)],
        lead: withHost(page.proxyLead, problem.host),
      };
    case "refused":
      return { title: page.refusedTitle, lead: withHost(page.refusedLead, problem.host) };
    case "browser":
      return { title: page.browserTitle, lead: withHost(page.browserLead, problem.host) };
    case "sign-in-provider": {
      const service = signInProviderName(problem.host);
      return {
        title: page.signInProviderTitle.replace("{service}", service),
        lead: page.signInProviderLead.replace("{service}", service),
      };
    }
    case "sign-in-external":
      return {
        title: withHost(page.signInExternalTitle, problem.host),
        lead: withHost(
          problem.canReturn ? page.signInExternalLead : page.signInExternalNoBackLead,
          problem.host,
        ),
      };
    case "sign-in-required":
      return {
        title: page.signInRequiredTitle,
        lead: page.signInRequiredLead,
      };
    case "sign-in-callback-refused":
      return {
        title: page.signInCallbackRefusedTitle,
        lead: page.signInCallbackRefusedLead,
      };
    case "sign-in-left":
      return { title: page.signInLeftTitle, lead: page.signInLeftLead };
    case "network":
      return {
        title: page.networkTitle,
        lead: networkMissing,
      };
    case "crashed":
      return {
        title: page.crashedTitles[pageKindOf(problem.host)],
        lead: page.crashedLead,
      };
  }
};
