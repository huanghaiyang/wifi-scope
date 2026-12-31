# 生成 assets/icon.ico（多尺寸 PNG 内嵌 ICO）——纯 GDI+ 绘制，不依赖外部素材
Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$outDir = Join-Path $root 'assets'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

function New-IconPng([int]$size) {
  $bmp = New-Object System.Drawing.Bitmap $size, $size, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)
  $s = $size / 256.0

  # 圆角深色底
  $pad = 8 * $s
  $rect = New-Object System.Drawing.RectangleF $pad, $pad, ($size - 2 * $pad), ($size - 2 * $pad)
  $r = 52 * $s
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $path.AddArc($rect.X, $rect.Y, $d, $d, 180, 90)
  $path.AddArc($rect.Right - $d, $rect.Y, $d, $d, 270, 90)
  $path.AddArc($rect.Right - $d, $rect.Bottom - $d, $d, $d, 0, 90)
  $path.AddArc($rect.X, $rect.Bottom - $d, $d, $d, 90, 90)
  $path.CloseFigure()
  $grad = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, ([System.Drawing.Color]::FromArgb(255, 10, 32, 58)), ([System.Drawing.Color]::FromArgb(255, 4, 12, 24)), 60
  $g.FillPath($grad, $path)
  $penBorder = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(170, 56, 189, 248)), (4 * $s)
  $g.DrawPath($penBorder, $path)

  # 三圈 WiFi 弧线（从中心向上张开的扇形）
  $cx = 128 * $s
  $cy = 186 * $s
  $arcPenDefs = @(
    @{ r = 104; w = 17; col = [System.Drawing.Color]::FromArgb(255, 56, 189, 248) },
    @{ r = 68;  w = 17; col = [System.Drawing.Color]::FromArgb(255, 56, 189, 248) },
    @{ r = 32;  w = 17; col = [System.Drawing.Color]::FromArgb(255, 100, 240, 214) }
  )
  foreach ($a in $arcPenDefs) {
    $rr = $a.r * $s
    $pen = New-Object System.Drawing.Pen $a.col, ($a.w * $s)
    $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $g.DrawArc($pen, ($cx - $rr), ($cy - $rr), ($rr * 2), ($rr * 2), 222, 96)
    $pen.Dispose()
  }

  # 信号点
  $dotR = 17 * $s
  $dotBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 100, 240, 214))
  $g.FillEllipse($dotBrush, ($cx - $dotR), ($cy - $dotR), ($dotR * 2), ($dotR * 2))

  # 底部三条“场强”短线
  $barBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(200, 125, 211, 252))
  $bars = @(@{ x = 84; y = 208; w = 20 }, @{ x = 118; y = 202; w = 20 }, @{ x = 152; y = 208; w = 20 })
  foreach ($b in $bars) {
    $rr = New-Object System.Drawing.RectangleF ($b.x * $s), ($b.y * $s), ($b.w * $s), (7 * $s)
    $g.FillRectangle($barBrush, $rr)
  }

  $g.Dispose()
  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  return ,$ms.ToArray()
}

$sizes = @(256, 128, 64, 48, 32, 16)
$images = @()
foreach ($sz in $sizes) { $images += ,(New-IconPng $sz) }

$icoPath = Join-Path $outDir 'icon.ico'
$fs = [System.IO.File]::Create($icoPath)
$bw = New-Object System.IO.BinaryWriter $fs
$bw.Write([UInt16]0)
$bw.Write([UInt16]1)
$bw.Write([UInt16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
  $sz = $sizes[$i]
  $data = $images[$i]
  $dim = [Byte]$(if ($sz -ge 256) { 0 } else { $sz })
  $bw.Write($dim)
  $bw.Write($dim)
  $bw.Write([Byte]0)
  $bw.Write([Byte]0)
  $bw.Write([UInt16]1)
  $bw.Write([UInt16]32)
  $bw.Write([UInt32]$data.Length)
  $bw.Write([UInt32]$offset)
  $offset += $data.Length
}
foreach ($data in $images) { $bw.Write($data) }
$bw.Flush(); $bw.Dispose(); $fs.Dispose()
Write-Output ("icon.ico written: {0} bytes, sizes: {1}" -f (Get-Item $icoPath).Length, ($sizes -join ','))
# 另存 256 预览
[System.IO.File]::WriteAllBytes((Join-Path $outDir 'icon-256.png'), $images[0])
