import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { inspectJupyterEnvironment } from './jupyter.ts';
import { parseJupyterState, type JupyterState } from './jupyter-protocol.ts';
import { parseWorkspace, type Workspace } from './model.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
interface Snapshot { workspace: Workspace; jupyter: JupyterState }
function snapshot(value: unknown): Snapshot {
  assert.ok(typeof value === 'object' && value !== null && 'workspace' in value && 'jupyter' in value);
  return { workspace: parseWorkspace(value.workspace), jupyter: parseJupyterState(value.jupyter) };
}
async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const done = new Promise<void>(resolve => child.once('close', () => resolve()));
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  try { await done; } finally { clearTimeout(timer); }
}
async function start(directory: string, python?: string) {
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const address = listener.address(); assert.ok(address && typeof address !== 'string');
  await new Promise<void>(resolve => listener.close(() => resolve()));
  const url = `http://127.0.0.1:${address.port}`;
  const env: NodeJS.ProcessEnv = { ...process.env, LEMMA_DATA_DIR: directory, LEMMA_PORT: String(address.port), LEMMA_URL: url, ...(python ? { LEMMA_PYTHON: python } : {}) };
  const child = spawn(process.execPath, [join(root, 'bin/lemma.mjs'), 'serve'], { cwd: tmpdir(), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const deadline = performance.now() + 10_000;
  try {
    while (true) {
      try { if ((await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(500) })).ok) break; } catch { /* Wait for service startup. */ }
      assert.equal(child.exitCode, null, output);
      assert.ok(performance.now() < deadline, output || 'Jupyter integration service did not start.');
      await delay(25);
    }
  } catch (error) { await stop(child); throw error; }
  const projects = await (await fetch(`${url}/api/projects`)).json() as { projects: { id: string }[] };
  let projectId = projects.projects[0]?.id;
  if (!projectId) {
    const created = await fetch(`${url}/api/projects`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Jupyter collaboration' }) });
    assert.equal(created.status, 200);
    projectId = (await created.json() as { project: { id: string } }).project.id;
  }
  env.LEMMA_PROJECT = projectId;
  const request = async (path: string, body?: unknown): Promise<Response> => fetch(`${url}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', 'X-Lemma-Project': projectId }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(45_000) });
  const state = async (): Promise<Snapshot> => snapshot(await (await request('/api/state')).json());
  const action = async (body: unknown): Promise<Snapshot> => { const response = await request('/api/action', body); assert.equal(response.status, 200, await response.clone().text()); return snapshot(await response.json()); };
  const run = async (current: Snapshot, id?: string): Promise<Snapshot> => {
    const response = await request('/api/jupyter/run', { revision: current.workspace.revision, ...(id ? { id } : {}) });
    assert.equal(response.status, 200, await response.clone().text()); return snapshot(await response.json());
  };
  const cli = async (args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> => new Promise((resolve, reject) => {
    const command = spawn(process.execPath, [join(root, 'bin/lemma.mjs'), ...args], { cwd: tmpdir(), env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    command.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    command.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const timer = setTimeout(() => { command.kill('SIGKILL'); reject(new Error('Jupyter CLI timed out.')); }, 45_000);
    command.once('error', error => { clearTimeout(timer); reject(error); });
    command.once('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
  return { child, request, state, action, run, cli, projectData: join(directory, 'projects', projectId) };
}

test('missing Python is reported through the service and agent CLI without losing the cell', { timeout: 30_000 }, async context => {
  const directory = await mkdtemp(join(tmpdir(), 'lemma-jupyter-missing-'));
  const service = await start(directory, join(directory, 'missing-python'));
  context.after(async () => { await stop(service.child); await rm(directory, { recursive: true, force: true }); });
  const state = await service.action({ type: 'add', kind: 'python', title: 'Retained', python: '1 + 1' });
  const invalid = await service.request('/api/jupyter/run', { revision: state.workspace.revision - 1, id: 'retained' });
  assert.equal(invalid.status, 409);
  const cli = await service.cli(['python', 'retained', '--json']);
  assert.equal(cli.code, 1, cli.stderr);
  const result = snapshot(JSON.parse(cli.stdout));
  assert.equal(result.workspace.blocks[0]?.python, '1 + 1');
  assert.equal(result.jupyter.results[0]?.status, 'unavailable');
  assert.equal(result.jupyter.session, null);
  assert.match(result.jupyter.diagnostics, /setup-jupyter|ENOENT/);
});

test('app service and external CLI share Jupyter state, outputs, interruption, restart, and saved results', { timeout: 90_000 }, async context => {
  const environment = await inspectJupyterEnvironment();
  if (environment.status !== 'ready') { context.skip('Run lemma setup-jupyter to exercise a real kernel.'); return; }
  const directory = await mkdtemp(join(tmpdir(), 'lemma-jupyter-shared-'));
  let service = await start(directory, environment.python);
  context.after(async () => { await stop(service.child); await rm(directory, { recursive: true, force: true }); });
  await service.action({ type: 'add', kind: 'python', title: 'Parameters', python: 'n = 7\nprint("shared parameter", n)' });
  let current = await service.action({ type: 'add', kind: 'example', title: 'Square', python: 'n * n' });
  const events = await service.request('/api/events');
  const reader = events.body?.getReader(); assert.ok(reader);
  context.after(async () => { await reader.cancel().catch(() => {}); });
  assert.match(new TextDecoder().decode((await reader.read()).value), /"jupyter"/);
  current = await service.run(current);
  assert.deepEqual(current.jupyter.results.map(result => result.status), ['ok', 'ok']);
  assert.deepEqual(current.jupyter.results.map(result => result.executionCount), [1, 2]);
  assert.ok(JSON.stringify(current.jupyter.results).includes('49'));
  const session = current.jupyter.session; assert.ok(session);
  const cli = await service.cli(['python', 'square', '--json']);
  assert.equal(cli.code, 0, cli.stderr);
  const fromAgent = snapshot(JSON.parse(cli.stdout));
  assert.equal(fromAgent.jupyter.session, session);
  assert.equal(fromAgent.jupyter.results.find(run => run.id === 'square')?.executionCount, 3);
  let published = '';
  for (let count = 0; count < 30 && !published.includes('"executionCount":3'); count += 1) published += new TextDecoder().decode((await reader.read()).value);
  assert.ok(published.includes('"executionCount":3'), 'Agent output must reach the app event stream.');
  await reader.cancel();

  current = await service.action({ type: 'add', kind: 'python', title: 'Failure', python: '1 / 0' });
  current = await service.action({ type: 'add', kind: 'python', title: 'Later', python: 'print("must not execute")' });
  current = await service.run(current);
  assert.equal(current.jupyter.results.find(run => run.id === 'failure')?.status, 'error');
  assert.equal(current.jupyter.results.find(run => run.id === 'later'), undefined, 'Run all stops on the first error.');

  current = await service.action({ type: 'update', id: 'square', patch: { python: 'import time\nprint("sleeping", flush=True)\ntime.sleep(30)' } });
  const running = service.run(current, 'square');
  const deadline = performance.now() + 15_000;
  while (true) {
    const live = await service.state();
    if (JSON.stringify(live.jupyter.results.find(run => run.id === 'square')?.outputs).includes('sleeping')) break;
    assert.ok(performance.now() < deadline, 'The cell did not start.'); await delay(25);
  }
  assert.equal((await service.request('/api/jupyter/run', { revision: current.workspace.revision, id: 'parameters' })).status, 409);
  current = await service.action({ type: 'update', id: 'square', patch: { python: 'print("revised")' } });
  assert.equal((await service.request('/api/jupyter/interrupt', {})).status, 200);
  const interrupted = await running;
  assert.equal(interrupted.jupyter.results.find(run => run.id === 'square')?.status, 'interrupted');
  assert.notEqual(interrupted.jupyter.results.find(run => run.id === 'square')?.revision, interrupted.workspace.revision);
  current = await service.run(current, 'square');
  assert.equal(current.jupyter.results.find(run => run.id === 'square')?.status, 'ok');
  assert.ok(JSON.stringify(current.jupyter.results).includes('revised'));

  assert.equal((await service.request('/api/jupyter/restart', {})).status, 200);
  current = await service.action({ type: 'update', id: 'square', patch: { python: 'n' } });
  current = await service.run(current, 'square');
  assert.equal(current.jupyter.results.find(run => run.id === 'square')?.status, 'error');
  assert.notEqual(current.jupyter.session, session);
  assert.ok(JSON.stringify(current.jupyter.results).includes('NameError'));
  const persisted = parseJupyterState(JSON.parse(await readFile(join(service.projectData, 'jupyter.json'), 'utf8')));
  assert.deepEqual(persisted.results, current.jupyter.results);
  await stop(service.child);
  service = await start(directory, environment.python);
  const restored = await service.state();
  assert.equal(restored.jupyter.session, null);
  assert.equal(restored.jupyter.status, 'stopped');
  assert.deepEqual(restored.jupyter.results, current.jupyter.results);
  await service.action({ type: 'remove', id: 'square' });
  await stop(service.child);
  service = await start(directory, environment.python);
  assert.equal((await service.state()).jupyter.results.find(run => run.id === 'square'), undefined);
});
