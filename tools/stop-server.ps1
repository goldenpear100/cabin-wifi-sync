# 只允许停止由本目录启动脚本启动的 Node 服务。其它副本可能使用同一个端口。
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$pidFile = Join-Path $root 'logs\server.pid'
$entry = Join-Path $root 'server.js'
$process = $null

try {
    if (-not (Test-Path -LiteralPath $pidFile -PathType Leaf)) {
        Write-Host '未找到本目录的服务记录，未操作任何进程。'
        exit 0
    }
    $record = (Get-Content -LiteralPath $pidFile -Raw -Encoding UTF8)
    if ($record -notmatch '^[1-9][0-9]{0,9}\s*$') { throw '本目录的 PID 记录无效。' }
    $serverId = [int]$record
    $process = Get-Process -Id $serverId -ErrorAction SilentlyContinue
    if (-not $process) {
        Write-Host '服务记录中的进程已退出。'
        exit 0
    }

    # 先持有进程句柄，避免核对与停止之间进程退出、PID 被复用。
    $null = $process.Handle
    $info = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $serverId"
    $expected = '^\s*(?:"[^"]+"|\S+)\s+"' + [regex]::Escape($entry) + '"\s*$'
    if ($process.ProcessName -ne 'node' -or $info.Name -ne 'node.exe' -or
        -not $info.CommandLine -or $info.CommandLine -notmatch $expected) {
        throw "无法确认 PID $serverId 归本目录的启动脚本所有。"
    }
    if (-not $process.HasExited) {
        Stop-Process -InputObject $process -ErrorAction Stop
        if (-not $process.WaitForExit(5000)) { throw "等待 PID $serverId 退出超时。" }
    }
    Write-Host "本目录播放服务已停止，PID $serverId。" -ForegroundColor Green
    exit 0
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Yellow
    exit 1
} finally {
    if ($process) { $process.Dispose() }
}
