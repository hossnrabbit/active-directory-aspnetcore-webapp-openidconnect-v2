Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'Maintenance.Common.ps1')

$MaintenanceSeverity = @{ low = 1; moderate = 2; high = 3; critical = 4 }

function Get-MaintenanceReferences {
    param([string] $RepositoryRoot = (Split-Path $PSScriptRoot -Parent))

    $catalog = Get-MaintenanceCatalog -RepositoryRoot $RepositoryRoot
    $ignored = @($catalog.projects) + @($catalog.excludedProjects)
    foreach ($path in @(& git -C $RepositoryRoot ls-files '*.csproj' '*.props' '*.targets' '*packages.config' '*packages.lock.json')) {
        if ($path -like '*packages.lock.json') { throw "Lockfile updates are not supported yet: $path" }
        if ($path -cin $ignored) { continue }
        if ((Get-Content -LiteralPath (Join-Path $RepositoryRoot $path) -Raw) -match '"Microsoft\.Identity\.(Web|Client)[."]') {
            throw "MSAL or IdWeb is referenced outside the catalog: $path"
        }
    }
    foreach ($path in $catalog.projects) {
        [xml] $project = Get-Content -LiteralPath (Join-Path $RepositoryRoot $path) -Raw
        foreach ($reference in $project.SelectNodes('//PackageReference')) {
            if ($reference.Include -match '^Microsoft\.Identity\.(Web|Client)(\.|$)' -and $reference.Include -cnotin $catalog.packages) {
                throw "MSAL or IdWeb package missing from the catalog: $($reference.Include) in $path"
            }
            [pscustomobject]@{
                project = $path
                package = $reference.Include
                version = $reference.Version
                eligible = $reference.Include -cin $catalog.packages
            }
        }
    }
}

function Get-MaintenanceCandidateVersions {
    param([Parameter(Mandatory)][object[]] $References)

    $eligible = @($References | Where-Object eligible)
    $common = $null
    foreach ($package in @($eligible.package | Sort-Object -Unique)) {
        $index = Invoke-RestMethod -Uri "https://api.nuget.org/v3-flatcontainer/$($package.ToLowerInvariant())/index.json" -TimeoutSec 30 -MaximumRedirection 0
        $stable = @($index.versions | Where-Object { $_ -is [string] -and $_ -cmatch '^\d+\.\d+\.\d+$' })
        if (!$stable.Count) { throw "No stable NuGet version found for $package." }
        $common = if ($null -eq $common) { $stable } else { @($common | Where-Object { $_ -cin $stable }) }
    }
    if (!@($common).Count) { throw 'The used IdWeb packages share no stable version.' }
    $oldest = @($eligible.version | Sort-Object { [version] $_ })[0]
    @($common | Where-Object { [version] $_ -gt [version] $oldest } | Sort-Object { [version] $_ } -Descending)
}

function Get-MaintenancePackageCommit {
    param([Parameter(Mandatory)][string] $Nuspec, [Parameter(Mandatory)][string] $Package, [Parameter(Mandatory)][string] $Version)

    [xml] $document = $Nuspec
    $metadata = $document.package.metadata
    $repository = $metadata.SelectSingleNode('*[local-name()="repository"]')
    if ($metadata.id -cne $Package -or $metadata.version -cne $Version) { throw "Package identity mismatch: $Package $Version" }
    if ($null -eq $repository -or
        $repository.GetAttribute('url') -notmatch '^https://github\.com/AzureAD/microsoft-identity-web(\.git)?/?$' -or
        $repository.GetAttribute('commit') -cnotmatch '^[a-f0-9]{40}$') { throw "No official source commit recorded: $Package $Version" }
    $repository.GetAttribute('commit')
}

