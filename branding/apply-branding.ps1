<#
  Generates LibreChat's logo + favicon set from your source images.

  Usage (from the repo root):
    powershell -ExecutionPolicy Bypass -File branding\apply-branding.ps1

  Inputs (put them in this branding\ folder):
    logo.png  - full logo (wide is fine). Used on the login/register page.
    icon.png  - OPTIONAL square mark (e.g. just the star symbol). Used for
                favicons / PWA icons. Falls back to logo.png if missing.

  Then rebuild the image:  docker compose build api ; docker compose up -d
#>
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$here   = Split-Path -Parent $MyInvocation.MyCommand.Path
$assets = Join-Path (Split-Path -Parent $here) 'client\public\assets'
$logo   = Join-Path $here 'logo.png'
$icon   = Join-Path $here 'icon.png'
if (-not (Test-Path $logo)) { throw "Put your logo at $logo first." }
if (-not (Test-Path $icon)) { $icon = $logo }

function Save-Square([string]$src, [string]$dest, [int]$size, [double]$padding = 0.08, [string]$bg = $null) {
  $img = [System.Drawing.Image]::FromFile($src)
  try {
    $bmp = New-Object System.Drawing.Bitmap $size, $size
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    if ($bg) { $g.Clear([System.Drawing.ColorTranslator]::FromHtml($bg)) } else { $g.Clear([System.Drawing.Color]::Transparent) }
    $inner = $size * (1 - 2 * $padding)
    $scale = [Math]::Min($inner / $img.Width, $inner / $img.Height)
    $w = $img.Width * $scale; $h = $img.Height * $scale
    $g.DrawImage($img, [float](($size - $w) / 2), [float](($size - $h) / 2), [float]$w, [float]$h)
    $g.Dispose()
    $bmp.Save($dest, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
  } finally { $img.Dispose() }
  Write-Host "  wrote $dest"
}

Write-Host 'Generating icons...'
Save-Square $icon (Join-Path $assets 'favicon-16x16.png')          16  0.0
Save-Square $icon (Join-Path $assets 'favicon-32x32.png')          32  0.0
Save-Square $icon (Join-Path $assets 'icon-192x192.png')          192
Save-Square $icon (Join-Path $assets 'apple-touch-icon-180x180.png') 180 0.1 '#FFFFFF'
Save-Square $icon (Join-Path $assets 'maskable-icon.png')         512 0.2 '#FFFFFF'

# The login page loads assets/logo.svg; wrap the PNG in an SVG so no code change is needed.
$b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($logo))
$dim = [System.Drawing.Image]::FromFile($logo); $W = $dim.Width; $H = $dim.Height; $dim.Dispose()
$svg = "<svg xmlns=`"http://www.w3.org/2000/svg`" xmlns:xlink=`"http://www.w3.org/1999/xlink`" viewBox=`"0 0 $W $H`"><image width=`"$W`" height=`"$H`" href=`"data:image/png;base64,$b64`"/></svg>"
Set-Content -Path (Join-Path $assets 'logo.svg') -Value $svg -Encoding ascii -NoNewline
Write-Host "  wrote $(Join-Path $assets 'logo.svg')"
Write-Host 'Done. Rebuild with: docker compose build api ; docker compose up -d'
