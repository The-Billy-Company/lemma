import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { applyAction, ConflictError, initialWorkspace, parseAction, type Action, type Workspace } from './model.ts';
import { formalizationCorrespondence } from './formalization.ts';
import { PROTOCOL_VERSION } from './protocol.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

test('external CLI proposals are reviewable and guarded edits retain concurrent human work', { timeout: 15_000 }, async context => {
  let workspace: Workspace = initialWorkspace();
  let beforeMutation: ((state: Workspace) => Workspace) | undefined;
  const sent: Action[] = [];
  const envelope = (): object => ({ workspace, proof: { status: 'idle', revision: workspace.revision, diagnostics: '', durationMs: 0, version: null } });
  const server = createServer((request, response) => {
    if (request.url === '/api/health') { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ application: 'lemma', protocolVersion: PROTOCOL_VERSION })); return; }
    void (async () => {
      if (request.url === '/api/action') {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const action = parseAction(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        sent.push(action);
        if (beforeMutation) { const mutate = beforeMutation; beforeMutation = undefined; workspace = mutate(workspace); }
        workspace = applyAction(workspace, action);
      } else assert.equal(request.url, '/api/state');
      response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(envelope()));
    })().catch((error: unknown) => {
      response.writeHead(error instanceof ConflictError ? 409 : 400, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'Test request failed.', code: error instanceof ConflictError ? 'revision_conflict' : 'invalid_input' }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  context.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const run = (args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/cli.ts', ...args], { cwd: root, env: { ...process.env, LEMMA_PROJECT: 'test-project', LEMMA_URL: url }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const deadline = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI timed out.')); }, 4000);
    child.once('error', error => { clearTimeout(deadline); reject(error); });
    child.once('close', code => { clearTimeout(deadline); resolve({ code, stdout, stderr }); });
  });

  const added = await run(['add', 'theorem', 'Identity', '--content', 'Every real equals itself.', '--json']);
  assert.equal(added.code, 0, added.stderr);
  const original = workspace.blocks[0]!;
  const latex = 'For $x \\in \\mathbb{R}$, $x=x$.';
  const proposed = await run(['propose', original.id, '--content', latex, '--explanation', 'Make the domain explicit.', '--json']);
  assert.equal(proposed.code, 0, proposed.stderr);
  const proposal = workspace.proposals![0]!;
  assert.equal(proposal.patch.content, latex);
  assert.equal(workspace.blocks[0]?.content, original.content);
  assert.equal(proposal.actor, 'cli');
  assert.equal(JSON.parse(proposed.stdout).workspace.proposals[0].id, proposal.id);
  const status = await run(['status']);
  assert.match(status.stdout, new RegExp(`${proposal.id}.*pending`));
  const read = await run(['get', original.id, '--json']);
  assert.equal(JSON.parse(read.stdout).block.content, original.content);
  const accepted = await run(['accept', proposal.id, '--content', 'Every x ∈ ℝ satisfies x = x.', '--json']);
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.equal(workspace.blocks.length, 1);
  assert.equal(workspace.blocks[0]?.id, original.id);
  assert.equal(workspace.blocks[0]?.content, 'Every x ∈ ℝ satisfies x = x.');
  assert.equal(workspace.proposals?.[0]?.status, 'accepted');

  // A same-field edit occurring between the CLI read and write must survive.
  beforeMutation = state => applyAction(state, { type: 'update', id: original.id, patch: { content: 'Human changed the statement.' } });
  const conflict = await run(['set', original.id, '--content', 'Agent overwrite', '--json']);
  assert.equal(conflict.code, 2, conflict.stderr);
  assert.equal(JSON.parse(conflict.stderr).status, 409);
  assert.equal(workspace.blocks[0]?.content, 'Human changed the statement.');
  const guarded = sent.at(-1);
  assert.ok(guarded?.type === 'update' && guarded.expected?.content);

  // Concurrent changes to another field can merge safely.
  beforeMutation = state => applyAction(state, { type: 'update', id: original.id, patch: { title: 'Human title' } });
  const merged = await run(['set', original.id, '--content', 'A merged mathematical statement.', '--json']);
  assert.equal(merged.code, 0, merged.stderr);
  assert.equal(workspace.blocks[0]?.title, 'Human title');
  assert.equal(workspace.blocks[0]?.content, 'A merged mathematical statement.');

  const stale = await run(['set', original.id, '--content', 'Old snapshot', '--if-revision', '0', '--json']);
  assert.equal(stale.code, 2);
  assert.equal(JSON.parse(stale.stderr).code, 'revision_conflict');

  const suggestion = await run(['propose', original.id, '--content', 'Another suggestion.', '--explanation', 'Try a different wording.', '--json']);
  assert.equal(suggestion.code, 0, suggestion.stderr);
  const staleProposal = workspace.proposals!.at(-1)!;
  await run(['set', original.id, '--content', 'New human revision.']);
  const staleAccept = await run(['accept', staleProposal.id, '--json']);
  assert.equal(staleAccept.code, 2, staleAccept.stderr);
  assert.equal(workspace.blocks[0]?.content, 'New human revision.');
  const rejected = await run(['reject', staleProposal.id, '--json']);
  assert.equal(rejected.code, 0, rejected.stderr);
  assert.equal(workspace.proposals!.at(-1)?.status, 'rejected');

  const lean = 'theorem identity : True := True.intro';
  const attached = await run(['set', original.id, '--lean', lean, '--json']);
  assert.equal(attached.code, 0, attached.stderr);
  assert.equal(formalizationCorrespondence(workspace.blocks[0]!, []).status, 'current');
  await run(['set', original.id, '--content', 'A revised interpretation.']);
  assert.equal(formalizationCorrespondence(workspace.blocks[0]!, []).status, 'stale');
  const rebound = await run(['set', original.id, '--rebind-lean', '--json']);
  assert.equal(rebound.code, 0, rebound.stderr);
  assert.equal(formalizationCorrespondence(workspace.blocks[0]!, []).status, 'current');
  const last = sent.at(-1);
  assert.ok(last?.type === 'update' && last.ifRevision !== undefined, 'Rebinding Lean guards the complete mathematical context.');
});
