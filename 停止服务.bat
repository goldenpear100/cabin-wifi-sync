@echo off
chcp 936 >nul
title 停止服务
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\stop-server.ps1"

echo.
echo 重新启动：双击 启动服务.bat
pause
