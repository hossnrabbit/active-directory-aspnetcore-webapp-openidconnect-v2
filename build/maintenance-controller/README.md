# Azure maintenance authentication pilot

This is the read-only prerequisite for hosting the maintenance repair controller
in Azure Pipelines. It does **not** launch a maintainer, post repair comments,
rerun checks or establish that unattended repair works.

The pilot is restricted to the `hossnrabbit` fork, the existing IDDP project and
`refs/heads/ci/maintenance-azure-oauth`. It does not check out or execute PR code.
The installed task contains its reviewed executable code; editing the repository
does not update an already installed task package.

## Installation

1. Run `npm ci --ignore-scripts` in this directory using Node.js 24.
2. Package `task.json`, `index.cjs`, `package.json`, `package-lock.json` and
   `node_modules` at the root of a task ZIP.
3. Have an Azure DevOps **All Pools administrator** register the task using
   `tfx build tasks upload --task-zip-path PATH_TO_ZIP`. Creating a project pipeline
   does not itself grant permission to install organization-level build tasks.
4. Configure the pipeline to use
   [azure-pipelines-maintenance-controller.yml](../azure-pipelines-maintenance-controller.yml)
   from the trusted test branch.
5. Authorize the existing **MSAL and IdWeb Samples** GitHub OAuth service
   connection for that specific pipeline. Do not enable all-pipelines access.
6. Queue the exact reviewed test-branch commit.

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

Only after hosted authentication succeeds should the pilot be extended to run
the existing exact-commit, bounded same-PR repair controller and then tested
end to end. Do not point privileged execution at candidate scripts or artifacts.
