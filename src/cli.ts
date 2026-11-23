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
  get <id> [--json]                    Read one block with its revision
  watch [options]                     Follow workspace and proof updates
  add <kind> [title] [options]         Add a mathematical block
  set <id> [options]                   Edit a block
  remove <id>                         Remove a block
  move <id> --before <id> | --last     Reorder blocks and Lean declarations
  title <text>                        Rename the workspace
  batch <file|-> [options]             Apply a JSON array of actions atomically
  compile <file> [--title <text>]      Add Lean source and check the workspace
  doctor [--json]                     Inspect Lean and library readiness
  setup-lean                          Prepare the pinned Lean libraries
  lean [--check] [--out <path>]        Export Lean; optionally check it
  reset                               Clear the workspace

Kinds: text, definition, theorem, example
Options: --content <text> | --content-file <path>
         --lean <source> | --lean-file <path>
Set also accepts --title <text> and --kind <kind>.
Use - as a file path to read stdin (one source per command).
Mutations accept --json and --if-revision <number>.
lean accepts --json; lean --check also accepts --if-revision <number>.
watch accepts --json (NDJSON), --after <revision>, --once,
and --timeout <seconds>. Without --after it emits the current state first.
JSON errors go to stderr. Exit codes: 0 success, 1 failure, 2 conflict.

