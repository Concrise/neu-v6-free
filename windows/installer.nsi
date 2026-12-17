; Windows 安装程序（setup.exe）。由 cli.js --package 用 makensis 编译：
;   makensis -DVERSION=<版本> -DSRC=<安装包目录> -DOUTFILE=<输出> windows/installer.nsi
; 它把安装包目录（本地助手 neu-v6-free.exe、面板、规则集、App、自带的 sing-box）解压到临时目录，
; 运行 neu-v6-free.exe install 完成真正的安装（装到 C:\neu-v6-free、注册 Windows 服务、自检，不通就暂停 sing-box），
; 再在「设置 → 应用」里登记卸载。
Unicode true
!include MUI2.nsh
!include LogicLib.nsh
!include x64.nsh

!define APPNAME "校园网 v6 免流"
!define REGKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\neu-v6-free"
!define TARGET "C:\neu-v6-free"   ; 和生成配置时的 windows_panel_dir / windows_rules_dir 一致
!define UNINSTALLER "uninstall-neu-v6-free.exe"

Name "${APPNAME} ${VERSION}"
OutFile "${OUTFILE}"
RequestExecutionLevel admin
InstallDir "${TARGET}"
ShowInstDetails show
ShowUninstDetails show
BrandingText "neu-v6-free ${VERSION}"

!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "安装 ${APPNAME} ${VERSION}"
!define MUI_WELCOMEPAGE_TEXT "让能走 IPv6 的流量都走 IPv6（校园网不计费），并带一个网页面板：管理订阅和节点、切换线路、按网站改规则。$\r$\n$\r$\n\
请留出本地助手端口 9091。遇到代理冲突时，可先导入订阅，再退出其他代理并点「重新检测」。$\r$\n$\r$\n\
• 装到 C:\neu-v6-free，后台助手随系统启动，打开 App 后启用 sing-box。$\r$\n\
• 首次启动会检查网络，不通就暂停，电脑回到普通网络。$\r$\n\
• 装完自动打开「${APPNAME}」：窗口里是面板，右下角托盘有 v6 图标。$\r$\n\
• 以后的新版本在面板「设置」里一键更新。"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "装好了"
!define MUI_FINISHPAGE_TEXT "「${APPNAME}」应该已经打开了（窗口里是面板），右下角托盘里有 v6 图标；以后从开始菜单或桌面打开。$\r$\n$\r$\n\
默认使用 IPv6 优先。订阅在「订阅与节点」导入，自有服务器在「概览」添加。$\r$\n$\r$\n\
万一上不了网：会自动暂停；也可以在托盘图标的菜单里暂停。关闭窗口后继续运行，退出 App 恢复普通网络。卸载：设置 → 应用 →「${APPNAME}」。"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "ProductName" "${APPNAME}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "FileDescription" "${APPNAME} 安装程序"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "LegalCopyright" "MIT（自带的 sing-box 为 GPLv3）"

Function .onInit
  ${If} ${RunningX64}
    SetRegView 64
  ${EndIf}
FunctionEnd

Function un.onInit
  ${If} ${RunningX64}
    SetRegView 64
  ${EndIf}
FunctionEnd

Section "Install"
  InitPluginsDir
  SetOutPath "$PLUGINSDIR\pkg"
  File /r "${SRC}/*"
  DetailPrint "正在安装并自检能不能上网（最多一两分钟）……"
  nsExec::ExecToLog '"$PLUGINSDIR\pkg\neu-v6-free.exe" install --from "$PLUGINSDIR\pkg" --no-pause'
  Pop $0
  SetOutPath "$TEMP"  ; 离开解压目录，安装程序退出时才能删掉它
  ; 1：没装上；2：装好了但自检没通过，sing-box 暂停着（照样登记卸载，App 里能看原因、重新启用）
  ${If} $0 == 2
    MessageBox MB_ICONEXCLAMATION|MB_OK "装好了，但自检没通过：已暂停 sing-box，网络恢复原样。$\r$\n$\r$\n原因见安装窗口里的详细信息（常见：不在校园网、别的代理软件还开着 TUN）。处理后在 App 的「概览」点「重新启用」，或者重新运行安装程序。" /SD IDOK
  ${ElseIf} $0 != 0
    MessageBox MB_ICONSTOP|MB_OK "安装没有完成，网络已经恢复原样。$\r$\n$\r$\n原因见安装窗口里的详细信息（常见：别的代理软件还开着、端口被占用）。处理后重新运行安装程序即可。" /SD IDOK
    Abort "安装没有完成"
  ${EndIf}
  ; 卸载信息：设置 → 应用、控制面板「程序和功能」里都能看到
  WriteUninstaller "${TARGET}\${UNINSTALLER}"
  WriteRegStr HKLM "${REGKEY}" "DisplayName" "${APPNAME}"
  WriteRegStr HKLM "${REGKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "${REGKEY}" "Publisher" "Concrise"
  WriteRegStr HKLM "${REGKEY}" "URLInfoAbout" "https://github.com/Concrise/neu-v6-free"
  WriteRegStr HKLM "${REGKEY}" "InstallLocation" "${TARGET}"
  WriteRegStr HKLM "${REGKEY}" "UninstallString" '"${TARGET}\${UNINSTALLER}"'
  WriteRegStr HKLM "${REGKEY}" "DisplayIcon" "${TARGET}\app\neu-v6-free.exe"
  WriteRegDWORD HKLM "${REGKEY}" "NoModify" 1
  WriteRegDWORD HKLM "${REGKEY}" "NoRepair" 1
  ; 开始菜单、桌面的入口由 neu-v6-free.exe install 建（指向 C:\neu-v6-free\app\neu-v6-free.exe），zip 手动安装时也有
SectionEnd

Section "Uninstall"
  MessageBox MB_YESNO|MB_ICONQUESTION "同时删除订阅、设置、「我的规则」和流量统计吗？$\r$\n$\r$\n选「否」会保留它们，重新安装后接着用。" /SD IDNO IDYES purge
  nsExec::ExecToLog '"${TARGET}\neu-v6-free.exe" uninstall --no-pause'
  Goto done
  purge:
  nsExec::ExecToLog '"${TARGET}\neu-v6-free.exe" uninstall --no-pause --purge'
  done:
  Pop $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP|MB_OK "卸载失败，请重试。" /SD IDOK
    Abort "卸载失败"
  ${EndIf}
  DeleteRegKey HKLM "${REGKEY}"
  SetShellVarContext all
  Delete "$SMPROGRAMS\${APPNAME}.url"  ; 1.1.0 及以前的开始菜单入口；新的 .lnk 由 neu-v6-free.exe uninstall 删
  Delete "${TARGET}\${UNINSTALLER}"
  RMDir "${TARGET}"  ; 空了才删（保留了订阅和规则时目录还在）
SectionEnd
