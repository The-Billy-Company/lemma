import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAction, ConflictError, initialWorkspace, parseAction, parseWorkspace, type Workspace } from './model.ts';
import { formalizationCorrespondence } from './formalization.ts';

function notebook(): Workspace {
  return applyAction(initialWorkspace(), { type: 'add', kind: 'theorem', title: 'Identity', content: 'For each real x, x = x.' });
}

test('field guards preserve concurrent edits and reject changes to the same field', () => {
  const initial = notebook();
  const human = applyAction(initial, { type: 'update', id: 'identity', patch: { title: 'Reflexivity' } });
  const agent = applyAction(human, { type: 'update', id: 'identity', patch: { content: 'Every object equals itself.' }, expected: { content: initial.blocks[0]!.content } });
  assert.equal(agent.blocks[0]?.title, 'Reflexivity');
  const before = JSON.stringify(agent);
  assert.throws(() => applyAction(agent, { type: 'update', id: 'identity', patch: { content: 'Overwrite' }, expected: { content: initial.blocks[0]!.content } }), ConflictError);
  assert.equal(JSON.stringify(agent), before);
  assert.throws(() => applyAction(agent, { type: 'title', text: 'Old revision', expectedRevision: 0 }), ConflictError);
  assert.throws(() => parseAction({ type: 'reset', ifRevision: 0, expectedRevision: 1 }), /must agree/);
});

test('proposals persist separately and acceptance updates the original block with reviewed edits', () => {
  const initial = notebook();
  const base = initial.blocks[0]!;
  const proposed = applyAction(initial, { type: 'propose', id: base.id, base, patch: { content: 'For every x ∈ ℝ, x = x.', lean: 'theorem identity (x : Real) : x = x := rfl' }, explanation: 'Specify the domain.', actor: 'cli' });
  assert.deepEqual(proposed.blocks, initial.blocks);
  assert.equal(proposed.proposals?.length, 1);
  const proposal = proposed.proposals![0]!;
  assert.equal(proposal.status, 'pending');
  assert.equal(proposal.actor, 'cli');
  const restored = parseWorkspace(JSON.parse(JSON.stringify(proposed)));
  const accepted = applyAction(restored, { type: 'accept', id: proposal.id, patch: { content: 'Every real number equals itself.' } });
  assert.equal(accepted.blocks.length, 1);
  assert.equal(accepted.blocks[0]?.id, base.id);
  assert.equal(accepted.blocks[0]?.content, 'Every real number equals itself.');
  assert.equal(accepted.blocks[0]?.lean, proposal.patch.lean);
  assert.equal(accepted.proposals?.[0]?.status, 'accepted');
  assert.equal(accepted.proposals?.[0]?.patch.content, 'Every real number equals itself.');
  assert.equal(formalizationCorrespondence(accepted.blocks[0]!, []).status, 'stale', 'Reviewing different mathematical wording does not silently rebind unchanged proposed Lean.');
  assert.equal(proposed.proposals?.[0]?.status, 'pending', 'Acceptance is immutable.');
  assert.throws(() => applyAction(accepted, { type: 'accept', id: proposal.id }), ConflictError);
});

test('stale and removed proposal targets cannot overwrite current mathematics; rejection remains available', () => {
  const initial = notebook(), base = initial.blocks[0]!;
  const proposed = applyAction(initial, { type: 'propose', id: base.id, base, patch: { content: 'An agent suggestion.' }, explanation: 'A proposed revision.' });
  const id = proposed.proposals![0]!.id;
  const changed = applyAction(proposed, { type: 'update', id: base.id, patch: { content: 'A human revision.' } });
  assert.throws(() => applyAction(changed, { type: 'accept', id }), ConflictError);
  assert.throws(() => applyAction(changed, { type: 'propose', id: base.id, base, patch: { title: 'Out of date' }, explanation: 'Based on an old read.' }), ConflictError);
  const removed = applyAction(proposed, { type: 'remove', id: base.id });
  assert.throws(() => applyAction(removed, { type: 'accept', id }), ConflictError);
  assert.throws(() => applyAction(removed, { type: 'update', id: base.id, patch: { content: 'Late edit' }, expected: { content: base.content } }), ConflictError);
  assert.throws(() => applyAction(removed, { type: 'propose', id: base.id, base, patch: { content: 'Late suggestion' }, explanation: 'Based on removed work.' }), ConflictError);
  const recreated = applyAction(removed, { type: 'add', kind: base.kind, title: base.title, content: base.content });
  assert.throws(() => applyAction(recreated, { type: 'accept', id }), ConflictError, 'Recreated identical blocks have a different version.');
  const rejected = applyAction(removed, { type: 'reject', id });
  assert.equal(rejected.proposals?.[0]?.status, 'rejected');
  assert.deepEqual(rejected.blocks, removed.blocks);
});

