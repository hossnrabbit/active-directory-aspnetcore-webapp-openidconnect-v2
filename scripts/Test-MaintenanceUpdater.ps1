$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Maintenance.Updater.ps1')

function Assert-Updater {
    param([bool] $Condition, [string] $Message)
    if (!$Condition) { throw $Message }
}
function Assert-UpdaterFailure {
    param([string] $Expected, [scriptblock] $Action)
    $message = $null
    try { & $Action | Out-Null } catch { $message = $_.Exception.Message }
    Assert-Updater ($null -ne $message -and $message -match $Expected) "Expected a failure matching '$Expected', got: $message"
}

$catalog = Get-MaintenanceCatalog
$root = Split-Path $PSScriptRoot -Parent
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('idweb-updater-' + [guid]::NewGuid())
$first, $second = $catalog.projects[0, 1]
$state = @{ apiFailure = $false; file = $first; versions = @() }
function Invoke-RestMethod {
    param($Uri, $TimeoutSec, $MaximumRedirection)
    if ($Uri -cnotmatch '^https://api\.nuget\.org/v3-flatcontainer/microsoft\.identity\.web[^/]*/index\.json$') { throw 'Unexpected network request.' }
    @{ versions = $state.versions }
}
function gh {
    $global:LASTEXITCODE = if ($state.apiFailure) { 1 } else { 0 }
    if ($state.apiFailure) { return }
    if ($args[-1] -like '*/files?*') {
        return ConvertTo-Json -InputObject @(@(@{ filename = 'README.md' }), @(@{ filename = $state.file })) -Depth 5 -Compress
    }
    return ConvertTo-Json -InputObject @(@(@{ number = 1; html_url = 'https://github.com/example/repo/pull/1' })) -Depth 5 -Compress
}

