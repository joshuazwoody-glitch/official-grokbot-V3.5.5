@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows\install.ps1"
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" echo GrokBot installation failed. Review the message above.
pause
exit /b %RESULT%
