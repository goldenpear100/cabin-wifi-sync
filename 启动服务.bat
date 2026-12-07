@echo off
chcp 936 >nul
title 客舱无线音视频同步播放原型
cd /d "%~dp0"

echo ============================================================
echo   客舱无线音视频同步播放原型
echo   关闭本窗口即停止服务
echo ============================================================
echo.

where node >nul 2>nul
if not errorlevel 1 goto havepath

set "NODE=C:\Program Files\nodejs\node.exe"
if exist "%NODE%" goto run
set "NODE=E:\nodejs\node.exe"
if exist "%NODE%" goto run
set "NODE=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
if exist "%NODE%" goto run

echo [错误] 没有找到 Node.js。
echo 请先安装 Node.js（https://nodejs.org，选 LTS 版本），再双击本文件。
echo.
pause
exit /b 1

:havepath
set "NODE=node"

:run
echo 正在启动，请稍候...
echo.
"%NODE%" server.js
echo.
echo 服务已停止，按任意键关闭窗口。
pause >nul
