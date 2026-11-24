import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseWorkspace, type Workspace } from './model.ts';
import { parseJupyterState } from './jupyter-protocol.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const launcher = join(root, 'bin', 'lemma.mjs');

interface Result { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }
interface Envelope { workspace: Workspace; proof: { status: string; revision: number }; leanSource: string; conversions: unknown[] }
interface Invocation { child: ChildProcess; result: Promise<Result>; stdout: () => string }

function invoke(args: string[], cwd: string, env: NodeJS.ProcessEnv, input?: string): Invocation {
  const child = spawn(process.execPath, [launcher, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const result = new Promise<Result>((resolve, reject) => {
    const deadline = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`CLI ${args[0]} timed out: ${stderr}`)); }, 10_000);
    child.once('error', error => { clearTimeout(deadline); reject(error); });
    child.once('close', (code, signal) => { clearTimeout(deadline); resolve({ code, signal, stdout, stderr }); });
  });
  child.stdin?.on('error', () => { /* Invalid arguments can close stdin before input is consumed. */ });
  child.stdin?.end(input);
  return { child, result, stdout: () => stdout };
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  child.kill('SIGTERM');
  const deadline = setTimeout(() => { child.kill('SIGKILL'); }, 2000);
  try { await closed; } finally { clearTimeout(deadline); }
}

async function until(condition: () => boolean | Promise<boolean>, message: () => string): Promise<void> {
  const deadline = performance.now() + 5000;
  while (!await condition()) {
    assert.ok(performance.now() < deadline, message());
    await delay(20);
  }
}

function envelope(raw: string): Envelope {
  const value: unknown = JSON.parse(raw);
  assert.ok(typeof value === 'object' && value !== null && 'workspace' in value && 'proof' in value && 'leanSource' in value && 'conversions' in value);
  const workspace = parseWorkspace(value.workspace);
  assert.ok(typeof value.proof === 'object' && value.proof !== null && 'status' in value.proof && typeof value.proof.status === 'string' && 'revision' in value.proof);
  assert.equal(value.proof.revision, workspace.revision);
  assert.equal(typeof value.leanSource, 'string');
  assert.ok(Array.isArray(value.conversions));
  return { workspace, proof: { status: value.proof.status, revision: workspace.revision }, leanSource: value.leanSource as string, conversions: value.conversions };
}

function jsonFailure(result: Result): Record<string, unknown> {
  assert.equal(result.stdout, '', 'JSON errors must not mix human output into stdout.');
  const error: unknown = JSON.parse(result.stderr);
  assert.ok(typeof error === 'object' && error !== null && !Array.isArray(error));
  assert.ok('error' in error && typeof error.error === 'string' && error.error.length > 0);
  assert.ok('code' in error && typeof error.code === 'string' && error.code.length > 0);
  return error as Record<string, unknown>;
}

async function fixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'lemma-agent-test-'));
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  const url = `http://127.0.0.1:${port}`;
  const data = join(directory, 'data');
  const env = { ...process.env, LEMMA_PORT: String(port), LEMMA_URL: url, LEMMA_DATA_DIR: data, LEMMA_LEAN: join(directory, 'no-lean-installed'), LEMMA_PYTHON: join(directory, 'no-python-installed') };
  const service = spawn(process.execPath, [launcher, 'serve'], { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  service.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  service.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const children = new Set<ChildProcess>();
  context.after(async () => { await Promise.all([...children].map(stop)); await stop(service); await rm(directory, { recursive: true, force: true }); });
  await until(async () => {
    assert.equal(service.exitCode, null, output);
    try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(250) })).ok; } catch { return false; }
  }, () => `Agent test service did not start: ${output}`);
  const start = (args: string[], input?: string): Invocation => {
    const invocation = invoke(args, directory, env, input);
    children.add(invocation.child);
    return invocation;
  };
  const cli = (args: string[], input?: string): Promise<Result> => start(args, input).result;
  const created = await cli(['project', 'create', 'Agent collaboration', '--json']);
  assert.equal(created.code, 0, created.stderr);
  const projectId = (JSON.parse(created.stdout) as { project: { id: string } }).project.id;
  const state = async (): Promise<Envelope> => {
    const result = await cli(['status', '--json']);
    assert.equal(result.code, 0, result.stderr);
    return envelope(result.stdout);
  };
  const human = async (action: unknown): Promise<void> => {
    const response = await fetch(`${url}/api/action`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Lemma-Project': projectId }, body: JSON.stringify(action), signal: AbortSignal.timeout(1000) });
    assert.equal(response.status, 200, await response.text());
  };
  return { directory, data: join(data, 'projects', projectId), url, projectId, cli, start, state, human, stopService: () => stop(service) };
}

