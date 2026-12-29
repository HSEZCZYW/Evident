@echo off
setlocal
for %%I in (node.exe) do set "meter_node=%%~$PATH:I"
if not defined meter_node (
  echo Node.js is missing.
  pause
  exit /b 1
)
set "meter_build=%~dp0..\.local\codex-meter-build"
dotnet build "%~dp0tracker\CodexTracker.csproj" -c Release --artifacts-path "%meter_build%" --nologo --verbosity quiet
if errorlevel 1 (
  pause
  exit /b 1
)
dotnet build "%~dp0native\CodexMeter.csproj" -c Release --artifacts-path "%meter_build%" --nologo --verbosity quiet
if errorlevel 1 (
  pause
  exit /b 1
)
set "meter_startup="
if /i "%~1"=="--enable-startup" set "meter_startup=--enable-startup"
start "" "%meter_build%\bin\CodexMeter\release\CodexMeter.exe" --configure "%meter_node%" "%~dp0native-worker.cjs" "%meter_build%\bin\CodexTracker\release\CodexTracker.exe" %meter_startup%
