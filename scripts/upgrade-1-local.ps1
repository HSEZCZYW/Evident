[CmdletBinding()]
param()

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

try {
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
} catch {
}

$script:LogFile = $null
$script:TempRoot = $null
$script:ProjectRoot = $null
$script:NodeExe = $null
$script:NpmCmd = $null
$script:RobocopyExe = $null
$script:GlobalCli = $null
$script:BuilderCli = $null
$script:AsarTool = $null
$script:TargetDir = $null
$script:OldDir = $null
$script:ShortcutPath = $null
$script:BackupPath = $null
$script:OldShortcutTarget = $null
$script:ReleaseOut = $null
$script:UnpackedDir = $null
$script:AppAsar = $null
$script:ExtractDir = $null
$script:PackagedCli = $null

$script:StageOrder = @(
  'init',
  'preflight',
  'build',
  'package',
  'asar',
  'copy',
  'cli-global',
  'cli-packaged',
  'cli-compare',
  'shortcut'
)
$script:Stages = [ordered]@{}
foreach ($stageName in $script:StageOrder) {
  $script:Stages[$stageName] = @{ Status = 'PENDING'; Detail = 'not run' }
}

function Write-Log {
  param(
    [string]$Message,
    [string]$Level = 'INFO'
  )
  $line = '[{0}] [{1}] {2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Level, $Message
  Write-Host $line
  if ($null -ne $script:LogFile) {
    Add-Content -LiteralPath $script:LogFile -Value $line -Encoding UTF8
  }
}

function Set-StageResult {
  param(
    [string]$Name,
    [string]$Status,
    [string]$Detail
  )
  $script:Stages[$Name] = @{ Status = $Status; Detail = $Detail }
  Write-Log -Message ('[{0}] {1}: {2}' -f $Status, $Name, $Detail) -Level $Status
}

function Assert-True {
  param(
    [bool]$Condition,
    [string]$Message
  )
  if (-not $Condition) {
    throw $Message
  }
}

