; hcom_gui 커스텀 NSIS 설치 스크립트
; - 세련된 모노크롬 브랜딩과 명확한 한국어 안내 문구
; - 사용자 데이터(%LOCALAPPDATA%\hcom_gui)는 업데이트·재설치 시 보존

!macro customCheckAppRunning
  ; 이름이 같은 다른 설치본을 종료하지 않고 대상 실행 파일만 확인한다.
  InitPluginsDir
  File /oname=$PLUGINSDIR\check-app-running.ps1 "${BUILD_RESOURCES_DIR}\check-app-running.ps1"
  System::Call 'kernel32::SetEnvironmentVariable(t "HCOM_SETUP_TARGET_EXE", t "$INSTDIR\${APP_EXECUTABLE_FILENAME}")'
  nsExec::Exec '"$PowerShellPath" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\check-app-running.ps1"'
  Pop $0
  ${if} $0 != 0
    SetErrorLevel 17
    Quit
  ${endIf}
!macroend

!ifndef BUILD_UNINSTALLER
  Var isExistingInstallation
  Var setupWelcomeTitle
  Var setupWelcomeText
  Var setupFinishTitle
  Var setupFinishText
!endif

!macro customHeader
  !ifndef MUI_WELCOMEFINISHPAGE_BITMAP_NOSTRETCH
    !define MUI_WELCOMEFINISHPAGE_BITMAP_NOSTRETCH
  !endif
  !ifndef MUI_HEADERIMAGE_BITMAP_NOSTRETCH
    !define MUI_HEADERIMAGE_BITMAP_NOSTRETCH
  !endif
!macroend

!macro customWelcomePage
  !define MUI_WELCOMEPAGE_TITLE "$setupWelcomeTitle"
  !define MUI_WELCOMEPAGE_TITLE_3LINES
  !define MUI_WELCOMEPAGE_TEXT "$setupWelcomeText"
  !insertmacro MUI_PAGE_WELCOME
!macroend

!macro customPageAfterChangeDir
  Function ShowSetupProgress
    ${if} $isExistingInstallation == "1"
      !insertmacro MUI_HEADER_TEXT "업데이트 중…" "hcom_gui를 업데이트하고 있습니다. 잠시만 기다려 주세요."
    ${endIf}
  FunctionEnd
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowSetupProgress
!macroend

!macro customFinishPage
  !define MUI_FINISHPAGE_TITLE "$setupFinishTitle"
  !define MUI_FINISHPAGE_TITLE_3LINES
  !define MUI_FINISHPAGE_TEXT "$setupFinishText"
  !ifndef HIDE_RUN_AFTER_FINISH
    Function StartApp
      ${if} ${isUpdated}
        StrCpy $1 "--updated"
      ${else}
        StrCpy $1 ""
      ${endif}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
    FunctionEnd
    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !endif
  !insertmacro MUI_PAGE_FINISH
!macroend

!macro customInit
  ; 설치가 시작되기 전에는 기존 앱과 세션을 유지한다. 파일 잠금은 설치 단계에서 처리한다.
  StrCpy $isExistingInstallation "0"
  ${if} ${isUpdated}
  ${orIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    StrCpy $isExistingInstallation "1"
    StrCpy $setupWelcomeTitle "hcom_gui 업데이트"
    StrCpy $setupWelcomeText "hcom_gui를 새 버전으로 업데이트합니다.$\r$\n$\r$\n계속하려면 [다음]을 클릭하세요."
    StrCpy $setupFinishTitle "hcom_gui 업데이트가 완료되었습니다"
    StrCpy $setupFinishText "업데이트를 마쳤습니다. 이어서 프로젝트 작업을 시작하세요.$\r$\n$\r$\n프로젝트와 대화 데이터는 유지됩니다."
  ${else}
    StrCpy $setupWelcomeTitle "hcom_gui 설치"
    StrCpy $setupWelcomeText "프로젝트별 AI 작업 공간 hcom_gui를 설치합니다.$\r$\n$\r$\n계속하려면 [다음]을 클릭하세요."
    StrCpy $setupFinishTitle "hcom_gui 설치가 완료되었습니다"
    StrCpy $setupFinishText "hcom_gui가 준비되었습니다. 프로젝트를 등록하고 첫 대화를 시작해 보세요."
  ${endIf}
!macroend
