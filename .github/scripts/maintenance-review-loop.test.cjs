const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { client, decide, reconcile: controllerReconcile, repository, optIn, watch, azureClient, azureResults } = require('./maintenance-review-loop.cjs');
const head = 'a'.repeat(40);
const reviewer = 'copilot-pull-request-reviewer[bot]';
const implementer = 'copilot-swe-agent[bot]';

function reconcile(api, number, publish = false, pending = new Set(), ado) {
  if (ado !== undefined) return controllerReconcile(api, number, publish, pending, ado);
  let sample;
  const observedApi = (...args) => {
    const result = api(...args);
    if (args[0].includes('/statuses?')) sample = result.slice().sort((left, right) => right.id - left.id)[0];
    return result;
  };
  const success = successfulAzure();
  const failure = fakeAzure(fixture()).ado;
  return controllerReconcile(observedApi, number, publish, pending,
    endpoint => sample?.state === 'success' ? success(endpoint) : failure(endpoint));
}

function fixture() {
  return { pr: { id: 123, state: 'open', merged: false, changed_files: 13, body: optIn,
    user: { login: implementer }, base: { ref: 'master', repo: { full_name: repository } },
    merge_commit_sha: 'b'.repeat(40),
    head: { sha: head, ref: 'copilot/test-upgrade', repo: { full_name: repository } } },
  actor: 'maintainer', permission: 'write', tasks: [], comments: [], runs: [],
  statuses: [{ id: 100, context: 'IdentitySamples-AspNetCore-WebApp-OIDC-E2E', state: 'success',
    target_url: 'https://identitydivision.visualstudio.com/a7934fdd-dcde-4492-a406-7fad6ac00e17/_build/results?buildId=1735636' }],
  checks: ['validate-harness', 'build-retained-applications', 'build'].map((name, index) =>
    ({ name, id: index + 1, status: 'completed', conclusion: 'success' })),
  reviews: [{ id: 1, user: { login: reviewer }, commit_id: head, state: 'COMMENTED' }],
  threads: [{ isResolved: false, comments: { nodes: [
    { author: { login: 'copilot-pull-request-reviewer' }, body: 'Check the exception comparison', url: 'https://github.com/example/finding' }
  ] } }] };
}

test('requests one scoped same-PR repair with evidence, checks, metadata and disposition instructions', () => {
  const result = decide(fixture());
  assert.equal(result.state, 'REPAIR');
  assert.equal(result.cycle, 1);
  for (const text of ['@copilot', 'SAME PR', head, 'ORIGINAL', '-Build', 'sample-planner',
    'short title', 'maintenance-disposition:CURRENT_HEAD_SHA', 'Do not create another PR']) {
    assert.ok(result.body.includes(text), text);
  }
});

test('counts trusted durable attempts across heads and stops after three', () => {
  const data = fixture();
  for (let cycle = 1; cycle <= 3; cycle++) {
    assert.equal(decide(data).cycle, cycle);
    data.comments.push({ user: { login: data.actor },
      body: `<!-- maintenance-repair:v1 head=${String(cycle).repeat(40)} cycle=${cycle} -->` });
  }
  assert.equal(decide(data).state, 'BLOCKED');
});

test('duplicate events wait for agent start, then block an unfulfilled completed same-head repair', () => {
  const data = fixture();
  data.comments.push({ user: { login: data.actor }, body: decide(data).body, created_at: '2026-11-30T01:00:00Z' });
  assert.equal(decide(data).state, 'WAIT');
  data.tasks.push({ state: 'completed', created_at: '2026-11-30T01:00:01Z',
    artifacts: [{ type: 'pull', data: { id: data.pr.id } }] });
  assert.equal(decide(data).state, 'BLOCKED');
});

test('untrusted markers and dispositions do not influence state', () => {
  const data = fixture();
  data.comments.push({ user: { login: 'outsider' }, body: decide(data).body });
  data.threads[0].comments.nodes.push({ author: { login: 'outsider' }, body: `<!-- maintenance-disposition:${head} -->` });
  assert.equal(decide(data).cycle, 1);
});

test('completed checks and current-head disposition finish without falsely resolving a thread', () => {
  const data = fixture();
  data.threads[0].comments.nodes.push({ author: { login: 'copilot-swe-agent' }, body: `Source-backed disposition <!-- maintenance-disposition:${head} -->` });
  assert.equal(decide(data).state, 'REVIEWED');
  assert.equal(data.threads[0].isResolved, false);
  data.threads[0].comments.nodes[1].body = `<!-- maintenance-disposition:${'b'.repeat(40)} -->`;
  assert.equal(decide(data).state, 'REPAIR');
});

