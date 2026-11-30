# GraphLite

A tiny embedded graph database in zero-dependency Node.js.

GraphLite stores a property graph — labelled nodes with properties,
typed relationships between them — on disk, answers Cypher-lite queries
against it, and serves it over HTTP. No dependencies, no daemon to
install, no build step: `node src/cli.js serve` and the database is up.

## Why this exists

Relational tables flatten relationships into joins, and document stores
make you re-derive them at query time. For data that *is* relationships —
who knows whom, what depends on what, how things connect — a graph is the
honest model. GraphLite is a from-scratch implementation of that model,
small enough to read in an afternoon and complete enough to use: a real
query language, durable storage, and an API.

## Quick start

```bash
# Start the server (data lives in ./graphlite-data)
node src/cli.js serve

# In another terminal, add some nodes and an edge
curl -X POST localhost:7373/nodes \
  -H 'Content-Type: application/json' \
  -d '{"labels":["Person"],"properties":{"name":"Ada","age":36}}'
curl -X POST localhost:7373/nodes \
  -H 'Content-Type: application/json' \
  -d '{"labels":["Person"],"properties":{"name":"Grace","age":30}}'
curl -X POST localhost:7373/edges \
  -H 'Content-Type: application/json' \
  -d '{"type":"KNOWS","from":1,"to":2,"properties":{"since":2019}}'

# Ask who Ada knows
curl -X POST localhost:7373/query \
  -H 'Content-Type: application/json' \
  -d '{"query":"MATCH (a:Person {name: '\''Ada'\''})-[r:KNOWS]->(b:Person) RETURN b.name"}'
# {"rows":[{"b.name":"Grace"}]}
```

Or skip the server and use the CLI against a store directly:

```bash
node src/cli.js import examples/social.json --dir ./graphlite-data
node src/cli.js query "MATCH (a:Person)-[*1..2]->(b:City) RETURN a.name, b.name" --dir ./graphlite-data
node src/cli.js shortest-path 1 3 --dir ./graphlite-data
```

## Design decisions

1. **Indexes, not scans, for the common lookups.** The graph keeps a
   label → nodes index, a type → edges index, and per-node outgoing /
   incoming edge indexes, so a query that starts from `:Person` never
   walks the whole graph. The query engine uses the most selective label
   to seed its first pattern step and extends bindings step by step.

2. **Journal + snapshot durability, borrowed from real databases.**
   Every mutation appends one JSON record to an append-only journal as
   part of the mutation, so a crash loses at most the mutation in flight —
   the in-memory change and its journal record disappear together.
   `checkpoint` folds the journal into a snapshot (written atomically via
   temp file + rename) and truncates the journal. On open, a torn final
   journal line — a partial write from a crash — is discarded and the
   journal is truncated back to the last complete record. The journal
   also auto-checkpoints after 1000 records.

3. **A small, honest query language.** Cypher-lite supports `MATCH`
   patterns with labels, inline properties and multi-hop
   (`-[*1..3]->`) relationships, `WHERE` with comparisons, `AND`/`OR`/
   `NOT` and `IS NULL`, `RETURN` with property access, `count()`,
   `shortestPath()` and `DISTINCT`, plus `ORDER BY`/`SKIP`/`LIMIT`.
   It deliberately stops short of full Cypher: no `CREATE` in the
   language (writes go through the API/CLI, where they can be journaled),
   no aggregations beyond `count`. The parser is a hand-rolled tokenizer
   and recursive-descent parser — no grammar generator, no dependencies.

4. **Zero dependencies, everywhere.** The server is plain `node:http`,
   tests are `node:test`, the CLI is argument parsing by hand. There is
   nothing to install, nothing to audit, and `npm test` runs in under a
   second.

## Query language

```cypher
-- Who does Ada know, and where do they live?
MATCH (a:Person {name: 'Ada'})-[r:KNOWS]->(b:Person)-[:LIVES_IN]->(c:City)
RETURN b.name, c.name

-- Friends of friends, one or two hops out
MATCH (a:Person)-[:KNOWS*1..2]->(b:Person)
RETURN a.name, b.name

-- How many people are in the graph?
MATCH (a:Person) RETURN count(a) AS total

-- The shortest chain between two people
MATCH (a:Person {name: 'Ada'}), (b:Person {name: 'Alan'})
RETURN shortestPath(a, b) AS path

-- Filtered, sorted, paged
MATCH (a:Person) WHERE a.age >= 30 AND a.nickname IS NULL
RETURN a.name, a.age ORDER BY a.age DESC SKIP 10 LIMIT 10
```

## HTTP API

| Method | Route | Description |
| --- | --- | --- |
| GET | `/health` | Liveness probe |
| GET | `/stats` | Node/edge/journal counts |
| POST | `/nodes` | Create a node → `201` |
| GET / PATCH / DELETE | `/nodes/:id` | Read, update properties, delete (cascades to edges) |
| POST | `/edges` | Create an edge → `201` |
| GET / DELETE | `/edges/:id` | Read, delete |
| POST | `/query` | Run a Cypher-lite query → `{ rows }` |
| POST | `/shortest-path` | `{ from, to, type? }` → `{ path }` |
| POST | `/checkpoint` | Write a snapshot, truncate the journal |

Set `GRAPHLITE_TOKEN` to require `Authorization: Bearer <token>` on every
route except `GET /health`.

## CLI

```
graphlite init [dir]                          create/open a store
graphlite serve [--dir d] [--port p]          start the HTTP API (default port 7373)
graphlite query "<cypher>" [--dir d]          run a query, print rows as JSON
graphlite import <file> [--dir d]             import a snapshot-format JSON dump
graphlite export [--dir d] [--out file]       dump the graph as JSON
graphlite stats [--dir d]                     node/edge/journal counts
graphlite shortest-path <from> <to> [--dir d] [--type T]
graphlite checkpoint [--dir d]                snapshot + truncate journal
graphlite clear [--dir d] --yes               delete all data
```

The store directory defaults to `./graphlite-data` and contains
`snapshot.json` and `journal.jsonl`.

## Use it as a library

```js
const { Graph, runQuery, GraphStore } = require('graphlite');

// In-memory
const graph = new Graph();
const ada = graph.createNode(['Person'], { name: 'Ada' });
const grace = graph.createNode(['Person'], { name: 'Grace' });
graph.createEdge('KNOWS', ada, grace, { since: 2019 });
runQuery(graph, 'MATCH (a)-[:KNOWS]->(b) RETURN a.name, b.name');

// Durable
const store = GraphStore.open('./graphlite-data');
store.createNode(['City'], { name: 'London' });
store.checkpoint();
```

## Project structure

```
src/
  graph.js    property-graph model: nodes, edges, indexes, BFS shortest path
  query.js    Cypher-lite tokenizer, parser and pattern matcher
  store.js    journal + snapshot persistence, crash recovery
  server.js   zero-dependency HTTP API
  cli.js      command-line interface
  index.js    public exports
tests/
  graph.test.js   query.test.js   store.test.js   server.test.js
examples/
  social.json     a small social graph to import and explore
```

## Testing

```bash
npm test   # node:test, 42 tests, no dependencies
```

## License

MIT
