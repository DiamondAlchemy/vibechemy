; Standalone NSIS harness that compiles and runs ONLY customCheckAppRunning from build/installer.nsh.
; Writes no files, no registry values, and no shortcuts.
; Compile on Windows with cached makensis.exe -WX:
;   makensis.exe -WX -NOCD -INPUTCHARSET UTF8 -DHARNESS_OUT=dist\check-harness.exe -DINCLUDE_NSH=build\installer.nsh src\packaging\fixtures\check-running-harness.nsi

Unicode true
SilentInstall silent
RequestExecutionLevel user
Name "Vibechemy Running Check Harness"
OutFile "${HARNESS_OUT}"

!include "LogicLib.nsh"

!define APP_ID "com.vibechemy.app"
!ifdef HARNESS_FAIL_CHECK
  !define APP_EXECUTABLE_FILENAME "bad$\" /INVALID"
!else
  !define APP_EXECUTABLE_FILENAME "vibechemy.exe"
!endif
!define /ifndef INCLUDE_NSH "build\installer.nsh"

!include "${INCLUDE_NSH}"

Section "check"
  !insertmacro customCheckAppRunning
  SetErrorLevel 0
SectionEnd