test('waits for latest required checks and native review bound to the exact head', () => {
  const data = fixture();
  data.reviews[0].commit_id = 'b'.repeat(40);
  assert.equal(decide(data).state, 'WAIT');
  data.checks.push({ name: 'validate-harness', id: 99, status: 'in_progress' });
  assert.equal(decide(data).state, 'WAIT');
});

test('failed CI is actionable even before review, but active or idle agent sessions prevent overlap', () => {
  const data = fixture();
  data.reviews = [];
  data.checks[0].conclusion = 'failure';
  assert.equal(decide(data).state, 'REPAIR');
  for (const state of ['queued', 'in_progress', 'idle', 'waiting_for_user', 'unexpected']) {
    data.tasks = [{ state, artifacts: [{ type: 'pull', data: { id: data.pr.id } }] }];
    assert.equal(decide(data).state, 'WAIT', state);
  }
});

test('closed PR stops without dispatch', () => {
  const data = fixture();
  data.pr.state = 'closed';
  assert.equal(decide(data).state, 'CLOSED');
});

for (const mutation of [
  data => { data.pr.base.ref = 'unapproved-branch'; },
  data => { data.pr.base.repo.full_name = 'Azure-Samples/upstream'; },
  data => { data.pr.head.repo.full_name = 'outsider/fork'; },
  data => { data.pr.head.ref = 'master'; },
  data => { data.pr.body = 'not opted in'; },
  data => { data.actor = 'github-actions[bot]'; }
]) {
  test(`rejects unsafe scope: ${mutation.toString()}`, () => {
    const data = fixture();
    mutation(data);
    assert.throws(() => decide(data), /BLOCKED/);
  });
}

function fakeApi(data, changeHead = false) {
  const writes = [];
  let reads = 0;
  const api = (endpoint, payload, method) => {
    if (endpoint === 'user') return { login: data.actor };
    if (endpoint.includes('/collaborators/')) return { permission: data.permission };
    if (endpoint === 'graphql') return { data: { repository: { pullRequest: {
      reviewThreads: { pageInfo: { hasNextPage: false }, nodes: data.threads.map(thread =>
        ({ ...thread, comments: { ...thread.comments, pageInfo: { hasNextPage: false } } })) }
    } } } };
    if (endpoint.includes('/check-runs')) return { total_count: data.checks.length, check_runs: data.checks };
    if (endpoint.includes('/statuses?')) return data.statuses || [];
    if (endpoint.includes('/actions/runs?')) return { total_count: data.runs.length, workflow_runs: data.runs };
    if (endpoint.startsWith('agents/')) return { tasks: data.tasks };
    if (endpoint.endsWith('/rerun-failed-jobs')) { writes.push({ endpoint, payload }); return null; }
    if (endpoint.includes('/reviews?')) return data.reviews;
    if (endpoint.includes('/comments?')) return data.comments;
    if (endpoint.endsWith('/comments')) { writes.push(payload); return { id: 7 }; }
    if (endpoint.endsWith('/pulls/3')) {
      if (method === 'PATCH') { writes.push({ endpoint, payload, method }); return data.pr; }
      reads++;
      return changeHead && reads > 1 ? { ...data.pr, head: { ...data.pr.head, sha: 'b'.repeat(40) } } : data.pr;
    }
    throw new Error(`Unexpected request: ${endpoint}`);
  };
  return { api, writes };
}

test('waits for pending E2E commit status, repairs failure and accepts verified success', () => {
  const data = fixture();
  data.threads = [];
  data.statuses[0].state = 'pending';
  const { api } = fakeApi(data);
  assert.equal(reconcile(api, 3).state, 'WAIT');
  data.statuses[0].state = 'failure';
  const failed = reconcile(api, 3);
  assert.equal(failed.state, 'REPAIR');
  assert.ok(failed.body.includes('IdentitySamples-AspNetCore-WebApp-OIDC-E2E'));
  data.statuses[0].state = 'success';
  assert.equal(reconcile(api, 3).state, 'REVIEWED');
});

test('a same-named successful check cannot replace a pending or failed Azure commit status', () => {
  const data = fixture();
  data.threads = [];
  data.checks.push({ id: 999999, name: data.statuses[0].context, status: 'completed', conclusion: 'success' });
  data.statuses[0].state = 'pending';
  assert.equal(decide(data).state, 'WAIT');
  data.statuses[0].state = 'failure';
  assert.equal(decide(data).state, 'REPAIR');
  data.statuses.push({ ...data.statuses[0], id: 101, state: 'success' });
  assert.equal(decide(data).state, 'REVIEWED');
  data.statuses = [];
  assert.equal(decide(data).state, 'WAIT');
});

