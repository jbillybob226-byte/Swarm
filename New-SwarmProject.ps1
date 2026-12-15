[CmdletBinding()]
param(
    [Parameter(Mandatory, Position = 0)]
    [string]$Path
)

$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'Enter-Swarm.ps1')
$target = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
$node = Join-Path $PSScriptRoot 'runtime\node\node.exe'
$cli = Join-Path $PSScriptRoot 'template\scripts\swarm.mjs'
& $node $cli init $target
if ($LASTEXITCODE -ne 0) { throw "Swarm initialization exited with status $LASTEXITCODE." }
