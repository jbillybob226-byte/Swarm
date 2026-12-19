$ErrorActionPreference = 'Stop'
$node = Get-Command node.exe -ErrorAction Stop
$entry = Join-Path $PSScriptRoot 'scripts\swarm.mjs'
if ($args[0] -eq 'keys' -and $args[1] -eq 'add' -and $args -notcontains '--stdin' -and $args -contains '--no-overage') {
    $secret = Read-Host 'API key (hidden)' -AsSecureString
    try {
        ConvertFrom-SecureString $secret | & $node.Source $entry @args
    } finally { $secret.Dispose() }
} elseif ($args[0] -eq 'keys' -and $args[1] -eq 'add' -and $args -contains '--stdin' -and $MyInvocation.ExpectingInput) {
    $input | & $node.Source $entry @args
} else {
    & $node.Source $entry @args
}
if ($LASTEXITCODE -ne 0) { throw "Swarm exited with status $LASTEXITCODE." }
