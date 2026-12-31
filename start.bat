@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows\start.ps1"
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" echo GrokBot failed to start. Check .grokbot\logs.
pause
exit /b %RESULT%
