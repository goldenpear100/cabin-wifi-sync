# 停止占用 8123 端口的服务进程（用 netstat 解析，不依赖 Get-NetTCPConnection 权限）
Write-Host "正在查找占用 8123 端口的进程..." -ForegroundColor Cyan

$lines = netstat -ano | Select-String ":8123" | Select-String "LISTENING"
$pids = $lines | ForEach-Object { ($_.Line -split '\s+')[-1] } | Where-Object { $_ -match '^\d+$' } | Sort-Object -Unique

if (-not $pids) {
    Write-Host "  没有进程占用 8123，服务已经是停止状态。"
} else {
    foreach ($procId in $pids) {
        try {
            $p = Get-Process -Id ([int]$procId) -ErrorAction Stop
            Stop-Process -Id ([int]$procId) -Force -ErrorAction Stop
            Write-Host ("  已停止进程 PID " + $procId + "（" + $p.ProcessName + "）") -ForegroundColor Green
        } catch {
            Write-Host ("  停止失败 PID " + $procId + "：" + $_.Exception.Message) -ForegroundColor Red
        }
    }
}

Start-Sleep -Milliseconds 600
try {
    Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 http://127.0.0.1:8123/api/health | Out-Null
    Write-Host "  [提示] 8123 仍在响应，请手动关闭那个黑色服务窗口。" -ForegroundColor Yellow
} catch {
    Write-Host "  [完成] 8123 已关闭，服务已停止。" -ForegroundColor Green
}