function Confirm-MaintenanceRelease {
    param([Parameter(Mandatory)][string] $Version, [Parameter(Mandatory)][string[]] $Packages)

    $raw = & gh api "repos/AzureAD/microsoft-identity-web/releases/tags/$Version"
    if ($LASTEXITCODE -ne 0) { throw "No official GitHub release: $Version" }
    $release = ($raw -join "`n") | ConvertFrom-Json
    if ($release.draft -or $release.prerelease) { throw "Not a stable GitHub release: $Version" }
    $directory = Join-Path ([IO.Path]::GetTempPath()) ('idweb-release-' + [guid]::NewGuid())
    New-Item -ItemType Directory -Path $directory | Out-Null
    try {
        $verified = @(foreach ($package in $Packages) {
            $id = $package.ToLowerInvariant()
            $leaf = Invoke-RestMethod -Uri "https://api.nuget.org/v3/registration5-semver1/$id/$Version.json" -TimeoutSec 30 -MaximumRedirection 0
            if ($leaf.listed -ne $true) { throw "Unlisted package: $package $Version" }
            if ($leaf.catalogEntry -notlike 'https://api.nuget.org/v3/catalog0/*') { throw 'Unexpected NuGet catalog location.' }
            $entry = Invoke-RestMethod -Uri $leaf.catalogEntry -TimeoutSec 30 -MaximumRedirection 0
            if ($entry.PSObject.Properties['deprecation']) { throw "Deprecated package: $package $Version" }
            $file = Join-Path $directory "$id.nupkg"
            Invoke-WebRequest -Uri "https://api.nuget.org/v3-flatcontainer/$id/$Version/$id.$Version.nupkg" -OutFile $file -TimeoutSec 120 -MaximumRedirection 0 | Out-Null
            $hash = [Convert]::ToBase64String([Security.Cryptography.SHA512]::HashData([IO.File]::ReadAllBytes($file)))
            if ($entry.packageHashAlgorithm -cne 'SHA512' -or $entry.packageHash -cne $hash) { throw "Package hash mismatch: $package $Version" }
            $zip = [IO.Compression.ZipFile]::OpenRead($file)
            try {
                $nuspec = @($zip.Entries | Where-Object { $_.FullName -ceq "$package.nuspec" })
                if ($nuspec.Count -ne 1) { throw "Invalid package archive: $package $Version" }
                $reader = [IO.StreamReader]::new($nuspec[0].Open())
                try { $commit = Get-MaintenancePackageCommit -Nuspec $reader.ReadToEnd() -Package $package -Version $Version } finally { $reader.Dispose() }
            } finally { $zip.Dispose() }
            [pscustomobject]@{ package = $package; commit = $commit; sha512 = $hash }
        })
    } finally { Remove-Item -LiteralPath $directory -Recurse -Force }
    $commits = @($verified.commit | Sort-Object -Unique)
    if ($commits.Count -ne 1) { throw "Packages were built from different commits: $Version" }
    [pscustomobject]@{ version = $Version; commit = $commits[0]; url = $release.html_url; packages = $verified }
}

function Assert-MaintenanceDependencyPlan {
    param(
        [Parameter(Mandatory)] $Proposal,
        [Parameter(Mandatory)][object[]] $References,
        [Parameter(Mandatory)][string] $Version,
        [AllowEmptyCollection()][object[]] $Conflicts = @()
    )

    $key = { '{0}|{1}|{2}' -f $_.project, $_.package, $_.version }
    $expected = @($References | Where-Object { $_.eligible -and [version] $_.version -lt [version] $Version } |
        ForEach-Object { [pscustomobject]@{ project = $_.project; package = $_.package; from = $_.version; version = $Version } })
    $proposed = @($Proposal.updates | ForEach-Object $key | Sort-Object)
    if (!$expected.Count -or ($proposed -join "`n") -cne (@($expected | ForEach-Object $key | Sort-Object) -join "`n")) {
        throw 'The plan must update every older MSAL/IdWeb reference to the verified version exactly once, and nothing else.'
    }
    $required = @(foreach ($update in @($Proposal.required)) {
        $current = @($References | Where-Object { !$_.eligible -and $_.project -ceq $update.project -and $_.package -ceq $update.package })
        $conflict = @($Conflicts | Where-Object { $_.project -ceq $update.project -and $_.package -ceq $update.package -and $_.minimum -ceq $update.version })
        if ($current.Count -ne 1 -or !$conflict.Count) { throw 'Required dependency changes must match a reported version conflict on an existing reference.' }
        [pscustomobject]@{ project = $update.project; package = $update.package; from = $current[0].version; version = $update.version }
    })
    if (@($required | ForEach-Object $key | Sort-Object -Unique).Count -ne $required.Count) { throw 'Duplicate required dependency change.' }
    [pscustomobject]@{ updates = $expected; required = $required }
}

