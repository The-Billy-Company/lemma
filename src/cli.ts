import { readFile, writeFile } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { parseAction, parseWorkspace, type Action, type BlockKind, type BlockPatch, type Workspace } from './model.ts';
import type { LeanEnvironment } from './lean.ts';
import { packageRoot } from './runtime.ts';

const { version } = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')) as { version: string };
const HELP = `Lemma ${version} — a shared mathematical workspace

Usage: lemma <command>

  --version, -v                       Print the installed version
  desktop                             Open the native Tauri app
  serve                               Run the local service independently
  status [--json]                     Read the live workspace
  add <kind> [title] [options]         Add a mathematical block
  set <id> [options]                   Edit a block
  remove <id>                         Remove a block
  move <id> --before <id> | --last     Reorder blocks and Lean declarations
  title <text>                        Rename the workspace
  compile <file> [--title <text>]      Add Lean source and check the workspace
  doctor [--json]                     Inspect Lean and library readiness
  setup-lean                          Prepare the pinned Lean libraries
  lean [--check] [--out <path>]        Export Lean; optionally check it
  reset                               Clear the workspace

Kinds: text, definition, theorem, example
Options: --content <text> | --content-file <path>
         --lean <source> | --lean-file <path>
Set also accepts --title <text> and --kind <kind>.

The CLI and app share http://127.0.0.1:4317; override with LEMMA_URL.
`;