test('legacy workspaces load and proposal boundaries reject invalid state', () => {
  const { proposals: _ignored, ...legacy } = initialWorkspace();
  assert.deepEqual(parseWorkspace(legacy).proposals, []);
  const initial = notebook(), base = initial.blocks[0]!;
  const proposed = applyAction(initial, { type: 'propose', id: base.id, base, patch: { python: 'print(1)' }, explanation: 'Try an executable example.' });
  const proposal = proposed.proposals![0]!;
  assert.throws(() => parseWorkspace({ ...proposed, proposals: [proposal, proposal] }), /Duplicate proposal/);
  assert.throws(() => parseWorkspace({ ...proposed, proposals: [{ ...proposal, resolvedAt: proposal.createdAt }] }), /resolved proposals/);
  assert.throws(() => parseWorkspace({ ...proposed, proposals: [{ ...proposal, blockId: 'other' }] }), /target block/);
  assert.throws(() => parseAction({ type: 'update', id: base.id, patch: { formalization: {} } }), /Unknown patch/);
  assert.throws(() => parseAction({ type: 'propose', id: base.id, base, patch: { title: 'x' }, explanation: '' }), /nonempty/);
});

test('bounded proposal storage prunes resolved records and protects pending work', () => {
  let workspace = notebook();
  const base = workspace.blocks[0]!;
  for (let index = 0; index < 128; index += 1) workspace = applyAction(workspace, { type: 'propose', id: base.id, base, patch: { title: `Choice ${index}` }, explanation: 'An alternative.' });
  const first = workspace.proposals![0]!.id;
  assert.throws(() => applyAction(workspace, { type: 'propose', id: base.id, base, patch: { title: 'Overflow' }, explanation: 'An alternative.' }), /128 pending/);
  workspace = applyAction(workspace, { type: 'reject', id: first });
  workspace = applyAction(workspace, { type: 'propose', id: base.id, base, patch: { title: 'New alternative' }, explanation: 'An alternative.' });
  assert.equal(workspace.proposals?.length, 128);
  assert.ok(!workspace.proposals?.some(proposal => proposal.id === first));
});

test('authored Lean binds to a statement and becomes stale after mathematical changes', () => {
  const withLean = applyAction(notebook(), { type: 'update', id: 'identity', patch: { lean: 'theorem identity : True := True.intro' } });
  assert.equal(formalizationCorrespondence(withLean.blocks[0]!, []).status, 'current');
  const revised = applyAction(withLean, { type: 'update', id: 'identity', patch: { content: 'A different claim.' } });
  assert.equal(formalizationCorrespondence(revised.blocks[0]!, []).status, 'stale');
  const rebound = applyAction(revised, { type: 'update', id: 'identity', patch: { lean: revised.blocks[0]!.lean } });
  assert.equal(formalizationCorrespondence(rebound.blocks[0]!, []).status, 'current');
  const cleared = applyAction(rebound, { type: 'update', id: 'identity', patch: { lean: '' } });
  assert.equal(cleared.blocks[0]?.formalization, undefined);
});

test('accepting a Lean proposal also requires its preceding mathematical context', () => {
  let workspace = applyAction(initialWorkspace(), { type: 'add', kind: 'definition', title: 'Domain', content: 'Use the integers.' });
  workspace = applyAction(workspace, { type: 'add', kind: 'theorem', title: 'Claim', content: 'Every x equals itself.' });
  const base = workspace.blocks[1]!;
  workspace = applyAction(workspace, { type: 'propose', id: base.id, base, patch: { lean: 'theorem claim (x : Int) : x = x := rfl' }, explanation: 'Formalize this over the integers.' });
  const id = workspace.proposals![0]!.id;
  workspace = applyAction(workspace, { type: 'update', id: 'domain', patch: { content: 'Use the real numbers.' } });
  assert.throws(() => applyAction(workspace, { type: 'accept', id }), /context changed/);
  assert.equal(workspace.blocks[1]?.lean, '');
  assert.equal(workspace.proposals?.[0]?.status, 'pending');
});

test('restoring mathematical drafts preserves Lean without claiming a reviewed correspondence', () => {
  const lean = 'theorem identity (x : Int) : x = x := rfl';
  const workspace = applyAction(initialWorkspace(), { type: 'batch', actions: [
    { type: 'add', kind: 'definition', title: 'Changed domain', content: 'Now work over real numbers.' },
    { type: 'add', kind: 'theorem', title: 'Recovered draft', content: 'Every real number equals itself.', lean, linkLean: false },
  ] });
  const recovered = workspace.blocks[1]!;
  assert.equal(recovered.lean, lean);
  assert.equal(recovered.formalization, undefined);
  assert.equal(formalizationCorrespondence(recovered, workspace.blocks.slice(0, 1)).status, 'unreviewed');
  const reloaded = parseWorkspace(JSON.parse(JSON.stringify(workspace)));
  assert.equal(formalizationCorrespondence(reloaded.blocks[1]!, reloaded.blocks.slice(0, 1)).status, 'unreviewed');
  for (const invalid of ['false', 0, null, {}]) assert.throws(() => parseAction({ type: 'add', kind: 'theorem', lean, linkLean: invalid }), /must be a boolean/);
  assert.throws(() => parseAction({ type: 'update', id: recovered.id, patch: { linkLean: false } }), /Unknown patch field/);
});
