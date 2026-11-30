'use strict';

/**
 * Cypher-lite query engine.
 *
 * Supported syntax (keywords are case-insensitive):
 *
 *   MATCH (a:Person {name: 'Ada'})-[r:KNOWS]->(b:Person)
 *   WHERE a.age > 30 AND b.name <> 'Bob'
 *   RETURN a.name, b, count(r) AS friends
 *   ORDER BY b.name DESC SKIP 0 LIMIT 10
 *
 *   MATCH (a)-[*1..3]->(b) RETURN a.name, b.name
 *   MATCH (a:Person {name: 'Ada'}), (b:Person {name: 'Grace'})
 *   RETURN shortestPath(a, b) AS path
 *
 * WHERE supports =, !=, <>, <, <=, >, >=, IS NULL, IS NOT NULL, AND, OR,
 * NOT and parentheses. RETURN supports plain variables (node or edge
 * objects), variable.property, count(var) / count(*), and
 * shortestPath(a, b[, 'TYPE']). ORDER BY sorts on a returned alias or a
 * variable.property expression.
 */

const KEYWORDS = new Set([
  'MATCH', 'WHERE', 'RETURN', 'ORDER', 'BY', 'ASC', 'DESC', 'SKIP', 'LIMIT',
  'AND', 'OR', 'NOT', 'IS', 'NULL', 'TRUE', 'FALSE', 'AS', 'DISTINCT',
]);

class QueryError extends Error {
  constructor(message) {
    super(message);
    this.name = 'QueryError';
  }
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

function tokenize(input) {
  const tokens = [];
  let i = 0;
  const push = (type, value) => tokens.push({ type, value });

  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '-' && input[i + 1] === '>') { push('ARROW_RIGHT', '->'); i += 2; continue; }
    if (ch === '<' && input[i + 1] === '-') { push('ARROW_LEFT', '<-'); i += 2; continue; }
    if (ch === '!' && input[i + 1] === '=') { push('NEQ', '!='); i += 2; continue; }
    if (ch === '<' && input[i + 1] === '>') { push('NEQ', '<>'); i += 2; continue; }
    if (ch === '<' && input[i + 1] === '=') { push('LTE', '<='); i += 2; continue; }
    if (ch === '>' && input[i + 1] === '=') { push('GTE', '>='); i += 2; continue; }
    if (ch === '.' && input[i + 1] === '.') { push('DOTDOT', '..'); i += 2; continue; }
    if ('()[]{},:.*=<>-'.includes(ch)) {
      push(ch, ch);
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      let value = '';
      while (j < input.length && input[j] !== ch) {
        if (input[j] === '\\' && j + 1 < input.length) { value += input[j + 1]; j += 2; continue; }
        if (ch === "'" && input[j] === "'" && input[j + 1] === "'") { value += "'"; j += 2; continue; }
        value += input[j];
        j++;
      }
      if (j >= input.length) throw new QueryError('unterminated string literal');
      push('STRING', value);
      i = j + 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < input.length && /[0-9]/.test(input[j])) j++;
      // A fractional part only counts when the dot is followed by a digit,
      // so "1..2" tokenizes as 1, "..", 2 rather than one bad number.
      if (input[j] === '.' && /[0-9]/.test(input[j + 1] ?? '')) {
        j++;
        while (j < input.length && /[0-9]/.test(input[j])) j++;
      }
      push('NUMBER', Number(input.slice(i, j)));
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < input.length && /[A-Za-z0-9_]/.test(input[j])) j++;
      push('IDENT', input.slice(i, j));
      i = j;
      continue;
    }
    throw new QueryError(`unexpected character "${ch}"`);
  }
  push('EOF', null);
  return tokens;
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

class Parser {
  constructor(tokens) {
    this.tokens = tokens;
    this.pos = 0;
  }

  peek() { return this.tokens[this.pos]; }
  next() { return this.tokens[this.pos++]; }

  isKeyword(word) {
    const t = this.peek();
    return t.type === 'IDENT' && t.value.toUpperCase() === word;
  }