try {
    New-Item -ItemType Directory -Path (Join-Path $fixture 'scripts') -Force | Out-Null
    Copy-Item (Join-Path $PSScriptRoot 'maintenance-samples.json') (Join-Path $fixture 'scripts/maintenance-samples.json')
    foreach ($path in @($catalog.projects) + @($catalog.supportProjects)) {
        $destination = Join-Path $fixture $path
        New-Item -ItemType Directory -Path (Split-Path $destination -Parent) -Force | Out-Null
        $version = if ($path -ceq $second) { '9.2.0' } else { '9.0.0' }
        $text = [IO.File]::ReadAllText((Join-Path $root $path))
        [IO.File]::WriteAllText($destination, [regex]::Replace($text, '(Include="Microsoft\.Identity\.Web[^"]*"\s+Version=")[^"]+', "`${1}$version"))
    }
    $sample = ($first -replace '/[^/]+$', '') + '/Sample.cs'
    [IO.File]::WriteAllText((Join-Path $fixture $sample), "class Sample`r`n{`r`n    int A = 1;`r`n    int B = 1;`r`n}`r`n")
    git init --quiet $fixture
    git -C $fixture config core.autocrlf false
    git -C $fixture add .
    git -C $fixture -c user.name=Fixture -c user.email=fixture@example.invalid commit --quiet -m fixture
    if ($LASTEXITCODE -ne 0) { throw 'Cannot commit fixture.' }

    # Discovery
    $references = @(Get-MaintenanceReferences -RepositoryRoot $fixture)
    $state.versions = @('8.0.0', '9.0.0')
    Assert-Updater (!@(Get-MaintenanceCandidateVersions -References $references).Count) 'Current or newer references must be a no-op.'
    $state.versions = @('9.0.0', '9.10.0', '9.1.0', '10.0.0-preview.1')
    Assert-Updater ((@(Get-MaintenanceCandidateVersions -References $references) -join ',') -ceq '9.10.0,9.1.0') 'Only newer stable versions may be offered, latest first.'

    # Dependency plan
    $updates = @($references | Where-Object { $_.eligible -and $_.version -ceq '9.0.0' } | ForEach-Object { [pscustomobject]@{ project = $_.project; package = $_.package; version = '9.1.0' } })
    $accept = { param($proposed, $required = @(), $conflicts = @())
        Assert-MaintenanceDependencyPlan -Proposal ([pscustomobject]@{ updates = $proposed; required = $required }) -References $references -Version '9.1.0' -Conflicts $conflicts }
    $plan = & $accept $updates
    Assert-Updater (@($plan.updates | Where-Object project -CEQ $second).Count -eq 0) 'References newer than the target must not be downgraded.'
    Assert-UpdaterFailure 'exactly once' { & $accept @($updates | Select-Object -Skip 1) }
    Assert-UpdaterFailure 'exactly once' { & $accept ($updates + @([pscustomobject]@{ project = $second; package = 'Microsoft.Identity.Web'; version = '9.1.0' })) }
    Assert-UpdaterFailure 'exactly once' { & $accept ($updates + @([pscustomobject]@{ project = $first; package = 'Microsoft.Identity.Client'; version = '9.1.0' })) }
    $other = @($references | Where-Object { !$_.eligible })[0]
    $required = @([pscustomobject]@{ project = $other.project; package = $other.package; version = '99.0.0' })
    Assert-UpdaterFailure 'reported version conflict' { & $accept $updates $required }
    $conflict = @(Get-MaintenanceRestoreConflicts -Project $other.project -Output @("x.csproj : error NU1605: Warning As Error: Detected package downgrade: $($other.package) from 99.0.0 to $($other.version). Reference the package directly"))
    Assert-Updater ((& $accept $updates $required $conflict).required[0].from -ceq $other.version) 'A reported minimum on an existing reference must be accepted.'

    # Failure evidence
    $failure = @(Get-MaintenanceCompilerFailures -Project $first -RepositoryRoot '/repo' -Output @('/repo/a/B.cs(3,5): error CS0029: Cannot convert [/repo/a/a.csproj]', '/repo/a/B.cs(3,5): error CS0029: Cannot convert [/repo/a/a.csproj]'))
    Assert-Updater ($failure.Count -eq 1 -and $failure[0].file -ceq 'a/B.cs' -and $failure[0].line -eq 3) 'Compiler errors must be attributed to source once.'
    Assert-UpdaterFailure 'other than a source' { Get-MaintenanceCompilerFailures -Project $first -RepositoryRoot '/repo' -Output @('/repo/a/a.csproj : error NU1301: Unable to load the service index') }
    Assert-UpdaterFailure 'without a compiler error' { Get-MaintenanceCompilerFailures -Project $first -RepositoryRoot '/repo' -Output @('Killed') }
    $finding = { param($severity, $url = 'https://github.com/advisories/GHSA-1') [pscustomobject]@{ project = $first; package = 'P'; version = '1'; severity = $severity; url = $url } }
    Assert-Updater (!@(Compare-MaintenanceAdvisories -Base @(& $finding high) -Candidate @(& $finding high)).Count) 'A known advisory must not block.'
    Assert-Updater (@(Compare-MaintenanceAdvisories -Base @(& $finding moderate) -Candidate @(& $finding high)).Count -eq 1) 'A worsened advisory must block.'
    Assert-Updater (@(Compare-MaintenanceAdvisories -Base @(& $finding high) -Candidate @(& $finding low 'https://github.com/advisories/GHSA-2')).Count -eq 1) 'A new advisory must block.'

    # Overlapping pull requests
    Assert-Updater ((Find-MaintenanceOverlappingPullRequest -Repository example/repo -Projects @($first)) -ceq 'https://github.com/example/repo/pull/1') 'An overlap on a later file page must prevent a duplicate.'
    $state.file = 'unrelated/Other.csproj'
    Assert-Updater (!(Find-MaintenanceOverlappingPullRequest -Repository example/repo -Projects @($first))) 'An unrelated pull request must not block an update.'
    $state.apiFailure = $true
    Assert-UpdaterFailure 'Cannot inspect' { Find-MaintenanceOverlappingPullRequest -Repository example/repo -Projects @($first) }

    # Candidate edits and scope
    $reset = { git -C $fixture reset --quiet --hard; if ($LASTEXITCODE -ne 0) { throw 'Cannot reset fixture.' } }
    $edit = { param($path, $before, $after) @([pscustomobject]@{ path = $path; before = $before; after = $after }) }
    Set-MaintenanceCandidate -Plan $plan -Edits (& $edit $sample "{`n    int A = 1;" "{`n    int A = 2;") -RepositoryRoot $fixture
    Assert-Updater ([IO.File]::ReadAllText((Join-Path $fixture $sample)) -ceq "class Sample`r`n{`r`n    int A = 2;`r`n    int B = 1;`r`n}`r`n") 'Edits must keep the line endings of the file.'
    Push-Location $fixture
    try {
        $baseline = git rev-parse HEAD
        Assert-MaintenanceCandidateScope -Baseline $baseline -Projects @($plan.updates.project)
        $tree = Get-MaintenanceTree -RepositoryRoot $fixture
        & $reset
        Set-MaintenanceCandidate -Plan $plan -Edits (& $edit $sample 'A = 1' 'A = 2') -RepositoryRoot $fixture
        Assert-Updater ((Get-MaintenanceTree -RepositoryRoot $fixture) -ceq $tree) 'Replaying a candidate must produce the identical tree.'
        Add-Content -LiteralPath scripts/maintenance-samples.json -Value ' '
        Assert-UpdaterFailure 'Out-of-scope' { Assert-MaintenanceCandidateScope -Baseline $baseline -Projects @($plan.updates.project) }
        & $reset
        Assert-UpdaterFailure 'baseline' { Assert-MaintenanceCandidateScope -Baseline ('0' * 40) -Projects @($first) }
    } finally { Pop-Location }
    foreach ($case in @(
        @('exactly once', $sample, '= 1;', '= 2;'), @('exactly once', $sample, 'missing', 'x'), @('Empty edit', $sample, 'A = 1', 'A = 1'),
        @('outside', 'scripts/maintenance-samples.json', 'a', 'b'), @('outside', "../$sample", 'A = 1', 'A = 2'), @('outside', $first, 'a', 'b'),
        @('outside', (($second -replace '/[^/]+$', '') + '/Program.cs'), 'a', 'b'))) {
        Assert-UpdaterFailure $case[0] { Set-MaintenanceCandidate -Plan $plan -Edits (& $edit $case[1] $case[2] $case[3]) -RepositoryRoot $fixture }
        & $reset
    }

    # Model output is data
    Assert-Updater ((ConvertFrom-MaintenanceAgentOutput -Text "Done.`n``````json`n{`"a`":1}`n``````").a -eq 1) 'JSON must be found inside surrounding text.'
    Assert-UpdaterFailure 'No JSON' { ConvertFrom-MaintenanceAgentOutput -Text 'I could not do it.' }
    Assert-Updater ((ConvertTo-MaintenancePlainText "Fix`n<img src=x> @team [a](https://example.com) #1") -cnotmatch '[<>@#\[\]]|https?:') 'Model text must not carry markup, mentions or links.'
    'PASS: offline updater discovery, plan, evidence, overlap, edit and publication-scope checks.'
} finally {
    if (Test-Path -LiteralPath $fixture) { Remove-Item -LiteralPath $fixture -Recurse -Force }
}
