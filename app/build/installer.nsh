; ScreenMemo 安装器的自定义宏（electron-builder.json 的 nsis.include）。
;
; 这里写死的名字要和 TS 侧保持一致，scripts/installer.contract.test.ts 会逐项核对：
;   - 登录项的值名 ScreenMemoDesktop：app.setLoginItemSettings 按 name 写进 Run / StartupApproved\Run（约定 C4）
;   - 数据目录 %APPDATA%\ScreenMemoDesktop：同 desktop/shared/paths.ts。用了自定义 SCREENMEMO_DATA_DIR 的，
;     安装器无从得知，只按默认位置找；找不到就交给默认流程
;   - 停止协议：engine.pid 里是引擎的 pid；把这个 pid 写进 engine.stop（先写临时文件再整体改名，
;     同 engine-control.ts 的 writeStopFile），引擎看到写着自己 pid 的停止请求就自己收尾退出，
;     退出时删掉 engine.pid（engine/instance.ts）
;
; 「装在 $INSTDIR 下」一律按 "$INSTDIR\" 比前缀：按用户 oneClick 安装时 $INSTDIR 是 %LOCALAPPDATA%\Programs\app
; （目录名取自 package.json 的 name），不带分隔符的话 Programs\appium-inspector 之类别的应用也会被当成 ScreenMemo。

!include LogicLib.nsh

; 定义了 customCheckAppRunning 之后，allowOnlyOneInstallerInstance.nsh 就不再引入 getProcessInfo.nsh、
; 也不再声明 $pid，而下面的 screenMemoCheckAppRunning（默认流程的复制件）要用到它们，所以在这里补上（写法同模板）
!include "getProcessInfo.nsh"
Var pid

; 找出装在 $INSTDIR 下、还在运行的采集引擎，不靠 PowerShell 和 WMI：
; engine.pid → OpenProcess → 映像路径以 "$INSTDIR\" 开头 → 还没退出。
; 只给下面几个已经 Push 过 $R0–$R5 的宏用。结果：
;   $R0 = 数据目录；$R2 = engine.pid 里的数（没有文件、读不出数字都是 0）；
;   $R3 = 引擎进程的句柄（SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION，用完要 CloseHandle），不是引擎就是 0。
; $R1、$R4、$R5 当临时值用。拿着句柄期间 pid 不会被复用，所以后面按 $R2 做的事针对的一定是同一个进程。
!macro screenMemoOpenEngine
  ; 数据目录：和 paths.ts 一样先看 APPDATA 环境变量，没有再用用户目录下的 AppData\Roaming
  ExpandEnvStrings $R0 "%APPDATA%"
  ${if} $R0 == "%APPDATA%"
  ${orIf} $R0 == ""
    StrCpy $R0 "$PROFILE\AppData\Roaming"
  ${endIf}
  StrCpy $R0 "$R0\ScreenMemoDesktop"

  ; engine.pid 只有一个十进制数
  StrCpy $R2 0
  ClearErrors
  FileOpen $R1 "$R0\engine.pid" r
  ${ifNot} ${Errors}
    FileRead $R1 $R2
    FileClose $R1
  ${endIf}
  IntOp $R2 $R2 + 0

  StrCpy $R3 0
  ${if} $R2 > 0
    ; 崩溃留下的 engine.pid 指向的进程要么已经不在（打不开），要么路径不在 $INSTDIR 下
    System::Call 'kernel32::OpenProcess(i 0x00101000, i 0, i R2) p .R3'
    ${if} $R3 != 0
      StrCpy $R5 ${NSIS_MAX_STRLEN}
      System::Call 'kernel32::QueryFullProcessImageNameW(p R3, i 0, w .R4, *i R5) i .R1'
      StrCpy $R5 ""
      ${if} $R1 != 0
        StrLen $R5 "$INSTDIR\"
        StrCpy $R5 $R4 $R5
      ${endIf}
      ; 别的进程还开着句柄时，已经退出的进程也打得开：WAIT_TIMEOUT（258）才是还在运行
      System::Call 'kernel32::WaitForSingleObject(p R3, i 0) i .R1'
      ; NSIS 的字符串比较不分大小写，和默认流程的 StartsWith(…, 'CurrentCultureIgnoreCase') 一样
      ${if} $R5 != "$INSTDIR\"
      ${orIf} $R1 != 258
        System::Call 'kernel32::CloseHandle(p R3)'
        StrCpy $R3 0
      ${endIf}
    ${endIf}
  ${endIf}
!macroend

