'use strict';

/**
 * Core in-memory property graph.
 *
 * A node is { id, labels: string[], properties: object }.
 * An edge is { id, type, from, to, properties: object }.
 * Property values are JSON scalars (string | number | boolean | null) or
 * arrays of scalars. Node and edge ids are auto-incrementing integers.
 *
 * The graph keeps three indexes so the query engine never scans the whole
 * graph for the common lookups: label -> nodes, type -> edges, and
 * node -> incident edges (split into outgoing / incoming).
 */

const SCALARS = new Set(['string', 'number', 'boolean']);

function isScalar(value) {
  return value === null || SCALARS.has(typeof value);
}

function assertProperties(properties, what) {
  if (properties === undefined) return {};
  if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) {
    throw new TypeError(`${what} properties must be a plain object`);
  }
  for (const [key, value] of Object.entries(properties)) {
    const ok = isScalar(value) || (Array.isArray(value) && value.every(isScalar));
    if (!ok) {
      throw new TypeError(
        `${what} property "${key}" must be a scalar or an array of scalars`,
      );
    }
  }
  return properties;
}

function assertLabels(labels) {
  if (labels === undefined) return [];
  if (!Array.isArray(labels) || labels.some((l) => typeof l !== 'string' || l === '')) {
    throw new TypeError('labels must be an array of non-empty strings');
  }
  return [...new Set(labels)];
}

function addToIndex(index, key, id) {
  let set = index.get(key);
  if (!set) {
    set = new Set();
    index.set(key, set);
  }
  set.add(id);
}

function removeFromIndex(index, key, id) {
  const set = index.get(key);
  if (!set) return;
  set.delete(id);
  if (set.size === 0) index.delete(key);
}

class Graph {
  constructor() {
    this.nodes = new Map();
    this.edges = new Map();
    this._nextNodeId = 1;
    this._nextEdgeId = 1;
    this._labelIndex = new Map();
    this._typeIndex = new Map();
    this._outIndex = new Map();
    this._inIndex = new Map();
  }

  get nodeCount() {
    return this.nodes.size;
  }

  get edgeCount() {
    return this.edges.size;
  }

  createNode(labels, properties) {
    const cleanLabels = assertLabels(labels);
    const cleanProps = assertProperties(properties, 'node');
    const id = this._nextNodeId++;
    const node = { id, labels: cleanLabels, properties: { ...cleanProps } };
    this.nodes.set(id, node);
    for (const label of cleanLabels) addToIndex(this._labelIndex, label, id);
    return id;
  }

  /**
   * Insert a node with an explicit id (used by persistence replay and
   * import). Throws if the id is already taken.
   */
  insertNode({ id, labels, properties }) {
    if (this.nodes.has(id)) throw new Error(`node id ${id} already exists`);
    const cleanLabels = assertLabels(labels);
    const cleanProps = assertProperties(properties, 'node');
    const node = { id, labels: cleanLabels, properties: { ...cleanProps } };
    this.nodes.set(id, node);
    for (const label of cleanLabels) addToIndex(this._labelIndex, label, id);
    if (typeof id === 'number') this._nextNodeId = Math.max(this._nextNodeId, id + 1);
    return id;
  }

  /**
   * Insert an edge with an explicit id (used by persistence replay and
   * import). Throws if the id is taken or either endpoint is missing.
   */
  insertEdge({ id, type, from, to, properties }) {
    if (this.edges.has(id)) throw new Error(`edge id ${id} already exists`);
    if (typeof type !== 'string' || type === '') {
      throw new TypeError('edge type must be a non-empty string');
    }
    if (!this.nodes.has(from)) throw new Error(`no node with id ${from}`);
    if (!this.nodes.has(to)) throw new Error(`no node with id ${to}`);
    const cleanProps = assertProperties(properties, 'edge');
    const edge = { id, type, from, to, properties: { ...cleanProps } };
    this.edges.set(id, edge);
    addToIndex(this._typeIndex, type, id);
    addToIndex(this._outIndex, from, id);
    addToIndex(this._inIndex, to, id);
    if (typeof id === 'number') this._nextEdgeId = Math.max(this._nextEdgeId, id + 1);
    return id;
  }

  getNode(id) {
    const node = this.nodes.get(id);
    if (!node) return null;
    return { id: node.id, labels: [...node.labels], properties: { ...node.properties } };
  }

  hasNode(id) {
    return this.nodes.has(id);
  }

  updateNode(id, properties) {
    const node = this.nodes.get(id);
    if (!node) throw new Error(`no node with id ${id}`);
    const cleanProps = assertProperties(properties, 'node');
    Object.assign(node.properties, cleanProps);
    return this.getNode(id);
  }

  setNodeLabels(id, labels) {
    const node = this.nodes.get(id);
    if (!node) throw new Error(`no node with id ${id}`);
    const cleanLabels = assertLabels(labels);
    for (const label of node.labels) removeFromIndex(this._labelIndex, label, id);
    node.labels = cleanLabels;
    for (const label of cleanLabels) addToIndex(this._labelIndex, label, id);
    return this.getNode(id);
  }

  deleteNode(id) {
    const node = this.nodes.get(id);
    if (!node) return false;
    // Delete incident edges first so no edge ever dangles.
    for (const edgeId of [...(this._outIndex.get(id) ?? []), ...(this._inIndex.get(id) ?? [])]) {
      this.deleteEdge(edgeId);
    }
    for (const label of node.labels) removeFromIndex(this._labelIndex, label, id);
    this.nodes.delete(id);
    return true;
  }