  expectKeyword(word) {
    if (!this.isKeyword(word)) throw new QueryError(`expected ${word}, got "${this.peek().value}"`);
    this.next();
  }

  expect(type) {
    const t = this.next();
    if (t.type !== type) throw new QueryError(`expected "${type}", got "${t.value}"`);
    return t;
  }

  match(type) {
    if (this.peek().type === type) { this.next(); return true; }
    return false;
  }

  parseQuery() {
    this.expectKeyword('MATCH');
    const patterns = [this.parsePattern()];
    while (this.match(',')) patterns.push(this.parsePattern());
    let where = null;
    if (this.isKeyword('WHERE')) { this.next(); where = this.parseOr(); }
    this.expectKeyword('RETURN');
    const returns = this.parseReturnList();
    let orderBy = null;
    if (this.isKeyword('ORDER')) {
      this.next();
      this.expectKeyword('BY');
      orderBy = [this.parseSortItem()];
      while (this.match(',')) orderBy.push(this.parseSortItem());
    }
    let skip = 0;
    let limit = null;
    if (this.isKeyword('SKIP')) { this.next(); skip = this.parseNonNegativeInt(); }
    if (this.isKeyword('LIMIT')) { this.next(); limit = this.parseNonNegativeInt(); }
    if (this.peek().type !== 'EOF') {
      throw new QueryError(`unexpected trailing input "${this.peek().value}"`);
    }
    return { patterns, where, returns, orderBy, skip, limit };
  }

  parseNonNegativeInt() {
    const t = this.next();
    if (t.type !== 'NUMBER' || !Number.isInteger(t.value) || t.value < 0) {
      throw new QueryError('expected a non-negative integer');
    }
    return t.value;
  }

  parsePattern() {
    const steps = [this.parseNodePattern()];
    while (this.peek().type === '-' || this.peek().type === 'ARROW_LEFT') {
      const rel = this.parseRelPattern();
      const node = this.parseNodePattern();
      steps.push(rel, node);
    }
    return steps;
  }

  parseNodePattern() {
    this.expect('(');
    let variable = null;
    if (this.peek().type === 'IDENT' && !KEYWORDS.has(this.peek().value.toUpperCase())) {
      variable = this.next().value;
    }
    const labels = [];
    while (this.match(':')) {
      const label = this.next();
      if (label.type !== 'IDENT') throw new QueryError('expected a label after ":"');
      labels.push(label.value);
    }
    let properties = null;
    if (this.match('{')) {
      properties = {};
      if (this.peek().type !== '}') {
        for (;;) {
          const key = this.next();
          if (key.type !== 'IDENT') throw new QueryError('expected a property name');
          this.expect(':');
          properties[key.value] = this.parseLiteral();
          if (!this.match(',')) break;
        }
      }
      this.expect('}');
    }
    this.expect(')');
    return { kind: 'node', variable, labels, properties };
  }

  parseRelPattern() {
    let direction;
    if (this.peek().type === 'ARROW_LEFT') {
      this.next();
      direction = 'in';
    } else {
      this.expect('-');
      direction = 'out';
    }
    let variable = null;
    let type = null;
    let min = 1;
    let max = 1;
    if (this.match('[')) {
      if (this.peek().type === 'IDENT' && !KEYWORDS.has(this.peek().value.toUpperCase())) {
        variable = this.next().value;
      }
      if (this.match(':')) {
        const t = this.next();
        if (t.type !== 'IDENT') throw new QueryError('expected a relationship type after ":"');
        type = t.value;
      }
      if (this.match('*')) {
        min = 1;
        max = Infinity;
        let seenNumber = false;
        if (this.peek().type === 'NUMBER') { min = this.next().value; seenNumber = true; }
        if (this.match('DOTDOT')) {
          max = this.peek().type === 'NUMBER' ? this.next().value : Infinity;
        } else if (seenNumber) {
          // [*3] means exactly 3 hops.
          max = min;
        }
        if (min < 1 || max < min) throw new QueryError('invalid variable-length range');
      }
      this.expect(']');
    }
    if (this.peek().type === 'ARROW_RIGHT') {
      this.next();
      if (direction === 'in') throw new QueryError('conflicting relationship directions');
      direction = 'out';
    } else if (this.peek().type === '-') {
      this.next();
      direction = direction === 'in' ? 'in' : 'both';
    } else {
      throw new QueryError('expected "->", "<-" or "-" after relationship pattern');
    }
    return { kind: 'rel', variable, type, direction, min, max };
  }

