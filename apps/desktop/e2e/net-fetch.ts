// End-to-end tests only: loaded into the app before its own code (Electron's --require). The main
// process asks Lazurio Auth with Node's fetch, which --host-resolver-rules does not reach;
// Chromium's knows the names of the test, from the start's first request on.
import { net } from "electron";

globalThis.fetch = (input, init) =>
  net.fetch(input instanceof URL ? input.toString() : input, init);
