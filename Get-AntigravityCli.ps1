[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT' -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64' -or -not $env:LOCALAPPDATA) {
    throw 'Run this helper from the Windows x64 Swarm terminal with a local user profile.'
}

$installDir = Join-Path $env:LOCALAPPDATA 'agy\bin'
$exe = Join-Path $installDir 'agy.exe'
if (Test-Path -LiteralPath $exe -PathType Leaf) {
    Write-Host "Antigravity CLI is already present at $exe"
    return
}

$manifestUri = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json'
$manifest = Invoke-RestMethod -Uri $manifestUri -UseBasicParsing
$download = [Uri]$manifest.url
if ($download.Scheme -ne 'https' -or $download.Host -ne 'storage.googleapis.com' -or
    -not $download.AbsolutePath.StartsWith('/antigravity-public/antigravity-cli/', [StringComparison]::Ordinal) -or
    $manifest.sha512 -notmatch '^[0-9a-f]{128}$') {
    throw 'Unexpected download information in the Google Antigravity manifest. Use Google''s official CLI setup instructions.'
}

New-Item -ItemType Directory -Path $installDir -Force | Out-Null
$pending = Join-Path $installDir ('agy-' + [Guid]::NewGuid().ToString('N') + '.download')
try {
    $ProgressPreference = 'SilentlyContinue'
    Invoke-WebRequest -Uri $download -UseBasicParsing -OutFile $pending
    $actualHash = (Get-FileHash -LiteralPath $pending -Algorithm SHA512).Hash
    if ($actualHash -ne $manifest.sha512) {
        throw 'The Antigravity download failed SHA-512 verification.'
    }
    Unblock-File -LiteralPath $pending
    [IO.File]::Move($pending, $exe)
    Write-Host "Downloaded Antigravity CLI $($manifest.version) to $exe"
} finally {
    if (Test-Path -LiteralPath $pending -PathType Leaf) {
        Remove-Item -LiteralPath $pending
    }
}
