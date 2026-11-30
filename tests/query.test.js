'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { Graph } = require('../src/graph');
const { runQuery, QueryError } = require('../src/query');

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

describe('Cypher-lite queries', () => {
  it('matches node patterns by label and inline properties', () => {
    const { g } = socialGraph();
    const rows = runQuery(g, "MATCH (a:Person {name: 'Ada'}) RETURN a.name, a.age");
    assert.deepEqual(rows, [{ 'a.name': 'Ada', 'a.age': 36 }]);
    assert.equal(runQuery(g, 'MATCH (c:City) RETURN c.name').length, 1);
    assert.equal(runQuery(g, "MATCH (a:Person {name: 'Nobody'}) RETURN a").length, 0);
  });

  it('matches relationships in both directions', () => {
    const { g } = socialGraph();
    const out = runQuery(g, 'MATCH (a:Person)-[r:KNOWS]->(b:Person) RETURN a.name, b.name');
    assert.deepEqual(out, [
      { 'a.name': 'Ada', 'b.name': 'Grace' },
      { 'a.name': 'Grace', 'b.name': 'Alan' },
    ]);
    const into = runQuery(g, 'MATCH (a:Person)<-[r:KNOWS]-(b:Person) RETURN a.name, b.name');
    assert.deepEqual(into, [
      { 'a.name': 'Grace', 'b.name': 'Ada' },
      { 'a.name': 'Alan', 'b.name': 'Grace' },
    ]);
    const either = runQuery(g, 'MATCH (a:Person)-[r:KNOWS]-(b:Person) RETURN a.name, b.name');
    assert.equal(either.length, 4);
  });

  it('returns whole nodes and edges', () => {
    const { g } = socialGraph();
    const [row] = runQuery(g, "MATCH (a:Person {name: 'Ada'}) RETURN a");
    assert.deepEqual(row.a, { id: 1, labels: ['Person'], properties: { name: 'Ada', age: 36 } });
    const [edgeRow] = runQuery(g, 'MATCH (a)-[r:KNOWS]->(b) RETURN r');
    assert.equal(edgeRow.r.type, 'KNOWS');
    assert.equal(edgeRow.r.from, 1);
  });

  it('filters with WHERE comparisons, AND/OR/NOT and parentheses', () => {
    const { g } = socialGraph();
    const older = runQuery(g, 'MATCH (a:Person) WHERE a.age > 30 RETURN a.name ORDER BY a.name');
    assert.deepEqual(older.map((r) => r['a.name']), ['Ada', 'Alan']);
    const range = runQuery(g, 'MATCH (a:Person) WHERE a.age >= 30 AND a.age < 40 RETURN a.name');
    assert.deepEqual(range.map((r) => r['a.name']), ['Ada', 'Grace']);
    const either = runQuery(g, "MATCH (a:Person) WHERE a.name = 'Ada' OR a.name = 'Alan' RETURN a.name");
    assert.equal(either.length, 2);
    const grouped = runQuery(
      g,
      "MATCH (a:Person) WHERE (a.age < 35 OR a.age > 40) AND NOT a.name = 'Grace' RETURN a.name",
    );
    assert.deepEqual(grouped.map((r) => r['a.name']), ['Alan']);
    const missing = runQuery(g, 'MATCH (a:Person) WHERE a.nickname IS NULL RETURN a.name');
    assert.equal(missing.length, 3);
    const present = runQuery(g, 'MATCH (a:Person) WHERE a.nickname IS NOT NULL RETURN a.name');
    assert.equal(present.length, 0);
  });

  it('supports bare boolean operands in WHERE', () => {
    const g = new Graph();
    g.createNode(['Flag'], { active: true });
    g.createNode(['Flag'], { active: false });
    assert.equal(runQuery(g, 'MATCH (f:Flag) WHERE f.active RETURN f').length, 1);
  });

  it('supports count() aggregation', () => {
    const { g } = socialGraph();
    assert.deepEqual(runQuery(g, 'MATCH (a:Person) RETURN count(a) AS total'), [{ total: 3 }]);
    assert.deepEqual(runQuery(g, 'MATCH (a:Person) RETURN count(*) AS total'), [{ total: 3 }]);
    assert.deepEqual(runQuery(g, 'MATCH (a:Person)-[r]->(b) RETURN count(r) AS edges'), [{ edges: 4 }]);
  });

  it('supports ORDER BY, SKIP and LIMIT', () => {
    const { g } = socialGraph();
    const rows = runQuery(g, 'MATCH (a:Person) RETURN a.name ORDER BY a.name DESC SKIP 1 LIMIT 1');
    assert.deepEqual(rows, [{ 'a.name': 'Alan' }]); // DESC: Grace, Alan, Ada — skip Grace
    const byAge = runQuery(g, 'MATCH (a:Person) RETURN a.name, a.age ORDER BY a.age ASC');
    assert.deepEqual(byAge.map((r) => r['a.name']), ['Grace', 'Ada', 'Alan']);
  });

  it('supports DISTINCT', () => {
    const { g } = socialGraph();
    const rows = runQuery(g, 'MATCH (a:Person)-[r]->(b) RETURN DISTINCT b.name ORDER BY b.name');
    assert.deepEqual(rows.map((r) => r['b.name']), ['Alan', 'Grace', 'London']);
  });

  it('supports multi-pattern matches and repeated variables', () => {
    const { g } = socialGraph();
    const rows = runQuery(
      g,
      "MATCH (a:Person {name: 'Ada'}), (b:Person {name: 'Alan'}) RETURN a.name, b.name",
    );
    assert.deepEqual(rows, [{ 'a.name': 'Ada', 'b.name': 'Alan' }]);
    // Same variable in both steps must bind to the same node.
    const chain = runQuery(g, 'MATCH (a)-[r1]->(b), (b)-[r2]->(c) RETURN a.name, c.name');
    assert.deepEqual(chain, [
      { 'a.name': 'Ada', 'c.name': 'Alan' },
      { 'a.name': 'Grace', 'c.name': 'London' },
    ]);
  });

  it('supports variable-length paths', () => {
    const { g } = socialGraph();
    const twoHop = runQuery(g, 'MATCH (a:Person)-[*2]->(b:Person) RETURN a.name, b.name');
    assert.deepEqual(twoHop, [{ 'a.name': 'Ada', 'b.name': 'Alan' }]);
    const range = runQuery(g, 'MATCH (a:Person)-[*1..2]->(b:City) RETURN a.name, b.name ORDER BY a.name, b.name');
    assert.deepEqual(range, [
      { 'a.name': 'Ada', 'b.name': 'London' },
      { 'a.name': 'Alan', 'b.name': 'London' },
      { 'a.name': 'Grace', 'b.name': 'London' },
    ]);
    const typed = runQuery(g, 'MATCH (a:Person)-[:KNOWS*1..2]->(b:Person) RETURN a.name, b.name');
    assert.deepEqual(typed, [
      { 'a.name': 'Ada', 'b.name': 'Grace' },
      { 'a.name': 'Ada', 'b.name': 'Alan' },
      { 'a.name': 'Grace', 'b.name': 'Alan' },
    ]);
  });

  it('supports shortestPath() in RETURN', () => {
    const { g } = socialGraph();
    const [row] = runQuery(
      g,
      "MATCH (a:Person {name: 'Ada'}), (b:Person {name: 'Alan'}) RETURN shortestPath(a, b) AS path",
    );
    assert.deepEqual(row.path, [1, 2, 3]);
    const [typed] = runQuery(
      g,
      "MATCH (a:Person {name: 'Ada'}), (b:Person {name: 'Alan'}) RETURN shortestPath(a, b, 'LIVES_IN') AS path",
    );
    assert.equal(typed.path, null);
  });

  it('supports RETURN *', () => {
    const { g } = socialGraph();
    const rows = runQuery(g, "MATCH (a:Person {name: 'Ada'}) RETURN *");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].a.properties.name, 'Ada');
  });

  it('rejects malformed queries with QueryError', () => {
    const { g } = socialGraph();
    assert.throws(() => runQuery(g, ''), QueryError);
    assert.throws(() => runQuery(g, 'MATCH (a RETURN a'), QueryError);
    assert.throws(() => runQuery(g, 'MATCH (a) WHERE a.age > RETURN a'), QueryError);
    assert.throws(() => runQuery(g, 'MATCH (a) RETURN a LIMIT -1'), QueryError);
    assert.throws(() => runQuery(g, "MATCH (a:Person) RETURN a.name ORDER BY"), QueryError);
    assert.throws(() => runQuery(g, 'SELECT * FROM nodes'), QueryError);
  });
});
