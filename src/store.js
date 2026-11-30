'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Graph } = require('./graph');

/**
 * Durable graph store: an append-only JSONL journal plus periodic snapshots.
 *
 * Layout inside `dir`:
 *   snapshot.json  — full graph state as written by checkpoint()
 *   journal.jsonl  — one JSON record per mutation since the snapshot
 *
 * Every mutation appends its journal record synchronously as part of the
 * mutation, so a crash can only lose the mutation that was in flight — the
 * in-memory change and its journal record disappear together. open()
 * replays snapshot + journal; a torn final journal line (a partial write
 * from a crash) is discarded and the journal is truncated back to the last
 * complete record.
 *
 * checkpoint() writes a new snapshot atomically (temp file + rename) and
 * then truncates the journal. It also runs automatically once the journal
 * grows past `autoCheckpoint` records (default 1000).
 */
class GraphStore {
  constructor(dir, { autoCheckpoint = 1000 } = {}) {
    this.dir = dir;
    this.snapshotPath = path.join(dir, 'snapshot.json');
    this.journalPath = path.join(dir, 'journal.jsonl');
    this.autoCheckpoint = autoCheckpoint;
    this.graph = new Graph();
    this.journalRecords = 0;
  }

  static open(dir, options) {
    const store = new GraphStore(dir, options);
    fs.mkdirSync(dir, { recursive: true });

    if (fs.existsSync(store.snapshotPath)) {
      const data = JSON.parse(fs.readFileSync(store.snapshotPath, 'utf8'));
      store.graph = Graph.fromJSON(data);
    }

    if (fs.existsSync(store.journalPath)) {
      const raw = fs.readFileSync(store.journalPath, 'utf8');
      const lines = raw.split('\n').filter((line) => line.length > 0);
      const validLines = [];
      for (const line of lines) {
        try {
          const record = JSON.parse(line);
          store._applyRecord(record);
          validLines.push(line);
        } catch {
          // Torn or corrupt tail: stop replaying here.
          break;
        }
      }
      if (validLines.length !== lines.length) {
        // Truncate the journal back to the last complete record.
        fs.writeFileSync(
          store.journalPath,
          validLines.length > 0 ? `${validLines.join('\n')}\n` : '',
        );
      }
      store.journalRecords = validLines.length;
    }
    return store;
  }

  // -- mutations (journaled) ----------------------------------------------

  createNode(labels, properties) {
    const id = this.graph.createNode(labels, properties);
    const node = this.graph.getNode(id);
    this._append({ op: 'createNode', node });
    return id;
  }

  updateNode(id, properties) {
    const node = this.graph.updateNode(id, properties);
    this._append({ op: 'updateNode', id, properties: { ...node.properties } });
    return node;
  }

  setNodeLabels(id, labels) {
    const node = this.graph.setNodeLabels(id, labels);
    this._append({ op: 'setNodeLabels', id, labels: [...node.labels] });
    return node;
  }

  deleteNode(id) {
    if (!this.graph.hasNode(id)) return false;
    this._append({ op: 'deleteNode', id });
    return this.graph.deleteNode(id);
  }

  createEdge(type, from, to, properties) {
    const id = this.graph.createEdge(type, from, to, properties);
    const edge = this.graph.getEdge(id);
    this._append({ op: 'createEdge', edge });
    return id;
  }

  deleteEdge(id) {
    if (!this.graph.getEdge(id)) return false;
    this._append({ op: 'deleteEdge', id });
    return this.graph.deleteEdge(id);
  }

  // -- reads (delegated) ----------------------------------------------------

  getNode(id) { return this.graph.getNode(id); }
  getEdge(id) { return this.graph.getEdge(id); }
  nodesWithLabel(label) { return this.graph.nodesWithLabel(label); }
  edgesOfType(type) { return this.graph.edgesOfType(type); }
  neighbors(id, options) { return this.graph.neighbors(id, options); }
  shortestPath(from, to, options) { return this.graph.shortestPath(from, to, options); }

  get nodeCount() { return this.graph.nodeCount; }
  get edgeCount() { return this.graph.edgeCount; }

  // -- durability ------------------------------------------------------------

  checkpoint() {
    const tmpPath = `${this.snapshotPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.graph.toJSON()));
    fs.renameSync(tmpPath, this.snapshotPath);
    fs.writeFileSync(this.journalPath, '');
    this.journalRecords = 0;
  }

  /**
   * Import a snapshot-format dump ({ nodes: [...], edges: [...] }) with
   * explicit ids, journaling every record so the import is durable and
   * replays like any other mutation. Returns { nodes, edges } counts.
   */
  importGraph(data) {
    if (!data || typeof data !== 'object' || !Array.isArray(data.nodes) || !Array.isArray(data.edges)) {
      throw new TypeError('import data must be { nodes: [...], edges: [...] }');
    }
    // Validate everything before mutating anything.
    for (const node of data.nodes) {
      if (this.graph.hasNode(node.id)) throw new Error(`node id ${node.id} already exists`);
    }
    for (const edge of data.edges) {
      if (this.graph.getEdge(edge.id)) throw new Error(`edge id ${edge.id} already exists`);
    }
    let nodes = 0;
    let edges = 0;
    for (const node of data.nodes) {
      this.graph.insertNode(node);
      this._append({ op: 'createNode', node: this.graph.getNode(node.id) });
      nodes++;
    }
    for (const edge of data.edges) {
      this.graph.insertEdge(edge);
      this._append({ op: 'createEdge', edge: this.graph.getEdge(edge.id) });
      edges++;
    }
    return { nodes, edges };
  }

  /** Delete all data and start from an empty graph. */
  clear() {
    this.graph.clear();
    if (fs.existsSync(this.snapshotPath)) fs.unlinkSync(this.snapshotPath);
    if (fs.existsSync(this.journalPath)) fs.unlinkSync(this.journalPath);
    this.journalRecords = 0;
  }

  stats() {
    return {
      nodes: this.graph.nodeCount,
      edges: this.graph.edgeCount,
      journalRecords: this.journalRecords,
      snapshotExists: fs.existsSync(this.snapshotPath),
    };
  }

  // -- internals --------------------------------------------------------------

  _append(record) {
    fs.appendFileSync(this.journalPath, `${JSON.stringify(record)}\n`);
    this.journalRecords++;
    if (this.journalRecords >= this.autoCheckpoint) this.checkpoint();
  }

  _applyRecord(record) {
    switch (record.op) {
      case 'createNode':
        this.graph.insertNode(record.node);
        break;
      case 'updateNode':
        this.graph.updateNode(record.id, record.properties);
        break;
      case 'setNodeLabels':
        this.graph.setNodeLabels(record.id, record.labels);
        break;
      case 'deleteNode':
        this.graph.deleteNode(record.id);
        break;
      case 'createEdge':
        this.graph.insertEdge(record.edge);
        break;
      case 'deleteEdge':
        this.graph.deleteEdge(record.id);
        break;
      default:
        throw new Error(`unknown journal op "${record.op}"`);
    }
  }
}

module.exports = { GraphStore };
