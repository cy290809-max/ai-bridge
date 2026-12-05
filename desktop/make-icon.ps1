# 生成 AI 中转站 的图标（.ico，含 16/32/48/64/128/256 多尺寸 PNG 帧）
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$outDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$icoPath = Join-Path $outDir 'ai-bridge.ico'

function New-Frame([int]$size) {
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)

  $s = $size / 256.0
  # 圆角底板
  $pad = [Math]::Round(8 * $s)
  $rect = New-Object System.Drawing.RectangleF($pad, $pad, ($size - 2 * $pad), ($size - 2 * $pad))
  $radius = [Math]::Round(56 * $s)
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $radius * 2
  $path.AddArc($rect.X, $rect.Y, $d, $d, 180, 90)
  $path.AddArc($rect.Right - $d, $rect.Y, $d, $d, 270, 90)
  $path.AddArc($rect.Right - $d, $rect.Bottom - $d, $d, $d, 0, 90)
  $path.AddArc($rect.X, $rect.Bottom - $d, $d, $d, 90, 90)
  $path.CloseFigure()
  $bg = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    $rect,
    [System.Drawing.Color]::FromArgb(255, 17, 24, 39),
    [System.Drawing.Color]::FromArgb(255, 30, 41, 59),
    [System.Drawing.Drawing2D.LinearGradientMode]::ForwardDiagonal)
  $g.FillPath($bg, $path)

  # 三个节点 + 连线（表示三方互通）
  $cx = $size / 2.0
  $cy = $size / 2.0
  $r = 66 * $s           # 节点分布半径
  $dot = 30 * $s         # 节点大小
  $colors = @(
    [System.Drawing.Color]::FromArgb(255, 217, 119, 87),   # 暖橙（Claude 调）
    [System.Drawing.Color]::FromArgb(255, 16, 185, 129),   # 绿（ChatGPT 调）
    [System.Drawing.Color]::FromArgb(255, 96, 165, 250)    # 蓝（DSH 调）
  )
  $angles = @(-90, 30, 150)
  $pts = @()
  for ($i = 0; $i -lt 3; $i++) {
    $a = $angles[$i] * [Math]::PI / 180
    $pts += , @(($cx + $r * [Math]::Cos($a)), ($cy + $r * [Math]::Sin($a)))
  }

  $linePen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(150, 148, 163, 184), (9 * $s))
  $linePen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $linePen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  for ($i = 0; $i -lt 3; $i++) {
    $j = ($i + 1) % 3
    $g.DrawLine($linePen, [single]$pts[$i][0], [single]$pts[$i][1], [single]$pts[$j][0], [single]$pts[$j][1])
  }

  for ($i = 0; $i -lt 3; $i++) {
    $x = $pts[$i][0] - $dot / 2
    $y = $pts[$i][1] - $dot / 2
    $b = New-Object System.Drawing.SolidBrush($colors[$i])
    $g.FillEllipse($b, [single]$x, [single]$y, [single]$dot, [single]$dot)
    $b.Dispose()
  }

  # 中心小圆点（中转站本体）
  $cd = 26 * $s
  $cb = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 241, 245, 249))
  $g.FillEllipse($cb, [single]($cx - $cd / 2), [single]($cy - $cd / 2), [single]$cd, [single]$cd)
  $cb.Dispose()

  $linePen.Dispose(); $bg.Dispose(); $path.Dispose(); $g.Dispose()
  return $bmp
}

$sizes = @(256, 128, 64, 48, 32, 16)
$pngs = @()
foreach ($sz in $sizes) {
  $bmp = New-Frame $sz
  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $pngs += , @($sz, $ms.ToArray())
  $bmp.Dispose(); $ms.Dispose()
}

# 拼 ICONDIR + ICONDIRENTRY + PNG 数据
$fs = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($fs)
$bw.Write([UInt16]0)              # reserved
$bw.Write([UInt16]1)              # type = icon
$bw.Write([UInt16]$pngs.Count)    # count

$offset = 6 + 16 * $pngs.Count
foreach ($p in $pngs) {
  $sz = $p[0]; $data = $p[1]
  $b = if ($sz -ge 256) { 0 } else { $sz }
  $bw.Write([byte]$b)   # width
  $bw.Write([byte]$b)   # height
  $bw.Write([byte]0)    # palette
  $bw.Write([byte]0)    # reserved
  $bw.Write([UInt16]1)  # planes
  $bw.Write([UInt16]32) # bpp
  $bw.Write([UInt32]$data.Length)
  $bw.Write([UInt32]$offset)
  $offset += $data.Length
}
foreach ($p in $pngs) { $bw.Write([byte[]]$p[1]) }
$bw.Flush()
[IO.File]::WriteAllBytes($icoPath, $fs.ToArray())
$bw.Dispose(); $fs.Dispose()

# 顺手给页面存一张 256 的 png 当 favicon
$bmp256 = New-Frame 256
$bmp256.Save((Join-Path $outDir 'ai-bridge.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$bmp256.Dispose()

Write-Output ("图标已生成：" + $icoPath + "  " + (Get-Item $icoPath).Length + "B")
