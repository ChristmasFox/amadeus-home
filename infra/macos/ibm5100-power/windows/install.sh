#!/bin/bash
set -eu
cd "$(dirname "$0")"
test "$(ssh IBM-5100 hostname | tr -d '\r')" = IBM-5100
ssh IBM-5100 'if not exist "%LOCALAPPDATA%\Amadeus\Games" mkdir "%LOCALAPPDATA%\Amadeus\Games"'
scp games.py IBM-5100:AppData/Local/Amadeus/Games/games.py.new
ssh IBM-5100 "powershell.exe -NoProfile -NonInteractive -EncodedCommand $(iconv -f utf-8 -t utf-16le <install.ps1 | base64 | tr -d '\n')"
ssh IBM-5100 'py -3.12 -I "%LOCALAPPDATA%\Amadeus\Games\games.py" probe'
