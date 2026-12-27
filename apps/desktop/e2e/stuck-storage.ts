// End-to-end tests only: loaded into the app before its own code (Electron's --require), so that no
// session's storage can be cleared from the start on, as on a disk that refuses it.
import { app } from "electron";

app.on("session-created", (session) => {
  session.clearStorageData = () => Promise.reject(new Error("the test's storage stays"));
});
