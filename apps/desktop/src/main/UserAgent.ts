// Pages of the web Lazurio tell the app from a browser by this token in the user agent, for
// example the Dashboard, which then leaves out its advice about Tailscale: the app joins the
// Organization's network itself. Electron puts the product's name there by default; the app does
// not depend on that name.
const appToken = (version: string): string => `LazurioApp/${version}`;

// UI capability hint only. The native menu always checks Chromium's frame and image itself.
export const withImageMenu = (userAgent: string): string =>
  userAgent.includes("LazurioImageSave/1") ? userAgent : userAgent + " LazurioImageSave/1";

// Tells an Environment's Integrations page that this app carries a sign-in to the system's browser
// and back (IntegrationSignIn.ts). The Environment trusts only the app's own request, never this.
export const withIntegrationReturn = (userAgent: string): string =>
  userAgent.includes("LazurioIntegrationReturn/1")
    ? userAgent
    : `${userAgent} LazurioIntegrationReturn/1`;

export const withAppToken = (userAgent: string, version: string): string =>
  userAgent.includes(appToken(version)) ? userAgent : `${userAgent} ${appToken(version)}`;