test('external CLI agents read, edit safely, and recover from a human or competing agent edit', { timeout: 25_000 }, async context => {
  const { cli, state, human, projectId } = await fixture(context);
  const initial = await state();
  const added = await cli(['add', 'text', 'A shared question', '--content', 'Agent draft', '--if-revision', String(initial.workspace.revision), '--json']);
  assert.equal(added.code, 0, added.stderr);
  const created = envelope(added.stdout);
  const block = created.workspace.blocks[0];
  assert.ok(block);
  assert.equal(created.workspace.events.at(-1)?.actor, 'cli');
  const get = await cli(['get', block.id, '--json']);
  assert.equal(get.code, 0, get.stderr);
  const retrieved = JSON.parse(get.stdout) as { project: { id: string }; revision: number; block: unknown };
  assert.equal(retrieved.project.id, projectId);
  assert.equal(retrieved.revision, created.workspace.revision);
  assert.deepEqual(retrieved.block, block);
  const readable = await cli(['get', block.id]);
  assert.equal(readable.code, 0, readable.stderr);
  assert.match(readable.stdout, /Agent draft/);

  await human({ type: 'update', id: block.id, patch: { content: 'Human revision' } });
  const rejected = await cli(['set', block.id, '--content', 'Stale agent draft', '--if-revision', String(created.workspace.revision), '--json']);
  assert.equal(rejected.code, 2);
  const conflict = jsonFailure(rejected);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.code, 'revision_conflict');
  assert.equal(conflict.expectedRevision, created.workspace.revision);
  assert.equal(conflict.currentRevision, created.workspace.revision + 1);
  const fresh = await state();
  assert.equal(fresh.workspace.blocks[0]?.content, 'Human revision');
  assert.equal(fresh.workspace.events.length, created.workspace.events.length + 1);
  const repaired = await cli(['set', block.id, '--content', 'Human revision with agent follow-up', '--if-revision', String(fresh.workspace.revision), '--json']);
  assert.equal(repaired.code, 0, repaired.stderr);
  const repairedState = envelope(repaired.stdout);
  assert.equal(repairedState.workspace.blocks[0]?.content, 'Human revision with agent follow-up');

  const competitors = await Promise.all(['First writer', 'Second writer'].map(text => cli(['title', text, '--if-revision', String(repairedState.workspace.revision), '--json'])));
  assert.deepEqual(competitors.map(result => result.code).sort(), [0, 2]);
  const loser = competitors.find(result => result.code === 2);
  assert.ok(loser);
  assert.equal(jsonFailure(loser).status, 409);
  assert.equal((await state()).workspace.revision, repairedState.workspace.revision + 1);

  const missing = await cli(['get', 'absent', '--json']);
  assert.equal(missing.code, 1);
  jsonFailure(missing);
  const invalid = await cli(['set', block.id, '--content', 'Uncommitted', '--if-revision', '-1', '--json']);
  assert.equal(invalid.code, 1);
  jsonFailure(invalid);
  assert.equal((await state()).workspace.revision, repairedState.workspace.revision + 1);
});

