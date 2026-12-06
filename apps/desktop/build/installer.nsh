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

; An update a start installs while the person looks on (main/UpdatingWindow.ts): the app's window
; "updating" closes with the app, so the installer says the same two sentences until it opens the
; new version. The app leaves them in its language in update-window.txt; a hidden start or a quiet
; install leaves none, and then nothing shows.
!macro customInit
  ${if} ${isUpdated}
    IfFileExists "$APPDATA\Lazurio App\update-window.txt" 0 lazurio_no_window
      FileOpen $0 "$APPDATA\Lazurio App\update-window.txt" r
      FileReadUTF16LE $0 $1
      FileReadUTF16LE $0 $2
      FileClose $0
      Delete "$APPDATA\Lazurio App\update-window.txt"
      ; Each line ends with CRLF, which the window does not show.
      StrCpy $1 $1 -2
      StrCpy $2 $2 -2
      ; Control 76 is the upper line, the last argument the lower one (Windows CI's picture).
      Banner::show /set 76 "$1" "$2"
    lazurio_no_window:
  ${endIf}
!macroend