  createEdge(type, from, to, properties) {
    if (typeof type !== 'string' || type === '') {
      throw new TypeError('edge type must be a non-empty string');
    }
    if (!this.nodes.has(from)) throw new Error(`no node with id ${from}`);
    if (!this.nodes.has(to)) throw new Error(`no node with id ${to}`);
    const cleanProps = assertProperties(properties, 'edge');
    const id = this._nextEdgeId++;
    const edge = { id, type, from, to, properties: { ...cleanProps } };
    this.edges.set(id, edge);
    addToIndex(this._typeIndex, type, id);
    addToIndex(this._outIndex, from, id);
    addToIndex(this._inIndex, to, id);
    return id;
  }

  getEdge(id) {
    const edge = this.edges.get(id);
    if (!edge) return null;
    return { id: edge.id, type: edge.type, from: edge.from, to: edge.to, properties: { ...edge.properties } };
  }

  deleteEdge(id) {
    const edge = this.edges.get(id);
    if (!edge) return false;
    removeFromIndex(this._typeIndex, edge.type, id);
    removeFromIndex(this._outIndex, edge.from, id);
    removeFromIndex(this._inIndex, edge.to, id);
    this.edges.delete(id);
    return true;
  }

  nodesWithLabel(label) {
    const ids = this._labelIndex.get(label);
    if (!ids) return [];
    return [...ids].map((id) => this.getNode(id));
  }

  edgesOfType(type) {
    const ids = this._typeIndex.get(type);
    if (!ids) return [];
    return [...ids].map((id) => this.getEdge(id));
  }

  outgoing(id, type) {
    return this._incident(id, this._outIndex, type);
  }

  incoming(id, type) {
    return this._incident(id, this._inIndex, type);
  }

  _incident(id, index, type) {
    const ids = index.get(id);
    if (!ids) return [];
    const edges = [...ids].map((edgeId) => this.getEdge(edgeId));
    return type === undefined ? edges : edges.filter((e) => e.type === type);
  }

  /** Neighbour node ids. direction is 'out' | 'in' | 'both'. */
  neighbors(id, { direction = 'out', type } = {}) {
    if (!this.nodes.has(id)) throw new Error(`no node with id ${id}`);
    const out = direction === 'out' || direction === 'both'
      ? this.outgoing(id, type).map((e) => e.to) : [];
    const inn = direction === 'in' || direction === 'both'
      ? this.incoming(id, type).map((e) => e.from) : [];
    return [...new Set([...out, ...inn])];
  }

  degree(id) {
    if (!this.nodes.has(id)) throw new Error(`no node with id ${id}`);
    return (this._outIndex.get(id)?.size ?? 0) + (this._inIndex.get(id)?.size ?? 0);
  }

  /**
   * Breadth-first shortest path. Returns an array of node ids, or null when
   * unreachable. `type` restricts traversal to one edge type; `maxDepth`
   * caps the search (default: unlimited).
   */
  shortestPath(from, to, { type, maxDepth = Infinity } = {}) {
    if (!this.nodes.has(from)) throw new Error(`no node with id ${from}`);
    if (!this.nodes.has(to)) throw new Error(`no node with id ${to}`);
    if (from === to) return [from];
    const visited = new Map([[from, null]]);
    const queue = [from];
    while (queue.length > 0) {
      const current = queue.shift();
      const depth = pathLength(visited, current);
      if (depth >= maxDepth) continue;
      for (const next of this.neighbors(current, { direction: 'out', type })) {
        if (visited.has(next)) continue;
        visited.set(next, current);
        if (next === to) return reconstruct(visited, to);
        queue.push(next);
      }
    }
    return null;
  }

  toJSON() {
    return {
      nextNodeId: this._nextNodeId,
      nextEdgeId: this._nextEdgeId,
      nodes: [...this.nodes.values()].map((n) => ({
        id: n.id, labels: [...n.labels], properties: { ...n.properties },
      })),
      edges: [...this.edges.values()].map((e) => ({
        id: e.id, type: e.type, from: e.from, to: e.to, properties: { ...e.properties },
      })),
    };
  }

  static fromJSON(data) {
    const graph = new Graph();
    graph._nextNodeId = data.nextNodeId ?? 1;
    graph._nextEdgeId = data.nextEdgeId ?? 1;
    for (const n of data.nodes ?? []) {
      graph.nodes.set(n.id, { id: n.id, labels: [...n.labels], properties: { ...n.properties } });
      for (const label of n.labels) addToIndex(graph._labelIndex, label, n.id);
    }
    for (const e of data.edges ?? []) {
      graph.edges.set(e.id, {
        id: e.id, type: e.type, from: e.from, to: e.to, properties: { ...e.properties },
      });
      addToIndex(graph._typeIndex, e.type, e.id);
      addToIndex(graph._outIndex, e.from, e.id);
      addToIndex(graph._inIndex, e.to, e.id);
    }
    return graph;
  }

  clear() {
    this.nodes.clear();
    this.edges.clear();
    this._labelIndex.clear();
    this._typeIndex.clear();
    this._outIndex.clear();
    this._inIndex.clear();
    this._nextNodeId = 1;
    this._nextEdgeId = 1;
  }
}

function pathLength(visited, node) {
  let length = 0;
  let current = node;
  while (visited.get(current) !== null && visited.get(current) !== undefined) {
    length++;
    current = visited.get(current);
  }
  return length;
}

function reconstruct(visited, target) {
  const path = [];
  let current = target;
  while (current !== null && current !== undefined) {
    path.unshift(current);
    current = visited.get(current);
  }
  return path;
}

module.exports = { Graph };
