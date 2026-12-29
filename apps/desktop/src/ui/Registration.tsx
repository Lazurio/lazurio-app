import type { TailnetStatus } from "../shared/bridge.ts";
import { connectAction, ipv4Of, networksToConnect } from "../shared/registration.ts";
import type { Text } from "./messages.ts";

// The networks this device is not in, and what the person does about them (docs/adr/0011): one
// click for every waiting network, another try after a failed one, and the control server's page in
// the browser as the last way, which never opens by itself.
export function ConnectNetworks({
  tailnets,
  text,
  signIn,
  signingIn,
  styles,
}: {
  readonly tailnets: ReadonlyArray<TailnetStatus>;
  readonly text: Text;
  readonly signIn: () => void;
  readonly signingIn: boolean;
  readonly styles: { readonly primary: string; readonly secondary: string };
}) {
  const waiting = networksToConnect(tailnets);
  const action = connectAction(waiting);
  if (waiting.click.length === 0 && waiting.failed.length === 0) return null;
  const words = text.registration;
  return (
    <div className="connect" data-connect-networks="">
      {waiting.click.length === 0 ? null : (
        <>
          <p>{words.notConnected}</p>
          <ul className="connect__networks">
            {waiting.click.map((tailnet) => (
              <li key={tailnet} data-connect-network={tailnet}>
                {tailnet}
              </li>
            ))}
          </ul>
        </>
      )}
      {[...new Set(waiting.failed.map(({ problem }) => problem))].map((problem) => (
        <p key={problem} data-connect-problem={problem}>
          <strong>
            {waiting.failed
              .filter((network) => network.problem === problem)
              .map(({ tailnet }) => tailnet)
              .join(", ")}
          </strong>
          {": "}
          {words.problems[problem]}
        </p>
      ))}
      <div className="connect__actions">
        {action === "sign-in" ? (
          <button
            type="button"
            className={styles.primary}
            data-action="networks-connect-sign-in"
            disabled={signingIn}
            onClick={signIn}
          >
            {signingIn ? text.networkBarSteps.signingIn : text.networksSignIn}
          </button>
        ) : null}
        {action === "connect" || (action === "sign-in" && waiting.click.length > 0) ? (
          <button
            type="button"
            className={action === "connect" ? styles.primary : styles.secondary}
            data-action="networks-connect"
            onClick={() => void window.lazurio.connectTailnets()}
          >
            {words.connect}
          </button>
        ) : null}
        {action === "again" ? (
          <button
            type="button"
            className={styles.primary}
            data-action="networks-connect-again"
            onClick={() => void window.lazurio.connectTailnets()}
          >
            {text.page.retry}
          </button>
        ) : null}
        {waiting.failed.map(({ tailnet }) => (
          <button
            key={tailnet}
            type="button"
            className={styles.secondary}
            data-action="tailnet-open-sign-in"
            data-connect-network={tailnet}
            onClick={() => void window.lazurio.openTailnetSignIn(tailnet)}
          >
            {waiting.failed.length === 1
              ? words.openInBrowser
              : words.openNamedInBrowser.replace("{name}", tailnet)}
          </button>
        ))}
      </div>
    </div>
  );
}

// This device as its Admin sees it (docs/adr/0011, point 7): its name, the code made from its
// current key and its IPv4 address, before the approval and after it.
export function DeviceIdentity({
  status,
  waitSaid = false,
  text,
}: {
  readonly status: Extract<TailnetStatus, { readonly state: "running" }>;
  // The page around it already says what this device waits for.
  readonly waitSaid?: boolean;
  readonly text: Text;
}) {
  const words = text.registration;
  const address = ipv4Of(status.addresses);
  const unknown = status.joined?.by === "unknown";
  return (
    <div className="device" data-device={status.tailnet} data-approval={status.approval}>
      {unknown || waitSaid ? null : status.approval === "waiting" ? (
        <p>{status.personal === true ? words.waitingPersonal : words.waitingAdmin}</p>
      ) : status.approval === "unknown" ? (
        <p>{words.approvalUnknown}</p>
      ) : null}
      {status.approval === "open" ? null : <p>{words.compare}</p>}
      <dl className="device__facts">
        {status.name === undefined ? null : (
          <>
            <dt>{words.deviceName}</dt>
            <dd data-device-name="">{status.name}</dd>
          </>
        )}
        {status.code === undefined ? null : (
          <>
            <dt>{words.deviceCode}</dt>
            <dd className="device__code" data-device-code="">
              {status.code}
            </dd>
          </>
        )}
        {address === undefined ? null : (
          <>
            <dt>{words.deviceAddress}</dt>
            <dd data-device-address="">{address}</dd>
          </>
        )}
        {status.joined?.by === "account" && status.joined.name !== "" ? (
          <>
            <dt>{words.deviceAccount}</dt>
            <dd data-device-account="">{status.joined.name}</dd>
          </>
        ) : null}
      </dl>
      {unknown ? (
        <div data-device-doubted="">
          <p>{words.accountUnknown}</p>
          <button
            type="button"
            data-action="tailnet-start-over"
            onClick={() => void window.lazurio.startTailnetOver(status.tailnet)}
          >
            {words.startOver}
          </button>
        </div>
      ) : null}
    </div>
  );
}
