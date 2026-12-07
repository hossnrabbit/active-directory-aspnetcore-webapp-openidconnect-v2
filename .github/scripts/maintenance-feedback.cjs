const { createHash } = require('node:crypto');
const { repository, azureResults } = require('./maintenance-review-loop.cjs');

const azureRoot = 'https://dev.azure.com/IdentityDivision/a7934fdd-dcde-4492-a406-7fad6ac00e17/_apis';
const requiredWorkflows = ['Maintenance validation', '.NET'];
const repairMarker = /<!-- maintenance-repair:v1 head=([a-f0-9]{40}) cycle=([0-9]+) -->/;
const actor = 'hossnrabbit';
const optedIn = pr => pr.state === 'open' && !pr.merged && pr.base?.repo?.full_name === repository &&
  pr.base.ref === 'master' && pr.head?.repo?.full_name === repository &&
  pr.head.ref.startsWith('copilot/') && pr.body?.includes('<!-- maintenance-autonomy:v1 -->') &&
  [actor, 'Copilot', 'copilot-swe-agent[bot]'].includes(pr.user?.login);

function decideFeedback({ pr, runs, comments, status, build, now = Date.now() }) {
  if (!optedIn(pr)) return { state: 'SKIP' };
  if (!/^[a-f0-9]{40}$/.test(pr.head.sha) || !/^[a-f0-9]{40}$/.test(pr.merge_commit_sha || '')) {
    return { state: 'WAIT', reason: 'PR merge revision is not available' };
  }
  const agents = runs.filter(run => run.event === 'dynamic' &&
    run.path === 'dynamic/copilot-swe-agent/copilot' && run.head_branch === pr.head.ref)
    .sort((a, b) => b.id - a.id);
  if (agents.some(run => run.conclusion === 'cancelled')) {
    return { state: 'BLOCKED', reason: 'Cancelled agent work requires maintainer intervention' };
  }
  if (agents.some(run => run.status !== 'completed')) return { state: 'WAIT', reason: 'Copilot workflow is active' };
  if (agents.some(run => run.conclusion === 'action_required')) {
    return { state: 'BLOCKED', reason: 'Agent workflow requires human execution approval' };
  }
  if (!agents.length) return { state: 'BLOCKED', reason: 'Cannot verify completed Copilot work on this branch' };
  if (pr.changed_files === 0) {
    return { state: 'BLOCKED', reason: 'HARNESS_DIAGNOSTIC_REQUIRED: completed update published no changes' };
  }
  const gates = requiredWorkflows.map(name => runs.filter(run => run.name === name &&
    run.event === 'pull_request' && run.head_sha === pr.head.sha).sort((a, b) => b.id - a.id)[0]);
  if (gates.some(run => ['cancelled', 'action_required'].includes(run?.conclusion))) {
    return { state: 'BLOCKED', reason: 'Validation was cancelled or requires human execution approval' };
  }
  if (gates.some(run => !run || run.status !== 'completed') || status?.state === 'pending') {
    return { state: 'WAIT', reason: 'Current-head validation is pending' };
  }
  const failed = gates.filter(run => run.conclusion !== 'success');
  if (failed.some(run => !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1)) {
    return { state: 'BLOCKED', reason: 'Cannot verify the persisted workflow attempt count' };
  }
  if (failed.some(run => run.run_attempt < 3)) {
    if (failed.some(run => run.run_attempt < 3 && (!Number.isFinite(Date.parse(run.updated_at)) ||
        now - Date.parse(run.updated_at) > 30 * 60 * 1000))) {
      return { state: 'BLOCKED', reason: 'HARNESS_DIAGNOSTIC_REQUIRED: bounded CI retry did not run; check the default-branch handler and permissions' };
    }
    return { state: 'WAIT', reason: 'Bounded GitHub CI retry workflow has not exhausted its three attempts' };
  }
  if (build && (build.definition?.id !== 3175 || build.reason !== 'pullRequest' ||
      build.repository?.type !== 'GitHub' || build.repository.id !== repository ||
      build.sourceBranch !== `refs/pull/${pr.number}/merge` || build.sourceVersion !== pr.merge_commit_sha)) {
    return { state: 'BLOCKED', reason: 'Azure result does not match the approved pipeline and current PR merge revision' };
  }
  if (build && (build.result === 'canceled' || build.result === 'cancelled')) {
    return { state: 'BLOCKED', reason: 'Azure validation was cancelled' };
  }
  if (build && build.status !== 'completed') return { state: 'WAIT', reason: 'Azure validation is pending' };
  if (status?.state === 'success' && build?.result !== 'succeeded') {
    return { state: 'BLOCKED', reason: 'Azure success status is inconsistent with its protected build result' };
  }
  const azureFailed = status && ['failure', 'error'].includes(status.state);
  if (azureFailed && (!build || !['failed', 'partiallySucceeded'].includes(build.result))) {
    return { state: 'BLOCKED', reason: 'Azure failure status has no matching completed failed build' };
  }
  const agentFailed = ['failure', 'timed_out', 'startup_failure'].includes(agents[0].conclusion);
  if (!failed.length && !azureFailed && !agentFailed) return { state: 'IDLE', reason: 'No completed failed required validation' };
  const attempts = comments.filter(comment => comment.user?.login === actor && repairMarker.test(comment.body || ''));
  const cycle = Math.max(0, ...attempts.map(comment => Number(comment.body.match(repairMarker)[2]))) + 1;
  if (cycle > 3) return { state: 'BLOCKED', reason: 'Three same-PR repair cycles exhausted across heads and sessions' };
  const failures = failed.map(run => ({ kind: 'github-workflow', name: run.name, runId: run.id, attempt: run.run_attempt }));
  if (azureFailed) failures.push({ kind: 'azure-samples', buildId: build.id });
  if (agentFailed) failures.push({ kind: 'harness-or-agent-workflow', runId: agents[0].id });
  const key = createHash('sha256').update(JSON.stringify({ head: pr.head.sha, failures })).digest('hex');
  const previous = attempts.sort((a, b) => b.id - a.id)[0];
  if (previous && (!Number.isFinite(Date.parse(agents[0].created_at)) ||
      !Number.isFinite(Date.parse(previous.created_at)))) {
    return { state: 'BLOCKED', reason: 'Cannot verify agent ordering after previous feedback' };
  }
  if (previous && Date.parse(agents[0].created_at) <= Date.parse(previous.created_at)) {
    return now - Date.parse(previous.created_at) > 30 * 60 * 1000 ?
      { state: 'BLOCKED', reason: 'HARNESS_DIAGNOSTIC_REQUIRED: no new Copilot workflow observed after feedback' } :
      { state: 'WAIT', reason: 'Awaiting the previously requested Copilot session' };
  }
  if (previous?.body.match(repairMarker)[1] === pr.head.sha) {
    return { state: 'BLOCKED', reason: 'HARNESS_DIAGNOSTIC_REQUIRED: repair ended without changing this head' };
  }
  if (attempts.some(comment => comment.body.includes(`<!-- maintenance-signal:v1 key=${key} -->`))) {
    return { state: 'WAIT', reason: 'This validation failure was already reported' };
  }
  return { state: 'NOTIFY', number: pr.number, head: pr.head.sha, merge: pr.merge_commit_sha, cycle, key, failures };
}

