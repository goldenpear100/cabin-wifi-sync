@echo off
chcp 936 >nul
title 修复防火墙：允许 node.exe 被访问
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

echo 正在检查并修复 node.exe 的防火墙规则...
echo （删除“阻止”规则，添加“允许”，只影响 node.exe，不动其他程序）
echo.

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\fix-firewall.ps1"

echo.
echo 接下来：打开 启动服务.bat，再让手机 / 平板访问。
echo.
pause
