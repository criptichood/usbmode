param(
    [switch]$SkipTauri
)

$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path "$PSScriptRoot\..\..").Path
Set-Location $RepoRoot

New-Item -ItemType Directory -Force -Path "bin", "internal\agentbin\bin" | Out-Null

Write-Host "==> Cross-compiling static Android usbmode-agent (arm64 & armv7)..."
$env:CGO_ENABLED = "0"
$env:GOOS = "linux"
$env:GOARCH = "arm64"
go build -trimpath -ldflags="-s -w" -o "internal\agentbin\bin\usbmode-agent-arm64" .\cmd\usbmode-agent

$env:GOARCH = "arm"
$env:GOARM = "7"
go build -trimpath -ldflags="-s -w" -o "internal\agentbin\bin\usbmode-agent-armv7" .\cmd\usbmode-agent

Write-Host "==> Building Windows usbmode.exe & usbmode-daemon.exe..."
Remove-Item Env:GOARM -ErrorAction SilentlyContinue
$env:GOOS = "windows"
$env:GOARCH = "amd64"
go build -trimpath -o "bin\usbmode.exe" .\cmd\usbmode-cli
go build -trimpath -o "bin\usbmode-daemon.exe" .\cmd\usbmode-daemon
go build -trimpath -o "bin\usbmode-mirror-helper.exe" .\cmd\usbmode-mirror-helper
go build -trimpath -o "bin\usbmode-tun-helper.exe" .\cmd\usbmode-tun-helper

if (-not (Test-Path "bin\wintun.dll")) {
    Write-Host "==> Downloading official signed WireGuard Wintun 0.14.1 DLL..."
    $zipPath = Join-Path $env:TEMP "wintun-0.14.1.zip"
    $extractDir = Join-Path $env:TEMP "wintun-extract"
    Invoke-WebRequest -Uri "https://www.wintun.net/builds/wintun-0.14.1.zip" -OutFile $zipPath
    if (Test-Path $extractDir) { Remove-Item -Recurse -Force $extractDir }
    Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
    $extractedDll = Join-Path $extractDir "wintun\bin\amd64\wintun.dll"
    $sig = Get-AuthenticodeSignature -FilePath $extractedDll
    if ($sig.Status -ne "Valid" -or -not ($sig.SignerCertificate.Subject -like "*WireGuard*")) {
        Remove-Item -Force $zipPath
        Remove-Item -Recurse -Force $extractDir
        throw "Wintun DLL Authenticode verification failed (status=$($sig.Status), signer=$($sig.SignerCertificate.Subject))"
    }
    Copy-Item -Path $extractedDll -Destination "bin\wintun.dll" -Force
    Remove-Item -Force $zipPath
    Remove-Item -Recurse -Force $extractDir
}

Write-Host "==> Prepared Windows binaries:"
Get-ChildItem "bin\usbmode.exe", "bin\usbmode-daemon.exe", "bin\usbmode-mirror-helper.exe", "bin\usbmode-tun-helper.exe", "bin\wintun.dll"

if (-not $SkipTauri) {
    Write-Host "==> Building Windows NSIS (.exe) & MSI (.msi) installers with Tauri v2..."
    Set-Location (Join-Path $RepoRoot "apps\desktop")
    npm ci
    npm run tauri build
}
