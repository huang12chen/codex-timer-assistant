@echo off
setlocal
if not exist "%~dp0resources\app.asar" goto missing
for %%F in ("%~dp0Codex*.exe") do (
  if exist "%%~fF" (
    start "" "%%~fF" --disable-gpu
    exit /b 0
  )
)
:missing
echo Extract the entire ZIP file into its own folder first.
exit /b 1
