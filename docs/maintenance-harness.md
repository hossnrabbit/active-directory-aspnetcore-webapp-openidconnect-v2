# IdWeb Sample Maintenance Harness

This opt-in harness maintains
Azure-Samples/active-directory-aspnetcore-webapp-openidconnect-v2 through
same-repository pull requests targeting master. It is independent of sample
cleanup. Installing it does not change sample dependencies, credentials,
registration scripts, review policies or merge requirements.

## Manual Updater Fork Test

This fork-only installation tests upstream PR #841 without modifying upstream.
After merging this PR into fork master, Actions > IdWeb maintenance updater >
Run workflow starts the updater. No schedule is enabled. Its repository guard
allows only hossnrabbit/active-directory-aspnetcore-webapp-openidconnect-v2 master.

The candidate job uses read-only GitHub access and Copilot Requests permission;
the separate publisher uses the fork's GITHUB_TOKEN to push and create a PR in
the fork. In personally owned repositories, Copilot CLI token usage is billed to
the owner's Copilot seat. No PAT or copied user login is needed. Actions policy
must allow PR creation. Original source manifests retain the upstream destination
as provenance; no publication is authorized in upstream by this fork test.

All six existing IdWeb package families are compared with latest stable NuGet.
No updates means no agent or PR. Any open master-targeting PR editing an affected
project file skips the update, even if its title differs. This is deliberately
conservative and is checked again before publication. In particular, existing
maintenance PR #9 can exercise the duplicate guard; it must no longer overlap
before the full AI-to-publication path can run. Do not bypass this guard for tests.

The existing evidence fetcher prepares pristine original evidence before the
implementer/planner runs. The updater keeps those SDK source trees in RUNNER_TEMP,
outside the sample checkout, so the sample solution glob cannot build SDK evidence.
Missing evidence/planning, out-of-scope changes or failed
offline checks/builds stops without creating a PR. Only edits to existing .csproj,
.cs and .md files inside outdated sample project directories are accepted.
Master changing during validation blocks publication. Own workflow runs are
serialized; external publishers can still race the final duplicate check.

The publisher opens a PR with the validated changes already present, then
explicitly dispatches .NET and Maintenance validation for that exact head because
GITHUB_TOKEN does not start normal GitHub Actions PR workflows. There are no
repair cycles, retries, autonomy marker or merges. Azure E2E is separate and is
not claimed as executed by this workflow.

## Harness And Repair Loop

Workflows run the checks; the trusted controller watches their results and asks
the implementer to fix evidence-backed sample defects on the **same PR**.

```mermaid
flowchart LR
    Start["Maintainer starts a dependency-maintenance task"]

    subgraph Upgrade["Prepare and upgrade"]
        Prepare["Setup + planner<br/>Discover IdWeb versions, preserve original evidence<br/>and compare SDK changes against sample code"]
        PR["Implementer updates dependencies and sample code<br/>Opens or updates the SAME opted-in PR"]
        Prepare --> PR
    end

    subgraph Validation["Automatic validation on each PR update"]
        GitHub["GitHub Actions + native Copilot review<br/>Builds, harness checks and code review"]
        Azure["Azure DevOps sample pipeline<br/>10 offline + 30 functional + 10 live tests<br/>Protected lab credentials from Key Vault"]
    end

    subgraph RepairLoop["Trusted observation and repair"]
        Controller["Azure controller verifies current-revision failures<br/>Posts fixed generic feedback with sanitized evidence"]
        Result{"Outcome?"}
        Fix["Resume implementer on SAME PR<br/>Use original evidence, fix sample code,<br/>validate and push; maximum 3 repair cycles"]
        Controller --> Result
        Result -- Pending --> Controller
        Result -- Actionable sample defect or review finding --> Fix
    end

    Start --> Prepare
    PR --> GitHub
    PR --> Azure
    GitHub --> Controller
    Azure --> Controller
    Fix -- New commit reruns validation --> PR
    Result -- All checks pass and findings addressed --> Done["Ready for maintainer review<br/>No automatic approval or merge"]
    Result -- Out of scope, missing evidence or exhausted budget --> Stop["BLOCKED / PARTIAL<br/>Maintainer intervention required"]
```

