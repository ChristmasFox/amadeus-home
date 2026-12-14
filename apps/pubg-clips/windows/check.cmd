@echo off
cd /d "%~dp0.." || exit /b 1
if not exist .venv\Scripts\python.exe (
  echo Run windows\setup.cmd first.
  pause
  exit /b 1
)
.venv\Scripts\python.exe -m clips.capture --check
set "result=%errorlevel%"
pause
exit /b %result%