  // -- WHERE expressions ----------------------------------------------------

  parseOr() {
    let left = this.parseAnd();
    while (this.isKeyword('OR')) {
      this.next();
      const right = this.parseAnd();
      left = { kind: 'or', left, right };
    }
    return left;
  }

  parseAnd() {
    let left = this.parseNot();
    while (this.isKeyword('AND')) {
      this.next();
      const right = this.parseNot();
      left = { kind: 'and', left, right };
    }
    return left;
  }

  parseNot() {
    if (this.isKeyword('NOT')) {
      this.next();
      return { kind: 'not', expr: this.parseNot() };
    }
    return this.parseComparison();
  }

  parseComparison() {
    if (this.match('(')) {
      const expr = this.parseOr();
      this.expect(')');
      return expr;
    }
    const left = this.parseOperand();
    if (this.isKeyword('IS')) {
      this.next();
      let negated = false;
      if (this.isKeyword('NOT')) { this.next(); negated = true; }
      this.expectKeyword('NULL');
      return { kind: 'isNull', operand: left, negated };
    }
    const peeked = this.peek();
    const ops = { '=': '=', NEQ: '!=', '<': '<', LTE: '<=', '>': '>', GTE: '>=' };
    if (!(peeked.type in ops)) {
      // Bare operand, e.g. WHERE a.active — truthiness of the value.
      return { kind: 'truthy', operand: left };
    }
    const opToken = this.next();
    const right = this.parseOperand();
    return { kind: 'compare', op: ops[opToken.type], left, right };
  }

  parseOperand() {
    const t = this.next();
    if (t.type === 'STRING' || t.type === 'NUMBER') return { kind: 'literal', value: t.value };
    if (t.type === 'IDENT') {
      const upper = t.value.toUpperCase();
      if (upper === 'TRUE') return { kind: 'literal', value: true };
      if (upper === 'FALSE') return { kind: 'literal', value: false };
      if (upper === 'NULL') return { kind: 'literal', value: null };
      if (KEYWORDS.has(upper)) throw new QueryError(`unexpected keyword "${t.value}"`);
      let property = null;
      if (this.match('.')) {
        const prop = this.next();
        if (prop.type !== 'IDENT') throw new QueryError('expected a property name after "."');
        property = prop.value;
      }
      return { kind: 'ref', variable: t.value, property };
    }
    if (t.type === '-' ) {
      const num = this.next();
      if (num.type !== 'NUMBER') throw new QueryError('expected a number after "-"');
      return { kind: 'literal', value: -num.value };
    }
    throw new QueryError(`unexpected token "${t.value}" in expression`);
  }

  parseLiteral() {
    const t = this.next();
    if (t.type === 'STRING' || t.type === 'NUMBER') return t.value;
    if (t.type === 'IDENT') {
      const upper = t.value.toUpperCase();
      if (upper === 'TRUE') return true;
      if (upper === 'FALSE') return false;
      if (upper === 'NULL') return null;
    }
    if (t.type === '-') {
      const num = this.next();
      if (num.type !== 'NUMBER') throw new QueryError('expected a number after "-"');
      return -num.value;
    }
    throw new QueryError(`expected a literal, got "${t.value}"`);
  }

  // -- RETURN ----------------------------------------------------------------

  parseReturnList() {
    let distinct = false;
    if (this.isKeyword('DISTINCT')) { this.next(); distinct = true; }
    if (this.match('*')) return { distinct, items: [{ kind: 'star' }] };
    const items = [this.parseReturnItem()];
    while (this.match(',')) items.push(this.parseReturnItem());
    return { distinct, items };
  }

