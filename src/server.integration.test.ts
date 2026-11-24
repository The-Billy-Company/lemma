import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { access, chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseWorkspace } from './model.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

async function unusedPort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

function exited(child: ChildProcess): Promise<number | null> {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const done = exited(child);
  child.kill('SIGTERM');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => { timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 3000); });
  await Promise.race([done, deadline]);
  if (timer) clearTimeout(timer);
  await done;
}

function envelope(value: unknown): { workspace: ReturnType<typeof parseWorkspace>; proof: { status: string; revision: number } } {
  assert.ok(typeof value === 'object' && value !== null && 'workspace' in value && 'proof' in value);
  const proof = value.proof;
  assert.ok(typeof proof === 'object' && proof !== null && 'status' in proof && typeof proof.status === 'string' && 'revision' in proof && typeof proof.revision === 'number');
  return { workspace: parseWorkspace(value.workspace), proof: { status: proof.status, revision: proof.revision } };
}

test('server isolates persistence, coalesces checks, and never publishes stale proof state', { timeout: 25_000 }, async (context) => {
  const lean = process.env.LEMMA_LEAN ?? join(homedir(), '.local/share/mise/installs/github-leanprover-lean4/4.36.0/bin/lean');
  try { await access(lean); } catch { context.skip('An existing Lean executable is required for this integration test.'); return; }
  const directory = await mkdtemp(join(tmpdir(), 'lemma-server-test-'));
  const data = join(directory, 'data');
  const checks = join(directory, 'checks.txt');
  const wrapper = join(directory, 'count-lean.mjs');
  await writeFile(wrapper, `#!/usr/bin/env node\nimport { appendFileSync } from 'node:fs';\nimport { spawnSync } from 'node:child_process';\nconst args = process.argv.slice(2);\nif (!args.includes('--short-version')) appendFileSync(${JSON.stringify(checks)}, 'check\\n');\nconst result = spawnSync(${JSON.stringify(lean)}, args, { stdio: 'inherit' });\nprocess.exit(result.status ?? 1);\n`);
  await chmod(wrapper, 0o755);
  const port = await unusedPort();
  const url = `http://127.0.0.1:${port}`;
  const environment = { ...process.env, LEMMA_PORT: String(port), LEMMA_DATA_DIR: data, LEMMA_LEAN: wrapper };
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.ts'], { cwd: root, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  context.after(async () => { await stop(child); await rm(directory, { recursive: true, force: true }); });
  const until = performance.now() + 5000;
  while (true) {
    try { if ((await fetch(`${url}/api/health`)).ok) break; } catch { /* Wait for this test's listener. */ }
    assert.ok(performance.now() < until, `Server did not start: ${output}`);
    await delay(20);
  }
  const created = await fetch(`${url}/api/projects`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Server test' }) });
  assert.equal(created.status, 200);
  const projectId = (await created.json() as { project: { id: string } }).project.id;
  const projectData = join(data, 'projects', projectId);
  const headers = { 'Content-Type': 'application/json', 'X-Lemma-Project': projectId };
  const post = (path: string, value: unknown): Promise<Response> => fetch(`${url}${path}`, { method: 'POST', headers, body: JSON.stringify(value), signal: AbortSignal.timeout(15_000) });
  assert.deepEqual(await (await fetch(`${url}/api/health`)).json(), { application: 'lemma', protocolVersion: 2, workspaceRoot: root, dataDirectory: data, pid: child.pid });
  const runtimeModule = await fetch(`${url}/src/model.ts`);
  assert.equal(runtimeModule.status, 200);
  assert.match(runtimeModule.headers.get('content-type') ?? '', /javascript/);
  assert.doesNotMatch(await runtimeModule.text(), /export interface Workspace/);

  const added = await post('/api/action', { type: 'add', kind: 'theorem', title: 'Identity', lean: 'theorem identity (n : Nat) : n = n := rfl' });
  assert.equal(added.status, 200);

  const checked = await Promise.all([post('/api/check', {}), post('/api/check', {})]);
  for (const response of checked) {
    assert.equal(response.status, 200);
    const state = envelope(await response.json());
    assert.equal(state.proof.status, 'verified');
    assert.equal(state.proof.revision, state.workspace.revision);
  }
  assert.equal((await readFile(checks, 'utf8')).trim().split('\n').length, 1, 'Concurrent checks must share one Lean execution.');

  const persisted = await readFile(join(projectData, 'workspace.json'), 'utf8');
  await rename(join(projectData, 'Workspace.lean'), join(projectData, 'Workspace.lean.saved'));
  await mkdir(join(projectData, 'Workspace.lean'));
  const failed = await post('/api/action', { type: 'title', text: 'This transaction must fail.' });
  assert.equal(failed.status, 400);
  assert.equal(await readFile(join(projectData, 'workspace.json'), 'utf8'), persisted, 'A failed derived export cannot commit the authoritative JSON.');
  assert.equal(envelope(await (await fetch(`${url}/api/state`, { headers })).json()).workspace.revision, 1);
  await rm(join(projectData, 'Workspace.lean'), { recursive: true });
  await rename(join(projectData, 'Workspace.lean.saved'), join(projectData, 'Workspace.lean'));

  const mutation = post('/api/action', { type: 'update', id: 'identity', patch: { lean: 'theorem impossible : False := by decide' } });
  const reads = Array.from({ length: 12 }, async () => envelope(await (await fetch(`${url}/api/state`, { headers })).json()));
  const changed = envelope(await (await mutation).json());
  for (const state of [...await Promise.all(reads), changed]) assert.equal(state.proof.revision, state.workspace.revision, 'Every visible proof belongs to the visible model revision.');
  assert.equal(changed.workspace.revision, 2);
  assert.equal(changed.proof.status, 'idle');

  const before = await stat(join(projectData, 'workspace.json'));
  await delay(25);
  const duplicate = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.ts'], { cwd: root, env: environment, stdio: 'ignore' });
  context.after(() => stop(duplicate));
  assert.equal(await exited(duplicate), 1);
  assert.equal((await stat(join(projectData, 'workspace.json'))).mtimeMs, before.mtimeMs, 'A failed second listener must not rewrite workspace files.');

  const rejected = await post('/api/check', {});
  assert.equal(rejected.status, 200);
  assert.equal(envelope(await rejected.json()).proof.status, 'failed', 'Lean must reject the false theorem.');
});

test('desktop service closes its listener and running checker when its owner pipe ends', { timeout: 10_000 }, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'lemma-desktop-test-'));
  const data = join(directory, 'data');
  const project = join(directory, 'lean-project');
  const checkerPidFile = join(directory, 'checker.pid');
  const checker = join(directory, 'pending-checker.mjs');
  const lake = join(directory, 'lake.mjs');
  // This test exercises process ownership, not library verification. Keep its
  // hanging checker and environment resolution isolated from the real Lake project.
  await mkdir(project);
  await writeFile(join(project, 'lean-toolchain'), 'leanprover/lean4:v4.36.0\n');
  await writeFile(join(project, 'lake-manifest.json'), JSON.stringify({ packages: [{ name: 'mathlib', rev: 'a'.repeat(40) }, { name: 'cslib', rev: 'b'.repeat(40) }] }));
  for (const [name, module] of [['mathlib', 'Mathlib'], ['cslib', 'Cslib']] as const) {
    const library = join(project, '.lake', 'packages', name);
    await mkdir(join(library, '.lake', 'build', 'lib', 'lean'), { recursive: true });
    await writeFile(join(library, `${module}.lean`), '-- Lifecycle-only fixture.\n');
    await writeFile(join(library, '.lake', 'build', 'lib', 'lean', `${module}.olean`), 'lifecycle fixture');
  }
  await writeFile(lake, `#!/usr/bin/env node\nif (process.argv.slice(2).join(' ') !== 'env') process.exit(1);\nconsole.log(${JSON.stringify(`LEAN_PATH=${project}\nLEAN_SYSROOT=${project}`)});\n`);
  await chmod(lake, 0o755);
  await writeFile(checker, `#!/usr/bin/env node\nimport { writeFileSync } from 'node:fs';\nif (process.argv.includes('--short-version')) { console.log('4.36.0'); } else { writeFileSync(${JSON.stringify(checkerPidFile)}, String(process.pid)); setInterval(() => {}, 1000); }\n`);
  await chmod(checker, 0o755);
  const port = await unusedPort();
  const url = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.ts'], { cwd: root, env: { ...process.env, LEMMA_PORT: String(port), LEMMA_DATA_DIR: data, LEMMA_DESKTOP: '1', LEMMA_LEAN: checker, LEMMA_LAKE: lake, LEMMA_LEAN_PROJECT: project }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  context.after(async () => { await stop(child); await rm(directory, { recursive: true, force: true }); });
  const until = performance.now() + 5000;
  while (true) {
    try { if ((await fetch(`${url}/api/health`)).ok) break; } catch { /* Wait for this desktop service. */ }
    assert.ok(performance.now() < until, `Desktop service did not start: ${output}`);
    await delay(20);
  }
  const created = await fetch(`${url}/api/projects`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Lifecycle test' }) });
  assert.equal(created.status, 200);
  const projectId = (await created.json() as { project: { id: string } }).project.id;
  const headers = { 'Content-Type': 'application/json', 'X-Lemma-Project': projectId };
  const added = await fetch(`${url}/api/action`, { method: 'POST', headers, body: JSON.stringify({ type: 'add', kind: 'theorem', lean: 'theorem identity (n : Nat) : n = n := rfl' }) });
  assert.equal(added.status, 200);
  let finishedBeforeShutdown: string | undefined;
  const checking = fetch(`${url}/api/check`, { method: 'POST', headers, body: '{}', signal: AbortSignal.timeout(5000) })
    .then(async response => { finishedBeforeShutdown = `HTTP ${response.status}: ${await response.text()}`; })
    .catch((error: unknown) => { finishedBeforeShutdown = error instanceof Error ? error.message : String(error); });
  let checkerPid: number;
  while (true) {
    try {
      checkerPid = Number(await readFile(checkerPidFile, 'utf8'));
      if (Number.isSafeInteger(checkerPid) && checkerPid > 0) break;
    } catch { /* Wait for this service's checker. */ }
    assert.equal(finishedBeforeShutdown, undefined, `Check finished before the hanging checker started: ${finishedBeforeShutdown}\n${output}`);
    assert.ok(performance.now() < until, `Checker did not start: ${output}`);
    await delay(20);
  }
  assert.ok(Number.isSafeInteger(checkerPid) && checkerPid > 0);
  const done = exited(child);
  child.stdin?.end();
  const exitDeadline = new AbortController();
  const timedOut = delay(3000, undefined, { signal: exitDeadline.signal }).then(() => { throw new Error('Desktop service survived owner-pipe EOF.'); });
  try { assert.equal(await Promise.race([done, timedOut]), 0); } finally { exitDeadline.abort(); }
  await checking;
  assert.throws(() => process.kill(checkerPid, 0), /ESRCH/, 'The owned checker must also terminate.');
  await assert.rejects(fetch(`${url}/api/health`, { signal: AbortSignal.timeout(500) }));
});
