# Packages the website, uploads it to the VM named in deploy.env and installs it there.
$ErrorActionPreference = 'Stop'

$envFile = Join-Path $PSScriptRoot 'deploy.env'
$cfg = @{}
foreach ($line in Get-Content $envFile) {
    if ($line -match '^\s*([A-Z_]+)\s*=\s*(.*?)\s*$') { $cfg[$Matches[1]] = $Matches[2].Trim('"') }
}
foreach ($key in 'VM_IP', 'VM_USER', 'SSH_KEY', 'DOMAIN') {
    if (-not $cfg[$key]) { throw "$key is empty in $envFile" }
}
if (-not (Test-Path -LiteralPath $cfg.SSH_KEY)) { throw "SSH_KEY file not found: $($cfg.SSH_KEY)" }
if ($cfg.DOMAIN -notmatch '^[A-Za-z0-9.-]+$') { throw 'DOMAIN may contain only letters, digits, dots and hyphens' }

$root = Split-Path (Split-Path $PSScriptRoot)
$package = Join-Path $PSScriptRoot 'sahayogi-server.tgz'
$setup = Join-Path $PSScriptRoot 'setup.sh'

# server/data (local attendance data and passwords) is never uploaded
& "$env:SystemRoot\System32\tar.exe" -czf $package -C $root --exclude=server/data server web package.json
if ($LASTEXITCODE) { throw 'packaging failed' }

$target = "$($cfg.VM_USER)@$($cfg.VM_IP)"
& scp -i $cfg.SSH_KEY $package $setup "${target}:"
if ($LASTEXITCODE) { throw 'upload failed' }

& ssh -t -i $cfg.SSH_KEY $target "DOMAIN=$($cfg.DOMAIN) bash setup.sh"
if ($LASTEXITCODE) { throw 'installation on the VM failed' }
