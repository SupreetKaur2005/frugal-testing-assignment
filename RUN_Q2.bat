@echo off
cd /d "%~dp0q2-hmac-replay"
call npm run test:q2
pause