; 装在 $INSTDIR 下、还在运行的引擎的 pid，没有就是 0。只改 _RESULT，其他寄存器原样保留。
!macro screenMemoEnginePid _RESULT
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5

  !insertmacro screenMemoOpenEngine
  ${if} $R3 != 0
    System::Call 'kernel32::CloseHandle(p R3)'
  ${else}
    StrCpy $R2 0
  ${endIf}

  ; 先把 $R0–$R5 恢复原样，再把结果交给 _RESULT（_RESULT 也可以是其中之一）
  Push $R2
  Exch
  Pop $R5
  Exch
  Pop $R4
  Exch
  Pop $R3
  Exch
  Pop $R2
  Exch
  Pop $R1
  Exch
  Pop $R0
  Pop ${_RESULT}
!macroend

; 让采集引擎自己正常停下（写完数据库、收掉 OCR 子进程和原生助手），最多等 8 s。
; 只在默认流程已经决定要结束进程时调用（用户在「正在运行」提示里点了确定，或者静默安装 / 更新），
; 所以用户取消安装时录制不受影响。
; 只管装在 $INSTDIR 下的引擎，也就是默认流程本来就要结束的那批进程；进程已经不在、打不开、
; 认不出来或者等超时的，都交给接下来的 screenMemoKillProcess 处理。
!macro screenMemoStopEngine
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5

  !insertmacro screenMemoOpenEngine
  ${if} $R3 != 0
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
    System::Call 'kernel32::CloseHandle(p R3)'
  ${endIf}

  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

; 直接结束装在 $INSTDIR 下、还在运行的引擎（TerminateProcess，同 Stop-Process / taskkill /F）。
; 拿着 screenMemoOpenEngine 的句柄期间 pid 不会被复用，按 pid 再开的 PROCESS_TERMINATE 句柄指向的就是同一个进程。
; 引擎死后 OCR 子进程（IPC 断开）和原生助手（stdin 关闭）会自己退出。
!macro screenMemoTerminateEngine
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5

  !insertmacro screenMemoOpenEngine
  ${if} $R3 != 0
    System::Call 'kernel32::OpenProcess(i 0x0001, i 0, i R2) p .R4'
    ${if} $R4 != 0
      System::Call 'kernel32::TerminateProcess(p R4, i 1) i .R1'
      System::Call 'kernel32::CloseHandle(p R4)'
    ${endIf}
    System::Call 'kernel32::CloseHandle(p R3)'
  ${endIf}

  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

; 模板 FIND_PROCESS 的复制件，改了三处：
;   1. PowerShell 那条的前缀带上分隔符 "$INSTDIR\"（见文件开头）
;   2. PowerShell 那条先用 @() 收成数组再数：Windows PowerShell 5.1 里单个 CimInstance 的 .Count 是 $null，
;      模板在恰好只有一个进程匹配时会当成没找到
;   3. 两条都没找到时，再按 engine.pid 找一次引擎。登录启动之后常驻的只有引擎（node.exe）和原生助手，
;      没有 PowerShell 时退回的 tasklist 只按映像名 ${APP_EXECUTABLE_FILENAME} 找，看不见它们；
;      PowerShell 在但 WMI 坏了时 Get-CimInstance 也什么都查不到
!macro screenMemoFindProcess _FILE _RETURN
  ${if} $IsPowerShellAvailable == 0
    nsExec::Exec `"$PowerShellPath" -C "if (@(Get-CimInstance -ClassName Win32_Process | ? {$$_.Path -and $$_.Path.StartsWith('$INSTDIR\', 'CurrentCultureIgnoreCase')}).Count -gt 0) { exit 0 } else { exit 1 }"`
    Pop ${_RETURN}
  ${else}
    !ifdef INSTALL_MODE_PER_ALL_USERS
      # exact match via findstr anchored to the start of each CSV line
      nsExec::Exec `"$CmdPath" /C tasklist /FI "IMAGENAME eq ${_FILE}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${_FILE}\""`
      Pop ${_RETURN}
    !else
      # find process owned by current user — anchored exact match
      nsExec::Exec `"$CmdPath" /C tasklist /FI "USERNAME eq %USERNAME%" /FI "IMAGENAME eq ${_FILE}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${_FILE}\""`
      Pop ${_RETURN}
    !endif
  ${endIf}

  ; ScreenMemo：没找到（不是 0）时再看引擎
  ${if} ${_RETURN} != 0
    !insertmacro screenMemoEnginePid ${_RETURN}
    ${if} ${_RETURN} != 0
      StrCpy ${_RETURN} 0
    ${else}
      StrCpy ${_RETURN} 1
    ${endIf}
  ${endIf}
!macroend

