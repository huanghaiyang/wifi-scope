# 开发模式：构建前端后启动调试版（数据目录 .runtime）
# 用法：pwsh -File scripts\dev.ps1 [-Web] [-Port 47821] [-ScanOnce]
param(
  [switch]$Web,
  [switch]$ScanOnce,
  [int]$Port = 47821
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$runtime = Join-Path $root '.runtime'
$tmp = Join-Path $runtime 'tmp'
New-Item -ItemType Directory -Force -Path $tmp, (Join-Path $runtime 'logs'), (Join-Path $runtime 'stage') | Out-Null
$env:TEMP = $tmp
$env:TMP = $tmp
$env:npm_config_cache = Join-Path $root '.npm-cache'
$env:CARGO_INCREMENTAL = '0'
$env:Path = "C:\Program Files\nodejs;$env:USERPROFILE\.cargo\bin;$env:Path"

Push-Location (Join-Path $root 'web')
try {
  npm run typecheck
  if ($LASTEXITCODE -ne 0) { throw 'web typecheck 失败' }
  npm run build
  if ($LASTEXITCODE -ne 0) { throw 'web build 失败' }
} finally { Pop-Location }

Set-Location $root
cargo build
if ($LASTEXITCODE -ne 0) { throw 'cargo build 失败' }
$exe = Join-Path $root 'target\debug\wifi-scope.exe'
if ($ScanOnce) {
  & $exe --scan-once
  exit $LASTEXITCODE
} elseif ($Web) {
  & $exe --web --port $Port
  exit $LASTEXITCODE
} else {
  & $exe --port $Port
  exit $LASTEXITCODE
}
