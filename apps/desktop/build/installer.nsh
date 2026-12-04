; electron-builder's NSIS hook (nsis.include defaults to build/installer.nsh): a real uninstall
; also removes the updater's cache, a downloaded installer nobody needs once the app is gone
; (Lazurio/lazurio-app#23). An update runs the old version's uninstaller too, with the new
; installer in that cache, so the cache stays then. The data folder always stays (ADR 0005).
!macro customUnInstall
  ${ifNot} ${isUpdated}
    RMDir /r "$LOCALAPPDATA\lazurio-app-updater"
    ; The start at sign-in (Lifecycle.loginItem): its Run value is named by the AppUserModelID.
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "io.lazurio.app"
  ${endIf}
!macroend

; The install a quit starts leaves the app closed (ADR 0005), unless the person opened the app again
; while it ran: that start, which this installer would have closed, left a request in the data
; folder and ended (src/main/QuitInstall.ts, REOPEN_FILE; the folder is main.ts's DATA_FOLDER). Then
; the installer opens the app once it installed, as --force-run does. The Restart button and a
; quiet install already pass --force-run.
!macro customInstall
  ${if} ${isUpdated}
  ${andIfNot} ${isForceRun}
  ${andIf} ${FileExists} "$APPDATA\Lazurio App\reopen-after-update"
    Delete "$APPDATA\Lazurio App\reopen-after-update"
    !insertmacro StartApp
  ${endIf}
!macroend