- **Bounded automation:** no overlapping repairs; original evidence and the
  three-cycle budget survive agent sessions. Eligible failed GitHub Maintenance
  validation jobs also have a separate limit of three total CI attempts.
- **Safe failure handling:** credential, policy, infrastructure and runner issues
  are escalated, not hidden by weaker tests or speculative sample edits. Only the
  protected pipeline reads lab secrets; the controller does not reset passwords
  or automatically retry Azure stages.
- **Verified success:** all 50 cases and current-head review dispositions are
  required. The collector rejects missing or duplicate test runs, including extra
  history retained by Azure stage retries, even if the build summary is green.

Activation: install the harness and bounded CI retry workflow on master, then use
the trusted fork-branch Azure feedback pipeline and its existing GitHub OAuth
connection. See [controller deployment](../build/maintenance-controller/README.md).
Existing PR tests run independently. A passing scanner or comment-only trigger
does not prove an actual repair. No automatic merge is enabled.

## Scope

The catalog in scripts/maintenance-samples.json identifies thirteen eligible
applications, six test support projects and five excluded B2C/sovereign
projects. Excluded files may be absent. Unknown projects or missing retained
projects fail validation rather than silently changing the scope.

Upgrade the six existing direct Microsoft.Identity.Web package families to their
recorded latest stable versions. Preserve newer references and all other packages,
frameworks and configuration. Do not introduce Microsoft.Identity.Client pins:
report its actual transitive resolution separately from the standalone latest.

## Evidence And Compatibility

Trusted Copilot setup runs offline checks, prepares official NuGet version indexes
and package archives, and fetches the exact full IdWeb source commits recorded in
the packages. Tags and release notes are supplementary, not substitutes for those
commits. Original manifests record package/source identities, hashes, project
baselines and source/test comparisons under ignored .maintenance-evidence.

Setup performs a disposable upgraded-build smoke test and restores original sample
bytes. This does not replace validation of the implementer's actual candidate.
The immutable evidence cache is keyed by the first update commit, the setup catalog
hash and project blobs from that commit's original parent. The catalog need not exist on master yet, so
the harness PR can validate before installation. Independent update commits get
fresh evidence even if a branch name is reused. Neither candidate edits nor advancing
master changes an existing update's original baseline. Full history and the PR head,
not its synthetic merge commit, are used to identify this anchor.
Setup saves the cache and uploads an immutable evidence artifact before agent
execution, so review does not race a post-job cache save. Artifacts provide
restoration across GitHub's branch/PR cache scopes; their original references are
verified against the immutable baseline. The producing run must belong to the
authorized repository and setup workflow, with a revision on the same original
update's history; artifact names alone are not trusted. Artifacts are retained for thirty days.
Missing or expired evidence after package edits blocks setup rather
than regenerating evidence at the upgraded version. Immutability checks are not a
security sandbox against an agent with workspace write access; review the diff.
Already-open upgrades may migrate their branch-hashed v1 cache only after checking
its original references/version against the immutable parent, authenticating a
uniquely identified producer linked to the current PR and original update anchor,
verifying that its
discovery is not earlier than the immutable original parent commit, and validating original
package/source provenance. Setup temporarily restores original project metadata
for provenance validation and restores candidate bytes in `finally`; it never
regenerates the evidence from upgraded files. Validated originals are then saved
under the new key and published for subsequent review/repair sessions.
Maintenance branches use installed default-branch setup helpers with the candidate
repository root explicitly supplied. This lets older open PRs migrate without
editing their harness files. Maintainer-authored harness PRs validate their new
helper implementation before installation.
Cache creation must fall within that authorized producer's run window; reused-branch
caches, missing producer links and overlapping/ambiguous producers block migration.

