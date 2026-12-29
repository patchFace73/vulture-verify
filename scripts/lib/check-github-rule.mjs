import assert from 'node:assert/strict';

// Shared by the container acceptance probe and the isolated HTTP suite.
export async function checkGithubRule(request) {
  const id = 'builtin:github';
  const path = '/api/v1/rules/' + encodeURIComponent(id);
  const read = async () => (await request('/api/v1/rules')).data.items.find(row => row.id === id);
  const initial = await read();
  assert.ok(initial, 'GitHub preset missing');
  const set = async enabled => {
    await request(path, { method: 'PATCH', body: { enabled } });
    assert.equal((await read()).enabled, enabled);
  };
  try {
    await set(0);
    if (!initial.enabled) await set(1);
  } finally {
    await set(initial.enabled);
  }
}
