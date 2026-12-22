# Adds, updates or removes a user who can sign in to the MTAT UI when MTAT_AUTH=1 (#58).
# Only a salted PBKDF2-SHA256 hash is stored. The password is never accepted as an argument
# (it would show up in the process list and shell history): it is asked for, or read from stdin.
#   docker compose exec mtat pwsh -NoProfile -File /opt/mtat/new-ui-user.ps1 -User daniele
#   printf '%s\n' "$PW" | docker compose exec -T mtat pwsh -NoProfile -File /opt/mtat/new-ui-user.ps1 -User ci -PasswordFromStdin
#   docker compose exec mtat pwsh -NoProfile -File /opt/mtat/new-ui-user.ps1 -User daniele -Remove
# The engine re-reads the file when it changes: a removed user is signed out at the next request.
param(
    [Parameter(Mandatory = $true)][string]$User,
    [switch]$PasswordFromStdin,
    [switch]$Remove,
    [string]$UsersFile = $(if ($env:MTAT_AUTH_USERS_FILE) { $env:MTAT_AUTH_USERS_FILE }
                          elseif ($env:MTAT_DATA_DIR) { Join-Path $env:MTAT_DATA_DIR "ui-users.txt" }
                          else { Join-Path ([System.IO.Path]::GetTempPath()) "ui-users.txt" })
)
$ErrorActionPreference = 'Stop'
if ($User -notmatch '^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$') {
    throw "User name must be 1-64 letters, digits, '.', '_', '@' or '-', starting with a letter or digit."
}
$existing = @()
if (Test-Path -LiteralPath $UsersFile) {
    $existing = @(Get-Content -LiteralPath $UsersFile | Where-Object { ("$_".Trim() -split '\s+')[0] -ne $User })
}
if ($Remove) {
    Set-Content -LiteralPath $UsersFile -Value $existing -Encoding UTF8
    Write-Output "User '$User' removed from $UsersFile."
    return
}
if ($PasswordFromStdin) {
    $password = [Console]::In.ReadLine()
} else {
    $first = Read-Host -AsSecureString "Password for '$User'"
    $second = Read-Host -AsSecureString "Repeat the password"
    $toPlain = { param($s) [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)) }
    $password = & $toPlain $first
    if ($password -ne (& $toPlain $second)) { throw "The two passwords differ." }
}
if ([string]::IsNullOrEmpty($password) -or $password.Length -lt 12) { throw "The password must be at least 12 characters long." }
$salt = New-Object byte[] 16
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
try { $rng.GetBytes($salt) } finally { $rng.Dispose() }
$iterations = 210000
$kdf = New-Object System.Security.Cryptography.Rfc2898DeriveBytes(([System.Text.Encoding]::UTF8.GetBytes($password)), $salt, $iterations, [System.Security.Cryptography.HashAlgorithmName]::SHA256)
try { $hash = $kdf.GetBytes(32) } finally { $kdf.Dispose() }
$line = "$User pbkdf2-sha256`$$iterations`$$([Convert]::ToBase64String($salt))`$$([Convert]::ToBase64String($hash))"
$dir = Split-Path -Parent $UsersFile
if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
Set-Content -LiteralPath $UsersFile -Value (@($existing) + $line) -Encoding UTF8
Write-Output "User '$User' saved in $UsersFile."
