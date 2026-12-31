# WiFiScope 3D 一键构建与发布打包
# 用法：pwsh -File scripts\build.ps1 [-SkipWeb] [-NoZip]
param(
  [switch]$SkipWeb,
  [switch]$NoZip
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$runtime = Join-Path $root '.runtime'
$tmp = Join-Path $runtime 'tmp'
New-Item -ItemType Directory -Force -Path $tmp, (Join-Path $runtime 'logs'), (Join-Path $runtime 'stage') | Out-Null

# 全部临时文件放项目目录，不写 C 盘
$env:TEMP = $tmp
$env:TMP = $tmp
$env:npm_config_cache = Join-Path $root '.npm-cache'
$env:CARGO_INCREMENTAL = '0'
$env:Path = "C:\Program Files\nodejs;$env:USERPROFILE\.cargo\bin;$env:Path"

function Invoke-Step([string]$name, [scriptblock]$action) {
  Write-Host "==> $name" -ForegroundColor Cyan
  & $action
  if ($LASTEXITCODE -ne 0) { throw "步骤失败：$name (exit $LASTEXITCODE)" }
}

$web = Join-Path $root 'web'
if (-not $SkipWeb) {
  Push-Location $web
  try {
    if (-not (Test-Path (Join-Path $web 'node_modules'))) {
      Invoke-Step 'npm install' { npm install --no-audit --no-fund }
    }
    Invoke-Step 'web typecheck' { npm run typecheck }
    Invoke-Step 'web build (vite)' { npm run build }
  } finally { Pop-Location }
}

Push-Location $root
try {
  Invoke-Step 'cargo test --lib' { cargo test --lib }
  Invoke-Step 'cargo build --release' { cargo build --release }

  $version = '2.5.2'
  $exe = Join-Path $root 'target\release\wifi-scope.exe'
  if (-not (Test-Path $exe)) { throw "未找到发布产物：$exe" }

  $distRoot = Join-Path $root 'dist'
  $pkgDir = Join-Path $distRoot 'WiFiScope'
  if (Test-Path $pkgDir) { Remove-Item -Recurse -Force $pkgDir }
  New-Item -ItemType Directory -Force -Path $pkgDir | Out-Null
  Copy-Item $exe (Join-Path $pkgDir 'wifi-scope.exe')
  Copy-Item (Join-Path $root 'README.md') (Join-Path $pkgDir 'README.md')
  Copy-Item (Join-Path $root 'assets\icon.ico') (Join-Path $pkgDir 'icon.ico')
  New-Item -ItemType Directory -Force -Path (Join-Path $pkgDir 'data') | Out-Null

  $size = [math]::Round((Get-Item (Join-Path $pkgDir 'wifi-scope.exe')).Length / 1MB, 2)
  Write-Host "==> 发布目录：$pkgDir (wifi-scope.exe $size MB)" -ForegroundColor Green

  if (-not $NoZip) {
    $zip = Join-Path $distRoot "WiFiScope-$version-win64.zip"
    if (Test-Path $zip) { Remove-Item -Force $zip }
    Compress-Archive -Path $pkgDir -DestinationPath $zip -CompressionLevel Optimal
    $zsize = [math]::Round((Get-Item $zip).Length / 1MB, 2)
    Write-Host "==> 发布压缩包：$zip ($zsize MB)" -ForegroundColor Green
  }
} finally { Pop-Location }