; 模板 KILL_PROCESS 的复制件，改了两处：PowerShell 那条的前缀带上分隔符 "$INSTDIR\"；
; 最后再按 engine.pid 结束引擎（理由同 screenMemoFindProcess），不然没有 PowerShell 时它一直关不掉，
; 安装器反复重试后只能让用户手动关闭一个看不见窗口的进程
!macro screenMemoKillProcess _FILE _FORCE
  Push $0
  ${if} ${_FORCE} == 1
    ${if} $IsPowerShellAvailable == 0
      StrCpy $0 "-Force"
    ${else}
      StrCpy $0 "/F"
    ${endIf}
  ${else}
    StrCpy $0 ""
  ${endIf}

  ${if} $IsPowerShellAvailable == 0
    nsExec::Exec `"$PowerShellPath" -C "Get-CimInstance -ClassName Win32_Process | ? {$$_.Path -and $$_.Path.StartsWith('$INSTDIR\', 'CurrentCultureIgnoreCase')} | % { Stop-Process -Id $$_.ProcessId $0 }"`
  ${else}
    !ifdef INSTALL_MODE_PER_ALL_USERS
      nsExec::Exec `taskkill /IM "${_FILE}" /FI "PID ne $pid"`
    !else
      nsExec::Exec `"$CmdPath" /C taskkill $0 /IM "${_FILE}" /FI "PID ne $pid" /FI "USERNAME eq %USERNAME%"`
    !endif
  ${endIf}
  Pop $0

  ; ScreenMemo：引擎已经在 screenMemoStopEngine 里被请求过正常停止，到这里还在就直接结束
  !insertmacro screenMemoTerminateEngine
!macroend

; app-builder-lib 26.15.3 的 templates/nsis/include/allowOnlyOneInstallerInstance.nsh 里 _CHECK_APP_RUNNING 的
; 逐行复制件，和模板只有两处不同：
;   1. 在 doStopProcess: 之后、第一次结束进程之前多插了一行 screenMemoStopEngine：
;      用户点了取消（安装器直接 Quit）就什么都不停，录制照旧；确定要关了才先让引擎体面地停下，再结束剩下的进程
;   2. FIND_PROCESS / KILL_PROCESS 换成上面的 screenMemoFindProcess / screenMemoKillProcess
; 除此之外代码行必须和模板完全一致（注释除外），scripts/installer.contract.test.ts 会逐行比对，
; electron-builder 升级后模板变了，测试就会失败，照新模板重新复制一遍再改回这两处即可。
!macro screenMemoCheckAppRunning
  ${GetProcessInfo} 0 $pid $1 $2 $3 $4
  ${if} $3 != "${APP_EXECUTABLE_FILENAME}"
    ${if} ${isUpdated}
      # allow app to exit without explicit kill
      Sleep 300
    ${endIf}

    !insertmacro screenMemoFindProcess "${APP_EXECUTABLE_FILENAME}" $R0
    ${if} $R0 == 0
      ${if} ${isUpdated}
        # allow app to exit without explicit kill
        Sleep 1000
        Goto doStopProcess
      ${endIf}
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK doStopProcess
      Quit

      doStopProcess:

      DetailPrint "$(appClosing)"

      ; ScreenMemo：和模板相比多出来的一行
      !insertmacro screenMemoStopEngine

      !insertmacro screenMemoKillProcess "${APP_EXECUTABLE_FILENAME}" 0
      # to ensure that files are not "in-use"
      Sleep 300

      # Retry counter
      StrCpy $R1 0

      loop:
        IntOp $R1 $R1 + 1

        !insertmacro screenMemoFindProcess "${APP_EXECUTABLE_FILENAME}" $R0
        ${if} $R0 == 0
          # wait to give a chance to exit gracefully
          Sleep 1000
          !insertmacro screenMemoKillProcess "${APP_EXECUTABLE_FILENAME}" 1 # 1 = force kill
          !insertmacro screenMemoFindProcess "${APP_EXECUTABLE_FILENAME}" $R0
          ${if} $R0 == 0
            DetailPrint `Waiting for "${PRODUCT_NAME}" to close.`
            Sleep 2000
          ${else}
            Goto not_running
          ${endIf}
        ${else}
          Goto not_running
        ${endIf}

        # App likely running with elevated permissions.
        # Ask user to close it manually
        ${if} $R1 > 1
          MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY loop
          Quit
        ${else}
          Goto loop
        ${endIf}
      not_running:
    ${endIf}
  ${endIf}
!macroend

; 安装（含更新）和卸载前都会走到这里（installSection.nsh、uninstaller.nsh 的 CHECK_APP_RUNNING）。
; 和没覆盖这个宏时一样先探测 PowerShell，然后走上面那份默认流程的复制件
!macro customCheckAppRunning
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro screenMemoCheckAppRunning
!macroend

!macro customUnInstall
  ; 更新时 electron-builder 会带 --updated 静默跑一遍旧版的卸载程序；这时删了，每次更新都会把登录时启动关掉
  ${ifNot} ${isUpdated}
    ; Run 值是登录项本身；StartupApproved\Run 是任务管理器「启动应用」里的开关状态
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ScreenMemoDesktop"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "ScreenMemoDesktop"
  ${endIf}
!macroend