The implementer must invoke the read-only sample-planner before editing. The
planner maps each selected sample's calls to both exact IdWeb revisions and
compares signatures, overloads, parameters, defaults, options, deprecations,
exception types and conditions, error codes, cache behavior and cancellation.
Source-backed required repairs are implemented and revalidated; unsupported
speculative changes are not. External Graph/MSAL and missing runtime coverage
remain explicit DEFER / NOT RUN risks, not proof of compatibility.

Mechanical checks verify provenance, immutable evidence, update scope and builds.
They are not an exhaustive semantic API/exception compatibility analyzer. A
package-only update means no source-backed sample repair was identified, not that
the SDK has no behavioral changes. Live sign-in, Graph, caching and challenge
integration checks need separately approved identities and test procedures.

## Operation

After merge, a maintainer starts a sample-implementer cloud task in this repository
against master. AGENTS.md defines its planner, original-evidence, candidate-build,
metadata and same-PR repair contract. Keep its description concise and retain
the opt-in marker `<!-- maintenance-autonomy:v1 -->`.

For every independent manual update, start a fresh branch from current master.
Setup discovers the latest stable versions again and captures the versions now
in those projects, not the baseline or target from an earlier upgrade. If all
references are current, do not create an empty PR. A later stable release can be
selected on the next invocation without changing the harness. Only repairs of
the same update reuse its branch and immutable evidence; a release published
during those repairs belongs to a subsequent update. No scheduler is required.

An administrator must separately enable native Copilot automatic review for draft
PRs and new pushes targeting master. No policy is installed or changed by this
branch. A native COMMENTED review is not approval, and no open inline findings do
not establish complete authentication compatibility or permission to merge.

Start one trusted controller per opted-in PR, using an existing supported GitHub
CLI user login with verified fork write access:

```powershell
node .github/scripts/maintenance-review-loop.cjs PR_NUMBER --check
node .github/scripts/maintenance-review-loop.cjs PR_NUMBER --watch
```

The controller reads trusted master code, not PR code, and observes native PR and
agent-session events. One-minute reconciliation also observes legacy commit
statuses, which are not delivered by GitHub Event Streams. It independently requires
the current-head `.NET` build, maintenance checks and
`IdentitySamples-AspNetCore-WebApp-OIDC-E2E` commit status, which reports the
ten offline, thirty functional and ten protected live cases. Pending or failed
sample validation cannot be treated as a completed maintenance update.
It restricts work to opted-in same-repository copilot/
branches targeting master. It never approves workflows or merges PRs. It strips
only GitHub's generated description suffix after the agent finishes, preserving
the agent-written evidence and opt-in marker. It posts no redundant status comments.

Completed failed CI may rerun failed jobs up to three total attempts per workflow
run (initial attempt plus two retries), using GitHub's persisted run_attempt.
Approval gates and cancellation stop automation. Remaining failures and native
review findings enter a separate maximum of three agent repair cycles per PR.
Durable head/cycle markers and fresh-head checks prevent resetting the repair
budget or dispatching stale requests. Agent replies require source/check evidence
and exact-head disposition markers; replies do not resolve threads automatically.

For Azure validation, the controller reads the protected build and test results
and task timeline using separately approved short-lived Azure DevOps read access.
It verifies pipeline 3175, the same PR merge ref and exact merge SHA before
accepting success or dispatching a repair. Success must contain all three required
test groups with exactly 10/30/10 passing cases, including exactly one named run
per functional sample with its expected count. Duplicate samples, ambiguous legacy
titles and an offline-only green run are not sufficient.
Failure feedback includes methods/scenarios, source locations,
counts and allowlisted diagnostic codes, never raw logs, browser contents or secrets.
The existing Graph error classifications are preserved. Functional results are
published separately with allowlisted sample IDs, so shared methods retain their
actual sample association and Azure test-run ID. Legacy ambiguous functional runs
block repair instead of guessing which sample failed.
Missing authentication, mismatched/stale results and insufficient evidence stop
automation explicitly. Generic redacted messages or task names alone do not authorize
a blind repair. A sign-in timeout alone is not proof of an SDK regression.
The agent may repair evidence-backed sample code, but cannot weaken tests, skip
cases or change authentication policies to obtain green checks. Native review
setup failures are also reported instead of waiting indefinitely.

