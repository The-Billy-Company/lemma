import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyAction, initialWorkspace, parseAction } from './model.ts';
import type { LeanEnvironment } from './lean.ts';
import type { JupyterEnvironment, JupyterState, JupyterRun } from './jupyter-protocol.ts';
import { PROTOCOL_VERSION } from './protocol.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

test('CLI compile publishes complete source and keeps failed work visible; doctor reports readiness', { timeout: 15_000 }, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'lemma-cli-test-'));
  let workspace = initialWorkspace();
  let nextCheck: 'verified' | 'failed' = 'verified';
  let staleProof = false;
  let replaceBeforeCheck = false;
  let environment: LeanEnvironment = {
    status: 'ready', projectRoot: '/test/lean', toolchain: 'leanprover/lean4:v4.36.0', version: '4.36.0', lake: '/test/bin/lake',
    libraries: [{ name: 'Mathlib', revision: 'mathlib-revision', source: true, compiled: true }, { name: 'Cslib', revision: 'cslib-revision', source: true, compiled: true }], diagnostics: [],
  };
  const server = createServer((request, response) => {
    if (request.url === '/api/health') { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ application: 'lemma', protocolVersion: PROTOCOL_VERSION })); return; }
    void (async () => {
      let value: unknown;
      if (request.url === '/api/lean/environment') value = environment;
      else {
        if (request.url === '/api/action') {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
          const action: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          workspace = applyAction(workspace, parseAction(action));
        }
        if (request.url === '/api/check' && replaceBeforeCheck) {
          const latest = workspace.blocks.at(-1);
          assert.ok(latest);
          workspace = applyAction(workspace, { type: 'update', id: latest.id, patch: { lean: 'theorem changed : True := True.intro' } });
        }
        value = { workspace, proof: { status: nextCheck, revision: workspace.revision - (staleProof ? 1 : 0), diagnostics: nextCheck === 'failed' ? 'A theorem could not be proved.' : 'Declarations checked.', durationMs: 1, version: '4.36.0' } };
      }
      response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(value));
    })().catch((error: unknown) => { response.writeHead(500); response.end(error instanceof Error ? error.message : 'Test server failed.'); });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const run = (args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/cli.ts', ...args], { cwd: root, env: { ...process.env, LEMMA_PROJECT: 'test-project', LEMMA_URL: url }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const deadline = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI test timed out.')); }, 5000);
    child.once('error', (error) => { clearTimeout(deadline); reject(error); });
    child.once('close', (code) => { clearTimeout(deadline); resolve({ code, stdout, stderr }); });
  });

  const source = 'import Mathlib\n\ntheorem identity (n : Nat) : n = n := rfl\n';
  const file = join(directory, 'argument.lean');
  await writeFile(file, source);
  const compiled = await run(['compile', file, '--title', 'A formal argument']);
  assert.equal(compiled.code, 0, compiled.stderr);
  assert.match(compiled.stdout, /Lean: verified/);
  assert.equal(workspace.blocks[0]?.lean, source);
  assert.equal(workspace.blocks[0]?.title, 'A formal argument');
  assert.equal(workspace.events.at(-1)?.actor, 'cli');

  nextCheck = 'failed';
  const unproved = 'theorem impossible : False := by decide\n';
  await writeFile(file, unproved);
  const failed = await run(['compile', file]);
  assert.equal(failed.code, 1);
  assert.match(failed.stdout, /A theorem could not be proved/);
  assert.equal(workspace.blocks.at(-1)?.lean, unproved);
  assert.equal(workspace.blocks.length, 2, 'A failed check retains the visible block.');
  staleProof = true;
  nextCheck = 'verified';
  const stale = await run(['lean', '--check']);
  assert.equal(stale.code, 1);
  assert.match(stale.stderr, /different or invalid workspace revision/);
  staleProof = false;

  const doctor = await run(['doctor', '--json']);
  assert.equal(doctor.code, 0, doctor.stderr);
  assert.deepEqual(JSON.parse(doctor.stdout), environment);
  environment = { ...environment, status: 'unavailable', diagnostics: ['Compiled library cache is missing.'] };
  const missing = await run(['doctor']);
  assert.equal(missing.code, 1);
  assert.match(missing.stdout, /Compiled library cache is missing/);

  replaceBeforeCheck = true;
  const replaced = await run(['compile', file]);
  assert.equal(replaced.code, 1);
  assert.match(replaced.stderr, /submitted block changed/);
  replaceBeforeCheck = false;

  const before = workspace.revision;
  const absent = await run(['compile', join(directory, 'absent.lean')]);
  assert.equal(absent.code, 1);
  assert.equal(workspace.revision, before, 'A missing source file must not change the workspace.');
});

