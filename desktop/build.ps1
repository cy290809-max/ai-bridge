<#
  Build the desktop shell: ai-bridge.exe
  ------------------------------------------------------------
  做的事：
    1. 从 NuGet 取 Microsoft.Web.WebView2（不需要装 SDK，也不需要联网装运行时；
       WebView2 Runtime 由系统自带的 Edge 提供）
    2. 用系统自带的 csc.exe 编译 desktop\App.cs
    3. 把运行时要用的 DLL 放到 exe 旁边
  用法（在仓库根目录）：
    powershell -ExecutionPolicy Bypass -File desktop\build.ps1
#>
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$desktop = $PSScriptRoot
$lib = Join-Path $desktop 'lib'
$work = Join-Path $desktop '.nupkg'
$version = '1.0.4370.26'
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'

if (-not (Test-Path $csc)) { throw "找不到 csc.exe：$csc（需要 .NET Framework 4.x）" }

# 1. WebView2 DLL
$need = @(
  (Join-Path $lib 'Microsoft.Web.WebView2.Core.dll'),
  (Join-Path $lib 'Microsoft.Web.WebView2.WinForms.dll'),
  (Join-Path $lib 'WebView2Loader.dll')
)
if (($need | Where-Object { -not (Test-Path $_) }).Count -gt 0) {
  New-Item -ItemType Directory -Force -Path $lib, $work | Out-Null
  $nupkg = Join-Path $work "microsoft.web.webview2.$version.nupkg"
  if (-not (Test-Path $nupkg)) {
    $url = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$version/microsoft.web.webview2.$version.nupkg"
    Write-Host "下载 WebView2 $version …"
    Invoke-WebRequest -Uri $url -OutFile $nupkg -UseBasicParsing
  }
  $zip = Join-Path $work "pkg.zip"
  Copy-Item $nupkg $zip -Force
  $out = Join-Path $work 'pkg'
  if (Test-Path $out) { Remove-Item $out -Recurse -Force }
  Expand-Archive -Path $zip -DestinationPath $out -Force
  Copy-Item (Join-Path $out 'lib\net462\Microsoft.Web.WebView2.Core.dll') $lib -Force
  Copy-Item (Join-Path $out 'lib\net462\Microsoft.Web.WebView2.WinForms.dll') $lib -Force
  Copy-Item (Join-Path $out 'build\native\x64\WebView2Loader.dll') $lib -Force
}

# 2. 图标（没有就现生成）
$ico = Join-Path $desktop 'ai-bridge.ico'
if (-not (Test-Path $ico)) {
  Write-Host "生成图标 …"
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $desktop 'make-icon.ps1')
}

# 3. 编译
$fw = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319'
$exe = Join-Path $root 'ai-bridge.exe'
Write-Host "编译 …"
& $csc /nologo /target:winexe /platform:x64 /optimize+ `
  "/win32icon:$ico" `
  "/r:$(Join-Path $lib 'Microsoft.Web.WebView2.Core.dll')" `
  "/r:$(Join-Path $lib 'Microsoft.Web.WebView2.WinForms.dll')" `
  "/r:$fw\System.Windows.Forms.dll" "/r:$fw\System.Drawing.dll" `
  "/out:$exe" "$desktop\App.cs"
if ($LASTEXITCODE -ne 0) { throw "编译失败（csc 退出码 $LASTEXITCODE）" }

# 4. 运行时 DLL 要跟 exe 同目录
Copy-Item (Join-Path $lib '*.dll') $root -Force
Write-Host ""
Write-Host "完成：$exe"
Write-Host "双击即可运行（首次会探测端口、拉起 node 服务、用 WebView2 显示面板）"