test('CLI batches are atomic, preserve CLI provenance, and accept files or stdin', { timeout: 20_000 }, async context => {
  const { cli, state, directory, data } = await fixture(context);
  const before = await state();
  const persisted = await readFile(join(data, 'workspace.json'), 'utf8');
  const invalidBatch = [
    { type: 'title', text: 'Must roll back' },
    { type: 'add', kind: 'text', title: 'Must disappear' },
    { type: 'update', id: 'absent', patch: { content: 'Invalid last action' } },
  ];
  const failed = await cli(['batch', '-', '--if-revision', String(before.workspace.revision), '--json'], JSON.stringify(invalidBatch));
  assert.equal(failed.code, 1);
  jsonFailure(failed);
  assert.deepEqual((await state()).workspace, before.workspace);
  assert.equal(await readFile(join(data, 'workspace.json'), 'utf8'), persisted);

  for (const input of ['{invalid json', '[]', '{}', '[{"type":"reset","unknown":true}]']) {
    const malformed = await cli(['batch', '-', '--json'], input);
    assert.equal(malformed.code, 1);
    jsonFailure(malformed);
    assert.deepEqual((await state()).workspace, before.workspace);
  }
  const actions = [
    { type: 'title', text: 'Shared investigation' },
    { type: 'add', kind: 'definition', title: 'First' },
    { type: 'add', kind: 'theorem', title: 'Second', content: 'A claim' },
    { type: 'move', id: 'second', beforeId: 'first' },
  ];
  await writeFile(join(directory, 'changes.json'), JSON.stringify(actions));
  const applied = await cli(['batch', 'changes.json', '--if-revision', String(before.workspace.revision), '--json']);
  assert.equal(applied.code, 0, applied.stderr);
  const after = envelope(applied.stdout);
  assert.equal(after.workspace.revision, before.workspace.revision + actions.length);
  assert.equal(after.workspace.title, 'Shared investigation');
  assert.deepEqual(after.workspace.blocks.map(block => block.id), ['second', 'first']);
  assert.ok(after.workspace.events.slice(-actions.length).every(event => event.actor === 'cli'));

  const stdinBatch = await cli(['batch', '-', '--if-revision', String(after.workspace.revision), '--json'], JSON.stringify([{ type: 'update', id: 'second', patch: { content: 'Revised together' } }]));
  assert.equal(stdinBatch.code, 0, stdinBatch.stderr);
  assert.equal(envelope(stdinBatch.stdout).workspace.blocks[0]?.content, 'Revised together');
  const stale = await cli(['batch', 'changes.json', '--if-revision', String(before.workspace.revision), '--json']);
  assert.equal(stale.code, 2);
  assert.equal(jsonFailure(stale).status, 409);
});

