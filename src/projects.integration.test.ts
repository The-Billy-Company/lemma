import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { applyAction, initialWorkspace, parseWorkspace, type Workspace } from './model.ts';
import { emptyJupyterState, parseJupyterState, type JupyterState } from './jupyter-protocol.ts';
import { inspectJupyterEnvironment } from './jupyter.ts';
import type { ProjectSummary } from './projects.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
interface Snapshot { project: ProjectSummary; workspace: Workspace; jupyter: JupyterState }
function snapshot(value: unknown): Snapshot {
  assert.ok(typeof value === 'object' && value !== null && 'project' in value && 'workspace' in value && 'jupyter' in value);
  const project = value.project as ProjectSummary;
  assert.equal(typeof project.id, 'string');
  return { project, workspace: parseWorkspace(value.workspace), jupyter: parseJupyterState(value.jupyter) };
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
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'src/server.ts')], {
    cwd: tmpdir(), env: { ...process.env, LEMMA_DATA_DIR: directory, LEMMA_PORT: String(address.port), ...(python ? { LEMMA_PYTHON: python } : {}) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const deadline = performance.now() + 5000;
  try {
    while (true) {
      try { if ((await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(500) })).ok) break; } catch { /* Wait for this service. */ }
      assert.equal(child.exitCode, null, output);
      assert.ok(performance.now() < deadline, output || 'Project service did not start.');
      await delay(20);
    }
  } catch (error) { await stop(child); throw error; }
  const request = (path: string, id?: string, payload?: unknown): Promise<Response> => fetch(`${url}${path}`, {
    method: payload === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', ...(id ? { 'X-Lemma-Project': id } : {}) },
    body: payload === undefined ? undefined : JSON.stringify(payload), signal: AbortSignal.timeout(30_000),
  });
  const state = async (id: string): Promise<Snapshot> => snapshot(await (await request('/api/state', id)).json());
  const action = async (id: string, payload: unknown): Promise<Snapshot> => {
    const response = await request('/api/action', id, payload); assert.equal(response.status, 200, await response.clone().text()); return snapshot(await response.json());
  };
  const create = async (title: string): Promise<Snapshot> => {
    const response = await request('/api/projects', undefined, { title }); assert.equal(response.status, 200, await response.clone().text()); return snapshot(await response.json());
  };
  return { child, url, request, state, action, create };
}

test('saved projects require explicit scope and isolate source, revisions, events, and persistence', { timeout: 20_000 }, async context => {
  const directory = await mkdtemp(join(tmpdir(), 'lemma-projects-'));
  let service = await start(directory);
  context.after(async () => { await stop(service.child); await rm(directory, { recursive: true, force: true }); });
  assert.deepEqual(await (await service.request('/api/projects')).json(), { projects: [] });
  for (const path of ['/api/state', '/api/events', '/api/lean', '/api/jupyter']) {
    const rejected = await service.request(path);
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json() as { code: string }).code, 'project_required');
  }
  for (const path of ['/api/action', '/api/check', '/api/jupyter/run', '/api/jupyter/restart', '/api/jupyter/interrupt']) {
    const rejected = await service.request(path, undefined, {});
    assert.equal((await rejected.json() as { code: string }).code, 'project_required');
  }
  const invalid = await service.request('/api/projects', undefined, { title: ' ' });
  assert.equal(invalid.status, 400);
  const alpha = (await service.create('Alpha')).project;
  const beta = (await service.create('Beta')).project;
  assert.notEqual(alpha.id, beta.id);
  const unknown = await service.request('/api/state', 'unknown-project');
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json() as { code: string }).code, 'project_not_found');
  const conflict = await service.request(`/api/state?project=${beta.id}`, alpha.id);
  assert.equal((await conflict.json() as { code: string }).code, 'invalid_project');
  const events = await service.request(`/api/events?project=${alpha.id}`);
  const reader = events.body?.getReader(); assert.ok(reader);
  const first = await reader.read();
  assert.match(new TextDecoder().decode(first.value), new RegExp(alpha.id));
  await service.action(beta.id, { type: 'add', kind: 'text', title: 'Shared id', content: 'Only beta' });
  await service.action(alpha.id, { type: 'add', kind: 'text', title: 'Shared id', content: 'Only alpha', ifRevision: 0 });
  const update = await reader.read();
  const updateText = new TextDecoder().decode(update.value);
  assert.match(updateText, /Only alpha/);
  assert.doesNotMatch(updateText, /Only beta/);
  await reader.cancel();
  assert.equal((await service.state(alpha.id)).workspace.blocks[0]?.content, 'Only alpha');
  assert.equal((await service.state(beta.id)).workspace.blocks[0]?.content, 'Only beta');
  await service.action(alpha.id, { type: 'title', text: 'Renamed alpha', ifRevision: 1 });
  const stale = await service.request('/api/action', alpha.id, { type: 'title', text: 'Wrong', ifRevision: 1 });
  assert.equal(stale.status, 409);
  const saved = await readFile(join(directory, 'projects', alpha.id, 'workspace.json'), 'utf8');
  await stop(service.child);
  service = await start(directory);
  assert.equal((await service.state(alpha.id)).workspace.title, 'Renamed alpha');
  assert.equal((await service.state(beta.id)).workspace.revision, 1);
  assert.equal(await readFile(join(directory, 'projects', alpha.id, 'workspace.json'), 'utf8'), saved, 'Opening saved projects must not rewrite their source.');
  const summaries = await (await service.request('/api/projects')).json() as { projects: ProjectSummary[] };
  assert.equal(summaries.projects.length, 2);
  assert.equal(summaries.projects.find(project => project.id === alpha.id)?.title, 'Renamed alpha');
  assert.equal(summaries.projects.find(project => project.id === alpha.id)?.createdAt, alpha.createdAt);
  await assert.rejects(readFile(join(directory, 'workspace.json')), { code: 'ENOENT' });
});