function Resolve-NormalizedPath {
  param([string]$Path)
  if ([string]::IsNullOrWhiteSpace($Path)) {
    throw 'Path is empty.'
  }
  $full = [IO.Path]::GetFullPath($Path)
  if ($full.Length -gt 3) {
    $full = $full.TrimEnd('\', '/')
  }
  return $full
}

function Test-IsSameOrChildPath {
  param(
    [string]$Child,
    [string]$Parent
  )
  $c = Resolve-NormalizedPath $Child
  $p = Resolve-NormalizedPath $Parent
  if ([string]::Equals($c, $p, [StringComparison]::OrdinalIgnoreCase)) {
    return $true
  }
  return $c.StartsWith($p + '\', [StringComparison]::OrdinalIgnoreCase)
}

function Assert-FileNonEmpty {
  param(
    [string]$Path,
    [string]$Label
  )
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    throw ('{0} not found: {1}' -f $Label, $Path)
  }
  $item = Get-Item -LiteralPath $Path -Force
  if ($item.Length -le 0) {
    throw ('{0} is empty: {1}' -f $Label, $Path)
  }
}

function Get-Sha256 {
  param([string]$Path)
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
}

function Format-ArgumentsForLog {
  param([string[]]$Arguments)
  if ($null -eq $Arguments) {
    return ''
  }
  $parts = @()
  foreach ($arg in $Arguments) {
    if ($arg -match '\s') {
      $parts += ('"' + $arg + '"')
    } else {
      $parts += $arg
    }
  }
  return ($parts -join ' ')
}

function Invoke-External {
  param(
    [string]$FilePath,
    [string[]]$Arguments,
    [string]$WorkingDirectory,
    [hashtable]$EnvironmentOverrides = @{},
    [string]$StdOutPath,
    [string]$StdErrPath
  )
  if ($null -eq $Arguments) {
    $Arguments = @()
  }
  foreach ($outputPath in @($StdOutPath, $StdErrPath)) {
    $outputDir = Split-Path -Parent $outputPath
    if (-not (Test-Path -LiteralPath $outputDir -PathType Container)) {
      New-Item -ItemType Directory -Path $outputDir -Force | Out-Null
    }
  }

  $savedEnv = @{}
  foreach ($key in $EnvironmentOverrides.Keys) {
    $savedEnv[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
    $value = $EnvironmentOverrides[$key]
    if ($null -eq $value) {
      [Environment]::SetEnvironmentVariable($key, $null, 'Process')
    } else {
      [Environment]::SetEnvironmentVariable($key, [string]$value, 'Process')
    }
  }

  $exitCode = -1
  $global:LASTEXITCODE = 0
  try {
    Push-Location -LiteralPath $WorkingDirectory
    try {
      $oldErrorAction = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try {
        & $FilePath @Arguments 1> $StdOutPath 2> $StdErrPath
        $commandOk = $?
        $exitCode = [int]$LASTEXITCODE
        if (-not $commandOk -and $exitCode -eq 0) {
          $exitCode = 1
        }
      } finally {
        $ErrorActionPreference = $oldErrorAction
      }
    } finally {
      Pop-Location
    }
  } finally {
    foreach ($key in $savedEnv.Keys) {
      [Environment]::SetEnvironmentVariable($key, $savedEnv[$key], 'Process')
    }
  }

  $stdout = ''
  $stderr = ''
  if (Test-Path -LiteralPath $StdOutPath -PathType Leaf) {
    $stdout = [IO.File]::ReadAllText($StdOutPath, [Text.Encoding]::UTF8)
  }
  if (Test-Path -LiteralPath $StdErrPath -PathType Leaf) {
    $stderr = [IO.File]::ReadAllText($StdErrPath, [Text.Encoding]::UTF8)
  }

  return [pscustomobject]@{
    ExitCode = $exitCode
    StdOut = $stdout
    StdErr = $stderr
    StdOutPath = $StdOutPath
    StdErrPath = $StdErrPath
  }
}

function Show-OutputTail {
  param(
    [string]$Label,
    [string]$Text,
    [int]$Lines = 20
  )
  if ([string]::IsNullOrWhiteSpace($Text)) {
    return
  }
  $allLines = @($Text -split "`r?`n")
  $count = [Math]::Min($Lines, $allLines.Length)
  $start = [Math]::Max(0, $allLines.Length - $Lines)
  Write-Log -Message ('--- {0} (last {1} lines; full capture retained) ---' -f $Label, $count) -Level 'DETAIL'
  for ($i = $start; $i -lt $allLines.Length; $i++) {
    Write-Log -Message ('  ' + $allLines[$i]) -Level 'DETAIL'
  }
}

function Get-ShortcutDetails {
  param([string]$Path)
  $wsh = New-Object -ComObject WScript.Shell
  $shortcut = $wsh.CreateShortcut($Path)
  return [pscustomobject]@{
    TargetPath = [string]$shortcut.TargetPath
    WorkingDirectory = [string]$shortcut.WorkingDirectory
    IconLocation = [string]$shortcut.IconLocation
  }
}

function Invoke-CliJson {
  param(
    [string]$Label,
    [string]$FilePath,
    [string[]]$PrefixArguments = @(),
    [string]$LogDir,
    [string]$LogPrefix,
    [string[]]$CliArguments,
    [string]$DbPath,
    [string]$UserDataDir
  )
  if (-not (Test-IsSameOrChildPath -Child $DbPath -Parent $script:TempRoot)) {
    throw ('Refusing non-isolated EVIDENT_DB path: ' + $DbPath)
  }
  if (-not (Test-IsSameOrChildPath -Child $UserDataDir -Parent $script:TempRoot)) {
    throw ('Refusing non-isolated EVIDENT_USER_DATA path: ' + $UserDataDir)
  }
  if (-not (Test-Path -LiteralPath $LogDir -PathType Container)) {
    New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
  }

  $stdoutPath = Join-Path $LogDir ($LogPrefix + '.stdout.log')
  $stderrPath = Join-Path $LogDir ($LogPrefix + '.stderr.log')

  $allArgs = @()
  if ($null -ne $PrefixArguments) {
    $allArgs += $PrefixArguments
  }
  $allArgs += $CliArguments
  $allArgs += @('--json')

  $envOverrides = @{
    EVIDENT_DB = $DbPath
    EVIDENT_USER_DATA = $UserDataDir
    EVIDENT_DEBUG = $null
    EVIDENT_MODEL_API_KEY = $null
    npm_config_offline = 'true'
    HTTP_PROXY = 'http://127.0.0.1:9'
    HTTPS_PROXY = 'http://127.0.0.1:9'
    ALL_PROXY = 'http://127.0.0.1:9'
    NO_PROXY = ''
  }

  $result = Invoke-External -FilePath $FilePath -Arguments $allArgs -WorkingDirectory $script:ProjectRoot `
    -EnvironmentOverrides $envOverrides -StdOutPath $stdoutPath -StdErrPath $stderrPath
  $displayArgs = Format-ArgumentsForLog $CliArguments
  Write-Log ('{0}: {1} => exit {2}' -f $Label, $displayArgs, $result.ExitCode)
  if ($result.ExitCode -ne 0) {
    Show-OutputTail -Label ($LogPrefix + ' stdout') -Text $result.StdOut
    Show-OutputTail -Label ($LogPrefix + ' stderr') -Text $result.StdErr
    throw ('CLI command failed ({0}, {1}): exit {2}' -f $Label, $LogPrefix, $result.ExitCode)
  }

  $parsed = $null
  try {
    $parsed = $result.StdOut | ConvertFrom-Json
  } catch {
    Show-OutputTail -Label ($LogPrefix + ' stdout') -Text $result.StdOut
    throw ('CLI output is not valid JSON ({0}, {1}): {2}' -f $Label, $LogPrefix, $_.Exception.Message)
  }
  if ($null -eq $parsed) {
    throw ('CLI returned empty JSON ({0}, {1})' -f $Label, $LogPrefix)
  }
  if ($parsed.ok -ne $true) {
    Show-OutputTail -Label ($LogPrefix + ' stdout') -Text $result.StdOut
    throw ('CLI returned ok=false ({0}, {1})' -f $Label, $LogPrefix)
  }

  return [pscustomobject]@{
    Json = $parsed
    StdOutPath = $stdoutPath
    StdErrPath = $stderrPath
  }
}

function Invoke-CliSuite {
  param(
    [string]$Label,
    [string]$FilePath,
    [string[]]$PrefixArguments,
    [string]$DbPath,
    [string]$UserDataDir,
    [string]$LogDir
  )
  $dbDir = Split-Path -Parent $DbPath
  if (-not (Test-Path -LiteralPath $dbDir -PathType Container)) {
    New-Item -ItemType Directory -Path $dbDir -Force | Out-Null
  }
  if (-not (Test-Path -LiteralPath $UserDataDir -PathType Container)) {
    New-Item -ItemType Directory -Path $UserDataDir -Force | Out-Null
  }
  if (-not (Test-Path -LiteralPath $LogDir -PathType Container)) {
    New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
  }

  Write-Log ('--- {0} CLI synthetic suite ---' -f $Label)

  $r = Invoke-CliJson -Label $Label -FilePath $FilePath -PrefixArguments $PrefixArguments `
    -LogDir $LogDir -LogPrefix '01-capabilities' -CliArguments @('capabilities') `
    -DbPath $DbPath -UserDataDir $UserDataDir
  $cap = $r.Json
  Assert-True ($cap.command -eq 'capabilities') ('{0}: unexpected command field for capabilities' -f $Label)
  Assert-True ($cap.data.name -eq 'evident') ('{0}: unexpected CLI name' -f $Label)
  Assert-True ($cap.data.version -eq '1.0.0') ('{0}: version mismatch: {1}' -f $Label, $cap.data.version)
  $commandCount = [int]$cap.data.commandCount
  Assert-True ($commandCount -ge 40) ('{0}: commandCount unexpectedly low: {1}' -f $Label, $commandCount)
  $commands = @($cap.data.commands)
  Assert-True ($commands.Count -eq $commandCount) ('{0}: command list count does not match commandCount' -f $Label)
  $signatureLines = @()
  foreach ($cmd in $commands) {
    $signatureLines += ([string]$cmd.name + '|' + [string]$cmd.usage + '|' + [string]$cmd.summary + '|' + [string]$cmd.mutates)
  }
  $commandSignature = (@($signatureLines | Sort-Object) -join "`n")
  Write-Log ('{0}: version=1.0.0 commands={1}' -f $Label, $commandCount)

  $projectName = 'Evident-1.0-Local-Synthetic'
  $r = Invoke-CliJson -Label $Label -FilePath $FilePath -PrefixArguments $PrefixArguments `
    -LogDir $LogDir -LogPrefix '02-project-create' `
    -CliArguments @('project', 'create', '--name', $projectName, '--example', '--apply') `
    -DbPath $DbPath -UserDataDir $UserDataDir
  Assert-True ($r.Json.command -eq 'project create') ('{0}: project create command mismatch' -f $Label)
  Assert-True ($r.Json.data.applied -eq $true) ('{0}: project create not applied' -f $Label)
  Assert-True ($r.Json.readOnly -eq $false) ('{0}: project create apply should not be read-only' -f $Label)
  Assert-True ($r.Json.data.name -eq $projectName) ('{0}: project name mismatch after create' -f $Label)
  Assert-True ($r.Json.data.example -eq $true) ('{0}: example flag missing after create' -f $Label)
  $projectId = [string]$r.Json.data.project.id
  Assert-True (-not [string]::IsNullOrWhiteSpace($projectId)) ('{0}: project id is empty' -f $Label)
  Assert-True (Test-Path -LiteralPath $DbPath -PathType Leaf) ('{0}: isolated EVIDENT_DB was not created: {1}' -f $Label, $DbPath)
  Write-Log ('{0}: project create id={1}' -f $Label, $projectId)

  $r = Invoke-CliJson -Label $Label -FilePath $FilePath -PrefixArguments $PrefixArguments `
    -LogDir $LogDir -LogPrefix '03-project-list' -CliArguments @('project', 'list') `
    -DbPath $DbPath -UserDataDir $UserDataDir
  Assert-True ($r.Json.readOnly -eq $true) ('{0}: project list should be read-only' -f $Label)
  $matchingProjects = @($r.Json.data.projects | Where-Object { $_.id -eq $projectId })
  Assert-True ($matchingProjects.Count -eq 1) ('{0}: created project missing from project list' -f $Label)
  Assert-True ($matchingProjects[0].name -eq $projectName) ('{0}: project list name mismatch' -f $Label)
  Assert-True ($matchingProjects[0].current -eq $true) ('{0}: created project is not current' -f $Label)
  Assert-True ($matchingProjects[0].example -eq $true) ('{0}: project list example flag mismatch' -f $Label)

  $r = Invoke-CliJson -Label $Label -FilePath $FilePath -PrefixArguments $PrefixArguments `
    -LogDir $LogDir -LogPrefix '04-project-show' -CliArguments @('project', 'show', $projectId) `
    -DbPath $DbPath -UserDataDir $UserDataDir
  Assert-True ($r.Json.readOnly -eq $true) ('{0}: project show should be read-only' -f $Label)
  Assert-True ($r.Json.data.id -eq $projectId) ('{0}: project show id mismatch' -f $Label)
  Assert-True ($r.Json.data.name -eq $projectName) ('{0}: project show name mismatch' -f $Label)
  Assert-True ($r.Json.data.example -eq $true) ('{0}: project show example flag mismatch' -f $Label)

  $r = Invoke-CliJson -Label $Label -FilePath $FilePath -PrefixArguments $PrefixArguments `
    -LogDir $LogDir -LogPrefix '05-budget-show-empty' -CliArguments @('budget', 'show') `
    -DbPath $DbPath -UserDataDir $UserDataDir
  Assert-True ($r.Json.readOnly -eq $true) ('{0}: budget show should be read-only' -f $Label)
  Assert-True (@($r.Json.data.budgets).Count -eq 0) ('{0}: initial budgets should be empty' -f $Label)

  $limitArgs = @(
    'budget', 'set',
    '--scope', 'project',
    '--amount', '1.5',
    '--currency', 'USD',
    '--max-requests', '10',
    '--max-steps', '4',
    '--max-retries', '1',
    '--strict', 'false'
  )
  $r = Invoke-CliJson -Label $Label -FilePath $FilePath -PrefixArguments $PrefixArguments `
    -LogDir $LogDir -LogPrefix '06-budget-set-preview' -CliArguments $limitArgs `
    -DbPath $DbPath -UserDataDir $UserDataDir
  Assert-True ($r.Json.readOnly -eq $true) ('{0}: budget preview should be read-only' -f $Label)
  Assert-True ($r.Json.data.applied -eq $false) ('{0}: budget preview should not apply' -f $Label)
  Assert-True ([string]$r.Json.data.limit.scopeId -eq $projectId) ('{0}: budget preview scopeId mismatch' -f $Label)
  Assert-True ([long]$r.Json.data.limit.amountMicros -eq 1500000) ('{0}: budget preview amountMicros mismatch' -f $Label)
  Assert-True ([int]$r.Json.data.limit.maxRequests -eq 10) ('{0}: budget preview maxRequests mismatch' -f $Label)
  Assert-True ([int]$r.Json.data.limit.maxSteps -eq 4) ('{0}: budget preview maxSteps mismatch' -f $Label)
  Assert-True ([int]$r.Json.data.limit.maxRetries -eq 1) ('{0}: budget preview maxRetries mismatch' -f $Label)
  Assert-True ($r.Json.data.limit.strict -eq $false) ('{0}: budget preview strict mismatch' -f $Label)

  $r = Invoke-CliJson -Label $Label -FilePath $FilePath -PrefixArguments $PrefixArguments `
    -LogDir $LogDir -LogPrefix '07-budget-show-after-preview' -CliArguments @('budget', 'show') `
    -DbPath $DbPath -UserDataDir $UserDataDir
  Assert-True (@($r.Json.data.budgets).Count -eq 0) ('{0}: budget preview wrote to DB' -f $Label)

  $r = Invoke-CliJson -Label $Label -FilePath $FilePath -PrefixArguments $PrefixArguments `
    -LogDir $LogDir -LogPrefix '08-budget-set-apply' -CliArguments ($limitArgs + @('--apply')) `
    -DbPath $DbPath -UserDataDir $UserDataDir
  Assert-True ($r.Json.readOnly -eq $false) ('{0}: budget apply should not be read-only' -f $Label)
  Assert-True ($r.Json.data.applied -eq $true) ('{0}: budget apply was not applied' -f $Label)
  Assert-True ([string]$r.Json.data.limit.scopeId -eq $projectId) ('{0}: budget applied scopeId mismatch' -f $Label)
  Assert-True ([long]$r.Json.data.limit.amountMicros -eq 1500000) ('{0}: budget applied amountMicros mismatch' -f $Label)
  Assert-True ([int]$r.Json.data.limit.maxRequests -eq 10) ('{0}: budget applied maxRequests mismatch' -f $Label)
  Assert-True ([int]$r.Json.data.limit.maxSteps -eq 4) ('{0}: budget applied maxSteps mismatch' -f $Label)
  Assert-True ([int]$r.Json.data.limit.maxRetries -eq 1) ('{0}: budget applied maxRetries mismatch' -f $Label)
  Assert-True ($r.Json.data.limit.strict -eq $false) ('{0}: budget applied strict mismatch' -f $Label)

  $r = Invoke-CliJson -Label $Label -FilePath $FilePath -PrefixArguments $PrefixArguments `
    -LogDir $LogDir -LogPrefix '09-budget-show-applied' -CliArguments @('budget', 'show') `
    -DbPath $DbPath -UserDataDir $UserDataDir
  Assert-True ($r.Json.readOnly -eq $true) ('{0}: budget show after apply should be read-only' -f $Label)
  $budgets = @($r.Json.data.budgets)
  Assert-True ($budgets.Count -eq 1) ('{0}: expected one applied budget, got {1}' -f $Label, $budgets.Count)
  Assert-True ([string]$budgets[0].scopeId -eq $projectId) ('{0}: shown budget scopeId mismatch' -f $Label)
  Assert-True ([long]$budgets[0].amountMicros -eq 1500000) ('{0}: shown budget amountMicros mismatch' -f $Label)
  Assert-True ([int]$budgets[0].maxRequests -eq 10) ('{0}: shown budget maxRequests mismatch' -f $Label)
  Assert-True ($budgets[0].strict -eq $false) ('{0}: shown budget strict mismatch' -f $Label)

  $r = Invoke-CliJson -Label $Label -FilePath $FilePath -PrefixArguments $PrefixArguments `
    -LogDir $LogDir -LogPrefix '10-budget-remove-preview' `
    -CliArguments @('budget', 'remove', '--scope', 'project') `
    -DbPath $DbPath -UserDataDir $UserDataDir
  Assert-True ($r.Json.readOnly -eq $true) ('{0}: budget remove preview should be read-only' -f $Label)
  Assert-True ($r.Json.data.applied -eq $false) ('{0}: budget remove preview should not apply' -f $Label)

  $r = Invoke-CliJson -Label $Label -FilePath $FilePath -PrefixArguments $PrefixArguments `
    -LogDir $LogDir -LogPrefix '11-budget-show-after-remove-preview' -CliArguments @('budget', 'show') `
    -DbPath $DbPath -UserDataDir $UserDataDir
  Assert-True (@($r.Json.data.budgets).Count -eq 1) ('{0}: budget remove preview modified DB' -f $Label)

  $r = Invoke-CliJson -Label $Label -FilePath $FilePath -PrefixArguments $PrefixArguments `
    -LogDir $LogDir -LogPrefix '12-budget-remove-apply' `
    -CliArguments @('budget', 'remove', '--scope', 'project', '--apply') `
    -DbPath $DbPath -UserDataDir $UserDataDir
  Assert-True ($r.Json.readOnly -eq $false) ('{0}: budget remove apply should not be read-only' -f $Label)
  Assert-True ($r.Json.data.applied -eq $true) ('{0}: budget remove was not applied' -f $Label)
  Assert-True ($r.Json.data.removed -eq $true) ('{0}: budget remove did not report removed=true' -f $Label)

  $r = Invoke-CliJson -Label $Label -FilePath $FilePath -PrefixArguments $PrefixArguments `
    -LogDir $LogDir -LogPrefix '13-budget-show-removed' -CliArguments @('budget', 'show') `
    -DbPath $DbPath -UserDataDir $UserDataDir
  Assert-True (@($r.Json.data.budgets).Count -eq 0) ('{0}: budget still present after remove apply' -f $Label)

  $priceArgs = @(
    'price', 'set',
    '--provider', 'deepseek',
    '--model', 'deepseek-flash',
    '--input-per-million', '2',
    '--output-per-million', '4',
    '--cache-read-per-million', '0.5',
    '--version', 'synthetic-v1'
  )
  $r = Invoke-CliJson -Label $Label -FilePath $FilePath -PrefixArguments $PrefixArguments `
    -LogDir $LogDir -LogPrefix '14-price-set-preview' -CliArguments $priceArgs `
    -DbPath $DbPath -UserDataDir $UserDataDir
  Assert-True ($r.Json.readOnly -eq $true) ('{0}: price preview should be read-only' -f $Label)
  Assert-True ($r.Json.data.applied -eq $false) ('{0}: price preview should not apply' -f $Label)
  Assert-True ([double]$r.Json.data.price.inputPerMillion -eq 2) ('{0}: price preview input price mismatch' -f $Label)

  $r = Invoke-CliJson -Label $Label -FilePath $FilePath -PrefixArguments $PrefixArguments `
    -LogDir $LogDir -LogPrefix '15-price-set-apply' -CliArguments ($priceArgs + @('--apply')) `
    -DbPath $DbPath -UserDataDir $UserDataDir
  Assert-True ($r.Json.readOnly -eq $false) ('{0}: price apply should not be read-only' -f $Label)
  Assert-True ($r.Json.data.applied -eq $true) ('{0}: price apply was not applied' -f $Label)
  Assert-True ($r.Json.data.created -eq $true) ('{0}: price apply should report created=true' -f $Label)

  $r = Invoke-CliJson -Label $Label -FilePath $FilePath -PrefixArguments $PrefixArguments `
    -LogDir $LogDir -LogPrefix '16-price-list' `
    -CliArguments @('price', 'list', '--provider', 'deepseek') `
    -DbPath $DbPath -UserDataDir $UserDataDir
  Assert-True ($r.Json.readOnly -eq $true) ('{0}: price list should be read-only' -f $Label)
  $prices = @($r.Json.data.prices)
  Assert-True ($prices.Count -eq 1) ('{0}: expected one synthetic price, got {1}' -f $Label, $prices.Count)
  Assert-True ($prices[0].version -eq 'synthetic-v1') ('{0}: synthetic price version mismatch' -f $Label)

  $r = Invoke-CliJson -Label $Label -FilePath $FilePath -PrefixArguments $PrefixArguments `
    -LogDir $LogDir -LogPrefix '17-usage-summary' -CliArguments @('usage', 'summary') `
    -DbPath $DbPath -UserDataDir $UserDataDir
  Assert-True ($r.Json.readOnly -eq $true) ('{0}: usage summary should be read-only' -f $Label)
  Assert-True ([int]$r.Json.data.api.requests -eq 0) ('{0}: synthetic DB should have zero API requests' -f $Label)

  Write-Log ('{0}: synthetic CLI suite passed (17 commands, isolated DB used)' -f $Label)
  return [pscustomobject]@{
    Version = [string]$cap.data.version
    CommandCount = $commandCount
    CommandSignature = $commandSignature
  }
}

$failed = $false
$currentStage = 'init'
try {
  # Stage: init
  $localAppData = $env:LOCALAPPDATA
  if ([string]::IsNullOrWhiteSpace($localAppData)) {
    throw 'LOCALAPPDATA is not set.'
  }
  if ([string]::IsNullOrWhiteSpace($PSScriptRoot)) {
    throw 'Cannot determine script directory (PSScriptRoot is empty).'
  }
  $script:ProjectRoot = Resolve-NormalizedPath (Join-Path $PSScriptRoot '..')
  if (-not (Test-Path -LiteralPath (Join-Path $script:ProjectRoot 'package.json') -PathType Leaf)) {
    throw ('Project package.json not found under: ' + $script:ProjectRoot)
  }

  $tempBase = [IO.Path]::GetTempPath()
  $runId = (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
  $script:TempRoot = Join-Path $tempBase ('evident-upgrade-1.0.0-' + $runId)
  if (Test-Path -LiteralPath $script:TempRoot) {
    throw ('Temporary directory already exists: ' + $script:TempRoot)
  }
  New-Item -ItemType Directory -Path $script:TempRoot -ErrorAction Stop | Out-Null
  $script:LogFile = Join-Path $script:TempRoot 'upgrade-1.0.0-local.log'
  Add-Content -LiteralPath $script:LogFile -Value '' -Encoding UTF8

  $programsRoot = Resolve-NormalizedPath (Join-Path $localAppData 'Programs\Evident')
  $script:TargetDir = Join-Path $programsRoot '1.0.0-local-20261228'
  $script:OldDir = Join-Path $programsRoot '0.9.0-local-20261228'
  $logsDir = Join-Path $script:TempRoot 'logs'
  New-Item -ItemType Directory -Path $logsDir -Force | Out-Null

  Write-Log ('Project root: ' + $script:ProjectRoot)
  Write-Log ('Temporary workspace: ' + $script:TempRoot)
  Write-Log ('Target: ' + $script:TargetDir)
  Write-Log ('Old version (must not be modified): ' + $script:OldDir)
  Set-StageResult -Name 'init' -Status 'PASS' -Detail ('isolated temp directory created: ' + $script:TempRoot)

  # Stage: preflight
  $currentStage = 'preflight'
  $sourcePackagePath = Join-Path $script:ProjectRoot 'package.json'
  $sourcePackage = Get-Content -LiteralPath $sourcePackagePath -Raw -Encoding UTF8 | ConvertFrom-Json
  Assert-True ([string]$sourcePackage.version -eq '1.0.0') ('Source package version must be 1.0.0, got: ' + $sourcePackage.version)
  Assert-True ([string]$sourcePackage.name -eq 'evident-workbench') ('Unexpected source package name: ' + $sourcePackage.name)
  Assert-True ([string]$sourcePackage.productName -eq 'Evident') ('Unexpected source productName: ' + $sourcePackage.productName)

  Assert-True ([string]::Equals((Resolve-NormalizedPath $script:TargetDir), (Resolve-NormalizedPath $script:OldDir), [StringComparison]::OrdinalIgnoreCase) -eq $false) 'Target must not equal old 0.9 directory.'
  if (Test-Path -LiteralPath $script:TargetDir) {
    throw ('Target already exists; refusing to overwrite: ' + $script:TargetDir)
  }
  if (Test-IsSameOrChildPath -Child $script:TargetDir -Parent $script:OldDir) {
    throw 'Target must not be inside old 0.9 directory.'
  }

  $nodeCommand = Get-Command -Name 'node.exe' -CommandType Application -ErrorAction Stop | Select-Object -First 1
  $npmCommand = Get-Command -Name 'npm.cmd' -CommandType Application -ErrorAction Stop | Select-Object -First 1
  $robocopyCommand = Get-Command -Name 'robocopy.exe' -CommandType Application -ErrorAction Stop | Select-Object -First 1
  $globalCliCommand = Get-Command -Name 'evident.cmd' -CommandType Application -ErrorAction Stop | Select-Object -First 1
  $script:NodeExe = [IO.Path]::GetFullPath($nodeCommand.Source)
  $script:NpmCmd = [IO.Path]::GetFullPath($npmCommand.Source)
  $script:RobocopyExe = [IO.Path]::GetFullPath($robocopyCommand.Source)
  $script:GlobalCli = [IO.Path]::GetFullPath($globalCliCommand.Source)
  $script:BuilderCli = Join-Path $script:ProjectRoot 'node_modules\electron-builder\cli.js'
  $script:AsarTool = Join-Path $script:ProjectRoot 'node_modules\@electron\asar\bin\asar.js'
  $electronDistExe = Join-Path $script:ProjectRoot 'node_modules\electron\dist\electron.exe'
  Assert-FileNonEmpty -Path $script:NodeExe -Label 'node.exe'
  Assert-FileNonEmpty -Path $script:NpmCmd -Label 'npm.cmd'
  Assert-FileNonEmpty -Path $script:RobocopyExe -Label 'robocopy.exe'
  Assert-FileNonEmpty -Path $script:GlobalCli -Label 'global evident.cmd'
  Assert-FileNonEmpty -Path $script:BuilderCli -Label 'local electron-builder cli.js'
  Assert-FileNonEmpty -Path $script:AsarTool -Label 'local @electron/asar cli'
  Assert-FileNonEmpty -Path $electronDistExe -Label 'local Electron dist (prevents download)'
  Write-Log ('Tools: node=' + $script:NodeExe)
  Write-Log ('Tools: npm=' + $script:NpmCmd)
  Write-Log ('Tools: global CLI=' + $script:GlobalCli)

  $userDesktop = [Environment]::GetFolderPath('Desktop')
  $commonDesktop = [Environment]::GetFolderPath('CommonDesktopDirectory')
  $shortcutCandidates = @()
  foreach ($desktopDir in @($userDesktop, $commonDesktop)) {
    if (-not [string]::IsNullOrWhiteSpace($desktopDir)) {
      $candidatePath = Join-Path $desktopDir 'Evident.lnk'
      if (Test-Path -LiteralPath $candidatePath -PathType Leaf) {
        $normalizedCandidate = Resolve-NormalizedPath $candidatePath
        $alreadyAdded = $false
        foreach ($existingCandidate in $shortcutCandidates) {
          if ([string]::Equals($existingCandidate, $normalizedCandidate, [StringComparison]::OrdinalIgnoreCase)) {
            $alreadyAdded = $true
          }
        }
        if (-not $alreadyAdded) {
          $shortcutCandidates += $normalizedCandidate
        }
      }
    }
  }
  Assert-True ($shortcutCandidates.Count -ne 0) 'Desktop Evident.lnk not found (user or common desktop); refusing to create a new shortcut.'
  Assert-True ($shortcutCandidates.Count -eq 1) ('Multiple Evident.lnk files found; refusing to choose one: ' + ($shortcutCandidates -join '; '))
  $script:ShortcutPath = $shortcutCandidates[0]
  $shortcutDetails = Get-ShortcutDetails -Path $script:ShortcutPath
  if ([string]::IsNullOrWhiteSpace($shortcutDetails.TargetPath)) {
    throw ('Desktop shortcut has an empty TargetPath: ' + $script:ShortcutPath)
  }
  Assert-True ([IO.Path]::IsPathRooted($shortcutDetails.TargetPath)) ('Desktop shortcut TargetPath is not absolute: ' + $shortcutDetails.TargetPath)
  $normalizedOldTarget = Resolve-NormalizedPath $shortcutDetails.TargetPath
  $oldDirPrefix = (Resolve-NormalizedPath $script:OldDir) + '\'
  if (-not $normalizedOldTarget.StartsWith($oldDirPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw ('Desktop shortcut does not point to 0.9.0-local-20261228; refusing to modify: ' + $normalizedOldTarget)
  }
  Assert-True ([string]::Equals([IO.Path]::GetFileName($normalizedOldTarget), 'Evident.exe', [StringComparison]::OrdinalIgnoreCase)) ('Desktop shortcut target is not Evident.exe under the old 0.9 directory: ' + $normalizedOldTarget)
  $script:OldShortcutTarget = $normalizedOldTarget
  $script:BackupPath = Join-Path (Split-Path -Parent $script:ShortcutPath) 'Evident-0.9.0-local-20261228-backup.lnk'
  if (Test-Path -LiteralPath $script:BackupPath) {
    throw ('Shortcut backup already exists; refusing to overwrite: ' + $script:BackupPath)
  }
  Write-Log ('Desktop shortcut: ' + $script:ShortcutPath)
  Write-Log ('Desktop shortcut old target: ' + $script:OldShortcutTarget)
  Write-Log ('Desktop shortcut backup destination: ' + $script:BackupPath)
  Set-StageResult -Name 'preflight' -Status 'PASS' -Detail 'source 1.0.0, local tools, fresh target, and unique 0.9 desktop shortcut verified'

  # Stage: build
  $currentStage = 'build'
  $networkBlockEnv = @{
    npm_config_offline = 'true'
    npm_config_audit = 'false'
    npm_config_fund = 'false'
    npm_config_update_notifier = 'false'
    npm_config_proxy = 'http://127.0.0.1:9'
    npm_config_https_proxy = 'http://127.0.0.1:9'
    HTTP_PROXY = 'http://127.0.0.1:9'
    HTTPS_PROXY = 'http://127.0.0.1:9'
    ALL_PROXY = 'http://127.0.0.1:9'
    NO_PROXY = ''
    ELECTRON_SKIP_BINARY_DOWNLOAD = '1'
    CSC_IDENTITY_AUTO_DISCOVERY = 'false'
  }
  $buildStdOut = Join-Path $logsDir '01-build.stdout.log'
  $buildStdErr = Join-Path $logsDir '01-build.stderr.log'
  Write-Log 'Running: npm.cmd run build'
  $buildResult = Invoke-External -FilePath $script:NpmCmd -Arguments @('run', 'build') `
    -WorkingDirectory $script:ProjectRoot -EnvironmentOverrides $networkBlockEnv `
    -StdOutPath $buildStdOut -StdErrPath $buildStdErr
  Write-Log ('npm.cmd run build exit code: ' + $buildResult.ExitCode)
  if ($buildResult.ExitCode -ne 0) {
    Show-OutputTail -Label 'build stdout' -Text $buildResult.StdOut -Lines 30
    Show-OutputTail -Label 'build stderr' -Text $buildResult.StdErr -Lines 30
    throw ('npm.cmd run build failed with exit code ' + $buildResult.ExitCode)
  }
  Assert-FileNonEmpty -Path (Join-Path $script:ProjectRoot 'dist\index.html') -Label 'built dist/index.html'
  Set-StageResult -Name 'build' -Status 'PASS' -Detail 'npm.cmd run build exit 0; dist/index.html present'

  # Stage: package
  $currentStage = 'package'
  $script:ReleaseOut = Join-Path $script:TempRoot 'release'
  if (Test-Path -LiteralPath $script:ReleaseOut) {
    throw ('Temporary release directory unexpectedly exists: ' + $script:ReleaseOut)
  }
  $builderArgs = @(
    $script:BuilderCli,
    '--dir',
    '--win',
    '--x64',
    '--publish', 'never',
    ('--config.directories.output=' + $script:ReleaseOut),
    '--config.forceCodeSigning=false',
    '--config.win.signExecutable=false'
  )
  $packageStdOut = Join-Path $logsDir '02-package.stdout.log'
  $packageStdErr = Join-Path $logsDir '02-package.stderr.log'
  Write-Log 'Running: electron-builder --dir --win --x64 --publish never (local cli.js, temp output)'
  $packageResult = Invoke-External -FilePath $script:NodeExe -Arguments $builderArgs `
    -WorkingDirectory $script:ProjectRoot -EnvironmentOverrides $networkBlockEnv `
    -StdOutPath $packageStdOut -StdErrPath $packageStdErr
  Write-Log ('electron-builder --dir exit code: ' + $packageResult.ExitCode)
  if ($packageResult.ExitCode -ne 0) {
    Show-OutputTail -Label 'package stdout' -Text $packageResult.StdOut -Lines 30
    Show-OutputTail -Label 'package stderr' -Text $packageResult.StdErr -Lines 30
    throw ('electron-builder --dir failed with exit code ' + $packageResult.ExitCode)
  }
  $script:UnpackedDir = Join-Path $script:ReleaseOut 'win-unpacked'
  $script:AppAsar = Join-Path $script:UnpackedDir 'resources\app.asar'
  Assert-FileNonEmpty -Path (Join-Path $script:UnpackedDir 'Evident.exe') -Label 'packaged Evident.exe'
  Assert-FileNonEmpty -Path $script:AppAsar -Label 'packaged resources/app.asar'
  Set-StageResult -Name 'package' -Status 'PASS' -Detail 'electron-builder --dir produced win-unpacked in isolated temp directory'

  # Stage: asar
  $currentStage = 'asar'
  $listStdOut = Join-Path $logsDir '03-asar-list.stdout.log'
  $listStdErr = Join-Path $logsDir '03-asar-list.stderr.log'
  $listResult = Invoke-External -FilePath $script:NodeExe -Arguments @($script:AsarTool, 'list', $script:AppAsar) `
    -WorkingDirectory $script:ProjectRoot -EnvironmentOverrides $networkBlockEnv `
    -StdOutPath $listStdOut -StdErrPath $listStdErr
  if ($listResult.ExitCode -ne 0) {
    Show-OutputTail -Label 'asar list stderr' -Text $listResult.StdErr -Lines 30
    throw ('asar list failed with exit code ' + $listResult.ExitCode)
  }
  $entrySet = @{}
  $entryCount = 0
  foreach ($line in ($listResult.StdOut -split "`r?`n")) {
    $trimmed = $line.Trim()
    if ($trimmed.Length -gt 0) {
      $entrySet[$trimmed] = $true
      $entryCount++
    }
  }
  Assert-True ($entryCount -gt 0) 'app.asar listing was empty.'
  $requiredEntries = @(
    '\package.json',
    '\bin\evident.cjs',
    '\bin\budget.cjs',
    '\bin\workflows.cjs',
    '\desktop\main.cjs',
    '\desktop\read-only-store.cjs',
    '\desktop\store.cjs',
    '\dist\index.html'
  )
  foreach ($requiredEntry in $requiredEntries) {
    Assert-True ($entrySet.ContainsKey($requiredEntry)) ('app.asar is missing required entry: ' + $requiredEntry)
  }

  $script:ExtractDir = Join-Path $script:TempRoot 'asar-extract'
  if (Test-Path -LiteralPath $script:ExtractDir) {
    throw ('ASAR extract directory unexpectedly exists: ' + $script:ExtractDir)
  }
  $extractStdOut = Join-Path $logsDir '04-asar-extract.stdout.log'
  $extractStdErr = Join-Path $logsDir '04-asar-extract.stderr.log'
  $extractResult = Invoke-External -FilePath $script:NodeExe -Arguments @($script:AsarTool, 'extract', $script:AppAsar, $script:ExtractDir) `
    -WorkingDirectory $script:ProjectRoot -EnvironmentOverrides $networkBlockEnv `
    -StdOutPath $extractStdOut -StdErrPath $extractStdErr
  if ($extractResult.ExitCode -ne 0) {
    Show-OutputTail -Label 'asar extract stderr' -Text $extractResult.StdErr -Lines 30
    throw ('asar extract failed with exit code ' + $extractResult.ExitCode)
  }
  $extractedPackagePath = Join-Path $script:ExtractDir 'package.json'
  Assert-FileNonEmpty -Path $extractedPackagePath -Label 'extracted package.json'
  $extractedPackage = Get-Content -LiteralPath $extractedPackagePath -Raw -Encoding UTF8 | ConvertFrom-Json
  Assert-True ([string]$extractedPackage.version -eq '1.0.0') ('extracted app.asar version mismatch: ' + $extractedPackage.version)
  Assert-True ([string]$extractedPackage.name -eq 'evident-workbench') ('extracted app.asar name mismatch: ' + $extractedPackage.name)
  Assert-True ([string]$extractedPackage.productName -eq 'Evident') ('extracted app.asar productName mismatch: ' + $extractedPackage.productName)
  $script:PackagedCli = Join-Path $script:ExtractDir 'bin\evident.cjs'
  Assert-FileNonEmpty -Path $script:PackagedCli -Label 'extracted packaged CLI bin/evident.cjs'

  $compareFiles = @(
    'bin\evident.cjs',
    'bin\budget.cjs',
    'bin\workflows.cjs',
    'desktop\main.cjs',
    'desktop\store.cjs',
    'desktop\read-only-store.cjs',
    'dist\index.html'
  )
  $hashMatches = 0
  foreach ($relativePath in $compareFiles) {
    $sourcePath = Join-Path $script:ProjectRoot $relativePath
    $packagedPath = Join-Path $script:ExtractDir $relativePath
    Assert-FileNonEmpty -Path $sourcePath -Label ('source ' + $relativePath)
    Assert-FileNonEmpty -Path $packagedPath -Label ('packaged ' + $relativePath)
    if ((Get-Sha256 $sourcePath) -ne (Get-Sha256 $packagedPath)) {
      throw ('Packaged app.asar content differs from source: ' + $relativePath)
    }
    $hashMatches++
  }
  $asarUnpackedDir = Join-Path $script:UnpackedDir 'resources\app.asar.unpacked'
  if (Test-Path -LiteralPath $asarUnpackedDir) {
    Write-Log ('app.asar.unpacked present: ' + $asarUnpackedDir)
  }
  Write-Log ('app.asar entries listed: ' + $entryCount)
  Set-StageResult -Name 'asar' -Status 'PASS' -Detail ('app.asar verified; version 1.0.0; ' + $hashMatches + ' source hashes match packaged files')

  # Stage: copy
  $currentStage = 'copy'
  if (Test-Path -LiteralPath $script:TargetDir) {
    throw ('Target appeared before copy; refusing to overwrite: ' + $script:TargetDir)
  }
  $targetParent = Split-Path -Parent $script:TargetDir
  if (-not (Test-Path -LiteralPath $targetParent -PathType Container)) {
    New-Item -ItemType Directory -Path $targetParent -ErrorAction Stop | Out-Null
  }
  if (Test-Path -LiteralPath $script:TargetDir) {
    throw ('Target appeared before copy; refusing to overwrite: ' + $script:TargetDir)
  }
  $copyStdOut = Join-Path $logsDir '05-copy.stdout.log'
  $copyStdErr = Join-Path $logsDir '05-copy.stderr.log'
  $copyArgs = @(
    $script:UnpackedDir,
    $script:TargetDir,
    '/E',
    '/COPY:DAT',
    '/R:2',
    '/W:2',
    '/NP',
    '/NFL',
    '/NDL',
    '/NJH',
    '/NJS'
  )
  Write-Log ('Running: robocopy /E /COPY:DAT /R:2 /W:2 (source=' + $script:UnpackedDir + ', target=' + $script:TargetDir + ')')
  $copyResult = Invoke-External -FilePath $script:RobocopyExe -Arguments $copyArgs `
    -WorkingDirectory $script:ProjectRoot -EnvironmentOverrides @{} `
    -StdOutPath $copyStdOut -StdErrPath $copyStdErr
  Write-Log ('robocopy exit code: ' + $copyResult.ExitCode)
  if ($copyResult.ExitCode -lt 0 -or $copyResult.ExitCode -ge 8) {
    Show-OutputTail -Label 'copy stdout' -Text $copyResult.StdOut -Lines 30
    Show-OutputTail -Label 'copy stderr' -Text $copyResult.StdErr -Lines 30
    throw ('robocopy failed with exit code ' + $copyResult.ExitCode)
  }
  Assert-True (Test-Path -LiteralPath $script:TargetDir -PathType Container) ('Target directory missing after copy: ' + $script:TargetDir)
  $targetExe = Join-Path $script:TargetDir 'Evident.exe'
  $targetAsar = Join-Path $script:TargetDir 'resources\app.asar'
  Assert-FileNonEmpty -Path $targetExe -Label 'copied Evident.exe'
  Assert-FileNonEmpty -Path $targetAsar -Label 'copied resources/app.asar'
  if ((Get-Sha256 $targetAsar) -ne (Get-Sha256 $script:AppAsar)) {
    throw 'Copied app.asar hash does not match built app.asar.'
  }
  if ((Get-Sha256 $targetExe) -ne (Get-Sha256 (Join-Path $script:UnpackedDir 'Evident.exe'))) {
    throw 'Copied Evident.exe hash does not match built Evident.exe.'
  }
  $builtPlot = Join-Path $script:UnpackedDir 'resources\plot.py'
  if (Test-Path -LiteralPath $builtPlot -PathType Leaf) {
    $targetPlot = Join-Path $script:TargetDir 'resources\plot.py'
    Assert-FileNonEmpty -Path $targetPlot -Label 'copied resources/plot.py'
    if ((Get-Sha256 $targetPlot) -ne (Get-Sha256 $builtPlot)) {
      throw 'Copied resources/plot.py hash does not match built file.'
    }
  }
  Set-StageResult -Name 'copy' -Status 'PASS' -Detail ('fresh target populated by robocopy (exit ' + $copyResult.ExitCode + '); key file hashes verified')

  # Stage: cli-global
  $currentStage = 'cli-global'
  $globalDb = Join-Path $script:TempRoot 'cli-global\research.sqlite'
  $globalUserData = Join-Path $script:TempRoot 'cli-global\userdata'
  $globalLogDir = Join-Path $logsDir 'cli-global'
  $globalSignature = Invoke-CliSuite -Label 'global evident.cmd' -FilePath $script:GlobalCli -PrefixArguments @() `
    -DbPath $globalDb -UserDataDir $globalUserData -LogDir $globalLogDir
  Set-StageResult -Name 'cli-global' -Status 'PASS' -Detail ('version/project/budget/price/usage synthetic tests passed; EVIDENT_DB=' + $globalDb)

  # Stage: cli-packaged
  $currentStage = 'cli-packaged'
  $packagedDb = Join-Path $script:TempRoot 'cli-packaged\research.sqlite'
  $packagedUserData = Join-Path $script:TempRoot 'cli-packaged\userdata'
  $packagedLogDir = Join-Path $logsDir 'cli-packaged'
  $packagedSignature = Invoke-CliSuite -Label 'packaged app.asar CLI' -FilePath $script:NodeExe -PrefixArguments @($script:PackagedCli) `
    -DbPath $packagedDb -UserDataDir $packagedUserData -LogDir $packagedLogDir
  Set-StageResult -Name 'cli-packaged' -Status 'PASS' -Detail ('version/project/budget/price/usage synthetic tests passed; EVIDENT_DB=' + $packagedDb)

  # Stage: cli-compare
  $currentStage = 'cli-compare'
  Assert-True ([string]::Equals($globalSignature.Version, '1.0.0', [StringComparison]::Ordinal)) 'global CLI version is not 1.0.0.'
  Assert-True ([string]::Equals($packagedSignature.Version, '1.0.0', [StringComparison]::Ordinal)) 'packaged CLI version is not 1.0.0.'
  Assert-True ([string]::Equals($globalSignature.Version, $packagedSignature.Version, [StringComparison]::Ordinal)) ('global/packaged CLI version mismatch: ' + $globalSignature.Version + ' vs ' + $packagedSignature.Version)
  Assert-True ($globalSignature.CommandCount -eq $packagedSignature.CommandCount) ('global/packaged CLI commandCount mismatch: ' + $globalSignature.CommandCount + ' vs ' + $packagedSignature.CommandCount)
  Assert-True ([string]::Equals($globalSignature.CommandSignature, $packagedSignature.CommandSignature, [StringComparison]::Ordinal)) 'global/packaged CLI command definitions differ.'
  Set-StageResult -Name 'cli-compare' -Status 'PASS' -Detail ('versions match 1.0.0; identical command definitions count=' + $globalSignature.CommandCount)

  # Stage: shortcut
  $currentStage = 'shortcut'
  $beforeDetails = Get-ShortcutDetails -Path $script:ShortcutPath
  Assert-True ([IO.Path]::IsPathRooted($beforeDetails.TargetPath)) 'Desktop shortcut TargetPath became non-absolute.'
  $beforeNormalizedTarget = Resolve-NormalizedPath $beforeDetails.TargetPath
  Assert-True ([string]::Equals($beforeNormalizedTarget, $script:OldShortcutTarget, [StringComparison]::OrdinalIgnoreCase)) 'Desktop shortcut target changed after preflight; refusing to modify.'
  if (Test-Path -LiteralPath $script:BackupPath) {
    throw ('Shortcut backup already exists; refusing to overwrite: ' + $script:BackupPath)
  }
  $newExe = Join-Path $script:TargetDir 'Evident.exe'
  Assert-FileNonEmpty -Path $newExe -Label 'new Evident.exe'
  $shortcutOriginalHash = Get-Sha256 $script:ShortcutPath
  [IO.File]::Copy($script:ShortcutPath, $script:BackupPath, $false)
  $backupHash = Get-Sha256 $script:BackupPath
  if (-not [string]::Equals($backupHash, $shortcutOriginalHash, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Shortcut backup hash mismatch; shortcut was not updated.'
  }
  $backupDetails = Get-ShortcutDetails -Path $script:BackupPath
  $backupTarget = Resolve-NormalizedPath $backupDetails.TargetPath
  Assert-True ([string]::Equals($backupTarget, $script:OldShortcutTarget, [StringComparison]::OrdinalIgnoreCase)) 'Backup shortcut does not point to the old 0.9 target; shortcut was not updated.'
  Write-Log ('Backed up desktop shortcut: ' + $script:BackupPath)

  $updateFailure = $null
  try {
    $wsh = New-Object -ComObject WScript.Shell
    $shortcut = $wsh.CreateShortcut($script:ShortcutPath)
    $shortcut.TargetPath = $newExe
    $shortcut.WorkingDirectory = $script:TargetDir
    $shortcut.Save()
    $afterDetails = Get-ShortcutDetails -Path $script:ShortcutPath
    $afterTarget = Resolve-NormalizedPath $afterDetails.TargetPath
    $afterWorking = Resolve-NormalizedPath $afterDetails.WorkingDirectory
    if (-not [string]::Equals($afterTarget, (Resolve-NormalizedPath $newExe), [StringComparison]::OrdinalIgnoreCase)) {
      throw 'Shortcut TargetPath verification failed after save.'
    }
    if (-not [string]::Equals($afterWorking, (Resolve-NormalizedPath $script:TargetDir), [StringComparison]::OrdinalIgnoreCase)) {
      throw 'Shortcut WorkingDirectory verification failed after save.'
    }
  } catch {
    $updateFailure = $_
    try {
      [IO.File]::Copy($script:BackupPath, $script:ShortcutPath, $true)
      Write-Log -Message 'Shortcut update failed; original shortcut restored from backup.' -Level 'WARN'
    } catch {
      Write-Log -Message ('Shortcut rollback also failed: ' + $_.Exception.Message) -Level 'ERROR'
    }
    throw $updateFailure
  }
  $finalBackupDetails = Get-ShortcutDetails -Path $script:BackupPath
  $finalBackupTarget = Resolve-NormalizedPath $finalBackupDetails.TargetPath
  Assert-True ([string]::Equals($finalBackupTarget, $script:OldShortcutTarget, [StringComparison]::OrdinalIgnoreCase)) 'Shortcut backup target changed unexpectedly.'
  Set-StageResult -Name 'shortcut' -Status 'PASS' -Detail ('backup created and Evident.lnk updated to ' + $newExe)
} catch {
  $caughtError = $_
  $failed = $true
  $rawMessage = [string]$caughtError.Exception.Message
  $shortMessage = ($rawMessage -replace '\s+', ' ').Trim()
  if ($shortMessage.Length -gt 500) {
    $shortMessage = $shortMessage.Substring(0, 500) + '...'
  }
  try {
    Set-StageResult -Name $currentStage -Status 'FAIL' -Detail $shortMessage
  } catch {
    Write-Host ('[' + $currentStage + '] FAIL: ' + $shortMessage)
  }
  if ($null -ne $script:LogFile) {
    try {
      Add-Content -LiteralPath $script:LogFile -Value ('ERROR DETAIL:' + [Environment]::NewLine + ($caughtError | Out-String)) -Encoding UTF8
    } catch {
    }
  }
}

Write-Host ''
Write-Host '================ SUMMARY ================'
foreach ($stageName in $script:StageOrder) {
  $stageInfo = $script:Stages[$stageName]
  $statusText = [string]$stageInfo.Status
  $detailText = [string]$stageInfo.Detail
  if ($statusText -eq 'PENDING') {
    $statusText = 'SKIP'
    $detailText = 'not run (previous stage failed)'
  }
  $summaryLine = '[{0}] {1}: {2}' -f $statusText, $stageName, $detailText
  Write-Host $summaryLine
  if ($null -ne $script:LogFile) {
    try {
      Add-Content -LiteralPath $script:LogFile -Value $summaryLine -Encoding UTF8
    } catch {
    }
  }
}
if ($null -ne $script:TempRoot) {
  Write-Host ('TEMP_ROOT: ' + $script:TempRoot)
}
if ($null -ne $script:LogFile) {
  Write-Host ('LOG_FILE: ' + $script:LogFile)
}
if ($failed) {
  Write-Host 'RESULT: FAIL'
  exit 1
}
Write-Host 'RESULT: PASS'
exit 0
