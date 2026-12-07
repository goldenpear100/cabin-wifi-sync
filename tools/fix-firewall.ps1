# 修复 Windows 防火墙：删除 node.exe 的“阻止”规则，改为允许入站
# 用法：由 修复防火墙-允许node.bat 以管理员身份调用

$ErrorActionPreference = "Continue"

Write-Host "=== 1. 当前 node 相关规则 ===" -ForegroundColor Cyan
Get-NetFirewallRule | Where-Object { $_.DisplayName -match 'node' } |
    Select-Object DisplayName, Direction, Action, Enabled, Profile |
    Format-Table -AutoSize | Out-String -Width 200 | Write-Host

Write-Host "=== 2. 删除所有 node 的阻止规则 ===" -ForegroundColor Cyan
$blocked = Get-NetFirewallRule | Where-Object { $_.DisplayName -match 'node' -and $_.Action -eq 'Block' }
if (-not $blocked) {
    Write-Host "  没有发现阻止规则。"
} else {
    foreach ($r in $blocked) {
        try {
            Remove-NetFirewallRule -Name $r.Name -ErrorAction Stop
            Write-Host ("  已删除阻止规则：" + $r.DisplayName + "  (" + $r.Name + ")")
        } catch {
            Write-Host ("  删除失败：" + $r.DisplayName + " -> " + $_.Exception.Message) -ForegroundColor Red
        }
    }
}

Write-Host "=== 3. 为 node.exe 添加入站允许规则 ===" -ForegroundColor Cyan
$paths = @(
    "E:\nodejs\node.exe",
    (Join-Path $env:USERPROFILE ".dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"),
    (Join-Path $env:USERPROFILE ".cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe")
)
foreach ($p in $paths) {
    if (Test-Path $p) {
        $exists = Get-NetFirewallRule -DisplayName "NodeJS 允许访问" -ErrorAction SilentlyContinue |
                  Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue |
                  Where-Object { $_.Program -eq $p }
        if ($exists) {
            Write-Host ("  已存在允许规则：" + $p)
        } else {
            New-NetFirewallRule -DisplayName "NodeJS 允许访问" -Direction Inbound -Program $p `
                -Action Allow -Protocol TCP -Profile Any -Enabled True -ErrorAction SilentlyContinue | Out-Null
            Write-Host ("  已添加允许规则：" + $p)
        }
    }
}

Write-Host ""
Write-Host "=== 4. 结果（应全部为 Allow） ===" -ForegroundColor Cyan
Get-NetFirewallRule | Where-Object { $_.DisplayName -match 'node' } |
    Select-Object DisplayName, Direction, Action, Enabled |
    Format-Table -AutoSize | Out-String -Width 200 | Write-Host

$remainBlock = Get-NetFirewallRule | Where-Object { $_.DisplayName -match 'node' -and $_.Action -eq 'Block' }
if ($remainBlock) {
    Write-Host "仍有阻止规则残留，请手动在“高级安全 Windows Defender 防火墙”里删除。" -ForegroundColor Yellow
} else {
    Write-Host "完成：node.exe 不再被防火墙阻止。" -ForegroundColor Green
}
