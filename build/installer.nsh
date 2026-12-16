; electron-builder includes this from build/ automatically.

; Windows ships x64 and arm64 only; 32-bit Windows is not supported.
; electron-builder's own "64-bit Windows required" check is skipped once arm64
; is in the installer, and on 32-bit Windows it would then extract nothing yet
; still write the uninstaller and shortcuts to a missing Hasht.exe.
!macro customInit
  ${IfNot} ${RunningX64}
  ${AndIfNot} ${IsNativeARM64}
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(x64WinRequired)" /SD IDOK
    Quit
  ${EndIf}
!macroend

; The login item is a per-user Run value named after the AppUserModelID
; (src/main/loginItem.ts). Updates run this uninstaller too, so keep it then.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "net.hasht.app"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "net.hasht.app"
  ${endIf}
!macroend
