[CmdletBinding()]
param(
    [switch]$NoBrowser,
    [switch]$Dev
)

$ErrorActionPreference = 'Stop'
$appUrl = 'http://127.0.0.1:3000'

try {
    if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
        throw 'Docker was not found. Install Docker Desktop and try again.'
    }

    docker info --format '{{.ServerVersion}}'
    if ($LASTEXITCODE -ne 0) {
        throw 'Docker is unavailable. Open Docker Desktop, wait for it to start, then try again.'
    }

    Push-Location -LiteralPath $PSScriptRoot
    try {
        $composeArgs = @('compose', '-f', 'compose.yaml')
        if ($Dev) { $composeArgs += @('-f', 'compose.dev.yaml') }
        & docker @composeArgs up --build --detach
        if ($LASTEXITCODE -ne 0) {
            throw 'Docker Compose could not start DuraPulse. See the output above.'
        }
    } finally {
        Pop-Location
    }

    $ready = $false
    $deadline = (Get-Date).AddSeconds(30)
    do {
        try {
            Invoke-RestMethod -Uri "$appUrl/api/database" -TimeoutSec 2 | Out-Null
            $ready = $true
        } catch {
            Start-Sleep -Milliseconds 500
        }
    } until ($ready -or (Get-Date) -ge $deadline)

    if (-not $ready) {
        throw 'DuraPulse did not respond after startup. Run docker compose logs durapulse from the app folder for details.'
    }

    Write-Host "DuraPulse is running at $appUrl"
    if ($Dev) {
        Write-Host 'Development mode: UI changes update automatically; server/shared changes restart the backend.'
        Write-Host 'Snapshots and dictionaries use the existing parts-data volume. Use Start-App.bat to return to normal mode.'
    }
    if (-not $NoBrowser) {
        Start-Process $appUrl
    }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