test('legacy notebook and Jupyter results migrate once while the original files are preserved', { timeout: 15_000 }, async context => {
  const directory = await mkdtemp(join(tmpdir(), 'lemma-project-migration-'));
  await mkdir(directory, { recursive: true });
  const workspace = applyAction(initialWorkspace(), { type: 'add', kind: 'python', title: 'Old cell', python: 'print(7)' });
  workspace.title = 'Existing notebook';
  const source = JSON.stringify(workspace);
  const jupyter = emptyJupyterState();
  jupyter.results.push({ id: 'old-cell', source: 'print(7)', revision: workspace.revision, session: 'previous-session', status: 'ok', outputs: [{ output_type: 'stream', name: 'stdout', text: '7\n' }], executionCount: 1, diagnostics: '', durationMs: 1 });
  await writeFile(join(directory, 'workspace.json'), source);
  await writeFile(join(directory, 'jupyter.json'), JSON.stringify(jupyter));
  let service = await start(directory);
  context.after(async () => { await stop(service.child); await rm(directory, { recursive: true, force: true }); });
  const projects = await (await service.request('/api/projects')).json() as { projects: ProjectSummary[] };
  assert.equal(projects.projects.length, 1);
  assert.equal(projects.projects[0]?.id, 'legacy');
  const migrated = await service.state('legacy');
  assert.deepEqual(migrated.workspace, parseWorkspace(workspace));
  assert.equal(migrated.jupyter.results[0]?.outputs[0]?.output_type, 'stream');
  assert.equal(migrated.jupyter.session, null);
  await service.action('legacy', { type: 'title', text: 'Edited saved project' });
  await stop(service.child);
  service = await start(directory);
  assert.equal((await service.state('legacy')).workspace.title, 'Edited saved project');
  assert.equal((await (await service.request('/api/projects')).json() as { projects: ProjectSummary[] }).projects.length, 1);
  assert.equal(await readFile(join(directory, 'workspace.json'), 'utf8'), source);
});

test('projects have independent live Python kernels and restarting one preserves the other', { timeout: 60_000 }, async context => {
  const environment = await inspectJupyterEnvironment();
  if (environment.status !== 'ready') { context.skip('Run lemma setup-jupyter to exercise project kernel isolation.'); return; }
  const directory = await mkdtemp(join(tmpdir(), 'lemma-project-kernels-'));
  const service = await start(directory, environment.python);
  context.after(async () => { await stop(service.child); await rm(directory, { recursive: true, force: true }); });
  const alpha = (await service.create('Alpha')).project.id;
  const beta = (await service.create('Beta')).project.id;
  await service.action(alpha, { type: 'add', kind: 'python', title: 'Cell', python: 'shared = 13\nprint(shared)' });
  await service.action(beta, { type: 'add', kind: 'python', title: 'Cell', python: "print('shared' in globals())\nshared = 99" });
  const run = async (id: string): Promise<Snapshot> => {
    const current = await service.state(id);
    const response = await service.request('/api/jupyter/run', id, { id: 'cell', revision: current.workspace.revision });
    assert.equal(response.status, 200, await response.clone().text()); return snapshot(await response.json());
  };
  const alphaRun = await run(alpha);
  const betaRun = await run(beta);
  assert.equal(alphaRun.jupyter.results[0]?.status, 'ok');
  assert.equal(betaRun.jupyter.results[0]?.status, 'ok');
  assert.notEqual(alphaRun.jupyter.session, betaRun.jupyter.session);
  assert.match(JSON.stringify(betaRun.jupyter.results[0]?.outputs), /False/);
  await service.action(beta, { type: 'update', id: 'cell', patch: { python: 'print(shared)' } });
  await service.request('/api/jupyter/restart', alpha, {});
  const retained = await run(beta);
  assert.equal(retained.jupyter.session, betaRun.jupyter.session);
  assert.match(JSON.stringify(retained.jupyter.results[0]?.outputs), /99/);
  assert.equal((await service.state(alpha)).jupyter.session, null);
});