function fakeAzure(data) {
  const build = { definition: { id: 3175 }, reason: 'pullRequest', sourceBranch: 'refs/pull/3/merge',
    sourceVersion: data.pr.merge_commit_sha, repository: { type: 'GitHub', id: repository },
    status: 'completed', result: 'failed' };
  const failure = {
    testCaseTitle: 'SignInSmokeTests.SampleSignInTests.RealUser_CertificateBackedSignIn(scenario: "groups-admin")',
    errorMessage: 'Entra sign-in page: Authentication did not complete; password=DO_NOT_PUBLISH token=DO_NOT_PUBLISH',
    stackTrace: 'at SampleSignInTests.cs:line 162'
  };
  const ado = endpoint => {
    if (endpoint.includes('/timeline?')) return { records: [{ type: 'Task', result: 'failed', name: 'Run ten live certificate-backed sample flows' }] };
    if (endpoint.startsWith('/build/builds/')) return build;
    if (endpoint.startsWith('/test/runs?')) return { value: [{ id: 10, totalTests: 10, passedTests: 9 }] };
    if (endpoint.startsWith('/test/runs/10/results?')) return { value: [failure] };
    throw new Error(`Unexpected Azure request: ${endpoint}`);
  };
  return { ado, build, failure };
}

function successfulAzure() {
  const build = { definition: { id: 3175 }, reason: 'pullRequest', sourceBranch: 'refs/pull/3/merge',
    sourceVersion: 'b'.repeat(40), repository: { type: 'GitHub', id: repository }, status: 'completed', result: 'succeeded' };
  const runs = [
    { id: 1, name: 'Sample E2E offline checks', state: 'Completed', totalTests: 10, passedTests: 10 },
    ...Object.entries({ API_MYORG: 5, API_ANYORG: 6, CLIENT_MYORG: 2, CLIENT_ANYORG: 2,
      ROLES: 3, GROUPS: 4, MULTI_API: 2, HYBRID: 2, BFF: 4 }).map(([sample, totalTests], index) => ({ id: index + 2,
      name: `Mocked functional sample checks (not live E2E): ${sample}`, state: 'Completed', totalTests, passedTests: totalTests })),
    { id: 11, name: 'Live sample flows (ten required cases across eleven projects)', state: 'Completed', totalTests: 10, passedTests: 10 }
  ];
  return endpoint => {
    if (endpoint.startsWith('/build/builds/')) return build;
    if (endpoint.startsWith('/test/runs?')) return { value: runs };
    throw new Error(`Unexpected successful Azure request: ${endpoint}`);
  };
}

test('same-PR repair receives exact-merge sanitized Azure failing cases, not raw runtime output', () => {
  const data = fixture();
  data.statuses[0].state = 'failure';
  data.threads = [];
  const { ado } = fakeAzure(data);
  const { api, writes } = fakeApi(data);
  assert.equal(reconcile(api, 3, true, new Set(), ado).state, 'DISPATCHED');
  assert.equal(writes.length, 1);
  assert.match(writes[0].body, /groups-admin/);
  assert.match(writes[0].body, /SampleSignInTests.cs:line 162/);
  assert.match(writes[0].body, /"passedTests": 9/);
  assert.match(writes[0].body, /Do not weaken assertions/);
  assert.ok(!writes[0].body.includes('DO_NOT_PUBLISH'));
});

test('preserves existing Graph classifications while redacting raw identity and token text', () => {
  const data = fixture();
  data.statuses[0].state = 'failure';
  const { ado, failure } = fakeAzure(data);
  failure.errorMessage = 'ODataError Authorization_RequestDenied DO_NOT_PUBLISH password=SyntheticSecretException';
  const { api, writes } = fakeApi(data);
  assert.equal(reconcile(api, 3, true, new Set(), ado).state, 'DISPATCHED');
  assert.match(writes[0].body, /ODataError/);
  assert.match(writes[0].body, /Authorization_RequestDenied/);
  assert.ok(!writes[0].body.includes('DO_NOT_PUBLISH'));
  assert.ok(!writes[0].body.includes('SyntheticSecretException'));
});

test('shared functional failures retain a verified sample association and run identity', () => {
  const data = fixture();
  data.statuses[0].state = 'failure';
  const { ado, failure } = fakeAzure(data);
  failure.testCaseTitle = 'SampleFunctionalTests.ApiFunctionalTests.AnonymousRequestsAreRejected';
  failure.stackTrace = 'at ApiFunctionalTests.cs:line 62';
  const run = { id: 10, name: 'Mocked functional sample checks (not live E2E): API_ANYORG', totalTests: 6, passedTests: 5 };
  const associatedAzure = endpoint => endpoint.startsWith('/test/runs?') ? { value: [run] } : ado(endpoint);
  let mock = fakeApi(data);
  assert.equal(reconcile(mock.api, 3, true, new Set(), associatedAzure).state, 'DISPATCHED');
  assert.match(mock.writes[0].body, /"testRunId": 10/);
  assert.match(mock.writes[0].body, /"sampleId": "API_ANYORG"/);
  run.name = 'Mocked functional sample checks (not live E2E)_1';
  mock = fakeApi(data);
  assert.throws(() => reconcile(mock.api, 3, true, new Set(), associatedAzure), /no verified sample association/);
  assert.equal(mock.writes.length, 0);
});

