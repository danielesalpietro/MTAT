# Creates an upload token for one customer of an MTAT server in receiver mode (#61).
# The token is printed ONCE: hand it to the person running the collection client at the customer.
# Only its SHA-256 is written to the tokens file, so the file never holds a usable token.
#   docker compose exec mtat pwsh -NoProfile -File /opt/mtat/new-upload-token.ps1 -Customer customer-01 -Days 30
# Revoke: delete the customer's line from the tokens file (re-read on every upload, no restart).
param(
    [Parameter(Mandatory = $true)][string]$Customer,
    [int]$Days = 0,
    [string]$TokensFile = $(if ($env:MTAT_UPLOAD_TOKENS_FILE) { $env:MTAT_UPLOAD_TOKENS_FILE }
                           elseif ($env:MTAT_DATA_DIR) { Join-Path $env:MTAT_DATA_DIR "upload-tokens.txt" }
                           else { Join-Path ([System.IO.Path]::GetTempPath()) "upload-tokens.txt" }),
    # Print the bare token only (for scripts and CI).
    [switch]$Quiet
)
$ErrorActionPreference = 'Stop'
# Same rule as the engine: the alias becomes an inbox directory name.
if ($Customer -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$') {
    throw "Customer alias must be 1-64 letters, digits, '.', '_' or '-', starting with a letter or digit (use an alias, never the real customer name)."
}
$bytes = New-Object byte[] 32
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
$token = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
$sha = [System.Security.Cryptography.SHA256]::Create()
try { $hash = -join ($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($token)) | ForEach-Object { $_.ToString('x2') }) } finally { $sha.Dispose() }
$line = "$Customer $hash"
$expiry = $null
if ($Days -gt 0) {
    $expiry = (Get-Date).ToUniversalTime().AddDays($Days).ToString('yyyy-MM-dd')
    $line += " $expiry"
}
$dir = Split-Path -Parent $TokensFile
if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
Add-Content -LiteralPath $TokensFile -Value $line -Encoding UTF8
if ($Quiet) { Write-Output $token; return }
Write-Output "Upload token for customer '$Customer'$(if ($expiry) { " (valid through $expiry UTC)" }):"
Write-Output ""
Write-Output "    $token"
Write-Output ""
Write-Output "Shown only now: the tokens file ($TokensFile) keeps just its SHA-256."