Observed cancellation stops CI retries and repair requests even if the task pushed
a new head. The Azure scanner conservatively blocks branches with cancelled
Copilot workflows and does not implement automatic resume. New sessions and
controller restarts do not authorize resuming or reset the repair budget.
The legacy diagnostic CLI additionally supports private task-level inspection and
explicit maintainer resume markers when separately authorized; that private API
capability is not supplied by GitHubComment or anonymous workflow metadata.

The [maintenance-review-loop.yml workflow](../.github/workflows/maintenance-review-loop.yml)
starts after GitHub Maintenance validation or .NET completes for an opted-in
same-repository `copilot/` PR targeting master. It uses `workflow_run` and checks
out trusted master code, never PR code or PR-produced artifacts. Manual dispatch
runs controller regressions only.

That workflow now only performs bounded failed-job CI retries with GITHUB_TOKEN.
It never initiates Copilot or retrieves user credentials. Manual dispatch runs
controller regressions; it does not dispatch a custom repair prompt.

### Generic Azure feedback and harness diagnosis

The separate Azure pipeline 3177 runs every fifteen minutes from the reviewed fork
branch. Its exclusive project-environment lock covers scanning and publication.
It posts a fixed GitHubComment notification through the existing **MSAL and IdWeb
Samples** OAuth connection, authorized for that pipeline only. It reads private
Azure build/test results with the job's System.AccessToken. There is no additional
GitHub App, PAT, rotating secret store or organization-level custom task.

The [feedback scanner](../.github/scripts/maintenance-feedback.cjs) correlates
current GitHub workflow heads, Azure PR merge revisions, completed public Copilot
workflow metadata and durable trusted repair comments. It waits during active
work, rejects cancelled or unapproved execution, avoids duplicate notices and
limits same-PR repair requests to three across sessions. It rechecks metadata
immediately before emitting the comment inputs. Public workflow metadata does
not expose every private agent-task transition; missing observations block rather
than authorize speculative dispatch. Closed PRs are never reopened.

