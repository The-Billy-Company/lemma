import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyAction, initialWorkspace, parseAction } from './model.ts';
import { PROTOCOL_VERSION } from './protocol.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
type Result = { code: number | null; stdout: string; stderr: string };

async function jsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function mockCli(context: TestContext, handle: (request: IncomingMessage, response: ServerResponse) => Promise<void>, health: unknown = { application: 'lemma', protocolVersion: PROTOCOL_VERSION }) {
  const directory = await mkdtemp(join(tmpdir(), 'lemma-cli-output-'));
  let healthReads = 0;
  const server = createServer((request, response) => {
    if (request.url === '/api/health') { healthReads += 1; send(response, health); return; }
    void handle(request, response).catch((error: unknown) => {
      response.writeHead(500, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'Test server failed.' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const run = (args: string[]): Promise<Result> => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/cli.ts', ...args], {
      cwd: root, env: { ...process.env, LEMMA_PROJECT: 'test-project', LEMMA_URL: url }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const deadline = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI test timed out.')); }, 5000);
    child.once('error', (error) => { clearTimeout(deadline); reject(error); });
    child.once('close', (code) => { clearTimeout(deadline); resolve({ code, stdout, stderr }); });
  });
  return { directory, run, get healthReads() { return healthReads; } };
}

function send(response: ServerResponse, value: unknown): void {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(value));
}

test('CLI refuses an old singleton service before submitting project writes, registry requests, or watches', { timeout: 10_000 }, async context => {
  let submitted = 0;
  let workspace = initialWorkspace();
  const health = { application: 'lemma', protocolVersion: 1 };
  const service = await mockCli(context, async (request, response) => {
    submitted += 1;
    if (request.url === '/api/action') workspace = applyAction(workspace, parseAction(await jsonBody(request)));
    send(response, { workspace, proof: { status: 'verified', revision: workspace.revision, diagnostics: '', durationMs: 1, version: '4.36.0' } });
  }, health);
  for (const args of [
    ['title', 'Must remain untouched', '--project', 'project-explicit', '--json'],
    ['project', 'create', 'Must not be created', '--json'],
    ['watch', '--once', '--timeout', '1', '--json'],
  ]) {
    const rejected = await service.run(args);
    assert.equal(rejected.code, 1, rejected.stderr);
    assert.equal(rejected.stdout, '');
    const error = JSON.parse(rejected.stderr);
    assert.equal(error.code, 'incompatible_service');
    assert.match(error.error, /Quit and restart/);
  }
  health.protocolVersion = PROTOCOL_VERSION; health.application = 'another-app';
  const wrongApp = await service.run(['title', 'Still untouched', '--json']);
  assert.equal(JSON.parse(wrongApp.stderr).code, 'incompatible_service');
  assert.equal(submitted, 0, 'Only health reads may reach a service that does not guarantee project isolation.');
  assert.equal(service.healthReads, 4);

  health.application = 'lemma';
  const source = join(service.directory, 'Safe.lean');
  await writeFile(source, 'theorem safe : True := True.intro\n');
  const accepted = await service.run(['compile', source, '--json']);
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.equal(submitted, 2, 'A compatible service receives the publish and check operations.');
  assert.equal(service.healthReads, 5, 'Publish and check share one compatibility handshake for the invocation.');
});

test('checked export uses the verified snapshot even when the live source changes before export', { timeout: 10_000 }, async (context) => {
  const checkedSource = 'theorem original : True := True.intro\n';
  const uncheckedSource = 'theorem changed : False := by decide\n';
  let workspace = applyAction(initialWorkspace(), { type: 'add', kind: 'theorem', title: 'Original', lean: checkedSource });
  let sourceReads = 0;
  const { directory, run } = await mockCli(context, async (request, response) => {
    if (request.url === '/api/check') {
      assert.deepEqual(await jsonBody(request), { ifRevision: 1 });
      const checked = { workspace, proof: { status: 'verified', revision: 1, diagnostics: 'Checked.', durationMs: 1, version: '4.36.0' }, leanSource: checkedSource, conversions: [] };
      send(response, checked);
      workspace = applyAction(workspace, { type: 'update', id: 'original', patch: { lean: uncheckedSource } });
      return;
    }
    if (request.url === '/api/lean') {
      sourceReads += 1;
      response.writeHead(200, { 'Content-Type': 'text/plain' });
      response.end(uncheckedSource);
      return;
    }
    throw new Error(`Unexpected request: ${request.url}`);
  });
  const file = join(directory, 'Checked.lean');
  const result = await run(['lean', '--check', '--if-revision', '1', '--out', file, '--json']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  const output = JSON.parse(result.stdout);
  assert.equal(output.workspace.revision, 1);
  assert.equal(output.proof.status, 'verified');
  assert.equal(output.leanSource, checkedSource);
  assert.equal(await readFile(file, 'utf8'), checkedSource);
  assert.equal(workspace.revision, 2, 'The collaborator changed the live workspace during this command.');
  assert.equal(sourceReads, 0, 'Export must not fetch a different source after checking.');
});

test('compile emits one JSON result, pins its submitted revision, and keeps failed source', { timeout: 10_000 }, async (context) => {
  let workspace = initialWorkspace();
  let proofStatus: 'verified' | 'failed' = 'verified';
  const guardedChecks: unknown[] = [];
  const { directory, run } = await mockCli(context, async (request, response) => {
    if (request.url === '/api/action') {
      const input = await jsonBody(request);
      assert.ok(typeof input === 'object' && input !== null && 'ifRevision' in input);
      assert.equal(input.ifRevision, workspace.revision);
      workspace = applyAction(workspace, parseAction(input));
    } else if (request.url === '/api/check') {
      const input = await jsonBody(request);
      guardedChecks.push(input);
      assert.deepEqual(input, { ifRevision: workspace.revision });
    } else throw new Error(`Unexpected request: ${request.url}`);
    send(response, {
      workspace,
      proof: { status: proofStatus, revision: workspace.revision, diagnostics: proofStatus === 'failed' ? 'Proof failed.' : 'Checked.', durationMs: 1, version: '4.36.0' },
      leanSource: workspace.blocks.map((block) => block.lean).join('\n'), conversions: [],
    });
  });
  const file = join(directory, 'Argument.lean');
  const original = 'theorem original : True := True.intro\n';
  await writeFile(file, original);
  const compiled = await run(['compile', file, '--title', 'Argument', '--if-revision', '0', '--json']);
  assert.equal(compiled.code, 0, compiled.stderr);
  assert.equal(compiled.stderr, '');
  const result = JSON.parse(compiled.stdout);
  assert.equal(result.workspace.revision, 1);
  assert.equal(result.workspace.blocks[0].id, 'argument');
  assert.equal(result.workspace.blocks[0].lean, original);
  assert.equal(result.proof.status, 'verified');
  assert.deepEqual(guardedChecks, [{ ifRevision: 1 }]);

  proofStatus = 'failed';
  const impossible = 'theorem impossible : False := by decide\n';
  await writeFile(file, impossible);
  const failed = await run(['compile', file, '--if-revision', '1', '--json']);
  assert.equal(failed.code, 1, failed.stderr);
  assert.equal(failed.stderr, '');
  const failure = JSON.parse(failed.stdout);
  assert.equal(failure.proof.status, 'failed');
  assert.match(failure.proof.diagnostics, /Proof failed/);
  assert.equal(failure.workspace.blocks.at(-1).lean, impossible);
  assert.equal(workspace.blocks.length, 2, 'Compilation failure must retain the submitted block.');
  assert.deepEqual(guardedChecks, [{ ifRevision: 1 }, { ifRevision: 2 }]);
});

test('invalid proof revisions cannot overwrite an existing checked export', { timeout: 10_000 }, async (context) => {
  const workspace = applyAction(initialWorkspace(), { type: 'add', kind: 'theorem', lean: 'theorem current : True := True.intro' });
  let sourceReads = 0;
  const { directory, run } = await mockCli(context, async (request, response) => {
    if (request.url === '/api/check') {
      assert.deepEqual(await jsonBody(request), { ifRevision: 1 });
      send(response, {
        workspace, proof: { status: 'verified', revision: 0, diagnostics: 'Stale proof.', durationMs: 1, version: '4.36.0' },
        leanSource: 'theorem stale : False := by decide', conversions: [],
      });
      return;
    }
    sourceReads += 1;
    throw new Error(`Unexpected request: ${request.url}`);
  });
  const file = join(directory, 'Existing.lean');
  const retained = '-- previously verified export\n';
  await writeFile(file, retained);
  const result = await run(['lean', '--check', '--if-revision', '1', '--out', file, '--json']);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(JSON.parse(result.stderr).error, /different or invalid workspace revision/);
  assert.equal(await readFile(file, 'utf8'), retained);
  assert.equal(sourceReads, 0);
});

test('run reports its retained cell after execution conflicts or disconnects so it can be retried without publishing again', { timeout: 10_000 }, async context => {
  let workspace = initialWorkspace();
  let failure: 'busy' | 'revision' | 'disconnect' | undefined;
  const source = 'print(42)\n';
  const { directory, run } = await mockCli(context, async (request, response) => {
    if (request.url === '/api/action') {
      workspace = applyAction(workspace, parseAction(await jsonBody(request)));
      send(response, { workspace });
      return;
    }
    if (request.url === '/api/state') { send(response, { workspace }); return; }
    if (request.url !== '/api/jupyter/run') throw new Error(`Unexpected request: ${request.url}`);
    const input = await jsonBody(request) as { id: string; revision: number };
    assert.equal(input.revision, workspace.revision);
    if (failure === 'disconnect') { response.destroy(); return; }
    if (failure) {
      response.writeHead(409, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: failure === 'busy' ? 'Jupyter is busy.' : 'Workspace changed before execution.' }));
      return;
    }
    send(response, {
      workspace, jupyter: {
        status: 'idle', session: 'retry-session', runningId: null, diagnostics: '',
        results: [{ id: input.id, source, revision: workspace.revision, session: 'retry-session', status: 'ok', executionCount: 1, durationMs: 1, diagnostics: '', outputs: [] }],
      },
    });
  });
  const file = join(directory, 'Retained.py');
  await writeFile(file, source);
  for (const mode of ['busy', 'revision', 'disconnect'] as const) {
    failure = mode;
    const failed = await run(['run', file, '--json']);
    assert.equal(failed.code, mode === 'disconnect' ? 1 : 2, failed.stderr);
    assert.equal(failed.stdout, '');
    const error = JSON.parse(failed.stderr);
    assert.equal(error.code, mode === 'disconnect' ? 'connection_failed' : 'conflict');
    assert.equal(error.publishedRevision, workspace.revision);
    assert.equal(error.retainedBlockId, workspace.blocks.at(-1)?.id);
    assert.equal(workspace.blocks.find(block => block.id === error.retainedBlockId)?.python, source);
    const count = workspace.blocks.length;
    failure = undefined;
    const retried = await run(['python', error.retainedBlockId, '--json']);
    assert.equal(retried.code, 0, retried.stderr);
    assert.equal(JSON.parse(retried.stdout).jupyter.results[0].status, 'ok');
    assert.equal(workspace.blocks.length, count, 'Recovery executes the retained cell without publishing a duplicate.');
  }
});