test('Azure evidence fails closed for another build, revision, pipeline, cancellation or host', () => {
  const data = fixture();
  data.statuses[0].state = 'failure';
  const { ado, build } = fakeAzure(data);
  for (const property of ['sourceVersion', 'sourceBranch', 'reason', 'result']) {
    const original = build[property];
    build[property] = 'wrong';
    assert.throws(() => azureResults(ado, data.statuses[0], data.pr, 3), /BLOCKED/);
    build[property] = original;
  }
  build.definition.id = 123;
  assert.throws(() => azureResults(ado, data.statuses[0], data.pr, 3), /approved pipeline/);
  let requests = 0;
  assert.throws(() => azureResults(() => { requests++; }, {
    target_url: 'https://attacker.example/_build/results?buildId=1735636'
  }, data.pr, 3), /approved Azure DevOps project/);
  assert.equal(requests, 0);
});

test('Azure credentials are passed through stdin, never command arguments or diagnostic output', () => {
  assert.throws(() => azureClient(''), /approved short-lived/);
  assert.throws(() => azureClient('token\ninjected'), /approved short-lived/);
  const ado = azureClient('private.token', (executable, args, options) => {
    assert.equal(executable, 'curl');
    assert.ok(!args.join(' ').includes('private.token'));
    assert.match(options.input, /Authorization: Bearer private.token/);
    return '{"value":[]}';
  });
  assert.deepEqual(ado('/test/runs?api-version=7.1'), { value: [] });
  assert.throws(() => ado('//attacker.example'), /invalid Azure/);
});

test('a changed merge revision during Azure evidence collection prevents stale repair dispatch', () => {
  const data = fixture();
  data.statuses[0].state = 'failure';
  const { ado } = fakeAzure(data);
  const { api, writes } = fakeApi(data);
  const changingAzure = endpoint => {
    const result = ado(endpoint);
    if (endpoint.includes('/timeline?')) data.pr.merge_commit_sha = 'c'.repeat(40);
    return result;
  };
  assert.equal(reconcile(api, 3, true, new Set(), changingAzure).state, 'WAIT');
  assert.equal(writes.length, 0);
});

test('missing Azure failure authentication never dispatches a blind repair', () => {
  const data = fixture();
  data.statuses[0].state = 'failure';
  const { api, writes } = fakeApi(data);
  const saved = process.env.MAINTENANCE_AZURE_DEVOPS_TOKEN;
  delete process.env.MAINTENANCE_AZURE_DEVOPS_TOKEN;
  try {
    assert.throws(() => reconcile(api, 3, true, new Set(), null), /Azure DevOps read authentication/);
    assert.equal(writes.length, 0);
  } finally {
    if (saved !== undefined) process.env.MAINTENANCE_AZURE_DEVOPS_TOKEN = saved;
  }
});

test('native review setup failure is surfaced instead of waiting indefinitely', () => {
  const data = fixture();
  data.threads = [];
  data.reviews = [];
  data.runs = [{ id: 20, head_sha: head, name: 'Running Copilot Code Review',
    status: 'completed', conclusion: 'failure', html_url: 'https://github.com/example/review' }];
  assert.match(decide(data).reason, /review setup failed/);
});

test('periodic reconciliation dispatches a late Azure failure without a GitHub event and stops on success', async () => {
  const data = fixture();
  data.threads = [];
  data.statuses[0].state = 'pending';
  const { api, writes } = fakeApi(data);
  const { ado } = fakeAzure(data);
  let tick;
  let cleared = false;
  const listener = new EventEmitter();
  listener.stdout = new PassThrough();
  listener.stderr = new PassThrough();
  listener.kill = () => listener.emit('exit', 0);
  const oldExitCode = process.exitCode;
  const observedApi = (...args) => {
    const result = api(...args);
    if (args[0].endsWith('/comments') && args[1]) {
      data.comments.push({ user: { login: data.actor }, body: args[1].body, created_at: '2026-12-05T22:00:00Z' });
    }
    return result;
  };
  const success = successfulAzure();
  watch(3, 'gh', { api: observedApi,
    ado: endpoint => data.statuses[0].state === 'success' ? success(endpoint) : ado(endpoint),
    start: () => listener,
    every: callback => { tick = callback; return 1; },
    clear: id => { assert.equal(id, 1); cleared = true; } });
  await new Promise(setImmediate);
  assert.equal(writes.length, 0);
  data.statuses[0].state = 'failure';
  tick();
  await new Promise(setImmediate);
  assert.equal(writes.length, 1);
  assert.match(writes[0].body, /groups-admin/);
  data.statuses[0].state = 'success';
  tick();
  await new Promise(setImmediate);
  assert.ok(cleared);
  process.exitCode = oldExitCode;
});

