#!/usr/bin/env pwsh
$ErrorActionPreference = "Stop"

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Host "未检测到 Node.js（需要 >= 20.0.0）。" -ForegroundColor Red
  Write-Host "请先运行：winget install OpenJS.NodeJS.LTS" -ForegroundColor Yellow
  Write-Host "或访问 https://nodejs.org/ 安装后重新执行 .\setup.ps1" -ForegroundColor Yellow
  exit 1
}

$verOut = (& node -v).Trim().TrimStart("v")
$major = [int]($verOut.Split(".")[0])
if ($major -lt 20) {
  Write-Host "当前 Node.js 版本为 v$verOut，需要 >= 20.0.0，请升级后重试。" -ForegroundColor Red
  exit 1
}

$setupScript = Join-Path $PSScriptRoot "scripts\setup.mjs"
& node $setupScript @args
exit $LASTEXITCODE
