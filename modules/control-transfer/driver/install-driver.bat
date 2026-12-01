@echo off
setlocal
title Install Interception Driver
cd /d "%~dp0"

echo ========================================
echo   Install Interception Mouse Driver
echo ========================================
echo.
echo This will:
echo   1. Install the interception driver (mouse.sys / keyboard.sys)
echo   2. Require a reboot before it can be used
echo.
echo You can remove it anytime with uninstall-driver.bat
echo.
echo Press Ctrl+C to cancel, or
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

echo.
echo [1/2] Installing driver ...
install-interception.exe /install
if errorlevel 1 (
  echo.
  echo [ERROR] Install failed. Check the messages above.
  pause
  exit /b 1
)

echo.
echo [2/2] Driver installed.
echo.
echo A REBOOT is required before the driver works.
echo.
set /p REBOOT="Reboot now? (y/n): "
if /i "%REBOOT%"=="y" (
  shutdown /r /t 10 /c "Rebooting to finish Interception driver installation"
  echo Rebooting in 10 seconds. Run "shutdown /a" to cancel.
) else (
  echo Reboot skipped. Remember to reboot before using the program.
)
pause