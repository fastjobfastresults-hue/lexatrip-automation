@echo off
title Install Lexa Trip Auto-Start on Windows Boot
set STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup
set TARGET_DIR=%~dp0..
echo Creating Windows Startup launcher in "%STARTUP_DIR%\LexaTripAutomation.bat"...
(
  echo @echo off
  echo cd /d "%TARGET_DIR%"
  echo start "LexaTripServer" /min cmd /c "node server.js"
) > "%STARTUP_DIR%\LexaTripAutomation.bat"
echo Done! Lexa Trip Automation will auto-start at http://localhost:3800 whenever Windows boots.
pause
