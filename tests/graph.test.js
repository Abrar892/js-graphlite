'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { Graph } = require('../src/graph');

function socialGraph() {
  const g = new Graph();
  const ada = g.createNode(['Person'], { name: 'Ada', age: 36 });
  const grace = g.createNode(['Person'], { name: 'Grace', age: 30 });
  const alan = g.createNode(['Person'], { name: 'Alan', age: 41 });
  const london = g.createNode(['City'], { name: 'London' });
  g.createEdge('KNOWS', ada, grace, { since: 2019 });
  g.createEdge('KNOWS', grace, alan, { since: 2020 });
  g.createEdge('LIVES_IN', ada, london, {});
  g.createEdge('LIVES_IN', alan, london, {});
  return { g, ada, grace, alan, london };
}

describe('Graph model', () => {
  it('creates nodes with auto-incrementing ids and labels', () => {
    const g = new Graph();
    const id = g.createNode(['Person', 'Admin'], { name: 'Ada' });
    assert.equal(id, 1);
    assert.deepEqual(g.getNode(id), { id: 1, labels: ['Person', 'Admin'], properties: { name: 'Ada' } });
    assert.equal(g.nodeCount, 1);
  });

  it('deduplicates labels and defaults to no labels or properties', () => {
    const g = new Graph();
    const id = g.createNode(['Person', 'Person']);
    assert.deepEqual(g.getNode(id).labels, ['Person']);
    assert.deepEqual(g.getNode(id).properties, {});
  });

  it('rejects non-scalar property values', () => {
    const g = new Graph();
    assert.throws(() => g.createNode(['Person'], { nested: { a: 1 } }), /must be a scalar/);
    assert.throws(() => g.createNode(['Person'], { f: () => 1 }), /must be a scalar/);
    // Arrays of scalars are fine.
    const id = g.createNode(['Person'], { tags: ['a', 'b'], score: 1.5, active: true, note: null });
    assert.equal(g.getNode(id).properties.tags.length, 2);
  });

  it('updates properties by merging and can replace labels', () => {
    const { g, ada } = socialGraph();
    g.updateNode(ada, { age: 37, city: 'London' });
    assert.deepEqual(g.getNode(ada).properties, { name: 'Ada', age: 37, city: 'London' });
    g.setNodeLabels(ada, ['Person', 'Founder']);
    assert.deepEqual(g.getNode(ada).labels, ['Person', 'Founder']);
    assert.equal(g.nodesWithLabel('Founder').length, 1);
  });

  it('throws when updating or labelling a missing node', () => {
    const g = new Graph();
    assert.throws(() => g.updateNode(99, { a: 1 }), /no node with id 99/);
    assert.throws(() => g.setNodeLabels(99, ['X']), /no node with id 99/);
  });

  it('creates edges and rejects dangling endpoints', () => {
    const g = new Graph();
    const a = g.createNode(['Person']);
    assert.throws(() => g.createEdge('KNOWS', a, 99), /no node with id 99/);
    assert.throws(() => g.createEdge('', a, a), /non-empty string/);
    const e = g.createEdge('KNOWS', a, a, { since: 2020 });
    assert.equal(g.getEdge(e).type, 'KNOWS');
    assert.equal(g.edgeCount, 1);
  });

  it('deleting a node cascades to its incident edges', () => {
    const { g, ada } = socialGraph();
    assert.equal(g.deleteNode(ada), true);
    assert.equal(g.nodeCount, 3);
    assert.equal(g.edgeCount, 2); // KNOWS Ada->Grace and LIVES_IN Ada->London gone
    assert.equal(g.deleteNode(ada), false);
  });

  it('deleting an edge leaves the nodes alone', () => {
    const { g } = socialGraph();
    const [edge] = g.edgesOfType('KNOWS');
    assert.equal(g.deleteEdge(edge.id), true);
    assert.equal(g.edgeCount, 3);
    assert.equal(g.nodeCount, 4);
    assert.equal(g.deleteEdge(edge.id), false);
  });

  it('finds nodes by label and edges by type', () => {
    const { g } = socialGraph();
    assert.equal(g.nodesWithLabel('Person').length, 3);
    assert.equal(g.nodesWithLabel('City').length, 1);
    assert.equal(g.nodesWithLabel('Missing').length, 0);
    assert.equal(g.edgesOfType('KNOWS').length, 2);
    assert.equal(g.edgesOfType('LIVES_IN').length, 2);
  });

  it('reports neighbours by direction and type', () => {
    const { g, ada, grace, alan, london } = socialGraph();
    assert.deepEqual(g.neighbors(ada, { direction: 'out' }).sort(), [grace, london].sort());
    assert.deepEqual(g.neighbors(grace, { direction: 'in' }), [ada]);
    assert.deepEqual(g.neighbors(grace, { direction: 'both' }).sort(), [ada, alan].sort());
    assert.deepEqual(g.neighbors(ada, { direction: 'out', type: 'KNOWS' }), [grace]);
    assert.equal(g.degree(grace), 2);
  });

  it('finds shortest paths and returns null when unreachable', () => {
    const { g, ada, alan, london } = socialGraph();
    assert.deepEqual(g.shortestPath(ada, alan), [ada, 2, alan]);
    assert.deepEqual(g.shortestPath(ada, london), [ada, london]);
    assert.deepEqual(g.shortestPath(ada, ada), [ada]);
    const isolated = g.createNode(['Person'], { name: 'Solo' });
    assert.equal(g.shortestPath(ada, isolated), null);
    assert.deepEqual(g.shortestPath(ada, alan, { type: 'KNOWS' }), [ada, 2, alan]);
    assert.equal(g.shortestPath(ada, alan, { type: 'LIVES_IN' }), null);
    assert.equal(g.shortestPath(ada, alan, { maxDepth: 1 }), null);
  });

  it('round-trips through JSON including id counters', () => {
    const { g, ada } = socialGraph();
    const g2 = Graph.fromJSON(JSON.parse(JSON.stringify(g.toJSON())));
    assert.equal(g2.nodeCount, 4);
    assert.equal(g2.edgeCount, 4);
    assert.deepEqual(g2.getNode(ada), g.getNode(ada));
    // New ids continue after the restored counter, never colliding.
    assert.equal(g2.createNode(['Person']), 5);
  });

  it('inserts nodes and edges with explicit ids', () => {
    const g = new Graph();
    g.insertNode({ id: 42, labels: ['Person'], properties: { name: 'Ada' } });
    g.insertNode({ id: 7, labels: ['City'], properties: {} });
    g.insertEdge({ id: 9, type: 'LIVES_IN', from: 42, to: 7, properties: {} });
    assert.equal(g.getNode(42).properties.name, 'Ada');
    assert.equal(g.createNode(['Person']), 43); // counter advanced past 42
    assert.throws(() => g.insertNode({ id: 42, labels: [], properties: {} }), /already exists/);
    assert.throws(() => g.insertEdge({ id: 10, type: 'X', from: 42, to: 999, properties: {} }), /no node/);
  });
});
