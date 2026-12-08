@echo off
chcp 65001 >NUL
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\check-env.ps1" %*
echo.
pause
