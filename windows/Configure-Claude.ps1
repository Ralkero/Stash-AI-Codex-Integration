param([switch]$Remove, [switch]$Status, [switch]$FromStandardInput, [string]$StateRoot)
# Stores, replaces or removes the Anthropic API key used by the Claude provider.
# The key is read without echo, protected with Windows DPAPI for the current
# user, and written only to the companion's restricted state directory. It is
# never printed, logged, placed on a command line or sent to the browser.
$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 started from a PowerShell 7 session inherits a module
# path that prevents its own modules from loading. Restore its defaults.
if ($PSVersionTable.PSVersion.Major -le 5) { $env:PSModulePath = (Join-Path $PSHOME 'Modules') + ';' + [Environment]::GetEnvironmentVariable('PSModulePath', 'Machine') }
# -StateRoot selects another companion state folder (used by automated tests).
# -FromStandardInput reads the key as one line from standard input instead of
# the hidden prompt, for non-interactive use. Neither puts the key on a command
# line, and both use the same DPAPI protection as the prompt.
$stateRoot = if ($StateRoot) { $StateRoot } else { Join-Path $env:LOCALAPPDATA 'StashAICommandCenter' }
$target = Join-Path $stateRoot 'anthropic-credential.json'
if ($Status) {
  if (Test-Path -LiteralPath $target) { Write-Output 'A Claude API key is stored. Use Refresh models in Stash AI (Advanced View) to verify it.' }
  else { Write-Output 'No Claude API key is stored.' }
  exit 0
}
if ($Remove) {
  if (Test-Path -LiteralPath $target) {
    Remove-Item -LiteralPath $target
    Write-Output 'Removed the stored Claude API key. Existing Claude conversations are kept but cannot continue until a key is configured.'
  } else { Write-Output 'No Claude API key was stored.' }
  exit 0
}
if (-not (Test-Path -LiteralPath $stateRoot)) { throw 'The companion state folder does not exist yet. Run Install.ps1 or Start.ps1 first.' }
if ($FromStandardInput) {
  $secure = New-Object Security.SecureString
  # PowerShell may already have collected redirected input as pipeline input.
  $line = @($input) | Select-Object -First 1
  if (-not $line) { $line = [Console]::In.ReadLine() }
  if ($line) { foreach ($character in $line.Trim().ToCharArray()) { $secure.AppendChar($character) } }
  $line = $null
} else {
  $secure = Read-Host -AsSecureString 'Paste your Anthropic API key (input is hidden)'
}
if ($secure.Length -lt 20 -or $secure.Length -gt 512) { throw 'That does not look like an API key. Nothing was changed.' }
# DPAPI for the current Windows account, called through .NET so it does not
# depend on a PowerShell module being loadable. The stored value is the
# protected UTF-16 text as hexadecimal.
Add-Type -AssemblyName System.Security
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $bytes = [Text.Encoding]::Unicode.GetBytes([Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer))
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
  $secure.Dispose()
}
try {
  $protected = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
} finally {
  [Array]::Clear($bytes, 0, $bytes.Length)
}
# Hexadecimal only, so the record needs no JSON escaping. protection = 'dpapi'
$value = [BitConverter]::ToString($protected).Replace('-', '').ToLowerInvariant()
$temporary = $target + '.' + [guid]::NewGuid().ToString() + '.tmp'
try {
  # UTF-8 without a byte-order mark; other configuration files are untouched.
  [IO.File]::WriteAllText($temporary, ('{"schema":1,"protection":"dpapi","value":"' + $value + '"}'), (New-Object Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $temporary -Destination $target -Force
} finally {
  if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
}
Write-Output 'Stored the Claude API key (encrypted for this Windows account).'
Write-Output 'Open Stash AI, switch to Advanced View and choose Refresh models to verify the connection.'
