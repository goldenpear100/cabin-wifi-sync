@echo off
chcp 936 >nul
title 检查服务状态
cd /d "%~dp0"

echo ============ 平板 / 手机应该访问的地址 ============
where node >nul 2>nul
if errorlevel 1 goto rawip
node tools\lan.js
goto health

:rawip
ipconfig | findstr /C:"IPv4"

:health
echo.
echo ============ 服务是否在运行 ============
powershell -NoProfile -Command "try { (Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 http://127.0.0.1:8123/api/health).Content } catch { '[未运行] 请先双击 启动服务.bat' }"
echo.
echo 说明：
echo   - 地址里是 192.168 或 10. 开头的，才是给平板用的
echo   - 172. 开头的是虚拟网卡，平板连不上
echo   - 127.0.0.1 只能在本机打开
echo.
pause
