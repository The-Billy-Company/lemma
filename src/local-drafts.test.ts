import assert from 'node:assert/strict';
import test from 'node:test';
import type { Block } from './model.ts';
import { draftConflicts, draftExpected, editDraft, reconcileDrafts } from '../web/drafts.ts';
import { parseLocalDrafts, serializeLocalDrafts } from '../web/local-drafts.ts';

const block: Block = { id: 'claim', kind: 'theorem', title: 'Claim', content: '∀ n ∈ ℕ, n = n', lean: 'theorem identity (n : Nat) : n = n := by rfl', python: 'n = 1' };

test('reload recovers mathematical, Lean, Python, title, and removed drafts with original save guards', () => {
  const math = editDraft(block, undefined, 'content', '∀ n ∈ ℕ, n + 0 = n');
  const lean = editDraft(block, math, 'lean', 'theorem identity (n : Nat) : n + 0 = n := by simp');
  const python = editDraft(block, lean, 'python', 'n = 2\nassert n + 0 == n');
  const deleted = editDraft({ ...block, id: 'deleted', kind: 'python' }, undefined, 'python', 'unsaved_value = 7');
  const recoveries = reconcileDrafts(new Map([['deleted', deleted]]), []).recovered;
  const state = { drafts: new Map([[block.id, python]]), recoveries, proposalPatches: new Map([['proposal-1', { content: 'A revised agent proposal', python: 'n = 3' }]]), title: { value: 'New workspace title', base: 'Old title' } };
  const reloaded = parseLocalDrafts(serializeLocalDrafts(state));
  assert.deepEqual(reloaded, state);
  assert.deepEqual(draftExpected(reloaded.drafts.get(block.id)!), { content: block.content, lean: block.lean, python: block.python });
  assert.deepEqual(draftConflicts({ ...block, content: 'Agent revision while closed' }, reloaded.drafts.get(block.id)!), ['content']);
  assert.equal(reloaded.recoveries.get('deleted')?.python, 'unsaved_value = 7');
});

test('missing storage is empty and older baseline-free drafts remain recoverable without authorizing overwrite', () => {
  assert.deepEqual(parseLocalDrafts(null), { drafts: new Map(), recoveries: new Map(), proposalPatches: new Map() });
  const edited = editDraft(block, undefined, 'content', 'Recovered content');
  delete edited.base;
  const stored = serializeLocalDrafts({ drafts: new Map([[block.id, edited]]), recoveries: new Map(), title: { value: '', base: 'Old title' } });
  const reloaded = parseLocalDrafts(stored);
  assert.deepEqual(draftConflicts(block, reloaded.drafts.get(block.id)!), ['content']);
  assert.deepEqual(reloaded.title, { value: '', base: 'Old title' });
  assert.deepEqual(reloaded.proposalPatches, new Map());
});

test('corrupt or unsupported local data is rejected without mutating the original snapshot', () => {
  const edited = editDraft(block, undefined, 'content', 'Unsaved mathematics');
  const valid = serializeLocalDrafts({ drafts: new Map([[block.id, edited]]), recoveries: new Map() });
  const original = JSON.parse(valid) as { version: number; drafts: [string, unknown][]; recoveries: unknown[]; title?: unknown };
  const corruptions: unknown[] = [null, [], { ...original, version: 2 }, { ...original, drafts: 'not an array' }, { ...original, drafts: [...original.drafts, ...original.drafts] }, { ...original, drafts: [['bad id', edited]] }, { ...original, title: { value: 'A title' } }];
  for (const value of corruptions) assert.throws(() => parseLocalDrafts(JSON.stringify(value)));
  assert.throws(() => parseLocalDrafts('{broken'));
  assert.equal(serializeLocalDrafts({ drafts: new Map([[block.id, edited]]), recoveries: new Map() }), valid);
});

test('invalid symbols are preserved as text while invalid fields, kinds, and oversized content are rejected', () => {
  const edited = editDraft(block, undefined, 'content', '\\unknown{α} <script>∀</script>');
  const snapshot = (draft: unknown, recoveries: unknown[] = []): string => JSON.stringify({ version: 1, drafts: [[block.id, draft]], recoveries });
  assert.equal(parseLocalDrafts(snapshot(edited)).drafts.get(block.id)?.patch.content, edited.patch.content);
  assert.throws(() => parseLocalDrafts(snapshot({ ...edited, kind: 'unsupported' })));
  assert.throws(() => parseLocalDrafts(snapshot({ ...edited, patch: { extra: 'field' } })));
  assert.throws(() => parseLocalDrafts(snapshot({ ...edited, patch: { content: 'Different from values' } })));
  assert.throws(() => parseLocalDrafts(snapshot({ ...edited, base: { title: 'Not a changed field' } })));
  const tooLong = editDraft(block, undefined, 'content', 'x'.repeat(40_001));
  assert.throws(() => parseLocalDrafts(snapshot(tooLong)));
  const tooLongTitle = editDraft(block, undefined, 'title', 'x'.repeat(161));
  assert.throws(() => parseLocalDrafts(snapshot(tooLongTitle)));
  assert.throws(() => parseLocalDrafts(snapshot(edited, [['other-id', { id: 'different-id', kind: 'text', title: '', content: '', lean: '', python: '' }]])));
});

test('proposal edits use the shared block patch validator and survive reload independently', () => {
  const original = { version: 1, drafts: [], recoveries: [], proposalPatches: [['proposal-12', { kind: 'python', content: 'Revised ∑ formula', python: 'value = 9' }]] };
  const reloaded = parseLocalDrafts(JSON.stringify(original));
  assert.deepEqual(reloaded.proposalPatches.get('proposal-12'), { kind: 'python', content: 'Revised ∑ formula', python: 'value = 9' });
  for (const invalid of [{ unknown: 'field' }, {}, { kind: 'unsupported' }, { content: 'x'.repeat(40_001) }]) {
    assert.throws(() => parseLocalDrafts(JSON.stringify({ ...original, proposalPatches: [['proposal-12', invalid]] })));
  }
  assert.throws(() => parseLocalDrafts(JSON.stringify({ ...original, proposalPatches: [...original.proposalPatches, ...original.proposalPatches] })));
});
