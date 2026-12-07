const repository = 'hossnrabbit/active-directory-aspnetcore-webapp-openidconnect-v2';
const project = 'a7934fdd-dcde-4492-a406-7fad6ac00e17';
const azureRoot = `https://dev.azure.com/IdentityDivision/${project}/_apis`;
const proofBuildId = 1736181;

async function requestJson(url, token) {
  let response;
  try {
    response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json',
        'User-Agent': 'identity-samples-maintenance-controller' },
      redirect: 'error', signal: AbortSignal.timeout(30000)
    });
  } catch {
    throw new Error(`BLOCKED: request failed for ${new URL(url).pathname}; no response details disclosed.`);
  }
  if (!response.ok) {
    throw new Error(`BLOCKED: HTTP ${response.status} for ${new URL(url).pathname}; no response body disclosed.`);
  }
  try {
    return await response.json();
  } catch {
    throw new Error(`BLOCKED: invalid JSON from ${new URL(url).pathname}.`);
  }
}

async function prove({ githubToken, azureToken, request = requestJson }) {
  if (!githubToken || !azureToken) throw new Error('BLOCKED: both runtime authorizations are required.');
  const github = path => request(`https://api.github.com/${path}`, githubToken);
  const azure = path => request(`${azureRoot}/${path}`, azureToken);
  const user = await github('user');
  if (!/^[a-z0-9][a-z0-9-]{0,38}$/i.test(user.login || '')) {
    throw new Error('BLOCKED: the GitHub OAuth connection did not identify a human user.');
  }
  console.log('PASS: GitHub OAuth user authentication.');
  const repo = await github(`repos/${repository}`);
  if (repo.full_name !== repository || repo.permissions?.push !== true) {
    throw new Error('BLOCKED: the GitHub OAuth user lacks write permission on the approved fork.');
  }
  console.log('PASS: OAuth user has write access to the approved fork.');
  const tasks = await github(`agents/repos/${repository}/tasks?per_page=1`);
  if (!Array.isArray(tasks.tasks)) throw new Error('BLOCKED: unexpected agent-task API response.');
  console.log('PASS: read-only Copilot agent-task API access.');
  const build = await azure(`build/builds/${proofBuildId}?api-version=7.1`);
  if (build.id !== proofBuildId || build.definition?.id !== 3175 ||
      build.repository?.id !== repository || build.repository?.type !== 'GitHub') {
    throw new Error('BLOCKED: Azure proof build does not belong to the approved sample pipeline and fork.');
  }
  const runs = await azure(`test/runs?buildUri=${encodeURIComponent(`vstfs:///Build/Build/${proofBuildId}`)}&api-version=7.1`);
  if (!Array.isArray(runs.value) || !runs.value.length) {
    throw new Error('BLOCKED: the Azure job cannot verify recorded test runs.');
  }
  const run = runs.value[0];
  if (!Number.isSafeInteger(run.id) || run.id <= 0) throw new Error('BLOCKED: invalid Azure test-run ID.');
  const results = await azure(`test/Runs/${run.id}/results?$top=1&api-version=7.1`);
  if (!Array.isArray(results.value) || !results.value.length) {
    throw new Error('BLOCKED: the Azure job cannot verify recorded test results.');
  }
  console.log('PASS: Azure job authorization reads pipeline 3175 build, test runs and results.');
  return { state: 'AUTHENTICATION_VERIFIED', repository, samplePipeline: 3175, proofBuildId,
    githubMutationPerformed: false, credentialsPersisted: false };
}

async function main(task) {
  if (task.getVariable('System.TeamProjectId') !== project ||
      task.getVariable('Build.Repository.Name') !== repository ||
      task.getVariable('Build.SourceBranch') !== 'refs/heads/ci/maintenance-azure-oauth') {
    throw new Error('BLOCKED: task execution is restricted to the approved project, fork and trusted test branch.');
  }
  const endpoint = task.getInput('githubConnection', true);
  if (task.getEndpointAuthorizationScheme(endpoint, false) !== 'OAuth') {
    throw new Error('BLOCKED: the GitHub connection must use user OAuth, not an installation token or PAT.');
  }
  const githubToken = task.getEndpointAuthorizationParameter(endpoint, 'AccessToken', false);
  const azureToken = task.getEndpointAuthorizationParameter('SYSTEMVSSCONNECTION', 'AccessToken', false);
  task.setSecret(githubToken);
  task.setSecret(azureToken);
  console.log(JSON.stringify(await prove({ githubToken, azureToken })));
}

module.exports = { prove, main, requestJson };
if (require.main === module) {
  const task = require('azure-pipelines-task-lib/task');
  main(task).catch(error => task.setResult(task.TaskResult.Failed, error.message));
}
