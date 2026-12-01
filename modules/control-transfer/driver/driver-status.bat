@echo off
setlocal
title Interception Driver Status
cd /d "%~dp0"

echo ========================================
echo   Interception Driver Status
echo ========================================
echo.

set "FOUND=0"

echo [Service] mouse
sc query mouse >nul 2>&1
if errorlevel 1 (
  echo   NOT FOUND
) else (
  echo   FOUND
  sc query mouse | findstr /i "STATE"
  set "FOUND=1"
)
echo.

echo [Service] keyboard
sc query keyboard >nul 2>&1
if errorlevel 1 (
  echo   NOT FOUND
) else (
  echo   FOUND
  sc query keyboard | findstr /i "STATE"
)
echo.

echo [Files]
if exist "%WINDIR%\System32\drivers\mouse.sys" (
  echo   mouse.sys     PRESENT
) else (
  echo   mouse.sys     absent
)
if exist "%WINDIR%\System32\drivers\keyboard.sys" (
  echo   keyboard.sys  PRESENT
) else (
  echo   keyboard.sys  absent
)
echo.

if "%FOUND%"=="1" (
  echo RESULT: driver IS installed.
  echo         The program can use it. Run uninstall-driver.bat to remove.
) else (
  echo RESULT: driver is NOT installed.
  echo         Run install-driver.bat as administrator, then reboot.
)
echo.
pause