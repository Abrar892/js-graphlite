'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { GraphStore } = require('../src/store');

const dirs = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graphlite-store-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

describe('GraphStore persistence', () => {
  it('replays the journal on reopen', () => {
    const dir = tempDir();
    const store = GraphStore.open(dir);
    const a = store.createNode(['Person'], { name: 'Ada' });
    const b = store.createNode(['Person'], { name: 'Grace' });
    store.createEdge('KNOWS', a, b, { since: 2019 });
    store.updateNode(b, { age: 30 });
    store.setNodeLabels(b, ['Person', 'Friend']);

    const reopened = GraphStore.open(dir);
    assert.equal(reopened.nodeCount, 2);
    assert.equal(reopened.edgeCount, 1);
    assert.deepEqual(reopened.getNode(b).labels, ['Person', 'Friend']);
    assert.equal(reopened.getNode(b).properties.age, 30);
    assert.equal(reopened.journalRecords, 5);
  });

  it('survives checkpoint and replays only newer journal records', () => {
    const dir = tempDir();
    const store = GraphStore.open(dir);
    const a = store.createNode(['Person'], { name: 'Ada' });
    store.checkpoint();
    assert.equal(store.stats().journalRecords, 0);
    assert.equal(store.stats().snapshotExists, true);
    store.createNode(['Person'], { name: 'Grace' });
    store.createEdge('KNOWS', a, 2, {});

    const reopened = GraphStore.open(dir);
    assert.equal(reopened.nodeCount, 2);
    assert.equal(reopened.edgeCount, 1);
    assert.equal(reopened.journalRecords, 2);
  });

  it('drops a torn journal tail and truncates the journal', () => {
    const dir = tempDir();
    const store = GraphStore.open(dir);
    store.createNode(['Person'], { name: 'Ada' });
    fs.appendFileSync(path.join(dir, 'journal.jsonl'), '{"op":"createNode","node":{"id":99,');
    const reopened = GraphStore.open(dir);
    assert.equal(reopened.nodeCount, 1);
    assert.equal(reopened.journalRecords, 1);
    const journal = fs.readFileSync(path.join(dir, 'journal.jsonl'), 'utf8');
    assert.equal(journal.trim().split('\n').length, 1);
  });

  it('auto-checkpoints once the journal passes the threshold', () => {
    const dir = tempDir();
    const store = GraphStore.open(dir, { autoCheckpoint: 3 });
    store.createNode(['Person'], { name: 'A' });
    store.createNode(['Person'], { name: 'B' });
    assert.equal(store.stats().snapshotExists, false);
    store.createNode(['Person'], { name: 'C' });
    assert.equal(store.stats().snapshotExists, true);
    assert.equal(store.stats().journalRecords, 0);
    const reopened = GraphStore.open(dir);
    assert.equal(reopened.nodeCount, 3);
  });

  it('imports a snapshot-format dump with explicit ids', () => {
    const dir = tempDir();
    const store = GraphStore.open(dir);
    const counts = store.importGraph({
      nodes: [
        { id: 10, labels: ['Person'], properties: { name: 'Ada' } },
        { id: 20, labels: ['City'], properties: { name: 'London' } },
      ],
      edges: [{ id: 5, type: 'LIVES_IN', from: 10, to: 20, properties: {} }],
    });
    assert.deepEqual(counts, { nodes: 2, edges: 1 });
    const reopened = GraphStore.open(dir);
    assert.equal(reopened.getNode(10).properties.name, 'Ada');
    assert.equal(reopened.edgeCount, 1);
    // New ids continue past the imported ones.
    assert.equal(reopened.createNode(['Person']), 21);
  });

  it('rejects invalid import data and duplicate ids', () => {
    const dir = tempDir();
    const store = GraphStore.open(dir);
    assert.throws(() => store.importGraph({ nodes: [] }), /must be \{ nodes/);
    store.createNode(['Person'], { name: 'Ada' });
    assert.throws(
      () => store.importGraph({ nodes: [{ id: 1, labels: [], properties: {} }], edges: [] }),
      /already exists/,
    );
    assert.equal(store.nodeCount, 1); // failed import changed nothing
  });

  it('clears all data including snapshot and journal', () => {
    const dir = tempDir();
    const store = GraphStore.open(dir);
    store.createNode(['Person'], { name: 'Ada' });
    store.checkpoint();
    store.clear();
    assert.equal(store.nodeCount, 0);
    assert.equal(fs.existsSync(path.join(dir, 'snapshot.json')), false);
    assert.equal(fs.existsSync(path.join(dir, 'journal.jsonl')), false);
  });

  it('journals deletions so they survive reopen', () => {
    const dir = tempDir();
    const store = GraphStore.open(dir);
    const a = store.createNode(['Person'], { name: 'Ada' });
    const b = store.createNode(['Person'], { name: 'Grace' });
    store.createEdge('KNOWS', a, b, {});
    store.deleteNode(a);
    const reopened = GraphStore.open(dir);
    assert.equal(reopened.nodeCount, 1);
    assert.equal(reopened.edgeCount, 0);
  });
});