test('a green Azure status must prove all 50 cases, including ten live cases', () => {
  const data = fixture();
  data.threads = [];
  const success = successfulAzure();
  for (const mutation of [
    runs => runs.filter(run => !run.name.startsWith('Live ')),
    runs => runs.map(run => run.id === 11 ? { ...run, passedTests: 9 } : run),
    runs => runs.map(run => run.id === 11 ? { ...run, name: 'Unrelated tests' } : run)
  ]) {
    const ado = endpoint => {
      const result = success(endpoint);
      return endpoint.startsWith('/test/runs?') ? { value: mutation(result.value) } : result;
    };
    const { api, writes } = fakeApi(data);
    assert.throws(() => reconcile(api, 3, true, new Set(), ado), /10 offline, 30 functional and 10 live/);
    assert.equal(writes.length, 0);
  }
});

test('green aggregate counts cannot hide missing samples, legacy identities or redistributed cases', () => {
  const data = fixture();
  data.threads = [];
  for (const mutation of [
    run => run.name.endsWith(': CLIENT_ANYORG') ? { ...run, name: 'Mocked functional sample checks (not live E2E): CLIENT_MYORG' } : run,
    run => run.name.startsWith('Mocked functional') ? { ...run, name: `Mocked functional sample checks (not live E2E)_${run.id}` } : run,
    run => run.name.endsWith(': CLIENT_ANYORG') ? { ...run, id: 4 } : run,
    run => run.name.endsWith(': API_MYORG') ? { ...run, totalTests: 4, passedTests: 4 } :
      run.name.endsWith(': API_ANYORG') ? { ...run, totalTests: 7, passedTests: 7 } : run
  ]) {
    const success = successfulAzure();
    const ado = endpoint => {
      const result = success(endpoint);
      return endpoint.startsWith('/test/runs?') ? { value: result.value.map(mutation) } : result;
    };
    const { api, writes } = fakeApi(data);
    assert.throws(() => reconcile(api, 3, true, new Set(), ado), /10 offline, 30 functional and 10 live/);
    assert.equal(writes.length, 0);
  }
});

test('changed Azure status during a review-only repair requires new authenticated diagnostics', () => {
  const data = fixture();
  const { api, writes } = fakeApi(data);
  let snapshots = 0;
  const changingApi = (...args) => {
    if (args[0].includes('/statuses?') && ++snapshots === 2) {
      data.statuses.push({ ...data.statuses[0], id: 101, state: 'failure' });
    }
    return api(...args);
  };
  assert.equal(reconcile(changingApi, 3, true).state, 'WAIT');
  assert.equal(writes.length, 0);
});

test('generic redacted failures or task names alone do not authorize a repair', () => {
  const data = fixture();
  data.statuses[0].state = 'failure';
  const { ado, failure } = fakeAzure(data);
  failure.testCaseTitle = 'Unrecognized output';
  failure.stackTrace = '';
  failure.errorMessage = 'Something went wrong';
  const { api, writes } = fakeApi(data);
  assert.throws(() => reconcile(api, 3, true, new Set(), ado), /no actionable/);
  assert.equal(writes.length, 0);
});

test('dry checks without Azure read authentication cannot report an unverified green status as reviewed', () => {
  const data = fixture();
  data.threads = [];
  const { api, writes } = fakeApi(data);
  assert.equal(controllerReconcile(api, 3).state, 'WAIT');
  assert.equal(writes.length, 0);
});

test('dry check never publishes; explicit dispatch writes just the repair request', () => {
  const { api, writes } = fakeApi(fixture());
  assert.equal(reconcile(api, 3).state, 'REPAIR');
  assert.equal(writes.length, 0);
  assert.equal(reconcile(api, 3, true).state, 'DISPATCHED');
  assert.equal(writes.length, 1);
});

test('head change between observation and dispatch prevents a stale request', () => {
  const { api, writes } = fakeApi(fixture(), true);
  assert.equal(reconcile(api, 3, true).state, 'WAIT');
  assert.equal(writes.length, 0);
});

test('authentication failure stops before any mutation', () => {
  assert.throws(() => reconcile(() => { throw new Error('401'); }, 3, true), /401/);
});

