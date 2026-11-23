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
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/cli.ts', ...args], { cwd: root, env: { ...process.env, LEMMA_URL: url }, stdio: ['ignore', 'pipe', 'pipe'] });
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
