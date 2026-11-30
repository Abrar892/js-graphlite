#!/usr/bin/env node
'use strict';

/**
 * graphlite — CLI for the GraphLite embedded graph database.
 *
 *   graphlite init [dir]                          create/open a store
 *   graphlite serve [--dir d] [--port p]          start the HTTP API
 *   graphlite query "<cypher>" [--dir d]          run a query, print rows as JSON
 *   graphlite import <file> [--dir d]             import a snapshot-format JSON dump
 *   graphlite export [--dir d] [--out file]       dump the graph as JSON
 *   graphlite stats [--dir d]                     show node/edge/journal counts
 *   graphlite shortest-path <from> <to> [--dir d] [--type T]
 *   graphlite checkpoint [--dir d]                write a snapshot, truncate the journal
 *   graphlite clear [--dir d] --yes               delete all data
 *
 * The store directory defaults to ./graphlite-data. The server reads its
 * bearer token from GRAPHLITE_TOKEN when set.
 */

const fs = require('node:fs');
const path = require('node:path');
const { GraphStore } = require('./store');
const { runQuery } = require('./query');
const { startServer } = require('./server');

const VERSION = '0.1.0';
const DEFAULT_DIR = './graphlite-data';

function usage() {
  return `graphlite ${VERSION} — tiny embedded graph database

Usage:
  graphlite init [dir]
  graphlite serve [--dir d] [--port p] [--host h]
  graphlite query "<cypher>" [--dir d]
  graphlite import <file> [--dir d]
  graphlite export [--dir d] [--out file]
  graphlite stats [--dir d]
  graphlite shortest-path <from> <to> [--dir d] [--type T]
  graphlite checkpoint [--dir d]
  graphlite clear [--dir d] --yes
  graphlite --help | --version

The store directory defaults to ${DEFAULT_DIR}.
The server reads its bearer token from GRAPHLITE_TOKEN when set.`;
}

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dir' || arg === '--port' || arg === '--host' || arg === '--out' || arg === '--type') {
      flags[arg.slice(2)] = args[++i];
      if (flags[arg.slice(2)] === undefined) fail(`missing value for ${arg}`);
    } else if (arg === '--yes') {
      flags.yes = true;
    } else if (arg.startsWith('--')) {
      fail(`unknown flag ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function fail(message) {
  console.error(`graphlite: ${message}`);
  console.error('Run `graphlite --help` for usage.');
  process.exit(1);
}

function openStore(flags) {
  return GraphStore.open(flags.dir ?? DEFAULT_DIR);
}

async function main(argv) {
  const [command, ...rest] = argv;
  if (command === undefined || command === '--help' || command === '-h') {
    console.log(usage());
    return;
  }
  if (command === '--version' || command === '-v') {
    console.log(VERSION);
    return;
  }

  const { flags, positional } = parseFlags(rest);

  switch (command) {
    case 'init': {
      const dir = positional[0] ?? flags.dir ?? DEFAULT_DIR;
      const store = GraphStore.open(dir);
      console.log(`store ready at ${path.resolve(dir)}`);
      console.log(JSON.stringify(store.stats()));
      return;
    }
    case 'serve': {
      const port = flags.port ? Number(flags.port) : 7373;
      if (!Number.isInteger(port) || port < 1 || port > 65535) fail('--port must be 1-65535');
      const { port: actualPort } = await startServer(flags.dir ?? DEFAULT_DIR, {
        port,
        host: flags.host ?? '127.0.0.1',
        token: process.env.GRAPHLITE_TOKEN ?? null,
      });
      console.log(`graphlite listening on http://127.0.0.1:${actualPort}`);
      console.log(`store: ${path.resolve(flags.dir ?? DEFAULT_DIR)}`);
      if (process.env.GRAPHLITE_TOKEN) console.log('bearer auth: on');
      return;
    }
    case 'query': {
      const query = positional[0];
      if (!query) fail('query requires a Cypher-lite query string');
      const store = openStore(flags);
      try {
        console.log(JSON.stringify(runQuery(store.graph, query), null, 2));
      } catch (err) {
        fail(err.message);
      }
      return;
    }
    case 'import': {
      const file = positional[0];
      if (!file) fail('import requires a JSON file');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const store = openStore(flags);
      try {
        const counts = store.importGraph(data);
        console.log(`imported ${counts.nodes} nodes, ${counts.edges} edges`);
      } catch (err) {
        fail(err.message);
      }
      return;
    }
    case 'export': {
      const store = openStore(flags);
      const dump = JSON.stringify(store.graph.toJSON(), null, 2);
      if (flags.out) {
        fs.writeFileSync(flags.out, `${dump}\n`);
        console.log(`exported ${store.nodeCount} nodes, ${store.edgeCount} edges to ${flags.out}`);
      } else {
        console.log(dump);
      }
      return;
    }
    case 'stats': {
      const store = openStore(flags);
      console.log(JSON.stringify(store.stats(), null, 2));
      return;
    }
    case 'shortest-path': {
      const from = Number(positional[0]);
      const to = Number(positional[1]);
      if (!Number.isInteger(from) || !Number.isInteger(to)) {
        fail('shortest-path requires integer node ids: shortest-path <from> <to>');
      }
      const store = openStore(flags);
      try {
        const path = store.shortestPath(from, to, { type: flags.type ?? undefined });
        console.log(JSON.stringify({ path }, null, 2));
      } catch (err) {
        fail(err.message);
      }
      return;
    }
    case 'checkpoint': {
      const store = openStore(flags);
      store.checkpoint();
      console.log('checkpoint written');
      return;
    }
    case 'clear': {
      if (!flags.yes) fail('clear deletes all data — pass --yes to confirm');
      const store = openStore(flags);
      store.clear();
      console.log('store cleared');
      return;
    }
    default:
      fail(`unknown command "${command}"`);
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(`graphlite: ${err.message}`);
  process.exit(1);
});