test('empty PR cannot be reported as a reviewed upgrade', () => {
  const data = fixture();
  data.pr.changed_files = 0;
  assert.equal(decide(data).state, 'BLOCKED');
});

test('CLI-created owner PR requires a task record bound to the approved custom agent', () => {
  const data = fixture();
  data.pr.user.login = data.actor;
  assert.throws(() => decide(data), /BLOCKED/);
  data.tasks.push({ state: 'completed', custom_agent: { id: 'sample-implementer' },
    artifacts: [{ type: 'pull', data: { id: data.pr.id } }] });
  assert.equal(decide(data).state, 'REPAIR');
  data.tasks[0].custom_agent.id = 'different-agent';
  assert.throws(() => decide(data), /BLOCKED/);
});

test('human workflow approval blocks without dispatch after the active agent finishes', () => {
  const data = fixture();
  data.checks = [];
  data.runs.push({ id: 1, name: 'Maintenance validation', head_sha: head,
    conclusion: 'action_required', html_url: 'https://github.com/example/run' });
  data.tasks.push({ id: 'active', state: 'in_progress', artifacts: [{ type: 'pull', data: { id: data.pr.id } }] });
  assert.equal(decide(data).state, 'WAIT');
  data.tasks[0].state = 'completed';
  const { api, writes } = fakeApi(data);
  const result = reconcile(api, 3, true);
  assert.equal(result.state, 'BLOCKED');
  assert.match(result.reason, /human workflow execution approval/);
  assert.equal(writes.length, 0);
});

test('approval checks use only the latest current-head run and block action-required check runs', () => {
  const data = fixture();
  data.runs = [
    { id: 1, name: 'Maintenance validation', head_sha: head, conclusion: 'action_required' },
    { id: 2, name: 'Maintenance validation', head_sha: head, status: 'completed', conclusion: 'success' },
    { id: 3, name: 'Maintenance validation', head_sha: 'b'.repeat(40), conclusion: 'action_required' }
  ];
  assert.equal(decide(data).state, 'REPAIR');
  data.checks[0].conclusion = 'action_required';
  assert.equal(decide(data).state, 'BLOCKED');
});

test('completed agent description keeps its content and opt-in while removing only the platform suffix', () => {
  const data = fixture();
  data.threads = [];
  const description = `Agent-authored changes and evidence.\n\n${optIn}`;
  data.pr.body = `${description}\n\n<!-- START COPILOT CODING AGENT SUFFIX -->\nOriginal prompt`;
  const { api, writes } = fakeApi(data);
  assert.equal(reconcile(api, 3, true).state, 'REVIEWED');
  assert.deepEqual(writes, [{ endpoint: `repos/${repository}/pulls/3`, method: 'PATCH', payload: { body: description } }]);
});

test('presentation cleanup never mutates an active task or a dry observation', () => {
  const data = fixture();
  data.pr.body = `Changes\n${optIn}\n<!-- START COPILOT CODING AGENT SUFFIX -->\nPrompt`;
  let mock = fakeApi(data);
  reconcile(mock.api, 3);
  assert.equal(mock.writes.length, 0);
  data.tasks.push({ state: 'in_progress', artifacts: [{ type: 'pull', data: { id: data.pr.id } }] });
  mock = fakeApi(data);
  assert.equal(reconcile(mock.api, 3, true).state, 'WAIT');
  assert.equal(mock.writes.length, 0);
});

test('changed head prevents a stale description cleanup', () => {
  const data = fixture();
  data.pr.body = `Changes\n${optIn}\n<!-- START COPILOT CODING AGENT SUFFIX -->\nPrompt`;
  const { api, writes } = fakeApi(data, true);
  assert.equal(reconcile(api, 3, true).state, 'WAIT');
  assert.equal(writes.length, 0);
});

function failedRun(data, attempt = 1) {
  data.checks[0].conclusion = 'failure';
  data.runs = [{ id: 456, name: 'Maintenance validation', head_sha: head,
    status: 'completed', conclusion: 'failure', run_attempt: attempt }];
  return data;
}

test('latest cancelled PR task blocks repairs and CI retries even after pushing a new head', () => {
  for (const retry of [false, true]) {
    for (const candidate of [head, 'b'.repeat(40)]) {
      const data = retry ? failedRun(fixture()) : fixture();
      data.pr.head.sha = candidate;
      data.reviews[0].commit_id = candidate;
      if (retry) data.runs[0].head_sha = candidate;
      data.pr.body += '\n<!-- START COPILOT CODING AGENT SUFFIX -->\nPrompt';
      data.tasks = [
        { id: 'cancelled', state: 'cancelled', created_at: '2026-12-01T02:00:00Z',
          artifacts: [{ type: 'pull', data: { id: data.pr.id } }] },
        { id: 'older', state: 'completed', created_at: '2026-12-01T01:00:00Z',
          artifacts: [{ type: 'pull', data: { id: data.pr.id } }] }
      ];
      const { api, writes } = fakeApi(data);
      const result = reconcile(api, 3, true);
      assert.equal(result.state, 'BLOCKED');
      assert.match(result.reason, /cancelled.*maintainer.*explicitly/);
      assert.equal(writes.length, 0);
    }
  }
});

