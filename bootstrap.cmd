@echo off
setlocal
cd /d "%~dp0"
set "R="
where py >nul 2>nul && set "R=py -3"
where python >nul 2>nul && set "R=python"
where uv >nul 2>nul && set "R=uv run --no-sync python"
if not defined R powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "irm https://astral.sh/uv/install.ps1 | iex"
if not defined R if exist "%USERPROFILE%\.local\bin\uv.exe" set "R=%USERPROFILE%\.local\bin\uv.exe run --no-sync python"
if not defined R (echo Python or uv required.>&2 & exit /b 1)
%R% scripts\launch.py bootstrap %*
