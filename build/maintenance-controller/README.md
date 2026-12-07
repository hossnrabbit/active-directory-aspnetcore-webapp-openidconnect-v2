# Azure maintenance connection pilots

The active pipeline uses Microsoft's built-in `PowerShell@2` and
`GitHubComment@0` tasks to resume the actual sample-implementer update on fork
PR8. No custom-task installation or organization-level task-administration
permission is required for this path.

The proof is restricted to the `hossnrabbit` fork, the existing IDDP project,
`refs/heads/ci/maintenance-azure-oauth` and PR8's recorded head. It does not check
out or execute PR code. Its initial execution request authorizes the
original-manifest package update and required sample builds/offline checks in
the GitHub-hosted Copilot environment. It does not authorize SDK-source builds,
local-machine builds, live sign-in or credential changes.

## Actual maintenance execution

1. Verify that PR8 has no active or cancelled Copilot task requiring human
   intervention. The public-metadata preflight cannot authenticate agent-task
   reads; this is a supervised pilot, not the full repair controller.
2. Configure pipeline 3177 to use
   [azure-pipelines-maintenance-controller.yml](../azure-pipelines-maintenance-controller.yml)
   from the trusted test branch.
3. Authorize the existing **MSAL and IdWeb Samples** GitHub OAuth service
   connection for pipeline 3177 only. Do not enable all-pipelines access.
4. Queue the exact reviewed test-branch commit once.
5. Verify the `maintenance-execution:v1` comment's author and marker, then
   independently verify a new Copilot session bound to PR8 after that comment.
   A successful comment task alone does not establish that the update occurred.
6. Require actual package changes and exact-head GitHub/Azure results. The
   initial execution request is not one of the maximum three repair cycles and
   must not reset existing repair markers or the CI attempt count.

The preflight fails if PR8's head changes or this build already posted its
execution marker. Do not automatically repeat initial execution with a new
build, bypass cancellation, or interpret an acknowledgment as a package update.
This pilot does not implement unattended monitoring or the full repair budget.

### Earlier read-only trigger verification

[Azure run 1736634](https://dev.azure.com/IdentityDivision/a7934fdd-dcde-4492-a406-7fad6ac00e17/_build/results?buildId=1736634)
succeeded using the built-in tasks. The OAuth connection posted
[the verification comment](https://github.com/hossnrabbit/active-directory-aspnetcore-webapp-openidconnect-v2/pull/8#issuecomment-7496330517)
as `hossnrabbit` on December 7, 2026. Copilot started a new session
`32d43eb2-ef4b-4f29-b01e-3375d4556155` on the existing PR task, acknowledged
`OAUTH_COMMENT_TRIGGER_VERIFIED`, and completed without changing PR8's head or files.
The session was new even though the task ID was reused.

This verifies the OAuth comment-to-agent trigger, not a successful sample repair
or authenticated agent-task reads through the service connection. Session
observation used the maintainer's existing CLI login without exporting it.
Only pipeline 3177 was newly authorized for the OAuth connection; all-pipelines
access remained disabled.

## Optional custom-task authentication probe

The Node task in this directory is a separate, read-only API probe. It is not
used by the active pipeline. Unlike the built-in comment path, installing it
requires an **All Pools administrator**.

1. Run `npm ci --ignore-scripts` in this directory using Node.js 24.
2. Package `task.json`, `index.cjs`, `package.json`, `package-lock.json` and
   `node_modules` at the root of a task ZIP.
3. Have an Azure DevOps **All Pools administrator** register the task using
   `tfx build tasks upload --task-zip-path PATH_TO_ZIP`. Creating a project pipeline
   does not itself grant permission to install organization-level build tasks.
4. In a separately reviewed pipeline change, reference
   `IdentitySamplesMaintenanceController@1` with a `githubConnection` input.
   The installed task contains its reviewed executable code; editing repository
   source does not update an already installed task package.

The task uses the Azure Pipelines task library to obtain the GitHub OAuth
authorization and the built-in job authorization in memory. Do not add a PAT,
copy local CLI credentials or create refresh-token secrets.

## Verification

The hosted task must verify a human GitHub identity, fork write access, read-only
Copilot agent-task access, and Azure build/test-result reads for pipeline 3175.
It prints safe pass/fail diagnostics, not tokens or protected response bodies.
The recorded build is only an authentication probe, not evidence that a new
candidate passed its tests.

Run the focused offline regressions from the repository root:

```powershell
node --test .github/scripts/maintenance-review-loop.test.cjs .github/scripts/maintenance-azure-controller.test.cjs
```

The optional probe must succeed before claiming authenticated agent-task reads
and Azure job-token result reads. Extending either pilot to unattended repairs
requires preserving the existing controller's exact-commit, cancellation,
duplicate-dispatch and repair-budget checks. Do not point privileged execution
at candidate scripts or artifacts.
