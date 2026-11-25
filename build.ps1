param(
  [switch]$Release
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$cargo = (Get-Command cargo -ErrorAction SilentlyContinue).Source
if (-not $cargo) {
  $cargo = Join-Path $env:USERPROFILE '.cargo\bin\cargo.exe'
}
if (-not (Test-Path $cargo)) {
  throw "cargo not found. Install Rust and the wasm32-unknown-unknown target first."
}

Push-Location $here
try {
  & $cargo build --manifest-path "$here\core\Cargo.toml" --target wasm32-unknown-unknown --release
  if ($LASTEXITCODE -ne 0) { throw "cargo build failed with exit code $LASTEXITCODE" }
  $src = Join-Path $here 'core\target\wasm32-unknown-unknown\release\deck_pie_core.wasm'
  $dst = Join-Path $here 'web\card-pie-core.wasm'
  Copy-Item -LiteralPath $src -Destination $dst -Force
  $size = (Get-Item -LiteralPath $dst).Length
  Write-Host "[build] $dst ($size bytes)"
} finally {
  Pop-Location
}