  parseReturnItem() {
    const t = this.peek();
    if (t.type === 'IDENT') {
      const upper = t.value.toUpperCase();
      if (upper === 'COUNT') {
        this.next();
        this.expect('(');
        let arg = null;
        if (this.match('*')) {
          arg = '*';
        } else {
          const v = this.next();
          if (v.type !== 'IDENT') throw new QueryError('expected a variable in count()');
          arg = v.value;
        }
        this.expect(')');
        const alias = this.parseAlias() ?? `count(${arg})`;
        return { kind: 'count', arg, alias };
      }
      if (upper === 'SHORTESTPATH') {
        this.next();
        this.expect('(');
        const from = this.next();
        if (from.type !== 'IDENT') throw new QueryError('expected a variable in shortestPath()');
        this.expect(',');
        const to = this.next();
        if (to.type !== 'IDENT') throw new QueryError('expected a variable in shortestPath()');
        let type = null;
        if (this.match(',')) {
          const typeToken = this.next();
          if (typeToken.type !== 'STRING') throw new QueryError('shortestPath type must be a string');
          type = typeToken.value;
        }
        this.expect(')');
        const alias = this.parseAlias() ?? `shortestPath(${from.value}, ${to.value})`;
        return { kind: 'shortestPath', from: from.value, to: to.value, type, alias };
      }
    }
    const variable = this.next();
    if (variable.type !== 'IDENT' || KEYWORDS.has(variable.value.toUpperCase())) {
      throw new QueryError(`expected a variable in RETURN, got "${variable.value}"`);
    }
    let property = null;
    if (this.match('.')) {
      const prop = this.next();
      if (prop.type !== 'IDENT') throw new QueryError('expected a property name after "."');
      property = prop.value;
    }
    const alias = this.parseAlias() ?? (property ? `${variable.value}.${property}` : variable.value);
    return { kind: 'ref', variable: variable.value, property, alias };
  }

  parseAlias() {
    if (this.isKeyword('AS')) {
      this.next();
      const alias = this.next();
      if (alias.type !== 'IDENT') throw new QueryError('expected an alias after AS');
      return alias.value;
    }
    return null;
  }

