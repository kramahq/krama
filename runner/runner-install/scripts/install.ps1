# Installs the Krama runner for your user, then attaches this machine to your Krama server.
#
#   irm https://<your-krama-server>/install.ps1 | iex
#
# What it does, and nothing else:
#   1. downloads one file, the runner, and checks its SHA-256 against the published list,
#   2. puts it in %LOCALAPPDATA%\Krama\bin (no administrator rights, no installer),
#   3. adds that folder to your user PATH,
#   4. runs `krama runner connect`, which asks you to sign in.
# It holds no secrets. Read it first if you like: it is this file, served by your server.

& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

  $server  = '__KRAMA_SERVER__'
  $base    = if ($env:KRAMA_RELEASE_BASE) { $env:KRAMA_RELEASE_BASE } else { '__KRAMA_RELEASE_BASE__' }
  $version = if ($env:KRAMA_VERSION) { $env:KRAMA_VERSION } else { '__KRAMA_VERSION__' }
  $home_   = if ($env:KRAMA_HOME) { $env:KRAMA_HOME } else { Join-Path $env:LOCALAPPDATA 'Krama' }
  $dir     = Join-Path $home_ 'bin'
  $exe     = Join-Path $dir 'krama.exe'

  function Fail($message) { throw "Krama install failed: $message" }

  # 1. Which file?
  $arch = switch ([Runtime.InteropServices.RuntimeInformation]::OSArchitecture) {
    'X64'   { 'x64' }
    'Arm64' { 'arm64' }
    default { Fail "no runner is published for $_" }
  }
  $name = "krama-win-$arch.exe"

  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("krama-" + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    # 2. Download and check.
    Write-Host "Downloading the Krama runner (Windows, $arch)..."
    Invoke-WebRequest -UseBasicParsing -Uri "$base/$version/$name" -OutFile (Join-Path $tmp $name)
    Invoke-WebRequest -UseBasicParsing -Uri "$base/$version/SHA256SUMS" -OutFile (Join-Path $tmp 'SHA256SUMS')

    # Signatures: the release pipeline will sign SHA256SUMS. Until then a verifier can be plugged in with
    # $env:KRAMA_SIGNATURE_VERIFIER, called as: command <SHA256SUMS> <SHA256SUMS.sig>.
    if ($env:KRAMA_SIGNATURE_VERIFIER) {
      Invoke-WebRequest -UseBasicParsing -Uri "$base/$version/SHA256SUMS.sig" -OutFile (Join-Path $tmp 'SHA256SUMS.sig')
      & $env:KRAMA_SIGNATURE_VERIFIER (Join-Path $tmp 'SHA256SUMS') (Join-Path $tmp 'SHA256SUMS.sig')
      if ($LASTEXITCODE -ne 0) { Fail 'the signature does not match' }
    }

    $line = Get-Content (Join-Path $tmp 'SHA256SUMS') | Where-Object { ($_ -split '\s+', 2)[1] -in @($name, "*$name") } | Select-Object -First 1
    if (-not $line) { Fail "$name is not in the published checksums" }
    $want = ($line -split '\s+')[0]
    $got = (Get-FileHash -Algorithm SHA256 (Join-Path $tmp $name)).Hash
    if ($got -ne $want.ToUpperInvariant()) { Fail 'the download does not match its checksum; nothing was installed' }

    # 3. Install for this user. A runner that is running holds its file: stop it first.
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    Get-Process -Name krama -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe } | Stop-Process -Force
    Move-Item -Force (Join-Path $tmp $name) $exe
    Write-Host "Installed $exe"

    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if (($userPath -split ';') -notcontains $dir) {
      $newPath = if ($userPath) { "$userPath;$dir" } else { $dir }
      [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
      Write-Host 'Added it to your PATH: open a new terminal to use `krama` from any folder.'
    }
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }

  # 4. Attach.
  & $exe runner connect --server $server
}
