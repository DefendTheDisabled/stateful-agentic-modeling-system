# Model-free owned fixtures for the S04 read-only release checker. No production paths or processes.
param([Parameter(Mandatory)][string]$Root, [Parameter(Mandatory)][string]$Checker, [Parameter(Mandatory)][string]$Image)
$ErrorActionPreference = 'Stop'
$Image = [IO.Path]::GetFullPath($Image)
. $Checker
$generation = Join-Path $Root 'packet with spaces'; $confusable = $generation + 'x'
[void][IO.Directory]::CreateDirectory($generation); [void][IO.Directory]::CreateDirectory($confusable)
$file = Join-Path $generation 'fixture.txt'; [IO.File]::WriteAllText($file, 'unique synthetic bytes')
$before = [IO.File]::ReadAllBytes($file); $passed = 0
function Assert-S04($Condition, [string]$Name) { if (!$Condition) { throw "S04 assertion failed: $Name" }; $script:passed++ }
$created = '2026-11-09T00:00:00.0000000+00:00'
function Decision($Processes = @()) { Get-S04ReleaseDecision $generation 987654321 $created @($Processes) }
$positive = Decision
Assert-S04 ($positive.decision -eq 'eligible_for_deletion' -and $positive.deletionStillRequired) 'empty ordinary root is only eligible, not released'
$fake = @{ ProcessId = 33111; CreationDate = [datetime]::UtcNow; ExecutablePath = $Image; CommandLine = ('bun "' + $generation + '\src\supervisor-main.ts"') }
Assert-S04 ((Decision @($fake)).decision -eq 'keep') 'packet path in argv blocks even with image elsewhere'
$fake.CommandLine = 'bun "' + $confusable + '\src\supervisor-main.ts"'
Assert-S04 ((Decision @($fake)).decision -eq 'eligible_for_deletion') 'confusable path prefix does not block'
$fake.ExecutablePath = Join-Path $generation 'bun.exe'
Assert-S04 ((Decision @($fake)).decision -eq 'keep') 'runtime image under root blocks'
$caller = @{ ProcessId = $PID; CreationDate = [datetime]::UtcNow; ExecutablePath = (Get-Process -Id $PID).Path;
    CommandLine = ('pwsh caller.ps1 -LatentEntry "' + $generation + '\later.ps1"') }
Assert-S04 ((Decision @($caller)).decision -eq 'keep') 'an in-process caller naming the target but not the checker is not exempt'
$old = @{ ProcessId = 987654321; CreationDate = [DateTimeOffset]::Parse($created).UtcDateTime; ExecutablePath = $Image; CommandLine = 'bun unrelated-service.ts' }
Assert-S04 ((Decision @($old)).decision -eq 'keep') 'live old service blocks despite unrelated argv'
$old.CreationDate = [DateTimeOffset]::Parse($created).AddTicks(1).UtcDateTime
Assert-S04 ((Decision @($old)).decision -eq 'keep') 'CIM sub-microsecond truncation cannot release a live old service'
$old.CreationDate = [DateTimeOffset]::Parse($created).AddMinutes(1).UtcDateTime
Assert-S04 ((Decision @($old)).decision -eq 'eligible_for_deletion') 'reused PID with different creation time is not the old service'
$coarse = Get-S04ReleaseDecision $generation 987654321 '2026-11-09T00:00:00.123+00:00' @(@{ ProcessId = 987654321;
    CreationDate = [DateTimeOffset]::Parse('2026-11-09T00:00:00.1234560+00:00').UtcDateTime; ExecutablePath = $Image; CommandLine = 'bun unrelated-service.ts' })
