# Installs the koonj CLI on Windows. In PowerShell:
#
#   irm https://github.com/atmenterprise/koonj-cli/releases/latest/download/install.ps1 | iex
#
# Options (environment variables):
#   $env:KOONJ_VERSION = '0.2.0'        install this version instead of the latest
#   $env:KOONJ_INSTALL_DIR = '<dir>'    where to put koonj.exe (default %LOCALAPPDATA%\Programs\koonj)
#
# The binary is checked against the release's SHA256SUMS.txt before it is installed,
# and the install folder is added to your user PATH. Works in Windows PowerShell 5.1 and PowerShell 7.

# Runs in its own scope, so nothing leaks into the session that ran `iex`.
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue' # Invoke-WebRequest is very slow with the progress bar.
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $repository = 'https://github.com/atmenterprise/koonj-cli'
  $installDir = if ($env:KOONJ_INSTALL_DIR) { $env:KOONJ_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\koonj' }

  function Fail($message) {
    Write-Host "error: $message" -ForegroundColor Red
    # `exit` would close the window when run through `irm | iex`.
    throw $message
  }

  # Windows on Arm runs the x64 binary through emulation.
  if (-not [Environment]::Is64BitOperatingSystem) { Fail 'koonj needs 64-bit Windows.' }
  $target = 'windows-x64'

  if ($env:KOONJ_DOWNLOAD_BASE) {
    # For testing against a local copy of a release.
    if (-not $env:KOONJ_VERSION) { Fail 'Set KOONJ_VERSION together with KOONJ_DOWNLOAD_BASE.' }
    $version = $env:KOONJ_VERSION
    $base = $env:KOONJ_DOWNLOAD_BASE
  } else {
    if ($env:KOONJ_VERSION) {
      $version = $env:KOONJ_VERSION
    } else {
      try {
        $latest = Invoke-RestMethod -UseBasicParsing -Uri 'https://api.github.com/repos/atmenterprise/koonj-cli/releases/latest' -Headers @{ 'User-Agent' = 'koonj-installer' }
        $version = $latest.tag_name
      } catch {
        Fail "Could not find the latest koonj release ($($_.Exception.Message)). Check your connection, or set `$env:KOONJ_VERSION."
      }
    }
    $base = "$repository/releases/download/$version"
  }

  $file = "koonj-$version-$target.exe"
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("koonj-" + [Guid]::NewGuid())
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    Write-Host "Downloading koonj $version for $target..."
    try {
      Invoke-WebRequest -UseBasicParsing -Uri "$base/$file" -OutFile (Join-Path $tmp $file)
      Invoke-WebRequest -UseBasicParsing -Uri "$base/SHA256SUMS.txt" -OutFile (Join-Path $tmp 'SHA256SUMS.txt')
    } catch {
      Fail "Download failed: $($_.Exception.Message)"
    }

    $expected = $null
    foreach ($line in Get-Content (Join-Path $tmp 'SHA256SUMS.txt')) {
      $parts = $line.Trim() -split '\s+', 2
      if ($parts.Count -eq 2 -and $parts[1].TrimStart('*') -eq $file) { $expected = $parts[0].ToLowerInvariant() }
    }
    if (-not $expected) { Fail "SHA256SUMS.txt has no entry for $file." }
    $actual = (Get-FileHash -Algorithm SHA256 (Join-Path $tmp $file)).Hash.ToLowerInvariant()
    if ($expected -ne $actual) { Fail "Checksum mismatch for $file (expected $expected, got $actual). Not installing." }

    New-Item -ItemType Directory -Force -Path $installDir | Out-Null
    $exe = Join-Path $installDir 'koonj.exe'
    Move-Item -Force (Join-Path $tmp $file) $exe
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }

  $installed = & $exe --version
  Write-Host "Installed koonj $installed to $exe"

  # Add to the user PATH (not the machine PATH: no administrator rights needed).
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $entries = if ($userPath) { $userPath -split ';' | Where-Object { $_ } } else { @() }
  if ($entries -notcontains $installDir) {
    [Environment]::SetEnvironmentVariable('Path', (@($entries) + $installDir) -join ';', 'User')
    $env:Path = "$env:Path;$installDir"
    Write-Host "Added $installDir to your PATH. Open a new terminal for other windows to see it."
  }
  Write-Host ''
  Write-Host 'Next: koonj doctor, then koonj install'
}