test('stdin and JSON results cover publishing, reordering, removing, checking, and resetting', { timeout: 20_000 }, async context => {
  const { cli, state, directory } = await fixture(context);
  const content = 'Quantifiers: ∀ n ∈ ℕ\nLiteral shell characters: $() `echo` "quoted" --value\n';
  const added = await cli(['add', 'text', 'Piped note', '--content-file', '-', '--json'], content);
  assert.equal(added.code, 0, added.stderr);
  const first = envelope(added.stdout).workspace.blocks[0];
  assert.ok(first);
  assert.equal(first.content, content);
  const source = 'theorem incomplete : True := by\n  sorry\n';
  const set = await cli(['set', first.id, '--lean-file', '-', '--json'], source);
  assert.equal(set.code, 0, set.stderr);
  assert.equal(envelope(set.stdout).workspace.blocks[0]?.lean, source);

  const beforeInvalid = await state();
  const duplicateStdin = await cli(['add', 'theorem', '--content-file', '-', '--lean-file', '-', '--json'], source);
  assert.equal(duplicateStdin.code, 1);
  jsonFailure(duplicateStdin);
  const emptyCompile = await cli(['compile', '-', '--json'], ' \n');
  assert.equal(emptyCompile.code, 1);
  jsonFailure(emptyCompile);
  assert.deepEqual((await state()).workspace, beforeInvalid.workspace);

  const compiled = await cli(['compile', '-', '--json'], source);
  assert.equal(compiled.code, 1, 'Proof holes should leave published source visible while reporting failed verification.');
  assert.equal(compiled.stderr, '');
  const compilation = envelope(compiled.stdout);
  const formal = compilation.workspace.blocks.at(-1);
  assert.ok(formal);
  assert.equal(formal.title, 'Stdin');
  assert.equal(formal.lean, source);
  assert.equal(compilation.proof.status, 'failed');
  const staleCompile = await cli(['compile', '-', '--if-revision', '0', '--json'], source);
  assert.equal(staleCompile.code, 2);
  assert.equal(jsonFailure(staleCompile).status, 409);
  assert.equal((await state()).workspace.revision, compilation.workspace.revision);
  const moved = await cli(['move', formal.id, '--before', first.id, '--if-revision', String(compilation.workspace.revision), '--json']);
  assert.equal(moved.code, 0, moved.stderr);
  const movedState = envelope(moved.stdout);
  assert.equal(movedState.workspace.blocks[0]?.id, formal.id);
  const last = await cli(['move', formal.id, '--last', '--if-revision', String(movedState.workspace.revision), '--json']);
  assert.equal(last.code, 0, last.stderr);
  assert.equal(envelope(last.stdout).workspace.blocks.at(-1)?.id, formal.id);

  const checked = await cli(['lean', '--check', '--out', 'Checked.lean', '--json']);
  assert.equal(checked.code, 1);
  const proofState = envelope(checked.stdout);
  assert.equal(proofState.proof.status, 'failed');
  assert.equal(await readFile(join(directory, 'Checked.lean'), 'utf8'), proofState.leanSource);
  const staleCheck = await cli(['lean', '--check', '--if-revision', '0', '--json']);
  assert.equal(staleCheck.code, 2);
  assert.equal(jsonFailure(staleCheck).status, 409);

  const removed = await cli(['remove', formal.id, '--if-revision', String(proofState.workspace.revision), '--json']);
  assert.equal(removed.code, 0, removed.stderr);
  const removedState = envelope(removed.stdout);
  assert.ok(!removedState.workspace.blocks.some(block => block.id === formal.id));
  const reset = await cli(['reset', '--if-revision', String(removedState.workspace.revision), '--json']);
  assert.equal(reset.code, 0, reset.stderr);
  assert.deepEqual(envelope(reset.stdout).workspace.blocks, []);
});

test('batch reset clears retained execution results when a new block reuses the old id', { timeout: 15_000 }, async context => {
  const { cli, state, data } = await fixture(context);
  const added = await cli(['add', 'python', 'Shared cell', '--python', 'print("old execution")', '--json']);
  assert.equal(added.code, 0, added.stderr);
  const beforeRun = envelope(added.stdout);
  const block = beforeRun.workspace.blocks[0];
  assert.ok(block);
  // The nonexistent configured interpreter produces retained diagnostics without requiring Python.
  const ran = await cli(['python', block.id, '--json']);
  assert.equal(ran.code, 1);
  const prior = parseJupyterState(JSON.parse(ran.stdout).jupyter);
  assert.equal(prior.results.length, 1);
  assert.equal(prior.results[0]?.id, block.id);
  assert.equal(prior.results[0]?.status, 'unavailable');
  const replacement = { type: 'add', kind: 'python', title: block.title, python: 'print("new source")' };
  const invalid = await cli(['batch', '-', '--if-revision', String(beforeRun.workspace.revision), '--json'], JSON.stringify([{ type: 'reset' }, replacement, { type: 'remove', id: 'absent' }]));
  assert.equal(invalid.code, 1);
  jsonFailure(invalid);
  assert.deepEqual((await state()).workspace, beforeRun.workspace);
  const retained = await cli(['status', '--json']);
  assert.equal(retained.code, 0, retained.stderr);
  assert.deepEqual(parseJupyterState(JSON.parse(retained.stdout).jupyter), prior, 'A failed batch must preserve execution results.');

  const reset = await cli(['batch', '-', '--if-revision', String(beforeRun.workspace.revision), '--json'], JSON.stringify([{ type: 'reset' }, replacement]));
  assert.equal(reset.code, 0, reset.stderr);
  const replacementState = envelope(reset.stdout);
  assert.equal(replacementState.workspace.blocks[0]?.id, block.id);
  assert.equal(replacementState.workspace.blocks[0]?.python, replacement.python);
  assert.deepEqual(parseJupyterState(JSON.parse(reset.stdout).jupyter).results, [], 'Reusing an id must not attach the old execution to the replacement block.');
  assert.deepEqual(parseJupyterState(JSON.parse(await readFile(join(data, 'jupyter.json'), 'utf8'))).results, []);
});

