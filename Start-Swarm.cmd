@echo off
setlocal
pushd "%~dp0" || exit /b 1
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NoExit -ExecutionPolicy Bypass -File "%~dp0Enter-Swarm.ps1"
set "SWARM_EXIT=%ERRORLEVEL%"
popd
exit /b %SWARM_EXIT%
