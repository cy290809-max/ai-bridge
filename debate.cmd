@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo   互相对论：Claude vs ChatGPT，DSH 负责合并
echo ============================================
echo.
set /p Q=请输入要讨论的问题（回车直接用默认问题）: 
if "%Q%"=="" set Q=三个 AI 在同一台电脑上协作，最容易崩的工程点是什么？给出可执行的规避办法。
echo.
node src\cli.mjs debate "%Q%" --a claude --b codex --synth dsh --rounds 3
echo.
pause