test('CLI shares Python cells, execution results, controls, and Jupyter readiness with the app', { timeout: 20_000 }, async context => {
  const directory = await mkdtemp(join(tmpdir(), 'lemma-python-cli-'));
  let workspace = initialWorkspace();
  let environment: JupyterEnvironment = { status: 'ready', python: '/test/venv/bin/python', version: 'Python 3.12', diagnostics: [] };
  let jupyter: JupyterState = { status: 'idle', session: 'session-1', runningId: null, diagnostics: '', results: [] };
  let replaceAfterExecution = false;
  let kernelUnavailable = false;
  let interruptedKernel = false;
  let hardFailureAfterFirst = false;
  let cancelAfterFirst = false;
  let mixedSessions = false;
  let controls = 0;
  const server = createServer((request, response) => {
    if (request.url === '/api/health') { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ application: 'lemma', protocolVersion: PROTOCOL_VERSION })); return; }
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : {};
      if (request.url === '/api/jupyter/environment') {
        response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(environment)); return;
      }
      if (request.url === '/api/action') workspace = applyAction(workspace, parseAction(body));
      if (request.url === '/api/jupyter/run') {
        assert.equal(body.revision, workspace.revision);
        const targets = workspace.blocks.filter(block => body.id === undefined ? block.python?.trim() : block.id === body.id);
        jupyter.results = jupyter.results.filter(result => !targets.some(block => block.id === result.id));
        jupyter.session ??= 'next-session';
        for (const [index, block] of targets.entries()) {
          if (cancelAfterFirst && index === 1) { jupyter.session = null; jupyter.status = 'stopped'; break; }
          const failed = block.python?.includes('raise') ?? false;
          const result: JupyterRun = { id: block.id, source: block.python ?? '', revision: workspace.revision, session: jupyter.session ?? '', status: failed ? 'error' : 'ok', executionCount: 1, diagnostics: '', durationMs: 1, outputs: failed ? [{ output_type: 'error', ename: 'ValueError', evalue: 'investigate', traceback: ['ValueError: investigate'] }] : [{ output_type: 'execute_result', execution_count: 1, data: { 'text/plain': '42' } }] };
          jupyter.results.push(result);
          if (mixedSessions && index === 1) result.session = 'another-session';
          if (kernelUnavailable || (hardFailureAfterFirst && index === 1)) {
            const interrupted = interruptedKernel || hardFailureAfterFirst;
            result.status = interrupted ? 'interrupted' : 'unavailable'; result.diagnostics = interrupted ? 'The kernel was stopped.' : 'Run lemma setup-jupyter.'; result.outputs = [];
            jupyter = { ...jupyter, session: null, status: interrupted ? 'stopped' : 'unavailable' };
            break;
          }
          if (failed) break;
        }
        if (replaceAfterExecution && targets[0]) workspace = applyAction(workspace, { type: 'update', id: targets[0].id, patch: { python: '43' } });
      }
      if (request.url === '/api/jupyter/interrupt' || request.url === '/api/jupyter/restart') {
        controls += 1;
        if (request.url.endsWith('restart')) jupyter = { ...jupyter, session: 'session-2', status: 'stopped', results: [] };
      }
      response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ workspace, jupyter }));
    })().catch((error: unknown) => { response.writeHead(500); response.end(error instanceof Error ? error.message : 'Test server failed.'); });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const run = (args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'src/cli.ts'), ...args], { cwd: directory, env: { ...process.env, LEMMA_PROJECT: 'test-project', LEMMA_URL: `http://127.0.0.1:${address.port}` }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); }); child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const deadline = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Python CLI test timed out.')); }, 5000);
    child.once('error', error => { clearTimeout(deadline); reject(error); }); child.once('close', code => { clearTimeout(deadline); resolve({ code, stdout, stderr }); });
  });

  assert.equal((await run(['add', 'python', 'Explore', '--python', 'value = 40'])).code, 0);
  assert.equal(workspace.blocks[0]?.python, 'value = 40');
  assert.equal(workspace.events.at(-1)?.actor, 'cli');
  await writeFile(join(directory, 'cell.py'), 'value + 2\n');
  const published = await run(['run', 'cell.py', '--title', 'Answer', '--json']);
  assert.equal(published.code, 0, published.stderr);
  const snapshot = JSON.parse(published.stdout) as { workspace: { blocks: { id: string; kind: string; python: string }[] }; jupyter: JupyterState };
  assert.equal(snapshot.workspace.blocks.at(-1)?.kind, 'python');
  assert.equal(snapshot.workspace.blocks.at(-1)?.python, 'value + 2\n');
  assert.equal(snapshot.jupyter.results.at(-1)?.status, 'ok');
  assert.equal((await run(['set', 'explore', '--python-file', 'cell.py'])).code, 0);
  assert.equal(workspace.blocks[0]?.python, 'value + 2\n');
  const executed = await run(['python', 'explore']);
  assert.equal(executed.code, 0, executed.stderr); assert.match(executed.stdout, /Python: ok/); assert.match(executed.stdout, /42/);

  await writeFile(join(directory, 'failure.py'), "raise ValueError('investigate')\n");
  const failed = await run(['run', 'failure.py', '--json']);
  assert.equal(failed.code, 1, failed.stderr);
  assert.equal((JSON.parse(failed.stdout) as { jupyter: JupyterState }).jupyter.results.at(-1)?.status, 'error');
  assert.equal(workspace.blocks.at(-1)?.python, "raise ValueError('investigate')\n", 'A failed computation keeps its source visible.');
  await run(['add', 'python', 'Later', '--python', '99']);
  const all = await run(['python', '--all']);
  assert.equal(all.code, 1); assert.match(all.stdout, /ValueError: investigate/); assert.doesNotMatch(all.stdout, /Python: ok · later/);

  replaceAfterExecution = true;
  const stale = await run(['python', 'explore']);
  assert.equal(stale.code, 1); assert.match(stale.stderr, /workspace changed during Python execution/);
  replaceAfterExecution = false;
  const before = workspace.revision;
  assert.equal((await run(['run', 'absent.py'])).code, 1);
  assert.equal((await run(['add', 'python', '--python', '1', '--python-file', 'cell.py'])).code, 1);
  assert.equal(workspace.revision, before, 'Invalid files and conflicting source options must not publish cells.');

  const ready = await run(['doctor', '--jupyter', '--json']);
  assert.equal(ready.code, 0, ready.stderr); assert.deepEqual(JSON.parse(ready.stdout), environment);
  environment = { ...environment, status: 'unavailable', diagnostics: ['Run lemma setup-jupyter.'] };
  const missing = await run(['doctor', '--jupyter']);
  assert.equal(missing.code, 1); assert.match(missing.stdout, /Run lemma setup-jupyter/);
  assert.equal((await run(['python', 'explore', '--restart'])).code, 1);
  assert.equal(controls, 0);
  assert.equal((await run(['python', '--interrupt'])).code, 0);
  const restarted = await run(['jupyter', '--restart', '--json']);
  assert.equal(restarted.code, 0, restarted.stderr); assert.equal((JSON.parse(restarted.stdout) as { jupyter: JupyterState }).jupyter.session, 'session-2');
  assert.equal(controls, 2);
  kernelUnavailable = true;
  const unavailable = await run(['python', 'explore', '--json']);
  assert.equal(unavailable.code, 1, unavailable.stderr);
  assert.equal((JSON.parse(unavailable.stdout) as { jupyter: JupyterState }).jupyter.results.at(-1)?.status, 'unavailable', 'Unavailable kernels still return structured execution results.');
  interruptedKernel = true;
  const interrupted = await run(['python', 'explore', '--json']);
  assert.equal(interrupted.code, 1, interrupted.stderr);
  assert.equal((JSON.parse(interrupted.stdout) as { jupyter: JupyterState }).jupyter.results.at(-1)?.status, 'interrupted', 'Stopped kernels still return structured execution results.');
  kernelUnavailable = false; interruptedKernel = false; hardFailureAfterFirst = true;
  const partial = await run(['python', '--all', '--json']);
  assert.equal(partial.code, 1, partial.stderr); assert.equal(partial.stderr, '');
  const partialState = (JSON.parse(partial.stdout) as { jupyter: JupyterState }).jupyter;
  assert.equal(partialState.session, null);
  assert.deepEqual(partialState.results.map(result => result.status), ['ok', 'interrupted']);
  assert.equal(partialState.results[0]?.outputs[0]?.output_type, 'execute_result', 'Successful output preceding a hard kernel stop remains available.');

  hardFailureAfterFirst = false; cancelAfterFirst = true;
  const cancelled = await run(['python', '--all', '--json']);
  assert.equal(cancelled.code, 1);
  assert.equal((JSON.parse(cancelled.stdout) as { jupyter: JupyterState }).jupyter.results.length, 1, 'Cancellation between cells still emits the partial snapshot.');
  assert.equal((JSON.parse(cancelled.stderr) as { code: string }).code, 'execution_incomplete');

  cancelAfterFirst = false; mixedSessions = true;
  const inconsistent = await run(['python', '--all', '--json']);
  assert.equal(inconsistent.code, 1);
  assert.equal((JSON.parse(inconsistent.stderr) as { code: string }).code, 'execution_incomplete', 'Results from different sessions must not satisfy one requested run.');
  assert.ok(JSON.parse(inconsistent.stdout), 'Inconsistent results remain inspectable as a JSON snapshot.');
});
