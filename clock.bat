@echo off
rem Windows launcher: passes all arguments through to clock.py
python "%~dp0clock.py" %*
if errorlevel 1 pause
