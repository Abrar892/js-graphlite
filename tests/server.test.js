'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('../src/server');

const servers = [];
const dirs = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graphlite-server-'));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  while (servers.length > 0) {
    const { server } = servers.pop();
    await new Promise((resolve) => server.close(resolve));
  }
  while (dirs.length > 0) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

async function start(options = {}) {
  const dir = tempDir();
  const started = await startServer(dir, { port: 0, host: '127.0.0.1', ...options });
  servers.push(started);
  return { ...started, base: `http://127.0.0.1:${started.port}` };
}

async function request(base, method, url, body, headers = {}) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON body */ }
  return { status: res.status, json, text };
}

describe('HTTP API', () => {
  it('answers health and stats', async () => {
    const { base } = await start();
    assert.deepEqual((await request(base, 'GET', '/health')).json, { status: 'ok' });
    const stats = await request(base, 'GET', '/stats');
    assert.equal(stats.status, 200);
    assert.equal(stats.json.nodes, 0);
  });

  it('creates, reads, updates and deletes nodes', async () => {
    const { base } = await start();
    const created = await request(base, 'POST', '/nodes', { labels: ['Person'], properties: { name: 'Ada' } });
    assert.equal(created.status, 201);
    const id = created.json.id;
    const fetched = await request(base, 'GET', `/nodes/${id}`);
    assert.equal(fetched.json.properties.name, 'Ada');
    const updated = await request(base, 'PATCH', `/nodes/${id}`, { properties: { age: 36 } });
    assert.equal(updated.json.properties.age, 36);
    const deleted = await request(base, 'DELETE', `/nodes/${id}`);
    assert.equal(deleted.status, 204);
    assert.equal((await request(base, 'GET', `/nodes/${id}`)).status, 404);
    assert.equal((await request(base, 'GET', '/nodes/abc')).status, 400);
  });

  it('creates edges and rejects dangling endpoints', async () => {
    const { base } = await start();
    const a = (await request(base, 'POST', '/nodes', { labels: ['Person'] })).json.id;
    const bad = await request(base, 'POST', '/edges', { type: 'KNOWS', from: a, to: 999 });
    assert.equal(bad.status, 400);
    const b = (await request(base, 'POST', '/nodes', { labels: ['Person'] })).json.id;
    const edge = await request(base, 'POST', '/edges', { type: 'KNOWS', from: a, to: b, properties: { since: 2019 } });
    assert.equal(edge.status, 201);
    assert.equal(edge.json.type, 'KNOWS');
    assert.equal((await request(base, 'GET', `/edges/${edge.json.id}`)).status, 200);
    assert.equal((await request(base, 'DELETE', `/edges/${edge.json.id}`)).status, 204);
    assert.equal((await request(base, 'GET', `/edges/${edge.json.id}`)).status, 404);
  });

  it('runs queries and reports query errors as 400', async () => {
    const { base } = await start();
    const a = (await request(base, 'POST', '/nodes', { labels: ['Person'], properties: { name: 'Ada' } })).json.id;
    const b = (await request(base, 'POST', '/nodes', { labels: ['Person'], properties: { name: 'Grace' } })).json.id;
    await request(base, 'POST', '/edges', { type: 'KNOWS', from: a, to: b });
    const ok = await request(base, 'POST', '/query', { query: 'MATCH (a:Person) RETURN a.name ORDER BY a.name' });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json.rows, [{ 'a.name': 'Ada' }, { 'a.name': 'Grace' }]);
    const bad = await request(base, 'POST', '/query', { query: 'MATCH (a RETURN a' });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /expected/);
  });

  it('answers shortest-path requests', async () => {
    const { base } = await start();
    const a = (await request(base, 'POST', '/nodes', { labels: ['Person'] })).json.id;
    const b = (await request(base, 'POST', '/nodes', { labels: ['Person'] })).json.id;
    await request(base, 'POST', '/edges', { type: 'KNOWS', from: a, to: b });
    const path = await request(base, 'POST', '/shortest-path', { from: a, to: b });
    assert.deepEqual(path.json, { path: [a, b] });
    const missing = await request(base, 'POST', '/shortest-path', { from: a, to: 999 });
    assert.equal(missing.status, 400);
  });

  it('checkpoints on request and returns 404 for unknown routes', async () => {
    const { base } = await start();
    const checkpoint = await request(base, 'POST', '/checkpoint');
    assert.deepEqual(checkpoint.json, { ok: true });
    assert.equal((await request(base, 'GET', '/stats')).json.snapshotExists, true);
    assert.equal((await request(base, 'GET', '/nope')).status, 404);
  });

  it('rejects invalid JSON bodies', async () => {
    const { base } = await start();
    const res = await fetch(`${base}/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json',
    });
    assert.equal(res.status, 400);
  });

  it('enforces the bearer token when configured', async () => {
    const { base } = await start({ token: 'secret' });
    assert.equal((await request(base, 'GET', '/health')).status, 200);
    assert.equal((await request(base, 'GET', '/stats')).status, 401);
    const authed = await request(base, 'GET', '/stats', undefined, { Authorization: 'Bearer secret' });
    assert.equal(authed.status, 200);
    const wrong = await request(base, 'GET', '/stats', undefined, { Authorization: 'Bearer nope' });
    assert.equal(wrong.status, 401);
  });
});
