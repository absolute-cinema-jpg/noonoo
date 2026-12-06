# Builds NooNoo for Windows: build\windows\NooNoo (NooNoo.exe + Python + the engine) and
# build\NooNoo-<version>-Windows.zip. Run on Windows with the .NET SDK (GitHub Actions does this):
#   pwsh windows/build.ps1
$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

# The official "embeddable" Python from python.org: no installer, nothing written outside NooNoo's folder.
# Pinned, with its SHA-256, so every build ships the same Python. To move to a newer one, change both.
$PyVersion = "3.14.10"
$PySha256 = "90905e64a840557d8c1bc4f5b74db3d7ee85e3ffb217611cac1c7813acea4159"
$PyUrl = "https://www.python.org/ftp/python/$PyVersion/python-$PyVersion-embed-amd64.zip"

# The version, from the Mac app's Info.plist, so both builds of a release say the same.
[xml]$plist = (Get-Content -Raw app/Info.plist) -replace '<!DOCTYPE[^>]*>', ''   # no DTD to fetch
$keys = @($plist.plist.dict.ChildNodes)
$Version = ""
for ($i = 0; $i -lt $keys.Count - 1; $i++) {
    if ($keys[$i].Name -eq "key" -and $keys[$i].InnerText -eq "CFBundleShortVersionString") { $Version = $keys[$i + 1].InnerText }
}
if (-not $Version) { throw "No CFBundleShortVersionString in app/Info.plist" }
Write-Host "Building NooNoo $Version for Windows..."

$out = Join-Path $root "build\windows"
$dist = Join-Path $out "NooNoo"
if (Test-Path $dist) { Remove-Item -Recurse -Force $dist }
New-Item -ItemType Directory -Force -Path $dist | Out-Null

# NooNoo.exe and the WebView2 files it needs
dotnet publish windows/NooNoo/NooNoo.csproj -c Release -o $dist "-p:NooNooVersion=$Version" --nologo
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed" }
Get-ChildItem $dist -Filter *.pdb | Remove-Item
Get-ChildItem $dist -Filter *.xml | Remove-Item

# Python, checked against the pinned hash
$pyZip = Join-Path $out "python-$PyVersion-embed-amd64.zip"
if (-not (Test-Path $pyZip)) { Invoke-WebRequest -Uri $PyUrl -OutFile $pyZip -UseBasicParsing }
$hash = (Get-FileHash -Algorithm SHA256 $pyZip).Hash.ToLower()
if ($hash -ne $PySha256) { Remove-Item $pyZip; throw "Python download doesn't match its pinned SHA-256 ($hash)" }
Expand-Archive -Path $pyZip -DestinationPath (Join-Path $dist "python")
# The embedded Python only looks where its ._pth file says: its own files, then NooNoo's engine.
$pth = Get-ChildItem (Join-Path $dist "python") -Filter "python3*._pth" | Select-Object -First 1
$stdlib = $pth.BaseName + ".zip"
Set-Content -Path $pth.FullName -Value "$stdlib`r`n.`r`n..\engine`r`n" -Encoding ascii -NoNewline

# The engine and its page (the same files the Mac app carries), and the version for the update check
$engine = Join-Path $dist "engine"
New-Item -ItemType Directory -Force -Path (Join-Path $engine "app") | Out-Null
Copy-Item -Recurse noonoo (Join-Path $engine "noonoo")
Get-ChildItem (Join-Path $engine "noonoo") -Recurse -Directory -Filter __pycache__ | Remove-Item -Recurse -Force
Copy-Item app/Info.plist (Join-Path $engine "app\Info.plist")
Copy-Item windows/ReadMe.txt (Join-Path $dist "Read me.txt")

$zip = Join-Path $root "build\NooNoo-$Version-Windows.zip"
if (Test-Path $zip) { Remove-Item $zip }
Compress-Archive -Path $dist -DestinationPath $zip
Write-Host "Built $dist"
Write-Host "Zipped $zip"
