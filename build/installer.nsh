; Custom NSIS include for Vibechemy (Windows per-user assisted installer).
; Included in BOTH installer and uninstaller builds by electron-builder (makensis -WX).
;
; Rules enforced here:
; 1. Never kill running Vibechemy or session-host processes silently.
;    Refuse with a plain message (or exit code 2 when running / 3 when the check failed, in silent /S mode).
; 2. Require positive evidence of absence: tasklist.exe runs directly (no cmd.exe, no pipe,
;    no user filter — refuses while any vibechemy.exe runs on this PC), exits 0,
;    produces non-empty output, and that output does not contain vibechemy.exe.
;    Any other outcome fails closed without changing anything.
; 3. Per-user only, no elevation, fixed canonical folder, Welcome page before install.
; 4. On genuine uninstall (not upgrade), remove the installer cache folder under %LOCALAPPDATA%,
;    while keeping %APPDATA%\vibechemy and %USERPROFILE%\.vibechemy untouched.

!ifndef BUILD_UNINSTALLER
  !macro customWelcomePage
    !insertmacro MUI_PAGE_WELCOME
  !macroend
!endif

!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!macro customCheckAppRunning
  ; Determine running state in $R5:
  ;   0 = proven absent (tasklist exited 0 with non-empty output, image absent)
  ;   1 = running (output contains ${APP_EXECUTABLE_FILENAME}, case-insensitive)
  ;   2 = check failed (default; fail closed)
  StrCpy $R5 2
  nsExec::ExecToStack '"$SYSDIR\tasklist.exe" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH'
  Pop $R0
  ${If} $R0 == 0
    Pop $R1
    ${If} $R1 != ""
      StrCpy $R5 0
      StrLen $R2 "${APP_EXECUTABLE_FILENAME}"
      StrLen $R3 $R1
      StrCpy $R4 0
      ${DoWhile} $R4 < $R3
        StrCpy $R0 $R1 $R2 $R4
        ${If} $R0 == "${APP_EXECUTABLE_FILENAME}"
          StrCpy $R5 1
          ${ExitDo}
        ${EndIf}
        IntOp $R4 $R4 + 1
      ${Loop}
    ${EndIf}
  ${EndIf}
  ${If} $R5 == 1
    ${IfNot} ${Silent}
      !ifdef BUILD_UNINSTALLER
        MessageBox MB_OK|MB_ICONEXCLAMATION "Vibechemy or its background session host is still running.$\r$\n$\r$\nUninstall never closes your panes for you. Open Vibechemy, choose File > Quit and Close All Panes, then run uninstall again."
      !else
        MessageBox MB_OK|MB_ICONEXCLAMATION "Vibechemy or its background session host is still running.$\r$\n$\r$\nSetup never closes your panes for you. Open Vibechemy, choose File > Quit and Close All Panes, then run setup again."
      !endif
    ${EndIf}
    SetErrorLevel 2
    Quit
  ${ElseIf} $R5 != 0
    ${IfNot} ${Silent}
      !ifdef BUILD_UNINSTALLER
        MessageBox MB_OK|MB_ICONEXCLAMATION "Uninstall could not check whether Vibechemy is running, so it changed nothing.$\r$\n$\r$\nClose Vibechemy (File > Quit and Close All Panes), then run uninstall again."
      !else
        MessageBox MB_OK|MB_ICONEXCLAMATION "Setup could not check whether Vibechemy is running, so it changed nothing.$\r$\n$\r$\nClose Vibechemy (File > Quit and Close All Panes), then run setup again."
      !endif
    ${EndIf}
    SetErrorLevel 3
    Quit
  ${EndIf}
!macroend

!ifdef BUILD_UNINSTALLER
  !macro customUnInstall
    ${ifNot} ${isUpdated}
      ; Remove the installer copy cached under %LOCALAPPDATA% by electron-builder's NSIS template.
      ; User data under %APPDATA%\vibechemy and %USERPROFILE%\.vibechemy is kept.
      RMDir /r "$LOCALAPPDATA\vibechemy-updater"
      ClearErrors
    ${endIf}
  !macroend
!endif
