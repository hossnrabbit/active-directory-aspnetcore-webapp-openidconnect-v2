# Autonomous maintenance failure feedback

Pipeline **3177**, `IdentitySamples-Maintenance-Repair-Fork`, loads
[the static controller YAML](../azure-pipelines-maintenance-controller.yml) from
`ci/maintenance-azure-oauth` in the `hossnrabbit` fork. Every fifteen minutes it
checks open, opted-in `copilot/` PRs targeting master. It never reopens closed
PRs, executes candidate code, creates a replacement PR, approves or merges.

The controller posts the same generic `@copilot` failure notification every time.
Only generated PR/head/cycle metadata and sanitized validation evidence vary.
[AGENTS.md](../../AGENTS.md#failure-handling-contract) and
[sample-implementer](../../.github/agents/sample-implementer.agent.md) own diagnosis
and same-PR repair. There are no PR-specific prompts or acknowledgment exercises.

## One-time deployment

- Keep pipeline 3177 pointed at the reviewed fork controller branch. No upstream
  publication or PR is required for this pilot.
- Authorize **MSAL and IdWeb Samples**, the existing GitHub OAuth service
  connection, for pipeline 3177 only. `GitHubComment@0` posts as `hossnrabbit`.
  Do not enable all-pipelines access or add/copy credentials.
- Create the project environment **IdentitySamples-Maintenance-Controller-Fork**,
  authorize only pipeline 3177, and install its **Exclusive lock** check.
  `lockBehavior: sequential` serializes scans and comment publication together.
  Add a server-side **Branch control** check allowing only
  `refs/heads/ci/maintenance-azure-oauth`. This source allowlist does not require
  branch protection or modify repository policies. It rejects other source refs
  before a privileged job can check out or execute their scripts.
- The hosted job's `System.AccessToken` reads pipeline 3175 build/test evidence;
  it never retrieves the GitHub connection's credential.
- Install the harness and
  [bounded CI retry workflow](../../.github/workflows/maintenance-review-loop.yml)
  on master before using them in newly created maintenance tasks. GitHub only
  fires `workflow_run` handlers from the default branch. Branch publication or a
  manual regression run does not activate that handler.

## Bounds and failures

GitHub Maintenance validation and .NET failures receive at most **three total CI
attempts**, using persisted `run_attempt`. The default-branch retry handler checks
the current PR/head and retries failed jobs only; it never consumes credentials
or artifacts from candidate code. It uses `GITHUB_TOKEN` only for Actions access.

After those attempts, or a failed Azure sample build, the scanner checks current
head/merge evidence, completed Copilot workflows and existing trusted comments.
It posts at most **three repair requests across heads and sessions**. Durable
markers prevent duplicate requests for the same failure. A new task does not
reset the budget. It rechecks immediately before publication; the implementer
also rejects stale-head notifications.

Cancellation and execution approval stop automation. Missing agent starts,
empty updates, unchanged repairs, inaccessible results and exhausted budgets
surface as explicit blockers requiring harness/maintainer diagnosis. Public
workflow metadata is used conservatively: this is not authenticated access to
private agent-task cancellation state. If required metadata is missing, stop.

Azure evidence reuses the established protected collector and sanitization.
Successful scanner execution is **not** a successful upgrade, native review
approval or proof that all 50 sample cases passed.

## Verification

```powershell
node --test .github/scripts/*.test.cjs
```

Queue pipeline 3177 at the reviewed branch commit and verify its hosted scan.
With no eligible master PR it must post nothing. Do not reopen cancelled/closed
PRs to demonstrate feedback. Actual three-cycle agent repair remains a separate
end-to-end verification with a newly authorized maintenance task.

The optional custom task in this directory is an **inactive authentication
probe**, not a dependency of this design. It was not installed; organization-level
All Pools administration is unnecessary for the built-in comment path.

### Hosted pilot evidence

- [Scan 1736701](https://dev.azure.com/IdentityDivision/a7934fdd-dcde-4492-a406-7fad6ac00e17/_build/results?buildId=1736701)
  passed. Its actual job token successfully read build, test-run and test-result
  APIs. The actual scanner returned IDLE and the comment task was skipped.
- [Scheduled scan 1736707](https://dev.azure.com/IdentityDivision/a7934fdd-dcde-4492-a406-7fad6ac00e17/_build/results?buildId=1736707)
  started with reason `schedule`, without a manual queue, and passed.
- [GitHub regression dispatch](https://github.com/hossnrabbit/active-directory-aspnetcore-webapp-openidconnect-v2/actions/runs/47930184906)
  passed on the fork branch. The mutating retry job was intentionally skipped
  for that manual regression dispatch.

No closed PR was resumed and no initial-upgrade or acknowledgment comment was
posted. The three-cycle limits are regression-tested, not a claim that three
live agent repairs occurred. The default-branch harness/retry-handler installation
and a newly authorized maintenance task remain separate activation/E2E steps.
