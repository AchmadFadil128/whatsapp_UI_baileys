param(
    [string]$Version = "0.1.1"
)

$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$manifestPath = Join-Path $repoRoot "desktop\Cargo.toml"
$issPath = Join-Path $repoRoot "desktop\installer\whatsapp-hl.iss"

$cargoBin = Join-Path $env:USERPROFILE ".cargo\bin"
if ((Test-Path $cargoBin) -and ($env:PATH -notlike "*$cargoBin*")) {
    $env:PATH = "$cargoBin;$env:PATH"
}

Write-Host "==> Building release binary..." -ForegroundColor Cyan
& cargo build --release --manifest-path $manifestPath
if ($LASTEXITCODE -ne 0) {
    throw "cargo build --release failed with exit code $LASTEXITCODE"
}

$isccCandidates = @(
    (Join-Path $env:LOCALAPPDATA "Programs\Inno Setup 6\ISCC.exe"),
    (Join-Path ${env:ProgramFiles(x86)} "Inno Setup 6\ISCC.exe"),
    (Join-Path ${env:ProgramFiles} "Inno Setup 6\ISCC.exe")
)
$iscc = $isccCandidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $iscc) {
    $cmd = Get-Command ISCC.exe -ErrorAction SilentlyContinue
    if ($cmd) { $iscc = $cmd.Source }
}

if (-not $iscc) {
    throw "Inno Setup 6 (ISCC.exe) not found. Install via: winget install --id JRSoftware.InnoSetup -e --scope user"
}

Write-Host "==> Compiling installer using $iscc (v$Version)..." -ForegroundColor Cyan
& $iscc "/DMyAppVersion=$Version" $issPath
if ($LASTEXITCODE -ne 0) {
    throw "ISCC.exe failed with exit code $LASTEXITCODE"
}

$outExe = Join-Path $repoRoot "desktop\installer\output\WhatsApp-HL-Setup-$Version.exe"
if (-not (Test-Path $outExe)) {
    throw "Expected installer output not found: $outExe"
}

$sizeMb = [math]::Round((Get-Item $outExe).Length / 1MB, 2)
Write-Host "==> Installer ready: $outExe ($sizeMb MB)" -ForegroundColor Green
