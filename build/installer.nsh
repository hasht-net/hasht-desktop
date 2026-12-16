; electron-builder includes this from build/ automatically.

; Windows ships x64 and arm64 only; 32-bit Windows is not supported.
; Each release has a combined installer (APP_64 + APP_ARM64) and one per arch.
; When the installer has no package for the machine it extracts nothing, yet
; still writes the uninstaller and shortcuts to a missing Hasht.exe.
; electron-builder only guards this for an x64-only installer, so refuse here
; before anything is installed.
!macro customInit
  !ifdef APP_ARM64
    !ifdef APP_64
      ; Combined: x64 or ARM64 Windows.
      ${IfNot} ${RunningX64}
      ${AndIfNot} ${IsNativeARM64}
        MessageBox MB_OK|MB_ICONEXCLAMATION "$(x64WinRequired)" /SD IDOK
        Quit
      ${EndIf}
    !else
      ; ARM64-only: x64 Windows can't run it, and 32-bit has no package at all.
      ${IfNot} ${IsNativeARM64}
        MessageBox MB_OK|MB_ICONEXCLAMATION "This installer is for Windows on ARM. Download the x64 installer for this PC instead." /SD IDOK
        Quit
      ${EndIf}
    !endif
  !endif
!macroend

; The login item is a per-user Run value named after the AppUserModelID
; (src/main/loginItem.ts). Updates run this uninstaller too, so keep it then.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "net.hasht.app"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "net.hasht.app"
  ${endIf}
!macroend
