@echo off
setlocal
set "meter_electron=%~dp0..\node_modules\electron\dist\electron.exe"
if not exist "%meter_electron%" (
  echo Electron is missing. Run npm ci in the Evident workspace first.
  pause
  exit /b 1
)
start "" "%meter_electron%" "%~dp0main.cjs" %*
