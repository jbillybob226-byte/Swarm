& {
    param([string]$Root)

    if ($env:OS -ne 'Windows_NT' -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
        throw 'This Swarm bundle requires an x64 Windows PowerShell process.'
    }

    $nodeDir = Join-Path $Root 'runtime\node'
    $gitDir = Join-Path $Root 'runtime\git\cmd'
    $bashDir = Join-Path $Root 'runtime\git\bin'
    $openCodeDir = Join-Path $Root 'runtime\opencode\bin'
    $codexDir = Join-Path $Root 'runtime\codex\vendor\x86_64-pc-windows-msvc\bin'
    $openCode = Join-Path $openCodeDir 'opencode.exe'
    $codex = Join-Path $codexDir 'codex.exe'

    $required = (Join-Path $nodeDir 'node.exe'), (Join-Path $gitDir 'git.exe'),
        (Join-Path $bashDir 'bash.exe'), $openCode
    foreach ($file in $required) {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
            throw "Missing bundled file '$file'. Extract the entire Swarm package and retry."
        }
    }

    $toolDirs = $nodeDir, $gitDir, $bashDir, $openCodeDir
    if (Test-Path -LiteralPath $codex -PathType Leaf) {
        $toolDirs += $codexDir
        if (-not $env:CODEX_EXE) { $env:CODEX_EXE = $codex }
    }
    $otherDirs = $env:Path -split ';' | Where-Object { $_ -and $_ -notin $toolDirs }
    $env:Path = ($toolDirs + @($otherDirs)) -join ';'
    $env:SWARM_DIST_ROOT = $Root
    if (-not $env:OPENCODE_EXE) { $env:OPENCODE_EXE = $openCode }
} $PSScriptRoot
