Set-StrictMode -Version Latest

function Get-MaintenanceCatalog {
    param([string] $RepositoryRoot = (Split-Path $PSScriptRoot -Parent))

    $catalog = Get-Content -LiteralPath (Join-Path $RepositoryRoot 'scripts/maintenance-samples.json') -Raw | ConvertFrom-Json
    if ($catalog.schemaVersion -ne 1) { throw 'Unsupported maintenance catalog schema.' }
    $known = @($catalog.projects) + @($catalog.supportProjects) + @($catalog.excludedProjects)
    if (@($known | Sort-Object -Unique).Count -ne $known.Count) { throw 'Catalog paths must be unique.' }
    foreach ($path in $known) {
        if ($path -match '(^/|\\|(^|/)\.\.(/|$)|:)' -or $path -notlike '*.csproj') { throw 'Invalid catalog path.' }
    }
    $actual = @(& git -C $RepositoryRoot ls-files '*.csproj')
    if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect tracked project inventory.' }
    if (@($actual | Where-Object { $_ -notin $known }).Count) { throw 'Uncataloged projects require maintainer review.' }
    foreach ($path in @($catalog.projects) + @($catalog.supportProjects)) {
        if (!(Test-Path -LiteralPath (Join-Path $RepositoryRoot $path))) { throw "Required project missing: $path" }
    }
    foreach ($path in $catalog.projects) {
        [xml] $project = Get-Content -LiteralPath (Join-Path $RepositoryRoot $path) -Raw
        if ($project.SelectNodes('//PackageReference[@Include="Microsoft.Identity.Client"]').Count) { throw 'Do not introduce a direct MSAL dependency into IdWeb samples.' }
        $references = @($project.SelectNodes('//PackageReference[starts-with(@Include,"Microsoft.Identity.Web")]'))
        if (!$references.Count) { throw "IdWeb dependency missing: $path" }
        foreach ($reference in $references) {
            if ($reference.Include -cnotin $catalog.packages -or $reference.Version -notmatch '^\d+\.\d+\.\d+$') { throw "Unsupported IdWeb package/reference: $path" }
        }
    }
    return $catalog
}

function Get-MaintenanceProjectAtCommit {
    param(
        [Parameter(Mandatory)][string] $Commit,
        [Parameter(Mandatory)][string] $Project,
        [string] $RepositoryRoot = (Split-Path $PSScriptRoot -Parent)
    )

    if ($Commit -cnotmatch '^[a-f0-9]{40}$' -or $Project -cnotin (Get-MaintenanceCatalog -RepositoryRoot $RepositoryRoot).projects) {
        throw 'An exact baseline commit and selected project path are required.'
    }
    $start = [Diagnostics.ProcessStartInfo]::new('git')
    $start.WorkingDirectory = $RepositoryRoot
    $start.RedirectStandardOutput = $true
    $start.UseShellExecute = $false
    $start.ArgumentList.Add('show')
    $start.ArgumentList.Add("${Commit}:$Project")
    $reader = [Diagnostics.Process]::Start($start)
    $bytes = [IO.MemoryStream]::new()
    try {
        $reader.StandardOutput.BaseStream.CopyTo($bytes)
        $reader.WaitForExit()
        if ($reader.ExitCode -ne 0) { throw 'SETUP_BLOCKED: cannot read the original project baseline.' }
        $bytes.Position = 0
        $document = [xml]::new()
        $document.Load($bytes)
        return $document
    } finally { $bytes.Dispose(); $reader.Dispose() }
}

function Get-MaintenanceEvidenceContext {
    param(
        [string] $BaseRef = 'origin/master',
        [string] $CandidateCommit = 'HEAD',
        [string] $RepositoryRoot = (Split-Path $PSScriptRoot -Parent)
    )

    $commits = @(& git -C $RepositoryRoot rev-list --reverse --first-parent "${BaseRef}..${CandidateCommit}")
    if ($LASTEXITCODE -ne 0) {
        throw 'SETUP_BLOCKED: cannot identify the original update commit; full branch history is required.'
    }
    if (!$commits.Count) {
        $head = & git -C $RepositoryRoot rev-parse --verify $CandidateCommit
        if ($LASTEXITCODE -ne 0 -or $head -cnotmatch '^[a-f0-9]{40}$') { throw 'SETUP_BLOCKED: trusted setup commit is missing.' }
        & git -C $RepositoryRoot merge-base --is-ancestor $head $BaseRef
        if ($LASTEXITCODE -ne 0) { throw 'SETUP_BLOCKED: setup is not on the trusted default branch.' }
        return [ordered]@{ anchor = $head; baseline = $head }
    }
    $anchor = $commits[0]
    $baseline = & git -C $RepositoryRoot rev-parse --verify "${anchor}^"
    if ($LASTEXITCODE -ne 0 -or $baseline -cnotmatch '^[a-f0-9]{40}$') { throw 'SETUP_BLOCKED: original update baseline is missing.' }
    & git -C $RepositoryRoot merge-base --is-ancestor $baseline $BaseRef
    if ($LASTEXITCODE -ne 0) { throw 'SETUP_BLOCKED: original baseline is not an ancestor of the trusted default branch.' }
    [ordered]@{ anchor = $anchor; baseline = $baseline }
}

