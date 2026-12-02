param(
  [switch]$NoBrowser,
  [switch]$NoAdbDownload
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root

$port = 3210
if ($env:PORT -and ($env:PORT -match '^\d+$')) {
  $port = [int]$env:PORT
}
$url = "http://127.0.0.1:$port"

function Write-Step([string]$Text) {
  Write-Host ""
  Write-Host "==> $Text" -ForegroundColor Cyan
}

function Test-AppReady {
  try {
    $response = Invoke-WebRequest -UseBasicParsing -Uri "$url/api/health" -TimeoutSec 1
    return $response.StatusCode -eq 200
  } catch {
    return $false
  }
}

function Invoke-Npm {
  param([string[]]$Arguments)
  & $npmCmd @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "npm command failed: npm $($Arguments -join ' ')"
  }
}

function Find-Adb {
  if ($env:ADB_PATH -and (Test-Path -LiteralPath $env:ADB_PATH)) {
    return (Resolve-Path -LiteralPath $env:ADB_PATH).Path
  }

  $fromPath = Get-Command adb.exe -ErrorAction SilentlyContinue
  if ($fromPath) {
    return $fromPath.Source
  }

  $candidates = @(
    (Join-Path $env:LOCALAPPDATA 'Android\Sdk\platform-tools\adb.exe'),
    (Join-Path $env:USERPROFILE 'AppData\Local\Android\Sdk\platform-tools\adb.exe'),
    'C:\platform-tools\adb.exe',
    (Join-Path $root '.tools\platform-tools\adb.exe')
  )
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path -LiteralPath $candidate)) {
      return $candidate
    }
  }
  return $null
}

function Install-PortableAdb {
  if ($NoAdbDownload) {
    return $null
  }

  $toolsDir = Join-Path $root '.tools'
  $target = Join-Path $toolsDir 'platform-tools\adb.exe'
  if (Test-Path -LiteralPath $target) {
    return $target
  }

  Write-Step 'adb not found. Downloading Android platform-tools (first run only)'
  Write-Host '    This may take a minute. The console can still start without adb.'
  try {
    New-Item -ItemType Directory -Force -Path $toolsDir | Out-Null
    $zip = Join-Path $toolsDir 'platform-tools.zip'
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -UseBasicParsing -Uri 'https://dl.google.com/android/repository/platform-tools-latest-windows.zip' -OutFile $zip
    Expand-Archive -LiteralPath $zip -DestinationPath $toolsDir -Force
    Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $target) {
      return $target
    }
  } catch {
    Write-Host "    adb download failed: $($_.Exception.Message)" -ForegroundColor Yellow
    Write-Host '    Install platform-tools manually or set ADB_PATH, then restart.' -ForegroundColor Yellow
  }
  return $null
}

function Start-BrowserWhenReady {
  if ($NoBrowser) {
    return
  }

  Start-Job -ScriptBlock {
    param($AppUrl)
    for ($i = 0; $i -lt 60; $i++) {
      try {
        $response = Invoke-WebRequest -UseBasicParsing -Uri "$AppUrl/api/health" -TimeoutSec 1
        if ($response.StatusCode -eq 200) {
          Start-Process $AppUrl
          return
        }
      } catch {
        # Server is still starting.
      }
      Start-Sleep -Milliseconds 500
    }
  } -ArgumentList $url | Out-Null
}

Write-Host ''
Write-Host '  SCRCPY DECK' -ForegroundColor Green
Write-Host '  One-click launcher' -ForegroundColor DarkGray
Write-Host ''

if (Test-AppReady) {
  Write-Host "Scrcpy Deck is already running: $url" -ForegroundColor Green
  if (-not $NoBrowser) {
    Start-Process $url
  }
  exit 0
}

$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  throw 'Node.js was not found. Install Node.js 18+ and try again.'
}
$npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $npmCmd) {
  $npmCmd = Get-Command npm -ErrorAction SilentlyContinue
}
if (-not $npmCmd) {
  throw 'npm was not found. Install Node.js 18+ and try again.'
}
$npmCmd = $npmCmd.Source

if (-not (Test-Path 'node_modules\vite\package.json') -or
    -not (Test-Path 'node_modules\vue\package.json') -or
    -not (Test-Path 'node_modules\ws\package.json')) {
  Write-Step 'Installing project dependencies'
  Invoke-Npm @('install', '--no-audit', '--no-fund')
}

$distIndex = Join-Path $root 'web\dist\index.html'
$needBuild = -not (Test-Path -LiteralPath $distIndex)
if (-not $needBuild) {
  $distTime = (Get-Item -LiteralPath $distIndex).LastWriteTimeUtc
  $sourcePaths = @(
    (Join-Path $root 'web\src'),
    (Join-Path $root 'web\index.html'),
    (Join-Path $root 'web\vite.config.js'),
    (Join-Path $root 'web\package.json')
  )
  $newestSource = Get-ChildItem -Path $sourcePaths -Recurse -File | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
  if ($newestSource -and $newestSource.LastWriteTimeUtc -gt $distTime) {
    $needBuild = $true
  }
}

if ($needBuild) {
  Write-Step 'Building the web console'
  Invoke-Npm @('run', 'build')
}

$adb = Find-Adb
if (-not $adb) {
  $adb = Install-PortableAdb
}
if ($adb) {
  $env:ADB_PATH = $adb
  Write-Host "adb: $adb" -ForegroundColor DarkGray
} else {
  Write-Host 'Warning: adb was not found. The page will open, but device control needs adb.' -ForegroundColor Yellow
}

Start-BrowserWhenReady

Write-Step "Starting server at $url"
Write-Host 'Keep this window open. Press Ctrl+C to stop the server.' -ForegroundColor DarkGray
Write-Host ''

$exitCode = 0
try {
  & $nodeCmd.Source 'server\src\index.js'
  $exitCode = $LASTEXITCODE
} finally {
  Get-Job -ErrorAction SilentlyContinue | Stop-Job -ErrorAction SilentlyContinue
  Get-Job -ErrorAction SilentlyContinue | Remove-Job -Force -ErrorAction SilentlyContinue
}

exit $exitCode
