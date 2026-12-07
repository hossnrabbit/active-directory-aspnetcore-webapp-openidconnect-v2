# Azure maintenance connection pilots

The active pipeline uses Microsoft's built-in `PowerShell@2` and
`GitHubComment@0` tasks to verify a single OAuth-authored `@copilot` comment on
fork PR8. No custom-task installation or organization-level task-administration
permission is required for this path.

The proof is restricted to the `hossnrabbit` fork, the existing IDDP project,
`refs/heads/ci/maintenance-azure-oauth` and PR8's recorded head. It does not check
out or execute PR code. It requests a read-only Copilot acknowledgment, not a
dependency update or repair, and does not manually run sample tests.

## Built-in comment proof

1. Verify that PR8 has no active or cancelled Copilot task requiring human
   intervention. The public-metadata preflight cannot authenticate agent-task
   reads; this is a supervised pilot, not the full repair controller.
2. Configure pipeline 3177 to use
   [azure-pipelines-maintenance-controller.yml](../azure-pipelines-maintenance-controller.yml)
   from the trusted test branch.
3. Authorize the existing **MSAL and IdWeb Samples** GitHub OAuth service
   connection for pipeline 3177 only. Do not enable all-pipelines access.
4. Queue the exact reviewed test-branch commit once.
5. Verify the posted comment's author and marker, then independently verify a
   new Copilot session bound to PR8 after that comment. A successful comment task
   alone does not establish that Copilot accepted the request.

The preflight fails if PR8's head changes or this build already posted its
marker. Do not automatically retry with a new build, bypass cancellation, or
interpret a completed acknowledgment as a successful maintenance repair.
This pilot does not implement unattended monitoring or the full repair budget.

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
