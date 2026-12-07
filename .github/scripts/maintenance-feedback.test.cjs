const { test } = require('node:test');
const assert = require('node:assert/strict');
const { repository } = require('./maintenance-review-loop.cjs');
const { decideFeedback, collectAzureEvidence, scan, verifyAzureReadAccess } = require('./maintenance-feedback.cjs');

function fixture(letter = 'a') {
  const sha = letter.repeat(40);
  return {
    pr: { number: 10, state: 'open', changed_files: 1, merge_commit_sha: 'f'.repeat(40),
      user: { login: 'Copilot' }, body: '<!-- maintenance-autonomy:v1 -->',
      base: { ref: 'master', repo: { full_name: repository } },
      head: { ref: 'copilot/update-samples', sha, repo: { full_name: repository } } },
    runs: [
      { id: 1, event: 'dynamic', path: 'dynamic/copilot-swe-agent/copilot',
        head_branch: 'copilot/update-samples', status: 'completed', conclusion: 'success',
        created_at: '2026-12-07T12:00:00Z' },
      { id: 2, name: 'Maintenance validation', event: 'pull_request', head_sha: sha,
        status: 'completed', conclusion: 'failure', run_attempt: 3, updated_at: '2026-12-07T12:00:00Z' },
      { id: 3, name: '.NET', event: 'pull_request', head_sha: sha,
        status: 'completed', conclusion: 'success', run_attempt: 1 }
    ],
    comments: [], now: Date.parse('2026-12-07T12:01:00Z')
  };
}
function comment(plan, id = 1) {
  return { id, user: { login: 'hossnrabbit' }, created_at: '2026-12-07T11:00:00Z',
    body: `<!-- maintenance-repair:v1 head=${plan.head} cycle=${plan.cycle} -->\n<!-- maintenance-signal:v1 key=${plan.key} -->` };
}

