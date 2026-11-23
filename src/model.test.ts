import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAction, initialWorkspace, parseAction, parseCheckRequest, parseWorkspace, RevisionConflict } from './model.ts';
import { formalizationCorrespondence } from './formalization.ts';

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

test('revision guards reject stale edits without altering the workspace and allow a reread retry', () => {
  const initial = initialWorkspace();
  const human = applyAction(initial, { type: 'add', kind: 'text', title: 'Question', content: 'Human edit' });
  const before = JSON.stringify(human);
  assert.throws(() => applyAction(human, { type: 'update', id: 'question', patch: { content: 'Agent edit' }, ifRevision: initial.revision }), (error: unknown) => {
    assert.ok(error instanceof RevisionConflict);
    assert.equal(error.expectedRevision, 0);
    assert.equal(error.currentRevision, 1);
    return true;
  });
  assert.equal(JSON.stringify(human), before);
  const revised = applyAction(human, { type: 'update', id: 'question', patch: { content: 'Merged edit' }, ifRevision: human.revision, actor: 'cli' });
  assert.equal(revised.blocks[0]?.content, 'Merged edit');
  assert.equal(revised.revision, 2);
  assert.equal(revised.events.at(-1)?.actor, 'cli');
  for (const invalid of [-1, 0.5, '1', Number.MAX_SAFE_INTEGER + 1, null]) {
    assert.throws(() => parseAction({ type: 'reset', ifRevision: invalid }), /nonnegative safe integer/);
    assert.throws(() => parseCheckRequest({ ifRevision: invalid }), /nonnegative safe integer/);
  }
  assert.deepEqual(parseCheckRequest({}), {});
  assert.deepEqual(parseCheckRequest({ ifRevision: 0 }), { ifRevision: 0 });
  assert.throws(() => parseCheckRequest({ arbitrary: true }), /Unknown check request field/);
});

test('atomic batches can build ordered work and retain per-action history and outer provenance', () => {
  const initial = initialWorkspace();
  const result = applyAction(initial, {
    type: 'batch', actor: 'cli', ifRevision: 0,
    actions: [
      { type: 'add', kind: 'definition', title: 'A', content: 'A definition' },
      { type: 'add', kind: 'theorem', title: 'B', actor: 'user' },
      { type: 'update', id: 'b', patch: { content: 'A consequence of A' } },
      { type: 'move', id: 'b', beforeId: 'a' },
    ],
  });
  assert.equal(initial.revision, 0);
  assert.deepEqual(initial.blocks, []);
  assert.equal(result.revision, 4);
  assert.deepEqual(result.blocks.map((block) => block.id), ['b', 'a']);
  assert.equal(result.blocks[0]?.content, 'A consequence of A');
  assert.deepEqual(result.events.slice(1).map((event) => event.revision), [1, 2, 3, 4]);
  assert.ok(result.events.slice(1).every((event) => event.actor === 'cli'));
});

test('a failing batch leaves all original fields intact and rejects invalid transaction shapes', () => {
  const workspace = applyAction(initialWorkspace(), { type: 'add', kind: 'text', title: 'Original', content: 'Keep this' });
  const before = JSON.stringify(workspace);
  assert.throws(() => applyAction(workspace, {
    type: 'batch', ifRevision: workspace.revision,
    actions: [
      { type: 'update', id: 'original', patch: { content: 'Temporary edit' } },
      { type: 'reset' },
      { type: 'remove', id: 'missing' },
    ],
  }), /Unknown block/);
  assert.equal(JSON.stringify(workspace), before);
  assert.throws(() => parseAction({ type: 'batch', actions: [] }), /1 to 128/);
  assert.throws(() => parseAction({ type: 'batch', actions: Array.from({ length: 129 }, () => ({ type: 'reset' })) }), /1 to 128/);
  assert.throws(() => parseAction({ type: 'batch', actions: [{ type: 'batch', actions: [{ type: 'reset' }] }] }), /Nested batches/);
  assert.throws(() => parseAction({ type: 'batch', actions: [{ type: 'reset', ifRevision: 0 }] }), /on the batch/);
  assert.throws(() => parseAction({ type: 'batch', actions: [{ type: 'add', kind: 'text' }, { type: 'update', id: 'text', patch: {} }] }), /at least one/);
});

test('batch formalizations bind against earlier committed steps and become stale when later steps change context', () => {
  const linked = applyAction(initialWorkspace(), {
    type: 'batch', ifRevision: 0,
    actions: [
      { type: 'add', kind: 'definition', title: 'Domain', content: 'Let n be a natural number.', lean: 'def domain := Nat' },
      { type: 'add', kind: 'theorem', title: 'Identity', content: 'Every natural number equals itself.', lean: 'theorem identity (n : Nat) : n = n := rfl' },
    ],
  });
  assert.equal(formalizationCorrespondence(linked.blocks[1]!, linked.blocks.slice(0, 1)).status, 'current');
  const revised = applyAction(linked, {
    type: 'batch', ifRevision: linked.revision,
    actions: [
      { type: 'update', id: 'identity', patch: { lean: linked.blocks[1]!.lean } },
      { type: 'update', id: 'domain', patch: { content: 'Let n be an integer.' } },
    ],
  });
  assert.equal(formalizationCorrespondence(revised.blocks[1]!, revised.blocks.slice(0, 1)).status, 'stale');
  assert.equal(formalizationCorrespondence(linked.blocks[1]!, linked.blocks.slice(0, 1)).status, 'current');
});
