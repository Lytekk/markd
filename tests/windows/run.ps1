# Build the production frontend first. From a Windows Rust developer shell:
#   powershell -NoProfile -File tests/windows/run.ps1
# Optional -BuildCache must point to a dedicated test-only Cargo target directory.
# The existing Cargo dependency cache must be populated. No installer, dev server,
# real picker, single-instance plugin or user app profile is used.
param([string] $BuildCache, [string] $WslTempDirectory)
$ErrorActionPreference = 'Stop'
$project = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$native = Join-Path $project 'src-tauri'
if (!(Test-Path -LiteralPath (Join-Path $project 'dist\index.html'))) { throw 'Build dist first.' }
$root = Join-Path ([IO.Path]::GetTempPath()) ("markd-integrity-" + [Guid]::NewGuid().ToString('N'))
if (!$BuildCache) { $BuildCache = Join-Path $root 'target' }
$utf8 = [Text.UTF8Encoding]::new($false)
$environment = @{}
foreach ($name in 'APPDATA','LOCALAPPDATA','TEMP','TMP','WEBVIEW2_USER_DATA_FOLDER','WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS') {
    $environment[$name] = [Environment]::GetEnvironmentVariable($name)
}
New-Item -ItemType Directory -Path $root | Out-Null
$cleanup = @($root)
Push-Location -LiteralPath $root
try {
    $fileRoot = $root
    if ($WslTempDirectory) {
        $parent = Get-Item -LiteralPath $WslTempDirectory
        if (!$parent.PSIsContainer -or $parent.FullName -notmatch '^\\\\wsl(\.localhost|\$)\\') {
            throw 'WslTempDirectory must be an existing temporary directory on a WSL share.'
        }
        $fileRoot = Join-Path $parent.FullName ("markd-files-" + [Guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $fileRoot | Out-Null
        $cleanup += $fileRoot
    }
    Copy-Item -LiteralPath (Join-Path $project 'dist') -Destination . -Recurse
    Copy-Item -LiteralPath (Join-Path $native 'src') -Destination native -Recurse
    foreach ($file in 'icons','Cargo.lock','build.rs') {
        Copy-Item -LiteralPath (Join-Path $native $file) -Destination . -Recurse
    }
    foreach ($file in 'host.rs','integrity.js') {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination .
    }
    $manifest = [IO.File]::ReadAllText((Join-Path $native 'Cargo.toml'))
    $bin = "[[bin]]`nname = `"markd-integrity-host`"`npath = `"host.rs`"`n"
    $manifest = $manifest -replace '(?ms)^\[lib\].*?(?=^\[build-dependencies\])', $bin
    [IO.File]::WriteAllText((Join-Path $root 'Cargo.toml'), $manifest, $utf8)
    $config = @{
        productName = 'Markd integrity test'
        identifier = 'local.markd.integrity-test'
        version = '0.0.1'
        build = @{ frontendDist = './dist' }
        app = @{ windows = @(); security = @{ assetProtocol = @{ enable = $true; scope = @() } } }
        bundle = @{ active = $false; icon = @('icons/icon.ico') }
    }
    [IO.File]::WriteAllText((Join-Path $root 'tauri.conf.json'), ($config | ConvertTo-Json -Depth 8), $utf8)
    New-Item -ItemType Directory -Path 'capabilities' | Out-Null
    $acl = @{ identifier = 'test'; windows = @('main'); permissions = @(
        'core:default','core:event:default','core:window:allow-set-min-size',
        'core:window:allow-set-size','dialog:allow-save'
    ) }
    [IO.File]::WriteAllText((Join-Path $root 'capabilities\test.json'), ($acl | ConvertTo-Json), $utf8)
    & cargo.exe build --frozen --target-dir $BuildCache --bin markd-integrity-host -j 2
    if ($LASTEXITCODE) { throw "Test host build failed ($LASTEXITCODE)" }

    $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $root 'profile'
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--disable-background-networking --disable-sync --no-first-run'
    $env:APPDATA = Join-Path $root 'roaming'
    $env:LOCALAPPDATA = Join-Path $root 'local'
    $env:TEMP = $root
    $env:TMP = $root
    $output = & (Join-Path $BuildCache 'debug\markd-integrity-host.exe') (Join-Path $fileRoot 'fixtures\case0.md')
    $exitCode = $LASTEXITCODE
    $output | Write-Output
    if ($exitCode -ne 0 -or !($output -match '^MARKD PASS ')) { throw "Windows integration failed ($exitCode)" }
} finally {
    Pop-Location
    foreach ($name in $environment.Keys) { [Environment]::SetEnvironmentVariable($name, $environment[$name]) }
    # WebView2 can hold a profile lock briefly after its parent returns.
    foreach ($dir in $cleanup) {
        for ($i = 0; $i -lt 10; $i++) {
            try { Remove-Item -LiteralPath $dir -Force -Recurse; break }
            catch { if ($i -eq 9) { Write-Warning "Temporary test files remain in $dir" } else { Start-Sleep -Milliseconds 400 } }
        }
    }
}
