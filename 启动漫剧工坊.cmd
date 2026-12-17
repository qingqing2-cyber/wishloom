@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem ELECTRON_RUN_AS_NODE is set globally on this machine.
rem Clear it or Electron starts as plain Node and no window appears.
set ELECTRON_RUN_AS_NODE=
set ELECTRON_NO_ATTACH_CONSOLE=

rem Use the renamed copy when present. Other sessions on this machine sometimes
rem run "Stop-Process -Name electron", which kills every electron.exe by name.
rem A renamed binary is not matched by that command.
set "MANJU_EXE=node_modules\electron\dist\electron.exe"
if not exist "node_modules\electron\dist\electron-manju.exe" if exist "node_modules\electron\dist\electron.exe" copy /y "node_modules\electron\dist\electron.exe" "node_modules\electron\dist\electron-manju.exe" >nul
if exist "node_modules\electron\dist\electron-manju.exe" set "MANJU_EXE=node_modules\electron\dist\electron-manju.exe"

if not exist "%MANJU_EXE%" (
  echo [ERROR] Electron not found. Run: npm install
  pause
  exit /b 1
)

rem 整库快照不再随启动自动执行；请在「关于」页手动备份。
start "" "%MANJU_EXE%" .
exit /b 0
