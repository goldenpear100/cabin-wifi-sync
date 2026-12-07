@echo off
chcp 936 >nul
title 撤销 8123 端口放行
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

netsh advfirewall firewall delete rule name="客舱同步播放-8123" >nul 2>&1
echo.
echo [完成] 已撤销 8123 端口放行（防火墙本身保持开启）。
echo.
pause
