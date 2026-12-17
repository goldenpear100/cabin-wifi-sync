@echo off
chcp 936 >nul
title 重启本目录的播放服务
echo [1/2] 停止本目录的服务...
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0tools\stop-server.ps1"
if errorlevel 1 (
  echo [取消重启] 请检查本目录的服务窗口。
  pause
  exit /b 1
)
echo.
echo [2/2] 启动新服务，请查看新窗口中的启动结果。
start "" "%~dp0启动服务.bat"
exit /b %errorlevel%