Assert-S04 ($coarse.decision -eq 'keep') 'millisecond creation record cannot release a live old service'
$unknown = @{ ProcessId = 33112; Name = 'bun.exe'; CreationDate = $null; ExecutablePath = $null; CommandLine = $null }
Assert-S04 ((Decision @($unknown)).decision -eq 'keep') 'incomplete process census retains'
$unknown.Name = 'svchost.exe'
$ignored = Decision @($unknown)
Assert-S04 ($ignored.decision -eq 'eligible_for_deletion' -and $ignored.unreadableIgnored -eq 1) 'unreadable unrelated OS service is counted, not a permanent hold'
[IO.File]::WriteAllText((Join-Path $generation 'fixture-native.exe'), 'synthetic, never executable')
$unknown.Name = 'fixture-native.exe'
Assert-S04 ((Decision @($unknown)).decision -eq 'keep') 'unreadable image matching an executable in the target retains'
$locked = [IO.File]::Open($file, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
try { Assert-S04 ((Decision).decision -eq 'keep') 'confusable readable but no-delete-sharing file retains' } finally { $locked.Dispose() }
[IO.File]::SetAttributes($file, [IO.FileAttributes]::ReadOnly)
try { Assert-S04 ((Decision).decision -eq 'keep') 'read-only file retains' } finally { [IO.File]::SetAttributes($file, [IO.FileAttributes]::Normal) }

$entry = Join-Path $generation 'hold.ts'; [IO.File]::WriteAllText($entry, 'await Bun.sleep(60000);')
$child = Start-Process -FilePath $Image -ArgumentList @('--no-env-file', '--no-install', ('"' + $entry + '"')) -PassThru -WindowStyle Hidden
$ownedPid = $child.Id
$start = $child.StartTime.ToUniversalTime()
$observedTicks = $null
try {
    $actual = Get-CimInstance Win32_Process -Filter "ProcessId=$($child.Id)"
    if (!$actual -or [Math]::Abs(([DateTimeOffset]$actual.CreationDate).UtcTicks - $start.Ticks) -ge 10 -or $actual.ExecutablePath -ne $Image) { throw 'Owned child identity mismatch' }
    $observedTicks = ([DateTimeOffset]$actual.CreationDate).UtcTicks
    Assert-S04 ((Decision @($actual)).decision -eq 'keep') 'real Bun fixture argv retains packet'
} finally {
    if (!$child.HasExited) {
        $actual = Get-CimInstance Win32_Process -Filter "ProcessId=$($child.Id)"
        if (!$actual -or !$observedTicks -or ([DateTimeOffset]$actual.CreationDate).UtcTicks -ne $observedTicks -or $actual.ExecutablePath -ne $Image) { throw 'Refusing unproved fixture kill' }
        $child.Kill(); $child.WaitForExit()
    }
    $child.Dispose()
}
Assert-S04 (([Convert]::ToHexString([IO.File]::ReadAllBytes($file))) -eq [Convert]::ToHexString($before)) 'checker changes no file bytes'
$cli = & pwsh -NoProfile -NonInteractive -File $Checker -Directory $generation -ServiceProcessId $ownedPid -ServiceCreationTime ([DateTimeOffset]::new($start).ToString('o'))
$exit = $LASTEXITCODE; $actualDecision = $cli | ConvertFrom-Json
Assert-S04 ($exit -eq 0 -and $actualDecision.decision -eq 'eligible_for_deletion' -and $actualDecision.observerExcluded) 'real full-host census can qualify an owned empty dependency tree; observer target operand is not a dependency'
$insideChecker = Join-Path $generation 'checker.ps1'; [IO.File]::Copy($Checker, $insideChecker)
$inside = & pwsh -NoProfile -NonInteractive -File $insideChecker -Directory $generation -ServiceProcessId $ownedPid -ServiceCreationTime ([DateTimeOffset]::new($start).ToString('o'))
$insideExit = $LASTEXITCODE; $insideDecision = $inside | ConvertFrom-Json
Assert-S04 ($insideExit -eq 1 -and $insideDecision.decision -eq 'keep') 'observer exemption never ignores its own script inside the target'
@{ passed = $passed; scope = 'owned model-free release fixtures'; deletionPerformedByChecker = $false } | ConvertTo-Json -Compress
