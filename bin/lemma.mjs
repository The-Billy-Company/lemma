#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error('Lemma requires Node.js 24 or newer.');
  process.exit(1);
}
const runtime = new URL('../dist/', import.meta.url);
if (!existsSync(new URL('src/cli.js', runtime))) {
  console.error('Lemma has not been built. Run npm install in the checkout before using the CLI.');
  process.exit(1);
}
const [command, ...args] = process.argv.slice(2);
const entry = command === 'serve' ? 'src/server.js'
  : command === 'desktop' ? 'tools/desktop.mjs'
  : command === 'setup-lean' ? 'tools/lean-setup.mjs'
  : 'src/cli.js';
if (entry !== 'src/cli.js') process.argv = [process.execPath, fileURLToPath(new URL(entry, runtime)), ...args];
try {
  await import(new URL(entry, runtime).href);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Lemma failed.');
  process.exitCode = 1;
}
