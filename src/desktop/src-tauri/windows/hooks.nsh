; NSIS installer and uninstaller hardening hooks for Alook Desktop.
; Included by Tauri before PRODUCTNAME / MAINBINARYNAME / UpdateMode defines,
; so all define and runtime variable references stay strictly inside macro bodies.

!macro NSIS_HOOK_PREINSTALL
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5

  ; Normalize trailing backslashes (including drive roots like C:\).
  StrCpy $0 "$INSTDIR"
  ${Do}
    StrCpy $1 $0 1 -1
    ${If} $1 == "\"
      StrCpy $0 $0 -1
    ${Else}
      ${ExitDo}
    ${EndIf}
  ${Loop}

  ${If} $0 == ""
    Goto _alook_preinstall_reject
  ${EndIf}

  ; Allow reinstalling or upgrading over an existing regular main executable.
  System::Call 'kernel32::GetFileAttributesW(w "$0\${MAINBINARYNAME}.exe") i .r1'
  ${If} $1 != -1
    IntOp $2 $1 & 0x10
    ${If} $2 = 0
      Goto _alook_preinstall_allow
    ${EndIf}
  ${EndIf}

  ; Inspect existing entries in $INSTDIR; always close the search handle.
  StrCpy $3 0
  StrCpy $4 ""
  ClearErrors
  FindFirst $1 $2 "$0\*.*"
  ${IfNot} ${Errors}
    ${DoWhile} $2 != ""
      ${If} $2 != "."
      ${AndIf} $2 != ".."
        IntOp $3 $3 + 1
        ${If} $3 = 1
          StrCpy $4 "$2"
        ${Else}
          ${Break}
        ${EndIf}
      ${EndIf}
      FindNext $1 $2
    ${Loop}
    FindClose $1
  ${EndIf}

  ${If} $3 = 0
    Goto _alook_preinstall_allow
  ${EndIf}

  ; Migration-safe exception: allow default %LOCALAPPDATA%\Alook when its sole
  ; non-dot entry is a non-reparse `runtime` directory (legacy MSI or pre-#945 NSIS).
  ${If} $3 = 1
  ${AndIf} $LOCALAPPDATA != ""
  ${AndIf} $4 == "runtime"
    StrCpy $5 "$LOCALAPPDATA\${PRODUCTNAME}"
    ${Do}
      StrCpy $1 $5 1 -1
      ${If} $1 == "\"
        StrCpy $5 $5 -1
      ${Else}
        ${ExitDo}
      ${EndIf}
    ${Loop}
    ${If} $0 == $5
      System::Call 'kernel32::GetFileAttributesW(w "$0\runtime") i .r1'
      ${If} $1 != -1
        IntOp $2 $1 & 0x10
        IntOp $5 $1 & 0x400
        ${If} $2 <> 0
        ${AndIf} $5 = 0
          Goto _alook_preinstall_allow
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}

_alook_preinstall_reject:
  DetailPrint "Refusing to install into non-empty folder: $INSTDIR"
  ${If} ${Silent}
    StrCpy $0 "Alook cannot install into non-empty folder '$INSTDIR' "
    StrCpy $0 "$0without an existing ${MAINBINARYNAME}.exe.$\r$\n"
    !insertmacro WriteErrorToConsole "$0"
  ${Else}
    StrCpy $0 "Alook cannot install into the selected folder because "
    StrCpy $0 "$0it already contains other files:$\r$\n$\r$\n$INSTDIR"
    StrCpy $0 "$0$\r$\n$\r$\nPlease choose an empty folder or an "
    StrCpy $0 "$0existing Alook installation folder."
    MessageBox MB_OK|MB_ICONSTOP "$0" /SD IDOK
  ${EndIf}
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  SetErrorLevel 2
  Abort

_alook_preinstall_allow:
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    Push $0
    Push $1
    Push $2

    SetShellVarContext current
    ${If} $LOCALAPPDATA != ""
      StrCpy $1 `try { $$l = $$env:LOCALAPPDATA; if ([string]::IsNullOrWhiteSpace($$l)) { exit 0 }; `
      StrCpy $1 `$1$$p = [IO.Path]::GetFullPath((Join-Path $$l 'Alook\runtime')).TrimEnd('\') + '\'; `
      StrCpy $1 `$1$$hits = @(); foreach ($$n in @('node', 'alook')) { `
      StrCpy $1 `$1foreach ($$x in [Diagnostics.Process]::GetProcessesByName($$n)) { try { `
      StrCpy $1 `$1if ($$x.Id -le 1) { continue }; $$e = [IO.Path]::GetFullPath($$x.MainModule.FileName); `
      StrCpy $1 `$1if ($$e.StartsWith($$p, [StringComparison]::OrdinalIgnoreCase)) { `
      StrCpy $1 `$1$$x.Kill(); $$hits += $$x } } catch {} } }; `
      StrCpy $1 `$1foreach ($$h in $$hits) { try { [void]$$h.WaitForExit(5000) } catch {} } `
      StrCpy $1 `$1} catch {} exit 0`

      StrCpy $2 `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile `
      StrCpy $2 `$2-NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command`

      ${If} ${RunningX64}
        ${DisableX64FSRedirection}
      ${EndIf}
      nsExec::ExecToLog /TIMEOUT=10000 `$2 "$1"`
      Pop $0
      ${If} ${RunningX64}
        ${EnableX64FSRedirection}
      ${EndIf}

      System::Call 'kernel32::GetFileAttributesW(w "$LOCALAPPDATA\${PRODUCTNAME}\runtime") i .r0'
      ${If} $0 != -1
        IntOp $1 $0 & 0x10
        IntOp $2 $0 & 0x400
        ${If} $1 <> 0
        ${AndIf} $2 = 0
          RMDir /r "$LOCALAPPDATA\${PRODUCTNAME}\runtime"
        ${EndIf}
      ${EndIf}
    ${EndIf}

    DeleteRegValue HKCU \
      "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" \
      "${PRODUCTNAME}"

    ; Non-recursive RMDir removes $INSTDIR only if empty after runtime cleanup.
    RMDir "$INSTDIR"

    Pop $2
    Pop $1
    Pop $0
  ${EndIf}
!macroend
