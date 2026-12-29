Unicode true
!include "LogicLib.nsh"
!include "WordFunc.nsh"
!include "x64.nsh"
!define APP "Amadeus Collector"
!define EXE "amadeus-collector.exe"
!define RUN "Software\Microsoft\Windows\CurrentVersion\Run"
!define UNINSTALL "Software\Microsoft\Windows\CurrentVersion\Uninstall\AmadeusCollector"

Name "${APP} ${VERSION}"
OutFile "AmadeusCollector.exe"
RequestExecutionLevel user
SetCompressor /SOLID lzma
AutoCloseWindow true
ShowInstDetails nevershow
ShowUninstDetails nevershow
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${APP}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "FileDescription" "${APP} Setup"
VIAddVersionKey "LegalCopyright" "Amadeus"

Page instfiles
UninstPage uninstConfirm
UninstPage instfiles
LoadLanguageFile "${NSISDIR}\Contrib\Language files\SimpChinese.nlf"

!macro Fail message
  MessageBox MB_OK|MB_ICONSTOP "${message}" /SD IDOK
  SetErrorLevel 1
  Quit
!macroend

!macro Initialize
  ${IfNot} ${IsNativeAMD64}
    !insertmacro Fail "采集器需要 x64 版 Windows。"
  ${EndIf}
  SetRegView 64
  SetShellVarContext current
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\AmadeusCollector"
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\AmadeusCollectorSetup") p .r0 ?e'
  Pop $1
  ${If} $0 == 0
  ${OrIf} $1 == 183
    !insertmacro Fail "另一个安装或卸载程序正在运行。"
  ${EndIf}
!macroend

Function .onInit
  !insertmacro Initialize
  ReadRegStr $0 HKCU "${UNINSTALL}" "DisplayVersion"
  ${If} $0 != ""
    ${VersionCompare} "$0" "${VERSION}" $1
    ${If} $1 == 1
      !insertmacro Fail "已安装更高版本 $0，无法降级。"
    ${EndIf}
  ${EndIf}
FunctionEnd

Function un.onInit
  !insertmacro Initialize
FunctionEnd

!macro Stop
  ${If} ${FileExists} "$INSTDIR\${EXE}"
    ClearErrors
    ExecWait '"$INSTDIR\${EXE}" --stop' $0
    ${If} ${Errors}
    ${OrIf} $0 != 0
      !insertmacro Fail "无法结束采集，请关闭采集器管理窗口后重试。"
    ${EndIf}
  ${EndIf}
!macroend

Section
  ${If} ${FileExists} "$INSTDIR.previous\uninstall.exe"
    ${IfNot} ${FileExists} "$INSTDIR\*.*"
      Rename "$INSTDIR.previous" "$INSTDIR"
    ${EndIf}
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\*.*"
  ${AndIfNot} ${FileExists} "$INSTDIR\uninstall.exe"
    !insertmacro Fail "安装目录已被其他文件占用。"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR.next\uninstall.exe"
    RMDir /r "$INSTDIR.next"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR.next\*.*"
    !insertmacro Fail "暂存目录已被占用。"
  ${EndIf}
  ClearErrors
  SetOutPath "$INSTDIR.next"
  WriteUninstaller "$INSTDIR.next\uninstall.exe"
  File /r "payload\*.*"
  SetOutPath "$LOCALAPPDATA"
  ${If} ${Errors}
    !insertmacro Fail "解压失败。请检查磁盘空间后重试。"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\uninstall.exe"
    ${If} ${FileExists} "$INSTDIR.previous\uninstall.exe"
      RMDir /r "$INSTDIR.previous"
    ${EndIf}
    !insertmacro Stop
    ClearErrors
    Rename "$INSTDIR" "$INSTDIR.previous"
    ${If} ${Errors}
      !insertmacro Fail "旧版本仍在使用，请关闭采集器后重试。"
    ${EndIf}
  ${EndIf}
  ClearErrors
  Rename "$INSTDIR.next" "$INSTDIR"
  ${If} ${Errors}
    Rename "$INSTDIR.previous" "$INSTDIR"
    !insertmacro Fail "未能替换程序，设备身份已保留。"
  ${EndIf}
  ClearErrors
  WriteRegStr HKCU "${UNINSTALL}" "DisplayName" "${APP}"
  WriteRegStr HKCU "${UNINSTALL}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL}" "DisplayIcon" "$INSTDIR\${EXE}"
  WriteRegStr HKCU "${UNINSTALL}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTALL}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL}" "NoRepair" 1
  SetOutPath "$INSTDIR"
  CreateShortcut "$SMPROGRAMS\${APP}.lnk" "$INSTDIR\${EXE}" "--manage"
  ${If} ${Errors}
    !insertmacro Fail "无法注册采集器，请重新运行安装程序修复。"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR.previous\uninstall.exe"
    RMDir /r "$INSTDIR.previous"
  ${EndIf}

!ifdef LOCAL_TEST
  StrCpy $0 "preview"
  StrCpy $1 ""
!else
  ReadRegStr $0 HKLM "SYSTEM\CurrentControlSet\Services\AmadeusGameMetrics" "ImagePath"
  ReadRegStr $1 HKCU "${RUN}" "AmadeusGameMetricsDesktop"
!endif
  ${If} $0 != ""
  ${OrIf} $1 != ""
    DeleteRegValue HKCU "${RUN}" "AmadeusCollector"
    CreateShortcut "$SMPROGRAMS\${APP}.lnk" "$INSTDIR\${EXE}" "--preview"
    MessageBox MB_OK "本地检测模式。请从开始菜单打开采集器。不会自动启动或上传数据。" /SD IDOK
  ${Else}
    ClearErrors
    WriteRegStr HKCU "${RUN}" "AmadeusCollector" '"$INSTDIR\${EXE}" --background'
    ${If} ${Errors}
      !insertmacro Fail "无法设置登录启动，请重新运行安装程序修复。"
    ${EndIf}
    ${If} ${Silent}
      Exec '"$INSTDIR\${EXE}" --background'
    ${Else}
      Exec '"$INSTDIR\${EXE}" --installed'
    ${EndIf}
    ${If} ${Errors}
      !insertmacro Fail "安装已完成，请从开始菜单启动采集器。"
    ${EndIf}
  ${EndIf}
SectionEnd

Section "Uninstall"
  !insertmacro Stop
  MessageBox MB_YESNO|MB_DEFBUTTON2|MB_ICONQUESTION "同时解绑这台电脑并清除设备身份？选择“否”可在重装后继续使用原绑定。" /SD IDNO IDNO keep
  ClearErrors
  ExecWait '"$INSTDIR\${EXE}" --reset' $0
  ${If} ${Errors}
  ${OrIf} $0 != 0
    !insertmacro Fail "解绑未完成，已取消卸载。请联网后重试。"
  ${EndIf}
  keep:
  SetOutPath "$LOCALAPPDATA"
  DeleteRegValue HKCU "${RUN}" "AmadeusCollector"
  Delete "$SMPROGRAMS\${APP}.lnk"
  RMDir /r "$INSTDIR"
  ${If} ${FileExists} "$INSTDIR\${EXE}"
    !insertmacro Fail "仍有程序文件在使用中，请关闭采集器后重试。"
  ${EndIf}
  DeleteRegKey HKCU "${UNINSTALL}"
SectionEnd