interface Arguments { positionals: string[]; options: Map<string, string>; flags: Set<string> }
function argumentsFor(args: string[], permitted: readonly string[], flags: readonly string[] = []): Arguments {
  const result: Arguments = { positionals: [], options: new Map(), flags: new Set() };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (!arg.startsWith('--')) { result.positionals.push(arg); continue; }
    const key = arg.slice(2);
    if (result.flags.has(key) || result.options.has(key)) throw new Error(`Duplicate option: ${arg}.`);
    if (flags.includes(key)) { result.flags.add(key); continue; }
    if (!permitted.includes(key)) throw new Error(`Unknown option: ${arg}.`);
    const value = args[++index];
    if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value.`);
    result.options.set(key, value);
  }
  return result;
}
function requireCount(args: Arguments, minimum: number, maximum = minimum): void {
  if (args.positionals.length < minimum || args.positionals.length > maximum) throw new Error('Unexpected number of positional arguments. Run lemma --help.');
}
function positional(args: Arguments, index: number): string {
  const value = args.positionals[index];
  if (value === undefined) throw new Error('Missing required argument. Run lemma --help.');
  return value;
}
function kind(value: string): BlockKind {
  if (value === 'text' || value === 'definition' || value === 'theorem' || value === 'example') return value;
  throw new Error('Kind must be text, definition, theorem, or example.');
}
function baseUrl(): string {
  const url = new URL(process.env.LEMMA_URL ?? 'http://127.0.0.1:4317');
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('LEMMA_URL must be a local HTTP URL.');
  return url.origin;
}
async function request(path: string, action?: Action | 'check'): Promise<string> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl()}${path}`, {
      method: action === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', 'X-Lemma-Actor': 'cli' },
      body: action === undefined ? undefined : JSON.stringify(action === 'check' ? {} : { ...action, actor: 'cli' }),
      signal: AbortSignal.timeout(action === 'check' ? 330_000 : path === '/api/lean/environment' ? 15_000 : 5_000),
    });
  } catch (error) { throw new Error(`Cannot reach Lemma at ${baseUrl()}. Start it with lemma desktop or lemma serve. ${error instanceof Error ? error.message : ''}`); }
  const body = await response.text();
  if (!response.ok) {
    let detail = body;
    try { const parsed: unknown = JSON.parse(body); if (typeof parsed === 'object' && parsed !== null && 'error' in parsed && typeof parsed.error === 'string') detail = parsed.error; } catch { /* Preserve non-JSON diagnostics. */ }
    throw new Error(`${response.status}: ${detail}`);
  }
  return body;
}
function stateFrom(body: string): { workspace: Workspace; envelope: Record<string, unknown> } {
  const parsed: unknown = JSON.parse(body);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Server returned an invalid state.');
  const envelope = parsed as Record<string, unknown>;
  return { workspace: parseWorkspace(envelope.workspace), envelope };
}
async function send(action: Action, added = false): Promise<Workspace> {
  const { workspace } = stateFrom(await request('/api/action', parseAction({ ...action, actor: 'cli' })));
  console.log(`r${workspace.revision} ${workspace.events.at(-1)?.message ?? 'Workspace updated.'}`);
  if (added) console.log(`id: ${workspace.blocks.at(-1)?.id ?? ''}`);
  return workspace;
}
function printProof(body: string, expectedBlock?: { id: string; lean: string }): void {
  const { workspace, envelope } = stateFrom(body);
  if (expectedBlock !== undefined && workspace.blocks.find((block) => block.id === expectedBlock.id)?.lean !== expectedBlock.lean) throw new Error('The submitted block changed before compilation finished. Check the current source again.');
  const proof = envelope.proof;
  if (typeof proof !== 'object' || proof === null || !('status' in proof) || typeof proof.status !== 'string' || !('revision' in proof) || proof.revision !== workspace.revision) throw new Error('Server returned a proof result for a different or invalid workspace revision.');
  console.log(`Lean: ${proof.status} · revision ${workspace.revision}`);
  if ('diagnostics' in proof && typeof proof.diagnostics === 'string' && proof.diagnostics.trim()) console.log(proof.diagnostics.trim());
  if (proof.status !== 'verified') process.exitCode = 1;
}
function environmentFrom(body: string): LeanEnvironment {
  const value: unknown = JSON.parse(body);
  if (typeof value !== 'object' || value === null || !('status' in value) || !('projectRoot' in value) || !('toolchain' in value) || !('version' in value) || !('lake' in value) || !('libraries' in value) || !('diagnostics' in value)) throw new Error('Server returned an invalid Lean environment.');
  if ((value.status !== 'ready' && value.status !== 'unavailable') || typeof value.projectRoot !== 'string' || typeof value.toolchain !== 'string' || (value.version !== null && typeof value.version !== 'string') || (value.lake !== null && typeof value.lake !== 'string') || !Array.isArray(value.libraries) || !Array.isArray(value.diagnostics)) throw new Error('Server returned an invalid Lean environment.');
  const libraries = value.libraries.map((library: unknown): LeanEnvironment['libraries'][number] => {
    if (typeof library !== 'object' || library === null || !('name' in library) || (library.name !== 'Mathlib' && library.name !== 'Cslib') || !('revision' in library) || typeof library.revision !== 'string' || !('source' in library) || typeof library.source !== 'boolean' || !('compiled' in library) || typeof library.compiled !== 'boolean') throw new Error('Server returned an invalid Lean library.');
    return { name: library.name, revision: library.revision, source: library.source, compiled: library.compiled };
  });
  const diagnostics = value.diagnostics.map((diagnostic: unknown): string => { if (typeof diagnostic !== 'string') throw new Error('Server returned invalid environment diagnostics.'); return diagnostic; });
  return { status: value.status, projectRoot: value.projectRoot, toolchain: value.toolchain, version: value.version, lake: value.lake, libraries, diagnostics };
}
async function sourceOption(args: Arguments, name: 'content' | 'lean'): Promise<string | undefined> {
  const inline = args.options.get(name);
  const file = args.options.get(`${name}-file`);
  if (inline !== undefined && file !== undefined) throw new Error(`Choose --${name} or --${name}-file.`);
  return file === undefined ? inline : await readFile(resolve(file), 'utf8');
}
async function blockFields(args: Arguments): Promise<BlockPatch> {
  const patch: BlockPatch = {};
  const title = args.options.get('title');
  if (title !== undefined) patch.title = title;
  const blockKind = args.options.get('kind');
  if (blockKind !== undefined) patch.kind = kind(blockKind);
  const content = await sourceOption(args, 'content');
  const lean = await sourceOption(args, 'lean');
  if (content !== undefined) patch.content = content;
  if (lean !== undefined) patch.lean = lean;
  return patch;
}
async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === undefined || ['--help', '-h', 'help'].includes(command)) { console.log(HELP); return; }
  switch (command) {
    case '--version': case '-v': case '-V': case 'version': {
      const parsed = argumentsFor(args, []); requireCount(parsed, 0);
      console.log(version); return;
    }
    case 'status': {
      const parsed = argumentsFor(args, [], ['json']); requireCount(parsed, 0);
      const { workspace, envelope } = stateFrom(await request('/api/state'));
      if (parsed.flags.has('json')) console.log(JSON.stringify(envelope, null, 2));
      else {
        console.log(`${workspace.title}\nRevision ${workspace.revision} · ${workspace.blocks.length} blocks`);
        for (const block of workspace.blocks) console.log(`${block.id.padEnd(24)} ${block.kind} · ${block.title || 'Untitled'}${block.lean.trim() ? ' · Lean source' : ''}`);
      }
      return;
    }
    case 'add': {
      const parsed = argumentsFor(args, ['content', 'content-file', 'lean', 'lean-file']); requireCount(parsed, 1, 2);
      const action: Extract<Action, { type: 'add' }> = { type: 'add', kind: kind(positional(parsed, 0)) };
      if (parsed.positionals[1] !== undefined) action.title = parsed.positionals[1];
      const content = await sourceOption(parsed, 'content'); const lean = await sourceOption(parsed, 'lean');
      if (content !== undefined) action.content = content;
      if (lean !== undefined) action.lean = lean;
      await send(action, true); return;
    }
    case 'set': {
      const parsed = argumentsFor(args, ['title', 'kind', 'content', 'content-file', 'lean', 'lean-file']); requireCount(parsed, 1);
      await send({ type: 'update', id: positional(parsed, 0), patch: await blockFields(parsed) }); return;
    }
    case 'remove': { const parsed = argumentsFor(args, []); requireCount(parsed, 1); await send({ type: 'remove', id: positional(parsed, 0) }); return; }
    case 'move': {
      const parsed = argumentsFor(args, ['before'], ['last']); requireCount(parsed, 1);
      const before = parsed.options.get('before');
      if ((before !== undefined) === parsed.flags.has('last')) throw new Error('Choose --before <id> or --last.');
      await send({ type: 'move', id: positional(parsed, 0), beforeId: before ?? null }); return;
    }
    case 'title': { const parsed = argumentsFor(args, []); requireCount(parsed, 1); await send({ type: 'title', text: positional(parsed, 0) }); return; }
    case 'compile': {
      const parsed = argumentsFor(args, ['title']); requireCount(parsed, 1);
      const path = resolve(positional(parsed, 0));
      const lean = await readFile(path, 'utf8');
      if (!lean.trim()) throw new Error('Lean source file is empty.');
      const title = parsed.options.get('title') ?? basename(path, extname(path));
      const published = await send({ type: 'add', kind: 'theorem', title, lean }, true);
      const block = published.blocks.at(-1);
      if (block === undefined) throw new Error('Server did not retain the submitted block.');
      printProof(await request('/api/check', 'check'), { id: block.id, lean });
      return;
    }
    case 'doctor': {
      const parsed = argumentsFor(args, [], ['json']); requireCount(parsed, 0);
      const environment = environmentFrom(await request('/api/lean/environment'));
      if (parsed.flags.has('json')) console.log(JSON.stringify(environment, null, 2));
      else {
        console.log(`Lean environment: ${environment.status}\nToolchain: ${environment.toolchain}\nLean: ${environment.version ?? 'unavailable'}\nLake: ${environment.lake ?? 'unavailable'}\nProject: ${environment.projectRoot}`);
        for (const library of environment.libraries) console.log(`${library.name}: ${library.revision} · source ${library.source ? 'ready' : 'missing'} · compiled ${library.compiled ? 'ready' : 'missing'}`);
        for (const diagnostic of environment.diagnostics) console.log(diagnostic);
      }
      if (environment.status !== 'ready') process.exitCode = 1;
      return;
    }
    case 'lean': {
      const parsed = argumentsFor(args, ['out'], ['check']); requireCount(parsed, 0);
      if (parsed.flags.has('check')) printProof(await request('/api/check', 'check'));
      const source = await request('/api/lean'); const output = parsed.options.get('out');
      if (output !== undefined) { await writeFile(resolve(output), source, 'utf8'); console.log(`Saved ${resolve(output)}`); }
      else if (!parsed.flags.has('check')) process.stdout.write(source);
      return;
    }
    case 'reset': { const parsed = argumentsFor(args, []); requireCount(parsed, 0); await send({ type: 'reset' }); return; }
    default: throw new Error(`Unknown command: ${command}. Run lemma --help.`);
  }
}
main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : 'CLI failed.'); process.exitCode = 1; });
