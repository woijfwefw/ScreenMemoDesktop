; ScreenMemo 安装器的自定义宏（electron-builder.json 的 nsis.include）。
;
; 这里写死的名字要和 TS 侧保持一致，scripts/installer.contract.test.ts 会逐项核对：
;   - 登录项的值名 ScreenMemoDesktop：app.setLoginItemSettings 按 name 写进 Run / StartupApproved\Run（约定 C4）
;   - 数据目录 %APPDATA%\ScreenMemoDesktop：同 desktop/shared/paths.ts。用了自定义 SCREENMEMO_DATA_DIR 的，
;     安装器无从得知，只按默认位置找；找不到就交给默认流程
;   - 停止协议：engine.pid 里是引擎的 pid；把这个 pid 写进 engine.stop（先写临时文件再整体改名，
;     同 engine-control.ts 的 writeStopFile），引擎看到写着自己 pid 的停止请求就自己收尾退出，
;     退出时删掉 engine.pid（engine/instance.ts）

!include LogicLib.nsh

; 定义了 customCheckAppRunning 之后，allowOnlyOneInstallerInstance.nsh 就不再引入 getProcessInfo.nsh、
; 也不再声明 $pid，而下面照常调用的默认流程 _CHECK_APP_RUNNING 要用到它们，所以在这里补上（写法同模板）
!include "getProcessInfo.nsh"
Var pid

; 先让采集引擎自己正常停下（写完数据库、收掉 OCR 线程和原生助手），最多等 8 s。
; 只管装在 $INSTDIR 下的引擎，也就是默认流程本来就要结束的那批进程；进程已经不在、打不开、
; 认不出来或者等超时的，都交给后面的默认流程处理（找出 $INSTDIR 下的进程直接结束）。
!macro screenMemoStopEngine
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5

  ; 数据目录：和 paths.ts 一样先看 APPDATA 环境变量，没有再用用户目录下的 AppData\Roaming
  ExpandEnvStrings $R0 "%APPDATA%"
  ${if} $R0 == "%APPDATA%"
  ${orIf} $R0 == ""
    StrCpy $R0 "$PROFILE\AppData\Roaming"
  ${endIf}
  StrCpy $R0 "$R0\ScreenMemoDesktop"

  ; engine.pid 只有一个十进制数；没有文件、读不出数字都得 0
  StrCpy $R2 0
  ClearErrors
  FileOpen $R1 "$R0\engine.pid" r
  ${ifNot} ${Errors}
    FileRead $R1 $R2
    FileClose $R1
  ${endIf}
  IntOp $R2 $R2 + 0

  ${if} $R2 > 0
    ; SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION：既能读映像路径，也能等它退出；拿着句柄期间 pid 不会被复用。
    ; 崩溃留下的 engine.pid 指向的进程要么已经不在（打不开），要么路径不在 $INSTDIR 下（不等）
    System::Call 'kernel32::OpenProcess(i 0x00101000, i 0, i R2) p .R3'
    ${if} $R3 != 0
      StrCpy $R5 ${NSIS_MAX_STRLEN}
      System::Call 'kernel32::QueryFullProcessImageNameW(p R3, i 0, w .R4, *i R5) i .R1'
      StrCpy $R5 ""
      ${if} $R1 != 0
        StrLen $R5 "$INSTDIR\"
        StrCpy $R5 $R4 $R5
      ${endIf}
      ; NSIS 的字符串比较不分大小写，和默认流程里 StartsWith('$INSTDIR', 'CurrentCultureIgnoreCase') 一致
      ${if} $R5 == "$INSTDIR\"
        DetailPrint "$(appClosing)"
        System::Call 'kernel32::GetCurrentProcessId() i .R1'
        StrCpy $R4 "$R0\engine.stop.$R1.tmp"
        StrCpy $R5 "$R0\engine.stop"
        ClearErrors
        FileOpen $R1 $R4 w
        ${ifNot} ${Errors}
          FileWrite $R1 $R2
          FileClose $R1
          ; MOVEFILE_REPLACE_EXISTING：和 renameSync 一样整体替换，引擎不会读到写了一半的停止请求
          System::Call 'kernel32::MoveFileExW(w R4, w R5, i 1) i .R1'
          ${if} $R1 != 0
            System::Call 'kernel32::WaitForSingleObject(p R3, i 8000) i .R1'
          ${else}
            Delete $R4
          ${endIf}
        ${endIf}
      ${endIf}
      System::Call 'kernel32::CloseHandle(p R3)'
    ${endIf}
  ${endIf}

  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

; 安装（含更新）和卸载前都会走到这里（installSection.nsh、uninstaller.nsh 的 CHECK_APP_RUNNING）
!macro customCheckAppRunning
  !insertmacro screenMemoStopEngine
  ; 之后和没覆盖这个宏时完全一样：查有没有 $INSTDIR 下的进程，有就提示并结束
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
!macroend

!macro customUnInstall
  ; 更新时 electron-builder 会带 --updated 静默跑一遍旧版的卸载程序；这时删了，每次更新都会把登录时启动关掉
  ${ifNot} ${isUpdated}
    ; Run 值是登录项本身；StartupApproved\Run 是任务管理器「启动应用」里的开关状态
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ScreenMemoDesktop"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "ScreenMemoDesktop"
  ${endIf}
!macroend