The implementer follows [AGENTS.md's failure-handling contract](../AGENTS.md#failure-handling-contract),
not bespoke instructions in a pipeline. The comment contains generated metadata
and bounded sanitized evidence only. Sample compatibility defects may be repaired
on the same PR; setup, tool, proxy, evidence, permissions and policy failures must
be diagnosed as harness/infrastructure blockers, not hidden by sample edits.

The implementer's explicit tool allowlist includes `github/*` for supported
repo-scoped **read-only** GitHub MCP access. A blocked CLI network probe must not
be mistaken for proof that these tools or platform-managed publication are
unavailable. The existing GitHub-hosted setup/agent environment is explicitly
approved for sample builds and offline checks, not SDK-source builds, shared
developer-machine builds or live authentication.

An unstarted repair, unchanged repair, empty upgrade or failed CI retry handler
surfaces a bounded harness diagnostic. A maintainer can then fix the versioned
harness; the release agent must not edit its own guardrails. No new PR, task or
budget reset is a recovery mechanism.

## Validation

### Azure DevOps PR E2E

The branch-only pipeline in `build/azure-pipelines-sample-e2e.yml` is separate
from maintenance builds. It runs automatically when same-repository PRs are opened,
updated or reopened, including draft PRs and all target branches. Push-only runs
remain disabled. It builds
eleven retained sample projects and `UiTests/SignInSmokeTests`, validates every
required assembly, runs offline and functional checks, and publishes non-secret
binaries. BFF uses Release build output for backend tests without installing or
publishing its SPA. Artifact checks run before any lab credentials are retrieved.
The SQL-dependent projects and the explicitly listed complex paths remain untested.

In IdentityDivision / IDDP, create a pipeline using the existing GitHub repository,
select the pilot branch and **Existing Azure Pipelines YAML file**, and select the
path above. The configured fork pipeline uses the dedicated lab's non-secret
parameter defaults and enables `runLiveTests` automatically. Manual queues may
explicitly set `runLiveTests=false` for build/offline/functional-only validation.
No new Azure Repos repository or merged PR is necessary. A successful offline run
is not a successful live sign-in.

If the branch is hosted in an existing GitHub fork because upstream access is
read-only, select that fork as the Azure DevOps source and authorize its GitHub
connection. A pipeline pointed at upstream cannot select a fork-only branch.
The YAML and scripts remain suitable for the upstream repository after review.

Before any credentialed run, an administrator must create and protect the
`IdentitySamples-SampleE2E` Azure DevOps environment and the dedicated federated
Azure service connection. Authorize only the pilot pipeline, not all pipelines,
and restrict environment/service-connection administration to trusted maintainers.
The pilot's dedicated per-run approval check was removed at the maintainer's
request; a queued live run proceeds automatically after a successful build.
PR automation does not remove organizational requirements. The Azure DevOps
definition must enable the YAML pull-request trigger and disable builds from
external forks, with fork secret access disabled as well. This server-side
restriction is required: a condition in PR-controlled YAML is not a trust boundary.
Same-repository branches require trusted write access. Untrusted external-fork PRs
must never execute with these credentials. Keep endpoint/environment authorization
restricted to this pipeline, and do not bypass organizational requirements.

The pipeline uses the PR merge revision, so its results validate the proposed
changes together with the target branch. Merge the pipeline changes into the
fork's default branch before expecting new branches created from that branch to
carry this configuration. No upstream publication or default-branch merge is
performed by the harness.

Provisioning is an explicitly authorized administrator operation, not a pipeline
runtime permission. Use the new
`IdentitySamples-Test-WebClient` and `IdentitySamples-Test-WebApi` registrations,
not existing MSAL applications:

- Register `https://localhost:44321/signin-oidc` as a **Web** redirect and upload
  the dedicated `IdentitySamples-Test-Auth` public certificate.
- Pre-consent the sign-in scopes requested by the sample for the lab user/tenant
  so that first use does not stop at an interactive consent prompt. The runtime
  pipeline identity must not have directory provisioning or consent privileges.
- Expose `ToDoList.Read` and `ToDoList.ReadWrite` on the isolated API, request them
  from the isolated web client, and consent them for the dedicated test user.
  Both registrations use the existing authentication certificate; the API uses it
  for real Graph OBO in the AnyOrg scenario.
- Add `User.ReadBasic.All` and `GroupMember.Read.All` to the web client's delegated
  Graph permissions, and `User.Read.All` to the API's delegated Graph permissions.
  The former support role/group examples; the latter supports the AnyOrg create
  page's enabled-user dropdown through OBO. Additional consent is restricted to
  the dedicated test user (`Principal`), not tenant-wide `AllPrincipals`.
- Add a `UserReaders` app role to the isolated web client and assign only the
  dedicated user. Do not assign `DirectoryViewers`: its route must be denied.
  Enable security-group claims on this test registration. Create two isolated,
  assigned security groups; put the dedicated user in only the admin fixture group.
  For the member-denial case, swap the two configured authorization-group IDs:
  the same real membership now satisfies only the configured member role.
  This avoids another user/password or writes during pipeline execution.
- Grant the pipeline identity access only to the dedicated test vault. The
  `AzureKeyVault@2` task needs secret Get/List access; fetching the certificate's
  backing secret/PFX requires secret access, not just public certificate access.
  Use the dedicated vault's narrowly scoped RBAC rather than subscription-wide
  access. Permit the hosted agent through the approved vault networking policy.
- Store `IdentitySamples-Test-Auth` as the Key Vault certificate's base64 PFX
  backing secret (empty export password), plus `IdentitySamples-Test-UserName`
  and `IdentitySamples-Test-UserPassword` secrets.
- Use a dedicated cloud-only lab user whose approved policy supports unattended
  browser sign-in. If the lab uses an administrator-approved non-MFA test-user
  group, add only the dedicated test users to that existing group before running
  live tests, and allow time for membership propagation. This is a separate
  administrator operation; the pipeline never manages group membership or policies.
  This test never grants consent or bypasses MFA, Conditional
  Access, federation, CAPTCHA or expired-password prompts. Resolve such
  prerequisites administratively; do not weaken tenant-wide policies.

Queue the same branch with `runLiveTests=true` and supply `azureServiceConnection`,
`keyVaultName`, `tenantId`, `clientId`, `apiClientId`, `adminGroupId`,
`memberGroupId`, and the certificate's 40-character
`certificateThumbprint`. These parameters are non-secret. Never place passwords,
PFX contents or private keys in YAML, parameters, appsettings, commits or artifacts.

The protected stage installs the matching Playwright Chromium browser, imports
the validated authentication certificate into CurrentUser/My, and creates a
separate temporary localhost HTTPS certificate trusted only on the disposable
Microsoft-hosted Windows agent. The agent must be elevated: only the localhost
public certificate is trusted in LocalMachine/Root, avoiding the interactive
Windows confirmation for CurrentUser/Root. HTTPS validation remains enabled.
Sanitized phase messages identify certificate-setup stalls without logging secrets.
It runs ten live cases against eleven projects. Every sign-in uses real Entra
and certificate-backed code redemption; no identity or downstream HTTP is mocked
in these cases:

| Live case | Required behavior |
| --- | --- |
| MyOrg OIDC | Anonymous challenge and authenticated protected page |
| Graph web app | Real profile with matching test-user principal name and valid object ID |
| MyOrg Todo client + API | Anonymous API rejection and browser create/read/update/delete through real delegated tokens |
| AnyOrg Todo client + API | Same CRUD in the approved lab tenant, plus real Graph OBO for the create-page user dropdown |
| Roles | Real `UserReaders` claim, allowed Graph basic directory read, and denied `DirectoryViewers` route |
| Groups: admin | Real isolated group claim and allowed admin route |
| Groups: configured member | Same real membership mapped to member, with the admin route denied |
| Multi-API web app | Real sign-in and Graph REST profile matching the dedicated user |
| Hybrid flow | Real sign-in and protected server-rendered profile |
| BFF backend | Real cookie/cache validation, anonymous API rejection and authenticated Graph profile matching the dedicated user |

Todo API stores remain the samples' existing in-memory implementations: no database
is provisioned. AnyOrg is tested with the approved tenant, not cross-tenant onboarding.
No mailbox/license is required. The runner removes its certificates and temporary HTTPS PFX in
a finally block; use disposable agents because forced job termination can
interrupt cleanup. Tests stop only their own sample/client/API processes.

No sample settings or package versions are rewritten. User credentials are not
passed to the sample process. Test output contains no browser traces, screenshots,
page HTML, raw application logs or Playwright exception details. Authentication
failures report only a fixed classification or an AADSTS error code, not the
surrounding page text or credentials. TRX publication
disables attachments. Readiness probes keep a two-second per-request budget;
functional HTTP probes use thirty seconds, matching the browser action budget,
so first-use OIDC discovery is not accidentally treated as a readiness poll.
The runner requires exactly ten executed, passing live
cases. Missing configuration, a stale two-test pilot result, zero discovered tests,
skipped tests or failed sign-in cannot produce a live success. Graph contacts,
sign-out, SQL persistence, cross-tenant onboarding, group overage, `DirectoryViewers`
Graph operations, ARM/Blob calls and hybrid/BFF SPA-specific browser/token behavior
remain NOT RUN. The ten cases do not represent every route in the full catalog.

Offline runner checks require only PowerShell 7:

```powershell
pwsh -NoProfile -File .\scripts\Test-SampleE2E.ps1
```

The pipeline also builds the new test project and runs its `Category=Offline`
credential-origin guard tests. Live tests must run only on the approved hosted
agent, after protected-resource approval.

### Mocked functional coverage

The credential-free build also runs `scripts/Test-SampleFunctional.ps1` against
nine additional sample projects. It builds and boots the real application for
each case using ASP.NET Core TestServer; application controllers, middleware,
authorization policies and in-memory stores are not mocked. Synthetic signed JWTs
supply API identities; web tests complete the sample's OIDC callback against
mocked identity-provider HTTP responses, populating its real token cache and cookie.
OIDC middleware metadata is static and external
HTTP transports are replaced with a strict handler: only explicitly configured
synthetic identity-provider and Graph responses are accepted; unexpected requests fail the test.
These checks do not use lab credentials, provision dependencies or complete live
Entra authentication.

| Sample project | Functional checks |
| --- | --- |
| MyOrg Todo service | Anonymous/invalid-signature rejection, scope enforcement, read/write CRUD |
| AnyOrg Todo service | Same API checks using the sample's existing in-memory database, plus the Graph OBO scope-configuration regression |
| MyOrg and AnyOrg Todo clients | Sign-in challenge and authenticated landing-page rendering |
| Roles | Authenticated home and denial of directory-user access without the required role |
| Groups | Authenticated home, member denial and administrator-group access to the admin area |
| Multi-API web app | Sign-in challenge and authenticated home; ARM/Storage operations are not run |
| Hybrid flow | Sign-in challenge and server-rendered protected profile; SPA token exchange/contacts are not run |
| BFF | Login/account endpoints, anonymous profile rejection and profile returned through mocked Graph HTTP |

The runner requires all 30 functional tests to execute and pass, with a separate
TRX per project. Projects run sequentially in separate test processes because
several samples intentionally share an assembly name. `SampleScenario` and
`SampleProject` are supplied by the runner's fixed case list; normal sample
configuration and package versions are not rewritten.

The SQL token-cache and SQL tenant-onboarding examples remain outside this
functional matrix: no SQL service is provisioned and their database behavior is
not represented as tested. These fast functional checks supplement, rather than
replace, the live cases above. External identity providers, cross-tenant onboarding,
SPA-specific behavior and ARM/Blob calls remain outside the exercised paths; they
must not be reported as validated merely because application sign-in passes.

The lab user's sign-in/password policies and any test-user group exemptions must
be approved and configured by the lab owner. The pipeline does not create MFA or
Conditional Access exclusions. Rotate the test password before its
vault-secret expiration and the certificate before its expiry, updating both
application public keys and the queued thumbprint when rotating the certificate.
The authentication certificate's private key must not be copied to the repository.

Run the safe mocked suites locally with PowerShell 7 and Node.js:

```powershell
pwsh -NoProfile -File ./scripts/Test-Maintenance.ps1
pwsh -NoProfile -File ./scripts/Test-MaintenanceRelease.ps1
node --test .github/scripts/maintenance-review-loop.test.cjs
```

They use synthetic fixtures and mocked network/build calls; they do not fetch
real packages, run SDK tests or authenticate users. Only an approved hosted
environment may run the actual candidate validation:

```powershell
./scripts/Validate-Maintenance.ps1 -CoordinatedManifest $env:MAINTENANCE_COORDINATED_MANIFEST -Build
```

maintenance-validation.yml runs the offline suites and all thirteen retained
application builds on master pushes and PRs. Existing solution workflows remain
unchanged. Human execution approval follows existing policy; human merge approval
is separate. No auto-merge is enabled.

Fork testing demonstrated a version-only update, original-manifest candidate
builds, green CI, native exact-head review and a controller REVIEWED result. That
review still flagged runtime compatibility gaps. No live CI failure or actionable
inline finding occurred, so retry dispatch, agent repair continuation and resumed
evidence-cache restoration remain mock-tested or unexercised, not proven end to end.