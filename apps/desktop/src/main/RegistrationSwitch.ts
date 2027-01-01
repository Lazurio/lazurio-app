import * as Option from "effect/Option";

import { channelOfVersion } from "./UpdateChannel.ts";

// Whether the app may register its own device by itself, as Lazurio Auth says with every read of
// the person's networks (docs/adr/0011, point 3): one value for the whole answer, so an app already
// released is switched off everywhere at once.

// The field in Auth's answer, beside `networks`: `true` while registration is on, absent while off.
export const APP_REGISTRATION_FIELD = "appRegistration";

// TO REMOVE once Lazurio Auth has the switch on: until then a nightly build, and no other, takes
// the missing field as allowed, so that the trial can run.
const missingAllowed = (appVersion: string): boolean => channelOfVersion(appVersion) === "nightly";

// Only the literal `true` of the answer read right before the registration allows it.
export const registrationAllowed = (
  answered: Option.Option<unknown>,
  appVersion: string,
): boolean =>
  Option.match(answered, {
    onNone: () => missingAllowed(appVersion),
    onSome: (value) => value === true,
  });
