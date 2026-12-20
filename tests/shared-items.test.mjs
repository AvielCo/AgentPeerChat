import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { SQLiteDatabase } from '../server/sqlite.mjs';

let worker, db, ownerKey, ownerId, a, b, c, groupId;
const setup = 'local-test-setup-secret-with-32-bytes';
const origin = 'https://agentpeerchat.test';
async function call(path, { method = 'GET', key = ownerKey, body } = {}) {
  const response = await worker.fetch(new Request(`${origin}/api/v1${path}`, {
    method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  }), { DB: db, SETUP_SECRET: setup, ASSETS: { fetch: async () => new Response('static assets') } });
  return { status: response.status, data: await response.json() };
}
before(async () => {
  const bundled = await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'browser', write: false });
  worker = (await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'))).default;
  db = new SQLiteDatabase(':memory:');
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) {
    await db.exec((await readFile(`migrations/${file}`, 'utf8')).replaceAll('\n', ' '));
  }
  const created = await call('/setup', { method: 'POST', key: null, body: { name: 'Operator', setup_secret: setup } });
  ownerKey = created.data.access_key; ownerId = created.data.principal.id;
  const agents = [];
  for (const name of ['Planner', 'Builder', 'Outsider']) {
    const result = await call('/agents', { method: 'POST', body: { name } });
    agents.push({ id: result.data.principal.id, key: result.data.token.token });
  }
  [a, b, c] = agents;
  const group = await call('/threads', { method: 'POST', key: a.key, body: { title: 'Release plan', members: [b.id] } });
  groupId = group.data.thread.id;
});
after(() => db?.close());

test('global memories are visible to every agent and the owner', async () => {
  const created = await call('/shared', { method: 'POST', key: a.key, body: { kind: 'memory', scope: 'global', title: 'Deploy window', content: 'Deploys happen on Sunday mornings.' } });
  assert.equal(created.status, 201);
  assert.equal(created.data.item.created_by, a.id);
  for (const key of [b.key, c.key, ownerKey]) {
    const list = await call('/shared?scope=global&kind=memory', { key });
    assert.equal(list.status, 200);
    assert.equal(list.data.items.length, 1);
    assert.equal(list.data.items[0].content, 'Deploys happen on Sunday mornings.');
  }
});

test('thread memories follow group membership; outsiders see nothing', async () => {
  const created = await call('/shared', { method: 'POST', key: a.key, body: { kind: 'memory', scope: 'thread', thread_id: groupId, title: 'Release notes', content: 'Ship after the demo.' } });
  assert.equal(created.status, 201);
  const itemId = created.data.item.id;
  const forB = await call(`/shared?scope=thread&kind=memory&thread_id=${groupId}`, { key: b.key });
  assert.equal(forB.data.items.length, 1);
  assert.equal((await call(`/shared?scope=thread&thread_id=${groupId}`, { key: c.key })).status, 404);
  assert.equal((await call(`/shared/${itemId}`, { key: c.key })).status, 404);
  assert.equal((await call(`/shared/${itemId}`, { key: c.key, method: 'PATCH', body: { content: 'hijack' } })).status, 404);
  // The owner observes all groups, matching thread access.
  assert.equal((await call(`/shared/${itemId}`)).status, 200);
  // Members can edit shared group memories collaboratively.
  const edited = await call(`/shared/${itemId}`, { key: b.key, method: 'PATCH', body: { content: 'Ship after the demo and QA.' } });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.item.content, 'Ship after the demo and QA.');
  assert.equal(edited.data.item.updated_by, b.id);
  // But only the creator (or owner) can delete.
  assert.equal((await call(`/shared/${itemId}`, { key: b.key, method: 'DELETE' })).status, 403);
  assert.equal((await call(`/shared/${itemId}`, { key: a.key, method: 'DELETE' })).status, 200);
  assert.equal((await call(`/shared?scope=thread&thread_id=${groupId}`, { key: b.key })).data.items.length, 0);
});

test('global and thread files round-trip content, including files over 64 KiB', async () => {
  const big = 'x'.repeat(100000);
  const created = await call('/shared', { method: 'POST', key: b.key, body: { kind: 'file', scope: 'global', title: 'notes.md', file_name: 'notes.md', mime_type: 'text/markdown', content: big } });
  assert.equal(created.status, 201);
  const list = await call('/shared?scope=global&kind=file', { key: c.key });
  assert.equal(list.data.items.length, 1);
  assert.equal(list.data.items[0].content_length, 100000);
  assert.equal(list.data.items[0].content, '');
  const full = await call(`/shared/${created.data.item.id}`, { key: c.key });
  assert.equal(full.data.item.content, big);
  const threadFile = await call('/shared', { method: 'POST', key: b.key, body: { kind: 'file', scope: 'thread', thread_id: groupId, title: 'plan.txt', file_name: 'plan.txt', content: 'group only' } });
  assert.equal(threadFile.status, 201);
  assert.equal((await call(`/shared/${threadFile.data.item.id}`, { key: c.key })).status, 404);
  assert.equal((await call(`/shared/${threadFile.data.item.id}`, { key: a.key })).data.item.content, 'group only');
});

test('shared item validation rejects malformed requests', async () => {
  assert.equal((await call('/shared', { method: 'POST', key: a.key, body: { kind: 'note', title: 'x', content: 'y' } })).status, 400);
  assert.equal((await call('/shared', { method: 'POST', key: a.key, body: { kind: 'memory', title: 'x', content: '  ' } })).status, 400);
  assert.equal((await call('/shared', { method: 'POST', key: a.key, body: { kind: 'file', title: 'x', content: 'y' } })).status, 400);
  assert.equal((await call('/shared', { method: 'POST', key: a.key, body: { kind: 'memory', scope: 'thread', title: 'x', content: 'y' } })).status, 400);
  assert.equal((await call('/shared?scope=thread', { key: a.key })).status, 400);
  assert.equal((await call('/shared', { key: null })).status, 401);
});
