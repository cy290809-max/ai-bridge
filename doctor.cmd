@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo   AI 桥体检：检查三个通道通不通
echo ============================================
echo.
node src\cli.mjs doctor --probe
echo.
pause
