@echo off
cd /d "%~dp0q1-canvas-websocket"
call npm run test:q1:headed
pause
