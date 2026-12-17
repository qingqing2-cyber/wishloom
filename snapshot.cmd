@echo off
rem Manual full backup only. Uses the backup directory configured in About.
rem Keep this file pure ASCII: cmd.exe reads .cmd as GBK and mangles UTF-8 Chinese.
setlocal
cd /d "%~dp0"
set "EL=%~dp0node_modules\electron\dist\electron.exe"
if not exist "%EL%" (
  echo [snapshot] electron.exe not found, skip
  exit /b 1
)
set "ELECTRON_RUN_AS_NODE=1"
"%EL%" "%~dp0scripts\snapshot.mjs" %*
endlocal