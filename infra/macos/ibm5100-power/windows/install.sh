#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
opts=(-o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=5)
test "$(ssh "${opts[@]}" IBM-5100 hostname | tr -d '\r')" = IBM-5100
installer=$(iconv -f utf-8 -t utf-16le <install.ps1 | base64 | tr -d '\n')
test "${#installer}" -lt 8000
ssh "${opts[@]}" IBM-5100 'if not exist "%LOCALAPPDATA%\Amadeus\Games\stage" mkdir "%LOCALAPPDATA%\Amadeus\Games\stage"'
scp "${opts[@]}" games.py booster.py download.ps1 IBM-5100:AppData/Local/Amadeus/Games/stage/
ssh "${opts[@]}" IBM-5100 "powershell.exe -NoProfile -NonInteractive -EncodedCommand $installer"
