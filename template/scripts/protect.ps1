param([ValidateSet('seal','open')][string]$Operation)
$ErrorActionPreference = 'Stop'
# Windows PowerShell uses the current user's DPAPI key. Never pass key material on argv.
$value = [Console]::In.ReadToEnd().TrimEnd([char[]](13,10))
if ($Operation -eq 'seal') {
    $secret = ConvertTo-SecureString -String $value -AsPlainText -Force
    try { [Console]::Out.Write((ConvertFrom-SecureString $secret)) }
    finally { $secret.Dispose() }
} else {
    $secret = ConvertTo-SecureString -String $value
    try { [Console]::Out.Write([Net.NetworkCredential]::new('', $secret).Password) }
    finally { $secret.Dispose() }
}
