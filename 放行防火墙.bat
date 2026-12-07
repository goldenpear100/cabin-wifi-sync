@echo off
chcp 936 >nul
title 放行 8123 端口（仅本网段）
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

echo.
echo 将添加一条入站规则，范围严格限定：
echo   端口：TCP 8123（只有这一个）
echo   来源：仅本地子网（同一个 Wi-Fi / 热点）
echo 不会关闭防火墙，也不会开放其他端口。
echo.

netsh advfirewall firewall delete rule name="客舱同步播放-8123" >nul 2>&1
netsh advfirewall firewall add rule name="客舱同步播放-8123" dir=in action=allow protocol=TCP localport=8123 remoteip=LocalSubnet profile=any

if errorlevel 1 (
  echo.
  echo [失败] 规则未添加，可能是安全软件拦截。
) else (
  echo.
  echo [完成] 已放行 TCP 8123（仅同一网段）。
)
echo.
echo 演示结束后可双击「撤销防火墙放行.bat」收回权限。
echo.
pause
