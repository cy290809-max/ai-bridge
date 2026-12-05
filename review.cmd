@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo   分工协作：Claude 写，ChatGPT 审
echo ============================================
echo.
set /p T=请输入任务（回车用默认任务）: 
if "%T%"=="" set T=写一份 Windows 上迁移 Node 项目的检查清单（Markdown，10 条以内）
echo.
node src\cli.mjs review --task "%T%" --writer claude --reviewer codex --workdir "%~dp0artifacts"
echo.
pause
