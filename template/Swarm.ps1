$ErrorActionPreference = 'Stop'
$node = Get-Command node.exe -ErrorAction Stop
& $node.Source (Join-Path $PSScriptRoot 'scripts\swarm.mjs') @args
if ($LASTEXITCODE -ne 0) { throw "Swarm exited with status $LASTEXITCODE." }
