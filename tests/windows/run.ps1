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
        'core:window:allow-set-size','dialog:allow-save','dialog:allow-open'
    ) }
    [IO.File]::WriteAllText((Join-Path $root 'capabilities\test.json'), ($acl | ConvertTo-Json), $utf8)
    & cargo.exe build --frozen --target-dir $BuildCache --bin markd-integrity-host -j 2
    if ($LASTEXITCODE) { throw "Test host build failed ($LASTEXITCODE)" }

    # Create and inspect the metadata fixture independently of the app.
    $document = Join-Path $fileRoot 'case40.md'
    [IO.File]::WriteAllText($document, 'baseline', $utf8)
    if ($WslTempDirectory) {
        if ($document -notmatch '^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)\\(.+)$') { throw 'Invalid WSL fixture' }
        $distro = $Matches[1]
        $linuxPath = '/' + $Matches[2].Replace('\','/')
        $wsl = Join-Path ([Environment]::SystemDirectory) 'wsl.exe'
        & $wsl --distribution $distro --cd / --exec /usr/bin/chmod 600 -- $linuxPath
        if ($LASTEXITCODE) { throw 'Unable to set fixture mode' }
        $special = Join-Path $fileRoot 'case45.md'
        [IO.File]::WriteAllText($special, 'keep', $utf8)
        $specialLinux = $linuxPath.Replace('/case40.md', '/case45.md')
        & $wsl --distribution $distro --cd / --exec /usr/bin/chmod 1600 -- $specialLinux
        if ($LASTEXITCODE) { throw 'Unable to set special-mode control' }
    } else {
        Set-Content -LiteralPath $document -Stream markdProbe -Encoding ASCII -Value 'attached' -NoNewline
        [IO.File]::SetAttributes($document, [IO.FileAttributes]::Hidden)
        # Restrict only this fresh test file. Its parent grants broader access.
        $acl = Get-Acl -LiteralPath $document
        $acl.SetAccessRuleProtection($true, $false)
        $owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl.SetAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $owner, [Security.AccessControl.FileSystemRights]::FullControl, 'Allow'))
        Set-Acl -LiteralPath $document -AclObject $acl
        $sddl = (Get-Acl -LiteralPath $document).Sddl
    }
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
    if ([IO.File]::ReadAllText($document) -cne 'changed') { throw 'Unexpected metadata fixture bytes' }
    if ($WslTempDirectory) {
        $mode = & $wsl --distribution $distro --cd / --exec /usr/bin/stat -c '%a' -- $linuxPath
        if ($LASTEXITCODE -or $mode -ne '600') { throw "Unexpected mode after save: $mode" }
        $specialMode = & $wsl --distribution $distro --cd / --exec /usr/bin/stat -c '%a' -- $specialLinux
        if ($LASTEXITCODE -or $specialMode -ne '1600' -or [IO.File]::ReadAllText($special) -cne 'keep') {
            throw 'Changed a protected WSL fixture'
        }
        if (Get-ChildItem -LiteralPath $fileRoot -Recurse -Force -Filter '.tmp*') { throw 'Leaked draft sibling' }
        Write-Output 'MARKD METADATA PASS WSL 0600, refused 1600, no leaked siblings'
    } else {
        if (!([IO.File]::GetAttributes($document) -band [IO.FileAttributes]::Hidden)) { throw 'Lost Hidden' }
        if ((Get-Content -LiteralPath $document -Stream markdProbe -Raw -Force) -cne 'attached') { throw 'Lost stream' }
        if ((Get-Acl -LiteralPath $document).Sddl -cne $sddl) { throw 'Discretionary access changed' }
        Write-Output 'MARKD METADATA PASS Hidden + alternate stream + protected DACL'
    }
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