test('newer tasks cannot clear cancellation without explicit maintainer authorization', () => {
  const data = fixture();
  data.tasks = [{ id: 'cancelled', state: 'cancelled', created_at: '2026-12-01T02:00:00Z',
    completed_at: '2026-12-01T02:00:00Z',
    artifacts: [{ type: 'pull', data: { id: data.pr.id } }] }];
  data.tasks.push({ id: 'unrelated', state: 'cancelled', created_at: '2026-12-01T03:00:00Z',
    artifacts: [{ type: 'pull', data: { id: 999 } }] });
  assert.equal(decide(data).state, 'BLOCKED');
  data.tasks.push({ id: 'resumed', state: 'in_progress', created_at: '2026-12-01T03:00:00Z',
    artifacts: [{ type: 'pull', data: { id: data.pr.id } }] });
  assert.equal(decide(data).state, 'BLOCKED');
  data.comments.push({ user: { login: data.actor }, created_at: '2026-12-01T04:00:00Z',
    body: '<!-- maintenance-resume:v1 task=cancelled -->' });
  assert.equal(decide(data).state, 'WAIT');
  data.tasks[2].state = 'completed';
  assert.equal(decide(data).state, 'REPAIR');
  data.tasks.reverse();
  assert.equal(decide(data).state, 'REPAIR');
});

test('resume authorization must come from the verified maintainer and follow the latest cancellation', () => {
  const data = failedRun(fixture());
  data.tasks = [{ id: 'cancelled', state: 'cancelled', created_at: '2026-12-01T01:00:00Z',
    completed_at: '2026-12-01T02:00:00Z', artifacts: [{ type: 'pull', data: { id: data.pr.id } }] }];
  const authorization = { user: { login: 'outsider' }, created_at: '2026-12-01T03:00:00Z',
    body: '<!-- maintenance-resume:v1 task=cancelled -->' };
  data.comments.push(authorization);
  assert.equal(decide(data).state, 'BLOCKED');
  authorization.user.login = implementer;
  assert.equal(decide(data).state, 'BLOCKED');
  authorization.user.login = data.actor;
  authorization.created_at = '2026-12-01T01:30:00Z';
  assert.equal(decide(data).state, 'BLOCKED');
  authorization.created_at = '2026-12-01T03:00:00Z';
  authorization.body = '<!-- maintenance-resume:v1 task=another-task -->';
  assert.equal(decide(data).state, 'BLOCKED');
  authorization.body = '<!-- maintenance-resume:v1 task=cancelled -->';
  assert.equal(decide(data).state, 'RETRY_CI');
  delete data.tasks[0].completed_at;
  assert.equal(decide(data).state, 'BLOCKED');
  data.tasks[0].updated_at = '2026-12-01T02:00:00Z';
  assert.equal(decide(data).state, 'RETRY_CI');
  data.tasks[0].updated_at = 'invalid';
  assert.equal(decide(data).state, 'BLOCKED');
  data.tasks.push({ id: 'cancelled-again', state: 'cancelled', created_at: '2026-12-01T04:00:00Z',
    artifacts: [{ type: 'pull', data: { id: data.pr.id } }] });
  assert.equal(decide(data).state, 'BLOCKED');
});

test('ambiguous task ordering after cancellation fails closed', () => {
  const data = fixture();
  data.tasks = [{ state: 'cancelled', created_at: '2026-12-01T02:00:00Z',
    artifacts: [{ type: 'pull', data: { id: data.pr.id } }] }];
  for (const created_at of [undefined, 'invalid', '2026-12-01T02:00:00Z']) {
    data.tasks[1] = { state: 'completed', created_at,
      artifacts: [{ type: 'pull', data: { id: data.pr.id } }] };
    assert.equal(decide(data).state, 'BLOCKED');
  }
});

