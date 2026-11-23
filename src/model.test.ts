import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAction, initialWorkspace, parseAction, parseWorkspace } from './model.ts';

test('new workspaces are blank and independent', () => {
  const first = initialWorkspace();
  const second = initialWorkspace();
  assert.equal(first.title, 'Untitled');
  assert.deepEqual(first.blocks, []);
  assert.notEqual(first.blocks, second.blocks);
});
test('add and update preserve arbitrary mathematical content immutably', () => {
  const initial = initialWorkspace();
  const added = applyAction(initial, { type: 'add', kind: 'theorem', title: 'Identity', content: 'For every natural n, n = n.', lean: 'theorem identity (n : Nat) : n = n := rfl', actor: 'cli' });
  assert.equal(initial.blocks.length, 0);
  const first = added.blocks[0];
  assert.ok(first);
  const changed = applyAction(added, { type: 'update', id: first.id, patch: { title: 'Reflexivity', content: 'Equality is reflexive.' } });
  assert.equal(added.blocks[0]?.title, 'Identity');
  assert.equal(changed.blocks[0]?.title, 'Reflexivity');
  assert.equal(changed.blocks[0]?.lean, first.lean);
  assert.equal(added.events.at(-1)?.actor, 'cli');
});
test('generated block ids do not collide or require ASCII titles', () => {
  let workspace = initialWorkspace();
  workspace = applyAction(workspace, { type: 'add', kind: 'definition', title: 'ℝ' });
  workspace = applyAction(workspace, { type: 'add', kind: 'definition', title: 'ℝ' });
  assert.equal(new Set(workspace.blocks.map((block) => block.id)).size, 2);
  assert.ok(workspace.blocks.every((block) => /^[a-z][a-z0-9-]*$/.test(block.id)));
});
test('move preserves exact ordered Lean dependencies', () => {
  let workspace = initialWorkspace();
  for (const title of ['A', 'B', 'C']) workspace = applyAction(workspace, { type: 'add', kind: 'definition', title });
  workspace = applyAction(workspace, { type: 'move', id: 'c', beforeId: 'a' });
  assert.deepEqual(workspace.blocks.map((block) => block.id), ['c', 'a', 'b']);
  workspace = applyAction(workspace, { type: 'move', id: 'c', beforeId: null });
  assert.deepEqual(workspace.blocks.map((block) => block.id), ['a', 'b', 'c']);
  assert.throws(() => applyAction(workspace, { type: 'move', id: 'a', beforeId: 'missing' }), /Unknown block/);
});
test('remove and reset retain monotonic revisions and provenance', () => {
  let workspace = applyAction(initialWorkspace(), { type: 'add', kind: 'text', content: 'An open question.' });
  const first = workspace.blocks[0];
  assert.ok(first);
  workspace = applyAction(workspace, { type: 'remove', id: first.id });
  assert.deepEqual(workspace.blocks, []);
  workspace = applyAction(workspace, { type: 'title', text: 'A new direction' });
  workspace = applyAction(workspace, { type: 'reset' });
  assert.equal(workspace.revision, 4);
  assert.equal(workspace.title, 'Untitled');
  assert.equal(workspace.events.length, 5);
});
test('untrusted inputs reject unknown fields and invalid contracts', () => {
  assert.throws(() => parseAction({ type: 'reset', execute: 'anything' }), /Unknown action field/);
  assert.throws(() => parseAction({ type: 'add', kind: 'unknown' }), /Kind must/);
  assert.throws(() => parseAction({ type: 'update', id: 'x', patch: {} }), /at least one/);
  assert.throws(() => parseAction({ type: 'update', id: 'x', patch: { id: 'replacement' } }), /Unknown patch field/);
  assert.throws(() => parseAction({ type: 'add', kind: 'text', content: 'x'.repeat(40_001) }), /at most/);
  const invalid = { ...initialWorkspace(), blocks: [{ id: 'x', kind: 'text', title: '', content: '', lean: '' }, { id: 'x', kind: 'text', title: '', content: '', lean: '' }] };
  assert.throws(() => parseWorkspace(invalid), /Duplicate block/);
});
