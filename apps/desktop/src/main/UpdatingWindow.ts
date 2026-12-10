import * as Electron from "electron";

import { APP_NAME } from "../shared/appName.ts";

// The small window "Lazurio App is updating" while a Windows start installs an update (ADR 0005,
// variant B of the window's messages, prototypes-lazurio#179). It opens before the start asks
// electron-updater, so it shows a moment after the click. The installer closes the app within about
// a second and a half, so its own window says the same until the new version opens.

// `<userData>/update-window.txt`: the two sentences for the installer's window, which reads and
// deletes it (build/installer.nsh). A hidden start or a quiet install leaves none, so shows nothing.
export const INSTALLER_NOTE_FILE = "update-window.txt";

// How long the app's window stays once the installer runs, so the installer's window shows first;
// the installer closes the app itself after about 1.3 s.
export const HANDOVER_MS = 1_000;

// Each sentence a line ended by CRLF, in UTF-16LE without a BOM, as NSIS's FileReadUTF16LE reads it.
export const installerNote = (title: string, text: string): Uint8Array =>
  new Uint8Array(Buffer.from(`${title}\r\n${text}\r\n`, "utf16le"));

const escape = (value: string): string =>
  value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");

// The page, as the prototype draws it: the mark, the two sentences and a bar that moves; no script.
const page = (title: string, text: string): string => `<!doctype html>
<html><head><meta charset="utf-8"><title>${escape(APP_NAME)}</title><style>
:root{color-scheme:light dark;--surface:#fff;--text:#16181d;--muted:#5b6270;--line:#e3e6eb}
@media (prefers-color-scheme:dark){:root{--surface:#111318;--text:#eceef2;--muted:#a3a9b5;--line:#2a2e37}}
html,body{margin:0;height:100%;background:var(--surface);color:var(--text);font:13px system-ui,"Segoe UI",sans-serif}
main{display:grid;gap:6px;justify-items:center;align-content:center;height:100%;box-sizing:border-box;padding:24px;text-align:center}
.mark{width:32px;height:32px;border-radius:8px;background:linear-gradient(135deg,#3b49df,#1b1fa8)}
p{margin:0 0 8px;color:var(--muted)}
.bar{position:relative;width:100%;height:3px;overflow:hidden;border-radius:2px;background:var(--line)}
.bar::after{position:absolute;inset:0 70% 0 0;border-radius:2px;background:var(--text);content:"";animation:move 1.4s linear infinite}
@keyframes move{from{transform:translateX(-100%)}to{transform:translateX(340%)}}
@media (prefers-reduced-motion:reduce){.bar::after{animation:none;inset:0 50% 0 25%}}
</style></head><body><main><span class="mark" aria-hidden="true"></span><strong>${escape(title)}</strong><p>${escape(text)}</p><span class="bar" aria-hidden="true"></span></main></body></html>`;

export const open = (words: { readonly title: string; readonly text: string }) => {
  const window = new Electron.BrowserWindow({
    width: 360,
    height: 180,
    useContentSize: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    title: APP_NAME,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      javascript: false,
    },
  });
  window.removeMenu();
  window.once("ready-to-show", () => window.show());
  void window.loadURL(
    `data:text/html;charset=utf-8,${encodeURIComponent(page(words.title, words.text))}`,
  );
  return window;
};
