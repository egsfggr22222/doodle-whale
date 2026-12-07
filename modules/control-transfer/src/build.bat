@echo off
setlocal
title Build AI Control
cd /d "%~dp0"

rem ============================================================
rem  Compiles the sources into AIControl.exe
rem  Only needs the .NET Framework 4.x compiler that ships with Windows.
rem  No Visual Studio, no SDK, no extra installs.
rem ============================================================

set "CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%CSC%" set "CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe"
if not exist "%CSC%" (
  echo [ERROR] csc.exe not found. .NET Framework 4.x is required.
  pause
  exit /b 1
)

echo Compiling...
"%CSC%" /nologo /target:winexe /optimize+ /win32manifest:"app.manifest" /out:"AIControl.exe" /r:System.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll Program.cs InterceptionDriver.cs PinyinDictionary.cs VirtualIme.cs TextLayout.cs ClipboardStore.cs TextSelection.cs PinyinSegmentation.cs AgentBridge.cs HistoryPanel.cs QuestionPanel.cs PointerWindow.cs MarkdownRenderer.cs

if errorlevel 1 (
  echo.
  echo [ERROR] Compile failed. See messages above.
  pause
  exit /b 1
)

echo.
echo Build OK: AIControl.exe
exit /b 0