function Test-MaintenanceEvidenceProducer {
    param(
        [Parameter(Mandatory)] $Run,
        [Parameter(Mandatory)][string] $Anchor,
        [Parameter(Mandatory)][string] $BaselineCommit,
        [string] $BaseRef = 'origin/master',
        [string] $RepositoryRoot = (Split-Path $PSScriptRoot -Parent)
    )

    foreach ($field in @('repository', 'head_repository', 'actor', 'path', 'event', 'head_sha')) {
        if (!$Run.PSObject.Properties[$field]) { throw 'SETUP_BLOCKED: evidence producer metadata is incomplete.' }
    }
    $destination = 'hossnrabbit/active-directory-aspnetcore-webapp-openidconnect-v2'
    $setup = $Run.path -ceq '.github/workflows/copilot-setup-steps.yml' -and
        $Run.event -cin @('push', 'pull_request', 'workflow_dispatch') -and $Run.actor.login -ceq 'hossnrabbit'
    $native = $Run.path -cin @('dynamic/copilot-swe-agent/copilot', 'dynamic/agents/copilot-pull-request-reviewer') -and
        $Run.event -ceq 'dynamic' -and $Run.actor.login -ceq 'Copilot'
    if ($Run.repository.full_name -cne $destination -or $Run.head_repository.full_name -cne $destination -or
        (!$setup -and !$native) -or $Run.head_sha -cnotmatch '^[a-f0-9]{40}$') {
        throw 'SETUP_BLOCKED: original evidence was not produced by an authorized same-repository setup workflow.'
    }
    & git -C $RepositoryRoot merge-base --is-ancestor $Run.head_sha HEAD
    if ($LASTEXITCODE -ne 0) { throw 'SETUP_BLOCKED: evidence producer revision is not an ancestor of this candidate.' }
    $context = Get-MaintenanceEvidenceContext -BaseRef $BaseRef -CandidateCommit $Run.head_sha -RepositoryRoot $RepositoryRoot
    if ($context.anchor -cne $Anchor -or $context.baseline -cne $BaselineCommit) {
        throw 'SETUP_BLOCKED: evidence producer belongs to another original update.'
    }
}

function Get-MaintenanceLegacyEvidenceProducer {
    param(
        [Parameter(Mandatory)] $Cache,
        [Parameter(Mandatory)][array] $Runs,
        [Parameter(Mandatory)][int] $PullRequestNumber,
        [Parameter(Mandatory)][string] $Branch,
        [Parameter(Mandatory)][string] $Anchor,
        [Parameter(Mandatory)][string] $BaselineCommit,
        [string] $BaseRef = 'origin/master',
        [string] $RepositoryRoot = (Split-Path $PSScriptRoot -Parent)
    )

    $created = [DateTimeOffset]::Parse($Cache.created_at)
    if ($Cache.ref -cne "refs/heads/$Branch" -and $Cache.ref -cne "refs/pull/$PullRequestNumber/merge") {
        throw 'SETUP_BLOCKED: legacy cache belongs to another branch or PR.'
    }
    $producers = @($Runs | Where-Object {
        $_.head_branch -ceq $Branch -and
        $_.path -cin @('.github/workflows/copilot-setup-steps.yml', 'dynamic/copilot-swe-agent/copilot', 'dynamic/agents/copilot-pull-request-reviewer') -and
        [DateTimeOffset]::Parse($_.created_at) -le $created -and [DateTimeOffset]::Parse($_.updated_at) -ge $created -and
        @($_.pull_requests | Where-Object number -eq $PullRequestNumber).Count -eq 1
    })
    if ($producers.Count -ne 1) {
        throw 'SETUP_BLOCKED: legacy cache has no uniquely identified producer tied to this PR; do not promote ambiguous evidence.'
    }
    Test-MaintenanceEvidenceProducer -Run $producers[0] -Anchor $Anchor -BaselineCommit $BaselineCommit -BaseRef $BaseRef -RepositoryRoot $RepositoryRoot
    $producers[0]
}

