[CmdletBinding()]
param([switch]$ReplaceCredentials)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT' -or -not $env:LOCALAPPDATA) {
    throw 'Run this test in PowerShell on Windows with a local user profile.'
}

if ($env:OPENCODE_EXE) {
    $openCode = $env:OPENCODE_EXE
    if (-not (Test-Path -LiteralPath $openCode -PathType Leaf)) {
        throw 'OPENCODE_EXE must point to an installed OpenCode CLI executable.'
    }
    $openCode = (Get-Item -LiteralPath $openCode).FullName
} else {
    $openCode = Join-Path $env:LOCALAPPDATA 'Programs\ai.opencode.desktop\resources\opencode-cli.exe'
    if (-not (Test-Path -LiteralPath $openCode -PathType Leaf)) {
        $openCode = Get-Command -Name opencode.exe, opencode.cmd -CommandType Application -ErrorAction SilentlyContinue |
            Select-Object -First 1 -ExpandProperty Source
        if (-not $openCode) {
            throw 'OpenCode CLI was not found. Set OPENCODE_EXE to the full path to opencode-cli.exe and retry.'
        }
    }
}

$testRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('swarm-workers-ai-' + [guid]::NewGuid().ToString('N'))
$project = Join-Path $testRoot 'project'
New-Item -ItemType Directory -Path $project -Force | Out-Null

$config = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'workers-ai-provider.json') | ConvertFrom-Json
$config | Add-Member -NotePropertyName share -NotePropertyValue 'disabled'
$config | Add-Member -NotePropertyName permissions -NotePropertyValue @(
    @{ action = '*'; resource = '*'; effect = 'deny' }
    @{ action = 'read'; resource = 'probe.txt'; effect = 'allow' }
    @{ action = 'edit'; resource = 'probe.txt'; effect = 'allow' }
)
$config | Add-Member -NotePropertyName agents -NotePropertyValue @{
    'workers-ai-test' = @{
        mode = 'primary'
        description = 'Checks file read and edit with Workers AI'
        steps = 5
    }
}
$config | ConvertTo-Json -Depth 12 | Set-Content -Encoding Ascii -LiteralPath (Join-Path $project 'opencode.json')

$probe = Join-Path $project 'probe.txt'
$probeValue = [guid]::NewGuid().ToString('N')
Set-Content -Encoding Ascii -LiteralPath $probe -Value "PENDING $probeValue"

$credentialDirectory = Join-Path $env:LOCALAPPDATA 'HackathonSwarm'
$credentialPath = Join-Path $credentialDirectory 'workers-ai.credential.xml'
$testEnvironment = @{
    XDG_CONFIG_HOME = Join-Path $testRoot 'config'
    XDG_DATA_HOME = Join-Path $testRoot 'data'
    XDG_CACHE_HOME = Join-Path $testRoot 'cache'
    XDG_STATE_HOME = Join-Path $testRoot 'state'
    SWARM_WORKERS_AI_ACCOUNT_ID = $null
    SWARM_WORKERS_AI_TOKEN = $null
}
$previousEnvironment = @{}
$token = $null
try {
    if (-not $ReplaceCredentials -and (Test-Path -LiteralPath $credentialPath)) {
        try {
            $credential = Import-Clixml -LiteralPath $credentialPath
            if ($credential -isnot [pscredential]) {
                throw 'Invalid credential file.'
            }
            $token = $credential.Password
            if ($credential.UserName -notmatch '^[a-fA-F0-9]{32}$' -or $token.Length -eq 0) {
                throw 'Incomplete credential file.'
            }
        } catch {
            throw 'The saved Workers AI credentials could not be loaded. Run again with -ReplaceCredentials to enter them again.'
        }
    } else {
        $accountId = ([string](Read-Host 'Cloudflare Account ID')).Trim()
        if ($accountId -notmatch '^[a-fA-F0-9]{32}$') {
            throw 'Enter the 32-character Account ID from Cloudflare Workers AI.'
        }
        $token = Read-Host 'Workers AI API token' -AsSecureString
        if (-not $token -or $token.Length -eq 0) {
            throw 'Enter a scoped Workers AI API token.'
        }
        $credential = [pscredential]::new($accountId, $token)
        New-Item -ItemType Directory -Path $credentialDirectory -Force | Out-Null
        $pendingCredentialPath = Join-Path $credentialDirectory (([guid]::NewGuid().ToString('N')) + '.tmp')
        try {
            # Export-Clixml uses Windows DPAPI to encrypt the password for this user on this PC.
            $credential | Export-Clixml -LiteralPath $pendingCredentialPath
            if ($ReplaceCredentials -and (Test-Path -LiteralPath $credentialPath -PathType Leaf)) {
                [IO.File]::Replace($pendingCredentialPath, $credentialPath, [NullString]::Value)
            } else {
                [IO.File]::Move($pendingCredentialPath, $credentialPath)
            }
        } finally {
            Remove-Item -LiteralPath $pendingCredentialPath -ErrorAction SilentlyContinue
        }
    }

    $testEnvironment.SWARM_WORKERS_AI_ACCOUNT_ID = $credential.UserName
    $testEnvironment.SWARM_WORKERS_AI_TOKEN = $credential.GetNetworkCredential().Password
    foreach ($name in $testEnvironment.Keys) {
        $previousEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        [Environment]::SetEnvironmentVariable($name, $testEnvironment[$name], 'Process')
    }

    Push-Location -LiteralPath $project
    try {
        & $openCode run --standalone --archived --agent workers-ai-test --model swarm-workers-ai/gpt-oss-20b 'Use the read tool on probe.txt, then use an edit tool to replace PENDING with VERIFIED. Preserve the existing value after that word. Only access probe.txt.'
        $code = $LASTEXITCODE
        if ($code -ne 0) {
            throw "OpenCode exited with status $code. See the provider error above. Test files are in $testRoot"
        }
        if ((Get-Content -Raw -LiteralPath $probe).TrimEnd() -cne "VERIFIED $probeValue") {
            throw "OpenCode did not complete the file edit. Test files are in $testRoot"
        }
        Write-Host 'PASS: Workers AI read and edited probe.txt through OpenCode.'
    } finally {
        Pop-Location
    }
} finally {
    foreach ($name in $previousEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previousEnvironment[$name], 'Process')
    }
    if ($token) { $token.Dispose() }
}
