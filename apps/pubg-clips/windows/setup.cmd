@echo off
cd /d "%~dp0.." || exit /b 1
py -3 -c "import sys; sys.exit(sys.version_info < (3, 11))" || goto failed
py -3 -m venv .venv || goto failed
.venv\Scripts\python.exe -m pip install -r windows\requirements.txt || goto failed
.venv\Scripts\python.exe -E -m clips.capture --setup || goto failed
call windows\startup.cmd || goto failed
pause
exit /b 0
:failed
echo Setup failed. Use Python 3.11 or newer with Tk and pip.
pause
exit /b 1
