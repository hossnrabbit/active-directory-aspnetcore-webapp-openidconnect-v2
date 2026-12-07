const { client, repository } = require('./maintenance-review-loop.cjs');

async function retryFailedCi(api, event) {
  const source = event.workflow_run;
  if (event.repository?.full_name !== repository || source?.head_repository?.full_name !== repository ||
      source.event !== 'pull_request' || !source.head_branch?.startsWith('copilot/') ||
      !['Maintenance validation', '.NET'].includes(source.name) ||
      !Number.isSafeInteger(source.id) || source.id <= 0) return { state: 'SKIP' };
  const run = await api(`repos/${repository}/actions/runs/${source.id}`);
  if (run.head_sha !== source.head_sha || run.run_attempt !== source.run_attempt ||
      run.status !== 'completed') return { state: 'WAIT', reason: 'Workflow or attempt changed' };
  if (!['failure', 'timed_out', 'startup_failure'].includes(run.conclusion)) {
    return { state: 'SKIP', reason: 'Not a retryable failure; cancellation and approval are never bypassed' };
  }
  if (!Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) throw new Error('BLOCKED: missing persisted CI attempt count.');
  if (run.run_attempt >= 3) return { state: 'EXHAUSTED', run: run.id, attempts: run.run_attempt };
  async function agentAllowsRetry() {
    const workflows = await api(`repos/${repository}/actions/runs?branch=${encodeURIComponent(run.head_branch)}&per_page=100`);
    if (!Array.isArray(workflows.workflow_runs) || workflows.total_count > 100) throw new Error('BLOCKED: incomplete agent workflow metadata.');
    const agents = workflows.workflow_runs.filter(item => item.event === 'dynamic' &&
      item.path === 'dynamic/copilot-swe-agent/copilot' && item.head_branch === run.head_branch);
    return agents.length > 0 && !agents.some(item => ['cancelled', 'action_required'].includes(item.conclusion));
  }
  if (!await agentAllowsRetry()) {
    return { state: 'BLOCKED', reason: 'Missing agent observation, cancellation or execution approval prevents CI retries' };
  }
  const pulls = await api(`repos/${repository}/pulls?state=open&base=master&head=${encodeURIComponent(`hossnrabbit:${run.head_branch}`)}&per_page=100`);
  if (!Array.isArray(pulls) || pulls.length >= 100) throw new Error('BLOCKED: truncated PR lookup.');
  const matches = pulls.filter(pr => pr.head?.repo?.full_name === repository && pr.head.sha === run.head_sha &&
    pr.state === 'open' && pr.body?.includes('<!-- maintenance-autonomy:v1 -->'));
  if (matches.length !== 1) return { state: 'SKIP', reason: 'Not a unique open current-head maintenance PR' };
  const jobs = await api(`repos/${repository}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
  if (!Array.isArray(jobs.jobs) || jobs.total_count > 100) throw new Error('BLOCKED: truncated CI job response.');
  if (!jobs.jobs.some(job => ['failure', 'timed_out'].includes(job.conclusion))) {
    return { state: 'BLOCKED', reason: 'HARNESS_DIAGNOSTIC_REQUIRED: workflow has no retryable failed job' };
  }
  if (jobs.jobs.some(job => ['cancelled', 'action_required'].includes(job.conclusion))) {
    return { state: 'BLOCKED', reason: 'CI job was cancelled or needs execution approval' };
  }
  const fresh = await api(`repos/${repository}/pulls/${matches[0].number}`);
  const latest = await api(`repos/${repository}/actions/runs/${run.id}`);
  if (fresh.state !== 'open' || fresh.head.sha !== run.head_sha ||
      fresh.head.repo?.full_name !== repository || fresh.base?.ref !== 'master' ||
      !fresh.body?.includes('<!-- maintenance-autonomy:v1 -->') ||
      latest.status !== 'completed' || latest.run_attempt !== run.run_attempt) return { state: 'WAIT', reason: 'Candidate or attempt changed before retry' };
  if (!await agentAllowsRetry()) return { state: 'BLOCKED', reason: 'Agent cancellation or approval changed before retry' };
  await api(`repos/${repository}/actions/runs/${run.id}/rerun-failed-jobs`, {});
  return { state: 'RETRIED', run: run.id, attempt: run.run_attempt + 1, limit: 3 };
}

module.exports = { retryFailedCi };
if (require.main === module) {
  const event = JSON.parse(require('node:fs').readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  retryFailedCi(client(), event).then(result => {
    console.log(JSON.stringify(result));
    if (result.state === 'BLOCKED') process.exitCode = 1;
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
