import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { Block, Workspace } from './model.ts';
import type { ProjectSummary } from './projects.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
type Result = { code: number | null; stdout: string; stderr: string };
interface Output { project: ProjectSummary; workspace: Workspace; block: Block; projects: ProjectSummary[]; selectedProjectId: string | null }

async function unusedPort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const address = listener.address(); assert.ok(address && typeof address !== 'string');
  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return address.port;
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const done = new Promise<void>(resolve => child.once('exit', () => resolve()));
  child.kill('SIGTERM');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 3000);
  try { await done; } finally { clearTimeout(timeout); }
}

test('CLI remembers a saved project across processes and directories while temporary overrides stay isolated', { timeout: 30_000 }, async context => {
  const directory = await mkdtemp(join(tmpdir(), 'lemma-project-cli-'));
  const data = join(directory, 'data'), firstCwd = join(directory, 'first'), secondCwd = join(directory, 'second');
  await Promise.all([mkdir(firstCwd), mkdir(secondCwd)]);
  const port = await unusedPort(), url = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = { ...process.env, LEMMA_DATA_DIR: data, LEMMA_PORT: String(port), LEMMA_URL: url };
  delete env.LEMMA_PROJECT;
  const service = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'src/server.ts')], { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  service.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  service.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  context.after(async () => { await stop(service); await rm(directory, { recursive: true, force: true }); });
  const deadline = performance.now() + 5000;
  while (true) {
    try { if ((await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(250) })).ok) break; } catch { /* Await this service. */ }
    assert.ok(performance.now() < deadline, `Service did not become ready: ${output}`);
    await delay(20);
  }
  const run = (args: string[], cwd = firstCwd, overrides: NodeJS.ProcessEnv = {}): Promise<Result> => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'src/cli.ts'), ...args], { cwd, env: { ...env, ...overrides }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const timeout = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI did not finish.')); }, 5000);
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('close', code => { clearTimeout(timeout); resolve({ code, stdout, stderr }); });
  });
  const json = (result: Result): Output => { assert.equal(result.code, 0, result.stderr); return JSON.parse(result.stdout) as Output; };

  const missing = await run(['add', 'text', '--content', 'Requires a project', '--json']);
  assert.equal(missing.code, 1); assert.equal(JSON.parse(missing.stderr).code, 'project_required');
  assert.match(JSON.parse(missing.stderr).error, /project create.*project use/);
  assert.deepEqual(json(await run(['project', 'list', '--json'])).projects, []);

  const alpha = json(await run(['project', 'create', 'Alpha', '--json'])).project;
  const first = json(await run(['add', 'text', 'Shared ID', '--content', 'Only in Alpha', '--if-revision', '0', '--json']));
  assert.equal(first.project.id, alpha.id); assert.equal(first.workspace.revision, 1);
  const beta = json(await run(['project', 'create', 'Beta', '--json'], secondCwd)).project;
  const second = json(await run(['add', 'text', 'Shared ID', '--content', 'Only in Beta', '--if-revision', '0', '--json'], secondCwd));
  assert.equal(second.project.id, beta.id); assert.equal(second.workspace.revision, 1);
  assert.equal(second.workspace.blocks[0]!.id, first.workspace.blocks[0]!.id, 'Block IDs may repeat safely in different projects.');

  const chosen = json(await run(['project', 'use', 'Alpha', '--json']));
  assert.equal(chosen.project.id, alpha.id);
  const remembered = json(await run(['status', '--json'], secondCwd));
  assert.equal(remembered.project.id, alpha.id); assert.equal(remembered.workspace.blocks[0]!.content, 'Only in Alpha');
  const read = json(await run(['get', 'shared-id', '--json'], secondCwd));
  assert.equal(read.project.id, alpha.id); assert.equal(read.block.content, 'Only in Alpha');

  const temporary = json(await run(['--project', beta.id, 'set', 'shared-id', '--content', 'Edited Beta', '--if-revision', '1', '--json'], secondCwd));
  assert.equal(temporary.project.id, beta.id); assert.equal(temporary.workspace.revision, 2);
  assert.equal(json(await run(['status', '--json'])).project.id, alpha.id);
  const envOverride = json(await run(['status', '--json'], secondCwd, { LEMMA_PROJECT: beta.id }));
  assert.equal(envOverride.project.id, beta.id); assert.equal(envOverride.workspace.blocks[0]!.content, 'Edited Beta');
  assert.equal(json(await run(['project', 'current', '--json'])).project.id, alpha.id);
  const scopedRevision = await run(['--project', beta.id, 'title', 'Should conflict', '--if-revision', '1', '--json']);
  assert.equal(scopedRevision.code, 2); assert.equal(JSON.parse(scopedRevision.stderr).currentRevision, 2);
  assert.equal(json(await run(['status', '--json'])).workspace.title, 'Alpha');

  const watched = json(await run(['watch', '--once', '--timeout', '2', '--json'], secondCwd));
  assert.equal(watched.project.id, alpha.id);
  const selected = json(await run(['project', 'list', '--json']));
  assert.equal(selected.selectedProjectId, alpha.id); assert.equal(selected.projects.length, 2);

  const unknown = await run(['project', 'use', 'project-missing', '--json']);
  assert.equal(unknown.code, 1); assert.equal(JSON.parse(unknown.stderr).code, 'project_not_found');
  assert.equal(json(await run(['project', 'current', '--json'])).project.id, alpha.id);
  const otherOrigin = await run(['status', '--json'], secondCwd, { LEMMA_URL: `http://127.0.0.1:${await unusedPort()}` });
  assert.equal(JSON.parse(otherOrigin.stderr).code, 'project_required', 'A different local service does not inherit the remembered project.');

  const selectionFile = join(data, 'cli-projects', `${createHash('sha256').update(url).digest('hex')}.json`);
  assert.equal(JSON.parse(await readFile(selectionFile, 'utf8')).projectId, alpha.id);
  await writeFile(selectionFile, JSON.stringify({ origin: url, projectId: 'project-missing' }));
  const stale = await run(['status', '--json']);
  assert.equal(stale.code, 1); assert.equal(JSON.parse(stale.stderr).code, 'project_not_found');
  assert.match(JSON.parse(stale.stderr).error, /project list/);
  assert.equal(json(await run(['project', 'use', beta.id, '--json'])).project.id, beta.id);
  assert.equal(json(await run(['status', '--json'], secondCwd)).workspace.blocks[0]!.content, 'Edited Beta');
});
