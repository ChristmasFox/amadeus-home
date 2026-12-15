@echo off
cd /d "%~dp0.." || exit /b 1
if /i "%~1"=="off" (
  .venv\Scripts\python.exe -E -m clips.capture --disable-startup
  exit /b
)
.venv\Scripts\python.exe -E -m clips.capture --enable-startup || goto failed
call windows\start.cmd
exit /b
:failed
echo Check your local installation and settings.
pause
exit /b 1
