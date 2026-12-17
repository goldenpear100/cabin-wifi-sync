@echo off
chcp 936 >nul
title 停止本目录的播放服务
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0tools\stop-server.ps1"
if errorlevel 1 (
  echo [未停止] 请检查本目录的服务窗口。
  pause
  exit /b 1
)
echo.
echo 重新启动请双击 启动服务.bat
pause
exit /b 0