function Get-MaintenanceRestoreConflicts {
    param([Parameter(Mandatory)][AllowEmptyString()][AllowEmptyCollection()][string[]] $Output, [Parameter(Mandatory)][string] $Project)

    @(foreach ($line in $Output) {
        if ($line -match 'NU1605: .*?Detected package downgrade: (?<package>\S+) from (?<minimum>\d[\w.-]*) to (?<current>\d[\w-]*(\.[\w-]+)*)') {
            [pscustomobject]@{ project = $Project; package = $Matches.package; minimum = $Matches.minimum; current = $Matches.current }
        }
    }) | Sort-Object project, package, minimum -Unique
}

function Get-MaintenanceCompilerFailures {
    param(
        [Parameter(Mandatory)][AllowEmptyString()][AllowEmptyCollection()][string[]] $Output,
        [Parameter(Mandatory)][string] $Project,
        [Parameter(Mandatory)][string] $RepositoryRoot
    )

    $root = $RepositoryRoot.Replace('\', '/').TrimEnd('/') + '/'
    $failures = @(foreach ($line in $Output) {
        if ($line -notmatch ': error ') { continue }
        if ($line -notmatch '^\s*(?<file>.+?)\((?<line>\d+),\d+\): error (?<code>(CS|RZ)\d+): (?<message>.+?) \[[^\]]+\]\s*$') {
            throw "Build stopped for a reason other than a source incompatibility: $($line.Trim())"
        }
        $file = $Matches.file.Replace('\', '/')
        if (!$file.StartsWith($root, [StringComparison]::Ordinal)) { throw "Compiler error outside the repository: $file" }
        [pscustomobject]@{ project = $Project; file = $file.Substring($root.Length); line = [int] $Matches.line; code = $Matches.code; message = $Matches.message }
    })
    if (!$failures.Count) { throw "Build failed without a compiler error: $Project" }
    @($failures | Sort-Object file, line, code, message -Unique)
}

function Get-MaintenanceTestFailures {
    param([Parameter(Mandatory)][string] $ResultsDirectory)

    foreach ($file in Get-ChildItem -LiteralPath $ResultsDirectory -Filter '*.trx' | Sort-Object Name) {
        [xml] $trx = Get-Content -LiteralPath $file.FullName -Raw
        foreach ($result in $trx.SelectNodes('//*[local-name()="UnitTestResult" and @outcome="Failed"]')) {
            $message = $result.SelectSingleNode('.//*[local-name()="ErrorInfo"]/*[local-name()="Message"]')
            $stack = $result.SelectSingleNode('.//*[local-name()="ErrorInfo"]/*[local-name()="StackTrace"]')
            $text = { param($node, $length) if ($null -eq $node) { '' } else { $node.InnerText.Substring(0, [Math]::Min($length, $node.InnerText.Length)) } }
            [pscustomobject]@{
                scenario = $file.BaseName
                test = $result.GetAttribute('testName')
                message = & $text $message 2000
                stack = & $text $stack 4000
            }
        }
    }
}

function Get-MaintenanceAdvisories {
    param([Parameter(Mandatory)][string] $RepositoryRoot, [Parameter(Mandatory)][string[]] $Projects)

    foreach ($path in $Projects) {
        $raw = @(& dotnet list (Join-Path $RepositoryRoot $path) package --vulnerable --include-transitive --format json)
        if ($LASTEXITCODE -ne 0) { throw "Advisory check failed: $path" }
        $report = ($raw -join "`n") | ConvertFrom-Json
        $problems = $report.PSObject.Properties['problems']
        if ($problems -and @($problems.Value).Count) { throw "Advisory evidence is incomplete: $path" }
        if (!@($report.sources | Where-Object { $_ -like 'https://api.nuget.org/*' }).Count -or @($report.projects).Count -ne 1) { throw "Advisory evidence is missing: $path" }
        $frameworks = $report.projects[0].PSObject.Properties['frameworks']
        if (!$frameworks) { continue }
        foreach ($framework in $frameworks.Value) {
            foreach ($group in @('topLevelPackages', 'transitivePackages')) {
                $packages = $framework.PSObject.Properties[$group]
                if (!$packages) { continue }
                foreach ($package in $packages.Value) {
                    foreach ($finding in @($package.vulnerabilities)) {
                        $severity = ([string] $finding.severity).ToLowerInvariant()
                        if (!$MaintenanceSeverity.ContainsKey($severity) -or [string]::IsNullOrWhiteSpace($finding.advisoryurl)) { throw "Unreadable advisory: $path" }
                        [pscustomobject]@{ project = $path; package = $package.id; version = $package.resolvedVersion; severity = $severity; url = $finding.advisoryurl }
                    }
                }
            }
        }
    }
}

function Compare-MaintenanceAdvisories {
    param([AllowEmptyCollection()][object[]] $Base = @(), [AllowEmptyCollection()][object[]] $Candidate = @())

    $known = @{}
    foreach ($finding in $Base) {
        $key = '{0}|{1}|{2}' -f $finding.project, $finding.package, $finding.url
        $known[$key] = [Math]::Max([int] $known[$key], $MaintenanceSeverity[$finding.severity])
    }
    @($Candidate | Where-Object {
        $key = '{0}|{1}|{2}' -f $_.project, $_.package, $_.url
        !$known.ContainsKey($key) -or $MaintenanceSeverity[$_.severity] -gt $known[$key]
    })
}

function Get-MaintenanceEditablePaths {
    param([Parameter(Mandatory)][string[]] $Projects, [string] $RepositoryRoot = (Split-Path $PSScriptRoot -Parent))

    $directories = @($Projects | ForEach-Object { ($_ -replace '/[^/]+$', '') + '/' } | Sort-Object -Unique)
    @(& git -C $RepositoryRoot -c core.quotepath=false ls-files '*.cs' '*.cshtml' | Where-Object {
        $path = $_
        @($directories | Where-Object { $path.StartsWith($_, [StringComparison]::Ordinal) }).Count
    })
}

function Update-MaintenanceText {
    param([Parameter(Mandatory)][string] $Path, [Parameter(Mandatory)][scriptblock] $Transform)

    $bytes = [IO.File]::ReadAllBytes($Path)
    $bom = $bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF
    $encoding = [Text.UTF8Encoding]::new($bom, $true)
    $text = $encoding.GetString($bytes, $(if ($bom) { 3 } else { 0 }), $bytes.Length - $(if ($bom) { 3 } else { 0 }))
    [IO.File]::WriteAllText($Path, (& $Transform $text), $encoding)
}

function Set-MaintenanceCandidate {
    param(
        [Parameter(Mandatory)] $Plan,
        [AllowEmptyCollection()][object[]] $Edits = @(),
        [string] $RepositoryRoot = (Split-Path $PSScriptRoot -Parent)
    )

    foreach ($update in @($Plan.updates) + @($Plan.required)) {
        $pattern = '(?<=<PackageReference\s[^>]*\bInclude="{0}"[^>]*\bVersion="){1}(?=")' -f [regex]::Escape($update.package), [regex]::Escape($update.from)
        Update-MaintenanceText -Path (Join-Path $RepositoryRoot $update.project) -Transform {
            param($text)
            if ([regex]::Matches($text, $pattern).Count -ne 1) { throw "Cannot update $($update.package) in $($update.project)." }
            [regex]::Replace($text, $pattern, $update.version)
        }
    }
    if (!$Edits.Count) { return }
    $allowed = @(Get-MaintenanceEditablePaths -Projects @($Plan.updates.project) -RepositoryRoot $RepositoryRoot)
    foreach ($edit in $Edits) {
        if ($edit.path -cnotin $allowed) { throw "Edit outside the upgraded samples: $($edit.path)" }
        if ([string]::IsNullOrEmpty($edit.before) -or $edit.after -isnot [string] -or $edit.before -ceq $edit.after) { throw "Empty edit: $($edit.path)" }
        Update-MaintenanceText -Path (Join-Path $RepositoryRoot $edit.path) -Transform {
            param($text)
            $before, $after = @($edit.before, $edit.after) | ForEach-Object { $_.Replace("`r`n", "`n") }
            if ($text.Contains("`r`n")) { $before, $after = @($before, $after) | ForEach-Object { $_.Replace("`n", "`r`n") } }
            $index = $text.IndexOf($before, [StringComparison]::Ordinal)
            if ($index -lt 0 -or $text.IndexOf($before, $index + 1, [StringComparison]::Ordinal) -ge 0) { throw "Edit text must match exactly once: $($edit.path)" }
            $text.Substring(0, $index) + $after + $text.Substring($index + $before.Length)
        }
    }
}

function Get-MaintenanceTree {
    param([string] $RepositoryRoot = (Split-Path $PSScriptRoot -Parent))

    & git -C $RepositoryRoot add --update
    if ($LASTEXITCODE -ne 0) { throw 'Cannot stage the candidate.' }
    $tree = & git -C $RepositoryRoot write-tree
    if ($LASTEXITCODE -ne 0 -or $tree -cnotmatch '^[a-f0-9]{40}$') { throw 'Cannot identify the candidate tree.' }
    $tree
}

function ConvertFrom-MaintenanceAgentOutput {
    param([Parameter(Mandatory)][AllowEmptyString()][string] $Text)

    $start = $Text.IndexOf('{')
    $end = $Text.LastIndexOf('}')
    if ($start -lt 0 -or $end -le $start) { throw 'No JSON object in the response.' }
    $Text.Substring($start, $end - $start + 1) | ConvertFrom-Json
}

function ConvertTo-MaintenancePlainText {
    param([AllowEmptyString()][string] $Text, [int] $Length = 400)

    $plain = ($Text -replace '[^\x20-\x7E]', ' ' -replace '[<>\[\]@#|`*\\]', '' -replace 'https?://\S+', '' -replace '\s+', ' ').Trim()
    $plain.Substring(0, [Math]::Min($Length, $plain.Length))
}

function Export-MaintenancePublicApi {
    param([Parameter(Mandatory)][string[]] $AssetsFiles, [Parameter(Mandatory)][string] $MetadataReader, [Parameter(Mandatory)][string[]] $FrameworkDirectories)

    if (!('System.Reflection.MetadataLoadContext' -as [type])) { Add-Type -LiteralPath $MetadataReader }
    $targets = @{}
    $references = @{}
    foreach ($file in @($FrameworkDirectories | ForEach-Object { Get-ChildItem -LiteralPath $_ -Filter '*.dll' })) { $references[$file.BaseName] = $file.FullName }
    foreach ($file in $AssetsFiles) {
        $assets = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json -AsHashtable
        $folder = @($assets.packageFolders.Keys)[0]
        $target = $assets.targets[@($assets.targets.Keys)[0]]
        foreach ($library in $target.Keys) {
            if ($target[$library].type -cne 'package' -or !$target[$library].ContainsKey('runtime')) { continue }
            foreach ($asset in $target[$library].runtime.Keys) {
                if ($asset -notlike '*.dll') { continue }
                $path = Join-Path (Join-Path $folder $assets.libraries[$library].path) $asset
                $references[[IO.Path]::GetFileNameWithoutExtension($asset)] = $path
                if ($library -match '^Microsoft\.Identity\.') { $targets[$path] = $library }
            }
        }
    }
    if (!$targets.Count) { throw 'No Microsoft.Identity assemblies were resolved.' }
    # Metadata only: package code is never loaded for execution.
    $context = [Reflection.MetadataLoadContext]::new([Reflection.PathAssemblyResolver]::new([string[]] @($references.Values)))
    try {
        $flags = [Reflection.BindingFlags] 'Public, NonPublic, Instance, Static, DeclaredOnly'
        $note = {
            param($member)
            $obsolete = @($member.GetCustomAttributesData() | Where-Object { $_.AttributeType.FullName -ceq 'System.ObsoleteAttribute' })
            if ($obsolete.Count) { ' [Obsolete: {0}]' -f (@($obsolete[0].ConstructorArguments | ForEach-Object Value) -join ', ') } else { '' }
        }
        $signature = { param($method) @($method.GetParameters() | ForEach-Object { '{0} {1}{2}' -f $_.ParameterType.ToString(), $_.Name, $(if ($_.IsOptional) { ' = default' } else { '' }) }) -join ', ' }
        $visible = { param($method) $null -ne $method -and ($method.IsPublic -or $method.IsFamily -or $method.IsFamilyOrAssembly) }
        foreach ($path in $targets.Keys) {
            foreach ($type in $context.LoadFromAssemblyPath($path).GetExportedTypes()) {
                $name = $type.ToString()
                "type $name : $(if ($type.BaseType) { $type.BaseType.ToString() })$(& $note $type)"
                foreach ($member in $type.GetMembers($flags)) {
                    $line = switch ($member.MemberType) {
                        'Constructor' { if (& $visible $member) { "$name.ctor($(& $signature $member))" } }
                        'Method' { if ((& $visible $member) -and !$member.IsSpecialName) { "$name.$($member.Name)($(& $signature $member)) : $($member.ReturnType.ToString())" } }
                        'Property' {
                            $accessors = @($member.GetAccessors($true) | Where-Object { & $visible $_ } | ForEach-Object { $_.Name.Substring(0, 3) })
                            if ($accessors.Count) { "$name.$($member.Name) { $($accessors -join '; ') } : $($member.PropertyType.ToString())" }
                        }
                        'Field' { if ($member.IsPublic -or $member.IsFamily) { "$name.$($member.Name) : $($member.FieldType.ToString())" } }
                        'Event' { if (& $visible $member.AddMethod) { "$name.$($member.Name) : event $($member.EventHandlerType.ToString())" } }
                    }
                    if ($line) { $line + (& $note $member) }
                }
            }
        }
    } finally { $context.Dispose() }
}

function Find-MaintenanceOverlappingPullRequest {
    param(
        [Parameter(Mandatory)][string] $Repository,
        [Parameter(Mandatory)][AllowEmptyCollection()][string[]] $Projects
    )

    if (!$Projects.Count) { return }
    $raw = & gh api --paginate --slurp "repos/$Repository/pulls?state=open&base=master&per_page=100"
    if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect open pull requests; refusing publication.' }
    $pages = ($raw -join "`n") | ConvertFrom-Json
    foreach ($page in $pages) {
        foreach ($pr in $page) {
            $raw = & gh api --paginate --slurp "repos/$Repository/pulls/$($pr.number)/files?per_page=100"
            if ($LASTEXITCODE -ne 0) { throw "Cannot inspect files for PR #$($pr.number)." }
            $filePages = ($raw -join "`n") | ConvertFrom-Json
            foreach ($files in $filePages) {
                if (@($files | Where-Object { $_.filename -cin $Projects }).Count) {
                    return $pr.html_url
                }
            }
        }
    }
}

function Assert-MaintenanceCandidateScope {
    param(
        [Parameter(Mandatory)][string] $Baseline,
        [Parameter(Mandatory)][string[]] $Projects
    )

    $head = & git rev-parse HEAD
    if ($LASTEXITCODE -ne 0 -or $head -cne $Baseline) { throw 'The agent must not commit or change the baseline.' }
    $untracked = @(& git ls-files --others --exclude-standard)
    if ($LASTEXITCODE -ne 0 -or $untracked.Count) { throw 'Unexpected untracked files; only edits to existing sample files are allowed.' }
    $changes = @(& git -c core.quotepath=false diff --name-status --no-renames $Baseline)
    if ($LASTEXITCODE -ne 0 -or !$changes.Count) { throw 'No candidate changes to publish.' }
    $directories = @($Projects | ForEach-Object { ($_ -replace '/[^/]+$', '') + '/' } | Sort-Object -Unique)
    foreach ($change in $changes) {
        $status, $path = $change -split "`t", 2
        $inScope = @($directories | Where-Object { $path.StartsWith($_, [StringComparison]::Ordinal) }).Count -gt 0
        if ($status -cne 'M' -or !$inScope -or [IO.Path]::GetExtension($path) -cnotin @('.csproj', '.cs', '.cshtml')) {
            throw "Out-of-scope candidate change: $change"
        }
    }
}