  parseSortItem() {
    const variable = this.next();
    if (variable.type !== 'IDENT') throw new QueryError('expected a sort key');
    let property = null;
    if (this.match('.')) {
      const prop = this.next();
      if (prop.type !== 'IDENT') throw new QueryError('expected a property name after "."');
      property = prop.value;
    }
    let direction = 'ASC';
    if (this.isKeyword('ASC')) this.next();
    else if (this.isKeyword('DESC')) { this.next(); direction = 'DESC'; }
    return { key: property ? `${variable.value}.${property}` : variable.value, direction };
  }
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

function nodeMatches(node, pattern) {
  if (!node) return false;
  for (const label of pattern.labels) {
    if (!node.labels.includes(label)) return false;
  }
  if (pattern.properties) {
    for (const [key, value] of Object.entries(pattern.properties)) {
      if (node.properties[key] !== value) return false;
    }
  }
  return true;
}

function bindVariable(binding, variable, value) {
  if (variable === null) return binding;
  if (variable in binding) {
    // A repeated variable must bind to the same entity.
    return JSON.stringify(binding[variable]) === JSON.stringify(value) ? binding : null;
  }
  return { ...binding, [variable]: value };
}

function matchPattern(graph, steps, binding) {
  let bindings = [binding];
  const [firstNode, ...rest] = steps;
  bindings = bindings.flatMap((b) => {
    const candidates = firstNode.labels.length > 0
      ? graph.nodesWithLabel(firstNode.labels[0])
      : [...graph.nodes.values()].map((n) => graph.getNode(n.id));
    const out = [];
    for (const node of candidates) {
      if (!nodeMatches(node, firstNode)) continue;
      let bound = bindVariable(b, firstNode.variable, node);
      if (!bound) continue;
      // The walk head for the next relationship step is this node.
      bound = { ...bound, __current: node };
      out.push(bound);
    }
    return out;
  });

  for (let i = 0; i < rest.length; i += 2) {
    const rel = rest[i];
    const nodePattern = rest[i + 1];
    bindings = bindings.flatMap((b) => extendStep(graph, b, rel, nodePattern));
  }
  return bindings;
}

function extendStep(graph, binding, rel, nodePattern) {
  // The current node is the last node bound in this pattern walk: it is the
  // node variable of the previous step, tracked via a hidden key.
  const current = binding.__current;
  if (!current) return [];
  const results = [];
  // rel.type is null when the pattern names no type; the graph methods
  // treat undefined (not null) as "any type".
  const type = rel.type ?? undefined;
  const edges = rel.direction === 'in'
    ? graph.incoming(current.id, type)
    : rel.direction === 'out'
      ? graph.outgoing(current.id, type)
      : [...graph.outgoing(current.id, type), ...graph.incoming(current.id, type)];

  if (rel.max === 1) {
    for (const edge of edges) {
      const targetId = edge.from === current.id ? edge.to : edge.from;
      const target = graph.getNode(targetId);
      if (!nodeMatches(target, nodePattern)) continue;
      let bound = bindVariable(binding, rel.variable, edge);
      if (!bound) continue;
      bound = bindVariable(bound, nodePattern.variable, target);
      if (!bound) continue;
      results.push({ ...bound, __current: target });
    }
    return results;
  }

  // Variable-length: breadth-first walk of simple paths.
  const queue = [{ node: current, path: [], visited: new Set([current.id]) }];
  while (queue.length > 0) {
    const { node, path, visited } = queue.shift();
    if (path.length >= rel.min) {
      if (nodeMatches(node, nodePattern)) {
        let bound = bindVariable(binding, rel.variable, path.map((e) => ({ ...e })));
        if (bound) {
          bound = bindVariable(bound, nodePattern.variable, node);
          if (bound) results.push({ ...bound, __current: node });
        }
      }
    }
    if (path.length >= rel.max) continue;
    const nextEdges = rel.direction === 'in'
      ? graph.incoming(node.id, type)
      : rel.direction === 'out'
        ? graph.outgoing(node.id, type)
        : [...graph.outgoing(node.id, type), ...graph.incoming(node.id, type)];
    for (const edge of nextEdges) {
      const targetId = edge.from === node.id ? edge.to : edge.from;
      if (visited.has(targetId)) continue;
      const target = graph.getNode(targetId);
      const nextVisited = new Set(visited);
      nextVisited.add(targetId);
      queue.push({ node: target, path: [...path, edge], visited: nextVisited });
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// WHERE evaluation
// ---------------------------------------------------------------------------

function resolveOperand(binding, operand) {
  if (operand.kind === 'literal') return operand.value;
  const entity = binding[operand.variable];
  if (entity === undefined) return undefined;
  if (operand.property === null) return entity;
  if (entity && typeof entity === 'object' && 'properties' in entity) {
    return entity.properties[operand.property];
  }
  return undefined;
}

function evalExpr(binding, expr) {
  switch (expr.kind) {
    case 'or': return evalExpr(binding, expr.left) || evalExpr(binding, expr.right);
    case 'and': return evalExpr(binding, expr.left) && evalExpr(binding, expr.right);
    case 'not': return !evalExpr(binding, expr.expr);
    case 'isNull': {
      const value = resolveOperand(binding, expr.operand);
      return expr.negated ? value !== null && value !== undefined : value === null || value === undefined;
    }
    case 'truthy': {
      return Boolean(resolveOperand(binding, expr.operand));
    }
    case 'compare': {
      const left = resolveOperand(binding, expr.left);
      const right = resolveOperand(binding, expr.right);
      switch (expr.op) {
        case '=': return left === right;
        case '!=': return left !== right;
        case '<': return left < right;
        case '<=': return left <= right;
        case '>': return left > right;
        case '>=': return left >= right;
        default: throw new QueryError(`unknown operator ${expr.op}`);
      }
    }
    default: throw new QueryError(`unknown expression ${expr.kind}`);
  }
}

// ---------------------------------------------------------------------------
// Result building
// ---------------------------------------------------------------------------

function serializeEntity(entity) {
  if (entity === null || entity === undefined) return null;
  if (Array.isArray(entity)) return entity.map(serializeEntity);
  if (typeof entity === 'object' && 'properties' in entity) {
    if ('labels' in entity) {
      return { id: entity.id, labels: [...entity.labels], properties: { ...entity.properties } };
    }
    return {
      id: entity.id, type: entity.type, from: entity.from, to: entity.to,
      properties: { ...entity.properties },
    };
  }
  return entity;
}

function buildRow(graph, binding, returns) {
  const row = {};
  for (const item of returns.items) {
    if (item.kind === 'star') {
      for (const [key, value] of Object.entries(binding)) {
        if (key.startsWith('__')) continue;
        row[key] = serializeEntity(value);
      }
      continue;
    }
    if (item.kind === 'ref') {
      const entity = binding[item.variable];
      if (entity === undefined) { row[item.alias] = null; continue; }
      row[item.alias] = item.property === null
        ? serializeEntity(entity)
        : (entity.properties ? entity.properties[item.property] ?? null : null);
      continue;
    }
    if (item.kind === 'shortestPath') {
      const from = binding[item.from];
      const to = binding[item.to];
      if (!from || !to || typeof from.id !== 'number' || typeof to.id !== 'number') {
        row[item.alias] = null;
        continue;
      }
      row[item.alias] = graph.shortestPath(from.id, to.id, { type: item.type ?? undefined });
      continue;
    }
    // count() is handled by aggregation, not per-row.
  }
  return row;
}

function compareValues(a, b) {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a) < String(b) ? -1 : 1;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function runQuery(graph, queryString) {
  if (typeof queryString !== 'string' || queryString.trim() === '') {
    throw new QueryError('query must be a non-empty string');
  }
  const ast = new Parser(tokenize(queryString)).parseQuery();

  // Match all patterns; patterns after the first cross-join with earlier
  // bindings, and __current tracks the walk head of the latest pattern.
  let bindings = [{}];
  for (const pattern of ast.patterns) {
    bindings = bindings.flatMap((b) => {
      const seeded = { ...b, __current: undefined };
      // Seed __current from the first node step inside matchPattern by
      // re-deriving: matchPattern sets __current on every produced binding.
      const matched = matchPattern(graph, pattern, seeded);
      return matched;
    });
    // After each pattern, the walk head is stale for the next pattern; the
    // next matchPattern call seeds fresh candidates, so drop it.
    bindings = bindings.map(({ __current, ...rest }) => rest);
  }

  if (ast.where) {
    bindings = bindings.filter((b) => evalExpr(b, ast.where) === true);
  }

  const hasAggregate = ast.returns.items.some((item) => item.kind === 'count');
  let rows;
  if (hasAggregate) {
    const row = {};
    for (const item of ast.returns.items) {
      if (item.kind === 'count') {
        row[item.alias] = item.arg === '*'
          ? bindings.length
          : bindings.filter((b) => b[item.arg] !== undefined).length;
      }
    }
    rows = [row];
  } else {
    rows = bindings.map((b) => buildRow(graph, b, ast.returns));
    if (ast.returns.distinct) {
      const seen = new Set();
      rows = rows.filter((row) => {
        const key = JSON.stringify(row);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }
  }

  if (ast.orderBy) {
    rows.sort((a, b) => {
      for (const { key, direction } of ast.orderBy) {
        const cmp = compareValues(a[key], b[key]);
        if (cmp !== 0) return direction === 'DESC' ? -cmp : cmp;
      }
      return 0;
    });
  }

  return rows.slice(ast.skip, ast.limit === null ? undefined : ast.skip + ast.limit);
}

module.exports = { runQuery, QueryError };
