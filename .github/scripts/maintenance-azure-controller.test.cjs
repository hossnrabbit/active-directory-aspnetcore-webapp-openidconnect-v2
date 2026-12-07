const { test } = require('node:test');
const assert = require('node:assert/strict');
const { prove, main, requestJson } = require('../../build/maintenance-controller/index.cjs');

const repository = 'hossnrabbit/active-directory-aspnetcore-webapp-openidconnect-v2';
function fixture(change = {}) {
  const calls = [];
  const responses = [
    { login: 'hossnrabbit' },
    { full_name: repository, permissions: { push: true } },
    { tasks: [] },
    { id: 1736181, definition: { id: 3175 }, repository: { id: repository, type: 'GitHub' } },
    { value: [{ id: 6835364 }] },
    { value: [{ outcome: 'Passed' }] }
  ];
  for (const [index, response] of Object.entries(change)) responses[index] = response;
  return { calls, request: async (url, token) => {
    calls.push({ url, token });
    return responses[calls.length - 1];
  } };
}

test('proves both runtime grants with only approved read endpoints', async () => {
  const fake = fixture();
  const result = await prove({ githubToken: 'github-fixture', azureToken: 'azure-fixture', request: fake.request });
  assert.equal(result.state, 'AUTHENTICATION_VERIFIED');
  assert.equal(result.githubMutationPerformed, false);
  assert.equal(fake.calls.length, 6);
  for (const call of fake.calls.slice(0, 3)) {
    assert.equal(new URL(call.url).origin, 'https://api.github.com');
    assert.equal(call.token, 'github-fixture');
  }
  for (const call of fake.calls.slice(3)) {
    assert.equal(new URL(call.url).origin, 'https://dev.azure.com');
    assert.equal(call.token, 'azure-fixture');
  }
});

test('fails closed before any request when either authorization is absent', async () => {
  for (const credentials of [{ githubToken: 'github-fixture' }, { azureToken: 'azure-fixture' }]) {
    const fake = fixture();
    await assert.rejects(prove({ ...credentials, request: fake.request }), /both runtime/);
    assert.equal(fake.calls.length, 0);
  }
});

test('rejects bot identity, insufficient fork access and malformed agent responses', async () => {
  for (const [change, count] of [
    [{ 0: { login: 'github-actions[bot]' } }, 1],
    [{ 1: { full_name: repository, permissions: { push: false } } }, 2],
    [{ 1: { full_name: 'Azure-Samples/another-repo', permissions: { push: true } } }, 2],
    [{ 2: { message: 'not tasks' } }, 3]
  ]) {
    const fake = fixture(change);
    await assert.rejects(prove({ githubToken: 'github-fixture', azureToken: 'azure-fixture', request: fake.request }), /BLOCKED/);
    assert.equal(fake.calls.length, count);
  }
});

test('rejects unrelated Azure builds and missing test evidence', async () => {
  for (const change of [
    { 3: { id: 1736181, definition: { id: 9999 }, repository: { id: repository, type: 'GitHub' } } },
    { 4: { value: [] } }, { 4: { value: [{ id: '../other-project' }] } }, { 5: { value: [] } }
  ]) {
    const fake = fixture(change);
    await assert.rejects(prove({ githubToken: 'github-fixture', azureToken: 'azure-fixture', request: fake.request }), /BLOCKED/);
  }
});

test('blocks untrusted branch or project before accessing endpoint credentials', async () => {
  for (const variables of [
    { 'System.TeamProjectId': 'other-project' },
    { 'System.TeamProjectId': 'a7934fdd-dcde-4492-a406-7fad6ac00e17',
      'Build.Repository.Name': repository, 'Build.SourceBranch': 'refs/pull/8/merge' }
  ]) {
    await assert.rejects(main({
      getVariable: name => variables[name],
      getInput: () => assert.fail('must not access credential bindings')
    }), /restricted/);
  }
});

test('does not disclose protected error bodies or follow redirects', async () => {
  const original = global.fetch;
  try {
    global.fetch = async (url, options) => {
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, 'Bearer github-fixture');
      return { ok: false, status: 403, json: () => assert.fail('must not read error body') };
    };
    await assert.rejects(requestJson('https://api.github.com/user', 'github-fixture'), /^Error: BLOCKED: HTTP 403 for \/user;/);
    global.fetch = async () => { throw new Error('protected error details'); };
    await assert.rejects(requestJson('https://api.github.com/user', 'github-fixture'), error =>
      error.message.includes('BLOCKED') && !error.message.includes('protected error details'));
  } finally {
    global.fetch = original;
  }
});