test('CLI watch streams revisions and proof updates with bounded waits and clean cancellation', { timeout: 20_000 }, async context => {
  const { cli, state, start, url, projectId, stopService } = await fixture(context);
  const initial = await state();
  const once = await cli(['watch', '--json', '--once', '--timeout', '2']);
  assert.equal(once.code, 0, once.stderr);
  assert.equal(envelope(once.stdout).workspace.revision, initial.workspace.revision);

  const changes = start(['watch', '--json', '--after', String(initial.workspace.revision), '--once', '--timeout', '3']);
  // --after must work whether publication precedes or follows stream establishment.
  const added = await cli(['add', 'theorem', 'Watch claim', '--lean', 'theorem watched : True := by sorry', '--json']);
  assert.equal(added.code, 0, added.stderr);
  const addition = envelope(added.stdout);
  const observed = await changes.result;
  assert.equal(observed.code, 0, observed.stderr);
  assert.equal(envelope(observed.stdout).workspace.revision, addition.workspace.revision);

  const watching = start(['watch', '--json']);
  await until(() => watching.stdout().trim().length > 0, () => 'watch did not emit its initial state');
  const response = await fetch(`${url}/api/check`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Lemma-Project': projectId }, body: '{}', signal: AbortSignal.timeout(1000) });
  assert.equal(response.status, 200);
  await until(() => watching.stdout().split('\n').slice(0, -1).some(line => envelope(line).proof.status === 'failed'), () => `watch did not emit the proof result: ${watching.stdout()}`);
  const lines = watching.stdout().trim().split('\n').map(envelope);
  assert.ok(lines.length >= 2);
  assert.ok(lines.every(value => value.workspace.revision === addition.workspace.revision));
  await stop(watching.child);
  const cancelled = await watching.result;
  assert.ok(cancelled.signal === 'SIGTERM' || cancelled.code === 0, `watch did not terminate cleanly: ${cancelled.stderr}`);

  const timeout = await cli(['watch', '--json', '--after', String(addition.workspace.revision), '--once', '--timeout', '0.1']);
  assert.equal(timeout.code, 1);
  assert.equal(jsonFailure(timeout).code, 'timeout');
  const followup = await cli(['title', 'Still responsive', '--json']);
  assert.equal(followup.code, 0, followup.stderr);
  assert.equal(envelope(followup.stdout).workspace.title, 'Still responsive');

  for (const args of [['--after', '-1'], ['--after', '1.5'], ['--timeout', '0'], ['--timeout', 'Infinity']]) {
    const invalid = await cli(['watch', '--json', ...args]);
    assert.equal(invalid.code, 1);
    jsonFailure(invalid);
  }
  const disconnected = start(['watch', '--json']);
  await until(() => disconnected.stdout().includes('\n'), () => 'Second watch did not establish a stream');
  await stopService();
  const disconnectedResult = await disconnected.result;
  assert.equal(disconnectedResult.code, 1, disconnectedResult.stderr);
  const disconnectError: unknown = JSON.parse(disconnectedResult.stderr);
  assert.ok(typeof disconnectError === 'object' && disconnectError !== null && 'code' in disconnectError && ['stream_closed', 'connection_failed'].includes(String(disconnectError.code)));
});
