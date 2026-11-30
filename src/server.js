'use strict';

const http = require('node:http');
const { runQuery, QueryError } = require('./query');
const { GraphStore } = require('./store');

const MAX_BODY_BYTES = 1024 * 1024;

/**
 * Zero-dependency HTTP API over a GraphStore.
 *
 *   GET    /health                 -> { status: "ok" }
 *   GET    /stats                  -> { nodes, edges, journalRecords, snapshotExists }
 *   POST   /nodes                  { labels?, properties? } -> 201 node
 *   GET    /nodes/:id              -> node or 404
 *   PATCH  /nodes/:id              { properties } -> node or 404
 *   DELETE /nodes/:id              -> 204 or 404
 *   POST   /edges                  { type, from, to, properties? } -> 201 edge
 *   GET    /edges/:id              -> edge or 404
 *   DELETE /edges/:id              -> 204 or 404
 *   POST   /query                  { query } -> { rows } or 400 { error }
 *   POST   /shortest-path          { from, to, type? } -> { path }
 *   POST   /checkpoint             -> { ok: true }
 *
 * When `token` is set, every route except GET /health requires
 * `Authorization: Bearer <token>`. The token is off by default so the
 * database is easy to try locally; set GRAPHLITE_TOKEN to turn it on.
 */
function createServer(store, { token = null } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      await handle(store, token, req, res);
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
  });
  return server;
}

async function handle(store, token, req, res) {
  const url = new URL(req.url, 'http://localhost');
  const segments = url.pathname.split('/').filter(Boolean);

  if (token && !(segments[0] === 'health' && req.method === 'GET')) {
    const header = req.headers.authorization ?? '';
    if (header !== `Bearer ${token}`) {
      sendJson(res, 401, { error: 'missing or invalid bearer token' });
      return;
    }
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/stats') {
    sendJson(res, 200, store.stats());
    return;
  }

  if (segments[0] === 'nodes') {
    if (req.method === 'POST' && segments.length === 1) {
      const body = await readJson(req, res);
      if (body === null) return;
      const id = store.createNode(body.labels, body.properties);
      sendJson(res, 201, store.getNode(id));
      return;
    }
    if (segments.length === 2) {
      const id = Number(segments[1]);
      if (!Number.isInteger(id)) { sendJson(res, 400, { error: 'node id must be an integer' }); return; }
      if (req.method === 'GET') {
        const node = store.getNode(id);
        if (!node) { sendJson(res, 404, { error: `no node with id ${id}` }); return; }
        sendJson(res, 200, node);
        return;
      }
      if (req.method === 'PATCH') {
        const body = await readJson(req, res);
        if (body === null) return;
        try {
          sendJson(res, 200, store.updateNode(id, body.properties ?? {}));
        } catch (err) {
          sendJson(res, 404, { error: err.message });
        }
        return;
      }
      if (req.method === 'DELETE') {
        if (!store.deleteNode(id)) { sendJson(res, 404, { error: `no node with id ${id}` }); return; }
        res.writeHead(204);
        res.end();
        return;
      }
    }
  }

  if (segments[0] === 'edges') {
    if (req.method === 'POST' && segments.length === 1) {
      const body = await readJson(req, res);
      if (body === null) return;
      try {
        const id = store.createEdge(body.type, body.from, body.to, body.properties);
        sendJson(res, 201, store.getEdge(id));
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }
    if (segments.length === 2) {
      const id = Number(segments[1]);
      if (!Number.isInteger(id)) { sendJson(res, 400, { error: 'edge id must be an integer' }); return; }
      if (req.method === 'GET') {
        const edge = store.getEdge(id);
        if (!edge) { sendJson(res, 404, { error: `no edge with id ${id}` }); return; }
        sendJson(res, 200, edge);
        return;
      }
      if (req.method === 'DELETE') {
        if (!store.deleteEdge(id)) { sendJson(res, 404, { error: `no edge with id ${id}` }); return; }
        res.writeHead(204);
        res.end();
        return;
      }
    }
  }

  if (req.method === 'POST' && url.pathname === '/query') {
    const body = await readJson(req, res);
    if (body === null) return;
    try {
      const rows = runQuery(store.graph, body.query);
      sendJson(res, 200, { rows });
    } catch (err) {
      const status = err instanceof QueryError ? 400 : 500;
      sendJson(res, status, { error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/shortest-path') {
    const body = await readJson(req, res);
    if (body === null) return;
    try {
      const path = store.shortestPath(body.from, body.to, { type: body.type ?? undefined });
      sendJson(res, 200, { path });
    } catch (err) {
      sendJson(res, 400, { error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/checkpoint') {
    store.checkpoint();
    sendJson(res, 200, { ok: true });
    return;
  }

  sendJson(res, 404, { error: `no route ${req.method} ${url.pathname}` });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readJson(req, res) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        sendJson(res, 413, { error: 'request body too large' });
        req.destroy();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (size === 0) { resolve({}); return; }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        sendJson(res, 400, { error: 'request body must be valid JSON' });
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

/**
 * Open (or create) the store at `dir` and listen. Resolves with
 * { server, store, port } once listening.
 */
function startServer(dir, { port = 7373, host = '127.0.0.1', token = null } = {}) {
  const store = GraphStore.open(dir);
  const server = createServer(store, { token });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      resolve({ server, store, port: server.address().port });
    });
  });
}

module.exports = { createServer, startServer };