The CLI and app share http://127.0.0.1:4317; override with LEMMA_URL.
`;

interface Arguments { positionals: string[]; options: Map<string, string>; flags: Set<string> }
function argumentsFor(args: string[], permitted: readonly string[], flags: readonly string[] = []): Arguments {
  const result: Arguments = { positionals: [], options: new Map(), flags: new Set() };
  let positionalsOnly = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === '--' && !positionalsOnly) { positionalsOnly = true; continue; }
    if (positionalsOnly) { result.positionals.push(arg); continue; }
    if (!arg.startsWith('--')) { result.positionals.push(arg); continue; }
    const key = arg.slice(2);
    if (result.flags.has(key) || result.options.has(key)) throw new Error(`Duplicate option: ${arg}.`);
    if (flags.includes(key)) { result.flags.add(key); continue; }
    if (!permitted.includes(key)) throw new Error(`Unknown option: ${arg}.`);
    const value = args[++index];
    if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value.`);
    result.options.set(key, value);
  }
  if (['content-file', 'lean-file'].filter((key) => result.options.get(key) === '-').length > 1) throw new Error('Stdin can supply only one source per command.');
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
class CliError extends Error {
  code: string;
  details: Record<string, unknown>;
  constructor(message: string, code: string, details: Record<string, unknown> = {}) {
    super(message); this.code = code; this.details = details;
  }
}
async function responseError(response: Response): Promise<CliError> {
  const body = await response.text();
  let message = body;
  let code = response.status === 409 ? 'conflict' : 'request_failed';
  const details: Record<string, unknown> = { status: response.status };
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === 'object' && parsed !== null) {
      const detailsFromServer = parsed as Record<string, unknown>;
      if ('error' in parsed && typeof parsed.error === 'string') message = parsed.error;
      if ('code' in parsed && typeof parsed.code === 'string') code = parsed.code;
      for (const key of ['expectedRevision', 'currentRevision'] as const) {
        if (typeof detailsFromServer[key] === 'number') details[key] = detailsFromServer[key];
      }
    }
  } catch { /* Preserve non-JSON diagnostics. */ }
  return new CliError(`${response.status}: ${message}`, code, details);
}
async function request(path: string, payload?: unknown): Promise<string> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl()}${path}`, {
      method: payload === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', 'X-Lemma-Actor': 'cli' },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: AbortSignal.timeout(path === '/api/check' ? 330_000 : path === '/api/lean/environment' ? 15_000 : 5_000),
    });
  } catch (error) { throw new CliError(`Cannot reach Lemma at ${baseUrl()}. Start it with lemma desktop or lemma serve. ${error instanceof Error ? error.message : ''}`, 'connection_failed'); }
  if (!response.ok) throw await responseError(response);
  return response.text();
}
function stateFrom(body: string): { workspace: Workspace; envelope: Record<string, unknown> } {
  const parsed: unknown = JSON.parse(body);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Server returned an invalid state.');
  const envelope = parsed as Record<string, unknown>;
  return { workspace: parseWorkspace(envelope.workspace), envelope };
}
function revision(value: string, label: string): number {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`${label} must be a nonnegative safe integer.`);
  return Number(value);
}
function revisionOption(args: Arguments): { ifRevision?: number } {
  const value = args.options.get('if-revision');
  return value === undefined ? {} : { ifRevision: revision(value, '--if-revision') };
}
async function send(action: Action, args: Arguments, added = false, quiet = false): Promise<Workspace> {
  const { workspace, envelope } = stateFrom(await request('/api/action', parseAction({ ...action, ...revisionOption(args), actor: 'cli' })));
  if (!quiet) {
    if (args.flags.has('json')) console.log(JSON.stringify(envelope, null, 2));
    else {
      console.log(`r${workspace.revision} ${workspace.events.at(-1)?.message ?? 'Workspace updated.'}`);
      if (added) console.log(`id: ${workspace.blocks.at(-1)?.id ?? ''}`);
    }
  }
  return workspace;
}
function proofFrom(body: string, expectedBlock?: { id: string; lean: string }) {
  const { workspace, envelope } = stateFrom(body);
  if (expectedBlock !== undefined && workspace.blocks.find((block) => block.id === expectedBlock.id)?.lean !== expectedBlock.lean) throw new Error('The submitted block changed before compilation finished. Check the current source again.');
  const proof = envelope.proof;
  if (typeof proof !== 'object' || proof === null || !('status' in proof) || typeof proof.status !== 'string' || !('revision' in proof) || proof.revision !== workspace.revision) throw new Error('Server returned a proof result for a different or invalid workspace revision.');
  return { workspace, envelope, proof };
}
function printProof(body: string, json: boolean, expectedBlock?: { id: string; lean: string }): void {
  const { workspace, envelope, proof } = proofFrom(body, expectedBlock);
  if (json) console.log(JSON.stringify(envelope, null, 2));
  else {
    console.log(`Lean: ${proof.status} · revision ${workspace.revision}`);
    if ('diagnostics' in proof && typeof proof.diagnostics === 'string' && proof.diagnostics.trim()) console.log(proof.diagnostics.trim());
  }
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
async function readSource(path: string): Promise<string> {
  if (path !== '-') return readFile(resolve(path), 'utf8');
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    length += buffer.length;
    if (length > 524_288) throw new Error('Stdin exceeds 512 KiB.');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}
async function sourceOption(args: Arguments, name: 'content' | 'lean'): Promise<string | undefined> {
  const inline = args.options.get(name);
  const file = args.options.get(`${name}-file`);
  if (inline !== undefined && file !== undefined) throw new Error(`Choose --${name} or --${name}-file.`);
  return file === undefined ? inline : await readSource(file);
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
async function watch(args: Arguments): Promise<void> {
  const afterValue = args.options.get('after');
  const after = afterValue === undefined ? undefined : revision(afterValue, '--after');
  const timeoutValue = args.options.get('timeout');
  const timeoutSeconds = timeoutValue === undefined ? undefined : Number(timeoutValue);
  if (timeoutSeconds !== undefined && (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds * 1000 > 2_147_483_647)) throw new Error('--timeout must be a positive number of seconds, at most 2147483.647.');
  const controller = new AbortController();
  let interrupted = false;
  let timedOut = false;
  let outputClosed = false;
  const interrupt = (): void => { interrupted = true; controller.abort(); };
  const outputError = (error: NodeJS.ErrnoException): void => {
    if (error.code === 'EPIPE') outputClosed = true;
    controller.abort(error);
  };
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  process.stdout.on('error', outputError);
  const timeout = timeoutSeconds === undefined ? undefined : setTimeout(() => { timedOut = true; controller.abort(); }, timeoutSeconds * 1000);
  const connectTimeout = setTimeout(() => controller.abort(new Error('Connection timed out.')), 5000);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await fetch(`${baseUrl()}/api/events`, { headers: { 'X-Lemma-Actor': 'cli' }, signal: controller.signal });
    clearTimeout(connectTimeout);
    if (!response.ok) throw await responseError(response);
    if (!response.headers.get('content-type')?.startsWith('text/event-stream') || !response.body) throw new CliError('Server did not return a live event stream.', 'invalid_response');
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let data: string[] = [];
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) throw new CliError('Lemma closed the live stream. Read status and reconnect to watch.', 'stream_closed');
      buffer += decoder.decode(chunk.value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        else if (line === '' && data.length) {
          const { workspace, envelope } = stateFrom(data.join('\n'));
          data = [];
          if (after !== undefined && workspace.revision <= after) continue;
          if (args.flags.has('json')) await outputLine(JSON.stringify(envelope));
          else await outputLine(`r${workspace.revision} ${workspace.title} · ${workspace.blocks.length} blocks · Lean: ${String((envelope.proof as { status?: unknown } | undefined)?.status ?? 'unknown')}`);
          if (args.flags.has('once')) return;
        }
      }
    }
  } catch (error) {
    if (interrupted || outputClosed) return;
    if (timedOut) throw new CliError('Timed out waiting for workspace changes.', 'timeout');
    if (error instanceof CliError) throw error;
    throw new CliError(`Cannot follow Lemma at ${baseUrl()}. ${error instanceof Error ? error.message : ''}`, 'connection_failed');
  } finally {
    clearTimeout(connectTimeout); if (timeout) clearTimeout(timeout);
    controller.abort();
    await reader?.cancel().catch(() => {});
    reader?.releaseLock();
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
    process.stdout.removeListener('error', outputError);
  }
}
async function outputLine(line: string): Promise<void> {
  await new Promise<void>((resolveOutput, reject) => { process.stdout.write(`${line}\n`, (error) => error ? reject(error) : resolveOutput()); });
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
    case 'get': {
      const parsed = argumentsFor(args, [], ['json']); requireCount(parsed, 1);
      const { workspace } = stateFrom(await request('/api/state'));
      const id = positional(parsed, 0);
      const block = workspace.blocks.find((block) => block.id === id);
      if (!block) throw new CliError(`Unknown block: ${id}.`, 'not_found', { status: 404 });
      if (parsed.flags.has('json')) console.log(JSON.stringify({ revision: workspace.revision, block }, null, 2));
      else {
        console.log(`${block.id} · ${block.kind} · revision ${workspace.revision}\n${block.title || 'Untitled'}`);
        if (block.content) console.log(`\n${block.content}`);
        if (block.lean) console.log(`\nLean:\n${block.lean}`);
      }
      return;
    }
    case 'watch': {
      const parsed = argumentsFor(args, ['after', 'timeout'], ['json', 'once']); requireCount(parsed, 0);
      await watch(parsed); return;
    }
    case 'add': {
      const parsed = argumentsFor(args, ['content', 'content-file', 'lean', 'lean-file', 'if-revision'], ['json']); requireCount(parsed, 1, 2);
      const action: Extract<Action, { type: 'add' }> = { type: 'add', kind: kind(positional(parsed, 0)) };
      if (parsed.positionals[1] !== undefined) action.title = parsed.positionals[1];
      const content = await sourceOption(parsed, 'content'); const lean = await sourceOption(parsed, 'lean');
      if (content !== undefined) action.content = content;
      if (lean !== undefined) action.lean = lean;
      await send(action, parsed, true); return;
    }
    case 'set': {
      const parsed = argumentsFor(args, ['title', 'kind', 'content', 'content-file', 'lean', 'lean-file', 'if-revision'], ['json']); requireCount(parsed, 1);
      await send({ type: 'update', id: positional(parsed, 0), patch: await blockFields(parsed) }, parsed); return;
    }
    case 'remove': { const parsed = argumentsFor(args, ['if-revision'], ['json']); requireCount(parsed, 1); await send({ type: 'remove', id: positional(parsed, 0) }, parsed); return; }
    case 'move': {
      const parsed = argumentsFor(args, ['before', 'if-revision'], ['last', 'json']); requireCount(parsed, 1);
      const before = parsed.options.get('before');
      if ((before !== undefined) === parsed.flags.has('last')) throw new Error('Choose --before <id> or --last.');
      await send({ type: 'move', id: positional(parsed, 0), beforeId: before ?? null }, parsed); return;
    }
    case 'title': { const parsed = argumentsFor(args, ['if-revision'], ['json']); requireCount(parsed, 1); await send({ type: 'title', text: positional(parsed, 0) }, parsed); return; }
    case 'batch': {
      const parsed = argumentsFor(args, ['if-revision'], ['json']); requireCount(parsed, 1);
      const actions: unknown = JSON.parse(await readSource(positional(parsed, 0)));
      const action = parseAction({ type: 'batch', actions, actor: 'cli' });
      await send(action, parsed); return;
    }
    case 'compile': {
      const parsed = argumentsFor(args, ['title', 'if-revision'], ['json']); requireCount(parsed, 1);
      const path = positional(parsed, 0);
      const lean = await readSource(path);
      if (!lean.trim()) throw new Error('Lean source file is empty.');
      const title = parsed.options.get('title') ?? (path === '-' ? 'Stdin' : basename(path, extname(path)));
      const published = await send({ type: 'add', kind: 'theorem', title, lean }, parsed, true, parsed.flags.has('json'));
      const block = published.blocks.at(-1);
      if (block === undefined) throw new Error('Server did not retain the submitted block.');
      try {
        printProof(await request('/api/check', { ifRevision: published.revision }), parsed.flags.has('json'), { id: block.id, lean });
      } catch (error) {
        if (error instanceof CliError) Object.assign(error.details, { retainedBlockId: block.id, publishedRevision: published.revision });
        throw error;
      }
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
      const parsed = argumentsFor(args, ['out', 'if-revision'], ['check', 'json']); requireCount(parsed, 0);
      if (parsed.options.has('if-revision') && !parsed.flags.has('check')) throw new Error('--if-revision requires --check.');
      const checked = parsed.flags.has('check');
      const json = parsed.flags.has('json');
      const output = parsed.options.get('out');
      const body = checked ? await request('/api/check', revisionOption(parsed)) : json ? await request('/api/state') : undefined;
      if (checked && body !== undefined) proofFrom(body);
      let source: string | undefined;
      if (body !== undefined && (output !== undefined || !checked)) {
        const { envelope } = stateFrom(body);
        if (typeof envelope.leanSource !== 'string') throw new CliError('Server returned no Lean source for this revision.', 'invalid_response');
        source = envelope.leanSource;
      }
      if (output !== undefined) {
        source ??= await request('/api/lean');
        await writeFile(resolve(output), source, 'utf8');
      }
      if (checked && body !== undefined) printProof(body, json);
      else if (json && body !== undefined) console.log(JSON.stringify(stateFrom(body).envelope, null, 2));
      else if (output === undefined) process.stdout.write(await request('/api/lean'));
      if (output !== undefined && !json) console.log(`Saved ${resolve(output)}`);
      return;
    }
    case 'reset': { const parsed = argumentsFor(args, ['if-revision'], ['json']); requireCount(parsed, 0); await send({ type: 'reset' }, parsed); return; }
    default: throw new Error(`Unknown command: ${command}. Run lemma --help.`);
  }
}
main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'CLI failed.';
  const code = error instanceof CliError ? error.code : 'invalid_input';
  if (process.argv.slice(2).includes('--json')) console.error(JSON.stringify({ error: message, code, ...(error instanceof CliError ? error.details : {}) }));
  else console.error(message);
  process.exitCode = code === 'revision_conflict' || (error instanceof CliError && error.details.status === 409) ? 2 : 1;
});
