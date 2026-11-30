$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$source = Join-Path $root 'extension'
$manifest = Get-Content -Raw -Encoding UTF8 (Join-Path $source 'manifest.json') | ConvertFrom-Json
$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Force -Path $dist | Out-Null
$output = Join-Path $dist "miora-account-companion-$($manifest.version).zip"
Compress-Archive -Path (Join-Path $source '*') -DestinationPath $output -CompressionLevel Optimal -Force
Get-Item -LiteralPath $output | Select-Object FullName, Length
