@echo off
chcp 936 >nul
title 推送更新到 GitHub
cd /d "%~dp0"

echo ============================================================
echo   推送更新到 GitHub
echo   仓库：https://github.com/goldenpear100/cabin-wifi-sync
echo ============================================================
echo.

echo 当前改动：
git status --short
echo.

set "MSG="
set /p MSG=请输入这次改动的说明（直接回车用默认）: 
if "%MSG%"=="" set "MSG=更新"

echo.
echo [1/3] 收集改动...
git add -A

echo [2/3] 生成快照...
git commit -m "%MSG%" >nul 2>&1
if errorlevel 1 (
  echo   没有新的改动需要提交，直接推送已有内容。
) else (
  echo   已提交：%MSG%
)

echo [3/3] 上传到 GitHub...
git push
set "RC=%errorlevel%"

echo.
if "%RC%"=="0" (
  echo [成功] 已上传：https://github.com/goldenpear100/cabin-wifi-sync
) else (
  echo [失败] 错误码 %RC%，把上面几行报错发给我。
  echo 常见原因：网络拦截证书（试试 git config http.sslBackend schannel）、未登录 GitHub。
)
echo.
pause
