const { test } = require('node:test');
const assert = require('node:assert/strict');
const { repository } = require('./maintenance-review-loop.cjs');
const { retryFailedCi } = require('./maintenance-ci-retry.cjs');

function setup(attempt = 1) {
  const run = { id: 100, head_sha: 'a'.repeat(40), head_branch: 'copilot/update',
    event: 'pull_request', name: 'Maintenance validation',
    head_repository: { full_name: repository }, status: 'completed',
    conclusion: 'failure', run_attempt: attempt };
  const pr = { number: 10, state: 'open', body: '<!-- maintenance-autonomy:v1 -->',
    base: { ref: 'master' },
    head: { sha: run.head_sha, repo: { full_name: repository } } };
  const event = { repository: { full_name: repository }, workflow_run: structuredClone(run) };
  const posts = [];
  let currentPr = pr;
  const api = async (path, body) => {
    if (body) { posts.push(path); return null; }
    if (path.includes('/actions/runs?')) return { total_count: 1, workflow_runs: [
      { event: 'dynamic', path: 'dynamic/copilot-swe-agent/copilot', head_branch: run.head_branch, conclusion: 'success' }
    ] };
    if (path.includes('/jobs?')) return { total_count: 1, jobs: [{ conclusion: 'failure' }] };
    if (path.includes('/actions/runs/')) return run;
    if (path.includes('/pulls?')) return [pr];
    if (path.endsWith('/pulls/10')) return currentPr;
    throw new Error(`Unexpected endpoint: ${path}`);
  };
  return { event, run, pr, api, posts, setFreshPr: value => { currentPr = value; } };
}
test('native failed-job retries stop at three total persisted attempts', async () => {
  for (const attempt of [1, 2, 3, 4]) {
    const state = setup(attempt);
    const result = await retryFailedCi(state.api, state.event);
    assert.equal(result.state, attempt < 3 ? 'RETRIED' : 'EXHAUSTED');
    assert.equal(state.posts.length, attempt < 3 ? 1 : 0);
  }
});
test('an observed cancelled agent blocks CI retries even when its published head failed validation', async () => {
  const state = setup();
  const api = (path, body) => path.includes('/actions/runs?') ?
    { total_count: 1, workflow_runs: [{ event: 'dynamic', path: 'dynamic/copilot-swe-agent/copilot',
      head_branch: state.run.head_branch, conclusion: 'cancelled' }] } : state.api(path, body);
  assert.equal((await retryFailedCi(api, state.event)).state, 'BLOCKED');
  assert.deepEqual(state.posts, []);
});
test('cancellation during the final observation prevents the rerun mutation', async () => {
  const state = setup(); let observations = 0;
  const api = (path, body) => path.includes('/actions/runs?') && ++observations === 2 ?
    { total_count: 1, workflow_runs: [{ event: 'dynamic', path: 'dynamic/copilot-swe-agent/copilot',
      head_branch: state.run.head_branch, conclusion: 'cancelled' }] } : state.api(path, body);
  assert.equal((await retryFailedCi(api, state.event)).state, 'BLOCKED');
  assert.deepEqual(state.posts, []);
});
test('duplicate completion events cannot spend another retry after run_attempt advances', async () => {
  const state = setup(); state.run.run_attempt++;
  assert.equal((await retryFailedCi(state.api, state.event)).state, 'WAIT');
  assert.deepEqual(state.posts, []);
});
test('startup failure without a runnable failed job is a harness blocker, not a blind retry', async () => {
  const state = setup();
  const api = (path, body) => path.includes('/jobs?') ? { total_count: 0, jobs: [] } : state.api(path, body);
  assert.equal((await retryFailedCi(api, state.event)).state, 'BLOCKED');
  assert.deepEqual(state.posts, []);
});
test('external repositories, dynamic agent runs, cancellation and approvals never trigger CI retries', async () => {
  for (const change of [
    state => { state.event.workflow_run.head_repository.full_name = 'other/repo'; },
    state => { state.event.workflow_run.event = 'dynamic'; },
    state => { state.run.conclusion = 'cancelled'; },
    state => { state.run.conclusion = 'action_required'; }
  ]) {
    const state = setup(); change(state);
    assert.equal((await retryFailedCi(state.api, state.event)).state, 'SKIP');
    assert.equal(state.posts.length, 0);
  }
});
test('closed or superseded current PRs are rechecked immediately before the retry mutation', async () => {
  for (const change of [pr => { pr.state = 'closed'; }, pr => { pr.head.sha = 'b'.repeat(40); }]) {
    const state = setup(); const fresh = structuredClone(state.pr); change(fresh); state.setFreshPr(fresh);
    assert.equal((await retryFailedCi(state.api, state.event)).state, 'WAIT');
    assert.deepEqual(state.posts, []);
  }
});