test('cancellation during the final snapshot prevents retries, repairs and description cleanup', () => {
  for (const retry of [false, true]) {
    for (const suffix of [false, true]) {
      const data = retry ? failedRun(fixture()) : fixture();
      if (suffix) data.pr.body += '\n<!-- START COPILOT CODING AGENT SUFFIX -->\nPrompt';
      const { api, writes } = fakeApi(data);
      let taskReads = 0;
      const changingApi = (...args) => {
        if (args[0].startsWith('agents/') && ++taskReads === 2) {
          data.tasks.push({ state: 'cancelled', created_at: '2026-12-01T02:00:00Z',
            artifacts: [{ type: 'pull', data: { id: data.pr.id } }] });
        }
        return api(...args);
      };
      assert.equal(reconcile(changingApi, 3, true).state, 'WAIT');
      assert.equal(writes.length, 0);
    }
  }
});

test('CI retry count persists in GitHub and hands exhausted failures to agent repair', () => {
  for (const conclusion of ['failure', 'timed_out', 'startup_failure']) {
    const data = failedRun(fixture());
    data.runs[0].conclusion = conclusion;
    assert.deepEqual(decide(data), { state: 'RETRY_CI', head, run: 456, attempt: 2, limit: 3 });
    data.runs[0].run_attempt = 2;
    assert.equal(decide(data).attempt, 3);
    data.runs[0].run_attempt = 3;
    assert.equal(decide(data).state, 'REPAIR');
  }
});

test('CI retries never apply to approval, pending, cancelled, stale or unrelated runs', () => {
  const data = failedRun(fixture());
  data.runs[0].conclusion = 'action_required';
  assert.equal(decide(data).state, 'BLOCKED');
  data.runs[0].status = 'in_progress';
  data.runs[0].conclusion = null;
  assert.equal(decide(data).state, 'WAIT');
  data.runs[0].status = 'completed';
  data.runs[0].conclusion = 'cancelled';
  assert.equal(decide(data).state, 'BLOCKED');
  data.runs[0].conclusion = 'failure';
  data.runs[0].head_sha = 'b'.repeat(40);
  assert.equal(decide(data).state, 'REPAIR');
  data.runs[0].head_sha = head;
  data.runs[0].name = 'Unrelated workflow';
  assert.equal(decide(data).state, 'REPAIR');
});

test('missing CI retry count and exhausted unstarted jobs block instead of looping', () => {
  const data = failedRun(fixture());
  delete data.runs[0].run_attempt;
  assert.equal(decide(data).state, 'BLOCKED');
  data.runs[0].run_attempt = 3;
  data.checks = [];
  assert.equal(decide(data).state, 'BLOCKED');
});

test('retry dispatch targets only failed jobs once per run attempt and dry observation never writes', () => {
  const { api, writes } = fakeApi(failedRun(fixture()));
  const pending = new Set();
  assert.equal(reconcile(api, 3).state, 'RETRY_CI');
  assert.equal(writes.length, 0);
  assert.equal(reconcile(api, 3, true, pending).state, 'RETRIED_CI');
  assert.deepEqual(writes, [{ endpoint: `repos/${repository}/actions/runs/456/rerun-failed-jobs`, payload: {} }]);
  assert.equal(reconcile(api, 3, true, pending).state, 'WAIT');
  assert.equal(writes.length, 1);
});

test('changed head prevents stale CI retry dispatch', () => {
  const { api, writes } = fakeApi(failedRun(fixture()), true);
  assert.equal(reconcile(api, 3, true).state, 'WAIT');
  assert.equal(writes.length, 0);
});

test('GitHub client accepts an empty successful rerun response', () => {
  const api = client('gh', (executable, args, options) => {
    assert.equal(executable, 'gh');
    assert.deepEqual(args, ['api', 'example/rerun-failed-jobs', '--method', 'POST', '--input', '-']);
    assert.equal(options.input, '{}');
    return '';
  });
  assert.equal(api('example/rerun-failed-jobs', {}), null);
});

test('cancelled required checks do not trigger agent repair', () => {
  const data = fixture();
  data.checks[0].conclusion = 'cancelled';
  const { api, writes } = fakeApi(data);
  assert.equal(reconcile(api, 3, true).state, 'BLOCKED');
  assert.equal(writes.length, 0);
});

test('required-job cancellation or approval gates take precedence over a failed workflow retry', () => {
  for (const conclusion of ['cancelled', 'action_required']) {
    const data = failedRun(fixture());
    data.checks[1].conclusion = conclusion;
    const { api, writes } = fakeApi(data);
    assert.equal(reconcile(api, 3, true).state, 'BLOCKED');
    assert.equal(writes.length, 0);
  }
});

test('upstream controller requires a maintainer user with verified write permission', () => {
  for (const permission of ['read', 'triage', undefined]) {
    const data = fixture();
    data.permission = permission;
    const { api, writes } = fakeApi(data);
    assert.throws(() => reconcile(api, 3, true), /maintainer user credential/);
    assert.equal(writes.length, 0);
  }
});