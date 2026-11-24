import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { basename, extname, join, resolve } from 'node:path';
import { parseAction, parseWorkspace, type Action, type BlockKind, type BlockPatch, type Workspace } from './model.ts';
import type { LeanEnvironment } from './lean.ts';
import { parseJupyterState, parseJupyterEnvironment, type JupyterRun } from './jupyter-protocol.ts';
import { dataDirectory, packageRoot } from './runtime.ts';
import type { ProjectSummary } from './projects.ts';
import { PROTOCOL_VERSION } from './protocol.ts';

const { version } = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')) as { version: string };
const HELP = `Lemma ${version} — a shared mathematical workspace

Usage: lemma <command>

  --version, -v                       Print the installed version
  desktop                             Open the native Tauri app
  serve                               Run the local service independently
  project list [--json]               List saved projects
  project create <title> [--json]     Create a project and remember it
  project use <id|title> [--json]      Remember a project for later commands
  project current [--json]            Show the selected project
  status [--json]                     Read the live workspace
  get <id> [--json]                    Read one block with its revision
  watch [options]                     Follow workspace and proof updates
  add <kind> [title] [options]         Add a mathematical block
  set <id> [options]                   Edit a block
  propose <id> [options]              Suggest an edit for review in the app
  accept <proposal-id> [options]      Accept a suggestion on its original block
  reject <proposal-id>                Reject a suggestion
  remove <id>                         Remove a block
  move <id> --before <id> | --last     Reorder blocks and Lean declarations
  title <text>                        Rename the workspace
  batch <file|-> [options]             Apply a JSON array of actions atomically
  compile <file> [--title <text>]      Add Lean source and check the workspace
  run <file> [--title <text>] [--json] Add Python source and run it in Jupyter
  python [id] [--all] [--json]         Run a shared Python cell, or all in order
  python --interrupt | --restart      Control the shared Jupyter kernel
  doctor [--jupyter] [--json]          Inspect Lean or Jupyter readiness
  setup-lean                          Prepare the pinned Lean libraries
  setup-jupyter                       Prepare Python and Jupyter libraries
  lean [--check] [--out <path>]        Export Lean; optionally check it
  reset                               Clear the workspace

Kinds: text, definition, theorem, example, python
Options: --content <text> | --content-file <path>
         --lean <source> | --lean-file <path>
         --python <source> | --python-file <path>
Set and propose also accept --title <text> and --kind <kind>.
Propose requires --explanation <text>. Suggestions do not change the notebook
until accepted. Set --rebind-lean records a reviewed correspondence to its math.
Use - as a file path to read stdin (one source per command).
Mutations accept --json and --if-revision <number>.
lean accepts --json; lean --check also accepts --if-revision <number>.
watch accepts --json (NDJSON), --after <revision>, --once,
and --timeout <seconds>. Without --after it emits the current state first.
JSON errors go to stderr. Exit codes: 0 success, 1 failure, 2 conflict.

Select once with project create or project use. The CLI remembers its project
across directories and invocations, independently of the project open in the app.
Use --project <id> or LEMMA_PROJECT for a temporary override.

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
  if (['content-file', 'lean-file', 'python-file'].filter((key) => result.options.get(key) === '-').length > 1) throw new Error('Stdin can supply only one source per command.');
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
  if (value === 'text' || value === 'definition' || value === 'theorem' || value === 'example' || value === 'python') return value;
  throw new Error('Kind must be text, definition, theorem, example, or python.');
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
let projectOverride: string | undefined;
let projectSelection: Promise<string | undefined> | undefined;
let serviceHandshake: Promise<void> | undefined;
function requireProjectService(): Promise<void> {
  serviceHandshake ??= (async () => {
    let response: Response;
    try { response = await fetch(`${baseUrl()}/api/health`, { signal: AbortSignal.timeout(5000) }); }
    catch (error) { throw new CliError(`Cannot reach Lemma at ${baseUrl()}. Start it with lemma desktop or lemma serve. ${error instanceof Error ? error.message : ''}`, 'connection_failed'); }
    let health: unknown;
    try { health = await response.json(); } catch { /* Invalid health fails the compatibility check below. */ }
    if (!response.ok || typeof health !== 'object' || health === null || !('application' in health) || health.application !== 'lemma' || !('protocolVersion' in health) || health.protocolVersion !== PROTOCOL_VERSION) throw new CliError(`The service at ${baseUrl()} does not support Lemma's project protocol (${PROTOCOL_VERSION}). Quit and restart the old Lemma app or service with the updated version before using the CLI.`, 'incompatible_service');
  })();
  return serviceHandshake;
}
function projectId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(value)) throw new CliError('Project ID must contain lowercase letters, digits, or hyphens.', 'invalid_input');
  return value;
}
function selectionFile(): string {
  return join(dataDirectory, 'cli-projects', `${createHash('sha256').update(baseUrl()).digest('hex')}.json`);
}
async function selectedProject(required = true): Promise<string | undefined> {
  const override = projectOverride ?? process.env.LEMMA_PROJECT;
  if (override !== undefined) return projectId(override);
  projectSelection ??= (async () => {
    let input: unknown;
    try { input = JSON.parse(await readFile(selectionFile(), 'utf8')); }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw new CliError(`Could not read the saved CLI project. Select it again with lemma project use <id>. ${error instanceof Error ? error.message : ''}`, 'project_selection_invalid');
    }
    if (typeof input !== 'object' || input === null || !('origin' in input) || input.origin !== baseUrl() || !('projectId' in input)) throw new CliError('Invalid saved CLI project. Select it again with lemma project use <id>.', 'project_selection_invalid');
    return projectId(input.projectId);
  })();
  const selected = await projectSelection;
  if (!selected && required) throw new CliError('Choose a project first: lemma project create "My project" or lemma project use <id>. Run lemma project list to see saved projects.', 'project_required');
  return selected;
}
async function rememberProject(id: string): Promise<void> {
  const file = selectionFile();
  const temporary = `${file}.${randomUUID()}.tmp`;
  await mkdir(join(dataDirectory, 'cli-projects'), { recursive: true });
  try {
    await writeFile(temporary, JSON.stringify({ origin: baseUrl(), projectId: projectId(id) }) + '\n', { mode: 0o600 });
    await rename(temporary, file);
    projectSelection = Promise.resolve(id);
  } finally { await rm(temporary, { force: true }); }
}
function projectFrom(value: unknown): ProjectSummary {
  if (typeof value !== 'object' || value === null || !('id' in value) || !('title' in value) || typeof value.title !== 'string' || !value.title.trim() || value.title.length > 160 || !('createdAt' in value) || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt)) || !('updatedAt' in value) || typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt))) throw new CliError('Server returned an invalid project.', 'invalid_response');
  return { id: projectId(value.id), title: value.title, createdAt: value.createdAt, updatedAt: value.updatedAt };
}
async function projects(): Promise<ProjectSummary[]> {
  const result: unknown = JSON.parse(await request('/api/projects'));
  if (typeof result !== 'object' || result === null || !('projects' in result) || !Array.isArray(result.projects)) throw new CliError('Server returned an invalid project list.', 'invalid_response');
  return result.projects.map(projectFrom);
}
async function projectCommand(args: string[]): Promise<void> {
  const parsed = argumentsFor(args, [], ['json']); requireCount(parsed, 1, 2);
  const command = positional(parsed, 0), json = parsed.flags.has('json');
  if (command === 'list') {
    requireCount(parsed, 1);
    const saved = await projects(), selected = await selectedProject(false);
    if (json) console.log(JSON.stringify({ projects: saved, selectedProjectId: selected ?? null }, null, 2));
    else if (!saved.length) console.log('No saved projects. Create one with lemma project create "My project".');
    else for (const project of saved) console.log(`${project.id}${project.id === selected ? ' *' : ''}\t${project.title}`);
    return;
  }
  if (command === 'current') {
    requireCount(parsed, 1);
    const { envelope } = stateFrom(await request('/api/state'));
    const project = projectFrom(envelope.project);
    console.log(json ? JSON.stringify({ project }, null, 2) : `${project.title}\n${project.id}`); return;
  }
  if (command !== 'use' && command !== 'create') throw new CliError('Use lemma project list, create <title>, use <id|title>, or current.', 'invalid_input');
  requireCount(parsed, 2);
  let project: ProjectSummary;
  if (command === 'create') {
    const { envelope } = stateFrom(await request('/api/projects', { title: positional(parsed, 1) }));
    project = projectFrom(envelope.project);
  } else {
    const target = positional(parsed, 1), saved = await projects();
    const exact = saved.find(candidate => candidate.id === target);
    const matches = exact ? [exact] : saved.filter(candidate => candidate.title === target);
    if (!matches.length) throw new CliError(`Unknown project: ${target}. Run lemma project list.`, 'project_not_found');
    if (matches.length > 1) throw new CliError(`Several projects are named ${target}. Select one by ID from lemma project list.`, 'project_ambiguous');
    const match = matches[0]!;
    const { envelope } = stateFrom(await request('/api/state', undefined, match.id));
    project = projectFrom(envelope.project);
  }
  try { await rememberProject(project.id); }
  catch (error) { throw new CliError(`Project ${project.id} is saved, but its CLI selection could not be remembered. Run lemma project use ${project.id}. ${error instanceof Error ? error.message : ''}`, 'project_selection_failed', { projectId: project.id }); }
  console.log(json ? JSON.stringify({ project }, null, 2) : `Selected ${project.title}\n${project.id}\nFuture commands use this project.`);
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
async function request(path: string, payload?: unknown, explicitProject?: string): Promise<string> {
  const scoped = path !== '/api/projects' && !path.endsWith('/environment');
  const project = scoped ? explicitProject ?? await selectedProject() : undefined;
  await requireProjectService();
  let response: Response;
  try {
    response = await fetch(`${baseUrl()}${path}`, {
      method: payload === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', 'X-Lemma-Actor': 'cli', ...(project ? { 'X-Lemma-Project': project } : {}) },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: AbortSignal.timeout(path === '/api/check' || path === '/api/jupyter/run' ? 330_000 : path.endsWith('/environment') || path === '/api/jupyter/restart' ? 30_000 : 5_000),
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
function assertSnapshotRevision(args: Arguments, workspace: Workspace): void {
  const expected = revisionOption(args).ifRevision;
  if (expected !== undefined && expected !== workspace.revision) throw new CliError(`Workspace revision changed: expected ${expected}, current ${workspace.revision}. Read the current workspace before editing again.`, 'revision_conflict', { status: 409, expectedRevision: expected, currentRevision: workspace.revision });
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
function printPython(body: string, json: boolean, expected?: { revision: number; blocks: { id: string; source: string }[] }): void {
  const { workspace, envelope } = stateFrom(body);
  const jupyter = parseJupyterState(envelope.jupyter);
  let results: JupyterRun[] = [];
  let incomplete = false;
  if (expected) {
    const matches = (candidate: JupyterRun, block: { id: string; source: string }): boolean => candidate.id === block.id && candidate.revision === expected.revision && candidate.source === block.source;
    const session = jupyter.session ?? expected.blocks.map(block => jupyter.results.find(candidate => matches(candidate, block))?.session).find(value => value !== undefined);
    for (const block of expected.blocks) {
      const result = jupyter.results.find(candidate => matches(candidate, block) && candidate.session === session);
      if (!result || result.status === 'running') {
        incomplete = true;
        break;
      }
      results.push(result);
      if (result.status !== 'ok') break;
    }
    if (workspace.revision !== expected.revision || expected.blocks.some(block => workspace.blocks.find(candidate => candidate.id === block.id)?.python !== block.source)) throw new Error('The workspace changed during Python execution. Read the current source and run it again.');
    if (results.some(result => result.status !== 'ok')) process.exitCode = 1;
  }
  const requireComplete = (): void => {
    if (incomplete) throw new CliError('Python execution stopped before all requested results were available. Read the shared results and run the remaining cells again.', 'execution_incomplete', { completedIds: results.map(result => result.id), requestedIds: expected?.blocks.map(block => block.id) ?? [] });
  };
  if (json) { console.log(JSON.stringify(envelope, null, 2)); requireComplete(); return; }
  if (!expected) { console.log(`Jupyter: ${jupyter.status}`); if (jupyter.diagnostics) console.log(jupyter.diagnostics); return; }
  for (const result of results) {
    console.log(`Python: ${result.status} · ${result.id} · execution ${result.executionCount ?? '—'} · revision ${result.revision}`);
    for (const output of result.outputs) {
      if (output.output_type === 'stream') process.stdout.write(output.text);
      else if (output.output_type === 'error') console.log(output.traceback.length ? output.traceback.join('\n') : `${output.ename}: ${output.evalue}`);
      else if (output.data['text/plain']) console.log(output.data['text/plain']);
      else console.log(`[${Object.keys(output.data).join(', ')} output — visible in the app or --json]`);
    }
    if (result.diagnostics.trim()) console.log(result.diagnostics.trim());
  }
  requireComplete();
}
async function runPython(workspace: Workspace, id: string | undefined, json: boolean): Promise<void> {
  const targets = id === undefined ? workspace.blocks.filter(block => block.python?.trim()) : workspace.blocks.filter(block => block.id === id);
  if (!targets.length) throw new Error(id === undefined ? 'The workspace has no Python source to run.' : `Unknown block: ${id}.`);
  if (targets.some(block => !block.python?.trim())) throw new Error('The selected block has no Python source. Use lemma set <id> --python-file <path>.');
  const blocks = targets.map(block => ({ id: block.id, source: block.python ?? '' }));
  printPython(await request('/api/jupyter/run', { ...(id === undefined ? {} : { id }), revision: workspace.revision }), json, { revision: workspace.revision, blocks });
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
async function sourceOption(args: Arguments, name: 'content' | 'lean' | 'python'): Promise<string | undefined> {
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
  const python = await sourceOption(args, 'python');
  if (content !== undefined) patch.content = content;
  if (lean !== undefined) patch.lean = lean;
  if (python !== undefined) patch.python = python;
  return patch;
}
async function watch(args: Arguments): Promise<void> {
  const project = await selectedProject();
  await requireProjectService();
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
    const response = await fetch(`${baseUrl()}/api/events`, { headers: { 'X-Lemma-Actor': 'cli', 'X-Lemma-Project': project! }, signal: controller.signal });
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
  const input = process.argv.slice(2), remaining: string[] = [];
  let positionalsOnly = false;
  for (let index = 0; index < input.length; index += 1) {
    const value = input[index]!;
    if (value === '--') positionalsOnly = true;
    if (!positionalsOnly && value === '--project') {
      if (projectOverride !== undefined) throw new Error('Duplicate option: --project.');
      const id = input[++index];
      if (id === undefined || id.startsWith('--')) throw new Error('--project needs a project ID.');
      projectOverride = projectId(id);
    } else remaining.push(value);
  }
  const [command, ...args] = remaining;
  if (command === undefined || ['--help', '-h', 'help'].includes(command)) { console.log(HELP); return; }
  switch (command) {
    case 'project': case 'projects': await projectCommand(args.length ? args : ['list']); return;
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
        for (const block of workspace.blocks) console.log(`${block.id.padEnd(24)} ${block.kind} · ${block.title || 'Untitled'}${block.lean.trim() ? ' · Lean source' : ''}${block.python?.trim() ? ' · Python source' : ''}`);
        for (const proposal of workspace.proposals ?? []) console.log(`${proposal.id.padEnd(24)} ${proposal.status} · ${proposal.blockId} · ${proposal.explanation}`);
      }
      return;
    }
    case 'get': {
      const parsed = argumentsFor(args, [], ['json']); requireCount(parsed, 1);
      const { workspace, envelope } = stateFrom(await request('/api/state'));
      const id = positional(parsed, 0);
      const block = workspace.blocks.find((block) => block.id === id);
      if (!block) throw new CliError(`Unknown block: ${id}.`, 'not_found', { status: 404 });
      if (parsed.flags.has('json')) console.log(JSON.stringify({ project: envelope.project, revision: workspace.revision, block }, null, 2));
      else {
        console.log(`${block.id} · ${block.kind} · revision ${workspace.revision}\n${block.title || 'Untitled'}`);
        if (block.content) console.log(`\n${block.content}`);
        if (block.lean) console.log(`\nLean:\n${block.lean}`);
        if (block.python) console.log(`\nPython:\n${block.python}`);
      }
      return;
    }
    case 'watch': {
      const parsed = argumentsFor(args, ['after', 'timeout'], ['json', 'once']); requireCount(parsed, 0);
      await watch(parsed); return;
    }
    case 'add': {
      const parsed = argumentsFor(args, ['content', 'content-file', 'lean', 'lean-file', 'python', 'python-file', 'if-revision'], ['json']); requireCount(parsed, 1, 2);
      const action: Extract<Action, { type: 'add' }> = { type: 'add', kind: kind(positional(parsed, 0)) };
      if (parsed.positionals[1] !== undefined) action.title = parsed.positionals[1];
      const content = await sourceOption(parsed, 'content'); const lean = await sourceOption(parsed, 'lean');
      const python = await sourceOption(parsed, 'python');
      if (content !== undefined) action.content = content;
      if (lean !== undefined) action.lean = lean;
      if (python !== undefined) action.python = python;
      await send(action, parsed, true); return;
    }
    case 'set': {
      const parsed = argumentsFor(args, ['title', 'kind', 'content', 'content-file', 'lean', 'lean-file', 'python', 'python-file', 'if-revision'], ['json', 'rebind-lean']); requireCount(parsed, 1);
      const patch = await blockFields(parsed);
      const { workspace } = stateFrom(await request('/api/state'));
      assertSnapshotRevision(parsed, workspace);
      const id = positional(parsed, 0), block = workspace.blocks.find(candidate => candidate.id === id);
      if (!block) throw new CliError(`Unknown block: ${id}.`, 'not_found', { status: 404 });
      if (parsed.flags.has('rebind-lean')) {
        if (!block.lean.trim() && !patch.lean?.trim()) throw new Error('Attach Lean source before recording its correspondence.');
        patch.lean ??= block.lean;
      }
      const expected: BlockPatch = {};
      for (const field of ['kind', 'title', 'content', 'lean', 'python'] as const) if (field in patch) Object.assign(expected, { [field]: block[field] ?? '' });
      // Attaching Lean records its intended context, so guard that whole snapshot.
      await send({ type: 'update', id, patch, ...(Object.keys(expected).length ? { expected } : {}), ...('lean' in patch ? { ifRevision: workspace.revision } : {}) }, parsed); return;
    }
    case 'propose': {
      const parsed = argumentsFor(args, ['title', 'kind', 'content', 'content-file', 'lean', 'lean-file', 'python', 'python-file', 'if-revision', 'explanation'], ['json']); requireCount(parsed, 1);
      const explanation = parsed.options.get('explanation');
      if (!explanation?.trim()) throw new Error('Propose requires --explanation <text> so the reviewer can assess the change.');
      const patch = await blockFields(parsed);
      const { workspace } = stateFrom(await request('/api/state'));
      assertSnapshotRevision(parsed, workspace);
      const id = positional(parsed, 0), base = workspace.blocks.find(block => block.id === id);
      if (!base) throw new CliError(`Unknown block: ${id}.`, 'not_found', { status: 404 });
      await send({ type: 'propose', id, base, patch, explanation, ifRevision: workspace.revision }, parsed); return;
    }
    case 'accept': {
      const parsed = argumentsFor(args, ['title', 'kind', 'content', 'content-file', 'lean', 'lean-file', 'python', 'python-file', 'if-revision'], ['json']); requireCount(parsed, 1);
      const patch = await blockFields(parsed);
      await send({ type: 'accept', id: positional(parsed, 0), ...(Object.keys(patch).length ? { patch } : {}) }, parsed); return;
    }
    case 'reject': {
      const parsed = argumentsFor(args, ['if-revision'], ['json']); requireCount(parsed, 1);
      await send({ type: 'reject', id: positional(parsed, 0) }, parsed); return;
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
    case 'run': {
      const parsed = argumentsFor(args, ['title', 'if-revision'], ['json']); requireCount(parsed, 1);
      const path = positional(parsed, 0);
      const python = await readSource(path);
      if (!python.trim()) throw new Error('Python source file is empty.');
      const workspace = await send({ type: 'add', kind: 'python', title: parsed.options.get('title') ?? (path === '-' ? 'Stdin' : basename(path, extname(path))), python }, parsed, true, parsed.flags.has('json'));
      const block = workspace.blocks.at(-1);
      if (!block) throw new Error('Server did not retain the submitted Python block.');
      try {
        await runPython(workspace, block.id, parsed.flags.has('json'));
      } catch (error) {
        if (error instanceof CliError) Object.assign(error.details, { retainedBlockId: block.id, publishedRevision: workspace.revision });
        throw error;
      }
      return;
    }
    case 'python': case 'jupyter': case 'jupy': {
      const parsed = argumentsFor(args, [], ['all', 'interrupt', 'restart', 'json']); requireCount(parsed, 0, 1);
      const controls = ['interrupt', 'restart'].filter(flag => parsed.flags.has(flag));
      if (controls.length > 1 || (controls.length && (parsed.positionals.length || parsed.flags.has('all'))) || (parsed.positionals.length && parsed.flags.has('all'))) throw new Error('Choose a cell id, --all, --interrupt, or --restart.');
      if (controls[0]) printPython(await request(`/api/jupyter/${controls[0]}`, {}), parsed.flags.has('json'));
      else await runPython(stateFrom(await request('/api/state')).workspace, parsed.positionals[0], parsed.flags.has('json'));
      return;
    }
    case 'doctor': {
      const parsed = argumentsFor(args, [], ['json', 'jupyter']); requireCount(parsed, 0);
      if (parsed.flags.has('jupyter')) {
        const environment = parseJupyterEnvironment(JSON.parse(await request('/api/jupyter/environment')));
        if (parsed.flags.has('json')) console.log(JSON.stringify(environment, null, 2));
        else {
          console.log(`Jupyter environment: ${environment.status}\nPython: ${environment.python}\nVersion: ${environment.version ?? 'unavailable'}`);
          for (const diagnostic of environment.diagnostics) console.log(diagnostic);
        }
        if (environment.status !== 'ready') process.exitCode = 1;
        return;
      }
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