async function requestJson(url, token) {
  let response;
  try {
    response = await fetch(url, { headers: { Accept: 'application/json',
      'User-Agent': 'identity-samples-maintenance-feedback',
      ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    redirect: 'error', signal: AbortSignal.timeout(30000) });
  } catch {
    throw new Error(`BLOCKED: request failed for ${new URL(url).pathname}; no protected response disclosed.`);
  }
  if (!response.ok) throw new Error(`BLOCKED: HTTP ${response.status} for ${new URL(url).pathname}; no protected response disclosed.`);
  try {
    return await response.json();
  } catch {
    throw new Error(`BLOCKED: invalid JSON from ${new URL(url).pathname}; no protected response disclosed.`);
  }
}

async function loadAzureBuild(ado, status, pr) {
  const url = new URL(status.target_url);
  const project = 'a7934fdd-dcde-4492-a406-7fad6ac00e17';
  if (url.protocol !== 'https:' || url.username || url.password ||
      !((url.hostname === 'dev.azure.com' && url.pathname === `/IdentityDivision/${project}/_build/results`) ||
        (url.hostname.toLowerCase() === 'identitydivision.visualstudio.com' && url.pathname === `/${project}/_build/results`))) {
    throw new Error('BLOCKED: unapproved Azure build URL.');
  }
  const id = url.searchParams.get('buildId');
  if (!/^[1-9][0-9]*$/.test(id || '')) throw new Error('BLOCKED: invalid Azure build ID.');
  const build = await ado(`/build/builds/${id}?api-version=7.1`);
  if (build.definition?.id !== 3175 || build.repository?.id !== repository ||
      build.repository?.type !== 'GitHub' || build.reason !== 'pullRequest' ||
      build.sourceVersion !== pr.merge_commit_sha || build.sourceBranch !== `refs/pull/${pr.number}/merge`) {
    throw new Error('BLOCKED: Azure evidence does not match this current PR merge revision.');
  }
  return { id, build };
}

async function collectAzureEvidence(ado, status, pr) {
  const { id, build } = await loadAzureBuild(ado, status, pr);
  const cache = new Map([[`/build/builds/${id}?api-version=7.1`, build]]);
  const load = async path => { const result = await ado(path); cache.set(path, result); return result; };
  const runs = await load(`/test/runs?buildUri=${encodeURIComponent(`vstfs:///Build/Build/${id}`)}&includeRunDetails=true&api-version=7.1`);
  if (!Array.isArray(runs.value) || runs.value.length > 20) throw new Error('BLOCKED: missing or excessive Azure test runs.');
  for (const run of runs.value) {
    if (!Number.isSafeInteger(run.id) || run.id <= 0) throw new Error('BLOCKED: invalid test-run ID.');
    if (status.state !== 'success') await load(`/test/runs/${run.id}/results?outcomes=Failed&$top=100&api-version=7.1`);
  }
  if (status.state !== 'success') await load(`/build/builds/${id}/timeline?api-version=7.1`);
  return azureResults(path => {
    if (!cache.has(path)) throw new Error('BLOCKED: uncollected Azure evidence endpoint.');
    return cache.get(path);
  }, status, pr, pr.number);
}

function setVariable(name, value) {
  const escaped = String(value).replaceAll('%', '%AZP25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  console.log(`##vso[task.setvariable variable=${name}]${escaped}`);
}

async function scan({ github, ado, emit = setVariable, now } = {}) {
  const pulls = await github(`/pulls?state=open&base=master&per_page=100`);
  if (!Array.isArray(pulls) || pulls.length >= 100) throw new Error('BLOCKED: missing or truncated open-PR response.');
  let blocked;
  async function snapshot(number) {
    const pr = await github(`/pulls/${number}`);
    if (!optedIn(pr)) return { pr, runs: [], comments: [], now };
    const runs = await github(`/actions/runs?branch=${encodeURIComponent(pr.head.ref)}&per_page=100`);
    const comments = await github(`/issues/${number}/comments?per_page=100`);
    const statuses = await github(`/commits/${pr.head.sha}/statuses?per_page=100`);
    if (!Array.isArray(runs.workflow_runs) || runs.total_count > 100 ||
        !Array.isArray(comments) || comments.length >= 100 || !Array.isArray(statuses) || statuses.length >= 100) {
      throw new Error('BLOCKED: incomplete validation metadata.');
    }
    const status = statuses.filter(item => item.context === 'IdentitySamples-AspNetCore-WebApp-OIDC-E2E')
      .sort((a, b) => b.id - a.id)[0];
    let build;
    if (status && status.state !== 'pending') {
      ({ build } = await loadAzureBuild(ado, status, pr));
      if (status.state === 'success' && build.status === 'completed') await collectAzureEvidence(ado, status, pr);
    }
    return { pr, runs: runs.workflow_runs, comments, status, build, now };
  }
  for (const pull of pulls.filter(optedIn)) {
    const state = await snapshot(pull.number);
    const decision = decideFeedback(state);
    console.log(JSON.stringify({ number: pull.number, ...decision }));
    if (decision.state === 'BLOCKED') blocked = decision;
    if (decision.state !== 'NOTIFY') continue;
    const evidence = { head: decision.head, mergeSha: decision.merge, failures: decision.failures };
    if (state.status && ['failure', 'error'].includes(state.status.state)) {
      evidence.azure = await collectAzureEvidence(ado, state.status, state.pr);
    }
    const confirmed = decideFeedback(await snapshot(pull.number));
    if (confirmed.state !== 'NOTIFY' || confirmed.key !== decision.key ||
        confirmed.cycle !== decision.cycle || confirmed.merge !== decision.merge) {
      console.log('WAIT: validation changed during evidence collection; no feedback posted.');
      continue;
    }
    const serialized = JSON.stringify(evidence);
    if (serialized.length > 16000) throw new Error('BLOCKED: sanitized feedback exceeds the bounded comment size.');
    emit('maintenancePr', decision.number);
    emit('maintenanceHead', decision.head);
    emit('maintenanceCycle', decision.cycle);
    emit('maintenanceSignal', decision.key);
    emit('maintenanceEvidence', serialized);
    emit('maintenanceReady', 'true');
    return decision;
  }
  return blocked || { state: 'IDLE', reason: 'No unreported eligible validation failures' };
}

async function verifyAzureReadAccess(ado) {
  const builds = await ado('/build/builds?definitions=3175&statusFilter=completed&resultFilter=succeeded&$top=1&api-version=7.1');
  const build = builds.value?.[0];
  if (!Number.isSafeInteger(build?.id) || build.id <= 0 ||
      build.definition?.id !== 3175 || build.repository?.id !== repository) {
    throw new Error('BLOCKED: no approved reference build to verify Azure read access.');
  }
  const runs = await ado(`/test/runs?buildUri=${encodeURIComponent(`vstfs:///Build/Build/${build.id}`)}&api-version=7.1`);
  const run = runs.value?.[0];
  if (!Number.isSafeInteger(run?.id) || run.id <= 0) throw new Error('BLOCKED: reference build has no readable test runs.');
  const results = await ado(`/test/runs/${run.id}/results?$top=1&api-version=7.1`);
  if (!Array.isArray(results.value)) throw new Error('BLOCKED: test-result read capability did not verify.');
  console.log('Azure build/test reads verified; the reference build is not candidate evidence.');
}

module.exports = { decideFeedback, collectAzureEvidence, scan, verifyAzureReadAccess };
if (require.main === module) {
  if (process.env.BUILD_REPOSITORY_NAME !== repository ||
      process.env.BUILD_SOURCEBRANCH !== 'refs/heads/ci/maintenance-azure-oauth' ||
      !process.env.SYSTEM_ACCESSTOKEN) {
    throw new Error('BLOCKED: trusted fork controller branch and Azure job authorization are required.');
  }
  const ado = path => requestJson(`${azureRoot}${path}`, process.env.SYSTEM_ACCESSTOKEN);
  verifyAzureReadAccess(ado).then(() => scan({
    github: path => requestJson(`https://api.github.com/repos/${repository}${path}`), ado }))
    .then(result => { console.log(JSON.stringify(result)); if (result.state === 'BLOCKED') process.exitCode = 1; })
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