function Test-MaintenanceOriginalBaseline {
    param(
        [Parameter(Mandatory)][string] $CoordinatedManifest,
        [Parameter(Mandatory)][string] $BaselineCommit,
        [switch] $ValidateLegacyDiscovery,
        [string] $RepositoryRoot = (Split-Path $PSScriptRoot -Parent)
    )

    $evidence = Get-Content -LiteralPath $CoordinatedManifest -Raw | ConvertFrom-Json
    if ($ValidateLegacyDiscovery) {
        if ($BaselineCommit -cnotmatch '^[a-f0-9]{40}$' -or !$evidence.PSObject.Properties['discoveredAtUtc']) {
            throw 'SETUP_BLOCKED: legacy evidence has no verifiable original baseline timestamp.'
        }
        $baselineTime = & git -C $RepositoryRoot show -s --format=%ct $BaselineCommit
        if ($LASTEXITCODE -ne 0 -or [DateTimeOffset]::Parse($evidence.discoveredAtUtc) -lt [DateTimeOffset]::FromUnixTimeSeconds([long]$baselineTime)) {
            throw 'SETUP_BLOCKED: legacy evidence predates the immutable original baseline.'
        }
    }
    foreach ($entry in @($evidence.packages | Where-Object selected)) {
        $packageEvidence = Get-Content -LiteralPath $entry.manifestPath -Raw | ConvertFrom-Json
        foreach ($sample in $packageEvidence.samples) {
            $original = Get-MaintenanceProjectAtCommit -Commit $BaselineCommit -Project $sample.project -RepositoryRoot $RepositoryRoot
            $references = @($original.SelectNodes('//PackageReference') | ForEach-Object { [ordered]@{ package = $_.Include; version = $_.Version } } | Sort-Object { $_.package })
            $recorded = @($sample.references | Sort-Object { $_.package })
            $package = $original.SelectSingleNode("//PackageReference[@Include='$($entry.package)']")
            if (!$package -or $sample.originalVersion -cne $package.Version -or
                ($references | ConvertTo-Json -Compress) -cne ($recorded | ConvertTo-Json -Compress)) {
                throw 'SETUP_BLOCKED: restored evidence does not match the immutable original project references/version.'
            }
        }
    }
}

function Get-MaintenanceEvidenceKey {
    param(
        [Parameter(Mandatory)][string] $Branch,
        [Parameter(Mandatory)][string] $BaselineCommit,
        [string] $RepositoryRoot = (Split-Path $PSScriptRoot -Parent)
    )

    if ($Branch -eq 'HEAD' -or $BaselineCommit -cnotmatch '^[a-f0-9]{40}$') { throw 'An identified branch and exact trusted baseline commit are required.' }
    $catalog = Get-MaintenanceCatalog -RepositoryRoot $RepositoryRoot
    $catalogHash = (Get-FileHash -LiteralPath (Join-Path $RepositoryRoot 'scripts/maintenance-samples.json') -Algorithm SHA256).Hash
    $identity = @($Branch, "catalog=$catalogHash") + @(foreach ($path in @($catalog.projects | Sort-Object)) {
        $blob = & git -C $RepositoryRoot rev-parse --verify "${BaselineCommit}:$path"
        if ($LASTEXITCODE -ne 0 -or $blob -cnotmatch '^[a-f0-9]{40}$') { throw "Cannot identify trusted baseline file: $path" }
        "$path=$blob"
    })
    $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes(($identity -join "`n")))).ToLowerInvariant()
    return "idweb-original-v2-$hash"
}

function Get-MaintenanceSelection {
    param(
        [Parameter(Mandatory)][string] $Package,
        [Parameter(Mandatory)][string] $TargetVersion,
        [string] $RepositoryRoot = (Split-Path $PSScriptRoot -Parent)
    )

    $catalog = Get-MaintenanceCatalog -RepositoryRoot $RepositoryRoot
    if ($Package -cnotin $catalog.packages) { throw 'Only cataloged direct IdWeb packages are supported; MSAL releases are not IdWeb releases.' }
    if ($TargetVersion -notmatch '^\d+\.\d+\.\d+$') { throw 'An exact three-part stable version is required.' }
    foreach ($path in $catalog.projects) {
        [xml] $project = Get-Content -LiteralPath (Join-Path $RepositoryRoot $path) -Raw
        $matches = @($project.SelectNodes('//PackageReference') | Where-Object { $_.Include -ceq $Package })
        if ($matches.Count -gt 1) { throw "Duplicate package reference: $path" }
        if (!$matches.Count) { continue }
        $original = $matches[0].Version
        $status = if ([version]$original -gt [version]$TargetVersion) { 'newer' } elseif ($original -ceq $TargetVersion) { 'current' } else { 'update' }
        [ordered]@{
            project = $path
            originalVersion = $original
            targetVersion = $TargetVersion
            status = $status
            frameworks = @($project.SelectNodes('//TargetFramework | //TargetFrameworks') | ForEach-Object InnerText)
            references = @($project.SelectNodes('//PackageReference') | ForEach-Object { [ordered]@{ package = $_.Include; version = $_.Version } })
        }
    }
}