@echo off
chcp 65001 >nul 2>&1
title ai-bridge 中转站
cd /d "%~dp0"
if not exist ".scratch" mkdir ".scratch"
set "LOG=%~dp0.scratch\ui-run.log"
echo [%DATE% %TIME%] 启动中转站 >> "%LOG%"
echo 正在启动中转站，浏览器会自动打开…
echo 端口被占时会自动往后挪一个，地址以窗口里显示的为准。
echo.
node src\cli.mjs ui >> "%LOG%" 2>&1
echo.
echo 服务已停止（日志：.scratch\ui-run.log）。
pause
