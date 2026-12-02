@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
title Scrcpy Deck - Starting

powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\launch-console.ps1"
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
  echo.
  echo Scrcpy Deck failed to start. Exit code: %EXIT_CODE%
  echo Check the messages above, then press any key to close.
  pause >nul
)

endlocal
exit /b %EXIT_CODE%
