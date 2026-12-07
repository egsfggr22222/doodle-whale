@echo off
setlocal
title Uninstall Interception Driver
cd /d "%~dp0"

echo ========================================
echo   Uninstall Interception Mouse Driver
echo ========================================
echo.
echo This removes mouse.sys / keyboard.sys and their services.
echo Do NOT delete the .sys files by hand - it can corrupt the state.
echo.
pause

net session >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Administrator rights required.
  echo Right-click this file and choose "Run as administrator".
  pause
  exit /b 1
)

if not exist "install-interception.exe" (
  echo [ERROR] install-interception.exe not found in this folder.
  pause
  exit /b 1
)

echo [1/2] Uninstalling driver ...
install-interception.exe /uninstall

echo.
echo [2/2] Done. A reboot is required to fully remove it.
echo.
set /p REBOOT="Reboot now? (y/n): "
if /i "%REBOOT%"=="y" (
  shutdown /r /t 10 /c "Rebooting to finish Interception driver removal"
  echo Rebooting in 10 seconds. Run "shutdown /a" to cancel.
) else (
  echo Reboot skipped. Reboot later to finish the removal.
)
echo.
echo Verification (after reboot) - these should print nothing:
echo   sc query mouse
echo   sc query keyboard
pause