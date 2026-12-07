@echo off
chcp 936 >nul
title 重启服务
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

echo [1/2] 停止正在运行的服务...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\stop-server.ps1"
echo.
echo [2/2] 启动新服务（会另开一个窗口，别关它）...
start "" "%~dp0启动服务.bat"
echo.
echo 完成。新窗口里会打印访问地址。
pause