test('completed exhausted current-head CI failure produces generated evidence, not a bespoke prompt', () => {
  const result = decideFeedback(fixture());
  assert.equal(result.state, 'NOTIFY');
  assert.equal(result.cycle, 1);
  assert.deepEqual(result.failures, [{ kind: 'github-workflow', name: 'Maintenance validation', runId: 2, attempt: 3 }]);
  assert.equal(result.body, undefined);
});
test('closed, merged, wrong-base, external-repo and unmarked PRs never receive feedback', () => {
  for (const change of [
    pr => { pr.state = 'closed'; }, pr => { pr.merged = true; },
    pr => { pr.base.ref = 'test/idweb-harness-e2e'; },
    pr => { pr.head.repo.full_name = 'other/repo'; }, pr => { pr.body = ''; }
  ]) {
    const state = fixture(); change(state.pr);
    assert.equal(decideFeedback(state).state, 'SKIP');
  }
});
test('stale-head failures, active agents, pending checks and unexhausted CI retries do not dispatch', () => {
  for (const change of [
    state => { state.runs[1].head_sha = 'b'.repeat(40); },
    state => { state.runs[0].status = 'in_progress'; },
    state => { state.runs[2].status = 'queued'; },
    state => { state.runs[1].run_attempt = 2; }
  ]) {
    const state = fixture(); change(state);
    assert.equal(decideFeedback(state).state, 'WAIT');
  }
});
test('agent cancellation, CI cancellation and execution approval are blockers, never repair requests', () => {
  for (const index of [0, 1]) for (const conclusion of ['cancelled', 'action_required']) {
    const state = fixture(); state.runs[index].conclusion = conclusion;
    assert.equal(decideFeedback(state).state, 'BLOCKED');
  }
});
test('missing agent observation and empty updates require harness diagnosis', () => {
  const state = fixture(); state.runs.shift();
  assert.equal(decideFeedback(state).state, 'BLOCKED');
  const empty = fixture(); empty.pr.changed_files = 0;
  assert.match(decideFeedback(empty).reason, /HARNESS_DIAGNOSTIC_REQUIRED/);
});
test('same failure is idempotent and only trusted feedback consumes the budget', () => {
  const state = fixture(); const plan = decideFeedback(state);
  state.comments.push(comment(plan));
  state.comments[0].created_at = '2026-12-07T12:00:30Z';
  assert.equal(decideFeedback(state).state, 'WAIT');
  state.comments[0].user.login = 'untrusted';
  assert.equal(decideFeedback(state).cycle, 1);
});
test('exactly three repair requests survive changing heads and agent sessions; a fourth is blocked', () => {
  const history = [];
  for (const [index, letter] of ['a', 'b', 'c', 'd'].entries()) {
    const state = fixture(letter); state.comments = structuredClone(history);
    const result = decideFeedback(state);
    if (index === 3) {
      assert.equal(result.state, 'BLOCKED'); assert.match(result.reason, /Three same-PR/);
    } else {
      assert.equal(result.state, 'NOTIFY'); assert.equal(result.cycle, index + 1);
      history.push(comment(result, index + 1));
    }
  }
});
test('a session that never starts or completes without a changed head is a harness blocker', () => {
  const state = fixture();
  state.comments.push(comment(decideFeedback(state)));
  assert.match(decideFeedback(state).reason, /without changing this head/);
  state.runs[0].created_at = '2026-12-07T10:00:00Z';
  assert.match(decideFeedback(state).reason, /no new Copilot workflow/);
});
test('ambiguous agent or feedback ordering cannot authorize another repair cycle', () => {
  for (const change of [
    state => { delete state.runs[0].created_at; },
    state => { delete state.comments[0].created_at; }
  ]) {
    const state = fixture();
    state.comments.push(comment({ ...decideFeedback(state), head: 'b'.repeat(40) }));
    change(state);
    assert.equal(decideFeedback(state).state, 'BLOCKED');
  }
});
test('Azure failures require the exact pipeline, repository, merge revision and terminal failed build', () => {
  const original = fixture();
  original.runs[1].conclusion = 'success';
  original.status = { state: 'failure' };
  original.build = { id: 100, definition: { id: 3175 }, reason: 'pullRequest',
    repository: { type: 'GitHub', id: repository }, sourceBranch: 'refs/pull/10/merge',
    sourceVersion: original.pr.merge_commit_sha, status: 'completed', result: 'failed' };
  assert.deepEqual(decideFeedback(original).failures, [{ kind: 'azure-samples', buildId: 100 }]);
  for (const change of [
    state => { state.build.sourceVersion = 'a'.repeat(40); },
    state => { state.build.definition.id = 1; },
    state => { state.build.result = 'canceled'; },
    state => { delete state.build; }
  ]) {
    const state = structuredClone(original); change(state);
    assert.equal(decideFeedback(state).state, 'BLOCKED');
  }
  original.build.status = 'inProgress';
  assert.equal(decideFeedback(original).state, 'WAIT');
});
test('unapproved Azure result URLs never cause a protected request', async () => {
  let requests = 0;
  await assert.rejects(collectAzureEvidence(async () => { requests++; }, {
    target_url: 'https://untrusted.example/_build/results?buildId=1'
  }, fixture().pr), /unapproved/);
  assert.equal(requests, 0);
});
test('asynchronous Azure collection relays sanitized current-merge diagnostics, never raw protected errors', async () => {
  const state = fixture();
  const status = { state: 'failure', target_url:
    'https://dev.azure.com/IdentityDivision/a7934fdd-dcde-4492-a406-7fad6ac00e17/_build/results?buildId=100' };
  const evidence = await collectAzureEvidence(async path => {
    if (path.includes('/timeline?')) return { records: [] };
    if (path.startsWith('/build/')) return { definition: { id: 3175 }, reason: 'pullRequest',
      sourceBranch: 'refs/pull/10/merge', sourceVersion: state.pr.merge_commit_sha,
      repository: { type: 'GitHub', id: repository }, status: 'completed', result: 'failed' };
    if (path.includes('/results?')) return { value: [{ testCaseTitle: 'SignInSmokeTests.SignIn',
      errorMessage: 'AADSTS50076 secret_canary', stackTrace: 'SignInSmokeTests.cs:line 42 secret_canary' }] };
    return { value: [{ id: 1, name: 'Sample E2E offline checks', totalTests: 10, passedTests: 9 }] };
  }, status, state.pr);
  assert.equal(evidence.buildId, 100);
  assert.equal(evidence.mergeSha, state.pr.merge_commit_sha);
  assert.deepEqual(evidence.tests[0].codes, ['AADSTS50076']);
  assert.equal(evidence.tests[0].location, 'SignInSmokeTests.cs:line 42');
  assert.ok(!JSON.stringify(evidence).includes('secret_canary'));
});
test('asynchronous green Azure collection preserves the exact 10/30/10, eleven-run success contract', async () => {
  const state = fixture();
  const samples = { API_MYORG: 5, API_ANYORG: 6, CLIENT_MYORG: 2, CLIENT_ANYORG: 2,
    ROLES: 3, GROUPS: 4, MULTI_API: 2, HYBRID: 2, BFF: 4 };
  const runs = [
    ['Sample E2E offline checks', 10],
    ...Object.entries(samples).map(([id, count]) => [`Mocked functional sample checks (not live E2E): ${id}`, count]),
    ['Live sample flows (ten required cases across eleven projects)', 10]
  ].map(([name, count], index) => ({ id: index + 1, name, totalTests: count, passedTests: count, state: 'Completed' }));
  const result = await collectAzureEvidence(async path => {
    if (path.startsWith('/build/')) return { definition: { id: 3175 }, reason: 'pullRequest',
      sourceBranch: 'refs/pull/10/merge', sourceVersion: state.pr.merge_commit_sha,
      repository: { type: 'GitHub', id: repository }, status: 'completed', result: 'succeeded' };
    if (path.startsWith('/test/runs?')) return { value: runs };
    throw new Error('Successful evidence should not fetch private failure logs.');
  }, { state: 'success', target_url:
    'https://dev.azure.com/IdentityDivision/a7934fdd-dcde-4492-a406-7fad6ac00e17/_build/results?buildId=100' }, state.pr);
  assert.deepEqual(result, { buildId: 100, mergeSha: state.pr.merge_commit_sha, totalTests: 50, passedTests: 50 });
});
test('missing CI retry execution surfaces a harness failure instead of waiting indefinitely', () => {
  const state = fixture(); state.runs[1].run_attempt = 1; state.now += 60 * 60 * 1000;
  assert.match(decideFeedback(state).reason, /bounded CI retry did not run/);
});
function fakeGitHub(state, mutate) {
  let snapshots = 0;
  return async path => {
    if (path.startsWith('/pulls?')) return [state.pr];
    if (path === '/pulls/10') {
      snapshots++;
      const pr = structuredClone(state.pr);
      if (mutate && snapshots > 1) mutate(pr);
      return pr;
    }
    if (path.startsWith('/actions/runs?')) return { total_count: state.runs.length, workflow_runs: state.runs };
    if (path.startsWith('/issues/')) return state.comments;
    if (path.startsWith('/commits/')) return [];
    throw new Error(`Unexpected request: ${path}`);
  };
}
test('scanner emits only generated notification data and rechecks the head before publication', async () => {
  const values = {};
  const result = await scan({ github: fakeGitHub(fixture()), emit: (name, value) => { values[name] = value; } });
  assert.equal(result.state, 'NOTIFY');
  assert.equal(values.maintenanceReady, 'true');
  assert.equal(JSON.parse(values.maintenanceEvidence).head, result.head);
  const stale = {};
  await scan({ github: fakeGitHub(fixture(), pr => { pr.head.sha = 'b'.repeat(40); }),
    emit: (name, value) => { stale[name] = value; } });
  assert.deepEqual(stale, {});
});
test('scanner does not touch closed PRs and fails closed on truncated metadata', async () => {
  const state = fixture(); state.pr.state = 'closed';
  assert.equal((await scan({ github: async () => [state.pr] })).state, 'IDLE');
  await assert.rejects(scan({ github: async () => Array(100).fill(state.pr) }), /truncated/);
});
test('hosted permission preflight actually reads build, test-run and test-result APIs without publishing them', async () => {
  const paths = [];
  await verifyAzureReadAccess(async path => {
    paths.push(path);
    if (path.startsWith('/build/')) return { value: [{ id: 100, definition: { id: 3175 }, repository: { id: repository } }] };
    if (path.includes('/results?')) return { value: [] };
    return { value: [{ id: 101 }] };
  });
  assert.equal(paths.length, 3);
  assert.ok(paths[2].includes('/test/runs/101/results?'));
  await assert.rejects(verifyAzureReadAccess(async () => { throw new Error('HTTP 403'); }), /HTTP 403/);
});
